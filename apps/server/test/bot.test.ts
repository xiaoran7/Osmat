/**
 * Standing assistants: persona, private memory, schedules and restarts (`bot.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

type Request = Parameters<WireStreamFn>[0];
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
let dir = '';
let hub: OsmatServerHandle;
let url = '';
let requests: Request[] = [];
let whileRunning: (() => Promise<void>) | undefined;
let toolCalls: Array<{ name: string; input: Record<string, unknown> }> = [];

const streamTurnOverride: WireStreamFn = async (request) => {
  requests.push(request);
  await whileRunning?.();
  const calls = toolCalls.splice(0).map((call, index) => ({ id: `call_${requests.length}_${index}`, ...call }));
  const text = calls.length ? '' : '好的';
  if (text) request.onEvent?.({ type: 'text_delta', delta: text });
  return { ok: true, text, thinking: '', toolCalls: calls, stopReason: calls.length ? 'tool_use' : 'end_turn', usage } as unknown as Awaited<ReturnType<WireStreamFn>>;
};
const send = async (path: string, method = 'GET', body?: unknown) => {
  const res = await fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const chat = async (sessionId: string, prompt: string) => {
  await (await fetch(`${url}/v1/runs/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, prompt, permissionPolicy: 'full' }) })).text();
  return JSON.stringify(requests.at(-1));
};
const start = async () => {
  hub = createOsmatServer({ dataDir: dir, skipAdbProbe: true, streamTurnOverride });
  ({ url } = await hub.start(0));
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'osmat-bot-'));
  requests = [];
  toolCalls = [];
  whileRunning = undefined;
  await start();
});
afterEach(async () => { await hub.shutdown(); rmSync(dir, { recursive: true, force: true }); });

describe('standing assistants', () => {
  const create = async () => (await send('/v1/bots', 'POST', { name: '小管家', persona: '说话简短，先给结论。', modelId: 'claude-opus-4.6' })).data.bot;

  it('gives its conversation the persona and a memory of its own', async () => {
    const bot = await create();
    expect(bot).toMatchObject({ name: '小管家', modelId: 'claude-opus-4.6', running: false, memory: [], schedules: [], workspacePath: expect.any(String) });
    toolCalls = [{ name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: '周报每周五交' } }, { name: 'memory_manage', input: { action: 'add', target: 'USER.md', content: '用户在上海' } }];
    expect(await chat(bot.sessionId, '记一下')).toContain('先给结论');
    expect((await send('/v1/bots')).data.bots[0].memory).toEqual(['周报每周五交']);
    expect(hub.productStore.getMemoryState()).toMatchObject({ memoryEntries: [], userEntries: ['用户在上海'] });
    expect(readFileSync(join(dir, 'bots', bot.id, 'MEMORY.md'), 'utf8')).toBe('周报每周五交');

    const other = hub.productStore.createSession({ title: '普通会话', modelId: 'claude-opus-4.6' });
    const plain = await chat(other.sessionId, '你好');
    expect(plain).not.toContain('先给结论');
    expect(plain).not.toContain('周报每周五交');
    const { data } = await send('/v1/prompt/compile', 'POST', { sessionId: bot.sessionId });
    expect(JSON.stringify(data)).toContain('先给结论');
  }, 30_000);

  it('keeps persona, memory and schedules across a new conversation and a restart of the hub', async () => {
    const bot = await create();
    toolCalls = [
      { name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: '周报每周五交' } },
      { name: 'schedule_manage', input: { action: 'create', name: '晨报', prompt: '写晨报', kind: 'cron', schedule: '0 9 * * *' } },
    ];
    await chat(bot.sessionId, '每天早上写晨报');
    const { data: { tasks } } = await send('/v1/schedules');
    expect(tasks).toMatchObject([{ name: '晨报', target: 'session', sessionId: bot.sessionId }]);
    // It follows the workspace and model of the conversation.
    expect(tasks[0]).not.toHaveProperty('workspacePath');
    expect(tasks[0]).not.toHaveProperty('modelId');
    const { data: { bot: moved } } = await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    expect(moved.sessionId).not.toBe(bot.sessionId);
    expect(moved).toMatchObject({ modelId: 'claude-opus-4.6', schedules: [{ name: '晨报', enabled: true }] });
    expect(hub.productStore.getSession(bot.sessionId)).toBeTruthy();
    await hub.shutdown();
    await start();
    const request = await chat(moved.sessionId, '你记得什么');
    expect(request).toContain('先给结论');
    expect(request).toContain('周报每周五交');
  }, 30_000);

  it('keeps scheduled runs as guarded as before when the conversation is replaced', async () => {
    const bot = await create();
    const mode = (sessionId: string) => hub.productStore.getSession(sessionId);
    expect(mode(bot.sessionId)!.harnessMode).not.toBe('omo-guarded');
    hub.productStore.updateSession(bot.sessionId, { harnessMode: 'omo-guarded', strengthProfile: 'weak-omo', effort: 'high', allowedTools: ['write_file'] });
    await send('/v1/schedules', 'POST', { prompt: 'x', kind: 'every', schedule: '1h', target: 'session', sessionId: bot.sessionId });
    const { data: { bot: second } } = await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    expect(mode(second.sessionId)).toMatchObject({ harnessMode: 'omo-guarded', strengthProfile: 'weak-omo', effort: 'high' });
    expect(mode(second.sessionId)!.allowedTools).toBeUndefined();
    expect(second.schedules).toMatchObject([{ enabled: true }]);

    // The mode went with the deleted conversation, so its tasks wait for the user.
    hub.productStore.deleteSession(second.sessionId);
    const { data: { bot: third } } = await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    expect(third.schedules).toMatchObject([{ enabled: false }]);
    expect((await send('/v1/schedules')).data.tasks).toMatchObject([{ sessionId: third.sessionId, enabled: false, nextRunAt: null }]);
  }, 30_000);

  it('takes forgotten and moved memory out of later prompts of a conversation', async () => {
    const bot = await create();
    const remember = (content: string) => { toolCalls = [{ name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content } }]; };
    remember('旧事一');
    await chat(bot.sessionId, '记一下');
    const { data: { bot: second } } = await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    const system = () => requests.at(-1)!.systemBlocks.join('\n');
    await chat(second.sessionId, '你好');
    expect(system()).toContain('旧事一');
    await send(`/v1/bots/${bot.id}/forget`, 'POST', { entry: '旧事一' });
    await chat(second.sessionId, '还记得吗');
    expect(system()).not.toContain('旧事一');
    remember('旧事二');
    await chat(second.sessionId, '记一下');
    const { data: { bot: third } } = await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    await chat(third.sessionId, '你好');
    expect(system()).toContain('旧事二');
    await send(`/v1/bots/${bot.id}`, 'DELETE');
    await chat(third.sessionId, '你好');
    expect(system()).not.toContain('旧事二');
    expect(system()).not.toContain('先给结论');
  }, 30_000);

  it('does not forget while it is running, so the memory cannot come back', async () => {
    const bot = await create();
    toolCalls = [{ name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: '旧事' } }];
    await chat(bot.sessionId, '记一下');
    const forget = () => send(`/v1/bots/${bot.id}/forget`, 'POST', { entry: '旧事' });
    let refused: Awaited<ReturnType<typeof forget>> | undefined;
    whileRunning = async () => { refused = await forget(); };
    await chat(bot.sessionId, '在吗');
    whileRunning = undefined;
    expect(refused).toMatchObject({ status: 400 });
    expect((await send('/v1/bots')).data.bots[0].memory).toEqual(['旧事']);
    expect((await forget()).data.bot.memory).toEqual([]);
    expect(JSON.stringify(JSON.parse(await chat(bot.sessionId, '再说')).systemBlocks)).not.toContain('旧事');
  });

  it('edits, forgets and deletes; deleting switches its schedules off and keeps the conversation', async () => {
    const bot = await create();
    expect((await send('/v1/bots', 'POST', { name: 'x', persona: '' })).status).toBe(400);
    expect((await send('/v1/bots', 'POST', { name: 'x', persona: 'y', workspacePath: '/not/registered' })).status).toBe(400);
    expect((await send(`/v1/bots/${bot.id}`, 'PATCH', { persona: '用英文回答。' })).data.bot).toMatchObject({ name: '小管家', persona: '用英文回答。' });
    toolCalls = [{ name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: '旧事' } }];
    expect(await chat(bot.sessionId, '记一下')).toContain('用英文回答');
    expect((await send(`/v1/bots/${bot.id}/forget`, 'POST', { entry: '没有' })).status).toBe(400);
    expect((await send(`/v1/bots/${bot.id}/forget`, 'POST', { entry: '旧事' })).data.bot.memory).toEqual([]);
    await send('/v1/schedules', 'POST', { prompt: 'x', kind: 'every', schedule: '1h', target: 'session', sessionId: bot.sessionId });
    expect((await send(`/v1/bots/${bot.id}`, 'DELETE')).status).toBe(200);
    expect((await send('/v1/schedules')).data.tasks).toMatchObject([{ enabled: false, nextRunAt: null }]);
    expect(hub.productStore.getSession(bot.sessionId)).toBeTruthy();
    expect(existsSync(join(dir, 'bots', bot.id))).toBe(false);
    expect((await send('/v1/bots')).data.bots).toEqual([]);
  }, 30_000);
});
