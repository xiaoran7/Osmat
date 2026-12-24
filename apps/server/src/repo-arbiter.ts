/**
 * Single-Repo Multi-Agent Arbitration Kernel & Workspace Decorator (`repo-arbiter.ts`).
 * - Backed by built-in `node:sqlite` WAL (`osmat-collab.db` or `:memory:` for ephemeral tests)
 * - Enforces WriteScope exclusivity, Protected Hotspots, per-run Intent-CAS anti-revert checks,
 *   workspace `doNotRevert` decision ledger, destructive Git command guard, and named resource locks
 * - Wraps `WorkspaceOperations` via `ArbiterWorkspaceOps` without bloating `workspace-ops.ts`
 * Author: Tanner
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
import { tryLoadNodeSqlite, type SqliteDatabaseLike } from './product-sqlite-schema.js';
export { ArbiterWorkspaceOps, type ArbiterWorkspaceOpsOptions } from './arbiter-workspace-ops.js';

const DEFAULT_LEASE_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_RESOURCE_TTL_MS = 10 * 60 * 1000;
const MAX_LEDGER_PER_REPO = 1000;

export interface RepoIdentity {
  repoKey: string;
  repoRoot: string;
  isGitRepo: boolean;
}

/**
 * Resolves the canonical Git common root across main checkouts and linked worktrees so
 * every worktree of the same repository shares a single `repoKey`.
 */
export function resolveCanonicalRepoIdentity(rawPath: string): RepoIdentity {
  const abs = resolve(rawPath);
  let real = abs;
  try {
    if (existsSync(abs)) real = realpathSync(abs);
  } catch { /* fallback to abs */ }

  let cursor = real;
  let gitCommonRoot: string | null = null;
  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = join(cursor, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          gitCommonRoot = cursor;
          break;
        }
        if (st.isFile()) {
          const ptr = readFileSync(dotGit, 'utf8').trim();
          if (ptr.startsWith('gitdir:')) {
            const gitDir = resolve(cursor, ptr.slice(7).trim());
            const commonDirFile = join(gitDir, 'commondir');
            if (existsSync(commonDirFile)) {
              const relCommon = readFileSync(commonDirFile, 'utf8').trim();
              const commonDir = resolve(gitDir, relCommon);
              gitCommonRoot = dirname(commonDir);
            } else {
              gitCommonRoot = dirname(gitDir);
            }
            break;
          }
        }
      } catch {
        gitCommonRoot = cursor;
        break;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const repoRoot = gitCommonRoot ?? real;
  let canonicalRoot = repoRoot;
  try {
    if (existsSync(repoRoot)) canonicalRoot = realpathSync(repoRoot);
  } catch { /* fallback */ }
  const normalizedForHash = (process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot).replaceAll('\\', '/');
  const repoKey = `repo-${createHash('sha256').update(normalizedForHash).digest('hex').slice(0, 16)}`;
  return {
    repoKey,
    repoRoot: canonicalRoot,
    isGitRepo: gitCommonRoot !== null,
  };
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
  relPath: string;
  prevHash: string;
  nextHash: string;
  authorRunId: string;
  authorLabel?: string;
  taskTitle?: string;
  intentSummary?: string;
  additions?: number;
  deletions?: number;
  changedSummary?: string;
}

const COLLAB_DDL_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;

  CREATE TABLE IF NOT EXISTS write_leases (
    run_id TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL,
    session_id TEXT,
    repo_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    slot_id TEXT,
    mode TEXT NOT NULL,
    agent_label TEXT NOT NULL,
    task_title TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    write_scope_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_write_leases_repo ON write_leases(repo_key, expires_at);

  CREATE TABLE IF NOT EXISTS run_read_snapshots (
    run_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    read_hash TEXT NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (run_id, repo_key, rel_path)
  );

  CREATE TABLE IF NOT EXISTS file_change_ledger (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    next_hash TEXT NOT NULL,
    author_run_id TEXT NOT NULL,
    author_label TEXT NOT NULL,
    task_title TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    changed_summary TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_change_ledger_lookup ON file_change_ledger(repo_key, rel_path, created_at DESC);

  CREATE TABLE IF NOT EXISTS workspace_decisions (
    decision_id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    scope_globs_json TEXT NOT NULL,
    summary TEXT NOT NULL,
    do_not_revert INTEGER NOT NULL DEFAULT 1,
    author_run_id TEXT,
    author_label TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_decisions_repo ON workspace_decisions(repo_key, created_at DESC);

  CREATE TABLE IF NOT EXISTS resource_locks (
    lock_key TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    resource_name TEXT NOT NULL,
    holder_run_id TEXT NOT NULL,
    holder_label TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_resource_locks_repo ON resource_locks(repo_key, expires_at);
`;

function parseJsonArrayStrings(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function parseWriteScopeJson(raw: unknown): WriteScopeSpec {
  if (typeof raw !== 'string' || !raw.trim()) return { allowGlobs: ['**'] };
  try {
    const parsed = JSON.parse(raw) as Partial<WriteScopeSpec>;
    return {
      allowGlobs: Array.isArray(parsed.allowGlobs)
        ? parsed.allowGlobs.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        : ['**'],
      ...(Array.isArray(parsed.protectedHotspots) ? { protectedHotspots: parsed.protectedHotspots.map(String) } : {}),
      ...(parsed.allowHotspots === true ? { allowHotspots: true } : {}),
    };
  } catch {
    return { allowGlobs: ['**'] };
  }
}

function rowToLease(row: Record<string, unknown>): CollabWriteLease {
  return {
    leaseId: String(row.lease_id),
    runId: String(row.run_id),
    ...(typeof row.session_id === 'string' && row.session_id ? { sessionId: row.session_id } : {}),
    repoKey: String(row.repo_key),
    workspacePath: String(row.workspace_path),
    ...(typeof row.slot_id === 'string' && row.slot_id ? { slotId: row.slot_id } : {}),
    mode: String(row.mode) as CollabDispatchMode,
    agentLabel: String(row.agent_label),
    taskTitle: String(row.task_title),
    intentSummary: String(row.intent_summary),
    writeScope: parseWriteScopeJson(row.write_scope_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt: String(row.expires_at),
  };
}

function rowToLedgerEntry(row: Record<string, unknown>): FileChangeLedgerEntry {
  return {
    id: String(row.id),
    repoKey: String(row.repo_key),
    relPath: String(row.rel_path),
    prevHash: String(row.prev_hash),
    nextHash: String(row.next_hash),
    authorRunId: String(row.author_run_id),
    authorLabel: String(row.author_label),
    taskTitle: String(row.task_title),
    intentSummary: String(row.intent_summary),
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    ...(typeof row.changed_summary === 'string' && row.changed_summary ? { changedSummary: row.changed_summary } : {}),
    createdAt: String(row.created_at),
  };
}

function rowToDecision(row: Record<string, unknown>): WorkspaceDecisionRecord {
  return {
    decisionId: String(row.decision_id),
    repoKey: String(row.repo_key),
    scopeGlobs: parseJsonArrayStrings(row.scope_globs_json),
    summary: String(row.summary),
    doNotRevert: Number(row.do_not_revert ?? 1) === 1,
    ...(typeof row.author_run_id === 'string' && row.author_run_id ? { authorRunId: row.author_run_id } : {}),
    ...(typeof row.author_label === 'string' && row.author_label ? { authorLabel: row.author_label } : {}),
    createdAt: String(row.created_at),
  };
}

function rowToResourceLock(row: Record<string, unknown>): ResourceLockLease {
  return {
    lockKey: String(row.lock_key),
    repoKey: String(row.repo_key),
    resourceName: String(row.resource_name),
    holderRunId: String(row.holder_run_id),
    holderLabel: String(row.holder_label),
    acquiredAt: String(row.acquired_at),
    expiresAt: String(row.expires_at),
  };
}

export class RepoArbiter {
  readonly dbPath: string;
  private readonly db: SqliteDatabaseLike;
  private readonly pathLocks = new Map<string, Promise<void>>();
  private closed = false;

  constructor(dataDir?: string | null) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime.');
    if (dataDir && dataDir.trim()) {
      mkdirSync(dataDir.trim(), { recursive: true, mode: 0o700 });
      this.dbPath = join(dataDir.trim(), 'osmat-collab.db');
    } else {
      this.dbPath = ':memory:';
    }
    this.db = new sqlite.DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      try { chmodSync(this.dbPath, 0o600); } catch { /* Windows */ }
    }
    this.db.exec(COLLAB_DDL_SQL);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  async withRepoPathLock<T>(repoKey: string, relPath: string, fn: () => Promise<T>): Promise<T> {
    const norm = normalizeCollabRelPath(relPath);
    const pathKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
    const lockKey = `${repoKey}::${pathKey}`;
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
    this.db.prepare('DELETE FROM write_leases WHERE expires_at <= ?').run(nowIso);
    this.db.prepare('DELETE FROM resource_locks WHERE expires_at <= ?').run(nowIso);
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

    const existing = this.getLease(cleanRunId);
    const leaseId = existing?.leaseId ?? `lease_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = existing?.createdAt ?? nowIso;
    const taskTitle = input.taskTitle.trim().slice(0, 140) || 'Osmat Task';
    const intentSummary = (input.intentSummary ?? taskTitle).trim().slice(0, 320);

    this.db.prepare(`
      INSERT INTO write_leases (
        run_id, lease_id, session_id, repo_key, workspace_path, slot_id, mode,
        agent_label, task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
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
        expires_at = excluded.expires_at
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
    );

    const lease = this.getLease(cleanRunId)!;
    return { ok: true, lease };
  }

  releaseLease(runId: string): boolean {
    const clean = runId.trim();
    const res = this.db.prepare('DELETE FROM write_leases WHERE run_id = ?').run(clean);
    this.db.prepare('DELETE FROM run_read_snapshots WHERE run_id = ?').run(clean);
    this.db.prepare('DELETE FROM resource_locks WHERE holder_run_id = ?').run(clean);
    return Number(res.changes ?? 0) > 0;
  }

  recordReadSnapshot(params: { runId: string; repoKey: string; relPath: string; readHash: string }): void {
    const relPath = normalizeCollabRelPath(params.relPath);
    if (!relPath || !params.readHash) return;
    this.db.prepare(`
      INSERT INTO run_read_snapshots (run_id, repo_key, rel_path, read_hash, read_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(run_id, repo_key, rel_path) DO UPDATE SET
        read_hash = excluded.read_hash,
        read_at = excluded.read_at
    `).run(params.runId, params.repoKey, relPath, params.readHash, new Date().toISOString());
  }

  getReadSnapshot(runId: string, repoKey: string, relPath: string): string | null {
    const norm = normalizeCollabRelPath(relPath);
    const row = this.db
      .prepare('SELECT read_hash FROM run_read_snapshots WHERE run_id = ? AND repo_key = ? AND rel_path = ?')
      .get(runId, repoKey, norm);
    return typeof row?.read_hash === 'string' ? row.read_hash : null;
  }

  listRecentChanges(repoKey: string, relPath?: string, limit = 30): FileChangeLedgerEntry[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    if (relPath) {
      const norm = normalizeCollabRelPath(relPath);
      const rows = this.db
        .prepare('SELECT * FROM file_change_ledger WHERE repo_key = ? AND rel_path = ? ORDER BY created_at DESC LIMIT ?')
        .all(repoKey, norm, clamped);
      return rows.map(rowToLedgerEntry);
    }
    const rows = this.db
      .prepare('SELECT * FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC LIMIT ?')
      .all(repoKey, clamped);
    return rows.map(rowToLedgerEntry);
  }

  checkWriteAllowed(params: {
    runId: string;
    repoKey: string;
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

    // Intent-CAS stale-read detection (works across both shared runs and sequential edits on same repo!)
    const effectiveDiskHash = params.fileExists === false ? 'DELETED' : params.currentDiskHash;
    if (effectiveDiskHash) {
      const recordedHash = params.expectedReadHash ?? this.getReadSnapshot(params.runId, params.repoKey, normPath);
      const siblingChanges = this.listRecentChanges(params.repoKey, normPath, 8).filter(
        (e) => e.authorRunId !== params.runId,
      );
      const isStaleRead = Boolean(recordedHash && recordedHash !== effectiveDiskHash);
      const latestSibling = siblingChanges[0];
      const activeDeleter = params.fileExists === false && latestSibling?.nextHash === 'DELETED'
        ? this.getLease(latestSibling.authorRunId)
        : null;
      const unreadSiblingEdited = !recordedHash && (
        params.fileExists === false
          ? Boolean(activeDeleter && activeDeleter.repoKey === params.repoKey)
          : siblingChanges.length > 0
      );
      if (isStaleRead || unreadSiblingEdited) {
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
    const id = `chg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const authorLabel = input.authorLabel?.trim() || lease?.agentLabel || 'osmat';
    const taskTitle = input.taskTitle?.trim() || lease?.taskTitle || 'Workspace Edit';
    const intentSummary = input.intentSummary?.trim() || lease?.intentSummary || taskTitle;
    const additions = Math.max(0, Math.floor(input.additions ?? 0));
    const deletions = Math.max(0, Math.floor(input.deletions ?? 0));

    this.db.prepare(`
      INSERT INTO file_change_ledger (
        id, repo_key, rel_path, prev_hash, next_hash, author_run_id,
        author_label, task_title, intent_summary, additions, deletions, changed_summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.repoKey,
      normPath,
      input.prevHash,
      input.nextHash,
      input.authorRunId,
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
      relPath: normPath,
      prevHash: input.prevHash,
      nextHash: input.nextHash,
      authorRunId: input.authorRunId,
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
    this.db.prepare(`
      INSERT INTO resource_locks (lock_key, repo_key, resource_name, holder_run_id, holder_label, acquired_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lock_key) DO UPDATE SET
        holder_run_id = excluded.holder_run_id,
        holder_label = excluded.holder_label,
        acquired_at = excluded.acquired_at,
        expires_at = excluded.expires_at
    `).run(lockKey, params.repoKey, resName, params.holderRunId, holderLabel, acquiredAt, expiresAt);
    return {
      ok: true,
      lock: { lockKey, repoKey: params.repoKey, resourceName: resName, holderRunId: params.holderRunId, holderLabel, acquiredAt, expiresAt },
    };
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
