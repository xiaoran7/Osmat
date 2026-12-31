/**
 * Osmat Embedded SQLite Schema, FTS5 Tokenizer, Blob Codec & Legacy JSON Migration Helpers (`product-sqlite-schema.ts`).
 * Extracted from `product-sqlite.ts` to keep every module focused and comfortably below line limits.
 * Author: Tanner
 */
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isPermissionPolicy } from '@osmat/protocol';
import type {
  FileCheckpointRecord,
  PersistentChatSession,
  SkillDocument,
  TodoChecklistItem,
} from '@osmat/protocol';
import { decodeGenerationParamsJson } from './generation-params-helpers.js';
import {
  loadPersistedCheckpoints, loadPersistedSessions, readJsonFileStrict,
  validateJsonArray, validatePlainJsonObject,
  type PersistedCheckpointRecord,
} from './product-store-io.js';
import { rebuildSessionFtsIndex } from './product-sqlite-search.js';
import { backfillSessionHasBranches, BRANCH_NODE_SQL } from './session-page-helpers.js';
import { clearCleanSqliteClose, runStartupQuickCheckIfNeeded } from './sqlite-quick-check.js';

export {
  buildFtsMatchQuery, buildSessionSearchPlan, escapeLikePattern, extractEntryContent, extractRawSnippet,
  requiresLikeFallback, rowToFtsSearchHit, rowToLikeSearchHit, tokenizeForFts,
  type SessionSearchHit, type SessionSearchPlan,
} from './product-sqlite-search.js';
export { closeSqliteWithWalTruncate } from './sqlite-quick-check.js';

export interface SqliteStatementLike {
  run: (...params: unknown[]) => { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

export interface SqliteDatabaseLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
  function?: (
    name: string,
    optionsOrFn: { deterministic?: boolean } | ((...args: unknown[]) => unknown),
    fn?: (...args: unknown[]) => unknown,
  ) => void;
}

export interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabaseLike;
}

export interface SessionSummaryRow {
  sessionId: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  groupId?: string | null;
  workspaceLabel: string;
  workspacePath?: string;
  agentId: string;
  assistantId?: string;
  assistantInstruction?: string;
  strengthProfile: PersistentChatSession['strengthProfile'];
  effort?: PersistentChatSession['effort'];
  generationParams?: PersistentChatSession['generationParams'];
  modelId: string;
  harnessMode: PersistentChatSession['harnessMode'];
  permissionPolicy?: PersistentChatSession['permissionPolicy'];
  executionPlane: PersistentChatSession['executionPlane'];
  createdAt: string;
  updatedAt: string;
  parentSessionId?: string;
  branchedFromEntryId?: string;
  activeLeafId?: string | null;
  allowedTools?: string[];
  todos: TodoChecklistItem[];
  entryCount: number;
  lastPreview: string;
  hasBranches?: boolean;
}

const BLOB_COMPRESS_THRESHOLD = 4096;
const _require = createRequire(import.meta.url);
let cachedSqliteMod: NodeSqliteModule | null | undefined;

export function tryLoadNodeSqlite(): NodeSqliteModule | null {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  try {
    const mod = _require('node:sqlite') as NodeSqliteModule;
    cachedSqliteMod = typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedSqliteMod = null;
  }
  return cachedSqliteMod;
}

export function encodeBlob(raw: string): { data: Uint8Array | string; compressed: number } {
  if (raw.length < BLOB_COMPRESS_THRESHOLD) return { data: raw, compressed: 0 };
  return { data: deflateRawSync(Buffer.from(raw, 'utf8'), { level: 1 }), compressed: 1 };
}

export function decodeBlob(val: unknown, compressed: number, context = 'checkpoint_blobs'): string {
  if (val === null || val === undefined) return '';
  if (compressed === 1) {
    const buf =
      val instanceof Uint8Array
        ? Buffer.from(val.buffer, val.byteOffset, val.byteLength)
        : Buffer.from(String(val), 'utf8');
    try {
      return inflateRawSync(buf).toString('utf8');
    } catch (err) {
      throw new Error(`Corrupt compressed checkpoint blob in "${context}": inflate failed; workspace restore aborted.`, { cause: err });
    }
  }
  if (typeof val === 'string') return val;
  if (val instanceof Uint8Array) return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
  return String(val);
}

// SQL NULL follows the latest entry, the empty string represents an explicit root.
export function encodeActiveLeafId(id: string | null | undefined): string | null {
  return id === null ? '' : id?.trim() || null;
}

function normalizeAllowedTools(tools: unknown): string[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools) || tools.some(tool => typeof tool !== 'string')) {
    throw new Error('Invalid session allowedTools');
  }
  return [...new Set(tools.map(tool => tool.trim()).filter(Boolean))];
}

export function encodeAllowedTools(tools: readonly string[] | undefined): string {
  return JSON.stringify(normalizeAllowedTools(tools));
}

export function rowToSessionMeta(row: Record<string, unknown>): SessionSummaryRow {
  let todos: TodoChecklistItem[] = [];
  if (typeof row.todos_json === 'string' && row.todos_json.length > 2) {
    try {
      const parsed = JSON.parse(row.todos_json);
      if (Array.isArray(parsed)) todos = parsed as TodoChecklistItem[];
    } catch { /* ignore */ }
  }
  const activeLeafId = typeof row.active_leaf_id === 'string' ? row.active_leaf_id || null : undefined;
  let allowedTools: string[] = [];
  if (row.allowed_tools_json !== '[]') {
    try {
      allowedTools = normalizeAllowedTools(JSON.parse(String(row.allowed_tools_json)));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[product-sqlite] Malformed allowed_tools_json for session "${String(row.session_id)}"; falling back to empty allowedTools (${reason})`,
      );
      allowedTools = [];
    }
  }
  const generationParams = decodeGenerationParamsJson(row.generation_params_json);
  const permissionPolicy = isPermissionPolicy(row.permission_policy) ? row.permission_policy : undefined;
  const meta: SessionSummaryRow = {
    sessionId: String(row.session_id),
    title: String(row.title ?? '新建对话'),
    pinned: Number(row.pinned) === 1,
    archived: Number(row.archived) === 1,
    workspaceLabel: String(row.workspace_label ?? '.osmat-workspace'),
    agentId: String(row.agent_id ?? 'osmat'),
    strengthProfile: (row.strength_profile as PersistentChatSession['strengthProfile']) || 'auto',
    effort: (row.effort as PersistentChatSession['effort']) || '',
    modelId: String(row.model_id ?? ''),
    harnessMode: (row.harness_mode as PersistentChatSession['harnessMode']) || 'auto',
    executionPlane: (row.execution_plane as PersistentChatSession['executionPlane']) || 'hybrid-auto',
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    todos,
    entryCount: Number(row.entry_count ?? 0),
    lastPreview: String(row.last_preview ?? ''),
    hasBranches: row.has_branches === undefined ? true : Number(row.has_branches) !== 0,
  };
  if (typeof row.group_id === 'string' && row.group_id.trim()) meta.groupId = row.group_id.trim();
  if (typeof row.workspace_path === 'string' && row.workspace_path) meta.workspacePath = row.workspace_path;
  if (typeof row.assistant_id === 'string' && row.assistant_id.trim()) meta.assistantId = row.assistant_id.trim();
  if (typeof row.assistant_instruction === 'string' && row.assistant_instruction.trim()) {
    meta.assistantInstruction = row.assistant_instruction;
  }
  if (generationParams) meta.generationParams = generationParams;
  if (permissionPolicy) meta.permissionPolicy = permissionPolicy;
  if (typeof row.parent_session_id === 'string' && row.parent_session_id) meta.parentSessionId = row.parent_session_id;
  if (typeof row.branched_from_entry_id === 'string' && row.branched_from_entry_id) {
    meta.branchedFromEntryId = row.branched_from_entry_id;
  }
  if (activeLeafId !== undefined) meta.activeLeafId = activeLeafId;
  if (allowedTools.length) meta.allowedTools = allowedTools;
  return meta;
}

export function rowToCheckpointMeta(row: Record<string, unknown>): FileCheckpointRecord {
  return {
    checkpointId: String(row.checkpoint_id),
    sessionId: String(row.session_id),
    ...(typeof row.workspace_path === 'string' && row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    ...(typeof row.turn_id === 'string' && row.turn_id ? { turnId: row.turn_id } : {}),
    ...(typeof row.entry_id === 'string' && row.entry_id ? { entryId: row.entry_id } : {}),
    filePath: String(row.file_path),
    existedBefore: Number(row.existed_before) === 1,
    ...(row.exists_after != null ? { existsAfter: Number(row.exists_after) === 1 } : {}),
    beforeContent: '',
    afterContent: '',
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    diffPatch: String(row.diff_patch ?? ''),
    createdAt: String(row.created_at ?? ''),
    rolledBack: Number(row.rolled_back) === 1,
    ...(Number(row.truncated) === 1 ? { truncated: true } : {}),
  } as FileCheckpointRecord;
}

const PRODUCT_SQLITE_PRAGMAS_SQL = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA wal_autocheckpoint = 1000;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -12000;
  PRAGMA mmap_size = 33554432;
  PRAGMA foreign_keys = ON;
`;

const BRANCH_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_entries_branch_nodes
  ON session_entries (session_id, seq, ${BRANCH_NODE_SQL});`;

const PRODUCT_SQLITE_CORE_DDL_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    group_id TEXT,
    workspace_label TEXT NOT NULL DEFAULT '.osmat-workspace',
    workspace_path TEXT,
    agent_id TEXT NOT NULL DEFAULT 'osmat',
    assistant_id TEXT,
    assistant_instruction TEXT,
    strength_profile TEXT NOT NULL DEFAULT 'auto',
    effort TEXT NOT NULL DEFAULT '',
    generation_params_json TEXT,
    model_id TEXT NOT NULL DEFAULT '',
    harness_mode TEXT NOT NULL DEFAULT 'auto',
    permission_policy TEXT,
    execution_plane TEXT NOT NULL DEFAULT 'hybrid-auto',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    parent_session_id TEXT,
    branched_from_entry_id TEXT,
    active_leaf_id TEXT,
    allowed_tools_json TEXT NOT NULL DEFAULT '[]',
    todos_json TEXT NOT NULL DEFAULT '[]',
    entry_count INTEGER NOT NULL DEFAULT 0,
    last_preview TEXT NOT NULL DEFAULT '',
    has_branches INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_list
    ON sessions (archived, pinned DESC, updated_at DESC);

  CREATE TABLE IF NOT EXISTS session_entries (
    row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    UNIQUE (session_id, entry_id)
  );
  CREATE INDEX IF NOT EXISTS idx_entries_session_seq
    ON session_entries (session_id, seq ASC);
  ${BRANCH_INDEX_SQL}

  CREATE TABLE IF NOT EXISTS checkpoints (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    checkpoint_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    workspace_path TEXT,
    turn_id TEXT,
    entry_id TEXT,
    file_path TEXT NOT NULL,
    existed_before INTEGER NOT NULL DEFAULT 0,
    exists_after INTEGER,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    diff_patch TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    rolled_back INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_checkpoints_session
    ON checkpoints (session_id, seq DESC);

  CREATE TABLE IF NOT EXISTS checkpoint_blobs (
    checkpoint_id TEXT PRIMARY KEY REFERENCES checkpoints(checkpoint_id) ON DELETE CASCADE,
    before_content BLOB NOT NULL,
    before_compressed INTEGER NOT NULL DEFAULT 0,
    after_content BLOB NOT NULL,
    after_compressed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS kv_store (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_fts_map (
    fts_rowid INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_title_fts_map (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    fts_rowid INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_title_fts_seq (
    seq INTEGER PRIMARY KEY AUTOINCREMENT
  );
`;

export function probeFtsTableAvailable(db: SqliteDatabaseLike): boolean {
  try {
    db.prepare('SELECT rowid FROM session_fts LIMIT 0').all();
    return true;
  } catch {
    return false;
  }
}

const PRODUCT_SQLITE_SCHEMA_VERSION = 14;

function readSessionColumns(db: SqliteDatabaseLike): Set<string> {
  return new Set(db.prepare('PRAGMA table_info(sessions)').all().map((column) => String(column.name)));
}

function hasSessionFtsMapTable(db: SqliteDatabaseLike): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_fts_map'").get());
}

export function initProductSqliteSchema(db: SqliteDatabaseLike): 'unicode61' | 'none' {
  db.exec(PRODUCT_SQLITE_PRAGMAS_SQL);
  const verRow = db.prepare('PRAGMA user_version').get();
  const userVer = Number(verRow?.user_version ?? 0);
  if (userVer > PRODUCT_SQLITE_SCHEMA_VERSION) {
    throw new Error(
      `Incompatible Osmat SQLite schema version ${userVer} (supported <= ${PRODUCT_SQLITE_SCHEMA_VERSION}); upgrade Osmat before opening this database.`,
    );
  }
  const hasSessionFtsMap = hasSessionFtsMapTable(db);
  if (userVer === PRODUCT_SQLITE_SCHEMA_VERSION && hasSessionFtsMap) {
    const columns = readSessionColumns(db);
    if (columns.has('permission_policy') && columns.has('assistant_id') && columns.has('assistant_instruction')) {
      db.exec(BRANCH_INDEX_SQL);
      return probeFtsTableAvailable(db) ? 'unicode61' : 'none';
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(PRODUCT_SQLITE_CORE_DDL_SQL);
    const hasExistingData = userVer === 0 && Boolean(
      db.prepare('SELECT 1 FROM sessions LIMIT 1').get() ||
      db.prepare('SELECT 1 FROM session_entries LIMIT 1').get(),
    );
    const needsFtsRebuild =
      (userVer > 0 || hasExistingData) && (userVer < PRODUCT_SQLITE_SCHEMA_VERSION || !hasSessionFtsMap);
    if (needsFtsRebuild) {
      db.exec('DROP TABLE IF EXISTS session_fts;');
    }

    const checkpointColumns = new Set(
      db.prepare('PRAGMA table_info(checkpoints)').all().map((column) => String(column.name)),
    );
    if (!checkpointColumns.has('exists_after')) db.exec('ALTER TABLE checkpoints ADD COLUMN exists_after INTEGER');
    if (!checkpointColumns.has('turn_id')) db.exec('ALTER TABLE checkpoints ADD COLUMN turn_id TEXT');
    if (!checkpointColumns.has('entry_id')) db.exec('ALTER TABLE checkpoints ADD COLUMN entry_id TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_session_turn ON checkpoints (session_id, turn_id, seq DESC);');
    const sessionColumns = readSessionColumns(db);
    if (!sessionColumns.has('effort')) db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
    if (!sessionColumns.has('generation_params_json')) db.exec('ALTER TABLE sessions ADD COLUMN generation_params_json TEXT');
    if (!sessionColumns.has('permission_policy')) db.exec('ALTER TABLE sessions ADD COLUMN permission_policy TEXT');
    if (!sessionColumns.has('active_leaf_id')) db.exec('ALTER TABLE sessions ADD COLUMN active_leaf_id TEXT');
    if (!sessionColumns.has('allowed_tools_json')) db.exec("ALTER TABLE sessions ADD COLUMN allowed_tools_json TEXT NOT NULL DEFAULT '[]'");
    if (!sessionColumns.has('group_id')) db.exec('ALTER TABLE sessions ADD COLUMN group_id TEXT');
    if (!sessionColumns.has('assistant_id')) db.exec('ALTER TABLE sessions ADD COLUMN assistant_id TEXT');
    if (!sessionColumns.has('assistant_instruction')) db.exec('ALTER TABLE sessions ADD COLUMN assistant_instruction TEXT');
    if (!sessionColumns.has('has_branches')) db.exec('ALTER TABLE sessions ADD COLUMN has_branches INTEGER NOT NULL DEFAULT 1');
    if ((userVer > 0 && userVer < 13) || (userVer === 0 && hasExistingData)) backfillSessionHasBranches(db);

    const legacy = db.prepare("SELECT v FROM kv_store WHERE k = 'session_ext_map'").get();
    if (legacy) {
      migrateSessionExtensions(db, String(legacy.v));
      db.exec("DELETE FROM kv_store WHERE k = 'session_ext_map'");
    }

    if (needsFtsRebuild) {
      db.exec('DELETE FROM session_title_fts_map;');
      db.exec('DELETE FROM session_fts_map;');
    }

    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_session_title_fts_map_rowid ON session_title_fts_map (fts_rowid);`);
    } catch { /* legacy DBs may contain pre-existing colliding rowids; new allocations still check uniqueness */ }

    let ftsMode: 'unicode61' | 'none' = 'none';
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(body, content='', contentless_delete=1, detail=none, tokenize='unicode61');`);
      ftsMode = probeFtsTableAvailable(db) ? 'unicode61' : 'none';
    } catch {
      ftsMode = 'none';
    }
    if (needsFtsRebuild && ftsMode === 'unicode61') {
      rebuildSessionFtsIndex(db);
    }
    db.exec(`PRAGMA user_version = ${PRODUCT_SQLITE_SCHEMA_VERSION};`);
    db.exec('COMMIT');
    return ftsMode;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch { /* SQLite may have already auto-aborted the transaction */ }
    throw err;
  }
}

const SQLITE_CORRUPT_BASE_CODES = new Set([11, 26]); // SQLITE_CORRUPT, SQLITE_NOTADB
const CORRUPT_SQLITE_RE = /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed database schema/i;

export function isCorruptSqliteError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && CORRUPT_SQLITE_RE.test(err);
  }
  const e = err as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown };
  if (typeof e.errcode === 'number' && SQLITE_CORRUPT_BASE_CODES.has(e.errcode & 0xff)) {
    return true;
  }
  return (
    (typeof e.errstr === 'string' && CORRUPT_SQLITE_RE.test(e.errstr)) ||
    (typeof e.code === 'string' && CORRUPT_SQLITE_RE.test(e.code)) ||
    (typeof e.message === 'string' && CORRUPT_SQLITE_RE.test(e.message))
  );
}

export interface QuarantineFsOps {
  existsSync: (path: string) => boolean;
  renameSync: (oldPath: string, newPath: string) => void;
  copyFileSync?: (src: string, dest: string) => void;
  unlinkSync?: (path: string) => void;
}

export function quarantineCorruptSqliteFiles(
  dbPath: string,
  onBeforeMainRename?: () => void,
  fsOps: QuarantineFsOps = { existsSync, renameSync, copyFileSync, unlinkSync },
): { backupPath: string; quarantinedFiles: string[] } {
  const baseTs = Date.now();
  let suffix = String(baseTs);
  let seq = 0;
  const hasSuffixCollision = (candidate: string): boolean =>
    fsOps.existsSync(`${dbPath}.corrupt.${candidate}`) ||
    fsOps.existsSync(`${dbPath}-wal.corrupt.${candidate}`) ||
    fsOps.existsSync(`${dbPath}-shm.corrupt.${candidate}`);
  while (hasSuffixCollision(suffix)) {
    seq += 1;
    suffix = `${baseTs}-${seq}`;
  }
  const backupPath = `${dbPath}.corrupt.${suffix}`;
  const moved: Array<{ from: string; to: string }> = [];
  const movedSources = new Set<string>();
  const stagedCopies = new Map<string, string>();
  const safeUnlink = (targetPath: string): void => {
    if (!fsOps.unlinkSync) return;
    try {
      fsOps.unlinkSync(targetPath);
    } catch { /* best-effort cleanup */ }
  };
  const rollbackMoved = (): void => {
    for (const [from, to] of stagedCopies) {
      try {
        if (fsOps.existsSync(to)) {
          if (!fsOps.existsSync(from)) {
            fsOps.renameSync(to, from);
          } else {
            safeUnlink(to);
          }
        }
      } catch { /* best-effort rollback; preserve original error */ }
    }
    stagedCopies.clear();
    for (let i = moved.length - 1; i >= 0; i -= 1) {
      const { from, to } = moved[i]!;
      try {
        if (fsOps.existsSync(to) && !fsOps.existsSync(from)) {
          fsOps.renameSync(to, from);
        }
      } catch { /* best-effort rollback; preserve original error */ }
    }
  };
  const moveSidecars = (ignoreBusy: boolean): void => {
    for (const ext of ['-wal', '-shm']) {
      const sidecarPath = `${dbPath}${ext}`;
      if (movedSources.has(sidecarPath)) continue;
      const stagedTarget = stagedCopies.get(sidecarPath);
      if (!fsOps.existsSync(sidecarPath)) {
        if (stagedTarget && fsOps.existsSync(stagedTarget)) {
          stagedCopies.delete(sidecarPath);
          moved.push({ from: sidecarPath, to: stagedTarget });
          movedSources.add(sidecarPath);
        }
        continue;
      }
      if (!ignoreBusy && stagedTarget && fsOps.existsSync(stagedTarget)) {
        // Sidecar survived handle close; remove original while keeping the pre-close snapshot.
        try {
          if (fsOps.unlinkSync) {
            fsOps.unlinkSync(sidecarPath);
          } else {
            fsOps.renameSync(sidecarPath, stagedTarget);
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') throw err;
        }
        stagedCopies.delete(sidecarPath);
        moved.push({ from: sidecarPath, to: stagedTarget });
        movedSources.add(sidecarPath);
        continue;
      }
      const targetPath = `${sidecarPath}.corrupt.${suffix}`;
      try {
        fsOps.renameSync(sidecarPath, targetPath);
        moved.push({ from: sidecarPath, to: targetPath });
        movedSources.add(sidecarPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        if (ignoreBusy && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
          // On Windows, SQLite holds -wal/-shm without FILE_SHARE_DELETE so renameSync fails
          // while the handle is open, and db.close() subsequently unlinks both sidecars.
          // Snapshot-copy before close so the corrupt sidecars are preserved as part of the group.
          if (fsOps.copyFileSync) {
            try {
              fsOps.copyFileSync(sidecarPath, targetPath);
              stagedCopies.set(sidecarPath, targetPath);
            } catch (copyErr) {
              safeUnlink(targetPath);
              const copyCode = (copyErr as NodeJS.ErrnoException)?.code;
              if (copyCode !== 'ENOENT' && copyCode !== 'EBUSY' && copyCode !== 'EPERM' && copyCode !== 'EACCES') {
                throw copyErr;
              }
            }
          }
          continue;
        }
        throw err;
      }
    }
  };
  try {
    if (onBeforeMainRename) {
      try {
        moveSidecars(true);
      } finally {
        onBeforeMainRename();
      }
    }
    // Move all remaining sidecars before renaming the main DB file so a stage-2
    // sidecar failure never leaves dbPath missing or splits the recovery group.
    moveSidecars(false);
    if (fsOps.existsSync(dbPath)) {
      fsOps.renameSync(dbPath, backupPath);
      moved.push({ from: dbPath, to: backupPath });
    }
    clearCleanSqliteClose(dbPath);
    return { backupPath, quarantinedFiles: moved.map((item) => item.to) };
  } catch (err) {
    rollbackMoved();
    throw err;
  }
}

export function sanitizeSqliteErrorMessage(err: unknown): string {
  let raw: string;
  if (err instanceof Error) {
    const extra = err as { errstr?: unknown; code?: unknown };
    const prefix = typeof extra.errstr === 'string' && extra.errstr && !err.message.includes(extra.errstr)
      ? `${extra.errstr}: `
      : typeof extra.code === 'string' && extra.code && !err.message.includes(extra.code)
        ? `${extra.code}: `
        : '';
    raw = `${prefix}${err.message}`;
  } else {
    raw = String(err);
  }
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

export interface OpenSqliteWithCorruptRecoveryOptions {
  sqlite: NodeSqliteModule;
  dbPath: string;
  label: string;
  init: (db: SqliteDatabaseLike) => void;
}

export function openSqliteWithCorruptRecovery(
  options: OpenSqliteWithCorruptRecoveryOptions,
): SqliteDatabaseLike {
  const { sqlite, dbPath, label, init } = options;
  if (dbPath === ':memory:') {
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      init(db);
      return db;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let db: SqliteDatabaseLike | null = null;
    let closed = false;
    const closeDb = (): void => {
      if (!db || closed) return;
      closed = true;
      try { db.close(); } catch { /* ignore */ }
    };
    try {
      db = new sqlite.DatabaseSync(dbPath);
      try {
        chmodSync(dbPath, 0o600);
      } catch { /* ignore on platforms without POSIX chmod */ }
      init(db);
      runStartupQuickCheckIfNeeded(db, dbPath);
      return db;
    } catch (err) {
      if (attempt === 0 && isCorruptSqliteError(err)) {
        let backupPath: string;
        try {
          ({ backupPath } = quarantineCorruptSqliteFiles(dbPath, closeDb));
        } catch (quarantineErr) {
          closeDb();
          throw quarantineErr;
        }
        console.error(
          `[${label}] Quarantined corrupt SQLite database to "${backupPath}" (${sanitizeSqliteErrorMessage(err)}); initializing clean database.`,
        );
        continue;
      }
      closeDb();
      throw err;
    }
  }
  throw new Error(`[${label}] Failed to open SQLite database "${dbPath}"`);
}

export const LEGACY_JSON_SKIPPED = 'skipped';

export function getSqliteRecoveryMarkerPath(dbPath: string): string {
  return `${dbPath}.recovery-pending`;
}

export function hasPendingSqliteRecovery(dbPath: string): boolean {
  return existsSync(getSqliteRecoveryMarkerPath(dbPath));
}

export function markSqliteRecoveryPending(dbPath: string): void {
  const markerPath = getSqliteRecoveryMarkerPath(dbPath);
  const fd = openSync(markerPath, 'w', 0o600);
  try {
    writeSync(fd, `${new Date().toISOString()}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function clearSqliteRecoveryPending(dbPath: string): void {
  rmSync(getSqliteRecoveryMarkerPath(dbPath), { force: true });
}

export function beginCorruptSqliteQuarantine(
  dbPath: string,
  onBeforeMainRename?: () => void,
): { backupPath: string; quarantinedFiles: string[] } {
  const alreadyPending = hasPendingSqliteRecovery(dbPath);
  try {
    if (!alreadyPending) markSqliteRecoveryPending(dbPath);
    return quarantineCorruptSqliteFiles(dbPath, onBeforeMainRename);
  } catch (err) {
    onBeforeMainRename?.();
    if (!alreadyPending) {
      try { clearSqliteRecoveryPending(dbPath); } catch { /* preserve original error */ }
    }
    throw err;
  }
}

export function clearSqliteRecoveryPendingIfConfirmed(
  dbPath: string,
  db: SqliteDatabaseLike,
  stGetKv: SqliteStatementLike,
): void {
  const confirmed = stGetKv.get('legacy_json_migrated');
  if (!confirmed) {
    throw new Error('Failed to confirm legacy_json_migrated marker after SQLite recovery');
  }
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch { /* ignore */ }
  clearSqliteRecoveryPending(dbPath);
}

function migrateSessionExtensions(db: SqliteDatabaseLike, raw: string): void {
  const extensions: unknown = JSON.parse(raw);
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) {
    throw new Error('Invalid session_ext_map');
  }
  const update = db.prepare('UPDATE sessions SET active_leaf_id = ?, allowed_tools_json = ? WHERE session_id = ?');
  for (const [id, value] of Object.entries(extensions)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session extension');
    const { activeLeafId, allowedTools } = value;
    if (activeLeafId != null && typeof activeLeafId !== 'string') throw new Error('Invalid session activeLeafId');
    update.run(encodeActiveLeafId(activeLeafId), encodeAllowedTools(allowedTools), id);
  }
}

export interface LegacyJsonMigrationPayload {
  hasAnyLegacy: boolean;
  legacySessionsExists: boolean;
  sessions: PersistentChatSession[];
  checkpoints: PersistedCheckpointRecord[];
  settings: Record<string, unknown> | null;
  skills: SkillDocument[] | null;
}

export function inspectLegacyJsonFiles(dataDir: string): { hasAnyLegacy: boolean; legacySessionsExists: boolean } {
  const legacySessionsPath = join(dataDir, 'product-sessions.json');
  const legacySessionsExists = existsSync(legacySessionsPath);
  const hasAnyLegacy =
    legacySessionsExists ||
    existsSync(join(dataDir, 'sessions')) ||
    existsSync(join(dataDir, 'product-checkpoints.json')) ||
    existsSync(join(dataDir, 'product-settings.json')) ||
    existsSync(join(dataDir, 'product-skills.json'));
  return { hasAnyLegacy, legacySessionsExists };
}

export function loadLegacyJsonMigrationData(dataDir: string, maxCheckpoints: number): LegacyJsonMigrationPayload {
  const { hasAnyLegacy, legacySessionsExists } = inspectLegacyJsonFiles(dataDir);
  return {
    hasAnyLegacy,
    legacySessionsExists,
    sessions: loadPersistedSessions(dataDir, { cleanupLegacy: false, strictSessionFiles: true }),
    checkpoints: loadPersistedCheckpoints(dataDir, maxCheckpoints, { strict: true }),
    settings: readJsonFileStrict(
      join(dataDir, 'product-settings.json'),
      validatePlainJsonObject,
      'legacy product-settings.json',
    ),
    skills: readJsonFileStrict(
      join(dataDir, 'product-skills.json'),
      validateJsonArray<SkillDocument>,
      'legacy product-skills.json',
    ),
  };
}

export function cleanupLegacySessionsFile(dataDir: string): boolean {
  const legacySessionsPath = join(dataDir, 'product-sessions.json');
  if (!existsSync(legacySessionsPath)) return true;
  try {
    rmSync(legacySessionsPath, { force: true });
    return true;
  } catch {
    try {
      renameSync(legacySessionsPath, `${legacySessionsPath}.migrated`);
      return true;
    } catch {
      return false;
    }
  }
}
