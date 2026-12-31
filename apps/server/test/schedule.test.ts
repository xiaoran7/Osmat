/**
 * Scheduled task timing, persistence, dispatch and agent tool coverage.
 * Author: Tanner
 */
import { mkdir, mkdtemp, rename, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import type { HeadlessRunResult } from '../src/headless-run.js';
import { buildScheduleToolsRuntime } from '../src/routes-schedules.js';
import { nextCronRun, nextRun, normalizeSchedule, parseDuration } from '../src/schedule-core.js';
import { ScheduleService, type ScheduleHost } from '../src/schedule-service.js';

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'osmat-schedule-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('schedule-core', () => {
  it('computes cron runs in the task timezone', () => {
    const after = at('2026-12-25T00:30:00Z');
    expect(iso(nextCronRun('0 9 * * *', 'Asia/Shanghai', after))).toBe('2026-12-25T01:00:00.000Z');
    expect(iso(nextCronRun('0 9 * * mon-fri', 'Asia/Shanghai', at('2026-12-25T02:00:00Z')))).toBe('2026-12-28T01:00:00.000Z');
    expect(iso(nextCronRun('*/15 * * * *', 'UTC', after))).toBe('2026-12-25T00:45:00.000Z');
    expect(iso(nextCronRun('0 0 29 2 *', 'UTC', after))).toBe('2028-02-29T00:00:00.000Z');
  });

  it('treats restricted day-of-month and weekday as alternatives, and 7 as Sunday', () => {
    expect(iso(nextCronRun('0 0 1 * 7', 'UTC', at('2026-12-25T00:00:00Z')))).toBe('2026-12-27T00:00:00.000Z');
    expect(iso(nextCronRun('0 0 1 * 7', 'UTC', at('2026-12-28T00:00:00Z')))).toBe('2027-01-01T00:00:00.000Z');
  });

  it('skips times removed by DST and does not repeat a doubled hour', () => {
    const zone = 'America/New_York';
    expect(iso(nextCronRun('30 2 * * *', zone, at('2026-03-08T05:00:00Z')))).toBe('2026-03-09T06:30:00.000Z');
    const first = nextCronRun('30 1 * * *', zone, at('2026-11-01T04:00:00Z'))!;
    expect(iso(first)).toBe('2026-11-01T05:30:00.000Z');
    expect(iso(nextCronRun('30 1 * * *', zone, first))).toBe('2026-11-02T06:30:00.000Z');
  });

  it('rejects malformed or impossible schedules', () => {
    const now = at('2026-12-25T00:00:00Z');
    for (const cron of ['* * * *', '60 * * * *', '*/0 * * * *', '5-1 * * * *', '1/2/3 * * * *', '0 0 31 2 *', 'a * * * *']) {
      expect(() => normalizeSchedule('cron', cron, 'UTC', now), cron).toThrow();
    }
    expect(() => normalizeSchedule('cron', '0 9 * * *', 'Mars/Base', now)).toThrow(/时区/);
    expect(() => normalizeSchedule('at', '2026-12-26T09:00', 'UTC', now)).toThrow(/时区/);
    expect(() => normalizeSchedule('at', '2026-12-24T09:00:00Z', 'UTC', now)).toThrow(/过去/);
    for (const date of ['2027-02-29T09:00', '2027-02-30T09:00', '2027-04-31T09:00', '2027-01-01T24:00']) {
      expect(() => normalizeSchedule('at', `${date}:00+08:00`, 'UTC', now), date).toThrow(/不存在/);
    }
    expect(normalizeSchedule('at', '2028-02-29T09:00:00+08:00', 'UTC', now)).toBe('2028-02-29T01:00:00.000Z');
    expect(normalizeSchedule('at', '2027-02-28T23:59:59-05:00', 'UTC', now)).toBe('2027-03-01T04:59:59.000Z');
    expect(() => parseDuration('30s')).toThrow();
    expect(normalizeSchedule('at', '20m', 'UTC', now)).toBe('2026-12-25T00:20:00.000Z');
    expect(nextRun('every', '1h30m', 'UTC', now)).toBe(now + 90 * 60_000);
  });
});

function harness(overrides: Partial<ScheduleHost> = {}) {
  const clock = { now: at('2026-12-25T00:00:00Z') };
  const finishers: Array<(result: HeadlessRunResult) => void> = [];
  const host: ScheduleHost = {
    prepareSession: (task) => task.sessionId ?? 'new-session',
    isSessionBusy: () => false,
    sessionExists: (id) => id === 'chat',
    resolveWorkspace: (path) => (path === '/ok' ? path : null),
    run: () => new Promise((resolve) => { finishers.push(resolve); }),
    abort: vi.fn(),
    ...overrides,
  };
  const open = () => new ScheduleService(host, dir, () => clock.now);
  return { clock, finishers, host, open };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('ScheduleService', () => {
  it('commits a schedule and the next due time before making them visible or starting work', async () => {
    const { clock, open, finishers } = harness();
    const service = open();
    const path = join(dir, 'schedules.json');
    const input = { prompt: 'x', kind: 'at', schedule: '1m' };
    await mkdir(path);
    expect(() => service.create(input)).toThrow();
    expect(service.list()).toEqual([]);
    await rm(path, { recursive: true });
    const task = service.create(input);
    await rename(path, path + '.bak');
    await mkdir(path);
    expect(() => service.update(task.id, { prompt: 'y' })).toThrow();
    expect(() => service.remove(task.id)).toThrow();
    expect(() => service.runNow(task.id)).toThrow();
    clock.now += 60_000;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.tick();
    log.mockRestore();
    expect(service.list()).toEqual([task]);
    expect(service.history(task.id)).toEqual([]);
    expect(finishers).toHaveLength(0);
    await rm(path, { recursive: true });
    await rename(path + '.bak', path);
    service.tick();
    service.dispose();
    const restarted = open();
    restarted.start();
    expect(finishers).toHaveLength(1);
    expect(restarted.list()).toEqual([{ ...task, enabled: false, nextRunAt: null }]);
    restarted.dispose();
  });

  it('collapses missed intervals into one run and records the result', async () => {
    const { clock, finishers, open } = harness();
    const service = open();
    const task = service.create({ prompt: '整理日报', kind: 'every', schedule: '1h' });
    clock.now += 5 * 3_600_000;
    service.tick();
    service.tick();
    expect(finishers).toHaveLength(1);
    expect(service.list()[0]!.nextRunAt).toBe('2026-12-25T06:00:00.000Z');
    expect(service.isScheduledSession('new-session')).toBe(true);
    finishers[0]!({ ok: true, reply: '完成' });
    await settle();
    expect(service.history(task.id)).toMatchObject([{ status: 'ok', summary: '完成', trigger: 'schedule', sessionId: 'new-session' }]);
    service.dispose();
  });

  it('runs an overdue one-time task after a restart, once', () => {
    const { clock, finishers, open } = harness();
    const first = open();
    first.create({ prompt: 'x', kind: 'at', schedule: '10m' });
    first.dispose();
    clock.now += 3_600_000;
    const second = open();
    second.start();
    expect(finishers).toHaveLength(1);
    expect(second.list()[0]).toMatchObject({ enabled: false, nextRunAt: null });
    second.dispose();
    const third = open();
    third.start();
    expect(finishers).toHaveLength(1);
    expect(third.history(third.list()[0]!.id)[0]!.status).toBe('interrupted');
    third.dispose();
  });

  it('waits for a busy conversation and skips an overlapping run', async () => {
    let busy = true;
    const { clock, finishers, open } = harness({ isSessionBusy: () => busy });
    const service = open();
    const task = service.create({ prompt: 'x', kind: 'every', schedule: '10m', target: 'session', sessionId: 'chat' });
    clock.now += 11 * 60_000;
    service.tick();
    expect(finishers).toHaveLength(0);
    expect(() => service.runNow(task.id)).toThrow(/正在运行/);
    busy = false;
    service.tick();
    expect(finishers).toHaveLength(1);
    clock.now += 11 * 60_000;
    service.tick();
    expect(finishers).toHaveLength(1);
    expect(service.history(task.id).map((run) => run.status)).toEqual(['skipped', 'running']);
    service.dispose();
  });

  it('stops a run at its time limit and reports the timeout', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (result: HeadlessRunResult) => void;
      const { open } = harness({ run: () => new Promise((resolve) => { finish = resolve; }), abort: () => finish({ ok: false, error: 'aborted' }) });
      const service = open();
      const task = service.create({ prompt: 'x', kind: 'every', schedule: '1d', timeoutMinutes: 1 });
      service.runNow(task.id);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.history(task.id)[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('1 分钟') });
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates input without changing the stored task, and keeps the next run when only the name changes', () => {
    const { clock, open } = harness();
    const service = open();
    const task = service.create({ prompt: 'x', kind: 'every', schedule: '1h', workspacePath: '/ok' });
    clock.now += 60_000;
    expect(() => service.update(task.id, { name: 'n', schedule: 'bad' })).toThrow();
    expect(() => service.update(task.id, { workspacePath: '/etc' })).toThrow(/没有登记/);
    expect(() => service.create({ prompt: 'x', kind: 'every', schedule: '1h', target: 'session', sessionId: 'gone' })).toThrow(/目标会话/);
    expect(service.list()[0]).toEqual(task);
    expect(service.update(task.id, { name: 'n' }).nextRunAt).toBe(task.nextRunAt);
    expect(service.update(task.id, { enabled: false }).nextRunAt).toBeNull();
    expect(service.update(task.id, { enabled: true }).nextRunAt).toBe('2026-12-25T01:01:00.000Z');
    service.dispose();
  });

  it.each(['session', 'workspace'])('can pause a recurring task after its %s disappears', async (missing) => {
    let available = true;
    const { clock, open, finishers } = harness({ sessionExists: () => available, resolveWorkspace: (path) => available ? path : null });
    const service = open();
    const binding = missing === 'session' ? { target: 'session', sessionId: 'chat' } : { workspacePath: '/ok' };
    const task = service.create({ prompt: 'x', kind: 'every', schedule: '1h', ...binding });
    service.runNow(task.id);
    finishers[0]!({ ok: true });
    await settle();
    available = false;
    expect(() => service.update(task.id, { enabled: false, name: 'edit' })).toThrow(/目标会话|工作区/);
    expect(service.update(task.id, { enabled: false })).toMatchObject({ ...binding, enabled: false, nextRunAt: null });
    service.dispose();
    clock.now += 3_600_000;
    const restarted = open();
    restarted.start();
    expect(restarted.history(task.id)).toMatchObject([{ status: 'ok', trigger: 'manual' }]);
    expect(() => restarted.update(task.id, { enabled: true })).toThrow(/目标会话|工作区/);
    restarted.dispose();
  });

  it('sets an unreadable file aside instead of blocking startup', async () => {
    await writeFile(join(dir, 'schedules.json'), '{broken');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { open } = harness();
    expect(open().list()).toEqual([]);
    expect((await readdir(dir)).some((name) => name.startsWith('schedules.json.corrupt-'))).toBe(true);
    log.mockRestore();
  });

  it('runs two due tasks for one conversation one after the other', async () => {
    const started: string[] = [];
    let finish = (): void => {};
    let now = Date.parse('2026-12-25T00:00:00Z');
    const service = new ScheduleService({
      prepareSession: (task) => task.sessionId!, isSessionBusy: () => false, sessionExists: () => true, resolveWorkspace: (path) => path, abort: () => {},
      run: (task) => new Promise((resolve) => { started.push(task.name); finish = () => resolve({ ok: true }); }),
    }, null, () => now);
    for (const name of ['a', 'b']) service.create({ name, prompt: 'x', kind: 'at', schedule: '1m', target: 'session', sessionId: 'chat' });
    now += 60_000;
    service.tick();
    expect(started).toEqual(['a']);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    service.tick();
    expect(started).toEqual(['a', 'b']);
    service.dispose();
  });

  it('keeps a running entry when skipped runs fill the history', () => {
    let now = Date.parse('2026-12-25T00:00:00Z');
    const service = new ScheduleService({
      prepareSession: () => 's', isSessionBusy: () => false, sessionExists: () => true, resolveWorkspace: (path) => path, abort: () => {},
      run: () => new Promise(() => {}),
    }, null, () => now);
    const { id } = service.create({ prompt: 'x', kind: 'every', schedule: '1m' });
    for (let round = 0; round < 30; round += 1) { now += 60_000; service.tick(); }
    expect(service.history(id)).toHaveLength(20);
    expect(service.history(id).at(-1)!.status).toBe('running');
    service.dispose();
  });

  it('ignores a conversation, workspace or model passed by the agent', async () => {
    const service = harness({ sessionExists: () => true, resolveWorkspace: (path) => path }).open();
    const tool = buildScheduleToolsRuntime(service, 'chat', { workspacePath: '/mine', modelId: 'm' })!;
    const call = async (input: Record<string, unknown>) => JSON.parse((await tool.execute({ name: 'schedule_manage', input }))!.content).task;
    const foreign = { sessionId: 'other', workspacePath: '/other', modelId: 'x' };
    const base = { action: 'create', prompt: 'x', kind: 'every', schedule: '1h' };
    expect(await call({ ...base, ...foreign })).toMatchObject({ target: 'isolated', workspacePath: '/mine', modelId: 'm' });
    const bound = await call({ ...base, ...foreign, target: 'session' });
    expect(bound).toMatchObject({ sessionId: 'chat' });
    expect(bound.workspacePath).toBeUndefined();
    const updated = await call({ ...foreign, action: 'update', id: bound.id, name: 'n' });
    expect(updated).toMatchObject({ name: 'n', sessionId: 'chat' });
    expect(updated.workspacePath).toBeUndefined();
    service.dispose();
  });

  it('rebinds the workspace and model only when the agent changes the target', async () => {
    const service = harness({ sessionExists: () => true, resolveWorkspace: (path) => path }).open();
    const { id } = service.create({ prompt: 'x', kind: 'every', schedule: '1h', workspacePath: '/a', modelId: 'mA' });
    const tool = buildScheduleToolsRuntime(service, 'chat-b', { workspacePath: '/b', modelId: 'mB' })!;
    const update = async (target?: string) => {
      const reply = await tool.execute({ name: 'schedule_manage', input: { action: 'update', id, ...(target ? { target } : { name: 'edit' }) } });
      expect(reply?.ok).toBe(true);
      return service.list()[0];
    };
    expect(await update('isolated')).toMatchObject({ workspacePath: '/a', modelId: 'mA' });
    expect.soft(await update('session')).toMatchObject({ sessionId: 'chat-b', workspacePath: undefined, modelId: undefined });
    expect.soft(await update('isolated')).toMatchObject({ sessionId: undefined, workspacePath: '/b', modelId: 'mB' });
    const custom = { workspacePath: '/custom', modelId: 'custom' };
    expect(service.update(id, { target: 'session', sessionId: 'chat-a', ...custom })).toMatchObject(custom);
    expect(await update()).toMatchObject({ sessionId: 'chat-a', ...custom });
    expect(await update('session')).toMatchObject({ sessionId: 'chat-b', workspacePath: undefined, modelId: undefined });
    service.dispose();
  });

  it('finishes shutting down when the file cannot be written', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = harness().open();
    service.runNow(service.create({ prompt: 'x', kind: 'every', schedule: '1h' }).id);
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, '');
    expect(() => service.dispose()).not.toThrow();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('refuses scheduling from inside a scheduled run', async () => {
    const { open } = harness();
    const service = open();
    const tool = (sessionId: string) => buildScheduleToolsRuntime(service, sessionId)!;
    const call = { name: 'schedule_manage', input: { action: 'create', prompt: 'x', kind: 'every', schedule: '1h' } };
    const created = await tool('chat').execute(call);
    expect(created?.ok).toBe(true);
    service.runNow(service.list()[0]!.id);
    expect(await tool('new-session').execute(call)).toMatchObject({ ok: false, isError: true });
    const current = await tool('chat').execute({ name: 'schedule_manage', input: { ...call.input, target: 'session' } });
    expect(JSON.parse(current!.content).task.sessionId).toBe('chat');
    service.dispose();
  });
});

describe('hub integration', () => {
  let hub: OsmatServerHandle | undefined;
  afterEach(async () => { await hub?.shutdown(); hub = undefined; });

  it('does not count a scheduled run paused for approval as a successful reply', async () => {
    const adbCalls: string[] = [];
    hub = createOsmatServer({
      dataDir: dir,
      adbRunner: async ({ args }) => {
        adbCalls.push(args.join(' '));
        return { exitCode: 0, stdout: 'List of devices attached\nTEST01\tdevice\n', stderr: '' };
      },
      streamTurnOverride: async ({ model }) => ({
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '正在检查页面', thinking: '',
        toolCalls: [{ id: 'blocked', name: 'phone_screen_act', inputJson: '{}', input: { actions: ['tap 500 2000 立即支付'] } }],
        resolvedModel: model.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    const { url } = await hub.start(0);
    const tasks = url + '/v1/schedules';
    const created = await fetch(tasks, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '检查页面', modelId: 'claude-opus-4.6', kind: 'every', schedule: '1h' }),
    });
    const { task } = await created.json() as { task: { id: string } };
    const endpoint = tasks + '/' + task.id;
    expect((await fetch(endpoint + '/run', { method: 'POST' })).status).toBe(202);
    const run = await vi.waitFor(async () => {
      const { runs } = await (await fetch(endpoint + '/runs')).json() as { runs: { status: string; summary?: string }[] };
      expect(runs[0]?.status).toMatch(/^(ok|failed)$/);
      return runs[0]!;
    }, { timeout: 15_000 });
    expect(hub.store.listApprovals()).toContainEqual(expect.objectContaining({ status: 'pending', action: 'phone_screen_act' }));
    expect(adbCalls.every((call) => call === 'devices')).toBe(true);
    expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('CASHIER_HARD_FENCE_BLOCKED') });
    expect(run.summary).toBeUndefined();
  }, 30_000);

  it('runs a task through the real agent loop and stores the conversation', async () => {
    let text = '定时回复';
    const streamTurnOverride: WireStreamFn = async (request) => {
      request.onEvent?.({ type: 'text_delta', delta: text });
      return {
        ok: true, text, thinking: '', toolCalls: [], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      } as unknown as Awaited<ReturnType<WireStreamFn>>;
    };
    hub = createOsmatServer({ dataDir: dir, skipAdbProbe: true, streamTurnOverride });
    const { url } = await hub.start(0);
    const send = async (path: string, method = 'GET', body?: unknown) => {
      const res = await fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, data: await res.json() as Record<string, any> };
    };
    expect((await send('/v1/schedules', 'POST', { prompt: 'x' })).status).toBe(400);
    expect((await send('/v1/schedules', 'POST', { prompt: 'x', kind: 'cron', schedule: 'nope' })).status).toBe(400);
    const { data: { task } } = await send('/v1/schedules', 'POST', { name: '晨报', prompt: '写晨报', modelId: 'claude-opus-4.6', kind: 'cron', schedule: '0 9 * * *', timezone: 'Asia/Shanghai' });
    expect((await send(`/v1/schedules/${task.id}/run`, 'POST')).status).toBe(202);
    await vi.waitFor(async () => {
      const { data } = await send(`/v1/schedules/${task.id}/runs`);
      expect(data.runs[0]).toMatchObject({ status: 'ok', summary: '定时回复', trigger: 'manual' });
    }, { timeout: 15_000 });
    const { data: { runs } } = await send(`/v1/schedules/${task.id}/runs`);
    const session = hub.productStore.getSession(runs[0].sessionId)!;
    expect(session.title).toBe('晨报');
    expect(session.entries.map((entry) => entry.kind)).toEqual(expect.arrayContaining(['user', 'assistant']));
    expect(JSON.parse(await readFile(join(dir, 'schedules.json'), 'utf8')).tasks).toHaveLength(1);
    // A run that says nothing must not report what an earlier run said.
    text = '';
    const { data: { task: silent } } = await send('/v1/schedules', 'POST', { prompt: '再来', target: 'session', sessionId: runs[0].sessionId, kind: 'every', schedule: '1h' });
    await send(`/v1/schedules/${silent.id}/run`, 'POST');
    await vi.waitFor(async () => {
      expect((await send(`/v1/schedules/${silent.id}/runs`)).data.runs[0]).toMatchObject({ status: 'ok', sessionId: runs[0].sessionId });
    }, { timeout: 15_000 });
    expect((await send(`/v1/schedules/${silent.id}/runs`)).data.runs[0].summary).toBeUndefined();
    await send(`/v1/schedules/${silent.id}`, 'DELETE');
    expect((await send(`/v1/schedules/${task.id}`, 'DELETE')).status).toBe(200);
    expect((await send('/v1/schedules')).data.tasks).toEqual([]);
  }, 30_000);
});
