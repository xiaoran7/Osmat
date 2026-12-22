/**
 * Osmat Embedded SQLite Schema, FTS5 Tokenizer, Blob Codec & Legacy JSON Migration Helpers (`product-sqlite-schema.ts`).
 * Extracted from `product-sqlite.ts` to keep every module focused and comfortably below line limits.
 * Author: Tanner
 */
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type {
  FileCheckpointRecord,
  PersistentChatSession,
  SessionTreeEntry,
  SkillDocument,
  TodoChecklistItem,
} from '@osmat/protocol';
import { loadPersistedCheckpoints, loadPersistedSessions, readJsonFileSafe } from './product-store-io.js';

export interface SqliteStatementLike {
  run: (...params: unknown[]) => { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

export interface SqliteDatabaseLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
}

export interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabaseLike;
}

export interface SessionSummaryRow {
  sessionId: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  workspaceLabel: string;
  workspacePath?: string;
  agentId: string;
  strengthProfile: PersistentChatSession['strengthProfile'];
  effort?: PersistentChatSession['effort'];
  modelId: string;
  harnessMode: PersistentChatSession['harnessMode'];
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
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  entryId?: string;
  snippet: string;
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

export function tokenizeForFts(raw: string): string {
  // Insert spaces around CJK unified ideographs so SQLite unicode61 indexes CJK fast without heavy trigram write amplification
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(raw)
    ? raw.replace(/([\u3400-\u9fff\uf900-\ufaff])/g, ' $1 ')
    : raw;
}

export function buildFtsMatchQuery(raw: string): string {
  const tokenized = tokenizeForFts(raw).trim();
  const terms = tokenized.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return '';
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

export function derivePreview(entries: readonly SessionTreeEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if ((e.kind === 'assistant' || e.kind === 'user') && e.content) {
      return e.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  }
  return '';
}

export function encodeBlob(raw: string): { data: Uint8Array | string; compressed: number } {
  if (raw.length < BLOB_COMPRESS_THRESHOLD) return { data: raw, compressed: 0 };
  return { data: deflateRawSync(Buffer.from(raw, 'utf8'), { level: 1 }), compressed: 1 };
}

export function decodeBlob(val: unknown, compressed: number): string {
  if (val === null || val === undefined) return '';
  if (compressed === 1) {
    const buf =
      val instanceof Uint8Array
        ? Buffer.from(val.buffer, val.byteOffset, val.byteLength)
        : Buffer.from(String(val), 'utf8');
    try {
      return inflateRawSync(buf).toString('utf8');
    } catch {
      return buf.toString('utf8');
    }
  }
  if (typeof val === 'string') return val;
  if (val instanceof Uint8Array) return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
  return String(val);
}

export function encodeActiveLeafId(val: string | null | undefined): string | null {
  if (val === null) return '';
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

export function decodeActiveLeafId(val: unknown): string | null | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'string') return val === '' ? null : val;
  return undefined;
}

export function encodeAllowedTools(tools: readonly unknown[] | undefined): string {
  if (!Array.isArray(tools) || tools.length === 0) return '[]';
  const cleaned = Array.from(
    new Set(
      tools
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  );
  return cleaned.length > 0 ? JSON.stringify(cleaned) : '[]';
}

export function decodeAllowedTools(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || raw.length <= 2) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const cleaned = Array.from(
      new Set(
        parsed
          .filter((t): t is string => typeof t === 'string')
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    );
    return cleaned.length > 0 ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

export function rowToSessionMeta(row: Record<string, unknown>): SessionSummaryRow {
  let todos: TodoChecklistItem[] = [];
  if (typeof row.todos_json === 'string' && row.todos_json.length > 2) {
    try {
      const parsed = JSON.parse(row.todos_json);
      if (Array.isArray(parsed)) todos = parsed as TodoChecklistItem[];
    } catch { /* ignore */ }
  }
  const activeLeafId = decodeActiveLeafId(row.active_leaf_id);
  const allowedTools = decodeAllowedTools(row.allowed_tools_json);
  return {
    sessionId: String(row.session_id),
    title: String(row.title ?? '新建对话'),
    pinned: Number(row.pinned) === 1,
    archived: Number(row.archived) === 1,
    workspaceLabel: String(row.workspace_label ?? '.osmat-workspace'),
    ...(typeof row.workspace_path === 'string' && row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    agentId: String(row.agent_id ?? 'osmat'),
    strengthProfile: (row.strength_profile as PersistentChatSession['strengthProfile']) || 'auto',
    effort: (row.effort as PersistentChatSession['effort']) || '',
    modelId: String(row.model_id ?? ''),
    harnessMode: (row.harness_mode as PersistentChatSession['harnessMode']) || 'auto',
    executionPlane: (row.execution_plane as PersistentChatSession['executionPlane']) || 'hybrid-auto',
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    ...(typeof row.parent_session_id === 'string' && row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(typeof row.branched_from_entry_id === 'string' && row.branched_from_entry_id ? { branchedFromEntryId: row.branched_from_entry_id } : {}),
    ...(activeLeafId !== undefined ? { activeLeafId } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    todos,
    entryCount: Number(row.entry_count ?? 0),
    lastPreview: String(row.last_preview ?? ''),
  };
}

export function rowToCheckpointMeta(row: Record<string, unknown>): FileCheckpointRecord {
  return {
    checkpointId: String(row.checkpoint_id),
    sessionId: String(row.session_id),
    ...(typeof row.workspace_path === 'string' && row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    filePath: String(row.file_path),
    existedBefore: Number(row.existed_before) === 1,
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
  PRAGMA journal_mode = WAL;
  PRAGMA wal_autocheckpoint = 1000;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -12000;
  PRAGMA mmap_size = 33554432;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
`;

const PRODUCT_SQLITE_CORE_DDL_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    workspace_label TEXT NOT NULL DEFAULT '.osmat-workspace',
    workspace_path TEXT,
    agent_id TEXT NOT NULL DEFAULT 'osmat',
    strength_profile TEXT NOT NULL DEFAULT 'auto',
    effort TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    harness_mode TEXT NOT NULL DEFAULT 'auto',
    execution_plane TEXT NOT NULL DEFAULT 'hybrid-auto',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    parent_session_id TEXT,
    branched_from_entry_id TEXT,
    active_leaf_id TEXT,
    allowed_tools_json TEXT NOT NULL DEFAULT '[]',
    todos_json TEXT NOT NULL DEFAULT '[]',
    entry_count INTEGER NOT NULL DEFAULT 0,
    last_preview TEXT NOT NULL DEFAULT ''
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

  CREATE TABLE IF NOT EXISTS checkpoints (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    checkpoint_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    workspace_path TEXT,
    file_path TEXT NOT NULL,
    existed_before INTEGER NOT NULL DEFAULT 0,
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

  CREATE TABLE IF NOT EXISTS session_title_fts_map (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    fts_rowid INTEGER NOT NULL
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

export function initProductSqliteSchema(db: SqliteDatabaseLike): 'unicode61' | 'none' {
  db.exec(PRODUCT_SQLITE_PRAGMAS_SQL);
  const verRow = db.prepare('PRAGMA user_version').get();
  const userVer = Number(verRow?.user_version ?? 0);
  if (userVer >= 6) {
    return probeFtsTableAvailable(db) ? 'unicode61' : 'none';
  }

  if (userVer > 0 && userVer < 4) {
    try { db.exec('DROP TABLE IF EXISTS session_fts;'); } catch { /* ignore */ }
  }

  db.exec(PRODUCT_SQLITE_CORE_DDL_SQL);
  const sessionColumns = new Set(
    db.prepare('PRAGMA table_info(sessions)').all().map((column) => String(column.name)),
  );
  if (!sessionColumns.has('effort')) {
    db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
  }
  if (!sessionColumns.has('active_leaf_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN active_leaf_id TEXT');
  }
  if (!sessionColumns.has('allowed_tools_json')) {
    db.exec("ALTER TABLE sessions ADD COLUMN allowed_tools_json TEXT NOT NULL DEFAULT '[]'");
  }

  // Backfill active_leaf_id and allowed_tools_json from legacy kv_store['session_ext_map'] in one transaction.
  db.exec('BEGIN IMMEDIATE');
  try {
    const extRow = db.prepare("SELECT v FROM kv_store WHERE k = 'session_ext_map'").get();
    if (extRow && typeof extRow.v === 'string') {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(extRow.v);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const stBackfill = db.prepare(
          'UPDATE sessions SET active_leaf_id = ?, allowed_tools_json = ? WHERE session_id = ?',
        );
        for (const [sessionId, rawExt] of Object.entries(parsed as Record<string, unknown>)) {
          if (!rawExt || typeof rawExt !== 'object' || Array.isArray(rawExt)) continue;
          const rec = rawExt as { activeLeafId?: unknown; allowedTools?: unknown };
          const activeLeafVal =
            rec.activeLeafId === null
              ? ''
              : typeof rec.activeLeafId === 'string' && rec.activeLeafId.trim()
                ? rec.activeLeafId.trim()
                : null;
          const allowedToolsJson = Array.isArray(rec.allowedTools)
            ? encodeAllowedTools(rec.allowedTools)
            : '[]';
          stBackfill.run(activeLeafVal, allowedToolsJson, sessionId);
        }
      }
      db.prepare("DELETE FROM kv_store WHERE k = 'session_ext_map'").run();
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }

  let ftsMode: 'unicode61' | 'none' = 'none';
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, body, tokenize='unicode61');`);
    ftsMode = probeFtsTableAvailable(db) ? 'unicode61' : 'none';
  } catch {
    ftsMode = 'none';
  }
  db.exec('PRAGMA user_version = 6;');
  return ftsMode;
}

export interface LegacyJsonMigrationPayload {
  hasAnyLegacy: boolean;
  legacySessionsExists: boolean;
  sessions: PersistentChatSession[];
  checkpoints: FileCheckpointRecord[];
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
    sessions: loadPersistedSessions(dataDir),
    checkpoints: loadPersistedCheckpoints(dataDir, maxCheckpoints),
    settings: readJsonFileSafe<Record<string, unknown>>(join(dataDir, 'product-settings.json')),
    skills: readJsonFileSafe<SkillDocument[]>(join(dataDir, 'product-skills.json')),
  };
}

export function cleanupLegacySessionsFile(dataDir: string): void {
  const legacySessionsPath = join(dataDir, 'product-sessions.json');
  try {
    if (existsSync(legacySessionsPath)) rmSync(legacySessionsPath, { force: true });
  } catch { /* ignore */ }
}
