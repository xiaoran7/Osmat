/**
 * RepoArbiter SQLite Schema, Migration, Repo Identity & Row Mappers (`repo-arbiter-schema.ts`).
 * Extracted from `repo-arbiter.ts` to keep the arbitration kernel cohesive and under the 800-line limit.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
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
  evaluateWriteScope,
} from '@osmat/harness';
import type { SqliteDatabaseLike, SqliteStatementLike } from './product-sqlite-schema.js';
import { safeRealpath } from './workspace-fs-helpers.js';

const stmtCacheByDb = new WeakMap<SqliteDatabaseLike, Map<string, SqliteStatementLike>>();

export function prepareCachedStatement(db: SqliteDatabaseLike, sql: string): SqliteStatementLike {
  let cache = stmtCacheByDb.get(db);
  if (!cache) {
    cache = new Map<string, SqliteStatementLike>();
    stmtCacheByDb.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

export function runInImmediateTransaction<T>(db: SqliteDatabaseLike, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export interface RepoIdentity {
  repoKey: string;
  repoRoot: string;
  isGitRepo: boolean;
}

export interface RepoArbiterOptions {
  ownerPid?: number;
  ownerInstanceId?: string;
  isRunActive?: (runId: string) => boolean;
  isPidAlive?: (pid: number) => boolean;
  pruneCooldownMs?: number;
}

export interface AcquireLeaseInput {
  runId: string;
  sessionId?: string;
  repoKey: string;
  workspacePath: string;
  slotId?: string;
  mode: CollabDispatchMode;
  implicit?: boolean;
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

/**
 * Normalizes a workspace directory path for working-tree scoping:
 * resolves real paths when present, converts backslashes to `/`, and lowercases on `win32`.
 */
export function normalizeWorkspacePath(rawPath?: string | null): string {
  const trimmed = rawPath?.trim();
  if (!trimmed) return '';
  const abs = resolve(trimmed);
  const real = safeRealpath(abs) ?? abs;
  const slashed = real.replaceAll('\\', '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * Resolves the canonical Git common root across main checkouts and linked worktrees so
 * every worktree of the same repository shares a single `repoKey`.
 */
export function resolveCanonicalRepoIdentity(rawPath: string): RepoIdentity {
  const abs = resolve(rawPath);
  const real = safeRealpath(abs) ?? abs;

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
  const canonicalRoot = safeRealpath(repoRoot) ?? repoRoot;
  const normalizedForHash = normalizeWorkspacePath(canonicalRoot);
  const repoKey = `repo-${createHash('sha256').update(normalizedForHash).digest('hex').slice(0, 16)}`;
  return {
    repoKey,
    repoRoot: canonicalRoot,
    isGitRepo: gitCommonRoot !== null,
  };
}

export const COLLAB_DDL_SQL = `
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
    is_implicit INTEGER NOT NULL DEFAULT 0,
    agent_label TEXT NOT NULL,
    task_title TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    write_scope_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    owner_pid INTEGER,
    owner_instance_id TEXT,
    heartbeat_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_write_leases_repo ON write_leases(repo_key, expires_at);
  CREATE INDEX IF NOT EXISTS idx_write_leases_expires ON write_leases(expires_at);

  CREATE TABLE IF NOT EXISTS run_read_snapshots (
    run_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL DEFAULT '',
    rel_path TEXT NOT NULL,
    read_hash TEXT NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (run_id, repo_key, workspace_path, rel_path)
  );

  CREATE TABLE IF NOT EXISTS file_change_ledger (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL DEFAULT '',
    rel_path TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    next_hash TEXT NOT NULL,
    author_run_id TEXT NOT NULL,
    author_session_id TEXT,
    author_label TEXT NOT NULL,
    task_title TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    changed_summary TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_change_ledger_lookup ON file_change_ledger(repo_key, rel_path, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_change_ledger_repo_created ON file_change_ledger(repo_key, created_at DESC);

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
    expires_at TEXT NOT NULL,
    owner_pid INTEGER,
    owner_instance_id TEXT,
    heartbeat_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_resource_locks_repo ON resource_locks(repo_key, expires_at);
  CREATE INDEX IF NOT EXISTS idx_resource_locks_expires ON resource_locks(expires_at);
`;

export function ensureCollabSchema(db: SqliteDatabaseLike): void {
  db.exec(COLLAB_DDL_SQL);
  const readCols = db.prepare('PRAGMA table_info(run_read_snapshots)').all();
  if (!readCols.some((col) => String(col.name ?? '') === 'workspace_path')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        DROP TABLE IF EXISTS run_read_snapshots_v2;
        CREATE TABLE run_read_snapshots_v2 (
          run_id TEXT NOT NULL,
          repo_key TEXT NOT NULL,
          workspace_path TEXT NOT NULL DEFAULT '',
          rel_path TEXT NOT NULL,
          read_hash TEXT NOT NULL,
          read_at TEXT NOT NULL,
          PRIMARY KEY (run_id, repo_key, workspace_path, rel_path)
        );
        INSERT INTO run_read_snapshots_v2 (run_id, repo_key, workspace_path, rel_path, read_hash, read_at)
        SELECT run_id, repo_key, '', rel_path, read_hash, read_at FROM run_read_snapshots;
        DROP TABLE run_read_snapshots;
        ALTER TABLE run_read_snapshots_v2 RENAME TO run_read_snapshots;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }
  const cols = db.prepare('PRAGMA table_info(file_change_ledger)').all();
  if (!cols.some((col) => String(col.name ?? '') === 'workspace_path')) {
    db.exec("ALTER TABLE file_change_ledger ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.some((col) => String(col.name ?? '') === 'author_session_id')) {
    db.exec('ALTER TABLE file_change_ledger ADD COLUMN author_session_id TEXT');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_change_ledger_workspace ON file_change_ledger(repo_key, workspace_path, rel_path, created_at DESC)',
  );
  const ensureLivenessCols = (table: 'write_leases' | 'resource_locks'): void => {
    const tableCols = db.prepare(`PRAGMA table_info(${table})`).all();
    const has = (name: string) => tableCols.some((col) => String(col.name ?? '') === name);
    if (!has('owner_pid')) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_pid INTEGER`);
    if (!has('owner_instance_id')) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_instance_id TEXT`);
    if (!has('heartbeat_at')) db.exec(`ALTER TABLE ${table} ADD COLUMN heartbeat_at TEXT`);
  };
  ensureLivenessCols('write_leases');
  ensureLivenessCols('resource_locks');
  const leaseCols = db.prepare('PRAGMA table_info(write_leases)').all();
  if (!leaseCols.some((col) => String(col.name ?? '') === 'is_implicit')) {
    db.exec('ALTER TABLE write_leases ADD COLUMN is_implicit INTEGER NOT NULL DEFAULT 0');
  }
}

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

export function rowToLease(row: Record<string, unknown>): CollabWriteLease {
  return {
    leaseId: String(row.lease_id),
    runId: String(row.run_id),
    ...(typeof row.session_id === 'string' && row.session_id ? { sessionId: row.session_id } : {}),
    repoKey: String(row.repo_key),
    workspacePath: String(row.workspace_path),
    ...(typeof row.slot_id === 'string' && row.slot_id ? { slotId: row.slot_id } : {}),
    mode: String(row.mode) as CollabDispatchMode,
    ...(Number(row.is_implicit ?? 0) === 1 ? { implicit: true } : {}),
    agentLabel: String(row.agent_label),
    taskTitle: String(row.task_title),
    intentSummary: String(row.intent_summary),
    writeScope: parseWriteScopeJson(row.write_scope_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt: String(row.expires_at),
  };
}

export function rowToLedgerEntry(row: Record<string, unknown>): FileChangeLedgerEntry {
  return {
    id: String(row.id),
    repoKey: String(row.repo_key),
    ...(typeof row.workspace_path === 'string' && row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    relPath: String(row.rel_path),
    prevHash: String(row.prev_hash),
    nextHash: String(row.next_hash),
    authorRunId: String(row.author_run_id),
    ...(typeof row.author_session_id === 'string' && row.author_session_id
      ? { authorSessionId: row.author_session_id }
      : {}),
    authorLabel: String(row.author_label),
    taskTitle: String(row.task_title),
    intentSummary: String(row.intent_summary),
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    ...(typeof row.changed_summary === 'string' && row.changed_summary ? { changedSummary: row.changed_summary } : {}),
    createdAt: String(row.created_at),
  };
}

export function rowToDecision(row: Record<string, unknown>): WorkspaceDecisionRecord {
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

export function rowToResourceLock(row: Record<string, unknown>): ResourceLockLease {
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

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

export const DEFAULT_LIVENESS_PRUNE_COOLDOWN_MS = 2_000;

export interface PruneCollabLivenessParams {
  nowIso: string;
  ownerPid: number;
  ownerInstanceId: string;
  isPidAlive: (pid: number) => boolean;
  isRunActive?: (runId: string) => boolean;
  inTransaction?: boolean;
}

export class LivenessPruneGuard {
  private readonly cooldownMs: number;
  private lastPruneMonoMs = Number.NEGATIVE_INFINITY;

  constructor(cooldownMs?: number) {
    this.cooldownMs =
      typeof cooldownMs === 'number' && Number.isFinite(cooldownMs)
        ? Math.max(0, cooldownMs)
        : DEFAULT_LIVENESS_PRUNE_COOLDOWN_MS;
  }

  isDue(nowMonoMs = performance.now()): boolean {
    return this.cooldownMs <= 0 || nowMonoMs - this.lastPruneMonoMs >= this.cooldownMs;
  }

  run(db: SqliteDatabaseLike, params: PruneCollabLivenessParams, throttle = false): boolean {
    if (throttle && !this.isDue()) return false;
    pruneCollabLiveness(db, params);
    this.lastPruneMonoMs = performance.now();
    return true;
  }

  runImmediateTransaction<T>(db: SqliteDatabaseLike, fn: () => T): T {
    const prevMonoMs = this.lastPruneMonoMs;
    try {
      return runInImmediateTransaction(db, fn);
    } catch (err) {
      this.lastPruneMonoMs = prevMonoMs;
      throw err;
    }
  }
}

export function pruneCollabLiveness(
  db: SqliteDatabaseLike,
  params: PruneCollabLivenessParams,
): void {
  const execute = (): void => {
    prepareCachedStatement(
      db,
      'DELETE FROM run_read_snapshots WHERE run_id IN (SELECT run_id FROM write_leases WHERE expires_at <= ?)',
    ).run(params.nowIso);
    prepareCachedStatement(db, 'DELETE FROM write_leases WHERE expires_at <= ?').run(params.nowIso);
    prepareCachedStatement(db, 'DELETE FROM resource_locks WHERE expires_at <= ?').run(params.nowIso);

    const pidCache = new Map<number, boolean>();
    const checkPidAlive = (pid: number): boolean => {
      const cached = pidCache.get(pid);
      if (cached !== undefined) return cached;
      const alive = params.isPidAlive(pid);
      pidCache.set(pid, alive);
      return alive;
    };
    const isOwnerDead = (ownerPid: number, ownerInstanceId: string | null, runId: string): boolean => {
      if (ownerPid !== params.ownerPid) return !checkPidAlive(ownerPid);
      if (params.isRunActive && ownerInstanceId === params.ownerInstanceId) {
        return !params.isRunActive(runId);
      }
      return false;
    };

    const leaseRows = prepareCachedStatement(
      db,
      'SELECT run_id, owner_pid, owner_instance_id FROM write_leases WHERE owner_pid IS NOT NULL',
    ).all();
    const deadLeaseRunIds: string[] = [];
    for (const row of leaseRows) {
      const runId = String(row.run_id ?? '');
      const ownerPid = Number(row.owner_pid);
      const ownerInstanceId = typeof row.owner_instance_id === 'string' && row.owner_instance_id ? row.owner_instance_id : null;
      if (isOwnerDead(ownerPid, ownerInstanceId, runId)) {
        deadLeaseRunIds.push(runId);
      }
    }

    const lockRows = prepareCachedStatement(
      db,
      'SELECT lock_key, holder_run_id, owner_pid, owner_instance_id FROM resource_locks WHERE owner_pid IS NOT NULL',
    ).all();
    const deadLockKeys: string[] = [];
    for (const row of lockRows) {
      const lockKey = String(row.lock_key ?? '');
      const holderRunId = String(row.holder_run_id ?? '');
      const ownerPid = Number(row.owner_pid);
      const ownerInstanceId = typeof row.owner_instance_id === 'string' && row.owner_instance_id ? row.owner_instance_id : null;
      if (isOwnerDead(ownerPid, ownerInstanceId, holderRunId)) {
        deadLockKeys.push(lockKey);
      }
    }

    if (deadLeaseRunIds.length > 0) {
      const delLease = prepareCachedStatement(db, 'DELETE FROM write_leases WHERE run_id = ?');
      const delSnapshot = prepareCachedStatement(db, 'DELETE FROM run_read_snapshots WHERE run_id = ?');
      for (const runId of deadLeaseRunIds) {
        delLease.run(runId);
        delSnapshot.run(runId);
      }
    }

    if (deadLockKeys.length > 0) {
      const delLock = prepareCachedStatement(db, 'DELETE FROM resource_locks WHERE lock_key = ?');
      for (const lockKey of deadLockKeys) {
        delLock.run(lockKey);
      }
    }
  };

  if (params.inTransaction) {
    execute();
  } else {
    runInImmediateTransaction(db, execute);
  }
}

export function trimRepoChangeLedger(db: SqliteDatabaseLike, repoKey: string, maxEntries: number): void {
  const cutoff = prepareCachedStatement(
    db,
    'SELECT created_at, rowid FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?',
  ).get(repoKey, maxEntries);
  if (cutoff && typeof cutoff.created_at === 'string') {
    prepareCachedStatement(
      db,
      'DELETE FROM file_change_ledger WHERE repo_key = ? AND created_at <= ? AND (created_at < ? OR rowid <= ?)',
    ).run(repoKey, cutoff.created_at, cutoff.created_at, cutoff.rowid);
  }
}

export function releaseInstanceOwnedRows(
  db: SqliteDatabaseLike,
  ownerInstanceId: string,
): { leases: number; resourceLocks: number } {
  prepareCachedStatement(
    db,
    'DELETE FROM run_read_snapshots WHERE run_id IN (SELECT run_id FROM write_leases WHERE owner_instance_id = ?)',
  ).run(ownerInstanceId);
  const leaseRes = prepareCachedStatement(db, 'DELETE FROM write_leases WHERE owner_instance_id = ?').run(ownerInstanceId);
  const lockRes = prepareCachedStatement(db, 'DELETE FROM resource_locks WHERE owner_instance_id = ?').run(ownerInstanceId);
  return {
    leases: Number(leaseRes.changes ?? 0),
    resourceLocks: Number(lockRes.changes ?? 0),
  };
}

export function isImplicitOrdinaryLease(lease: Pick<CollabWriteLease, 'mode' | 'implicit'>): boolean {
  return lease.mode === 'scoped_shared' && lease.implicit === true;
}

export function matchesNormalizedWorkspace(leaseWorkspacePath: string, targetWorkspacePath: string): boolean {
  if (!targetWorkspacePath) return true;
  const leaseNorm = normalizeWorkspacePath(leaseWorkspacePath);
  return !leaseNorm || leaseNorm === targetWorkspacePath;
}

export function listExplicitScopedSiblingsOnWorkspace(
  leases: readonly CollabWriteLease[],
  excludeRunId: string,
  targetWorkspacePath: string,
): CollabWriteLease[] {
  return leases.filter(
    (l) =>
      l.runId !== excludeRunId &&
      l.mode === 'scoped_shared' &&
      !isImplicitOrdinaryLease(l) &&
      matchesNormalizedWorkspace(l.workspacePath, targetWorkspacePath),
  );
}

export function listSameTreeSiblingWriters(
  leases: readonly CollabWriteLease[],
  excludeRunId: string,
  targetWorkspacePath: string,
): CollabWriteLease[] {
  return leases.filter(
    (l) =>
      l.runId !== excludeRunId &&
      l.mode !== 'readonly' &&
      matchesNormalizedWorkspace(l.workspacePath, targetWorkspacePath),
  );
}

export function buildExplicitClaimOverlapResult(
  normPath: string,
  claiming: CollabWriteLease[],
): ArbiterWriteCheckResult {
  const holders = claiming.map((c) => `${c.agentLabel}("${c.taskTitle}")`).join(', ');
  return {
    allowed: false,
    code: 'LEASE_SCOPE_OVERLAP',
    reason: `File "${normPath}" is actively claimed by ${holders}.`,
    conflictingLeases: claiming,
    recoveryInstruction:
      `File "${normPath}" is actively claimed by ${holders}. Wait for the claiming agent to finish or launch your task in an isolated Osmat worktree slot.`,
  };
}

export function evaluateLeaseWriteGate(params: {
  runId: string;
  normPath: string;
  lease: CollabWriteLease | null;
  activeLeases: readonly CollabWriteLease[];
  targetWorkspacePath: string;
  caseInsensitive: boolean;
}): ArbiterWriteCheckResult | null {
  const { runId, normPath, lease, activeLeases, targetWorkspacePath, caseInsensitive } = params;
  if (lease) {
    if (lease.mode === 'readonly') {
      return {
        allowed: false,
        code: 'READONLY_MODE',
        reason: `Run "${runId}" is locked to readonly mode and cannot modify "${normPath}".`,
        recoveryInstruction: 'Do not attempt file writes in readonly mode; return findings to the coordinator.',
      };
    }
    if (lease.mode === 'scoped_shared') {
      const implicit = isImplicitOrdinaryLease(lease);
      if (implicit) {
        const claiming = listExplicitScopedSiblingsOnWorkspace(activeLeases, runId, targetWorkspacePath).filter((l) =>
          evaluateWriteScope(normPath, l.writeScope, [], caseInsensitive).allowed,
        );
        if (claiming.length > 0) return buildExplicitClaimOverlapResult(normPath, claiming);
      }
      const sameTreeWriters = implicit ? listSameTreeSiblingWriters(activeLeases, runId, targetWorkspacePath) : [];
      const effectiveScope: WriteScopeSpec = implicit
        ? { ...lease.writeScope, allowHotspots: sameTreeWriters.length === 0 }
        : lease.writeScope;
      const scopeEval = evaluateWriteScope(normPath, effectiveScope, DEFAULT_PROTECTED_HOTSPOTS, caseInsensitive);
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
    return null;
  }

  const claiming = listExplicitScopedSiblingsOnWorkspace(activeLeases, runId, targetWorkspacePath).filter((l) =>
    evaluateWriteScope(normPath, l.writeScope, [], caseInsensitive).allowed,
  );
  if (claiming.length > 0) return buildExplicitClaimOverlapResult(normPath, claiming);
  return null;
}

export function evaluateLeaseShellGate(params: {
  runId: string;
  command: string;
  cwd?: string;
  lease: CollabWriteLease | null;
  activeLeases: readonly CollabWriteLease[];
  targetWorkspacePath: string;
  caseInsensitive: boolean;
}): ArbiterWriteCheckResult {
  const { runId, command, cwd, lease, activeLeases, targetWorkspacePath, caseInsensitive } = params;
  const sameTreeWriters = listSameTreeSiblingWriters(activeLeases, runId, targetWorkspacePath);
  const explicitSiblings = listExplicitScopedSiblingsOnWorkspace(activeLeases, runId, targetWorkspacePath);
  let effectiveMode: CollabDispatchMode | null = lease?.mode ?? null;
  if (!effectiveMode && sameTreeWriters.length > 0) effectiveMode = 'scoped_shared';
  if (!effectiveMode) return { allowed: true };

  const implicit = lease ? isImplicitOrdinaryLease(lease) : false;
  let effectiveScope: WriteScopeSpec | undefined = lease?.writeScope;
  if (implicit && lease) {
    effectiveScope = { ...lease.writeScope, allowHotspots: sameTreeWriters.length === 0 };
  } else if (!lease && explicitSiblings.length > 0) {
    effectiveScope = { allowGlobs: ['**'], allowHotspots: sameTreeWriters.length === 0 };
  }

  let matchedClaiming: CollabWriteLease[] | undefined;
  let matchedOverlapRecovery: string | undefined;
  const scopeEvaluator =
    implicit || (!lease && explicitSiblings.length > 0)
      ? (relPath: string, scope: WriteScopeSpec) => {
          const claiming = explicitSiblings.filter((l) =>
            evaluateWriteScope(relPath, l.writeScope, [], caseInsensitive).allowed,
          );
          if (claiming.length > 0) {
            const overlap = buildExplicitClaimOverlapResult(relPath, claiming);
            matchedClaiming = claiming;
            matchedOverlapRecovery = overlap.recoveryInstruction;
            return { allowed: false, code: overlap.code, reason: overlap.reason };
          }
          return evaluateWriteScope(relPath, scope, DEFAULT_PROTECTED_HOTSPOTS, caseInsensitive);
        }
      : (relPath: string, scope: WriteScopeSpec) =>
          evaluateWriteScope(relPath, scope, DEFAULT_PROTECTED_HOTSPOTS, caseInsensitive);

  const check = detectDestructiveGitCommand(command, effectiveMode, effectiveScope, cwd, scopeEvaluator);
  if (!check.blocked) return { allowed: true };
  return {
    allowed: false,
    code: check.code ?? 'DESTRUCTIVE_GIT_BLOCKED',
    reason: check.reason,
    recoveryInstruction: matchedOverlapRecovery ?? check.reason,
    ...(matchedClaiming ? { conflictingLeases: matchedClaiming } : {}),
  };
}
