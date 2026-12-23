/**
 * Integration tests for Multi-Agent RepoArbiter (SQLite WAL + Intent-CAS + WriteScope + Resource Locks),
 * Real Git WorktreeSlotManager (`.worktreeinclude`, Junction safety, Overlap Radar, Sequential Merge Queue),
 * and `/v1/collab/*` + `/v1/arbiter/*` HTTP APIs (`v276-collab-arbiter-and-worktree.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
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

  function setupSharedPair(prefix: string, taskA: [string, string], taskB: [string, string]) {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir(prefix);
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedOps = new NodeWorkspaceOperations(repo, { dataDir });
    arbiter.acquireLease({
      runId: 'run-a', repoKey, workspacePath: repo, mode: 'scoped_shared',
      agentLabel: 'Agent-A', taskTitle: taskA[0], intentSummary: taskA[1],
      writeScope: { allowGlobs: ['src/**'] }, force: true,
    });
    arbiter.acquireLease({
      runId: 'run-b', repoKey, workspacePath: repo, mode: 'scoped_shared',
      agentLabel: 'Agent-B', taskTitle: taskB[0], intentSummary: taskB[1],
      writeScope: { allowGlobs: ['src/**'] }, force: true,
    });
    return {
      repo, arbiter, repoKey, sharedOps,
      opsA: new ArbiterWorkspaceOps(sharedOps, { arbiter, runId: 'run-a', repoKey }),
      opsB: new ArbiterWorkspaceOps(sharedOps, { arbiter, runId: 'run-b', repoKey }),
    };
  }

  it('serializes concurrent writeFile/new-file/editFile on same path with winner intent and avoids generic Stale readToken', async () => {
    const { repo, opsA, opsB } = setupSharedPair(
      'osmat-arbiter-race-a-',
      ['Auth Refresh', 'Preserve alpha auth refresh'],
      ['Auth Logging', 'Preserve beta auth logging'],
    );
    await Promise.all([opsA.readFile({ path: 'src/auth.ts' }), opsB.readFile({ path: 'src/auth.ts' })]);
    const [resA, resB] = await Promise.all([
      opsA.writeFile({ path: './src/auth.ts', content: 'export function login() {\n  return "alpha";\n}\n' }),
      opsB.writeFile({ path: 'src\\auth.ts', content: 'export function login() {\n  return "beta";\n}\n' }),
    ]);
    expect([resA.ok, resB.ok].filter(Boolean)).toHaveLength(1);
    const loser = resA.ok ? resB : resA;
    expect(loser.error).toContain('STALE_READ_CONFLICT');
    expect(loser.error).toContain(resA.ok ? 'Auth Refresh' : 'Auth Logging');
    expect(loser.error).toContain(resA.ok ? 'Preserve alpha auth refresh' : 'Preserve beta auth logging');
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain(resA.ok ? '"alpha"' : '"beta"');

    // Concurrent new-file creation
    const [nA, nB] = await Promise.all([
      opsA.writeFile({ path: 'src/cache.ts', content: 'export const CACHE = "alpha";\n' }),
      opsB.writeFile({ path: 'src/cache.ts', content: 'export const CACHE = "beta";\n' }),
    ]);
    expect([nA.ok, nB.ok].filter(Boolean)).toHaveLength(1);
    const nLoser = nA.ok ? nB : nA;
    expect(nLoser.error).toContain('STALE_READ_CONFLICT');
    expect(nLoser.error).toContain(nA.ok ? 'Preserve alpha auth refresh' : 'Preserve beta auth logging');

    // Shared readToken on concurrent writeFile and editFile
    const [r1A, r1B] = await Promise.all([opsA.readFile({ path: 'src/auth.ts' }), opsB.readFile({ path: 'src/auth.ts' })]);
    const [wA, wB] = await Promise.all([
      opsA.writeFile({ path: 'src/auth.ts', content: 'export function login() {\n  return "w-a";\n}\n', readToken: r1A.readToken }),
      opsB.writeFile({ path: 'src/auth.ts', content: 'export function login() {\n  return "w-b";\n}\n', readToken: r1B.readToken }),
    ]);
    expect([wA.ok, wB.ok].filter(Boolean)).toHaveLength(1);
    const wLoser = wA.ok ? wB : wA;
    expect(wLoser.error).toContain('STALE_READ_CONFLICT');
    expect(wLoser.error).not.toContain('Stale readToken');

    const [r2A, r2B] = await Promise.all([opsA.readFile({ path: 'src/shared.ts' }), opsB.readFile({ path: 'src/shared.ts' })]);
    const [eA, eB] = await Promise.all([
      opsA.editFile({ path: 'src/shared.ts', oldText: 'MODE = "base"', newText: 'MODE = "edit-a"', readToken: r2A.readToken }),
      opsB.editFile({ path: 'src/shared.ts', oldText: 'MODE = "base"', newText: 'MODE = "edit-b"', readToken: r2B.readToken }),
    ]);
    expect([eA.ok, eB.ok].filter(Boolean)).toHaveLength(1);
    const eLoser = eA.ok ? eB : eA;
    expect(eLoser.error).toContain('STALE_READ_CONFLICT');
    expect(eLoser.error).not.toContain('Stale readToken');
  });

  it('serializes deleteFile vs writeFile in both orderings and allows recreating historical deleted files once deleter lease ends', async () => {
    const { repo, arbiter, repoKey, sharedOps, opsA, opsB } = setupSharedPair(
      'osmat-arbiter-race-d-',
      ['Remove Legacy File', 'Delete deprecated module'],
      ['Patch Legacy File', 'Update legacy module export'],
    );
    await Promise.all([opsA.readFile({ path: 'src/auth.ts' }), opsB.readFile({ path: 'src/auth.ts' })]);
    const [del1, wr1] = await Promise.all([
      opsA.deleteFile({ path: 'src/auth.ts' }),
      opsB.writeFile({ path: 'src/auth.ts', content: 'export function login() {\n  return "resurrected";\n}\n' }),
    ]);
    expect([del1.ok, wr1.ok].filter(Boolean)).toHaveLength(1);
    const loser1 = del1.ok ? wr1 : del1;
    expect(loser1.error).toContain('STALE_READ_CONFLICT');
    expect(loser1.error).toContain(del1.ok ? 'Delete deprecated module' : 'Update legacy module export');
    expect(existsSync(join(repo, 'src', 'auth.ts'))).toBe(!del1.ok);

    await Promise.all([opsA.readFile({ path: 'src/shared.ts' }), opsB.readFile({ path: 'src/shared.ts' })]);
    const [wr2, del2] = await Promise.all([
      opsB.writeFile({ path: 'src/shared.ts', content: 'export const VERSION = 99;\n' }),
      opsA.deleteFile({ path: 'src/shared.ts' }),
    ]);
    expect([wr2.ok, del2.ok].filter(Boolean)).toHaveLength(1);
    const loser2 = wr2.ok ? del2 : wr2;
    expect(loser2.error).toContain('STALE_READ_CONFLICT');
    expect(existsSync(join(repo, 'src', 'shared.ts'))).toBe(wr2.ok);

    // Ensure src/obsolete.ts is deleted by active run-a: unread run-c is blocked while run-a holds active lease,
    // and can rebuild src/obsolete.ts without livelock once run-a releases its lease!
    const created = await opsA.writeFile({ path: 'src/obsolete.ts', content: 'export const OLD = 1;\n' });
    expect(created.ok).toBe(true);
    const removed = await opsA.deleteFile({ path: 'src/obsolete.ts' });
    expect(removed.ok).toBe(true);
    arbiter.acquireLease({
      runId: 'run-c', repoKey, workspacePath: repo, mode: 'scoped_shared',
      agentLabel: 'Agent-C', taskTitle: 'Rebuild Module', intentSummary: 'Recreate obsolete module',
      writeScope: { allowGlobs: ['src/**'] }, force: true,
    });
    const opsC = new ArbiterWorkspaceOps(sharedOps, { arbiter, runId: 'run-c', repoKey });
    const blockedWhileActive = await opsC.writeFile({ path: 'src/obsolete.ts', content: 'export const NEW = 2;\n' });
    expect(blockedWhileActive.ok).toBe(false);
    expect(blockedWhileActive.error).toContain('STALE_READ_CONFLICT');

    arbiter.releaseLease('run-a');
    const rebuiltAfterRelease = await opsC.writeFile({ path: 'src/obsolete.ts', content: 'export const NEW = 2;\n' });
    expect(rebuiltAfterRelease.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'obsolete.ts'), 'utf8')).toContain('NEW = 2');
  });

  it('keeps disjoint files parallel and releases path locks after thrown errors', async () => {
    const repo = initRealGitRepo();
    const arbiter = new RepoArbiter();
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const realOps = new NodeWorkspaceOperations(repo);

    let enteredCount = 0;
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>((resolveBarrier) => { releaseBoth = resolveBarrier; });
    const delayedInner: typeof realOps = Object.create(realOps);
    delayedInner.writeFile = async (params) => {
      enteredCount += 1;
      if (enteredCount === 2) releaseBoth();
      await Promise.race([
        bothEntered,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Disjoint files were unexpectedly serialized')), 500)),
      ]);
      return realOps.writeFile(params);
    };
    const [dA, dB] = await Promise.all([
      new ArbiterWorkspaceOps(delayedInner, { arbiter, runId: 'run-a', repoKey }).writeFile({ path: 'src/disjoint-a.ts', content: 'export const A = 1;\n' }),
      new ArbiterWorkspaceOps(delayedInner, { arbiter, runId: 'run-b', repoKey }).writeFile({ path: 'src/disjoint-b.ts', content: 'export const B = 2;\n' }),
    ]);
    expect(dA.ok && dB.ok).toBe(true);
    expect(enteredCount).toBe(2);

    let shouldThrow = true;
    const flakyInner: typeof realOps = Object.create(realOps);
    flakyInner.writeFile = async (params) => {
      if (shouldThrow) { shouldThrow = false; throw new Error('Simulated disk I/O failure'); }
      return realOps.writeFile(params);
    };
    const flakyOps = new ArbiterWorkspaceOps(flakyInner, { arbiter, runId: 'run-f', repoKey });
    await expect(flakyOps.writeFile({ path: 'src/auth.ts', content: 'export const BROKEN = 1;\n' })).rejects.toThrow('Simulated disk I/O failure');
    const recovered = await flakyOps.writeFile({ path: 'src/auth.ts', content: 'export const RECOVERED = 2;\n' });
    expect(recovered.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('RECOVERED = 2');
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

  it('handles UTF-8 filenames and git mv renames via NUL-delimited porcelain and diff queries', async () => {
    const repo = initRealGitRepo();
    const worktreesRoot = makeTempDir('osmat-wt-utf8-');
    const arbiter = new RepoArbiter();
    activeClosables.push(arbiter);
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    activeClosables.push(mgr);

    // Main dirty scan must return unescaped UTF-8 paths
    const mainUtf8 = join(repo, 'src', '临时草稿.ts');
    writeFileSync(mainUtf8, 'export const DRAFT = true;\n', 'utf8');
    expect(await mgr.scanMainDirtyFiles(repo)).toContain('src/临时草稿.ts');
    rmSync(mainUtf8, { force: true });

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'UTF8 Rename Test', intentSummary: 'Add UTF-8 file and rename tracked file' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', '中文 配置.ts'), 'export const LOCALE = "zh-CN";\n', 'utf8');
    execFileSync('git', ['mv', 'src/auth.ts', 'src/登录 服务.ts'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });

    const inspected = await mgr.inspectSlotChanges(slot);
    expect(inspected.changedFiles).toContain('src/中文 配置.ts');
    expect(inspected.changedFiles).toContain('src/auth.ts');
    expect(inspected.changedFiles).toContain('src/登录 服务.ts');
    execFileSync('git', ['commit', '-m', 'rename'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const sibling = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Old path' })).slot!;
    writeFileSync(join(sibling.worktreePath, 'src/auth.ts'), 'edited');
    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.slots.find((item) => item.slotId === slot.slotId)?.changedFiles)
      .toEqual(expect.arrayContaining(['src/auth.ts', 'src/登录 服务.ts']));
    expect(radar.overlaps.some((item) => item.relPath === 'src/auth.ts')).toBe(true);
    await mgr.removeSlot(sibling.slotId);

    const merged = await mgr.mergeSlot(slot.slotId);
    expect(merged.ok).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(existsSync(join(repo, 'src', '中文 配置.ts'))).toBe(true);
    expect(existsSync(join(repo, 'src', '登录 服务.ts'))).toBe(true);
    expect(existsSync(join(repo, 'src', 'auth.ts'))).toBe(false);
  });

  function linkedFixture() {
    const repo = initRealGitRepo();
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'package-lock.json'), '{}');
    git(['add', '.']);
    git(['commit', '-m', 'lockfile']);
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules/sentinel'), 'keep');
    const arbiter = new RepoArbiter();
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot: makeTempDir('osmat-wt-restore-') });
    activeClosables.push(arbiter, mgr);
    const rejectMerge = () => {
      const hook = join(repo, '.git/hooks/pre-merge-commit');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      git(['config', 'core.hooksPath', join(repo, '.git/hooks')]);
    };
    return { repo, mgr, arbiter, rejectMerge };
  }

  it('restores only previously linked dependencies on retained worktrees and failed merges', async () => {
    const { repo, mgr, rejectMerge } = linkedFixture();
    for (const linkNodeModules of [true, false]) {
      const taskTitle = linkNodeModules ? 'linked' : 'unlinked';
      const slot = (await mgr.createSlot({ repoPath: repo, taskTitle, linkNodeModules })).slot!;
      writeFileSync(join(slot.worktreePath, taskTitle), 'changed');
      expect(await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false })).toMatchObject({ ok: true, cleanedUp: false });
      expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');
      expect(existsSync(join(slot.worktreePath, 'node_modules/sentinel'))).toBe(linkNodeModules);
    }
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'rejected' })).slot!;
    writeFileSync(join(slot.worktreePath, 'rejected'), 'blocked');
    rejectMerge();
    expect(await mgr.mergeSlot(slot.slotId)).toMatchObject({ ok: false, code: 'MERGE_FAILED' });
    expect(mgr.getSlot(slot.slotId)?.status).toBe('conflict');
    expect(existsSync(join(slot.worktreePath, 'node_modules/sentinel'))).toBe(true);
    expect(await mgr.scanMainDirtyFiles(repo)).toEqual([]);
  });

  it('keeps the slot and lease on Git query or link restoration failure', async () => {
    const { repo, mgr, arbiter, rejectMerge } = linkedFixture();
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Change lockfile', ownerRunId: 'query' })).slot!;
    const gitFile = join(slot.worktreePath, '.git');
    const saved = join(slot.worktreePath, 'saved-gitdir');
    renameSync(gitFile, saved);
    expect((await mgr.mergeSlot(slot.slotId)).ok).toBe(false);
    expect(arbiter.getLease('query')).toBeTruthy();
    renameSync(saved, gitFile);

    writeFileSync(join(slot.worktreePath, 'package-lock.json'), '{"updated":true}');
    rejectMerge();
    expect(await mgr.mergeSlot(slot.slotId)).toMatchObject({ ok: false, code: 'LINK_RESTORE_FAILED' });
    expect(mgr.getSlot(slot.slotId)).toMatchObject({ status: 'error', linkedNodeModules: false });
    expect(arbiter.getLease('query')).toBeTruthy();
    expect(existsSync(slot.worktreePath)).toBe(true);
  });

  it('finalizes a retained slot with zero commits and releases its lease', async () => {
    const { repo, mgr, arbiter } = linkedFixture();
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'No changes', ownerRunId: 'noop' })).slot!;
    expect(arbiter.getLease('noop')).toBeTruthy();
    expect(await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false })).toMatchObject({ ok: true, cleanedUp: false });
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');
    expect(arbiter.getLease('noop')).toBeNull();
    expect(existsSync(join(slot.worktreePath, 'node_modules/sentinel'))).toBe(true);
  });

  it('persists decision-backed conflictIntents on S9 conflict and recovers S10 retry after git merge baseBranch', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-s9s10-data-');
    const worktreesRoot = makeTempDir('osmat-wt-s9s10-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const s1 = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Slot 1 OAuth2',
      intentSummary: 'Add OAuth2 PKCE login flow',
      agentId: 'Agent-Slot1',
    })).slot!;
    const s2 = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Slot 2 Auth V3',
      intentSummary: 'Add SAML SSO handler',
      agentId: 'Agent-Slot2',
    })).slot!;

    writeFileSync(join(s1.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "oauth2-pkce";\n}\n', 'utf8');
    writeFileSync(join(s2.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "saml-sso";\n}\n', 'utf8');

    const m1 = await mgr.mergeSlot(s1.slotId);
    expect(m1.ok).toBe(true);
    expect(m1.decisionRecorded?.summary).toContain(`[Merged ${m1.mergedCommit}] Slot 1 OAuth2`);

    const m2 = await mgr.mergeSlot(s2.slotId);
    expect(m2.ok).toBe(false);
    expect(m2.code).toBe('REBASE_CONFLICT');
    const authIntent = m2.conflictIntents?.find((item) => item.relPath === 'src/auth.ts');
    expect(authIntent).toBeDefined();
    expect(authIntent!.summaries.some((s) => s.includes(`[Merged ${m1.mergedCommit}] Slot 1 OAuth2`))).toBe(true);
    expect(authIntent!.summaries.some((s) => s.includes('[Agent-Slot2: Slot 2 Auth V3] Add SAML SSO handler'))).toBe(true);

    // Persisted across SQLite reload and scanOverlapRadar
    const persisted = mgr.getSlot(s2.slotId);
    expect(persisted?.status).toBe('conflict');
    expect(persisted?.conflictIntents).toEqual(m2.conflictIntents);
    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.slots.find((item) => item.slotId === s2.slotId)?.conflictIntents).toEqual(m2.conflictIntents);

    // S10: User resolves conflict via `git merge main` inside Slot 2 and retries sequential merge
    try {
      execFileSync('git', ['merge', 'main'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });
    } catch { /* expected merge conflict */ }
    writeFileSync(join(s2.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "oauth2-pkce+saml-sso";\n}\n', 'utf8');
    execFileSync('git', ['add', 'src/auth.ts'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'merge main and preserve oauth2 + saml'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });

    const m2Retry = await mgr.mergeSlot(s2.slotId);
    expect(m2Retry).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(s2.worktreePath)).toBe(false);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('oauth2-pkce+saml-sso');
    expect(mgr.getSlot(s2.slotId)?.conflictIntents).toBeUndefined();
    const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true })
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(wtList).toHaveLength(1);
  });

  it('migrates legacy osmat-worktrees.db missing conflict_intents_json idempotently', async () => {
    const { tryLoadNodeSqlite } = await import('../src/product-sqlite-schema.js');
    const sqlite = tryLoadNodeSqlite()!;
    const dataDir = makeTempDir('osmat-wt-legacy-db-');
    const dbPath = join(dataDir, 'osmat-worktrees.db');
    const legacyDb = new sqlite.DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE worktree_slots (
        slot_id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, main_repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL, branch_name TEXT NOT NULL, base_branch TEXT NOT NULL,
        task_title TEXT NOT NULL, intent_summary TEXT NOT NULL, owner_run_id TEXT,
        owner_session_id TEXT, agent_id TEXT, status TEXT NOT NULL,
        port_offset INTEGER NOT NULL DEFAULT 10, linked_node_modules INTEGER NOT NULL DEFAULT 0,
        copied_includes_json TEXT NOT NULL DEFAULT '[]', changed_files_json TEXT NOT NULL DEFAULT '[]',
        additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0,
        conflict_files_json TEXT NOT NULL DEFAULT '[]', last_error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO worktree_slots (
        slot_id, repo_key, main_repo_path, worktree_path, branch_name, base_branch,
        task_title, intent_summary, status, created_at, updated_at
      ) VALUES (
        'slot_legacy', 'repo-1', '/repo', '/wt/slot_legacy', 'osmat/slot/legacy', 'main',
        'Legacy Slot', 'Old intent', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const arbiter = new RepoArbiter(dataDir);
    const mgr1 = new WorktreeSlotManager({ arbiter, dataDir });
    activeClosables.push(arbiter, mgr1);
    expect(mgr1.getSlot('slot_legacy')).toMatchObject({ slotId: 'slot_legacy', taskTitle: 'Legacy Slot', status: 'active' });
    expect(mgr1.getSlot('slot_legacy')?.conflictIntents).toBeUndefined();
    mgr1.close();

    // Second startup is idempotent
    const mgr2 = new WorktreeSlotManager({ arbiter, dataDir });
    activeClosables.push(mgr2);
    expect(mgr2.getSlot('slot_legacy')?.slotId).toBe('slot_legacy');
  });
});

describe('HTTP /v1/collab/* and /v1/arbiter/* Routes', () => {
  it('shares file boundaries and canonical read snapshots across HTTP and local edits', async () => {
    const repo = initRealGitRepo();
    const dataDir = join(repo, 'private-data');
    const server = createOsmatServer({ port: 0, workspaceDir: repo, dataDir, autoStartRunner: false, skipAdbProbe: true });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const ops = new ArbiterWorkspaceOps(server.workspace, { arbiter: server.collab.arbiter, runId: 'internal', repoKey });
    const post = async (action: string, relPath: string, hash?: string) => {
      const res = await fetch(`${url}/v1/arbiter/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPath, runId: 'hook', readHash: hash, currentDiskHash: hash, nextHash: hash }),
      });
      return { status: res.status, body: await res.json() as { relPath?: string } };
    };
    symlinkSync(join(repo, 'src'), join(repo, 'alias'), 'junction');
    symlinkSync(makeTempDir('outside-'), join(repo, 'escape'), 'junction');
    symlinkSync(join(repo, 'missing'), join(repo, 'broken'), 'junction');
    const huge = join(repo, 'huge');
    writeFileSync(huge, '');
    truncateSync(huge, 16 * 1024 * 1024 + 1);
    for (const [path, expected] of [
      ['../outside', 400], ['/etc/passwd', 400], ['C:\\outside', 400], ['src', 400],
      ['.git/config', 403], ['.ssh/key', 403], ['private-data/token', 403],
      ['escape/file', 403], ['broken/file', 403], ['huge', 413],
    ] as const) {
      for (const action of ['read', 'check', 'record']) {
        for (const hash of [undefined, 'supplied']) {
          expect((await post(action, path, hash)).status, `${action} ${path} ${hash}`).toBe(expected);
        }
      }
      expect(await ops.writeFile({ path, content: 'invalid' })).toMatchObject({ ok: false, nextReadToken: '' });
    }
    truncateSync(huge, 16 * 1024 * 1024);
    expect((await post('read', 'huge')).status).toBe(200);
    expect((await post('read', 'alias\\nested\\..\\auth.ts')).body.relPath).toBe('src/auth.ts');
    expect((await ops.editFile({ path: 'alias/auth.ts', oldText: 'v1', newText: 'v2' })).ok).toBe(true);
    expect((await post('check', 'src/auth.ts')).status).toBe(409);
    expect((await ops.deleteFile({ path: 'huge/child' })).ok).toBe(false);
  });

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
