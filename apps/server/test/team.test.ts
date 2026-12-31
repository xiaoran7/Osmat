import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTeam, SessionTreeEntry, WireStreamFn } from '@osmat/protocol';
import type { HeadlessRunResult } from '../src/headless-run.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { buildTeamToolsRuntime, finalReplies, leadRunLimits } from '../src/routes-teams.js';
import { TeamService, type TeamHost } from '../src/team-service.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'osmat-team-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function harness() {
  let now = Date.parse('2026-12-25T00:00:00Z');
  const running = new Map<string, { runId: string; prompt: string; finish: (result: HeadlessRunResult) => void }>();
  const busy = new Set<string>();
  const deleted = new Set<string>();
  const started: Array<{ sessionId: string; prompt: string; workspacePath?: string }> = [];
  const host: TeamHost = {
    createSession: (_team, name) => `s-${name}`,
    sessionExists: (id) => !deleted.has(id),
    replies: (id, limit) => [`${id} 最近 ${limit} 条`],
    sessionState: (id) => (running.has(id) || busy.has(id) ? 'running' : 'idle'),
    resolveWorkspace: (path) => (path === '/gone' ? null : path ?? '/default'),
    run: (sessionId, runId, prompt, workspacePath) => new Promise((resolve) => {
      started.push({ sessionId, prompt, workspacePath });
      running.set(sessionId, { runId, prompt, finish: (result) => { running.delete(sessionId); resolve(result); } });
    }),
    abort: (sessionId) => {
      busy.delete(sessionId);
      running.get(sessionId)?.finish({ ok: false, error: 'aborted' });
    },
  };
  const finish = async (sessionId: string, result: HeadlessRunResult = { ok: true, reply: '好了' }) => {
    running.get(sessionId)!.finish(result);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { open: () => new TeamService(host, dir, () => now), advance: (ms: number) => { now += ms; }, running, busy, deleted, started, finish };
}

const MINUTE = 60_000;

describe('TeamService', () => {
  it('waits for a durable wake before spending budget or starting a member', async () => {
    const h = harness();
    const service = h.open();
    h.busy.add('s-a');
    const { id } = service.create('lead', { title: 'x' });
    service.spawn(id, { name: 'a', task: '改接口' });
    h.busy.clear();
    const before = service.get(id);
    const file = join(dir, 'teams.json');
    await rename(file, file + '.bak');
    await mkdir(file);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      service.tick();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(h.started).toHaveLength(0);
    expect(service.get(id)).toEqual(before);

    await rm(file, { recursive: true });
    await rename(file + '.bak', file);
    service.tick();
    expect(h.started).toHaveLength(1);
    expect(service.get(id).runsLeft).toBe(59);
    expect(service.get(id).members[1]).toMatchObject({ state: 'running', seenSeq: 1, briefed: true });
    service.dispose();
    const restarted = h.open();
    h.running.clear();
    restarted.tick();
    expect(h.started.filter((run) => run.sessionId === 's-a')).toHaveLength(1);
    restarted.dispose();
  });

  it('delivers board messages again when a user message replaced the run', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: '改接口' });
    await h.finish('s-a', { ok: false, superseded: true });
    expect(service.get(team.id).posts).toHaveLength(1);
    expect(h.started[1]!.prompt).toBe(h.started[0]!.prompt);
    service.dispose();
  });

  it('keeps done state and skips redelivery when superseded after posting [done]', async () => {
    const h = harness();
    const service = h.open();
    h.busy.add('lead');
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: '改接口' });
    service.post(team.id, 'a', '[done] 接口改好了');
    await h.finish('s-a', { ok: false, superseded: true });
    service.tick();
    expect(h.started.filter((run) => run.sessionId === 's-a')).toHaveLength(1);
    expect(service.get(team.id).members[1]).toMatchObject({ state: 'done', briefed: true });
    expect(service.get(team.id).runsLeft).toBe(59);
    service.dispose();
  });

  it('settles to idle without redelivering when superseded after a non-[done] board post', async () => {
    const h = harness();
    const service = h.open();
    h.busy.add('lead');
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: '改接口' });
    service.post(team.id, 'a', '@coordinator 需要确认字段名');
    await h.finish('s-a', { ok: false, superseded: true });
    service.tick();
    expect(h.started.filter((run) => run.sessionId === 's-a')).toHaveLength(1);
    expect(service.get(team.id).members[1]).toMatchObject({ state: 'idle', briefed: true });
    expect(service.get(team.id).runsLeft).toBe(59);
    service.dispose();
  });

  it('still wakes a done worker when the coordinator posts a new @name follow-up', async () => {
    const h = harness();
    const service = h.open();
    h.busy.add('lead');
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: '改接口' });
    service.post(team.id, 'a', '[done] 接口改好了');
    await h.finish('s-a', { ok: false, superseded: true });
    expect(service.get(team.id).members[1]!.state).toBe('done');
    service.post(team.id, 'coordinator', '@a 补充单测');
    const runsA = h.started.filter((run) => run.sessionId === 's-a');
    expect(runsA).toHaveLength(2);
    expect(runsA[1]!.prompt).toContain('补充单测');
    expect(runsA[1]!.prompt).not.toContain('You are "a", a member of an agent team');
    expect(service.get(team.id).members[1]!.state).toBe('running');
    service.dispose();
  });

  it('runs members in the team workspace whatever their conversation was switched to', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x', workspacePath: '/repo' });
    service.spawn(team.id, { name: 'a', task: 't' });
    await h.finish('s-a');
    expect(h.started.map((run) => run.workspacePath)).toEqual(['/repo', '/repo']);
    service.dispose();
  });

  it('fixes the default workspace when the conversation has none, and refuses an unregistered one', async () => {
    const h = harness();
    const service = h.open();
    expect(() => service.create('lead', { title: 'x', workspacePath: '/gone' })).toThrow(/没有登记/);
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    await h.finish('s-a');
    expect(h.started.map((run) => run.workspacePath)).toEqual(['/default', '/default']);
    service.dispose();
  });

  it('stops a member that is running from its own conversation', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    await h.finish('s-a');
    h.busy.add('s-a');
    service.stopMember(team.id, 'a');
    expect(h.busy.has('s-a')).toBe(false);
    service.dispose();
  });

  it('sends a completion report to the coordinator even when it mentions someone else', () => {
    const service = harness().open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    service.spawn(team.id, { name: 'b', task: 't' });
    expect(service.post(team.id, 'a', '[done] 接口好了，@b 可以接着测').to).toEqual(['b', 'coordinator']);
    expect(service.post(team.id, 'a', '@b 看一下').to).toEqual(['b']);
    service.dispose();
  });

  it('wakes the coordinator for a note without a mention and still delivers the final reply', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    expect(service.post(team.id, 'a', '需要确认接口名').to).toEqual(['coordinator']);
    expect(service.post(team.id, 'coordinator', '先记一下').to).toEqual([]);
    service.tick();
    expect(h.started.at(-1)).toMatchObject({ sessionId: 'lead' });
    await h.finish('s-a', { ok: true, reply: '查完了' });
    expect(service.get(team.id).posts.at(-1)).toMatchObject({ kind: 'result', to: ['coordinator'], text: 'a: 查完了' });
    service.dispose();
  });

  it('counts a report whose recipient was stopped afterwards, but not a self mention', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    service.spawn(team.id, { name: 'b', task: 't' });
    service.post(team.id, 'a', '@b 接口已改好');
    service.stopMember(team.id, 'b');
    await h.finish('s-a', { ok: true, reply: '查完了' });
    expect(service.get(team.id).posts.filter((post) => post.kind === 'result')).toHaveLength(0);

    service.spawn(team.id, { name: 'c', task: 't' });
    service.post(team.id, 'c', '@c 记一下进度');
    await h.finish('s-c', { ok: true, reply: '做完了' });
    expect(service.get(team.id).posts.at(-1)).toMatchObject({ kind: 'result', text: 'c: 做完了' });
    service.dispose();
  });

  it('does not repeat the final reply after a [done] report', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    service.post(team.id, 'a', '[done] 查完了');
    await h.finish('s-a', { ok: true, reply: '查完了' });
    expect(service.get(team.id).posts.filter((post) => post.kind === 'result')).toHaveLength(0);
    service.dispose();
  });

  it('keeps a stopped member stopped when its conversation reports later', () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 't' });
    service.stopMember(team.id, 'a');
    service.post(team.id, 'a', '[done] 手动做完了');
    service.post(team.id, 'coordinator', '@a 再来');
    service.tick();
    expect(service.get(team.id).members[1]!.state).toBe('stopped');
    expect(h.started.filter((run) => run.sessionId === 's-a')).toHaveLength(1);
    service.dispose();
  });

  it('briefs a new member and hands its report to the coordinator once it is free', async () => {
    const h = harness();
    const service = h.open();
    h.busy.add('lead');
    const team = service.create('lead', { title: '修复登录' });
    service.spawn(team.id, { name: 'api', task: '改接口' });
    expect(h.started[0]).toMatchObject({ sessionId: 's-api' });
    expect(h.started[0]!.prompt).toContain('改接口');
    expect(h.started[0]!.prompt).toContain('[done]');
    service.post(team.id, 'api', '[done] 接口已改');
    await h.finish('s-api');
    expect(h.started).toHaveLength(1);
    expect(service.get(team.id).members[1]!.state).toBe('done');
    h.busy.delete('lead');
    service.tick();
    expect(h.started[1]).toMatchObject({ sessionId: 'lead' });
    expect(h.started[1]!.prompt).toContain('api: [done] 接口已改');
    service.dispose();
  });

  it('forwards the final reply of a member that posted nothing, and reports failures', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    await h.finish('s-a', { ok: true, reply: '查到了原因' });
    expect(service.get(team.id).posts.at(-1)).toMatchObject({ kind: 'result', to: ['coordinator'], text: 'a: 查到了原因' });
    await h.finish('lead');
    service.post(team.id, 'coordinator', '@a 继续');
    await h.finish('s-a', { ok: false, error: '额度不足' });
    expect(service.get(team.id).posts.at(-1)).toMatchObject({ kind: 'error', to: ['coordinator'] });
    expect(service.get(team.id).members[1]!.state).toBe('failed');
    service.dispose();
  });

  it('delivers messages that arrive during a run in the next run, once', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    service.spawn(team.id, { name: 'b', task: 'tb' });
    service.post(team.id, 'b', '@a 接口改名了');
    service.post(team.id, 'coordinator', '邮箱 me@a.com 不算提及');
    expect(h.started.map((run) => run.sessionId)).toEqual(['s-a', 's-b']);
    await h.finish('s-a');
    const second = h.started.filter((run) => run.sessionId === 's-a');
    expect(second).toHaveLength(2);
    expect(second[1]!.prompt).toContain('接口改名了');
    expect(second[1]!.prompt).not.toContain('tb\n\nYou are');
    await h.finish('s-a');
    expect(h.started.filter((run) => run.sessionId === 's-a')).toHaveLength(2);
    service.dispose();
  });

  it('stops a member without waking the coordinator, and ends the team', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    service.spawn(team.id, { name: 'b', task: 'tb' });
    service.stopMember(team.id, 'a');
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.running.has('s-a')).toBe(false);
    expect(service.get(team.id).members[1]!.state).toBe('stopped');
    service.end(team.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.running.size).toBe(0);
    expect(h.started.some((run) => run.sessionId === 'lead')).toBe(false);
    expect(() => service.post(team.id, 'user', '在吗')).toThrow('已经结束');
    expect(service.membership('lead')).toBeNull();
    service.dispose();
  });

  it('ends the team when the coordinator conversation is deleted', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    service.spawn(team.id, { name: 'b', task: 'tb' });
    h.deleted.add('lead');
    await h.finish('s-a');
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.get(team.id).status).toBe('ended');
    expect(h.running.size).toBe(0);
    service.dispose();
  });

  it.each(['manual', 'deleted coordinator'])('retains the last 20 teams in closing order (%s)', (reason) => {
    const h = harness();
    const service = h.open();
    const first = service.create('lead', { title: 'long-lived' });
    const next = service.create('other', { title: 'other' });
    for (let i = 0; i < 20; i++) service.end(service.create('temp', { title: String(i) }).id);
    if (reason === 'manual') {
      service.end(first.id);
    } else {
      h.busy.add('lead');
      h.busy.add('other');
      service.post(first.id, 'user', 'x');
      service.post(next.id, 'user', 'y');
      h.deleted.add('lead');
      h.busy.clear();
      service.tick();
      expect(h.running.has('other')).toBe(true);
    }
    expect(service.get(first.id).status).toBe('ended');
    const ended = service.list().filter((team) => team.status === 'ended');
    expect(ended).toHaveLength(20);
    expect(ended[0]!.id).toBe(first.id);
    expect(ended.at(-1)!.title).toBe('1');
    service.dispose();
  });

  it('settles a coordinator that ends the team during its own wake-up', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    await h.finish('s-a');
    expect(h.running.has('lead')).toBe(true);
    service.end(team.id);
    await h.finish('lead');
    expect(service.get(team.id).members[0]!.state).toBe('idle');
    service.dispose();
  });

  it('reminds the coordinator about a stall at most three times', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    await h.finish('s-a');
    await h.finish('lead');
    const stalls = () => service.get(team.id).posts.filter((post) => post.kind === 'stall').length;
    h.advance(2 * MINUTE);
    service.tick();
    expect(stalls()).toBe(0);
    for (let round = 0; round < 6; round += 1) {
      h.advance(11 * MINUTE);
      service.tick();
      service.tick();
      if (h.running.has('lead')) await h.finish('lead');
    }
    expect(stalls()).toBe(3);
    service.dispose();
  });

  it('pauses when the run budget is spent and continues after the user resumes', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    for (let round = 0; round < 80 && h.running.size > 0; round += 1) {
      const id = [...h.running.keys()][0]!;
      if (id === 'lead') service.post(team.id, 'coordinator', '@a 再来');
      await h.finish(id);
    }
    expect(service.get(team.id).status).toBe('paused');
    expect(h.started).toHaveLength(60);
    service.resume(team.id);
    expect(h.started).toHaveLength(61);
    service.dispose();
  });

  it('refunds runsLeft across superseded wakes, clamps after resume, and keeps paused teams paused', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    for (let i = 0; i < 3; i += 1) await h.finish('s-a', { ok: false, superseded: true });
    await h.finish('s-a', { ok: true, reply: '好了' });
    await h.finish('lead', { ok: true, reply: '收到' });
    expect(service.get(team.id).runsLeft).toBe(58);

    // Exhaust budget while worker `b` is still in-flight so the team pauses.
    service.spawn(team.id, { name: 'b', task: 'tb' });
    for (let round = 0; round < 60 && service.get(team.id).status === 'active'; round += 1) {
      const id = [...h.running.keys()].find((key) => key !== 's-b');
      if (!id) {
        service.post(team.id, 'coordinator', '@a 再来');
        continue;
      }
      if (id === 'lead') service.post(team.id, 'coordinator', '@a 再来');
      await h.finish(id);
    }
    expect(service.get(team.id).status).toBe('paused');
    expect(service.get(team.id).runsLeft).toBe(0);
    await h.finish('s-b', { ok: false, superseded: true });
    expect(service.get(team.id).status).toBe('paused');
    expect(service.get(team.id).runsLeft).toBe(1);

    // Resume resets runsLeft to 60; a superseded run settling afterward stays capped at 60.
    service.resume(team.id);
    expect(h.running.has('s-b')).toBe(true);
    service.resume(team.id);
    h.busy.add('s-b');
    await h.finish('s-b', { ok: false, superseded: true });
    expect(service.get(team.id).runsLeft).toBe(60);
    h.busy.delete('s-b');
    service.dispose();
  });

  it('does not refund an old budget cycle into a resumed cycle that already spent budget, while still redelivering', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x' });
    service.spawn(team.id, { name: 'a', task: 'ta' });
    service.spawn(team.id, { name: 'b', task: 'tb' });
    const firstPromptB = h.started.find((run) => run.sessionId === 's-b')!.prompt;

    // Exhaust the first budget cycle while worker `b` stays in-flight from generation 0.
    for (let round = 0; round < 65 && service.get(team.id).status === 'active'; round += 1) {
      const id = [...h.running.keys()].find((key) => key !== 's-b');
      if (!id) {
        service.post(team.id, 'coordinator', '@a 再来');
        continue;
      }
      if (id === 'lead') service.post(team.id, 'coordinator', '@a 再来');
      await h.finish(id);
    }
    expect(service.get(team.id).status).toBe('paused');
    expect(service.get(team.id).runsLeft).toBe(0);
    expect(h.running.has('s-b')).toBe(true);

    // Resume starts a new budget cycle and immediately wakes the pending member (runsLeft: 60 -> 59).
    service.resume(team.id);
    expect(service.get(team.id).status).toBe('active');
    expect(service.get(team.id).runsLeft).toBe(59);

    // Old-cycle `s-b` is superseded: it must not refund into the new cycle (stays 59), but must redeliver once free.
    h.busy.add('s-b');
    await h.finish('s-b', { ok: false, superseded: true });
    expect(service.get(team.id).runsLeft).toBe(59);

    h.busy.delete('s-b');
    service.tick();
    expect(h.running.has('s-b')).toBe(true);
    expect(h.started.filter((run) => run.sessionId === 's-b').at(-1)!.prompt).toContain(firstPromptB);
    expect(service.get(team.id).runsLeft).toBe(58);

    // A superseded run belonging to the new cycle still refunds its own budget slot (58 -> 59).
    h.busy.add('s-b');
    await h.finish('s-b', { ok: false, superseded: true });
    expect(service.get(team.id).runsLeft).toBe(59);
    h.busy.delete('s-b');
    service.dispose();
  });

  it('marks runs cut off by a restart as failed and tells the coordinator', () => {
    const h = harness();
    const first = h.open();
    const team = first.create('lead', { title: 'x' });
    first.spawn(team.id, { name: 'a', task: 'ta' });
    first.dispose();
    h.running.clear();
    const second = h.open();
    expect(second.get(team.id).members[1]!.state).toBe('failed');
    second.tick();
    expect(h.started.at(-1)).toMatchObject({ sessionId: 'lead' });
    second.dispose();
  });

  it('sets an unreadable file aside and rejects bad member names', async () => {
    await writeFile(join(dir, 'teams.json'), '{broken');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    const service = h.open();
    expect(service.list()).toEqual([]);
    log.mockRestore();
    const team = service.create('lead', { title: 'x' });
    for (const name of ['', 'all', 'user', '9a', 'a b']) expect(() => service.spawn(team.id, { name, task: 't' })).toThrow();
    service.spawn(team.id, { name: 'a', task: 't' });
    expect(() => service.spawn(team.id, { name: 'A', task: 't' })).toThrow('已存在');
    service.dispose();
  });

  it('lets only the coordinator manage members through the tool', async () => {
    const h = harness();
    const service = h.open();
    const call = async (sessionId: string, input: Record<string, unknown>) =>
      JSON.parse((await buildTeamToolsRuntime(service, sessionId)!.execute({ name: 'team', input }))!.content) as Record<string, any>;
    expect((await call('lead', { action: 'post', text: 'hi' })).ok).toBe(false);
    expect((await call('lead', { action: 'start', title: '目标' })).ok).toBe(true);
    expect((await call('lead', { action: 'spawn', name: 'a', task: 't' })).ok).toBe(true);
    expect((await call('s-a', { action: 'spawn', name: 'b', task: 't' })).ok).toBe(false);
    expect((await call('s-a', { action: 'start', title: '另一个' })).ok).toBe(false);
    expect(await call('s-a', { action: 'post', text: '@coordinator 要密钥' })).toMatchObject({ ok: true, woke: ['coordinator'] });
    expect((await call('lead', { action: 'read', after: 1 })).posts).toHaveLength(1);
    service.dispose();
  });
});

describe('lead mode', () => {
  it('reads only final answers on the current branch of a member conversation', () => {
    const entry = (id: string, parentId: string | null, content: string, extra: Partial<SessionTreeEntry> = {}): SessionTreeEntry =>
      ({ id, parentId, timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content, ...extra });
    const entries = [
      entry('u', null, '任务', { kind: 'user' }),
      entry('p', 'u', '我先看看', { toolCalls: [{ id: 'c', name: 'read_file', input: {} }] }),
      entry('a', 'p', '答复'),
      entry('u2', 'a', '继续', { kind: 'user' }),
      entry('p2', 'u2', '完整汇报', { toolCalls: [{ id: 'c2', name: 'team', input: {} }] }),
      entry('z2', 'p2', ''),
      entry('u3', 'z2', '再来', { kind: 'user' }),
      entry('p3', 'u3', '开始处理', { toolCalls: [{ id: 'c3', name: 'read_file', input: {} }] }),
      entry('e', 'p3', '模型报错', { toolStatus: 'failed' }),
      entry('old', 'u', '另一分支'),
    ];
    expect(finalReplies({ entries, activeLeafId: 'e' }, 3)).toEqual(['答复', '完整汇报']);
    // Stopped or out of turns: the run ends on a turn that still called a tool.
    expect(finalReplies({ entries, activeLeafId: 'p3' }, 1)).toEqual(['完整汇报']);
    const steered = [
      ...entries,
      entry('s', 'p3', '只改接口', { kind: 'user', title: 'Live Steer Instruction' }),
      entry('f', 's', '只改了接口'),
    ];
    expect(finalReplies({ entries: steered, activeLeafId: 'f' }, 3)).toEqual(['答复', '完整汇报', '只改了接口']);
  });

  it('limits only the coordinator, and only while it is switched on', async () => {
    const h = harness();
    const service = h.open();
    const team = service.create('lead', { title: 'x', leadOnly: true });
    service.spawn(team.id, { name: 'a', task: 't' });
    const limits = leadRunLimits(service, 'lead')!;
    expect(limits.toolNames.has('team')).toBe(true);
    for (const name of ['write_file', 'edit_file', 'exec_shell', 'bg_process', 'codemode', 'delegate_subagent', 'desktop_act', 'schedule_manage']) expect(limits.toolNames.has(name)).toBe(false);
    expect(leadRunLimits(service, 's-a')).toBeNull();
    const read = await buildTeamToolsRuntime(service, 'lead')!.execute({ name: 'team', input: { action: 'transcript', name: '@a' } });
    expect(JSON.parse(read!.content).replies).toEqual(['s-a 最近 3 条']);
    service.setLeadOnly(team.id, false);
    expect(leadRunLimits(service, 'lead')).toBeNull();
    service.dispose();
  });
});

describe('hub integration', () => {
  let hub: OsmatServerHandle | undefined;
  afterEach(async () => { await hub?.shutdown(); hub = undefined; });

  it('runs an assignment again when a user message replaced it and finished first', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const script = [{ action: 'start', title: '目标' }, { action: 'spawn', name: 'docs', task: '写文档' }];
    let assignments = 0;
    const streamTurnOverride: WireStreamFn = async (request) => {
      const input = script.shift();
      if (!input && JSON.stringify(request.messages.at(-1)).includes('coordinator: 写文档') && ++assignments === 1) await held;
      if (!input) request.onEvent?.({ type: 'text_delta', delta: '回复' });
      return {
        ok: true, text: input ? '' : '回复', thinking: '', stopReason: input ? 'tool_use' : 'end_turn',
        toolCalls: input ? [{ id: `call-${input.action}`, name: 'team', input }] : [],
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      } as unknown as Awaited<ReturnType<WireStreamFn>>;
    };
    hub = createOsmatServer({ dataDir: dir, skipAdbProbe: true, streamTurnOverride });
    const { url } = await hub.start(0);
    const lead = hub.productStore.createSession({ title: '主会话', modelId: 'claude-opus-4.6' }).sessionId;
    const send = async (sessionId: string, prompt: string) => (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, prompt, permissionPolicy: 'full' }),
    })).text();
    const board = async () => (await (await fetch(`${url}/v1/teams`)).json() as { teams: AgentTeam[] }).teams[0]!;
    await send(lead, '组队');
    await vi.waitFor(() => expect(assignments).toBe(1), { timeout: 10_000 });
    await send((await board()).members[1]!.sessionId, '你好');
    release();
    await vi.waitFor(() => expect(assignments).toBe(2), { timeout: 10_000 });
    expect((await board()).posts.some((post) => post.kind === 'error')).toBe(false);
  }, 30_000);

  it('runs a member through the real agent loop and wakes the coordinator conversation', async () => {
    const offered: string[][] = [];
    const script: Array<Record<string, string>> = [
      { action: 'start', title: '目标' },
      { action: 'spawn', name: 'docs', task: '写文档' },
    ];
    const streamTurnOverride: WireStreamFn = async (request) => {
      offered.push((request.tools ?? []).map((tool) => tool.name));
      const input = script.shift();
      if (!input) request.onEvent?.({ type: 'text_delta', delta: '成员回复' });
      return {
        ok: true, text: input ? '' : '成员回复', thinking: '',
        toolCalls: input ? [{ id: `call-${input.action}`, name: input.command ? 'exec_shell' : 'team', input }] : [],
        stopReason: input ? 'tool_use' : 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      } as unknown as Awaited<ReturnType<WireStreamFn>>;
    };
    hub = createOsmatServer({ dataDir: dir, skipAdbProbe: true, streamTurnOverride });
    const { url } = await hub.start(0);
    const lead = hub.productStore.createSession({ title: '主会话', modelId: 'claude-opus-4.6' }).sessionId;
    await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: lead, prompt: '组队写文档' }),
    })).text();
    const { teams: [team] } = await (await fetch(`${url}/v1/teams`)).json() as { teams: Array<{ id: string }> };
    if (!team) throw new Error('team was not created');
    await vi.waitFor(async () => {
      const res = await fetch(`${url}/v1/teams/${team.id}`);
      const { team: view } = await res.json() as { team: { posts: Array<{ kind: string; text: string }>; members: Array<{ state: string }> } };
      expect(view.posts.some((post) => post.kind === 'result' && post.text === 'docs: 成员回复')).toBe(true);
      expect(view.members[0]!.state).toBe('idle');
      const wake = hub!.productStore.getSession(lead)!.entries.filter((entry) => entry.kind === 'user');
      expect(wake.at(-1)!.content).toContain('docs: 成员回复');
    }, { timeout: 15_000 });
    const lead1 = await fetch(`${url}/v1/teams/${team.id}/lead`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":true}' });
    expect(lead1.status).toBe(200);
    script.push({ command: 'echo hi' });
    const events = await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: lead, prompt: '直接改吧', permissionPolicy: 'full' }),
    })).text();
    expect(events).toContain('[UNAUTHORIZED_TOOL] Tool \\"exec_shell\\"');
    expect(offered.at(-1)).toContain('team');
    expect(offered.at(-1)).not.toContain('exec_shell');
    expect((await fetch(`${url}/v1/teams/${team.id}/end`, { method: 'POST' })).status).toBe(200);
    expect(JSON.parse(await readFile(join(dir, 'teams.json'), 'utf8')).teams[0].status).toBe('ended');
  }, 30_000);
});
