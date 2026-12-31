/**
 * Regression tests for main-repo Git state guards, safe abort, detached HEAD merge, and idempotent cleanup retry.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void | Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' }).toString('utf8').trim();
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-merge-guard-repo-');
  runGit(repo, ['init']);
  runGit(repo, ['config', 'user.email', 'test@osmat.dev']);
  runGit(repo, ['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), '{"name":"merge-guard-test"}\n', 'utf8');
  runGit(repo, ['add', '.']);
  runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

afterEach(async () => {
  for (const c of closables.splice(0)) await c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WorktreeSlotManager merge safety guards', () => {
  it('blocks merge with MAIN_GIT_OPERATION_IN_PROGRESS when MERGE_HEAD exists on mainRepoPath, keeps slot active, and preserves MERGE_HEAD', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-merge-guard-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Main Merge Guard' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'feature.ts'), 'export const feature = 1;\n', 'utf8');

    const headSha = runGit(repo, ['rev-parse', 'HEAD']);
    const mergeHeadPath = join(repo, '.git', 'MERGE_HEAD');
    writeFileSync(mergeHeadPath, `${headSha}\n`, 'utf8');

    const blocked = await mgr.mergeSlot(slot.slotId);
    expect(blocked).toMatchObject({
      ok: false,
      cleanedUp: false,
      code: 'MAIN_GIT_OPERATION_IN_PROGRESS',
    });
    expect(blocked.error).toContain('MERGE_HEAD');
    // Must not abort or delete the user's in-progress MERGE_HEAD on mainRepoPath
    expect(existsSync(mergeHeadPath)).toBe(true);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
    expect(existsSync(slot.worktreePath)).toBe(true);

    // Clearing MERGE_HEAD lets the same slot merge cleanly
    rmSync(mergeHeadPath, { force: true });
    const merged = await mgr.mergeSlot(slot.slotId);
    expect(merged.ok).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(existsSync(join(repo, 'src', 'feature.ts'))).toBe(true);
  });

  it('rejects a locked main index before auto-committing the slot or starting a merge', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-merge-guard-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Lock Failure Merge' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'locked-merge.ts'), 'export const x = 1;\n', 'utf8');

    const slotHead = runGit(slot.worktreePath, ['rev-parse', 'HEAD']);
    const indexLockPath = join(repo, '.git', 'index.lock');
    writeFileSync(indexLockPath, '', 'utf8');
    try {
      const failed = await mgr.mergeSlot(slot.slotId);
      expect(failed.ok).toBe(false);
      expect(failed.code).toBe('MERGE_FAILED');
      expect(failed.cleanedUp).toBe(false);
      expect(failed.error).toContain('index.lock');
      expect(failed.error).not.toContain('MERGE_HEAD missing');
      expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
      expect(existsSync(indexLockPath)).toBe(true);
      expect(existsSync(join(repo, 'src', 'locked-merge.ts'))).toBe(false);
      expect(runGit(slot.worktreePath, ['rev-parse', 'HEAD'])).toBe(slotHead);
      expect(readFileSync(join(slot.worktreePath, 'src', 'locked-merge.ts'), 'utf8')).toContain('export const x');
    } finally {
      rmSync(indexLockPath, { force: true });
    }
    expect(await mgr.mergeSlot(slot.slotId)).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(join(repo, 'src', 'locked-merge.ts'))).toBe(true);
  });

  it('supports detached HEAD slot creation and merge, and rejects moved detached HEAD with MAIN_BRANCH_MISMATCH', async () => {
    const repo = initGitRepo();
    const initialCommit = runGit(repo, ['rev-parse', 'HEAD']);
    runGit(repo, ['checkout', '--detach', initialCommit]);

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-merge-guard-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Detached Head Slot' })).slot!;
    expect(slot.baseBranch).toBe(initialCommit);
    writeFileSync(join(slot.worktreePath, 'src', 'detached.ts'), 'export const detached = true;\n', 'utf8');

    // Create a second commit and move detached HEAD away -> must fail with MAIN_BRANCH_MISMATCH
    writeFileSync(join(repo, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
    runGit(repo, ['add', 'src/other.ts']);
    runGit(repo, ['commit', '-m', 'advance detached head']);
    const movedCommit = runGit(repo, ['rev-parse', 'HEAD']);
    expect(movedCommit).not.toBe(initialCommit);

    const mismatched = await mgr.mergeSlot(slot.slotId);
    expect(mismatched).toMatchObject({
      ok: false,
      cleanedUp: false,
      code: 'MAIN_BRANCH_MISMATCH',
    });
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');

    // Checkout the original detached HEAD commit -> merge succeeds cleanly
    runGit(repo, ['checkout', '--detach', initialCommit]);
    const merged = await mgr.mergeSlot(slot.slotId);
    expect(merged.ok).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(merged.mergedCommit).toBeTruthy();
    expect(existsSync(join(repo, 'src', 'detached.ts'))).toBe(true);
    expect(readFileSync(join(repo, 'src', 'detached.ts'), 'utf8')).toContain('detached = true');
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');
  });

  it('preserves legacy slots with a literal HEAD base even when retrying cleanup', async () => {
    const repo = initGitRepo();
    runGit(repo, ['checkout', '--detach', 'HEAD']);
    const arbiter = new RepoArbiter();
    const dataDir = makeTempDir('osmat-merge-guard-data-');
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot: join(dataDir, 'worktrees') });
    closables.push(arbiter, mgr);
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Legacy HEAD' })).slot!;
    const file = join(slot.worktreePath, 'src', 'pending.ts');
    writeFileSync(file, 'export const pending = true;\n');
    const sqlite = tryLoadNodeSqlite()!;
    const db = new sqlite.DatabaseSync(mgr.dbPath);
    try {
      for (const status of ['active', 'merged']) {
        db.prepare("UPDATE worktree_slots SET base_branch = 'HEAD', status = ? WHERE slot_id = ?").run(status, slot.slotId);
        expect(await mgr.mergeSlot(slot.slotId)).toMatchObject({
          ok: false, cleanedUp: false, code: 'MAIN_BRANCH_MISMATCH',
        });
        expect(mgr.getSlot(slot.slotId)?.status).toBe(status);
        expect(existsSync(file)).toBe(true);
        expect(runGit(slot.worktreePath, ['rev-parse', 'HEAD'])).toBe(slot.baseBranch);
      }
    } finally {
      db.close();
    }
  });

  it('retries cleanup idempotently on mergeSlot after SLOT_CLEANUP_FAILED without duplicating the merge commit', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-merge-guard-wt-');
    let failCleanup = true;
    const mgr = new WorktreeSlotManager({
      arbiter,
      worktreesRoot,
      onBeforeRemoveSlot: () => {
        if (failCleanup) throw new Error('EBUSY: transient lock');
      },
    });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Cleanup Retry Slot' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'retry.ts'), 'export const retried = true;\n', 'utf8');

    const first = await mgr.mergeSlot(slot.slotId);
    expect(first).toMatchObject({
      ok: false,
      code: 'SLOT_CLEANUP_FAILED',
      cleanedUp: false,
    });
    expect(first.mergedCommit).toBeTruthy();
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');
    expect(existsSync(slot.worktreePath)).toBe(true);

    const commitCountAfterFirst = Number(runGit(repo, ['rev-list', '--count', 'HEAD']));

    // Explicitly disabling cleanup on an already-merged slot still returns ALREADY_MERGED
    const noCleanupRetry = await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false });
    expect(noCleanupRetry).toMatchObject({
      ok: false,
      code: 'ALREADY_MERGED',
      cleanedUp: false,
    });

    // Once the lock clears, retrying mergeSlot cleans up the retained worktree without re-merging
    failCleanup = false;
    const retry = await mgr.mergeSlot(slot.slotId);
    expect(retry).toMatchObject({
      ok: true,
      slotId: slot.slotId,
      cleanedUp: true,
    });
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(Number(runGit(repo, ['rev-list', '--count', 'HEAD']))).toBe(commitCountAfterFirst);
    const finalized = mgr.getSlot(slot.slotId);
    expect(finalized?.status).toBe('merged');
    expect(finalized?.lastError).toBeUndefined();
  });
});
