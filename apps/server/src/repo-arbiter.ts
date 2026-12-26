/**
 * Single-Repo Multi-Agent Arbitration Kernel & Workspace Decorator (`repo-arbiter.ts`).
 * - Backed by built-in `node:sqlite` WAL (`osmat-collab.db` or `:memory:` for ephemeral tests)
 * - Enforces WriteScope exclusivity, Protected Hotspots, per-run Intent-CAS anti-revert checks,
 *   workspace `doNotRevert` decision ledger, destructive Git command guard, and named resource locks
 * - Wraps `WorkspaceOperations` via `ArbiterWorkspaceOps` without bloating `workspace-ops.ts`
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ArbiterWriteCheckResult,
  CollabDispatchMode,
  CollabWriteLease,
  FileChangeLedgerEntry,
  ResourceLockLease,
  WorkspaceDecisionRecord,
  WriteScopeSpec,
} from '@osmat/protocol';
import {
  DEFAULT_PROTECTED_HOTSPOTS,
  detectDestructiveGitCommand,
  doWriteScopesOverlap,
  evaluateWriteScope,
  formatStaleConflictFeedback,
  normalizeCollabGlob,
  normalizeCollabRelPath,
} from '@osmat/harness';
import { openSqliteWithCorruptRecovery, tryLoadNodeSqlite, type SqliteDatabaseLike } from './product-sqlite-schema.js';
import {
  defaultIsPidAlive,
  ensureCollabSchema,
  normalizeWorkspacePath,
  pruneCollabLiveness,
  releaseInstanceOwnedRows,
  resolveCanonicalRepoIdentity,
  rowToDecision,
  rowToLease,
  rowToLedgerEntry,
  rowToResourceLock,
  type RepoIdentity,
} from './repo-arbiter-schema.js';
export { ArbiterWorkspaceOps, type ArbiterWorkspaceOpsOptions } from './arbiter-workspace-ops.js';
export { normalizeWorkspacePath, resolveCanonicalRepoIdentity, type RepoIdentity };

const DEFAULT_LEASE_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_RESOURCE_TTL_MS = 3 * 60 * 1000;
const MAX_LEDGER_PER_REPO = 1000;

export interface RepoArbiterOptions {
  ownerPid?: number;
  ownerInstanceId?: string;
  isRunActive?: (runId: string) => boolean;
  isPidAlive?: (pid: number) => boolean;
}

export interface AcquireLeaseInput {
  runId: string;
  sessionId?: string;
  repoKey: string;
  workspacePath: string;
  slotId?: string;
  mode: CollabDispatchMode;
  agentLabel: string;
  taskTitle: string;
  intentSummary?: string;
  writeScope?: WriteScopeSpec;
  ttlMs?: number;
  force?: boolean;
  ownerPid?: number | null;
  ownerInstanceId?: string | null;
}

export interface AcquireLeaseOutcome {
  ok: boolean;
  lease?: CollabWriteLease;
  code?: 'LEASE_SCOPE_OVERLAP' | 'INVALID_WORKTREE_SLOT';
  reason?: string;
  conflictingLeases?: CollabWriteLease[];
}

export interface RecordChangeInput {
  repoKey: string;
  workspacePath?: string;
  relPath: string;
  prevHash: string;
  nextHash: string;
  authorRunId: string;
  authorSessionId?: string;
  authorLabel?: string;
  taskTitle?: string;
  intentSummary?: string;
  additions?: number;
  deletions?: number;
  changedSummary?: string;
}

export class RepoArbiter {
  readonly dbPath: string;
  readonly ownerPid: number;
  readonly ownerInstanceId: string;
  private readonly db: SqliteDatabaseLike;
  private readonly isRunActive?: (runId: string) => boolean;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly pathLocks = new Map<string, Promise<void>>();
  private closed = false;

  constructor(dataDir?: string | null, options?: RepoArbiterOptions) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime.');
    this.ownerPid = options?.ownerPid ?? process.pid;
    this.ownerInstanceId = options?.ownerInstanceId?.trim() || `arb_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.isRunActive = options?.isRunActive;
    this.isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
    if (dataDir && dataDir.trim()) {
      mkdirSync(dataDir.trim(), { recursive: true, mode: 0o700 });
      this.dbPath = join(dataDir.trim(), 'osmat-collab.db');
    } else {
      this.dbPath = ':memory:';
    }
    this.db = openSqliteWithCorruptRecovery({
      sqlite,
      dbPath: this.dbPath,
      label: 'RepoArbiter',
      init: (db) => {
        ensureCollabSchema(db);
        pruneCollabLiveness(db, {
          nowIso: new Date().toISOString(),
          ownerPid: this.ownerPid,
          ownerInstanceId: this.ownerInstanceId,
          isPidAlive: this.isPidAlive,
          isRunActive: this.isRunActive,
        });
      },
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  async withRepoPathLock<T>(
    repoKey: string,
    relPath: string,
    fn: () => Promise<T>,
    workspacePath?: string,
  ): Promise<T> {
    const norm = normalizeCollabRelPath(relPath);
    const pathKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
    const wsKey = normalizeWorkspacePath(workspacePath);
    const lockKey = `${repoKey}::${wsKey}::${pathKey}`;
    const prior = this.pathLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prior.then(() => gate);
    this.pathLocks.set(lockKey, tail);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(lockKey) === tail) {
        this.pathLocks.delete(lockKey);
      }
    }
  }

  pruneExpired(nowIso = new Date().toISOString()): void {
    if (this.closed) return;
    pruneCollabLiveness(this.db, {
      nowIso,
      ownerPid: this.ownerPid,
      ownerInstanceId: this.ownerInstanceId,
      isPidAlive: this.isPidAlive,
      isRunActive: this.isRunActive,
    });
  }

  releaseInstanceOwned(): { leases: number; resourceLocks: number } {
    if (this.closed) return { leases: 0, resourceLocks: 0 };
    return releaseInstanceOwnedRows(this.db, this.ownerInstanceId);
  }

  getLease(runId: string): CollabWriteLease | null {
    this.pruneExpired();
    const row = this.db.prepare('SELECT * FROM write_leases WHERE run_id = ?').get(runId);
    return row ? rowToLease(row) : null;
  }

  listActiveLeases(repoKey?: string): CollabWriteLease[] {
    this.pruneExpired();
    const rows = repoKey
      ? this.db.prepare('SELECT * FROM write_leases WHERE repo_key = ? ORDER BY created_at DESC').all(repoKey)
      : this.db.prepare('SELECT * FROM write_leases ORDER BY created_at DESC').all();
    return rows.map(rowToLease);
  }

  acquireLease(input: AcquireLeaseInput): AcquireLeaseOutcome {
    this.pruneExpired();
    const cleanRunId = input.runId.trim();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = Math.max(10_000, Math.min(input.ttlMs ?? DEFAULT_LEASE_TTL_MS, 24 * 60 * 60 * 1000));
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const scope: WriteScopeSpec = input.writeScope ?? {
      allowGlobs: input.mode === 'readonly' ? [] : ['**'],
    };

    const cleanSlotId = input.slotId?.trim() || undefined;
    if (input.mode === 'isolated_worktree' && !cleanSlotId) {
      return {
        ok: false,
        code: 'INVALID_WORKTREE_SLOT',
        reason: 'INVALID_WORKTREE_SLOT: isolated_worktree lease requires a non-empty active worktree slotId.',
      };
    }

    if (input.mode === 'scoped_shared' && !input.force) {
      const siblingShared = this.listActiveLeases(input.repoKey).filter(
        (l) => l.runId !== cleanRunId && l.mode === 'scoped_shared',
      );
      const conflicts = siblingShared.filter((l) => doWriteScopesOverlap(l.writeScope, scope));
      if (conflicts.length > 0) {
        return {
          ok: false,
          code: 'LEASE_SCOPE_OVERLAP',
          reason: `Requested writeScope overlaps ${conflicts.length} active shared-tree lease(s): ${conflicts.map((c) => `${c.agentLabel}(${c.taskTitle})`).join(', ')}. Use an isolated worktree slot or claim disjoint paths.`,
          conflictingLeases: conflicts,
        };
      }
    }

    const existingRow = this.db.prepare('SELECT created_at FROM write_leases WHERE run_id = ?').get(cleanRunId);
    const leaseId = `lease_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = typeof existingRow?.created_at === 'string' ? existingRow.created_at : nowIso;
    const taskTitle = input.taskTitle.trim().slice(0, 140) || 'Osmat Task';
    const intentSummary = (input.intentSummary ?? taskTitle).trim().slice(0, 320);
    const ownerPid = input.ownerPid !== undefined ? input.ownerPid : this.ownerPid;
    const ownerInstanceId = input.ownerInstanceId !== undefined ? input.ownerInstanceId : null;

    this.db.prepare(`
      INSERT INTO write_leases (
        run_id, lease_id, session_id, repo_key, workspace_path, slot_id, mode,
        agent_label, task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at,
        owner_pid, owner_instance_id, heartbeat_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        lease_id = excluded.lease_id,
        session_id = excluded.session_id,
        repo_key = excluded.repo_key,
        workspace_path = excluded.workspace_path,
        slot_id = excluded.slot_id,
        mode = excluded.mode,
        agent_label = excluded.agent_label,
        task_title = excluded.task_title,
        intent_summary = excluded.intent_summary,
        write_scope_json = excluded.write_scope_json,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at,
        owner_pid = excluded.owner_pid,
        owner_instance_id = excluded.owner_instance_id,
        heartbeat_at = excluded.heartbeat_at
    `).run(
      cleanRunId,
      leaseId,
      input.sessionId ?? null,
      input.repoKey,
      input.workspacePath,
      cleanSlotId ?? null,
      input.mode,
      input.agentLabel.trim() || 'osmat',
      taskTitle,
      intentSummary,
      JSON.stringify(scope),
      createdAt,
      nowIso,
      expiresAt,
      ownerPid,
      ownerInstanceId,
      nowIso,
    );

    const row = this.db.prepare('SELECT * FROM write_leases WHERE run_id = ?').get(cleanRunId)!;
    return { ok: true, lease: rowToLease(row) };
  }

  renewLease(runId: string, expectedLeaseId?: string, ttlMs?: number): CollabWriteLease | null {
    this.pruneExpired();
    const clean = runId.trim();
    const cleanLeaseId = expectedLeaseId?.trim();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const effectiveTtl = Math.max(10_000, Math.min(ttlMs ?? DEFAULT_LEASE_TTL_MS, 24 * 60 * 60 * 1000));
    const expiresAt = new Date(nowMs + effectiveTtl).toISOString();
    const res = cleanLeaseId
      ? this.db
          .prepare('UPDATE write_leases SET updated_at = ?, heartbeat_at = ?, expires_at = ? WHERE run_id = ? AND lease_id = ?')
          .run(nowIso, nowIso, expiresAt, clean, cleanLeaseId)
      : this.db
          .prepare('UPDATE write_leases SET updated_at = ?, heartbeat_at = ?, expires_at = ? WHERE run_id = ?')
          .run(nowIso, nowIso, expiresAt, clean);
    if (Number(res.changes ?? 0) === 0) return null;
    const row = this.db.prepare('SELECT * FROM write_leases WHERE run_id = ?').get(clean);
    return row ? rowToLease(row) : null;
  }

  releaseLease(runId: string, expectedLeaseId?: string): boolean {
    const clean = runId.trim();
    const cleanLeaseId = expectedLeaseId?.trim();
    const res = cleanLeaseId
      ? this.db.prepare('DELETE FROM write_leases WHERE run_id = ? AND lease_id = ?').run(clean, cleanLeaseId)
      : this.db.prepare('DELETE FROM write_leases WHERE run_id = ?').run(clean);
    const deleted = Number(res.changes ?? 0) > 0;
    if (deleted) {
      this.db.prepare('DELETE FROM run_read_snapshots WHERE run_id = ?').run(clean);
      this.db.prepare('DELETE FROM resource_locks WHERE holder_run_id = ?').run(clean);
    }
    return deleted;
  }

  recordReadSnapshot(params: {
    runId: string;
    repoKey: string;
    workspacePath?: string;
    relPath: string;
    readHash: string;
  }): void {
    const relPath = normalizeCollabRelPath(params.relPath);
    if (!relPath || !params.readHash) return;
    const workspacePath = normalizeWorkspacePath(
      params.workspacePath?.trim() ? params.workspacePath : this.getLease(params.runId)?.workspacePath,
    );
    this.db.prepare(`
      INSERT INTO run_read_snapshots (run_id, repo_key, workspace_path, rel_path, read_hash, read_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, repo_key, workspace_path, rel_path) DO UPDATE SET
        read_hash = excluded.read_hash,
        read_at = excluded.read_at
    `).run(params.runId, params.repoKey, workspacePath, relPath, params.readHash, new Date().toISOString());
  }

  getReadSnapshot(runId: string, repoKey: string, relPath: string, workspacePath?: string): string | null {
    const norm = normalizeCollabRelPath(relPath);
    const scopedWorkspace = normalizeWorkspacePath(
      workspacePath !== undefined ? workspacePath : this.getLease(runId)?.workspacePath,
    );
    const row = this.db
      .prepare(
        'SELECT read_hash FROM run_read_snapshots WHERE run_id = ? AND repo_key = ? AND workspace_path = ? AND rel_path = ?',
      )
      .get(runId, repoKey, scopedWorkspace, norm);
    return typeof row?.read_hash === 'string' ? row.read_hash : null;
  }

  listRecentChanges(repoKey: string, relPath?: string, limit = 30, workspacePath?: string): FileChangeLedgerEntry[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const scopedWorkspace = workspacePath !== undefined ? normalizeWorkspacePath(workspacePath) : undefined;
    if (relPath) {
      const norm = normalizeCollabRelPath(relPath);
      const rows = scopedWorkspace !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM file_change_ledger WHERE repo_key = ? AND workspace_path = ? AND rel_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            )
            .all(repoKey, scopedWorkspace, norm, clamped)
        : this.db
            .prepare(
              'SELECT * FROM file_change_ledger WHERE repo_key = ? AND rel_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            )
            .all(repoKey, norm, clamped);
      return rows.map(rowToLedgerEntry);
    }
    const rows = scopedWorkspace !== undefined
      ? this.db
          .prepare(
            'SELECT * FROM file_change_ledger WHERE repo_key = ? AND workspace_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
          )
          .all(repoKey, scopedWorkspace, clamped)
      : this.db
          .prepare('SELECT * FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(repoKey, clamped);
    return rows.map(rowToLedgerEntry);
  }

  hasReadOrSameSessionMatch(params: {
    runId: string;
    sessionId?: string;
    repoKey: string;
    workspacePath?: string;
    relPath: string;
    currentDiskHash?: string;
    expectedReadHash?: string;
  }): boolean {
    const normPath = normalizeCollabRelPath(params.relPath);
    if (!normPath) return false;
    const lease = this.getLease(params.runId);
    const targetWorkspacePath = normalizeWorkspacePath(
      params.workspacePath?.trim() ? params.workspacePath : lease?.workspacePath,
    );
    const recordedHash =
      params.expectedReadHash ?? this.getReadSnapshot(params.runId, params.repoKey, normPath, targetWorkspacePath);
    if (recordedHash) return true;
    const callerSessionId = params.sessionId?.trim() || lease?.sessionId?.trim() || '';
    if (!callerSessionId || !params.currentDiskHash) return false;
    const scopedChanges = this.listRecentChanges(params.repoKey, normPath, 4, targetWorkspacePath);
    const legacyChanges = targetWorkspacePath ? this.listRecentChanges(params.repoKey, normPath, 4, '') : [];
    const latest = [...scopedChanges, ...legacyChanges]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return Boolean(
      latest && latest.authorSessionId === callerSessionId && latest.nextHash === params.currentDiskHash,
    );
  }

  checkWriteAllowed(params: {
    runId: string;
    sessionId?: string;
    repoKey: string;
    workspacePath?: string;
    relPath: string;
    currentDiskHash?: string;
    expectedReadHash?: string;
    fileExists?: boolean;
  }): ArbiterWriteCheckResult {
    this.pruneExpired();
    const normPath = normalizeCollabRelPath(params.relPath);
    if (!normPath) {
      return {
        allowed: false,
        code: 'OUT_OF_SCOPE',
        reason: 'Target relative path is empty or escapes the workspace root.',
        recoveryInstruction: 'Provide a valid workspace-relative path inside the repository root.',
      };
    }
    const lease = this.getLease(params.runId);
    const caseInsensitive = process.platform === 'win32';

    if (lease) {
      if (lease.mode === 'readonly') {
        return {
          allowed: false,
          code: 'READONLY_MODE',
          reason: `Run "${params.runId}" is locked to readonly mode and cannot modify "${normPath}".`,
          recoveryInstruction: 'Do not attempt file writes in readonly mode; return findings to the coordinator.',
        };
      }
      if (lease.mode === 'scoped_shared') {
        const scopeEval = evaluateWriteScope(normPath, lease.writeScope, DEFAULT_PROTECTED_HOTSPOTS, caseInsensitive);
        if (!scopeEval.allowed) {
          return {
            allowed: false,
            code: scopeEval.code,
            reason: scopeEval.reason,
            recoveryInstruction:
              scopeEval.code === 'HOTSPOT_PROTECTED'
                ? `Protected hotspot "${normPath}" cannot be directly edited by a shared-tree worker. Propose the patch summary to the integrator or switch to an isolated worktree slot.`
                : `Restrict edits strictly to your assigned writeScope (${lease.writeScope.allowGlobs.join(', ')}).`,
          };
        }
      }
    } else {
      // Unregistered external run: block if an active shared-tree lease on this repo already claims this path
      const activeShared = this.listActiveLeases(params.repoKey).filter(
        (l) => l.runId !== params.runId && l.mode === 'scoped_shared',
      );
      const claiming = activeShared.filter((l) =>
        evaluateWriteScope(normPath, l.writeScope, [], caseInsensitive).allowed,
      );
      if (claiming.length > 0) {
        return {
          allowed: false,
          code: 'LEASE_SCOPE_OVERLAP',
          reason: `File "${normPath}" is actively claimed by ${claiming.map((c) => `${c.agentLabel}("${c.taskTitle}")`).join(', ')}.`,
          conflictingLeases: claiming,
          recoveryInstruction: 'Wait for the claiming agent to finish or launch your task in an isolated Osmat worktree slot.',
        };
      }
    }

    // Intent-CAS stale-read detection scoped to the caller's normalized working tree
    const targetWorkspacePath = normalizeWorkspacePath(
      params.workspacePath?.trim() ? params.workspacePath : lease?.workspacePath,
    );
    const callerSessionId = params.sessionId?.trim() || lease?.sessionId?.trim() || '';
    const effectiveDiskHash = params.fileExists === false ? 'DELETED' : params.currentDiskHash;
    if (effectiveDiskHash) {
      const recordedHash =
        params.expectedReadHash ?? this.getReadSnapshot(params.runId, params.repoKey, normPath, targetWorkspacePath);
      const scopedChanges = this.listRecentChanges(params.repoKey, normPath, 8, targetWorkspacePath);
      const legacyChanges = targetWorkspacePath
        ? this.listRecentChanges(params.repoKey, normPath, 8, '')
        : [];
      const recentChanges = [...scopedChanges, ...legacyChanges]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 8);
      const isSameActor = (e: FileChangeLedgerEntry): boolean =>
        e.authorRunId === params.runId || Boolean(callerSessionId && e.authorSessionId === callerSessionId);
      const siblingChanges = recentChanges.filter((e) => !isSameActor(e));
      const latestChange = recentChanges[0];
      const latestIsSameSession = Boolean(
        callerSessionId && latestChange && latestChange.authorSessionId === callerSessionId,
      );
      const isStaleRead = Boolean(recordedHash && recordedHash !== effectiveDiskHash);
      const sameSessionContinuity = !recordedHash && latestIsSameSession && latestChange!.nextHash === effectiveDiskHash;
      const sameSessionStale = !recordedHash && latestIsSameSession && latestChange!.nextHash !== effectiveDiskHash;
      const latestSibling = siblingChanges[0];
      const activeDeleter = params.fileExists === false && latestSibling?.nextHash === 'DELETED'
        ? this.getLease(latestSibling.authorRunId)
        : null;
      const activeDeleterWorkspace = activeDeleter ? normalizeWorkspacePath(activeDeleter.workspacePath) : '';
      const unreadSiblingEdited = !recordedHash && !sameSessionContinuity && (
        params.fileExists === false
          ? Boolean(
              activeDeleter &&
                activeDeleter.repoKey === params.repoKey &&
                activeDeleterWorkspace === targetWorkspacePath,
            )
          : siblingChanges.length > 0
      );
      if (isStaleRead || sameSessionStale || unreadSiblingEdited) {
        const feedback = formatStaleConflictFeedback(normPath, siblingChanges, effectiveDiskHash);
        return {
          allowed: false,
          code: 'STALE_READ_CONFLICT',
          reason: feedback,
          recoveryInstruction: feedback,
          conflictingEntries: siblingChanges.slice(0, 3),
          currentDiskHash: effectiveDiskHash,
        };
      }
    }

    return { allowed: true };
  }

  recordFileChange(input: RecordChangeInput): FileChangeLedgerEntry {
    const normPath = normalizeCollabRelPath(input.relPath);
    if (!normPath) throw new Error('Expected a valid workspace-relative path.');
    const lease = this.getLease(input.authorRunId);
    const workspacePath = normalizeWorkspacePath(
      input.workspacePath?.trim() ? input.workspacePath : lease?.workspacePath,
    );
    const id = `chg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const authorSessionId = input.authorSessionId?.trim() || lease?.sessionId?.trim() || null;
    const authorLabel = input.authorLabel?.trim() || lease?.agentLabel || 'osmat';
    const taskTitle = input.taskTitle?.trim() || lease?.taskTitle || 'Workspace Edit';
    const intentSummary = input.intentSummary?.trim() || lease?.intentSummary || taskTitle;
    const additions = Math.max(0, Math.floor(input.additions ?? 0));
    const deletions = Math.max(0, Math.floor(input.deletions ?? 0));

    this.db.prepare(`
      INSERT INTO file_change_ledger (
        id, repo_key, workspace_path, rel_path, prev_hash, next_hash, author_run_id, author_session_id,
        author_label, task_title, intent_summary, additions, deletions, changed_summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.repoKey,
      workspacePath,
      normPath,
      input.prevHash,
      input.nextHash,
      input.authorRunId,
      authorSessionId,
      authorLabel,
      taskTitle,
      intentSummary,
      additions,
      deletions,
      input.changedSummary ?? null,
      createdAt,
    );

    if (input.nextHash) {
      this.recordReadSnapshot({
        runId: input.authorRunId,
        repoKey: input.repoKey,
        workspacePath,
        relPath: normPath,
        readHash: input.nextHash,
      });
    }

    this.db.prepare(`
      DELETE FROM file_change_ledger
      WHERE repo_key = ? AND id NOT IN (
        SELECT id FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC LIMIT ?
      )
    `).run(input.repoKey, input.repoKey, MAX_LEDGER_PER_REPO);

    return {
      id,
      repoKey: input.repoKey,
      ...(workspacePath ? { workspacePath } : {}),
      relPath: normPath,
      prevHash: input.prevHash,
      nextHash: input.nextHash,
      authorRunId: input.authorRunId,
      ...(authorSessionId ? { authorSessionId } : {}),
      authorLabel,
      taskTitle,
      intentSummary,
      additions,
      deletions,
      ...(input.changedSummary ? { changedSummary: input.changedSummary } : {}),
      createdAt,
    };
  }

  checkShellCommand(params: { runId: string; repoKey: string; command: string; cwd?: string }): ArbiterWriteCheckResult {
    const lease = this.getLease(params.runId);
    let effectiveMode: CollabDispatchMode | null = lease?.mode ?? null;
    if (!effectiveMode) {
      const siblingWriters = this.listActiveLeases(params.repoKey).filter(
        (l) => l.runId !== params.runId && l.mode !== 'readonly',
      );
      if (siblingWriters.length > 0) effectiveMode = 'scoped_shared';
    }
    if (!effectiveMode) return { allowed: true };

    // Only enforce shared-tree git guards when either readonly, isolated_worktree, or active concurrency/explicit scope
    const check = detectDestructiveGitCommand(params.command, effectiveMode, lease?.writeScope, params.cwd);
    if (!check.blocked) return { allowed: true };
    return {
      allowed: false,
      code: check.code ?? 'DESTRUCTIVE_GIT_BLOCKED',
      reason: check.reason,
      recoveryInstruction: check.reason,
    };
  }

  addDecision(params: {
    repoKey: string;
    summary: string;
    scopeGlobs?: string[];
    doNotRevert?: boolean;
    authorRunId?: string;
    authorLabel?: string;
  }): WorkspaceDecisionRecord {
    const decisionId = `dec_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const scopeGlobs = (params.scopeGlobs ?? []).map(normalizeCollabGlob).filter(Boolean);
    const summary = params.summary.trim().slice(0, 320);
    const doNotRevert = params.doNotRevert !== false;
    this.db.prepare(`
      INSERT INTO workspace_decisions (
        decision_id, repo_key, scope_globs_json, summary, do_not_revert, author_run_id, author_label, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      decisionId,
      params.repoKey,
      JSON.stringify(scopeGlobs),
      summary,
      doNotRevert ? 1 : 0,
      params.authorRunId ?? null,
      params.authorLabel ?? null,
      createdAt,
    );
    return {
      decisionId,
      repoKey: params.repoKey,
      scopeGlobs,
      summary,
      doNotRevert,
      ...(params.authorRunId ? { authorRunId: params.authorRunId } : {}),
      ...(params.authorLabel ? { authorLabel: params.authorLabel } : {}),
      createdAt,
    };
  }

  listDecisions(repoKey: string, limit = 24): WorkspaceDecisionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM workspace_decisions WHERE repo_key = ? ORDER BY created_at DESC LIMIT ?')
      .all(repoKey, Math.max(1, Math.min(100, limit)));
    return rows.map(rowToDecision);
  }

  removeDecision(decisionId: string): boolean {
    const res = this.db.prepare('DELETE FROM workspace_decisions WHERE decision_id = ?').run(decisionId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  acquireResourceLock(params: {
    repoKey: string;
    resourceName: string;
    holderRunId: string;
    holderLabel?: string;
    ttlMs?: number;
    ownerPid?: number | null;
    ownerInstanceId?: string | null;
  }): { ok: boolean; lock?: ResourceLockLease; holder?: ResourceLockLease; code?: 'RESOURCE_LOCKED'; reason?: string } {
    this.pruneExpired();
    const resName = params.resourceName.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').slice(0, 64);
    if (!resName) {
      return { ok: false, code: 'RESOURCE_LOCKED', reason: 'resourceName is required.' };
    }
    const lockKey = `${params.repoKey}::${resName}`;
    const existingRow = this.db.prepare('SELECT * FROM resource_locks WHERE lock_key = ?').get(lockKey);
    if (existingRow) {
      const existing = rowToResourceLock(existingRow);
      if (existing.holderRunId !== params.holderRunId) {
        return {
          ok: false,
          code: 'RESOURCE_LOCKED',
          holder: existing,
          reason: `Resource "${resName}" is currently held by ${existing.holderLabel} (${existing.holderRunId}) until ${existing.expiresAt}.`,
        };
      }
    }
    const nowMs = Date.now();
    const ttlMs = Math.max(5_000, Math.min(params.ttlMs ?? DEFAULT_RESOURCE_TTL_MS, 60 * 60 * 1000));
    const acquiredAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const holderLabel = params.holderLabel?.trim() || params.holderRunId;
    const ownerPid = params.ownerPid !== undefined ? params.ownerPid : this.ownerPid;
    let ownerInstanceId: string | null = params.ownerInstanceId ?? null;
    if (params.ownerInstanceId === undefined) {
      const holderLease = this.db
        .prepare('SELECT owner_instance_id FROM write_leases WHERE run_id = ?')
        .get(params.holderRunId);
      ownerInstanceId = typeof holderLease?.owner_instance_id === 'string' && holderLease.owner_instance_id
        ? holderLease.owner_instance_id
        : null;
    }
    this.db.prepare(`
      INSERT INTO resource_locks (
        lock_key, repo_key, resource_name, holder_run_id, holder_label, acquired_at, expires_at,
        owner_pid, owner_instance_id, heartbeat_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lock_key) DO UPDATE SET
        holder_run_id = excluded.holder_run_id,
        holder_label = excluded.holder_label,
        acquired_at = excluded.acquired_at,
        expires_at = excluded.expires_at,
        owner_pid = excluded.owner_pid,
        owner_instance_id = excluded.owner_instance_id,
        heartbeat_at = excluded.heartbeat_at
    `).run(lockKey, params.repoKey, resName, params.holderRunId, holderLabel, acquiredAt, expiresAt, ownerPid, ownerInstanceId, acquiredAt);
    return {
      ok: true,
      lock: { lockKey, repoKey: params.repoKey, resourceName: resName, holderRunId: params.holderRunId, holderLabel, acquiredAt, expiresAt },
    };
  }

  renewResourceLock(params: {
    repoKey: string;
    resourceName: string;
    holderRunId: string;
    ttlMs?: number;
  }): ResourceLockLease | null {
    this.pruneExpired();
    const resName = params.resourceName.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').slice(0, 64);
    if (!resName) return null;
    const lockKey = `${params.repoKey}::${resName}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = Math.max(5_000, Math.min(params.ttlMs ?? DEFAULT_RESOURCE_TTL_MS, 60 * 60 * 1000));
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const res = this.db
      .prepare('UPDATE resource_locks SET heartbeat_at = ?, expires_at = ? WHERE lock_key = ? AND holder_run_id = ?')
      .run(nowIso, expiresAt, lockKey, params.holderRunId);
    if (Number(res.changes ?? 0) === 0) return null;
    const row = this.db.prepare('SELECT * FROM resource_locks WHERE lock_key = ?').get(lockKey);
    return row ? rowToResourceLock(row) : null;
  }

  releaseResourceLock(params: { repoKey: string; resourceName: string; holderRunId?: string }): boolean {
    const resName = params.resourceName.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').slice(0, 64);
    const lockKey = `${params.repoKey}::${resName}`;
    const res = params.holderRunId
      ? this.db.prepare('DELETE FROM resource_locks WHERE lock_key = ? AND holder_run_id = ?').run(lockKey, params.holderRunId)
      : this.db.prepare('DELETE FROM resource_locks WHERE lock_key = ?').run(lockKey);
    return Number(res.changes ?? 0) > 0;
  }

  listResourceLocks(repoKey: string): ResourceLockLease[] {
    this.pruneExpired();
    const rows = this.db.prepare('SELECT * FROM resource_locks WHERE repo_key = ? ORDER BY acquired_at DESC').all(repoKey);
    return rows.map(rowToResourceLock);
  }
}
