/**
 * Task board rules and the real agent loop behind a card (`board.test.ts`).
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateToolApprovalRequirement } from '@osmat/harness';
import type { TaskBoard, WireStreamFn } from '@osmat/protocol';
import { BoardService, type BoardHost } from '../src/board-service.js';
import type { HeadlessRunResult } from '../src/headless-run.js';
import { createOsmatServer } from '../src/index.js';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'osmat-board-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function harness() {
  const running = new Map<string, (result: HeadlessRunResult) => void>();
  const busy = new Set<string>();
  const started: Array<{ sessionId: string; prompt: string; workspacePath: string }> = [];
  const empty = { value: false };
  const host: BoardHost = {
    createSession: (card) => `s-${card.title}`,
    sessionExists: () => true,
    sessionStarted: () => !empty.value,
    sessionState: (id) => (running.has(id) || busy.has(id) ? 'running' : 'idle'),
    resolveWorkspace: (path) => (path === '/gone' ? null : path ?? '/default'),
    run: (card, _runId, prompt) => new Promise((resolve) => {
      started.push({ sessionId: card.sessionId!, prompt, workspacePath: card.workspacePath });
      running.set(card.sessionId!, (result) => { running.delete(card.sessionId!); resolve(result); });
    }),
    abort: (id) => running.get(id)?.({ ok: false, error: 'aborted' }),
  };
  const finish = async (id: string, result: HeadlessRunResult = { ok: true, reply: '好了' }) => {
    running.get(id)!(result);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { open: () => new BoardService(host, dir), running, busy, empty, started, finish };
}
const columns = (service: BoardService) => Object.fromEntries(service.get().cards.map((card) => [card.title, card.column]));

describe('BoardService', () => {
  it('does not change cards, start work or abort a run when a write fails', async () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'only' }]);
    const path = join(dir, 'board.json');
    const block = () => { renameSync(path, path + '.bak'); mkdirSync(path); };
    const unblock = () => { rmSync(path, { recursive: true }); renameSync(path + '.bak', path); };
    block();
    expect(() => service.setParallel(1)).toThrow();
    expect(() => service.add([{ title: 'two' }])).toThrow();
    expect(() => service.update(card!.id, { title: 'edited' })).toThrow();
    expect(() => service.run(card!.id)).toThrow();
    service.tick();
    expect(h.started).toHaveLength(0);
    expect(service.get()).toEqual({ parallel: 0, cards: [card] });
    unblock();
    service.run(card!.id);
    expect(h.started).toHaveLength(1);
    block();
    expect(() => service.move(card!.id, 'done')).toThrow();
    expect(() => service.remove(card!.id)).toThrow();
    expect(h.running.size).toBe(1);
    unblock();
    await h.finish('s-only');
    service.dispose();
    expect(h.open().get().cards).toMatchObject([{ id: card!.id, column: 'review', lastReply: '好了' }]);
  });

  it('keeps the original workspace for edits and follow-ups after a restart', async () => {
    const h = harness();
    const service = h.open();
    const { id } = service.add([{ title: 'a', workspacePath: '/project-a' }])[0]!;
    expect(() => service.update(id, { workspacePath: '/project-b' })).toThrow(/不能更换工作区/);
    service.update(id, { workspacePath: '/project-a', body: 'updated' });
    service.run(id);
    await h.finish('s-a');
    expect(() => service.update(id, { workspacePath: '', body: 'discard' })).toThrow(/不能更换工作区/);
    service.dispose();

    const reopened = h.open();
    expect(reopened.get().cards[0]).toMatchObject({ workspacePath: '/project-a', body: 'updated' });
    reopened.run(id, 'continue');
    expect(h.started[1]).toEqual({ sessionId: 's-a', prompt: 'continue', workspacePath: '/project-a' });
    await h.finish('s-a');
    reopened.dispose();
  });

  it('runs a card, waits for review, and continues the same conversation', async () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'a', body: '说明' }]);
    expect(columns(service)).toEqual({ a: 'todo' });
    service.run(card!.id);
    expect(h.started).toEqual([{ sessionId: 's-a', prompt: 'a\n\n说明', workspacePath: '/default' }]);
    expect(() => service.run(card!.id)).toThrow(/正在运行/);
    expect(() => service.update(card!.id, { title: 'b' })).toThrow(/正在运行/);
    await h.finish('s-a');
    expect(service.get().cards[0]).toMatchObject({ column: 'review', lastReply: '好了' });
    service.run(card!.id, '再改一下');
    expect(h.started[1]).toMatchObject({ sessionId: 's-a', prompt: '再改一下' });
    await h.finish('s-a');
    expect(service.move(card!.id, 'done').column).toBe('done');
    service.dispose();
  });

  it('does not start a card by itself while the user works in its conversation', async () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'a' }, { title: 'b' }]);
    service.run(card!.id);
    await h.finish('s-a');
    service.move(card!.id, 'todo');
    h.busy.add('s-a');
    service.setParallel(2);
    expect(h.started.map((run) => run.sessionId)).toEqual(['s-a', 's-b']);
    expect(columns(service)).toEqual({ a: 'todo', b: 'doing' });
    h.busy.clear();
    service.tick();
    expect(h.started.map((run) => run.sessionId)).toEqual(['s-a', 's-b', 's-a']);
    service.dispose();
  });

  it('includes the card itself when a follow-up has no conversation to continue', () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'a', body: '说明' }]);
    service.run(card!.id, '只改接口');
    expect(h.started[0]!.prompt).toBe('a\n\n说明\n\n只改接口');
    service.dispose();
  });

  it('includes the card itself when the first run failed before reaching the conversation', async () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'a', body: '说明' }]);
    service.run(card!.id);
    h.empty.value = true;
    await h.finish('s-a', { ok: false, error: '工作区被占用' });
    service.run(card!.id, '再试一次');
    expect(h.started[1]!.prompt).toBe('a\n\n说明\n\n再试一次');
    service.dispose();
  });

  it('keeps the chosen number running and does not retry failures by itself', async () => {
    const h = harness();
    const service = h.open();
    service.add([{ title: 'a' }, { title: 'b' }, { title: 'c' }]);
    service.setParallel(2);
    expect(h.started.map((run) => run.sessionId)).toEqual(['s-a', 's-b']);
    await h.finish('s-a', { ok: false, error: '额度不足' });
    expect(h.started.map((run) => run.sessionId)).toEqual(['s-a', 's-b', 's-c']);
    expect(columns(service)).toEqual({ a: 'review', b: 'doing', c: 'doing' });
    expect(service.get().cards.find((card) => card.title === 'a')!.error).toBe('额度不足');
    expect(() => service.setParallel(9)).toThrow();
    service.dispose();
  });

  it('stops the run when a card leaves doing or is deleted', async () => {
    const h = harness();
    const service = h.open();
    const [a, b] = service.add([{ title: 'a' }, { title: 'b' }]);
    service.run(a!.id);
    service.run(b!.id);
    service.move(a!.id, 'review');
    service.remove(b!.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.running.size).toBe(0);
    expect(service.get().cards).toHaveLength(1);
    expect(service.get().cards[0]).toMatchObject({ column: 'review' });
    expect(service.get().cards[0]!.error).toBeUndefined();
    service.dispose();
  });

  it('follows work the user continues in the card conversation, but leaves accepted cards alone', async () => {
    const h = harness();
    const service = h.open();
    const [card] = service.add([{ title: 'a' }]);
    service.run(card!.id);
    await h.finish('s-a');
    h.busy.add('s-a');
    service.tick();
    expect(service.get().cards[0]).toMatchObject({ column: 'doing' });
    expect(service.get().cards[0]!.lastReply).toBeUndefined();
    h.busy.clear();
    service.tick();
    expect(columns(service)).toEqual({ a: 'review' });
    service.move(card!.id, 'done');
    h.busy.add('s-a');
    service.tick();
    expect(columns(service)).toEqual({ a: 'done' });
    service.dispose();
  });

  it('marks interrupted cards after a restart, and rejects bad input', () => {
    const h = harness();
    const first = h.open();
    const [card] = first.add([{ title: 'a' }]);
    first.run(card!.id);
    first.dispose();
    const second = h.open();
    expect(second.get().cards[0]).toMatchObject({ column: 'review', error: expect.stringContaining('未确认') });
    expect(() => second.add([{ title: ' ' }])).toThrow(/标题/);
    expect(() => second.add([{ title: 'x', workspacePath: '/gone' }])).toThrow(/没有登记/);
    expect(second.get().cards).toHaveLength(1);
    writeFileSync(join(dir, 'board.json'), '{');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(h.open().get().cards).toEqual([]);
    vi.restoreAllMocks();
  });
});

it('asks before the agent changes the board, but not before it reads it', () => {
  const check = (input: Record<string, unknown>, policy: 'auto' | 'full') => evaluateToolApprovalRequirement({ call: { id: 'c', name: 'board', input }, policy, sessionAllowedTools: new Set() });
  expect(check({ action: 'add', cards: [{ title: '改接口' }] }, 'auto')).toMatchObject({ code: 'BOARD_CARD_APPROVAL', reason: expect.stringContaining('改接口') });
  expect(check({ action: 'run', id: 'card_1' }, 'auto')).toMatchObject({ code: 'BOARD_CARD_APPROVAL' });
  expect(check({ action: 'list' }, 'auto')).toBeNull();
  expect(check({ action: 'run', id: 'card_1' }, 'full')).toBeNull();
});

it('runs a card through the real agent loop over HTTP', async () => {
  const streamTurnOverride: WireStreamFn = async (request) => {
    request.onEvent?.({ type: 'text_delta', delta: '卡片做完了' });
    return {
      ok: true, text: '卡片做完了', thinking: '', toolCalls: [], stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    } as unknown as Awaited<ReturnType<WireStreamFn>>;
  };
  const hub = createOsmatServer({ dataDir: dir, skipAdbProbe: true, streamTurnOverride });
  try {
    const { url } = await hub.start(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}/v1/board${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, board: (await res.json() as { board: TaskBoard }).board };
    };
    const { board } = await call('POST', '/cards', { title: '写文档', modelId: 'claude-opus-4.6' });
    const id = board.cards[0]!.id;
    expect((await call('POST', `/cards/${id}/run`, {})).board.cards[0]!.column).toBe('doing');
    await vi.waitFor(async () => expect((await call('GET', '')).board.cards[0]).toMatchObject({ column: 'review', lastReply: '卡片做完了' }), { timeout: 10_000 });
    expect((await call('POST', `/cards/${id}/move`, { column: 'nope' })).status).toBe(400);
    expect((await call('DELETE', `/cards/${id}`)).board.cards).toEqual([]);
  } finally {
    await hub.shutdown();
  }
}, 20_000);
