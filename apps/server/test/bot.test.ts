/**
 * Standing assistants: persona, private memory, schedules and restarts (`bot.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it.each(['PATCH', 'DELETE'])('retains the assistant when saving %s fails', async method => {
    const bot = await create();
    await send('/v1/schedules', 'POST', { prompt: 'x', kind: 'every', schedule: '1h', target: 'session', sessionId: bot.sessionId });
    const file = join(dir, 'bots.json');
    renameSync(file, file + '.bak');
    mkdirSync(file);
    const change = () => send('/v1/bots/' + bot.id, method, { persona: 'new' });
    expect((await change()).status).toBeGreaterThanOrEqual(400);
    expect((await send('/v1/bots')).data.bots).toMatchObject([{
      id: bot.id, persona: bot.persona, sessionId: bot.sessionId, schedules: [{ enabled: true }],
    }]);
    rmSync(file, { recursive: true });
    renameSync(file + '.bak', file);
    expect((await change()).status).toBe(200);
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

  it('excludes standing assistant turns from shared workspace dreams and isolates sibling bots and ordinary chats', async () => {
    const botA = await create();
    const botB = (await send('/v1/bots', 'POST', { name: '二号助手', persona: '只看日志。', modelId: 'claude-opus-4.6' })).data.bot;
    const ordinary = hub.productStore.createSession({ title: '普通会话', modelId: 'claude-opus-4.6', workspacePath: botA.workspacePath });
    const scheduleSpy = vi.spyOn(hub.productStore.dreams, 'schedule');

    // Pre-populate a shared workspace dream summary so we can verify bot runs omit it.
    hub.productStore.dreams.change(botA.workspacePath, 0, { text: 'Shared workspace style guide' });

    const botAReq = await chat(botA.sessionId, 'PRIVATE_BOT_SECRET_TOKEN_7788');
    expect(botAReq).not.toContain('Shared workspace style guide');
    expect(scheduleSpy).not.toHaveBeenCalled();
    const botUserEntries = hub.productStore.getSession(botA.sessionId)!.entries.filter(e => e.kind === 'user');
    expect(botUserEntries.at(-1)?.memoryWorkspace).toBeNull();

    // Ordinary chat still receives shared dreams and schedules dream runs.
    const plainReq = await chat(ordinary.sessionId, 'ORDINARY_WORKSPACE_PREF_SHORT_TITLES');
    expect(plainReq).toContain('Shared workspace style guide');
    expect(scheduleSpy).toHaveBeenCalledTimes(1);

    // Sibling bot also omits shared dreams.
    const botBReq = await chat(botB.sessionId, '检查一下');
    expect(botBReq).not.toContain('Shared workspace style guide');
    expect(botBReq).not.toContain('PRIVATE_BOT_SECRET_TOKEN_7788');

    // Manual dream run skips bot turns (even if legacy turns had workspace stamped) and only sees ordinary turns.
    hub.productStore.appendSessionEntries(botA.sessionId, [{
      id: 'legacy-bot-turn',
      parentId: botUserEntries.at(-1)?.id ?? null,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'LEGACY_BOT_PRIVATE_FACT_4455',
      memoryWorkspace: botA.workspacePath,
    }]);
    let seenDreamInput = '';
    const dreamRunErr = await hub.productStore.dreams.run(botA.workspacePath, async (input) => {
      seenDreamInput = input;
      return JSON.stringify({ summary: 'Short titles preferred' });
    });
    expect(dreamRunErr).toBeUndefined();
    expect(seenDreamInput).toContain('ORDINARY_WORKSPACE_PREF_SHORT_TITLES');
    expect(seenDreamInput).not.toContain('PRIVATE_BOT_SECRET_TOKEN_7788');
    expect(seenDreamInput).not.toContain('LEGACY_BOT_PRIVATE_FACT_4455');
    expect(hub.productStore.dreams.view(botA.workspacePath).sources.map(s => s.sessionId)).toEqual([ordinary.sessionId]);
  }, 30_000);

  it.each(['delete', 'restart'])('isolates legacy bot summaries before and after %s', async (action) => {
    const bot = await create();
    const wsKey = process.platform === 'win32' ? bot.workspacePath.toLowerCase() : bot.workspacePath;
    await hub.shutdown();

    // Simulate pre-existing contaminated workspace-summaries.json from before this fix.
    const summariesFile = join(dir, 'workspace-summaries.json');
    const contaminated = {
      [wsKey]: {
        automatic: true,
        recall: true,
        text: 'Leaked bot triage fact',
        topics: [{ fact: 'Leaked bot triage fact', keys: ['triage'], since: Date.now() }],
        updatedAt: '2026-01-01T00:00:00.000Z',
        sources: [bot.sessionId],
        revision: 2,
      },
    };
    writeFileSync(summariesFile, JSON.stringify(contaminated));

    await start();
    expect(hub.productStore.dreams.context(bot.workspacePath, 'triage')).toBe('');
    expect(hub.productStore.dreams.view(bot.workspacePath)).toMatchObject({ automatic: true, text: '', topics: [], sources: [] });
    const result = action === 'delete'
      ? await send(`/v1/bots/${bot.id}`, 'DELETE')
      : await send(`/v1/bots/${bot.id}/session`, 'POST', {});
    expect(result.status).toBe(200);
    expect(hub.productStore.dreams.view(bot.workspacePath)).toMatchObject({ text: '', topics: [], sources: [] });
    const persisted = JSON.parse(readFileSync(summariesFile, 'utf8')) as Record<string, { text: string; sources: string[] }>;
    expect(persisted[wsKey]?.text).toBe('');
    expect(persisted[wsKey]?.sources).toEqual([]);
  }, 30_000);
});
