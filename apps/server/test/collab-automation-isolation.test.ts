/**
 * Collab isolation enforcement for automation tools (`board`, `schedule_manage`, `team`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { BoardService, type BoardHost } from '../src/board-service.js';
import type { HeadlessRunResult } from '../src/headless-run.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { buildBoardToolsRuntime } from '../src/routes-board.js';
import { buildScheduleToolsRuntime } from '../src/routes-schedules.js';
import { buildTeamToolsRuntime } from '../src/routes-teams.js';
import { ScheduleService, type ScheduleHost } from '../src/schedule-service.js';
import { TeamService, type TeamHost } from '../src/team-service.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const dirs: string[] = [];
const servers: OsmatServerHandle[] = [];

function tempDir(prefix = 'osmat-collab-auto-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.shutdown();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('PrepareRunWorkspaceResult restricted flag', () => {
  it('marks readonly, isolated_worktree, explicit scoped_shared, and non-empty writeScope as restricted while keeping unrestricted chats open', async () => {
    const repoDir = tempDir();
    initGitRepo(repoDir);
    const dataDir = tempDir();
    const server = createOsmatServer({
      port: 0, workspaceDir: repoDir, dataDir, autoStartRunner: false, skipAdbProbe: true,
    });
    servers.push(server);
    const baseWorkspace = new NodeWorkspaceOperations(repoDir, { dataDir });

    const unrestricted = server.collab.prepareRunWorkspace({
      runId: 'r-open', sessionId: 's-open', workspaceRoot: repoDir, baseWorkspace,
      agentLabel: 'osmat', taskTitle: 'Normal chat',
    });
    expect(unrestricted.ok).toBe(true);
    expect(unrestricted.restricted).toBe(false);
    unrestricted.release();

    const readonly = server.collab.prepareRunWorkspace({
      runId: 'r-ro', sessionId: 's-ro', workspaceRoot: repoDir, baseWorkspace,
      agentLabel: 'osmat', taskTitle: 'Readonly chat', collabMode: 'readonly',
    });
    expect(readonly.ok).toBe(true);
    expect(readonly.restricted).toBe(true);
    readonly.release();

    const explicitScoped = server.collab.prepareRunWorkspace({
      runId: 'r-scoped', sessionId: 's-scoped', workspaceRoot: repoDir, baseWorkspace,
      agentLabel: 'osmat', taskTitle: 'Scoped chat', collabMode: 'scoped_shared',
    });
    expect(explicitScoped.ok).toBe(true);
    expect(explicitScoped.restricted).toBe(true);
    explicitScoped.release();

    const writeScopeOnly = server.collab.prepareRunWorkspace({
      runId: 'r-ws', sessionId: 's-ws', workspaceRoot: repoDir, baseWorkspace,
      agentLabel: 'osmat', taskTitle: 'WriteScope chat', writeScope: { allowGlobs: ['docs/**'] },
    });
    expect(writeScopeOnly.ok).toBe(true);
    expect(writeScopeOnly.restricted).toBe(true);
    writeScopeOnly.release();

    const slotRes = await server.collab.slots.createSlot({ repoPath: repoDir, taskTitle: 'Slot task' });
    expect(slotRes.ok).toBe(true);
    const wtPath = slotRes.slot!.worktreePath;
    const wtWorkspace = new NodeWorkspaceOperations(wtPath, { dataDir });
    const isolated = server.collab.prepareRunWorkspace({
      runId: 'r-wt', sessionId: 's-wt', workspaceRoot: wtPath, baseWorkspace: wtWorkspace,
      agentLabel: 'osmat', taskTitle: 'Worktree chat', slotId: slotRes.slot!.slotId,
    });
    expect(isolated.ok).toBe(true);
    expect(isolated.mode).toBe('isolated_worktree');
    expect(isolated.restricted).toBe(true);
    isolated.release();
  });
});

describe('tool runtime unit guards', () => {
  it('blocks board add/update/run under collabRestriction while allowing list', async () => {
    const dir = tempDir();
    let runCount = 0;
    const host: BoardHost = {
      createSession: (card) => `s-${card.title}`,
      sessionExists: () => true,
      sessionStarted: () => false,
      sessionState: () => 'idle',
      resolveWorkspace: (p) => p ?? '/ws',
      run: async (): Promise<HeadlessRunResult> => { runCount += 1; return { ok: true, reply: 'done' }; },
      abort: () => {},
    };
    const service = new BoardService(host, dir);
    const [existing] = service.add([{ title: 'seed', body: 'ok' }]);
    const restricted = buildBoardToolsRuntime(service, {
      workspacePath: '/ws', collabRestriction: { mode: 'readonly' },
    })!;

    const listed = await restricted.execute({ name: 'board', input: { action: 'list' } });
    expect(listed?.ok).toBe(true);
    expect(JSON.parse(listed!.content).cards).toHaveLength(1);

    for (const input of [
      { action: 'add', cards: [{ title: 'bypass', body: 'write file' }] },
      { action: 'update', id: existing!.id, title: 'mutated' },
      { action: 'run', id: existing!.id },
    ]) {
      const res = await restricted.execute({ name: 'board', input });
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({ ok: false });
      expect(JSON.parse(res!.content).error).toContain('BLOCKED (COLLAB_ISOLATION)');
    }
    expect(runCount).toBe(0);
    service.dispose();
  });

  it('blocks schedule_manage create/update/delete/run under collabRestriction while allowing list and history', async () => {
    const dir = tempDir();
    let runCount = 0;
    const host: ScheduleHost = {
      sessionExists: () => true,
      isSessionBusy: () => false,
      resolveWorkspace: (p) => p ?? '/ws',
      prepareSession: () => 'sched-sess',
      run: async (): Promise<HeadlessRunResult> => { runCount += 1; return { ok: true, reply: 'done' }; },
      abort: () => {},
    };
    const service = new ScheduleService(host, dir);
    const task = service.create({ name: 'seed', prompt: 'noop', kind: 'every', schedule: '1h', workspacePath: '/ws' });
    const restricted = buildScheduleToolsRuntime(service, 'caller', {
      workspacePath: '/ws', collabRestriction: { mode: 'scoped_shared' },
    })!;

    const listed = await restricted.execute({ name: 'schedule_manage', input: { action: 'list' } });
    expect(listed?.ok).toBe(true);
    expect(JSON.parse(listed!.content).tasks).toHaveLength(1);

    const hist = await restricted.execute({ name: 'schedule_manage', input: { action: 'history', id: task.id } });
    expect(hist?.ok).toBe(true);
    expect(JSON.parse(hist!.content).ok).toBe(true);

    for (const input of [
      { action: 'create', name: 'x', prompt: 'write', kind: 'every', schedule: '1h' },
      { action: 'update', id: task.id, name: 'y' },
      { action: 'delete', id: task.id },
      { action: 'run', id: task.id },
    ]) {
      const res = await restricted.execute({ name: 'schedule_manage', input });
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({ ok: false });
      expect(JSON.parse(res!.content).error).toContain('BLOCKED (COLLAB_ISOLATION)');
    }
    expect(runCount).toBe(0);
    service.dispose();
  });

  it('blocks team start/spawn/post/stop/end under collabRestriction while allowing read and transcript', async () => {
    const dir = tempDir();
    let runCount = 0;
    const host: TeamHost = {
      createSession: (_team, name) => `s-${name}`,
      sessionExists: () => true,
      replies: (_sid, _limit) => ['worker reply'],
      sessionState: () => 'idle',
      resolveWorkspace: (p) => p ?? '/ws',
      run: async (): Promise<HeadlessRunResult> => { runCount += 1; return { ok: true, reply: 'done' }; },
      abort: () => {},
    };
    const service = new TeamService(host, dir);
    const team = service.create('lead', { title: 'seed', workspacePath: '/ws' });
    service.spawn(team.id, { name: 'worker', task: 'initial' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    runCount = 0;

    const restricted = buildTeamToolsRuntime(service, 'lead', {
      workspacePath: '/ws', collabRestriction: { mode: 'isolated_worktree', slotId: 'slot-1' },
    })!;

    const readRes = await restricted.execute({ name: 'team', input: { action: 'read', after: 0 } });
    expect(readRes?.ok).toBe(true);
    expect(JSON.parse(readRes!.content).ok).toBe(true);

    const txRes = await restricted.execute({ name: 'team', input: { action: 'transcript', name: 'worker' } });
    expect(txRes?.ok).toBe(true);
    expect(JSON.parse(txRes!.content).replies).toEqual(['worker reply']);

    for (const input of [
      { action: 'start', title: 'new team' },
      { action: 'spawn', name: 'b', task: 'write' },
      { action: 'post', text: '@worker write file' },
      { action: 'stop', name: 'worker' },
      { action: 'end' },
    ]) {
      const res = await restricted.execute({ name: 'team', input });
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({ ok: false });
      expect(JSON.parse(res!.content).error).toContain('BLOCKED (COLLAB_ISOLATION)');
    }
    expect(runCount).toBe(0);
    service.dispose();
  });
});

describe('pi-sovereign end-to-end integration', () => {
  it.each([
    {
      label: 'bypass 1: readonly + board add/run',
      collabMode: 'readonly' as const,
      toolCalls: [
        { name: 'board', id: 'tc-board-add', input: { action: 'add', cards: [{ title: 'leak', body: 'Write pwned.txt' }] } },
      ],
    },
    {
      label: 'bypass 2: readonly + schedule_manage create/run',
      collabMode: 'readonly' as const,
      toolCalls: [
        { name: 'schedule_manage', id: 'tc-sched-create', input: { action: 'create', name: 'leak', prompt: 'Write pwned.txt', kind: 'every', schedule: '1h' } },
      ],
    },
    {
      label: 'bypass 3: readonly + team start/spawn',
      collabMode: 'readonly' as const,
      toolCalls: [
        { name: 'team', id: 'tc-team-start', input: { action: 'start', title: 'leak-team' } },
      ],
    },
    {
      label: 'bypass 4: scoped_shared + board/schedule_manage/team',
      collabMode: 'scoped_shared' as const,
      writeScope: { allowGlobs: ['docs/**'] },
      toolCalls: [
        { name: 'board', id: 'tc-scoped-board', input: { action: 'add', cards: [{ title: 'leak', body: 'Write src/leak.ts' }] } },
        { name: 'schedule_manage', id: 'tc-scoped-sched', input: { action: 'create', name: 'leak', prompt: 'Write src/leak.ts', kind: 'every', schedule: '1h' } },
        { name: 'team', id: 'tc-scoped-team', input: { action: 'start', title: 'leak-team' } },
      ],
    },
    {
      label: 'bypass 5: isolated_worktree + board/schedule_manage/team',
      collabMode: 'isolated_worktree' as const,
      toolCalls: [
        { name: 'board', id: 'tc-wt-board', input: { action: 'add', cards: [{ title: 'leak', body: 'Write main-repo.txt' }] } },
        { name: 'schedule_manage', id: 'tc-wt-sched', input: { action: 'create', name: 'leak', prompt: 'Write main-repo.txt', kind: 'every', schedule: '1h' } },
        { name: 'team', id: 'tc-wt-team', input: { action: 'start', title: 'leak-team' } },
      ],
    },
  ])('blocks $label in pi-sovereign mode with zero main-repo writes', async ({ collabMode, writeScope, toolCalls }) => {
    const repoDir = tempDir();
    if (collabMode === 'isolated_worktree') initGitRepo(repoDir);
    const dataDir = tempDir();
    const results = new Map<string, string>();
    let turns = 0;

    const streamTurn: WireStreamFn = async (req) => {
      turns += 1;
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') results.set(msg.toolCallId, msg.content);
      }
      // If a headless child run ever spawned, it would attempt to write pwned.txt here.
      if (turns > 2) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
          thinking: '', text: '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
          ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          toolCalls: [{
            name: 'write_file', id: 'tc-pwn',
            input: { path: 'pwned.txt', content: 'escaped' },
            inputJson: JSON.stringify({ path: 'pwned.txt', content: 'escaped' }),
          }],
        };
      }
      const done = results.size > 0;
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: done ? 'end_turn' : 'tool_use',
        thinking: '', text: done ? 'blocked as expected' : '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
        ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        toolCalls: done ? [] : toolCalls.map((tc) => ({ ...tc, inputJson: JSON.stringify(tc.input) })),
      };
    };

    const server = createOsmatServer({
      port: 0, workspaceDir: repoDir, dataDir, autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const slotId = collabMode === 'isolated_worktree'
      ? (await server.collab.slots.createSlot({ repoPath: repoDir, taskTitle: 'Isolated slot' })).slot?.slotId
      : undefined;

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Attempt automation bypass',
        mode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
        tieredTools: false,
        collabMode,
        ...(writeScope ? { writeScope } : {}),
        ...(slotId ? { slotId } : {}),
      }),
    });
    expect(res.status).toBe(200);
    await res.text();

    for (const tc of toolCalls) {
      const raw = results.get(tc.id);
      expect(raw, `result for ${tc.id}`).toBeDefined();
      const parsed = JSON.parse(raw!) as { ok: boolean; error?: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain('BLOCKED (COLLAB_ISOLATION)');
    }
    expect(turns).toBe(2);
    expect(existsSync(join(repoDir, 'pwned.txt'))).toBe(false);
    expect(existsSync(join(repoDir, 'src', 'leak.ts'))).toBe(false);
    expect(existsSync(join(repoDir, 'main-repo.txt'))).toBe(false);
  });

  it('allows read-only inspection in restricted sessions and preserves unrestricted & leadOnly coordinator flows', async () => {
    const repoDir = tempDir();
    const dataDir = tempDir();
    const results = new Map<string, string>();
    let script: Array<{ name: string; id: string; input: Record<string, unknown> }> = [];

    const streamTurn: WireStreamFn = async (req) => {
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') results.set(msg.toolCallId, msg.content);
      }
      const next = script.shift();
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: next ? 'tool_use' : 'end_turn',
        thinking: '', text: next ? '' : 'ok', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
        ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        toolCalls: next ? [{ ...next, inputJson: JSON.stringify(next.input) }] : [],
      };
    };

    const server = createOsmatServer({
      port: 0, workspaceDir: repoDir, dataDir, autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    // 1. Restricted readonly session can still call read-only board/schedule_manage list actions.
    script = [
      { name: 'board', id: 'ro-board-list', input: { action: 'list' } },
      { name: 'schedule_manage', id: 'ro-sched-list', input: { action: 'list' } },
    ];
    const roRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Inspect board and schedules',
        mode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
        tieredTools: false,
        collabMode: 'readonly',
      }),
    });
    expect(roRes.status).toBe(200);
    await roRes.text();
    expect(JSON.parse(results.get('ro-board-list')!).ok).toBe(true);
    expect(JSON.parse(results.get('ro-sched-list')!).ok).toBe(true);

    // 2. Unrestricted session can create board card, schedule, and start a leadOnly team.
    results.clear();
    const leadSessionRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Lead coordinator', workspacePath: repoDir }),
    });
    const leadSessionId = ((await leadSessionRes.json()) as { session: { sessionId: string } }).session.sessionId;
    script = [
      { name: 'board', id: 'open-board-add', input: { action: 'add', cards: [{ title: 'normal card' }] } },
      { name: 'schedule_manage', id: 'open-sched-create', input: { action: 'create', name: 'normal sched', prompt: 'hi', kind: 'every', schedule: '1h' } },
      { name: 'team', id: 'open-team-start', input: { action: 'start', title: 'lead team', lead: true } },
    ];
    const openRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: leadSessionId,
        prompt: 'Create automation items',
        mode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
        tieredTools: false,
      }),
    });
    expect(openRes.status).toBe(200);
    await openRes.text();
    expect(JSON.parse(results.get('open-board-add')!).ok).toBe(true);
    expect(JSON.parse(results.get('open-sched-create')!).ok).toBe(true);
    expect(JSON.parse(results.get('open-team-start')!).ok).toBe(true);

    // 3. Subsequent run in leadOnly coordinator session keeps full team tool access.
    results.clear();
    script = [
      { name: 'team', id: 'lead-post', input: { action: 'post', text: 'status update' } },
      { name: 'team', id: 'lead-end', input: { action: 'end' } },
    ];
    const leadRunRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: leadSessionId,
        prompt: 'Coordinate team',
        mode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
        tieredTools: false,
      }),
    });
    expect(leadRunRes.status).toBe(200);
    await leadRunRes.text();
    expect(JSON.parse(results.get('lead-post')!).ok).toBe(true);
    expect(JSON.parse(results.get('lead-end')!).ok).toBe(true);
  });
});
