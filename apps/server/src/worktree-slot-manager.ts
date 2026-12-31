/**
 * Git Worktree Slot Lifecycle, Cross-Worktree Conflict Radar & Single-Integrator Merge Queue (`worktree-slot-manager.ts`).
 * - Creates isolated worktrees outside the business repo (`<dataDir>/worktrees/<repoKey>/<slotId>`) — zero repo clutter
 * - Syncs `.worktreeinclude` (or safe `.env`/`.env.local` defaults) without path traversal
 * - Mounts Windows NTFS Junction / POSIX symlink for `node_modules` when lockfile matches (unlinks safely before teardown)
 * - Scans real-time file overlaps across main tree, active worktree slots, and shared-tree leases
 * - Serializes merges per repository via Single Integrator rebase-and-merge with automatic `doNotRevert` decision capture
 * Author: Tanner
 */
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  OverlapConflictAlert,
  OverlapConflictHolder,
  WorkspaceDecisionRecord,
  WorktreeMergeResult,
  WorktreeSlotDiffPayload,
  WorktreeSlotRecord,
} from '@osmat/protocol';
import { closeSqliteWithWalTruncate, openSqliteWithCorruptRecovery, tryLoadNodeSqlite, type SqliteDatabaseLike } from './product-sqlite-schema.js';
import { resolveCanonicalRepoIdentity, type RepoArbiter } from './repo-arbiter.js';
import {
  addWorktreeBranchWithPruneRetry,
  buildCreatedWorktreeSlotRecord,
  prepareWorktreeSlotTarget,
  rollbackCreatedWorktree,
  type CreateWorktreeSlotInput,
} from './worktree-create-helpers.js';
import { collectWorktreeSlotDiff } from './worktree-diff-helpers.js';
import {
  applySlotProbeUpdates,
  collectConflictIntents,
  ensureSlotsSchema,
  execGit,
  mapWithConcurrency,
  normalizeComparablePath,
  parsePorcelainPaths,
  probeSlotChanges,
  removeWorktreeDirectory,
  rowToSlot,
  safeUnlinkJunctionOrSymlink,
  verifyWorktreeGitState,
} from './worktree-git-helpers.js';
import { isSlotManagedLocalPath } from './worktree-include-guard.js';
import {
  cleanupRemovedWorktreeSlots,
  reconcileInterruptedMerges,
  restoreSlotLink,
  safeAbortGitOperation,
  scheduleInterruptedSlotCleanup,
  verifyMainBaseMatch,
  verifyMainRepoGitState,
} from './worktree-merge-helpers.js';

const SLOT_SCAN_CONCURRENCY = 4;

export type { CreateWorktreeSlotInput };

export interface WorktreeSlotManagerOptions {
  dataDir?: string | null;
  worktreesRoot?: string;
  arbiter: RepoArbiter;
  onRegisterSlotWorkspace?: (worktreePath: string) => void | Promise<void>;
  onBeforeRemoveSlot?: (worktreePath: string) => void | Promise<void>;
}

export class WorktreeSlotManager {
  readonly dbPath: string;
  readonly worktreesRoot: string;
  private readonly db: SqliteDatabaseLike;
  private readonly arbiter: RepoArbiter;
  private readonly mergeQueues = new Map<string, Promise<unknown>>();
  private readonly startupRecovery: Promise<void>;
  private readonly onRegisterSlotWorkspace?: (worktreePath: string) => void | Promise<void>;
  private readonly onBeforeRemoveSlot?: (worktreePath: string) => void | Promise<void>;
  private closed = false;

  constructor(options: WorktreeSlotManagerOptions) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime.');
    this.arbiter = options.arbiter;
    this.onRegisterSlotWorkspace = options.onRegisterSlotWorkspace;
    this.onBeforeRemoveSlot = options.onBeforeRemoveSlot;

    if (options.dataDir && options.dataDir.trim()) {
      const resolvedData = resolve(options.dataDir.trim());
      mkdirSync(resolvedData, { recursive: true, mode: 0o700 });
      this.dbPath = join(resolvedData, 'osmat-worktrees.db');
      const tmpNorm = resolve(tmpdir()).toLowerCase();
      const inTmp = resolvedData.toLowerCase().startsWith(tmpNorm);
      this.worktreesRoot =
        options.worktreesRoot?.trim() ||
        process.env.OSMAT_WORKTREES_DIR?.trim() ||
        (inTmp ? `${resolvedData}-worktrees` : join(homedir(), '.cache', 'osmat-worktrees'));
    } else {
      this.dbPath = ':memory:';
      this.worktreesRoot =
        options.worktreesRoot?.trim() ||
        process.env.OSMAT_WORKTREES_DIR?.trim() ||
        join(tmpdir(), 'osmat-worktrees');
    }
    let interruptedRemoved: WorktreeSlotRecord[] = [];
    this.db = openSqliteWithCorruptRecovery({
      sqlite,
      dbPath: this.dbPath,
      label: 'WorktreeSlotManager',
      init: (db) => {
        ensureSlotsSchema(db);
        interruptedRemoved = reconcileInterruptedMerges(db).markedRemoved;
      },
    });
    this.startupRecovery = scheduleInterruptedSlotCleanup(
      interruptedRemoved,
      this.arbiter,
      (repoKey, task) => this.runQueuedPerRepo(repoKey, task),
    );
  }

  waitForStartupRecovery(): Promise<void> {
    return this.startupRecovery;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSqliteWithWalTruncate(this.db, this.dbPath);
  }

  private saveSlot(slot: WorktreeSlotRecord): void {
    this.db.prepare(`
      INSERT INTO worktree_slots (
        slot_id, repo_key, main_repo_path, worktree_path, branch_name, base_branch,
        task_title, intent_summary, owner_run_id, owner_session_id, agent_id, status,
        port_offset, linked_node_modules, copied_includes_json, changed_files_json,
        additions, deletions, conflict_files_json, conflict_intents_json, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot_id) DO UPDATE SET
        status = excluded.status,
        linked_node_modules = excluded.linked_node_modules,
        owner_run_id = excluded.owner_run_id,
        owner_session_id = excluded.owner_session_id,
        agent_id = excluded.agent_id,
        changed_files_json = excluded.changed_files_json,
        additions = excluded.additions,
        deletions = excluded.deletions,
        conflict_files_json = excluded.conflict_files_json,
        conflict_intents_json = excluded.conflict_intents_json,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      slot.slotId,
      slot.repoKey,
      slot.mainRepoPath,
      slot.worktreePath,
      slot.branchName,
      slot.baseBranch,
      slot.taskTitle,
      slot.intentSummary,
      slot.ownerRunId ?? null,
      slot.ownerSessionId ?? null,
      slot.agentId ?? null,
      slot.status,
      slot.portOffset,
      slot.linkedNodeModules ? 1 : 0,
      JSON.stringify(slot.copiedIncludes),
      JSON.stringify(slot.changedFiles),
      slot.additions,
      slot.deletions,
      JSON.stringify(slot.conflictFiles ?? []),
      JSON.stringify(slot.conflictIntents ?? []),
      slot.lastError ?? null,
      slot.createdAt,
      slot.updatedAt,
    );
  }

  getSlot(slotId: string): WorktreeSlotRecord | null {
    const row = this.db.prepare('SELECT * FROM worktree_slots WHERE slot_id = ?').get(slotId.trim());
    return row ? rowToSlot(row) : null;
  }

  isRunnableSlot(slot: WorktreeSlotRecord | null | undefined): slot is WorktreeSlotRecord {
    if (!slot) return false;
    if (slot.status !== 'active' && slot.status !== 'conflict') return false;
    return existsSync(slot.worktreePath) && existsSync(join(slot.worktreePath, '.git'));
  }

  getActiveSlot(slotId: string): WorktreeSlotRecord | null {
    const slot = this.getSlot(slotId);
    return this.isRunnableSlot(slot) ? slot : null;
  }

  findSlotByWorktreePath(rawPath: string): WorktreeSlotRecord | null {
    const norm = normalizeComparablePath(rawPath);
    const active = this.listSlots(undefined, false);
    return active.find((s) => normalizeComparablePath(s.worktreePath) === norm) ?? null;
  }

  listSlots(repoKey?: string, includeClosed = false): WorktreeSlotRecord[] {
    const activeClause =
      "(status NOT IN ('merged', 'removed') OR (status = 'merged' AND TRIM(COALESCE(last_error, '')) != ''))";
    const rows = repoKey
      ? includeClosed
        ? this.db.prepare('SELECT * FROM worktree_slots WHERE repo_key = ? ORDER BY created_at DESC').all(repoKey)
        : this.db
            .prepare(`SELECT * FROM worktree_slots WHERE repo_key = ? AND ${activeClause} ORDER BY created_at DESC`)
            .all(repoKey)
      : includeClosed
        ? this.db.prepare('SELECT * FROM worktree_slots ORDER BY created_at DESC').all()
        : this.db
            .prepare(`SELECT * FROM worktree_slots WHERE ${activeClause} ORDER BY created_at DESC`)
            .all();
    return rows.map(rowToSlot);
  }

  private allocatePortOffset(repoKey: string): number {
    const used = new Set(this.listSlots(repoKey, false).map((s) => s.portOffset));
    for (let offset = 10; offset <= 500; offset += 10) {
      if (!used.has(offset)) return offset;
    }
    return 10 + Math.floor(Math.random() * 400);
  }

  async createSlot(input: CreateWorktreeSlotInput): Promise<{ ok: boolean; slot?: WorktreeSlotRecord; error?: string; code?: string }> {
    const identity = resolveCanonicalRepoIdentity(input.repoPath);
    if (!identity.isGitRepo) {
      return {
        ok: false,
        code: 'NOT_A_GIT_REPO',
        error: `Directory "${identity.repoRoot}" is not a Git repository; cannot create an isolated worktree slot.`,
      };
    }

    const headCheck = await execGit(identity.repoRoot, ['rev-parse', '--verify', 'HEAD']);
    if (!headCheck.ok) {
      return {
        ok: false,
        code: 'UNBORN_HEAD',
        error: 'Repository has no commits yet; create an initial commit before spawning worktree slots.',
      };
    }

    const created = await this.runQueuedPerRepo(identity.repoKey, async () => {
      if (this.listSlots(identity.repoKey, false).some((s) => !existsSync(s.worktreePath))) {
        await execGit(identity.repoRoot, ['worktree', 'prune']);
      }
      const prepared = await prepareWorktreeSlotTarget(
        identity.repoRoot,
        identity.repoKey,
        this.worktreesRoot,
        headCheck.stdout.trim(),
        input,
      );
      if (!prepared.ok) return prepared;
      const { target } = prepared;
      const addRes = await addWorktreeBranchWithPruneRetry(
        identity.repoRoot,
        target.branchName,
        target.worktreePath,
        target.baseBranch,
      );
      if (!addRes.ok) {
        return {
          ok: false as const,
          code: 'WORKTREE_ADD_FAILED',
          error: `git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
        };
      }

      try {
        const slot = await buildCreatedWorktreeSlotRecord(
          identity.repoRoot,
          identity.repoKey,
          target,
          input,
          this.allocatePortOffset(identity.repoKey),
        );
        this.saveSlot(slot);

        if (input.ownerRunId) {
          this.arbiter.acquireLease({
            runId: input.ownerRunId,
            sessionId: input.ownerSessionId,
            repoKey: identity.repoKey,
            workspacePath: target.worktreePath,
            slotId: target.slotId,
            mode: 'isolated_worktree',
            agentLabel: input.agentId || 'osmat',
            taskTitle: target.taskTitle,
            intentSummary: target.intentSummary,
            writeScope: { allowGlobs: ['**'], allowHotspots: true },
            force: true,
          });
        }
        return { ok: true as const, slot };
      } catch (err) {
        try {
          this.db.prepare('DELETE FROM worktree_slots WHERE slot_id = ?').run(target.slotId);
        } catch { /* best effort DB cleanup */ }
        await rollbackCreatedWorktree({
          mainRepoPath: identity.repoRoot,
          worktreesRoot: this.worktreesRoot,
          worktreePath: target.worktreePath,
          branchName: target.branchName,
          expectedBranchCommit: addRes.createdBranchCommit,
        });
        throw err;
      }
    });

    if (!created.ok) return created;

    try {
      await this.onRegisterSlotWorkspace?.(created.slot.worktreePath);
    } catch { /* best effort registration */ }

    return created;
  }

  async inspectSlotChanges(slot: WorktreeSlotRecord): Promise<WorktreeSlotRecord> {
    const probe = await probeSlotChanges(slot);
    const removedSlots: WorktreeSlotRecord[] = [];
    const updated = applySlotProbeUpdates(this.db, [probe], {
      readUnchanged: true,
      onMarkedRemoved: (removed) => removedSlots.push(...removed),
    })[0]!;
    if (removedSlots.length > 0) {
      await cleanupRemovedWorktreeSlots(removedSlots, this.arbiter);
    }
    return updated;
  }

  async getSlotDiff(slotId: string): Promise<{
    ok: boolean;
    diff?: WorktreeSlotDiffPayload;
    errorCode?: 'slot_not_found' | 'git_diff_failed';
    error?: string;
  }> {
    const slot = this.getSlot(slotId);
    if (!slot || !existsSync(slot.worktreePath)) {
      return { ok: false, errorCode: 'slot_not_found', error: `Worktree slot "${slotId}" not found.` };
    }
    const fresh = await this.inspectSlotChanges(slot);
    if (fresh.status === 'error' || fresh.status === 'removed') {
      return {
        ok: false,
        errorCode: 'slot_not_found',
        error: fresh.lastError || `Worktree slot "${slotId}" is ${fresh.status}.`,
      };
    }
    const collected = await collectWorktreeSlotDiff(slot.worktreePath, slot.baseBranch);
    if (!collected.ok) {
      return { ok: false, errorCode: collected.errorCode, error: collected.error };
    }
    return {
      ok: true,
      diff: {
        slotId: fresh.slotId,
        branchName: fresh.branchName,
        baseBranch: fresh.baseBranch,
        changedFiles: fresh.changedFiles,
        additions: fresh.additions,
        deletions: fresh.deletions,
        patch: collected.patch,
        truncated: collected.truncated,
      },
    };
  }

  async scanMainDirtyFiles(repoRoot: string): Promise<string[]> {
    const res = await execGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (!res.ok) throw new Error(res.stderr.trim());
    return parsePorcelainPaths(res.stdout);
  }

  async scanOverlapRadar(repoPath: string): Promise<{
    repoKey: string;
    repoRoot: string;
    isGitRepo: boolean;
    baseBranch?: string;
    mainDirtyFiles: string[];
    slots: WorktreeSlotRecord[];
    overlaps: OverlapConflictAlert[];
  }> {
    await this.startupRecovery;
    const identity = resolveCanonicalRepoIdentity(repoPath);
    const [baseBranchRes, mainDirtyFiles] = identity.isGitRepo
      ? await Promise.all([
          execGit(identity.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
          this.scanMainDirtyFiles(identity.repoRoot),
        ])
      : [null, []];
    const baseBranch = baseBranchRes?.ok ? baseBranchRes.stdout.trim() : undefined;

    const rawSlots = this.listSlots(identity.repoKey, false);
    const probes = await mapWithConcurrency(rawSlots, SLOT_SCAN_CONCURRENCY, probeSlotChanges);
    const removedSlots: WorktreeSlotRecord[] = [];
    const slots = applySlotProbeUpdates(this.db, probes, {
      batch: true,
      onMarkedRemoved: (removed) => removedSlots.push(...removed),
    });
    if (removedSlots.length > 0) {
      await cleanupRemovedWorktreeSlots(removedSlots, this.arbiter);
    }
    const visibleSlots = slots.filter(
      (s) => s.status !== 'removed' && (s.status !== 'merged' || Boolean(s.lastError?.trim())),
    );
    const activeSlots = visibleSlots.filter((s) => s.status !== 'error' && s.status !== 'merged');

    const byFile = new Map<string, OverlapConflictHolder[]>();
    const addHolder = (relPath: string, holder: OverlapConflictHolder) => {
      if (!relPath) return;
      const list = byFile.get(relPath) ?? [];
      if (!list.some((h) => h.kind === holder.kind && h.id === holder.id)) {
        list.push(holder);
        byFile.set(relPath, list);
      }
    };

    for (const f of mainDirtyFiles) {
      addHolder(f, { kind: 'main', id: 'main', label: `主工作树 (${baseBranch ?? 'HEAD'})`, branch: baseBranch });
    }
    for (const slot of activeSlots) {
      for (const f of slot.changedFiles) {
        addHolder(f, {
          kind: 'worktree',
          id: slot.slotId,
          label: `${slot.agentId || 'osmat'} · ${slot.taskTitle}`,
          branch: slot.branchName,
          intentSummary: slot.intentSummary,
        });
      }
    }

    // Also include active shared-tree leases that have modified files in the ledger
    const activeSharedLeases = this.arbiter
      .listActiveLeases(identity.repoKey)
      .filter((l) => l.mode === 'scoped_shared');
    if (activeSharedLeases.length > 0) {
      const recent = this.arbiter.listRecentChanges(identity.repoKey, undefined, 100);
      const leaseByRun = new Map(activeSharedLeases.map((l) => [l.runId, l]));
      for (const chg of recent) {
        const lease = leaseByRun.get(chg.authorRunId);
        if (!lease) continue;
        addHolder(chg.relPath, {
          kind: 'lease',
          id: lease.runId,
          label: `${lease.agentLabel} · ${lease.taskTitle}`,
          intentSummary: lease.intentSummary,
        });
      }
    }

    const overlaps: OverlapConflictAlert[] = [];
    for (const [relPath, holders] of byFile.entries()) {
      if (holders.length < 2) continue;
      const hasMultiTree = holders.filter((h) => h.kind === 'worktree' || h.kind === 'main').length >= 2;
      overlaps.push({
        relPath,
        severity: hasMultiTree ? 'critical' : 'warning',
        holders,
      });
    }
    overlaps.sort((a, b) => (a.severity === b.severity ? a.relPath.localeCompare(b.relPath) : a.severity === 'critical' ? -1 : 1));

    return {
      repoKey: identity.repoKey,
      repoRoot: identity.repoRoot,
      isGitRepo: identity.isGitRepo,
      baseBranch,
      mainDirtyFiles,
      slots: visibleSlots,
      overlaps,
    };
  }

  private runQueuedPerRepo<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.mergeQueues.get(repoKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.mergeQueues.set(repoKey, next);
    return next.finally(() => {
      if (this.mergeQueues.get(repoKey) === next) this.mergeQueues.delete(repoKey);
    });
  }

  async mergeSlot(
    slotId: string,
    opts?: { autoCommitSlot?: boolean; cleanupAfterMerge?: boolean; recordDecision?: boolean },
  ): Promise<WorktreeMergeResult> {
    const initial = this.getSlot(slotId);
    if (!initial) {
      return { ok: false, slotId, cleanedUp: false, code: 'SLOT_NOT_FOUND', error: `Slot "${slotId}" not found.` };
    }
    return this.runQueuedPerRepo(initial.repoKey, () => this.mergeSlotSerialized(slotId, opts));
  }

  private async mergeSlotSerialized(
    slotId: string,
    opts?: { autoCommitSlot?: boolean; cleanupAfterMerge?: boolean; recordDecision?: boolean },
  ): Promise<WorktreeMergeResult> {
    const slot = this.getSlot(slotId);
    if (!slot) {
      return { ok: false, slotId, cleanedUp: false, code: 'SLOT_NOT_FOUND', error: `Slot "${slotId}" not found.` };
    }
    // A legacy literal HEAD makes HEAD..HEAD empty even when the slot has unmerged commits.
    if (slot.baseBranch === 'HEAD') {
      return {
        ok: false, slotId, cleanedUp: false, code: 'MAIN_BRANCH_MISMATCH',
        error: 'This slot has no fixed base. Preserve its changes and recreate it from the intended branch before merging.',
      };
    }
    if (slot.status === 'merged') {
      if (opts?.cleanupAfterMerge !== false) {
        const removed = await this.removeSlotSerialized(slotId, { markStatus: 'merged' });
        if (!removed.ok) {
          return { ok: false, slotId, baseBranch: slot.baseBranch, cleanedUp: false, code: 'SLOT_CLEANUP_FAILED', error: removed.error };
        }
        return { ok: true, slotId, baseBranch: slot.baseBranch, cleanedUp: true };
      }
      return { ok: false, slotId, cleanedUp: false, code: 'ALREADY_MERGED', error: 'Slot is already merged.' };
    }
    if (!existsSync(slot.worktreePath)) {
      return { ok: false, slotId, cleanedUp: false, code: 'SLOT_NOT_FOUND', error: `Slot "${slotId}" does not exist on disk.` };
    }

    let result: WorktreeMergeResult | undefined;
    try {
      result = await this.commitAndMerge(slot, opts);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result = { ok: false, slotId, cleanedUp: false, code: 'SLOT_MERGE_ERROR', error };
    } finally {
      const keep = !result?.ok || opts?.cleanupAfterMerge === false;
      if (keep && !restoreSlotLink(slot)) {
        const error = [result?.error, 'Failed to restore node_modules link. Check dependencies and lockfile.'].filter(Boolean).join(' ');
        result = { ...result, ok: false, slotId, cleanedUp: false, code: 'LINK_RESTORE_FAILED', error };
      }
    }
    if (!result.ok) {
      const current = this.getSlot(slotId);
      const isMainPrecondition =
        result.code === 'MAIN_BRANCH_MISMATCH' ||
        result.code === 'MAIN_WORKING_TREE_DIRTY' ||
        result.code === 'MAIN_GIT_OPERATION_IN_PROGRESS';
      if (!isMainPrecondition) {
        if (current) {
          const keepActive =
            result.code === 'SLOT_DIRTY' ||
            result.code === 'SLOT_BRANCH_MISMATCH' ||
            result.code === 'SLOT_GIT_OPERATION_IN_PROGRESS';
          const conflict = result.code === 'REBASE_CONFLICT' || result.code === 'MERGE_FAILED';
          this.saveSlot({
            ...current,
            status: current.status === 'merged' ? 'merged' : keepActive ? 'active' : conflict ? 'conflict' : 'error',
            linkedNodeModules: slot.linkedNodeModules,
            conflictFiles: current.status === 'merged' ? [] : result.conflictFiles,
            conflictIntents: current.status === 'merged' ? [] : result.conflictIntents,
            lastError: result.error,
            updatedAt: new Date().toISOString(),
          });
        }
      } else if (current?.status === 'merging') {
        this.saveSlot({
          ...current,
          status: 'active',
          lastError: result.error,
          updatedAt: new Date().toISOString(),
        });
      }
      return result;
    }
    this.markSlotMergedAndReleaseLease(slot);
    if (opts?.cleanupAfterMerge !== false) {
      const removed = await this.removeSlotSerialized(slotId, { markStatus: 'merged' });
      if (!removed.ok) return { ...result, ok: false, code: 'SLOT_CLEANUP_FAILED', error: removed.error };
      return { ...result, cleanedUp: true };
    }
    return result;
  }

  private markSlotMergedAndReleaseLease(slot: WorktreeSlotRecord): void {
    const current = this.getSlot(slot.slotId) ?? slot;
    this.saveSlot({
      ...current,
      status: 'merged',
      conflictFiles: [],
      conflictIntents: [],
      lastError: undefined,
      updatedAt: new Date().toISOString(),
    });
    if (slot.ownerRunId) {
      try {
        this.arbiter.releaseLease(slot.ownerRunId);
      } catch (err) {
        console.warn(`[WorktreeSlotManager] Non-fatal: failed to release lease for merged slot ${slot.slotId}:`, err);
      }
    }
  }

  private async commitAndMerge(
    slot: WorktreeSlotRecord,
    opts?: { autoCommitSlot?: boolean; recordDecision?: boolean },
  ): Promise<WorktreeMergeResult> {
    const { slotId } = slot;
    const fail = (code: string, error: string): WorktreeMergeResult => ({
      ok: false,
      slotId,
      baseBranch: slot.baseBranch,
      cleanedUp: false,
      code,
      error,
    });
    // 1. Require main repo on baseBranch (or matching detached HEAD), idle Git state, and clean working tree
    const mainBaseCheck = await verifyMainBaseMatch(slot.mainRepoPath, slot.baseBranch);
    if (!mainBaseCheck.ok) return fail(mainBaseCheck.code, mainBaseCheck.error);

    const mainGitState = await verifyMainRepoGitState(slot.mainRepoPath);
    if (!mainGitState.ok) return fail(mainGitState.code, mainGitState.error);

    const mainDirty = await this.scanMainDirtyFiles(slot.mainRepoPath);
    if (mainDirty.length > 0) {
      return fail(
        'MAIN_WORKING_TREE_DIRTY',
        `Main working tree has ${mainDirty.length} uncommitted file(s) (${mainDirty.slice(0, 4).join(', ')}). Commit or stash them before sequential merge.`,
      );
    }

    const slotGitState = await verifyWorktreeGitState(slot.worktreePath, slot.branchName);
    if (!slotGitState.ok) return fail(slotGitState.code, slotGitState.error);

    this.saveSlot({ ...slot, status: 'merging', lastError: undefined, updatedAt: new Date().toISOString() });

    // 2. Stage & commit dirty changes inside the slot (skipping linked node_modules!)
    const slotPorcelain = await execGit(slot.worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (!slotPorcelain.ok) throw new Error(slotPorcelain.stderr.trim());
    const include = (file: string) => !isSlotManagedLocalPath(slot, file);
    const dirtyInSlot = parsePorcelainPaths(slotPorcelain.stdout).filter(include);
    if (dirtyInSlot.length > 0) {
      if (opts?.autoCommitSlot === false) {
        return {
          ok: false,
          slotId,
          cleanedUp: false,
          code: 'SLOT_DIRTY',
          error: `Slot has ${dirtyInSlot.length} uncommitted file(s) and autoCommitSlot=false.`,
        };
      }
      // Temporarily unlink node_modules junction so `git add` can never touch it
      if (slot.linkedNodeModules) {
        safeUnlinkJunctionOrSymlink(join(slot.worktreePath, 'node_modules'));
      }
      const pathsToStage = parsePorcelainPaths(slotPorcelain.stdout, { unstagedOnly: true })
        .filter(include);
      if (pathsToStage.length > 0) {
        const addRes = await execGit(slot.worktreePath, ['--literal-pathspecs', 'add', '--', ...pathsToStage]);
        if (!addRes.ok) {
          return { ok: false, slotId, cleanedUp: false, code: 'SLOT_STAGE_FAILED', error: addRes.stderr.trim() };
        }
      }
      const commitRes = await execGit(slot.worktreePath, [
        '-c', 'user.name=Tanner',
        '-c', 'user.email=tanner@osmat.local',
        'commit', '-m', `feat(slot): ${slot.taskTitle}`,
      ]);
      if (!commitRes.ok) {
        return { ok: false, slotId, cleanedUp: false, code: 'SLOT_COMMIT_FAILED', error: commitRes.stderr.trim() };
      }
    }

    const freshSlot = await this.inspectSlotChanges({ ...slot, status: 'merging' });
    const aheadRes = await execGit(slot.worktreePath, ['rev-list', '--count', `${slot.baseBranch}..HEAD`]);
    if (!aheadRes.ok || !/^\d+$/.test(aheadRes.stdout.trim())) {
      throw new Error(aheadRes.stderr.trim() || 'Invalid git rev-list count.');
    }
    if (aheadRes.stdout.trim() === '0') {
      return { ok: true, slotId, baseBranch: slot.baseBranch, cleanedUp: false };
    }

    // 3. Rebase slot branch onto latest baseBranch unless baseBranch is already an ancestor of HEAD (e.g. after `git merge <baseBranch>`)
    const ancestorRes = await execGit(slot.worktreePath, ['merge-base', '--is-ancestor', slot.baseBranch, 'HEAD']);
    if (!ancestorRes.ok) {
      const rebaseRes = await execGit(slot.worktreePath, ['rebase', slot.baseBranch]);
      if (!rebaseRes.ok) {
        const unmergedRes = await execGit(slot.worktreePath, ['diff', '--name-only', '-z', '--diff-filter=U']);
        const conflictFiles = unmergedRes.ok
          ? unmergedRes.stdout.split('\0').filter(Boolean)
          : freshSlot.changedFiles;
        const abortOut = await safeAbortGitOperation(slot.worktreePath, 'rebase', rebaseRes.stderr);
        const conflictIntents = collectConflictIntents(conflictFiles, slot, this.arbiter);
        return {
          ok: false,
          slotId,
          baseBranch: slot.baseBranch,
          conflictFiles,
          conflictIntents,
          cleanedUp: false,
          code: 'REBASE_CONFLICT',
          error: abortOut.aborted
            ? `Rebase onto ${slot.baseBranch} conflicted on: ${conflictFiles.join(', ')}. Aborted safely without touching main.`
            : `Rebase onto ${slot.baseBranch} failed: ${rebaseRes.stderr.trim() || 'unknown error'}`,
        };
      }
    }

    // 4. Merge rebased slot branch into main (--no-ff preserves clear task boundary & atomic revert)
    const preMergeHeadRes = await execGit(slot.mainRepoPath, ['rev-parse', 'HEAD']);
    if (!preMergeHeadRes.ok) throw new Error(preMergeHeadRes.stderr.trim());
    const preMergeHead = preMergeHeadRes.stdout.trim();

    const mergeRes = await execGit(slot.mainRepoPath, [
      '-c', 'user.name=Tanner',
      '-c', 'user.email=tanner@osmat.local',
      'merge', '--no-ff', slot.branchName, '-m', `Merge slot ${slot.slotId}: ${slot.taskTitle}`,
    ]);
    if (!mergeRes.ok) {
      await safeAbortGitOperation(slot.mainRepoPath, 'merge', mergeRes.stderr);
      return fail('MERGE_FAILED', `Merge failed: ${mergeRes.stderr.trim()}`);
    }

    const postMergeHeadRes = await execGit(slot.mainRepoPath, ['rev-parse', 'HEAD']);
    const postMergeHead = postMergeHeadRes.ok ? postMergeHeadRes.stdout.trim() : '';
    if (postMergeHead && postMergeHead === preMergeHead) {
      return {
        ok: false,
        slotId,
        baseBranch: slot.baseBranch,
        cleanedUp: false,
        code: 'MERGE_NO_NEW_COMMIT',
        error: `Merge of "${slot.branchName}" produced no new commit on "${slot.baseBranch}".`,
      };
    }

    // Main HEAD has advanced: commit merged state and release owner lease before any non-fatal post-merge steps
    this.markSlotMergedAndReleaseLease(slot);

    const headHashRes = await execGit(slot.mainRepoPath, ['rev-parse', '--short', 'HEAD']);
    const mergedCommit =
      (headHashRes.ok ? headHashRes.stdout.trim() : '') ||
      (postMergeHead ? postMergeHead.slice(0, 7) : undefined);

    // 5. Record permanent `doNotRevert` decision so subsequent agents preserve merged intent
    let decisionRecorded: WorkspaceDecisionRecord | undefined;
    if (opts?.recordDecision !== false) {
      try {
        decisionRecorded = this.arbiter.addDecision({
          repoKey: slot.repoKey,
          scopeGlobs: freshSlot.changedFiles,
          summary: `[Merged ${mergedCommit ?? 'HEAD'}] ${slot.taskTitle} — ${slot.intentSummary}`,
          doNotRevert: true,
          authorRunId: slot.ownerRunId,
          authorLabel: slot.agentId || 'osmat',
        });
      } catch (err) {
        console.warn(`[WorktreeSlotManager] Non-fatal: failed to record decision for merged slot ${slot.slotId}:`, err);
      }
    }

    return { ok: true, slotId, mergedCommit, baseBranch: slot.baseBranch, decisionRecorded, cleanedUp: false };
  }

  async removeSlot(
    slotId: string,
    opts?: { markStatus?: 'removed' | 'merged' },
  ): Promise<{ ok: boolean; error?: string }> {
    const initial = this.getSlot(slotId);
    if (!initial) return { ok: false, error: `Slot "${slotId}" not found.` };
    return this.runQueuedPerRepo(initial.repoKey, () => this.removeSlotSerialized(slotId, opts));
  }

  private async removeSlotSerialized(
    slotId: string,
    opts?: { markStatus?: 'removed' | 'merged' },
  ): Promise<{ ok: boolean; error?: string }> {
    const slot = this.getSlot(slotId);
    if (!slot) return { ok: false, error: `Slot "${slotId}" not found.` };

    const isMerged = opts?.markStatus === 'merged' || slot.status === 'merged';
    try {
      await this.onBeforeRemoveSlot?.(slot.worktreePath);
      await removeWorktreeDirectory(slot.mainRepoPath, this.worktreesRoot, slot.worktreePath);
    } catch (err) {
      let error = err instanceof Error ? err.message : String(err);
      if (!isMerged && !restoreSlotLink(slot)) error += ' Failed to restore node_modules link.';
      this.saveSlot({
        ...slot,
        status: isMerged ? 'merged' : 'error',
        lastError: error,
        updatedAt: new Date().toISOString(),
      });
      return { ok: false, error };
    }
    await cleanupRemovedWorktreeSlots([slot], this.arbiter);

    const nextStatus = opts?.markStatus ?? (slot.status === 'merged' ? 'merged' : 'removed');
    this.saveSlot({
      ...slot,
      status: nextStatus,
      conflictFiles: [],
      conflictIntents: [],
      lastError: undefined,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true };
  }
}
