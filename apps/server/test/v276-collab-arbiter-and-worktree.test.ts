/**
 * Integration tests for Multi-Agent RepoArbiter (SQLite WAL + Intent-CAS + WriteScope + Resource Locks),
 * Real Git WorktreeSlotManager (`.worktreeinclude`, Junction safety, Overlap Radar, Sequential Merge Queue),
 * and `/v1/collab/*` + `/v1/arbiter/*` HTTP APIs (`v276-collab-arbiter-and-worktree.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArbiterWorkspaceOps, RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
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

  it('enforces workspace jail, symlink, forbidden segment, dataDir, regular-file, and 16 MiB bounds across /v1/arbiter/*', async () => {
    const parentDir = makeTempDir('osmat-arbiter-jail-');
    const repo = join(parentDir, 'workspace');
    const nestedDataDir = join(repo, 'custom-osmat-data');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.osmat-data'), { recursive: true });
    mkdirSync(join(repo, '.ssh'), { recursive: true });
    mkdirSync(nestedDataDir, { recursive: true });

    const outsideCanary = join(parentDir, 'outside-canary.txt');
    writeFileSync(outsideCanary, 'OUTSIDE_CANARY_SECRET_CONTENT\n', 'utf8');
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const OK = true;\n', 'utf8');
    writeFileSync(join(repo, '.git', 'config'), '[core]\nrepositoryformatversion = 0\n', 'utf8');
    writeFileSync(join(repo, '.osmat-data', 'secret.json'), '{"key":"secret"}\n', 'utf8');
    writeFileSync(join(repo, '.ssh', 'id_ed25519'), 'PRIVATE_KEY\n', 'utf8');
    writeFileSync(join(nestedDataDir, 'state.json'), '{"token":"secret"}\n', 'utf8');

    const escapeLink = join(repo, 'src', 'escape-link.txt');
    const brokenLink = join(repo, 'src', 'broken-link.txt');
    symlinkSync(outsideCanary, escapeLink);
    symlinkSync(join(parentDir, 'missing-outside.txt'), brokenLink);

    const oversizedFile = join(repo, 'src', 'huge.bin');
    writeFileSync(oversizedFile, '');
    truncateSync(oversizedFile, 16 * 1024 * 1024 + 1);

    let fifoRelPath: string | null = null;
    if (process.platform !== 'win32') {
      const fifoAbs = join(repo, 'src', 'hang.fifo');
      execFileSync('mkfifo', [fifoAbs], { stdio: 'pipe' });
      fifoRelPath = 'src/hang.fifo';
    }

    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir: nestedDataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const postArbiter = async (endpoint: 'read' | 'check' | 'record', relPath: string) => {
      const res = await fetch(`${url}/v1/arbiter/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: repo, runId: 'verify-run-1', relPath }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      return { status: res.status, body };
    };

    const endpoints: Array<'read' | 'check' | 'record'> = ['read', 'check', 'record'];

    // 1. Traversal, null byte, and Windows drive prefixes -> HTTP 400 with no leaked hash
    for (const badRel of ['../outside-canary.txt', 'src/../../outside-canary.txt', 'src/app.ts\0.txt', 'C:\\Windows\\win.ini']) {
      for (const ep of endpoints) {
        const { status, body } = await postArbiter(ep, badRel);
        expect(status, `${ep} ${badRel}`).toBe(400);
        expect(body.ok).toBe(false);
        expect(body.readHash).toBeUndefined();
        expect(body.currentDiskHash).toBeUndefined();
        expect(body.entry).toBeUndefined();
      }
    }

    // 2. Symlink escape, broken symlink, forbidden directories, and dataDir -> HTTP 403 with no leaked hash
    for (const blockedRel of [
      'src/escape-link.txt',
      'src/broken-link.txt',
      '.git/config',
      '.osmat-data/secret.json',
      '.ssh/id_ed25519',
      'custom-osmat-data/state.json',
    ]) {
      for (const ep of endpoints) {
        const { status, body } = await postArbiter(ep, blockedRel);
        expect(status, `${ep} ${blockedRel}`).toBe(403);
        expect(body.ok).toBe(false);
        expect(body.readHash).toBeUndefined();
        expect(body.currentDiskHash).toBeUndefined();
        expect(body.entry).toBeUndefined();
      }
    }

    // 3. Non-regular files (directory, FIFO) -> HTTP 400 without hanging
    const nonRegularPaths = fifoRelPath ? ['src', fifoRelPath] : ['src'];
    for (const nonReg of nonRegularPaths) {
      for (const ep of endpoints) {
        const { status, body } = await postArbiter(ep, nonReg);
        expect(status, `${ep} ${nonReg}`).toBe(400);
        expect(body.ok).toBe(false);
        expect(body.error).toBe('invalid_file_type');
      }
    }

    // 4. Oversized file (> 16 MiB) -> HTTP 413 without hashing
    for (const ep of endpoints) {
      const { status, body } = await postArbiter(ep, 'src/huge.bin');
      expect(status, `${ep} huge.bin`).toBe(413);
      expect(body.ok).toBe(false);
      expect(body.error).toBe('file_too_large');
    }

    // 5. Valid existing workspace-relative paths (including ./ prefix) continue to work
    const readValid = await postArbiter('read', './src/app.ts');
    expect(readValid.status).toBe(200);
    expect(readValid.body.ok).toBe(true);
    expect(readValid.body.relPath).toBe('src/app.ts');
    expect(typeof readValid.body.readHash).toBe('string');
    expect((readValid.body.readHash as string).startsWith('sha256:')).toBe(true);

    // 6. Non-existent paths inside workspace remain allowed on /check and /record (new file creation flow)
    const checkNew = await postArbiter('check', 'src/brand-new/file.ts');
    expect(checkNew.status).toBe(200);
    expect(checkNew.body.ok).toBe(true);

    const recordNew = await postArbiter('record', 'src/brand-new/file.ts');
    expect(recordNew.status).toBe(200);
    expect(recordNew.body.ok).toBe(true);
  });
});
