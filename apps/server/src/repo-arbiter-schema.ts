/**
 * RepoArbiter SQLite Schema, Migration, Repo Identity & Row Mappers (`repo-arbiter-schema.ts`).
 * Extracted from `repo-arbiter.ts` to keep the arbitration kernel cohesive and under the 800-line limit.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  CollabDispatchMode,
  CollabWriteLease,
  FileChangeLedgerEntry,
  ResourceLockLease,
  WorkspaceDecisionRecord,
  WriteScopeSpec,
} from '@osmat/protocol';
import type { SqliteDatabaseLike } from './product-sqlite-schema.js';

export interface RepoIdentity {
  repoKey: string;
  repoRoot: string;
  isGitRepo: boolean;
}

/**
 * Normalizes a workspace directory path for working-tree scoping:
 * resolves real paths when present, converts backslashes to `/`, and lowercases on `win32`.
 */
export function normalizeWorkspacePath(rawPath?: string | null): string {
  const trimmed = rawPath?.trim();
  if (!trimmed) return '';
  const abs = resolve(trimmed);
  let real = abs;
  try {
    if (existsSync(abs)) real = realpathSync(abs);
  } catch { /* fallback to abs */ }
  const slashed = real.replaceAll('\\', '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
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
