/**
 * Main-Repo Git State, Detached-HEAD Base Verification & Safe Abort Helpers (`worktree-merge-helpers.ts`).
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  CollabWriteLease,
  FileChangeLedgerEntry,
  OverlapConflictAlert,
  OverlapConflictHolder,
  WorktreeSlotRecord,
} from '@osmat/protocol';
import type { SqliteDatabaseLike } from './product-sqlite-schema.js';
import type { RepoArbiter } from './repo-arbiter.js';
import { normalizeWorkspacePath } from './repo-arbiter-schema.js';
import {
  execGit,
  IN_PROGRESS_GIT_MARKERS,
  rowToSlot,
  tryLinkNodeModules,
} from './worktree-git-helpers.js';

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const INTERRUPTED_MERGE_NOTICE =
  'Previous merge was interrupted before completion. Check repository Git status before retrying.';

export interface ReconciledInterruptedMerges {
  restoredActive: WorktreeSlotRecord[];
  markedRemoved: WorktreeSlotRecord[];
}

export type MainRepoGitStateCheck =
  | { ok: true }
  | { ok: false; code: 'MAIN_GIT_OPERATION_IN_PROGRESS' | 'MERGE_FAILED'; error: string };

export type MainBaseMatchCheck =
  | { ok: true }
  | { ok: false; code: 'MAIN_BRANCH_MISMATCH'; error: string };

export async function verifyMainRepoGitState(
  mainRepoPath: string,
): Promise<MainRepoGitStateCheck> {
  const gitDirRes = await execGit(mainRepoPath, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    throw new Error(gitDirRes.stderr.trim() || 'Failed to resolve main repository gitdir.');
  }
  const gitDir = resolve(mainRepoPath, gitDirRes.stdout.trim());
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    if (existsSync(join(gitDir, marker))) {
      return {
        ok: false,
        code: 'MAIN_GIT_OPERATION_IN_PROGRESS',
        error: `Main repository has an in-progress Git operation (${marker}). Finish or abort it before merging.`,
      };
    }
  }
  // Git can leave MERGE_HEAD behind if the index is locked and the abort also fails.
  if (existsSync(join(gitDir, 'index.lock'))) {
    return { ok: false, code: 'MERGE_FAILED', error: 'Main repository index.lock exists. Retry when the index is available.' };
  }
  return { ok: true };
}

export async function verifyMainBaseMatch(
  mainRepoPath: string,
  baseBranch: string | undefined,
): Promise<MainBaseMatchCheck> {
  const mainBranchRes = await execGit(mainRepoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!mainBranchRes.ok) throw new Error(mainBranchRes.stderr.trim());
  const currentMainBranch = mainBranchRes.stdout.trim();
  if (!baseBranch || !currentMainBranch || currentMainBranch === baseBranch) {
    return { ok: true };
  }
  if (currentMainBranch === 'HEAD' && FULL_COMMIT_SHA_RE.test(baseBranch)) {
    const headShaRes = await execGit(mainRepoPath, ['rev-parse', 'HEAD']);
    if (!headShaRes.ok) throw new Error(headShaRes.stderr.trim());
    const currentHeadSha = headShaRes.stdout.trim();
    if (currentHeadSha.toLowerCase() === baseBranch.toLowerCase()) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'MAIN_BRANCH_MISMATCH',
      error: `Main repository detached HEAD is at "${currentHeadSha}" instead of "${baseBranch}". Checkout "${baseBranch}" before merging.`,
    };
  }
  return {
    ok: false,
    code: 'MAIN_BRANCH_MISMATCH',
    error: `Main repository is currently on "${currentMainBranch}" instead of "${baseBranch}". Switch back before merging.`,
  };
}

export async function safeAbortGitOperation(
  repoPath: string,
  operation: 'merge' | 'rebase',
  originalStderr: string,
): Promise<{ aborted: boolean }> {
  const gitDirRes = await execGit(repoPath, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    return { aborted: false };
  }
  const gitDir = resolve(repoPath, gitDirRes.stdout.trim());
  const markers = operation === 'merge' ? ['MERGE_HEAD'] : ['rebase-merge', 'rebase-apply'];
  if (!markers.some((marker) => existsSync(join(gitDir, marker)))) {
    return { aborted: false };
  }
  const abortRes = await execGit(repoPath, [operation, '--abort']);
  if (!abortRes.ok) {
    throw new Error([originalStderr.trim(), abortRes.stderr.trim()].filter(Boolean).join(' '));
  }
  return { aborted: true };
}

export function reconcileInterruptedMerges(db: SqliteDatabaseLike): ReconciledInterruptedMerges {
  const rows = db
    .prepare("SELECT * FROM worktree_slots WHERE status = 'merging'")
    .all();
  if (rows.length === 0) return { restoredActive: [], markedRemoved: [] };

  const nowIso = new Date().toISOString();
  const markActiveStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'active', linked_node_modules = ?, last_error = ?, updated_at = ? WHERE slot_id = ? AND status = 'merging'",
  );
  const markRemovedStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'removed', updated_at = ? WHERE slot_id = ? AND status = 'merging'",
  );
  const restoredActive: WorktreeSlotRecord[] = [];
  const markedRemoved: WorktreeSlotRecord[] = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const slot = rowToSlot(row);
      const worktreePath = slot.worktreePath.trim();
      if (worktreePath && existsSync(worktreePath) && existsSync(join(worktreePath, '.git'))) {
        let linked = slot.linkedNodeModules;
        if (linked && !existsSync(join(worktreePath, 'node_modules'))) {
          linked = tryLinkNodeModules(slot.mainRepoPath, worktreePath);
        }
        const notice =
          slot.linkedNodeModules && !linked
            ? `${INTERRUPTED_MERGE_NOTICE} Failed to restore node_modules link.`
            : INTERRUPTED_MERGE_NOTICE;
        markActiveStmt.run(linked ? 1 : 0, notice, nowIso, slot.slotId);
        restoredActive.push({
          ...slot,
          status: 'active',
          linkedNodeModules: linked,
          lastError: notice,
          updatedAt: nowIso,
        });
      } else {
        markRemovedStmt.run(nowIso, slot.slotId);
        markedRemoved.push({
          ...slot,
          status: 'removed',
          updatedAt: nowIso,
        });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return { restoredActive, markedRemoved };
}

export async function cleanupRemovedWorktreeSlots(
  slots: readonly WorktreeSlotRecord[],
  arbiter: Pick<RepoArbiter, 'releaseLease'>,
): Promise<void> {
  if (slots.length === 0) return;
  const prunedRepos = new Set<string>();
  for (const slot of slots) {
    if (slot.mainRepoPath && !prunedRepos.has(slot.mainRepoPath)) {
      prunedRepos.add(slot.mainRepoPath);
      if (existsSync(slot.mainRepoPath)) {
        try {
          await execGit(slot.mainRepoPath, ['worktree', 'prune']);
        } catch { /* best effort prune */ }
      }
    }
    if (slot.branchName.startsWith('osmat/slot/') && slot.mainRepoPath && existsSync(slot.mainRepoPath)) {
      try {
        await execGit(slot.mainRepoPath, ['branch', '-D', slot.branchName]);
      } catch { /* ignore already-deleted branch or missing repo */ }
    }
    if (slot.ownerRunId) {
      try {
        arbiter.releaseLease(slot.ownerRunId);
      } catch { /* best effort lease release */ }
    }
  }
}

export function scheduleInterruptedSlotCleanup(
  interruptedRemoved: readonly WorktreeSlotRecord[],
  arbiter: Pick<RepoArbiter, 'releaseLease'>,
  runQueuedPerRepo: <T>(repoKey: string, task: () => Promise<T>) => Promise<T>,
): Promise<void> {
  if (interruptedRemoved.length === 0) return Promise.resolve();
  for (const slot of interruptedRemoved) {
    if (!slot.ownerRunId) continue;
    try {
      arbiter.releaseLease(slot.ownerRunId);
    } catch { /* best effort lease release */ }
  }
  const byRepo = new Map<string, WorktreeSlotRecord[]>();
  for (const slot of interruptedRemoved) {
    const list = byRepo.get(slot.repoKey) ?? [];
    list.push(slot);
    byRepo.set(slot.repoKey, list);
  }
  return Promise.all(
    Array.from(byRepo.entries()).map(([repoKey, slots]) =>
      runQueuedPerRepo(repoKey, () => cleanupRemovedWorktreeSlots(slots, arbiter)),
    ),
  ).then(() => undefined);
}

export function restoreSlotLink(slot: WorktreeSlotRecord): boolean {
  if (!slot.linkedNodeModules || !existsSync(slot.worktreePath)) return true;
  if (existsSync(join(slot.worktreePath, 'node_modules'))) return true;
  slot.linkedNodeModules = tryLinkNodeModules(slot.mainRepoPath, slot.worktreePath);
  return slot.linkedNodeModules;
}

export interface BuildOverlapAlertsInput {
  repoRoot: string;
  baseBranch?: string;
  mainDirtyFiles: readonly string[];
  activeSlots: readonly WorktreeSlotRecord[];
  activeSharedLeases: readonly CollabWriteLease[];
  recentChanges: readonly FileChangeLedgerEntry[];
}

export function buildOverlapConflictAlerts(input: BuildOverlapAlertsInput): OverlapConflictAlert[] {
  const byFile = new Map<string, OverlapConflictHolder[]>();
  const addHolder = (relPath: string, holder: OverlapConflictHolder) => {
    if (!relPath) return;
    const list = byFile.get(relPath) ?? [];
    if (!list.some((h) => h.kind === holder.kind && h.id === holder.id)) {
      list.push(holder);
      byFile.set(relPath, list);
    }
  };

  const mainWorkspacePath = normalizeWorkspacePath(input.repoRoot);
  const isMainTreeWorkspace = (workspacePath?: string | null): boolean => {
    const norm = normalizeWorkspacePath(workspacePath);
    return !norm || norm === mainWorkspacePath;
  };

  const mainSharedLeases = input.activeSharedLeases.filter(
    (lease) => lease.mode === 'scoped_shared' && isMainTreeWorkspace(lease.workspacePath),
  );
  const leaseByRun = new Map(mainSharedLeases.map((lease) => [lease.runId, lease]));
  const attributedMainFiles = new Set<string>();
  const mainLeaseHolders: Array<{ relPath: string; holder: OverlapConflictHolder }> = [];

  if (leaseByRun.size > 0) {
    for (const chg of input.recentChanges) {
      if (!chg.relPath || !isMainTreeWorkspace(chg.workspacePath)) continue;
      const lease = leaseByRun.get(chg.authorRunId);
      if (!lease) continue;
      attributedMainFiles.add(chg.relPath);
      mainLeaseHolders.push({
        relPath: chg.relPath,
        holder: {
          kind: 'lease',
          id: lease.runId,
          label: `${lease.agentLabel} · ${lease.taskTitle}`,
          intentSummary: lease.intentSummary,
        },
      });
    }
  }

  for (const f of input.mainDirtyFiles) {
    if (!f || attributedMainFiles.has(f)) continue;
    addHolder(f, {
      kind: 'main',
      id: 'main',
      label: `主工作树 (${input.baseBranch ?? 'HEAD'})`,
      branch: input.baseBranch,
    });
  }

  for (const slot of input.activeSlots) {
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

  for (const { relPath, holder } of mainLeaseHolders) {
    addHolder(relPath, holder);
  }

  const overlaps: OverlapConflictAlert[] = [];
  for (const [relPath, holders] of byFile.entries()) {
    if (holders.length < 2) continue;
    const workingTrees = new Set<string>();
    for (const holder of holders) {
      workingTrees.add(holder.kind === 'worktree' ? `worktree:${holder.id}` : 'main');
    }
    overlaps.push({
      relPath,
      severity: workingTrees.size >= 2 ? 'critical' : 'warning',
      holders,
    });
  }
  overlaps.sort((a, b) => (a.severity === b.severity ? a.relPath.localeCompare(b.relPath) : a.severity === 'critical' ? -1 : 1));
  return overlaps;
}
