/**
 * Regression tests for fail-closed worktree slot baseBranch validation,
 * osmat/slot ref-namespace preflight, and git worktree add `--` separation.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { addWorktreeBranchWithPruneRetry } from '../src/worktree-create-helpers.js';
import * as worktreeGitHelpers from '../src/worktree-git-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void | Promise<void> }> = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();
}

function initGitRepo(defaultBranch = 'main'): string {
  const repo = makeTempDir('osmat-preflight-repo-');
  runGit(repo, ['init', '-b', defaultBranch]);
  runGit(repo, ['config', 'user.email', 'test@osmat.dev']);
  runGit(repo, ['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), '{"name":"preflight-test"}\n', 'utf8');
  runGit(repo, ['add', '.']);
  runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

function countRegisteredWorktrees(repo: string): number {
  const out = runGit(repo, ['worktree', 'list', '--porcelain']);
  return out.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.shutdown();
  for (const c of closables.splice(0)) await c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WorktreeSlotManager baseBranch and ref-namespace preflight', () => {
  it('rejects option-like baseBranch values (--lock, --detach, -f) with INVALID_BASE_BRANCH and zero side effects', async () => {
    const repo = initGitRepo();
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-preflight-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const containerDir = join(worktreesRoot, repoKey);
    for (const flag of ['--lock', '--detach', '-f', '-']) {
      const res = await mgr.createSlot({ repoPath: repo, taskTitle: 'Flag Injection', baseBranch: flag });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('INVALID_BASE_BRANCH');
      expect(res.slot).toBeUndefined();
      expect(existsSync(containerDir)).toBe(false);
      expect(countRegisteredWorktrees(repo)).toBe(1);
      expect(mgr.listSlots(repoKey, true)).toHaveLength(0);
    }
  });

  it('rejects non-local refs, invalid ref syntax, whitespace, and missing branches/commits before mkdirSync', async () => {
    const repo = initGitRepo();
    const headSha = runGit(repo, ['rev-parse', 'HEAD']);
    // Create a second commit so HEAD~1 is a valid Git revision expression
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');
    runGit(repo, ['add', 'src/app.ts']);
    runGit(repo, ['commit', '-m', 'second']);
    // Create a remote-tracking ref and a tag
    runGit(repo, ['update-ref', 'refs/remotes/origin/main', headSha]);
    runGit(repo, ['tag', 'v1.0.0', headSha]);

    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-preflight-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const containerDir = join(worktreesRoot, repoKey);
    const invalidCases = [
      'refs/heads/main',
      'refs/tags/v1.0.0',
      'origin/main',
      'v1.0.0',
      'HEAD~1',
      'HEAD',
      '@',
      '   ',
      'main branch',
      'main\tbranch',
      'a..b',
      'feature.lock',
      'feature/',
    ];
    for (const baseBranch of invalidCases) {
      const res = await mgr.createSlot({ repoPath: repo, taskTitle: 'Invalid Base', baseBranch });
      expect(res.ok, `expected "${baseBranch}" to fail`).toBe(false);
      expect(res.code, `expected "${baseBranch}" to return INVALID_BASE_BRANCH`).toBe('INVALID_BASE_BRANCH');
      expect(existsSync(containerDir)).toBe(false);
    }

    const notFoundCases = [
      'does-not-exist',
      'feature/missing',
      '0000000000000000000000000000000000000000',
    ];
    for (const baseBranch of notFoundCases) {
      const res = await mgr.createSlot({ repoPath: repo, taskTitle: 'Missing Base', baseBranch });
      expect(res.ok, `expected "${baseBranch}" to fail`).toBe(false);
      expect(res.code, `expected "${baseBranch}" to return BASE_BRANCH_NOT_FOUND`).toBe('BASE_BRANCH_NOT_FOUND');
      expect(existsSync(containerDir)).toBe(false);
    }

    expect(countRegisteredWorktrees(repo)).toBe(1);
    expect(mgr.listSlots(repoKey, true)).toHaveLength(0);
  });

  it('detects refs/heads/osmat and refs/heads/osmat/slot namespace collisions before mkdirSync', async () => {
    for (const blockingBranch of ['osmat', 'osmat/slot']) {
      const repo = initGitRepo();
      runGit(repo, ['branch', blockingBranch]);

      const { repoKey } = resolveCanonicalRepoIdentity(repo);
      const arbiter = new RepoArbiter();
      const worktreesRoot = makeTempDir('osmat-preflight-conflict-wt-');
      const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
      closables.push(arbiter, mgr);

      const containerDir = join(worktreesRoot, repoKey);
      const res = await mgr.createSlot({ repoPath: repo, taskTitle: 'Blocked Namespace' });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('SLOT_BRANCH_NAMESPACE_CONFLICT');
      expect(res.error).toContain(`refs/heads/${blockingBranch}`);
      expect(existsSync(containerDir)).toBe(false);
      expect(countRegisteredWorktrees(repo)).toBe(1);
      expect(mgr.listSlots(repoKey, true)).toHaveLength(0);
    }
  });

  it('rejects an ambiguous local branch and tag before creating a slot at the wrong commit', async () => {
    const repo = initGitRepo();
    runGit(repo, ['tag', 'main']);
    runGit(repo, ['commit', '--allow-empty', '-m', 'advance branch']);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-preflight-ambiguous-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);
    for (const baseBranch of ['main', undefined]) {
      const result = await mgr.createSlot({ repoPath: repo, taskTitle: 'Ambiguous branch', baseBranch });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_BASE_BRANCH');
      expect(countRegisteredWorktrees(repo)).toBe(1);
    }
  });

  it('allows explicit local branch, explicit 40-char SHA, omitted baseBranch on branch, and detached HEAD through probe, merge, and cleanup', async () => {
    const repo = initGitRepo();
    runGit(repo, ['checkout', '-b', 'feature/base']);
    const featureSha = runGit(repo, ['rev-parse', 'HEAD']);
    runGit(repo, ['checkout', 'main']);

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-preflight-ok-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    // 1. Explicit existing local branch
    runGit(repo, ['checkout', 'feature/base']);
    const fromExplicitBranch = await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Explicit Local Branch',
      baseBranch: 'feature/base',
    });
    expect(fromExplicitBranch.ok).toBe(true);
    expect(fromExplicitBranch.slot?.baseBranch).toBe('feature/base');
    writeFileSync(join(fromExplicitBranch.slot!.worktreePath, 'src', 'explicit.ts'), 'export const a = 1;\n', 'utf8');
    const probedExplicit = await mgr.inspectSlotChanges(fromExplicitBranch.slot!);
    expect(probedExplicit.changedFiles).toContain('src/explicit.ts');
    const mergedExplicit = await mgr.mergeSlot(fromExplicitBranch.slot!.slotId);
    expect(mergedExplicit.ok).toBe(true);
    expect(mergedExplicit.cleanedUp).toBe(true);
    expect(existsSync(join(repo, 'src', 'explicit.ts'))).toBe(true);

    // 2. Omitted baseBranch on a local branch
    runGit(repo, ['checkout', 'main']);
    const fromDefaultBranch = await mgr.createSlot({ repoPath: repo, taskTitle: 'Default Main Branch' });
    expect(fromDefaultBranch.ok).toBe(true);
    expect(fromDefaultBranch.slot?.baseBranch).toBe('main');
    writeFileSync(join(fromDefaultBranch.slot!.worktreePath, 'src', 'default.ts'), 'export const b = 2;\n', 'utf8');
    const diffDefault = await mgr.getSlotDiff(fromDefaultBranch.slot!.slotId);
    expect(diffDefault.ok).toBe(true);
    const mergedDefault = await mgr.mergeSlot(fromDefaultBranch.slot!.slotId);
    expect(mergedDefault.ok).toBe(true);
    expect(mergedDefault.cleanedUp).toBe(true);
    expect(existsSync(join(repo, 'src', 'default.ts'))).toBe(true);

    // 3. Explicit 40-char commit SHA (upper/lower case normalized) on detached HEAD
    runGit(repo, ['checkout', '--detach', featureSha]);
    const fromExplicitSha = await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Explicit Commit SHA',
      baseBranch: featureSha.toUpperCase(),
    });
    expect(fromExplicitSha.ok).toBe(true);
    expect(fromExplicitSha.slot?.baseBranch).toBe(featureSha);
    writeFileSync(join(fromExplicitSha.slot!.worktreePath, 'src', 'sha.ts'), 'export const c = 3;\n', 'utf8');
    const probedSha = await mgr.inspectSlotChanges(fromExplicitSha.slot!);
    expect(probedSha.changedFiles).toContain('src/sha.ts');
    const mergedSha = await mgr.mergeSlot(fromExplicitSha.slot!.slotId);
    expect(mergedSha.ok).toBe(true);
    expect(mergedSha.cleanedUp).toBe(true);
    expect(readFileSync(join(repo, 'src', 'sha.ts'), 'utf8')).toContain('c = 3');

    // 4. Omitted baseBranch on detached HEAD
    const detachedHeadSha = runGit(repo, ['rev-parse', 'HEAD']);
    const fromDetachedDefault = await mgr.createSlot({ repoPath: repo, taskTitle: 'Detached Default' });
    expect(fromDetachedDefault.ok).toBe(true);
    expect(fromDetachedDefault.slot?.baseBranch).toBe(detachedHeadSha);
    const removed = await mgr.removeSlot(fromDetachedDefault.slot!.slotId);
    expect(removed.ok).toBe(true);
    expect(existsSync(fromDetachedDefault.slot!.worktreePath)).toBe(false);
  });

  it('passes `--` before path and baseBranch in addWorktreeBranchWithPruneRetry and fails fast on unresolvable base commits', async () => {
    const repo = initGitRepo();
    const wtRoot = makeTempDir('osmat-preflight-args-wt-');
    const wtPath = join(wtRoot, 'slot_valid');

    const execSpy = vi.spyOn(worktreeGitHelpers, 'execGit');
    const added = await addWorktreeBranchWithPruneRetry(repo, 'osmat/slot/arg-sep', wtPath, 'main');
    expect(added.ok).toBe(true);
    expect(added.createdBranchCommit).toMatch(/^[0-9a-f]{40}$/);

    const addCall = execSpy.mock.calls.find(([, args]) => args[0] === 'worktree' && args[1] === 'add');
    expect(addCall?.[1]).toEqual(['worktree', 'add', '-b', 'osmat/slot/arg-sep', '--', wtPath, 'main']);

    execSpy.mockClear();
    const unresolvable = await addWorktreeBranchWithPruneRetry(
      repo,
      'osmat/slot/flag-base',
      join(wtRoot, 'slot_flag'),
      '--lock',
    );
    expect(unresolvable.ok).toBe(false);
    expect(execSpy.mock.calls.some(([, args]) => args[0] === 'worktree' && args[1] === 'add')).toBe(false);
    expect(existsSync(join(wtRoot, 'slot_flag'))).toBe(false);
  });
});

describe('HTTP POST /v1/collab/slots preflight error responses', () => {
  it('returns structured HTTP 400 errors for INVALID_BASE_BRANCH, BASE_BRANCH_NOT_FOUND, and SLOT_BRANCH_NAMESPACE_CONFLICT', async () => {
    const repo = initGitRepo();
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const dataDir = makeTempDir('osmat-http-preflight-');
    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const postSlot = async (body: Record<string, unknown>) => {
      const res = await fetch(`${url}/v1/collab/slots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: repo, taskTitle: 'HTTP Preflight', ...body }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const flagRes = await postSlot({ baseBranch: '--lock' });
    expect(flagRes.status).toBe(400);
    expect(flagRes.json).toMatchObject({ ok: false, error: 'INVALID_BASE_BRANCH' });

    const nonStringRes = await postSlot({ baseBranch: 42 });
    expect(nonStringRes.status).toBe(400);
    expect(nonStringRes.json).toMatchObject({ ok: false, error: 'INVALID_BASE_BRANCH' });

    const missingRes = await postSlot({ baseBranch: 'nonexistent-local-branch' });
    expect(missingRes.status).toBe(400);
    expect(missingRes.json).toMatchObject({ ok: false, error: 'BASE_BRANCH_NOT_FOUND' });

    runGit(repo, ['branch', 'osmat']);
    const conflictRes = await postSlot({});
    expect(conflictRes.status).toBe(400);
    expect(conflictRes.json).toMatchObject({ ok: false, error: 'SLOT_BRANCH_NAMESPACE_CONFLICT' });
    expect(String(conflictRes.json.message)).toContain('refs/heads/osmat');

    expect(existsSync(join(server.collab.slots.worktreesRoot, repoKey))).toBe(false);
    expect(server.collab.slots.listSlots(repoKey, true)).toHaveLength(0);
  });
});
