/**
 * Integration tests for Multi-Agent RepoArbiter (SQLite WAL + Intent-CAS + WriteScope + Resource Locks),
 * Real Git WorktreeSlotManager (`.worktreeinclude`, Junction safety, Overlap Radar, Sequential Merge Queue),
 * and `/v1/collab/*` + `/v1/arbiter/*` HTTP APIs (`v276-collab-arbiter-and-worktree.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';
import { createServerHostToolHandlers } from '../src/production-executors.js';
import { ArbiterWorkspaceOps, RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const tempDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRealGitRepo(): string {
  const repo = makeTempDir('osmat-collab-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  return "v1";\n}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'shared.ts'), 'export const VERSION = 1;\nexport const MODE = "base";\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);
  return repo;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.shutdown();
  }
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('RepoArbiter & ArbiterWorkspaceOps (Anti-Clobber & Anti-Revert Kernel)', () => {
  it('blocks stale-read overwrite and injects teammate intent to prevent ping-pong reverts', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-arbiter-data-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    // Single shared underlying NodeWorkspaceOperations (reproducing real server pool)
    const sharedOps = new NodeWorkspaceOperations(repo, { dataDir });

    arbiter.acquireLease({
      runId: 'run-a',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: '修复 401 续期',
      intentSummary: '新增 401 静默续期并升级 login 返回 v2',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    arbiter.acquireLease({
      runId: 'run-b',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-B',
      taskTitle: '优化日志',
      intentSummary: '在 login 尾部追加耗时日志',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });

    const opsA = new ArbiterWorkspaceOps(sharedOps, { arbiter, runId: 'run-a', repoKey });
    const opsB = new ArbiterWorkspaceOps(sharedOps, { arbiter, runId: 'run-b', repoKey });

    // Both Agent-A and Agent-B read v1 concurrently
    const readA = await opsA.readFile({ path: 'src/auth.ts' });
    const readB = await opsB.readFile({ path: 'src/auth.ts' });
    expect(readA.ok && readB.ok).toBe(true);

    // Agent-A edits first -> succeeds and records intent in ledger
    const editA = await opsA.editFile({
      path: 'src/auth.ts',
      oldText: 'return "v1";',
      newText: 'return "v2-refresh";',
    });
    expect(editA.ok).toBe(true);

    // Agent-B attempts stale write using its old v1 context -> MUST BE BLOCKED with Agent-A's intent!
    const staleWriteB = await opsB.writeFile({
      path: 'src/auth.ts',
      content: 'export function login() {\n  return "v1";\n}\n',
    });
    expect(staleWriteB.ok).toBe(false);
    expect(staleWriteB.error).toContain('STALE_READ_CONFLICT');
    expect(staleWriteB.error).toContain('新增 401 静默续期并升级 login 返回 v2');
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('v2-refresh');

    // Once Agent-B re-reads v2, merging while preserving Agent-A's edit succeeds
    const freshB = await opsB.readFile({ path: 'src/auth.ts' });
    expect(freshB.content).toContain('v2-refresh');
    const mergedB = await opsB.editFile({
      path: 'src/auth.ts',
      oldText: 'return "v2-refresh";',
      newText: 'console.info("login");\n  return "v2-refresh";',
    });
    expect(mergedB.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('v2-refresh');
  });

  it('rejects overlapping shared leases, blocks hotspot writes, blocks destructive git, and enforces resource locks', async () => {
    const repo = initRealGitRepo();
    const arbiter = new RepoArbiter();
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    const lease1 = arbiter.acquireLease({
      runId: 'run-1',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'osmat-1',
      taskTitle: 'Edit src',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(lease1.ok).toBe(true);

    // Overlapping shared lease must be rejected
    const overlap = arbiter.acquireLease({
      runId: 'run-2',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'osmat-2',
      taskTitle: 'Also edit src',
      writeScope: { allowGlobs: ['src/auth.ts'] },
    });
    expect(overlap.ok).toBe(false);
    expect(overlap.code).toBe('LEASE_SCOPE_OVERLAP');

    // Disjoint shared lease succeeds
    const disjoint = arbiter.acquireLease({
      runId: 'run-3',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'osmat-3',
      taskTitle: 'Edit docs',
      writeScope: { allowGlobs: ['docs/**'] },
    });
    expect(disjoint.ok).toBe(true);

    // Hotspot + out-of-scope + destructive git check through ArbiterWorkspaceOps
    const ops1 = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(repo), { arbiter, runId: 'run-1', repoKey });
    const outRes = await ops1.writeFile({ path: 'docs/readme.md', content: 'nope' });
    expect(outRes.ok).toBe(false);
    expect(outRes.error).toContain('writeScope');

    const badGit = await ops1.execShell({ command: 'git reset --hard HEAD' });
    expect(badGit.ok).toBe(false);
    expect(badGit.exitCode).toBe(126);

    // Resource lock prevents concurrent vitest contention and auto-releases when holder lease exits
    const lock1 = arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-1' });
    expect(lock1.ok).toBe(true);
    const lock2 = arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-3' });
    expect(lock2.ok).toBe(false);
    expect(lock2.code).toBe('RESOURCE_LOCKED');

    arbiter.releaseLease('run-1');
    const lock3 = arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-3' });
    expect(lock3.ok).toBe(true);
  });
});

describe('WorktreeSlotManager (Real Git Worktree, Junction Safety, Radar & Sequential Merge)', () => {
  it('creates isolated slot outside repo, copies .worktreeinclude, safely unlinks node_modules junction without harming main', async () => {
    const repo = initRealGitRepo();
    const worktreesRoot = makeTempDir('osmat-wt-root-');
    writeFileSync(join(repo, '.env'), 'SECRET_FLAG=keep_local\n', 'utf8');
    writeFileSync(join(repo, '.worktreeinclude'), '# local config\n.env\n', 'utf8');
    mkdirSync(join(repo, 'node_modules', 'demo-pkg'), { recursive: true });
    const sentinel = join(repo, 'node_modules', 'demo-pkg', 'sentinel.txt');
    writeFileSync(sentinel, 'DO_NOT_DELETE_MAIN_DEPS', 'utf8');

    const arbiter = new RepoArbiter();
    activeClosables.push(arbiter);
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    activeClosables.push(mgr);

    const created = await mgr.createSlot({ repoPath: repo, taskTitle: 'Isolated Env Test', intentSummary: 'Test env & junction' });
    expect(created.ok).toBe(true);
    const slot = created.slot!;
    expect(slot.copiedIncludes).toContain('.env');
    expect(readFileSync(join(slot.worktreePath, '.env'), 'utf8')).toContain('SECRET_FLAG=keep_local');
    expect(slot.linkedNodeModules).toBe(true);
    expect(existsSync(join(slot.worktreePath, 'node_modules', 'demo-pkg', 'sentinel.txt'))).toBe(true);

    // Linked worktree resolves to exact same canonical repoKey as main repo
    expect(resolveCanonicalRepoIdentity(slot.worktreePath).repoKey).toBe(resolveCanonicalRepoIdentity(repo).repoKey);

    // Removing slot MUST unlink junction safely without deleting main repo's node_modules!
    const rm = await mgr.removeSlot(slot.slotId);
    expect(rm.ok).toBe(true);
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('DO_NOT_DELETE_MAIN_DEPS');
  });

  it('detects cross-worktree overlaps in real time, merges non-conflicting slots sequentially, and safely aborts conflicting rebase', async () => {
    const repo = initRealGitRepo();
    const worktreesRoot = makeTempDir('osmat-wt-merge-');
    const arbiter = new RepoArbiter();
    activeClosables.push(arbiter);
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    activeClosables.push(mgr);

    const s1 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Feature A', intentSummary: 'Add feature A helper' })).slot!;
    const s2 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Feature B', intentSummary: 'Add feature B helper' })).slot!;
    const s3 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Shared Edit', intentSummary: 'Switch MODE to slot3' })).slot!;

    writeFileSync(join(s1.worktreePath, 'src', 'feature-a.ts'), 'export const A = 1;\n', 'utf8');
    writeFileSync(join(s2.worktreePath, 'src', 'feature-b.ts'), 'export const B = 2;\n', 'utf8');
    // Both s1 and s3 touch src/shared.ts -> radar must catch overlap BEFORE merge!
    writeFileSync(join(s1.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 2;\nexport const MODE = "slot1";\n', 'utf8');
    writeFileSync(join(s3.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 3;\nexport const MODE = "slot3";\n', 'utf8');

    const radar = await mgr.scanOverlapRadar(repo);
    const sharedAlert = radar.overlaps.find((o) => o.relPath === 'src/shared.ts');
    expect(sharedAlert).toBeDefined();
    expect(sharedAlert!.severity).toBe('critical');
    expect(sharedAlert!.holders.length).toBe(2);

    // Sequential merge: s1 merges cleanly and records doNotRevert decision
    const m1 = await mgr.mergeSlot(s1.slotId);
    expect(m1.ok).toBe(true);
    expect(m1.cleanedUp).toBe(true);
    expect(m1.decisionRecorded?.doNotRevert).toBe(true);
    expect(readFileSync(join(repo, 'src', 'feature-a.ts'), 'utf8')).toContain('export const A = 1');

    // s2 touches disjoint file -> rebases cleanly onto updated main and merges
    const m2 = await mgr.mergeSlot(s2.slotId);
    expect(m2.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'feature-b.ts'), 'utf8')).toContain('export const B = 2');

    // s3 conflicts with s1's edit on src/shared.ts -> rebase aborts cleanly, main stays intact!
    const m3 = await mgr.mergeSlot(s3.slotId);
    expect(m3.ok).toBe(false);
    expect(m3.code).toBe('REBASE_CONFLICT');
    expect(m3.conflictFiles).toContain('src/shared.ts');
    expect(readFileSync(join(repo, 'src', 'shared.ts'), 'utf8')).toContain('MODE = "slot1"');
    expect(await mgr.scanMainDirtyFiles(repo)).toEqual([]);

    await mgr.removeSlot(s3.slotId);
  });
});

describe('HTTP /v1/collab/* and /v1/arbiter/* Routes', () => {
  it('serves overview, slot lifecycle, decisions, and external arbiter gate while blocking unregistered paths', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-http-collab-');
    const server = createOsmatServer({ port: 0, workspaceDir: repo, dataDir, skipAdbProbe: true, autoStartRunner: false });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    // Unregistered arbitrary path must fail-closed with 403
    const forbidden = await fetch(`${url}/v1/collab/overview?workspacePath=${encodeURIComponent(tmpdir())}`);
    expect(forbidden.status).toBe(403);

    const ovRes = await fetch(`${url}/v1/collab/overview?workspacePath=${encodeURIComponent(repo)}`);
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as { ok: boolean; overview: { isGitRepo: boolean; recommendation: { recommendedMode: string } } };
    expect(ovBody.ok).toBe(true);
    expect(ovBody.overview.isGitRepo).toBe(true);
    expect(ovBody.overview.recommendation.recommendedMode).toBe('scoped_shared');

    // External hook arbiter flow: read -> sibling record -> stale check returns 409 with intent!
    await fetch(`${url}/v1/arbiter/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, runId: 'ext-b', relPath: 'src/auth.ts' }),
    });
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() { return "ext-a"; }\n', 'utf8');
    await fetch(`${url}/v1/arbiter/record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath: repo,
        runId: 'ext-a',
        relPath: 'src/auth.ts',
        authorLabel: 'Antigravity-1',
        taskTitle: 'Auth Upgrade',
        intentSummary: 'Preserve ext-a auth token path',
      }),
    });
    const chk = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, runId: 'ext-b', relPath: 'src/auth.ts' }),
    });
    expect(chk.status).toBe(409);
    const chkBody = (await chk.json()) as { ok: boolean; code: string; recoveryInstruction: string };
    expect(chkBody.code).toBe('STALE_READ_CONFLICT');
    expect(chkBody.recoveryInstruction).toContain('Preserve ext-a auth token path');

    // Restore clean working tree in repo before testing slot create/merge via HTTP
    execFileSync('git', ['checkout', '--', 'src/auth.ts'], { cwd: repo, windowsHide: true, stdio: 'pipe' });

    const createSlotRes = await fetch(`${url}/v1/collab/slots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, taskTitle: 'HTTP Slot', intentSummary: 'Add http marker' }),
    });
    expect(createSlotRes.status).toBe(200);
    const created = (await createSlotRes.json()) as { ok: boolean; slot: { slotId: string; worktreePath: string } };
    writeFileSync(join(created.slot.worktreePath, 'src', 'http-slot.ts'), 'export const HTTP_SLOT = true;\n', 'utf8');

    const diffRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(created.slot.slotId)}/diff`);
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as { ok: boolean; diff: { changedFiles: string[] } };
    expect(diffBody.diff.changedFiles).toContain('src/http-slot.ts');

    const mergeRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(created.slot.slotId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(mergeRes.status).toBe(200);
    expect(existsSync(join(repo, 'src', 'http-slot.ts'))).toBe(true);
  });
});

describe('Shared RepoArbiter Shell Guard for bg_process & execTermux', () => {
  it('blocks bg_process start/write_stdin and mutating execTermux under readonly and scoped_shared leases while allowing safe commands', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-shell-guard-');
    const baseWorkspace = new NodeWorkspaceOperations(repo, { dataDir });
    const runtime = new CollabRuntime({ dataDir, workspace: baseWorkspace });
    activeClosables.push(runtime);
    const mgr = new BackgroundProcessManager();

    try {
      // 1. Readonly lease
      const roPrep = runtime.prepareRunWorkspace({
        runId: 'run-ro',
        sessionId: 'sess-ro',
        workspaceRoot: repo,
        baseWorkspace,
        agentLabel: 'reviewer',
        taskTitle: 'Readonly review',
        collabMode: 'readonly',
      });
      expect(roPrep.ok).toBe(true);
      expect(roPrep.checkShellCommand).toBeTypeOf('function');

      const roBg = buildBgProcessToolsRuntime({
        workspaceRoot: repo,
        manager: mgr,
        checkShellCommand: roPrep.checkShellCommand,
        collabMode: roPrep.mode,
      });
      const roStart = await roBg.execute({
        name: 'bg_process',
        input: { action: 'start', command: 'git status --short' },
      });
      expect(roStart?.ok).toBe(false);
      expect(roStart?.isError).toBe(true);
      expect(roStart?.content).toContain('readonly');
      expect(mgr.listTasks(repo)).toHaveLength(0);

      const roStdin = await roBg.execute({
        name: 'bg_process',
        input: { action: 'write_stdin', taskId: 'bg_any', input: 'echo hi' },
      });
      expect(roStdin?.ok).toBe(false);
      expect(roStdin?.isError).toBe(true);
      expect(roStdin?.content).toContain('readonly');

      const roHandlers = createServerHostToolHandlers({
        workspace: baseWorkspace,
        sessionId: 'sess-ro',
        skipAdbProbe: true,
        checkShellCommand: roPrep.checkShellCommand,
      });
      const roMutGit = await roHandlers.execTermux!({ engine: 'builtin-shell', command: 'git commit -m "blocked"' });
      expect(roMutGit.ok).toBe(false);
      expect(roMutGit.exitCode).toBe(126);
      expect(roMutGit.stderr).toContain('DESTRUCTIVE_GIT_BLOCKED');
      expect(roMutGit.stderr).toContain('readonly');

      const roReadGit = await roHandlers.execTermux!({ engine: 'builtin-shell', command: 'git status --short' });
      expect(roReadGit.ok).toBe(true);
      expect(roReadGit.exitCode).toBe(0);
      roPrep.release();

      // 2. Scoped shared lease
      const sharedPrep = runtime.prepareRunWorkspace({
        runId: 'run-shared',
        sessionId: 'sess-shared',
        workspaceRoot: repo,
        baseWorkspace,
        agentLabel: 'worker-1',
        taskTitle: 'Scoped edit',
        collabMode: 'scoped_shared',
        writeScope: { allowGlobs: ['src/**'] },
      });
      expect(sharedPrep.ok).toBe(true);

      const sharedBg = buildBgProcessToolsRuntime({
        workspaceRoot: repo,
        manager: mgr,
        checkShellCommand: sharedPrep.checkShellCommand,
        collabMode: sharedPrep.mode,
      });
      const blockedBgStart = await sharedBg.execute({
        name: 'bg_process',
        input: { action: 'start', command: 'git reset --hard HEAD' },
      });
      expect(blockedBgStart?.ok).toBe(false);
      expect(blockedBgStart?.content).toContain('DESTRUCTIVE_GIT_BLOCKED');
      expect(mgr.listTasks(repo)).toHaveLength(0);

      const allowedBgStart = await sharedBg.execute({
        name: 'bg_process',
        input: { action: 'start', command: 'git status --short' },
      });
      expect(allowedBgStart?.ok).toBe(true);

      const stdinTarget = await sharedBg.execute({
        name: 'bg_process',
        input: { action: 'start', command: `${process.execPath} -e "process.stdin.resume()"` },
      });
      expect(stdinTarget?.ok).toBe(true);
      const startedTaskId = (JSON.parse(stdinTarget!.content) as { task: { taskId: string } }).task.taskId;

      const blockedStdin = await sharedBg.execute({
        name: 'bg_process',
        input: { action: 'write_stdin', taskId: startedTaskId, input: 'git reset --hard HEAD' },
      });
      expect(blockedStdin?.ok).toBe(false);
      expect(blockedStdin?.content).toContain('DESTRUCTIVE_GIT_BLOCKED');

      const allowedStdin = await sharedBg.execute({
        name: 'bg_process',
        input: { action: 'write_stdin', taskId: startedTaskId, input: 'git status --short' },
      });
      expect(allowedStdin?.ok).toBe(true);

      const sessionCwds = new Map<string, string>();
      const sharedHandlers = createServerHostToolHandlers({
        workspace: baseWorkspace,
        sessionId: 'sess-shared',
        sessionCwds,
        skipAdbProbe: true,
        checkShellCommand: sharedPrep.checkShellCommand,
      });
      const blockedTerm = await sharedHandlers.execTermux!({ engine: 'builtin-shell', command: 'git reset --hard HEAD' });
      expect(blockedTerm.ok).toBe(false);
      expect(blockedTerm.exitCode).toBe(126);
      expect(blockedTerm.stderr).toContain('DESTRUCTIVE_GIT_BLOCKED');

      const cdRes = await sharedHandlers.execTermux!({ engine: 'builtin-shell', command: 'cd src' });
      expect(cdRes.ok).toBe(true);
      expect(sessionCwds.get('sess-shared')).toContain('src');
      const statusRes = await sharedHandlers.execTermux!({ engine: 'builtin-shell', command: 'git status --short' });
      expect(statusRes.ok).toBe(true);
      expect(statusRes.cwd).toContain('src');
      sharedPrep.release();
    } finally {
      await mgr.stopAll();
    }
  });

  it('wires RepoArbiter shell guard into bg_process and exec_termux during /v1/runs/stream while leaving /v1/terminal/exec unguarded', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-stream-guard-');
    const capturedToolResults: Array<{ toolUseId: string; content: string; isError?: boolean }> = [];
    let turn = 0;

    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: [
            { id: 'tc_bg_bad', name: 'bg_process', input: { action: 'start', command: 'git reset --hard HEAD' } },
            { id: 'tc_term_bad', name: 'termux_exec', input: { engine: 'builtin-shell', command: 'git reset --hard HEAD' } },
            { id: 'tc_term_ok', name: 'termux_exec', input: { engine: 'builtin-shell', command: 'git status --short' } },
          ],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 5,
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') {
          capturedToolResults.push({
            toolUseId: msg.toolCallId,
            content: msg.content,
            isError: msg.isError,
          });
        }
      }
      req.onEvent?.({ type: 'text_delta', delta: 'done' });
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'done',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 5,
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Check repo',
        modelId: 'anthropic/claude-opus-4-6',
        executionPlane: 'phone-direct-api',
        collabMode: 'scoped_shared',
        writeScope: { allowGlobs: ['src/**'] },
        disableApprovals: true,
        tieredTools: false,
      }),
    });
    expect(streamRes.status).toBe(200);
    await streamRes.text();

    const bgBad = capturedToolResults.find((r) => r.toolUseId === 'tc_bg_bad');
    const termBad = capturedToolResults.find((r) => r.toolUseId === 'tc_term_bad');
    const termOk = capturedToolResults.find((r) => r.toolUseId === 'tc_term_ok');
    expect(bgBad?.isError).toBe(true);
    expect(bgBad?.content).toContain('DESTRUCTIVE_GIT_BLOCKED');
    expect(termBad?.isError).toBe(true);
    expect(termBad?.content).toContain('DESTRUCTIVE_GIT_BLOCKED');
    expect(termBad?.content).toContain('"exitCode":126');
    expect(termOk?.isError).toBe(false);
    expect(termOk?.content).toContain('"exitCode":0');

    // Direct /v1/terminal/exec without a CollabRuntime lease remains unaffected
    const directRes = await fetch(`${url}/v1/terminal/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'builtin-shell', command: 'git status --short', workspacePath: repo }),
    });
    expect(directRes.status).toBe(200);
    const directBody = (await directRes.json()) as { ok: boolean; exitCode: number };
    expect(directBody.ok).toBe(true);
    expect(directBody.exitCode).toBe(0);
  });
});
