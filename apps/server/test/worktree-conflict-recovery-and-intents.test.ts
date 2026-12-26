/**
 * Real Git worktree conflict recovery (S10), decision-backed conflictIntents persistence (S9),
 * and legacy osmat-worktrees.db schema migration tests (`worktree-conflict-recovery-and-intents.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];
const activeServers: Array<{ shutdown: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRealGitRepo(): string {
  const repo = makeTempDir('osmat-wt-conflict-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  return "v1";\n}\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);
  return repo;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    try { await activeServers.pop()!.shutdown(); } catch { /* ignore */ }
  }
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('WorktreeSlotManager Conflict Intents Persistence & Recovery', () => {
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

  it('migrates legacy osmat-worktrees.db missing conflict_intents_json idempotently', () => {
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

  it('reconciles interrupted merging slots on startup: restores existing worktrees and frees removed ports', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-reconcile-data-');
    const worktreesRoot = makeTempDir('osmat-wt-reconcile-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr1 = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr1);

    const existing = (await mgr1.createSlot({ repoPath: repo, taskTitle: 'Existing Merging Slot' })).slot!;
    const missing = (await mgr1.createSlot({ repoPath: repo, taskTitle: 'Missing Merging Slot' })).slot!;
    const missingDotGit = (await mgr1.createSlot({ repoPath: repo, taskTitle: 'Missing Git Entry Slot' })).slot!;
    expect(existing.portOffset).toBe(10);
    expect(missing.portOffset).toBe(20);
    expect(missingDotGit.portOffset).toBe(30);
    mgr1.close();

    // Simulate crash during merge: persist status = 'merging' and delete one worktree dir + one .git entry
    rmSync(missing.worktreePath, { recursive: true, force: true });
    rmSync(join(missingDotGit.worktreePath, '.git'), { recursive: true, force: true });
    const sqlite = tryLoadNodeSqlite()!;
    const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-worktrees.db'));
    db.prepare("UPDATE worktree_slots SET status = 'merging', last_error = NULL WHERE slot_id IN (?, ?, ?)").run(
      existing.slotId,
      missing.slotId,
      missingDotGit.slotId,
    );
    db.close();

    // Restart WorktreeSlotManager: startup reconciliation runs synchronously
    const mgr2 = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(mgr2);

    const restored = mgr2.getSlot(existing.slotId);
    expect(restored?.status).toBe('active');
    expect(restored?.lastError).toMatch(/interrupted/i);
    expect(mgr2.getActiveSlot(existing.slotId)?.slotId).toBe(existing.slotId);

    expect(mgr2.getSlot(missing.slotId)?.status).toBe('removed');
    expect(mgr2.getActiveSlot(missing.slotId)).toBeNull();
    expect(mgr2.getSlot(missingDotGit.slotId)?.status).toBe('removed');
    expect(mgr2.getActiveSlot(missingDotGit.slotId)).toBeNull();

    // Freed portOffset 20 is reused by the next created slot
    const replacement = await mgr2.createSlot({ repoPath: repo, taskTitle: 'Reuses Freed Port' });
    expect(replacement.ok).toBe(true);
    expect(replacement.slot?.portOffset).toBe(20);
  });

  it('resets stale merging status on MAIN_WORKING_TREE_DIRTY and MAIN_BRANCH_MISMATCH retries', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-dirty-retry-data-');
    const worktreesRoot = makeTempDir('osmat-wt-dirty-retry-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Dirty Main Retry' })).slot!;
    const sqlite = tryLoadNodeSqlite()!;

    // Force persisted status = 'merging' while main working tree is dirty
    const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-worktrees.db'));
    db.prepare("UPDATE worktree_slots SET status = 'merging', last_error = NULL WHERE slot_id = ?").run(slot.slotId);
    writeFileSync(join(repo, 'dirty.txt'), 'uncommitted change\n', 'utf8');

    const dirtyRes = await mgr.mergeSlot(slot.slotId);
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.code).toBe('MAIN_WORKING_TREE_DIRTY');
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
    expect(mgr.getSlot(slot.slotId)?.lastError).toContain('uncommitted file');
    expect(mgr.getActiveSlot(slot.slotId)?.slotId).toBe(slot.slotId);

    // Clean main working tree, switch branch, and force status = 'merging' again
    rmSync(join(repo, 'dirty.txt'), { force: true });
    execFileSync('git', ['checkout', '-b', 'other-branch'], { cwd: repo, windowsHide: true, stdio: 'pipe' });
    db.prepare("UPDATE worktree_slots SET status = 'merging', last_error = NULL WHERE slot_id = ?").run(slot.slotId);
    db.close();

    const branchRes = await mgr.mergeSlot(slot.slotId);
    expect(branchRes.ok).toBe(false);
    expect(branchRes.code).toBe('MAIN_BRANCH_MISMATCH');
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
    expect(mgr.getSlot(slot.slotId)?.lastError).toContain('other-branch');
    expect(mgr.getActiveSlot(slot.slotId)?.slotId).toBe(slot.slotId);
  });

  it('prunes stale crash-orphaned git worktree registrations before createSlot', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-prune-data-');
    const worktreesRoot = makeTempDir('osmat-wt-prune-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const stale = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Orphaned Slot' })).slot!;
    // Simulate a crash leaving a registered worktree whose directory was deleted from disk
    rmSync(stale.worktreePath, { recursive: true, force: true });
    const beforeList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(beforeList).toContain(stale.slotId);

    const fresh = await mgr.createSlot({ repoPath: repo, taskTitle: 'Fresh Slot After Crash' });
    expect(fresh.ok).toBe(true);
    expect(fresh.slot).toBeDefined();

    const afterList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(afterList).not.toContain(stale.slotId);
    expect(afterList).toContain(fresh.slot!.slotId);
  });

  it('rejects detached HEAD merges with SLOT_BRANCH_MISMATCH, preserves files, resets stale merging, and merges after recovery', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-detached-data-');
    const worktreesRoot = makeTempDir('osmat-wt-detached-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Detached Guard Task',
      intentSummary: 'Keep detached work safe',
    })).slot!;
    const mainHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();

    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    writeFileSync(join(slot.worktreePath, 'src', 'detached-committed.ts'), 'export const DETACHED_COMMITTED = 1;\n', 'utf8');
    execFileSync('git', ['add', 'src/detached-committed.ts'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'feat: detached commit'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const detachedHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim();
    writeFileSync(join(slot.worktreePath, 'src', 'detached-dirty.ts'), 'export const DETACHED_DIRTY = 2;\n', 'utf8');

    // Simulate stale merging status before guard rejection
    const sqlite = tryLoadNodeSqlite()!;
    const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-worktrees.db'));
    db.prepare("UPDATE worktree_slots SET status = 'merging', last_error = NULL WHERE slot_id = ?").run(slot.slotId);
    db.close();

    const blocked = await mgr.mergeSlot(slot.slotId);
    expect(blocked).toMatchObject({ ok: false, cleanedUp: false, code: 'SLOT_BRANCH_MISMATCH' });
    expect(blocked.error).toContain('detached HEAD');
    expect(existsSync(slot.worktreePath)).toBe(true);
    expect(readFileSync(join(slot.worktreePath, 'src', 'detached-committed.ts'), 'utf8')).toContain('DETACHED_COMMITTED');
    expect(readFileSync(join(slot.worktreePath, 'src', 'detached-dirty.ts'), 'utf8')).toContain('DETACHED_DIRTY');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim()).toBe(detachedHeadBefore);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true })).toContain('src/detached-dirty.ts');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).toBe(mainHeadBefore);
    expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(0);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
    expect(mgr.getSlot(slot.slotId)?.lastError).toContain('detached HEAD');
    expect(mgr.getActiveSlot(slot.slotId)?.slotId).toBe(slot.slotId);

    // Recover onto slot.branchName and retry merge
    execFileSync('git', ['checkout', '-B', slot.branchName], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const recovered = await mgr.mergeSlot(slot.slotId);
    expect(recovered).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).not.toBe(mainHeadBefore);
    expect(readFileSync(join(repo, 'src', 'detached-committed.ts'), 'utf8')).toContain('DETACHED_COMMITTED');
    expect(readFileSync(join(repo, 'src', 'detached-dirty.ts'), 'utf8')).toContain('DETACHED_DIRTY');
    expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(1);
  });

  it('rejects switched-branch merges with SLOT_BRANCH_MISMATCH, preserves worktree, and merges after returning to slot branch', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-switched-data-');
    const worktreesRoot = makeTempDir('osmat-wt-switched-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Switched Branch Guard',
      intentSummary: 'Keep switched branch changes safe',
    })).slot!;
    const mainHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();

    execFileSync('git', ['checkout', '-b', 'side-experiment'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    writeFileSync(join(slot.worktreePath, 'src', 'switched-committed.ts'), 'export const SWITCHED_COMMITTED = 1;\n', 'utf8');
    execFileSync('git', ['add', 'src/switched-committed.ts'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'feat: side experiment'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const sideHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim();
    writeFileSync(join(slot.worktreePath, 'src', 'switched-dirty.ts'), 'export const SWITCHED_DIRTY = 2;\n', 'utf8');

    const blocked = await mgr.mergeSlot(slot.slotId);
    expect(blocked).toMatchObject({ ok: false, cleanedUp: false, code: 'SLOT_BRANCH_MISMATCH' });
    expect(blocked.error).toContain('side-experiment');
    expect(existsSync(slot.worktreePath)).toBe(true);
    expect(readFileSync(join(slot.worktreePath, 'src', 'switched-committed.ts'), 'utf8')).toContain('SWITCHED_COMMITTED');
    expect(readFileSync(join(slot.worktreePath, 'src', 'switched-dirty.ts'), 'utf8')).toContain('SWITCHED_DIRTY');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim()).toBe(sideHeadBefore);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).toBe(mainHeadBefore);
    expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(0);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
    expect(mgr.getSlot(slot.slotId)?.lastError).toContain('side-experiment');

    // Return to slot.branchName, fast-forward side-experiment, and retry merge
    execFileSync('git', ['checkout', slot.branchName], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['merge', '--ff-only', 'side-experiment'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const recovered = await mgr.mergeSlot(slot.slotId);
    expect(recovered).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).not.toBe(mainHeadBefore);
    expect(readFileSync(join(repo, 'src', 'switched-committed.ts'), 'utf8')).toContain('SWITCHED_COMMITTED');
    expect(readFileSync(join(repo, 'src', 'switched-dirty.ts'), 'utf8')).toContain('SWITCHED_DIRTY');
    expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(1);
  });

  it('rejects in-progress Git operation markers with SLOT_GIT_OPERATION_IN_PROGRESS and merges after clearing them', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-inprog-data-');
    const worktreesRoot = makeTempDir('osmat-wt-inprog-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'In Progress Marker Guard',
      intentSummary: 'Preserve worktree during active git ops',
    })).slot!;
    const mainHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    const gitDir = resolve(
      slot.worktreePath,
      execFileSync('git', ['rev-parse', '--git-dir'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim(),
    );

    writeFileSync(join(slot.worktreePath, 'src', 'inprog-committed.ts'), 'export const INPROG_COMMITTED = 1;\n', 'utf8');
    execFileSync('git', ['add', 'src/inprog-committed.ts'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'feat: inprog commit'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
    const slotHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim();
    writeFileSync(join(slot.worktreePath, 'src', 'inprog-dirty.ts'), 'export const INPROG_DIRTY = 2;\n', 'utf8');

    const markers: Array<{ name: string; isDir: boolean; detachHead?: boolean }> = [
      { name: 'MERGE_HEAD', isDir: false },
      { name: 'CHERRY_PICK_HEAD', isDir: false },
      { name: 'REVERT_HEAD', isDir: false },
      { name: 'rebase-merge', isDir: true, detachHead: true },
      { name: 'rebase-apply', isDir: true },
      { name: 'BISECT_LOG', isDir: false },
    ];

    for (const marker of markers) {
      if (marker.detachHead) {
        execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
      }
      const markerPath = join(gitDir, marker.name);
      if (marker.isDir) {
        mkdirSync(markerPath, { recursive: true });
      } else {
        writeFileSync(markerPath, `${slotHeadBefore}\n`, 'utf8');
      }

      const blocked = await mgr.mergeSlot(slot.slotId);
      expect(blocked).toMatchObject({ ok: false, cleanedUp: false, code: 'SLOT_GIT_OPERATION_IN_PROGRESS' });
      expect(blocked.error).toContain(marker.name);
      expect(existsSync(slot.worktreePath)).toBe(true);
      expect(readFileSync(join(slot.worktreePath, 'src', 'inprog-committed.ts'), 'utf8')).toContain('INPROG_COMMITTED');
      expect(readFileSync(join(slot.worktreePath, 'src', 'inprog-dirty.ts'), 'utf8')).toContain('INPROG_DIRTY');
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot.worktreePath, encoding: 'utf8', windowsHide: true }).trim()).toBe(slotHeadBefore);
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).toBe(mainHeadBefore);
      expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(0);
      expect(mgr.getSlot(slot.slotId)?.status).toBe('active');
      expect(mgr.getSlot(slot.slotId)?.lastError).toContain(marker.name);

      rmSync(markerPath, { recursive: true, force: true });
      if (marker.detachHead) {
        execFileSync('git', ['checkout', slot.branchName], { cwd: slot.worktreePath, windowsHide: true, stdio: 'pipe' });
      }
    }

    const recovered = await mgr.mergeSlot(slot.slotId);
    expect(recovered).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()).not.toBe(mainHeadBefore);
    expect(readFileSync(join(repo, 'src', 'inprog-committed.ts'), 'utf8')).toContain('INPROG_COMMITTED');
    expect(readFileSync(join(repo, 'src', 'inprog-dirty.ts'), 'utf8')).toContain('INPROG_DIRTY');
    expect(arbiter.listDecisions(slot.repoKey)).toHaveLength(1);
  });

  it('returns HTTP 409 from /v1/collab/slots/:slotId/merge on SLOT_BRANCH_MISMATCH and SLOT_GIT_OPERATION_IN_PROGRESS', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-http409-data-');
    const server = createOsmatServer({ port: 0, workspaceDir: repo, dataDir, skipAdbProbe: true, autoStartRunner: false });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const createRes = await fetch(`${url}/v1/collab/slots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, taskTitle: 'HTTP 409 Guard Slot' }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { ok: boolean; slot: { slotId: string; branchName: string; worktreePath: string } };
    const { slotId, branchName, worktreePath } = created.slot;

    // 1. Detached HEAD -> HTTP 409 SLOT_BRANCH_MISMATCH
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: worktreePath, windowsHide: true, stdio: 'pipe' });
    const mismatchRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(slotId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(mismatchRes.status).toBe(409);
    expect(await mismatchRes.json()).toMatchObject({ ok: false, cleanedUp: false, code: 'SLOT_BRANCH_MISMATCH' });

    // 2. Active MERGE_HEAD -> HTTP 409 SLOT_GIT_OPERATION_IN_PROGRESS
    execFileSync('git', ['checkout', branchName], { cwd: worktreePath, windowsHide: true, stdio: 'pipe' });
    const gitDir = resolve(
      worktreePath,
      execFileSync('git', ['rev-parse', '--git-dir'], { cwd: worktreePath, encoding: 'utf8', windowsHide: true }).trim(),
    );
    const mergeHeadPath = join(gitDir, 'MERGE_HEAD');
    writeFileSync(mergeHeadPath, '0000000000000000000000000000000000000000\n', 'utf8');
    const inProgRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(slotId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(inProgRes.status).toBe(409);
    expect(await inProgRes.json()).toMatchObject({ ok: false, cleanedUp: false, code: 'SLOT_GIT_OPERATION_IN_PROGRESS' });

    // 3. Clear marker and merge cleanly -> HTTP 200
    rmSync(mergeHeadPath, { force: true });
    writeFileSync(join(worktreePath, 'src', 'http-409-recovered.ts'), 'export const OK = true;\n', 'utf8');
    const okRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(slotId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(join(repo, 'src', 'http-409-recovered.ts'))).toBe(true);
  });
});
