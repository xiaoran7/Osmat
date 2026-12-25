/**
 * Osmat High-Performance Embedded SQLite Engine (`product-sqlite.ts`).
 * - Zero external dependencies: uses Node 22+/24+ built-in `node:sqlite` (`DatabaseSync`)
 * - WAL mode + `synchronous=NORMAL` + 32 MiB page cache + 128 MiB mmap + Prepared Statements
 * - O(1) incremental row inserts for `session_entries` (eliminates O(N^2) JSON file rewrite amplification)
 * - Separated `checkpoint_blobs` table with fast deflate compression (>4 KiB) so metadata queries never touch large file blobs
 * - FTS5 full-text search index (`unicode61` with safe LIKE fallback) for sub-millisecond cross-session search
 * - Resilient write-behind batching (restores pending writes on transient `SQLITE_BUSY` / I/O errors)
 * Author: Tanner
 */
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deriveBranchPreview, type FileCheckpointRecord, type PersistentChatSession, type SessionTreeEntry, type TodoChecklistItem } from '@osmat/protocol';
import {
  beginCorruptSqliteQuarantine,
  buildFtsMatchQuery,
  cleanupLegacySessionsFile,
  clearSqliteRecoveryPendingIfConfirmed,
  decodeBlob,
  encodeActiveLeafId,
  encodeAllowedTools,
  encodeBlob,
  escapeLikePattern,
  extractEntryContent,
  extractRawSnippet,
  hasPendingSqliteRecovery,
  initProductSqliteSchema,
  inspectLegacyJsonFiles,
  isCorruptSqliteError,
  LEGACY_JSON_SKIPPED,
  loadLegacyJsonMigrationData,
  quarantineCorruptSqliteFiles,
  requiresLikeFallback,
  rowToCheckpointMeta,
  rowToSessionMeta,
  tokenizeForFts,
  tryLoadNodeSqlite,
  type SessionSearchHit,
  type SessionSummaryRow,
  type SqliteDatabaseLike,
  type SqliteStatementLike,
} from './product-sqlite-schema.js';

export { isCorruptSqliteError, quarantineCorruptSqliteFiles, tryLoadNodeSqlite, type SessionSearchHit, type SessionSummaryRow };

const SQLITE_BUSY_CODE = 5;
const SQLITE_LOCKED_CODE = 6;
const SQLITE_POISON_BASE_CODES = new Set([18, 19, 20, 25]); // TOOBIG, CONSTRAINT, MISMATCH, RANGE
const MAX_TRANSIENT_RETRIES = 8;
const MAX_TRANSIENT_BACKOFF_MS = 2000;
const TRANSIENT_LOCK_RE = /SQLITE_BUSY|SQLITE_LOCKED|database(?: table| schema)? is locked|database is busy/i;
const POISON_PILL_RE = /SQLITE_CONSTRAINT|SQLITE_MISMATCH|SQLITE_TOOBIG|SQLITE_RANGE|constraint failed|datatype mismatch|string or blob too big/i;

export class SqlitePermanentFlushError extends Error {
  readonly quarantined: readonly { label: string; error: string }[];

  constructor(message: string, quarantined: readonly { label: string; error: string }[]) {
    super(message);
    this.name = 'SqlitePermanentFlushError';
    this.quarantined = quarantined;
  }
}

interface PendingSqliteOp {
  label: string;
  run: () => void;
}

function matchSqliteError(err: unknown, codes: readonly number[] | Set<number>, pattern: RegExp): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && pattern.test(err);
  }
  const e = err as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown };
  if (typeof e.errcode === 'number') {
    const base = e.errcode & 0xff;
    if (codes instanceof Set ? codes.has(base) : codes.includes(base)) return true;
  }
  return (
    (typeof e.errstr === 'string' && pattern.test(e.errstr)) ||
    (typeof e.code === 'string' && pattern.test(e.code)) ||
    (typeof e.message === 'string' && pattern.test(e.message))
  );
}

export function isTransientSqliteError(err: unknown): boolean {
  return matchSqliteError(err, [SQLITE_BUSY_CODE, SQLITE_LOCKED_CODE], TRANSIENT_LOCK_RE);
}

export function isPoisonPillSqliteError(err: unknown): boolean {
  return matchSqliteError(err, SQLITE_POISON_BASE_CODES, POISON_PILL_RE);
}

function sanitizeErrorMessage(err: unknown): string {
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

export class ProductSqliteEngine {
  readonly dbPath: string;
  private db!: SqliteDatabaseLike;
  private closed = false;
  private ftsMode: 'trigram' | 'unicode61' | 'none' = 'none';

  // Prepared statements (compiled once, reused O(1))
  private stUpsertSession!: SqliteStatementLike;
  private stDeleteSession!: SqliteStatementLike;
  private stSelectSessionsAll!: SqliteStatementLike;
  private stSelectSessionsActive!: SqliteStatementLike;
  private stSelectSessionMeta!: SqliteStatementLike;
  private stSelectSessionEntries!: SqliteStatementLike;
  private stSelectSessionEntriesPage!: SqliteStatementLike;
  private stUpsertEntry!: SqliteStatementLike;
  private stSelectEntryRowId!: SqliteStatementLike;
  private stSelectSessionEntryRowIds!: SqliteStatementLike;
  private stDeleteSessionEntries!: SqliteStatementLike;
  private stUpdateSessionStats!: SqliteStatementLike;
  private stUpdateSessionTodos!: SqliteStatementLike;
  private stUpdateSessionAllowedTools!: SqliteStatementLike;
  private stDeleteFtsByRowId!: SqliteStatementLike;
  private stInsertFtsWithRowId!: SqliteStatementLike;
  private stInsertFtsTitle!: SqliteStatementLike;
  private stSelectFtsTitle!: SqliteStatementLike;
  private stSelectFtsTitleByRowId!: SqliteStatementLike;
  private stDeleteFtsTitleMap!: SqliteStatementLike;
  private stAllocFtsTitleSeq!: SqliteStatementLike;
  private stSearchFts!: SqliteStatementLike;
  private stSearchLike!: SqliteStatementLike;
  private stInsertCheckpoint!: SqliteStatementLike;
  private stUpsertCheckpointBlob!: SqliteStatementLike;
  private stSelectCheckpointsAll!: SqliteStatementLike;
  private stSelectCheckpointsBySession!: SqliteStatementLike;
  private stSelectCheckpointById!: SqliteStatementLike;
  private stSelectCheckpointBlob!: SqliteStatementLike;
  private stMarkCheckpointRolledBack!: SqliteStatementLike;
  private stPruneCheckpoints!: SqliteStatementLike;
  private stGetKv!: SqliteStatementLike;
  private stSetKv!: SqliteStatementLike;

  // Coalesced async batcher for write-behind durability
  private readonly pendingOps: PendingSqliteOp[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;
  private transientRetryCount = 0;

  constructor(readonly dataDir: string, options?: { debounceMs?: number; maxCheckpoints?: number; skipLegacyMigration?: boolean }) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dbPath = join(dataDir, 'osmat-product.db');
    this.debounceMs = Math.max(0, options?.debounceMs ?? 15);
    const maxCheckpoints = options?.maxCheckpoints ?? 100;
    let recoveryPending = hasPendingSqliteRecovery(this.dbPath);
    let skipLegacyMigration = options?.skipLegacyMigration === true || recoveryPending;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this.db = new sqlite.DatabaseSync(this.dbPath);
        try {
          chmodSync(this.dbPath, 0o600);
        } catch { /* ignore on platforms without POSIX chmod */ }
        this.initSchema();
        this.prepareStatements();
        this.migrateLegacyJsonIfNeeded(maxCheckpoints, skipLegacyMigration);
        if (recoveryPending) clearSqliteRecoveryPendingIfConfirmed(this.dbPath, this.db, this.stGetKv);
        return;
      } catch (err) {
        if (attempt === 0 && isCorruptSqliteError(err)) {
          const { backupPath } = beginCorruptSqliteQuarantine(this.dbPath, () => this.closeWithoutCheckpoint());
          this.closed = false;
          console.error(
            `[ProductSqliteEngine] Quarantined corrupt SQLite database to "${backupPath}" (${sanitizeErrorMessage(err)}); initializing clean database (skipping legacy JSON auto-import).`,
          );
          recoveryPending = true;
          skipLegacyMigration = true;
          continue;
        }
        this.closeWithoutCheckpoint();
        throw err;
      }
    }
  }

  private initSchema(): void {
    this.ftsMode = initProductSqliteSchema(this.db);
  }

  private prepareStatements(): void {
    this.stUpsertSession = this.db.prepare(`
      INSERT INTO sessions (
        session_id, title, pinned, archived, workspace_label, workspace_path,
        agent_id, strength_profile, effort, model_id, harness_mode, execution_plane,
        created_at, updated_at, parent_session_id, branched_from_entry_id,
        active_leaf_id, allowed_tools_json,
        todos_json, entry_count, last_preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title=excluded.title, pinned=excluded.pinned, archived=excluded.archived,
        workspace_label=excluded.workspace_label, workspace_path=excluded.workspace_path,
        agent_id=excluded.agent_id, strength_profile=excluded.strength_profile, effort=excluded.effort,
        model_id=excluded.model_id, harness_mode=excluded.harness_mode,
        execution_plane=excluded.execution_plane, updated_at=excluded.updated_at,
        active_leaf_id=excluded.active_leaf_id, allowed_tools_json=excluded.allowed_tools_json,
        todos_json=excluded.todos_json, entry_count=excluded.entry_count, last_preview=excluded.last_preview
    `);
    this.stDeleteSession = this.db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
    this.stSelectSessionsAll = this.db.prepare(`SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC`);
    this.stSelectSessionsActive = this.db.prepare(`SELECT * FROM sessions WHERE archived = 0 ORDER BY pinned DESC, updated_at DESC`);
    this.stSelectSessionMeta = this.db.prepare(`SELECT * FROM sessions WHERE session_id = ?`);
    this.stSelectSessionEntries = this.db.prepare(`SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC`);
    this.stSelectSessionEntriesPage = this.db.prepare(`SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?`);
    this.stUpsertEntry = this.db.prepare(`
      INSERT INTO session_entries (session_id, entry_id, seq, kind, payload_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, entry_id) DO UPDATE SET
        seq=excluded.seq, kind=excluded.kind, payload_json=excluded.payload_json
    `);
    this.stSelectEntryRowId = this.db.prepare(`SELECT row_id FROM session_entries WHERE session_id = ? AND entry_id = ?`);
    this.stSelectSessionEntryRowIds = this.db.prepare(`SELECT row_id FROM session_entries WHERE session_id = ?`);
    this.stDeleteSessionEntries = this.db.prepare(`DELETE FROM session_entries WHERE session_id = ?`);
    this.stUpdateSessionStats = this.db.prepare(`UPDATE sessions SET updated_at = ?, entry_count = ?, last_preview = ?, todos_json = ?, active_leaf_id = ? WHERE session_id = ?`);
    this.stUpdateSessionTodos = this.db.prepare(`UPDATE sessions SET updated_at = ?, todos_json = ? WHERE session_id = ?`);
    this.stUpdateSessionAllowedTools = this.db.prepare(`UPDATE sessions SET allowed_tools_json = ? WHERE session_id = ?`);

    if (this.ftsMode !== 'none') {
      this.stDeleteFtsByRowId = this.db.prepare(`DELETE FROM session_fts WHERE rowid = ?`);
      this.stInsertFtsWithRowId = this.db.prepare(`INSERT INTO session_fts (rowid, session_id, entry_id, body) VALUES (?, ?, ?, ?)`);
      this.stInsertFtsTitle = this.db.prepare(`INSERT OR REPLACE INTO session_title_fts_map (session_id, fts_rowid) VALUES (?, ?)`);
      this.stSelectFtsTitle = this.db.prepare(`SELECT fts_rowid FROM session_title_fts_map WHERE session_id = ?`);
      this.stSelectFtsTitleByRowId = this.db.prepare(`SELECT 1 FROM session_title_fts_map WHERE fts_rowid = ?`);
      this.stDeleteFtsTitleMap = this.db.prepare(`DELETE FROM session_title_fts_map WHERE session_id = ?`);
      this.stAllocFtsTitleSeq = this.db.prepare(`INSERT INTO session_title_fts_seq DEFAULT VALUES`);
      this.stSearchFts = this.db.prepare(`
        SELECT f.session_id, f.entry_id, s.title, s.updated_at, e.payload_json
        FROM session_fts f
        JOIN sessions s ON s.session_id = f.session_id
        LEFT JOIN session_entries e ON f.entry_id != '__title__' AND e.row_id = f.rowid
        WHERE session_fts MATCH ?
        GROUP BY f.session_id
        ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
        LIMIT ? OFFSET ?
      `);
    }
    this.stSearchLike = this.db.prepare(`
      SELECT
        s.session_id,
        s.title,
        s.updated_at,
        s.last_preview,
        m.entry_id AS matched_entry_id,
        m.matched_content
      FROM sessions s
      LEFT JOIN (
        SELECT
          e.session_id,
          e.entry_id,
          json_extract(e.payload_json, '$.content') AS matched_content,
          ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC) AS rn
        FROM session_entries e
        WHERE lower(coalesce(json_extract(e.payload_json, '$.content'), '')) LIKE ? ESCAPE '\\'
      ) m ON m.session_id = s.session_id AND m.rn = 1
      WHERE lower(s.title) LIKE ? ESCAPE '\\'
         OR lower(s.last_preview) LIKE ? ESCAPE '\\'
         OR m.session_id IS NOT NULL
      ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
      LIMIT ? OFFSET ?
    `);

    this.stInsertCheckpoint = this.db.prepare(`
      INSERT OR REPLACE INTO checkpoints (
        checkpoint_id, session_id, workspace_path, file_path, existed_before,
        additions, deletions, diff_patch, created_at, rolled_back, truncated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stUpsertCheckpointBlob = this.db.prepare(`
      INSERT OR REPLACE INTO checkpoint_blobs (
        checkpoint_id, before_content, before_compressed, after_content, after_compressed
      ) VALUES (?, ?, ?, ?, ?)
    `);
    this.stSelectCheckpointsAll = this.db.prepare(`SELECT * FROM checkpoints ORDER BY seq DESC`);
    this.stSelectCheckpointsBySession = this.db.prepare(`SELECT * FROM checkpoints WHERE session_id = ? ORDER BY seq DESC`);
    this.stSelectCheckpointById = this.db.prepare(`SELECT * FROM checkpoints WHERE checkpoint_id = ?`);
    this.stSelectCheckpointBlob = this.db.prepare(`SELECT before_content, before_compressed, after_content, after_compressed FROM checkpoint_blobs WHERE checkpoint_id = ?`);
    this.stMarkCheckpointRolledBack = this.db.prepare(`UPDATE checkpoints SET rolled_back = 1 WHERE checkpoint_id = ?`);
    this.stPruneCheckpoints = this.db.prepare(`
      DELETE FROM checkpoints WHERE seq NOT IN (
        SELECT seq FROM checkpoints ORDER BY seq DESC LIMIT ?
      )
    `);
    this.stGetKv = this.db.prepare(`SELECT v FROM kv_store WHERE k = ?`);
    this.stSetKv = this.db.prepare(`INSERT OR REPLACE INTO kv_store (k, v) VALUES (?, ?)`);
  }

  private migrateLegacyJsonIfNeeded(maxCheckpoints: number, skipLegacyMigration = false): void {
    const migrated = this.stGetKv.get('legacy_json_migrated');
    if (migrated) {
      if (migrated.v !== LEGACY_JSON_SKIPPED) cleanupLegacySessionsFile(this.dataDir);
      return;
    }
    if (skipLegacyMigration) {
      // The legacy files may never have been imported, so later boots must not delete them.
      this.stSetKv.run('legacy_json_migrated', LEGACY_JSON_SKIPPED);
      return;
    }
    const { hasAnyLegacy } = inspectLegacyJsonFiles(this.dataDir);
    if (!hasAnyLegacy) {
      this.stSetKv.run('legacy_json_migrated', '1');
      return;
    }

    const legacy = loadLegacyJsonMigrationData(this.dataDir, maxCheckpoints);
    this.runInTransaction(() => {
      if (legacy.settings) this.stSetKv.run('settings', JSON.stringify(legacy.settings));
      if (Array.isArray(legacy.skills)) this.stSetKv.run('skills', JSON.stringify(legacy.skills));
      for (const s of legacy.sessions) {
        const entries = Array.isArray(s.entries) ? s.entries : [];
        const todos = Array.isArray(s.todos) ? s.todos : [];
        this.writeSessionFullSync({ ...s, entries, todos });
      }
      for (const cp of legacy.checkpoints) {
        this.writeCheckpointSync(cp, maxCheckpoints);
      }
      this.stSetKv.run('legacy_json_migrated', '1');
    });

    cleanupLegacySessionsFile(this.dataDir);
  }

  private runInTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  private armFlushTimer(delayMs: number): void {
    if (this.closed || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flushSync();
      } catch (err) {
        if (!this.closed && this.pendingOps.length > 0 && isTransientSqliteError(err)) {
          this.transientRetryCount += 1;
          if (this.transientRetryCount <= MAX_TRANSIENT_RETRIES) {
            const base = Math.max(25, this.debounceMs * 2);
            const backoffMs = Math.min(MAX_TRANSIENT_BACKOFF_MS, base * (2 ** (this.transientRetryCount - 1)));
            this.armFlushTimer(backoffMs);
          } else {
            console.error(
              `[ProductSqliteEngine] Stopped background flush retries after ${MAX_TRANSIENT_RETRIES} transient lock failures (${this.pendingOps.length} pending ops): ${sanitizeErrorMessage(err)}`,
            );
          }
        }
      }
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private enqueue(label: string, run: () => void): void {
    if (this.closed) return;
    if (this.transientRetryCount > MAX_TRANSIENT_RETRIES) {
      this.transientRetryCount = 0;
    }
    this.pendingOps.push({ label, run });
    this.armFlushTimer(this.debounceMs);
  }

  flushSync(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.closed || this.pendingOps.length === 0) return;
    const batch = this.pendingOps.splice(0, this.pendingOps.length);
    try {
      this.runInTransaction(() => {
        for (let i = 0; i < batch.length; i += 1) batch[i]!.run();
      });
      this.transientRetryCount = 0;
      return;
    } catch (err) {
      if (!isPoisonPillSqliteError(err)) {
        this.pendingOps.unshift(...batch);
        throw err;
      }
    }

    const quarantined: Array<{ label: string; error: string }> = [];
    for (let i = 0; i < batch.length; i += 1) {
      const op = batch[i]!;
      try {
        this.runInTransaction(() => {
          op.run();
        });
        this.transientRetryCount = 0;
      } catch (opErr) {
        if (!isPoisonPillSqliteError(opErr)) {
          this.pendingOps.unshift(...batch.slice(i));
          throw opErr;
        }
        const error = sanitizeErrorMessage(opErr);
        quarantined.push({ label: op.label, error });
        console.error(`[ProductSqliteEngine] Quarantined poison-pill write "${op.label}": ${error}`);
      }
    }
    if (quarantined.length > 0) {
      const summary = quarantined.map((q) => `${q.label}: ${q.error}`).join('; ');
      throw new SqlitePermanentFlushError(
        `ProductSqliteEngine quarantined ${quarantined.length} permanently failing write(s): ${summary}`,
        quarantined,
      );
    }
  }

  private flushBeforeRead(): void {
    try {
      this.flushSync();
    } catch (err) {
      if (err instanceof SqlitePermanentFlushError) return;
      throw err;
    }
  }

  private clearSessionFtsByRowIds(sessionId: string): void {
    if (this.ftsMode === 'none') return;
    const titleRow = this.stSelectFtsTitle.get(sessionId);
    if (titleRow && titleRow.fts_rowid !== undefined) {
      this.stDeleteFtsByRowId.run(titleRow.fts_rowid);
    }
    const entryRows = this.stSelectSessionEntryRowIds.all(sessionId);
    for (let i = 0; i < entryRows.length; i += 1) {
      this.stDeleteFtsByRowId.run(entryRows[i]!.row_id);
    }
  }

  private upsertSessionTitleFts(sessionId: string, title: string): void {
    if (this.ftsMode === 'none') return;
    const prev = this.stSelectFtsTitle.get(sessionId);
    if (prev && prev.fts_rowid !== undefined) {
      const existingRowId = Number(prev.fts_rowid);
      this.stDeleteFtsByRowId.run(existingRowId);
      if (title) {
        this.stInsertFtsWithRowId.run(existingRowId, sessionId, '__title__', tokenizeForFts(title));
      } else {
        this.stDeleteFtsTitleMap.run(sessionId);
      }
      return;
    }
    if (title) {
      // Negative monotonic rowid space reserved for session titles so it never collides with positive entry row_ids or other titles
      let titleRowId: number;
      do {
        const seqRes = this.stAllocFtsTitleSeq.run();
        titleRowId = -Number(seqRes.lastInsertRowid);
      } while (this.stSelectFtsTitleByRowId.get(titleRowId) !== undefined);
      this.stInsertFtsWithRowId.run(titleRowId, sessionId, '__title__', tokenizeForFts(title));
      this.stInsertFtsTitle.run(sessionId, titleRowId);
    }
  }

  private runUpsertSession(
    s: Partial<SessionSummaryRow> & { sessionId: string },
    todos: TodoChecklistItem[],
    entryCount: number,
    lastPreview: string,
  ): string {
    const title = s.title ?? '新建对话';
    this.stUpsertSession.run(
      s.sessionId,
      title,
      s.pinned ? 1 : 0,
      s.archived ? 1 : 0,
      s.workspaceLabel ?? '.osmat-workspace',
      s.workspacePath ?? null,
      s.agentId ?? 'osmat',
      s.strengthProfile ?? 'auto',
      s.effort ?? '',
      s.modelId ?? '',
      s.harnessMode ?? 'auto',
      s.executionPlane ?? 'hybrid-auto',
      s.createdAt ?? '',
      s.updatedAt ?? '',
      s.parentSessionId ?? null,
      s.branchedFromEntryId ?? null,
      encodeActiveLeafId(s.activeLeafId),
      encodeAllowedTools(s.allowedTools),
      JSON.stringify(todos),
      entryCount,
      lastPreview,
    );
    return title;
  }

  private writeSessionFullSync(s: PersistentChatSession): void {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const todos = Array.isArray(s.todos) ? s.todos : [];
    const preview = deriveBranchPreview(entries, s.activeLeafId);
    if (this.ftsMode !== 'none') this.clearSessionFtsByRowIds(s.sessionId);
    const title = this.runUpsertSession(s, todos, entries.length, preview);
    this.stDeleteSessionEntries.run(s.sessionId);
    if (this.ftsMode !== 'none') this.upsertSessionTitleFts(s.sessionId, title);
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      const entryId = e.id ?? `entry_${i}`;
      const entryKind = e.kind ?? 'system';
      const res = this.stUpsertEntry.run(s.sessionId, entryId, i, entryKind, JSON.stringify(e));
      if (this.ftsMode !== 'none' && e.content && res.lastInsertRowid !== undefined) {
        this.stInsertFtsWithRowId.run(Number(res.lastInsertRowid), s.sessionId, entryId, tokenizeForFts(e.content));
      }
    }
  }

  private writeCheckpointSync(cp: FileCheckpointRecord & { blobCorrupt?: boolean }, maxCheckpoints: number): void {
    const isTruncated = (cp as { truncated?: boolean }).truncated === true ? 1 : 0;
    this.stInsertCheckpoint.run(
      cp.checkpointId,
      cp.sessionId ?? '',
      cp.workspacePath ?? null,
      cp.filePath ?? '',
      cp.existedBefore ? 1 : 0,
      cp.additions ?? 0,
      cp.deletions ?? 0,
      cp.diffPatch ?? '',
      cp.createdAt ?? '',
      cp.rolledBack ? 1 : 0,
      isTruncated,
    );
    if (!cp.blobCorrupt) {
      const bEnc = encodeBlob(cp.beforeContent ?? '');
      const aEnc = encodeBlob(cp.afterContent ?? '');
      this.stUpsertCheckpointBlob.run(cp.checkpointId, bEnc.data, bEnc.compressed, aEnc.data, aEnc.compressed);
    }
    this.stPruneCheckpoints.run(maxCheckpoints);
  }

  // ---- Public read APIs (flush pending writes first only if needed, keeping memory+DB coherent) ----

  getKvJson<T>(key: string): T | null {
    this.flushBeforeRead();
    if (this.closed) return null;
    const row = this.stGetKv.get(key);
    if (!row || typeof row.v !== 'string') return null;
    try {
      return JSON.parse(row.v) as T;
    } catch {
      return null;
    }
  }

  setKvJson(key: string, value: unknown): void {
    const serialized = JSON.stringify(value);
    this.enqueue('setKvJson', () => {
      this.stSetKv.run(key, serialized);
    });
  }

  listSessionMeta(includeArchived: boolean): SessionSummaryRow[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const rows = includeArchived ? this.stSelectSessionsAll.all() : this.stSelectSessionsActive.all();
    return rows.map(rowToSessionMeta);
  }

  getSessionMeta(sessionId: string): SessionSummaryRow | undefined {
    this.flushBeforeRead();
    if (this.closed) return undefined;
    const row = this.stSelectSessionMeta.get(sessionId);
    return row ? rowToSessionMeta(row) : undefined;
  }

  getSessionEntries(sessionId: string, opts?: { offset?: number; limit?: number }): SessionTreeEntry[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const rows = opts && typeof opts.limit === 'number'
      ? this.stSelectSessionEntriesPage.all(sessionId, Math.max(1, opts.limit), Math.max(0, opts.offset ?? 0))
      : this.stSelectSessionEntries.all(sessionId);
    const out: SessionTreeEntry[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      out[i] = JSON.parse(String(rows[i]!.payload_json)) as SessionTreeEntry;
    }
    return out;
  }

  scheduleCreateSession(session: PersistentChatSession): void {
    const snapshot: PersistentChatSession = {
      ...session,
      entries: [...session.entries],
      todos: [...session.todos],
      ...(session.allowedTools ? { allowedTools: [...session.allowedTools] } : {}),
    };
    this.enqueue('createSession', () => this.writeSessionFullSync(snapshot));
  }

  scheduleUpdateSessionMeta(meta: SessionSummaryRow): void {
    const todos = Array.isArray(meta.todos) ? [...meta.todos] : [];
    const snap: SessionSummaryRow = {
      ...meta,
      todos,
      ...(meta.allowedTools ? { allowedTools: [...meta.allowedTools] } : {}),
    };
    this.enqueue('upsertSession', () => {
      const title = this.runUpsertSession(snap, snap.todos, snap.entryCount ?? 0, snap.lastPreview ?? '');
      if (this.ftsMode !== 'none') {
        this.upsertSessionTitleFts(snap.sessionId, title);
      }
    });
  }

  /** O(k) incremental write: only inserts/updates the k newly arrived entries with O(1) FTS5 rowid maintenance! */
  scheduleAppendEntries(
    sessionId: string,
    deltaEntries: Array<{ seq: number; entry: SessionTreeEntry }>,
    stats: { updatedAt: string; entryCount: number; lastPreview: string; todos: TodoChecklistItem[]; activeLeafId?: string | null },
  ): void {
    const rows = deltaEntries.map(({ seq, entry }) => ({
      seq,
      id: entry.id,
      kind: entry.kind,
      content: entry.content ?? '',
      json: JSON.stringify(entry),
    }));
    const todosJson = JSON.stringify(stats.todos);
    const encodedActiveLeafId = encodeActiveLeafId(stats.activeLeafId);
    this.enqueue('appendEntries', () => {
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        const existingRow = this.ftsMode !== 'none' ? this.stSelectEntryRowId.get(sessionId, r.id) : undefined;
        const res = this.stUpsertEntry.run(sessionId, r.id, r.seq, r.kind, r.json);
        if (this.ftsMode !== 'none') {
          if (existingRow && existingRow.row_id !== undefined) {
            this.stDeleteFtsByRowId.run(Number(existingRow.row_id));
            if (r.content) this.stInsertFtsWithRowId.run(Number(existingRow.row_id), sessionId, r.id, tokenizeForFts(r.content));
          } else if (r.content && res.lastInsertRowid !== undefined) {
            this.stInsertFtsWithRowId.run(Number(res.lastInsertRowid), sessionId, r.id, tokenizeForFts(r.content));
          }
        }
      }
      this.stUpdateSessionStats.run(stats.updatedAt, stats.entryCount, stats.lastPreview, todosJson, encodedActiveLeafId, sessionId);
    });
  }

  scheduleUpdateTodos(sessionId: string, updatedAt: string, todos: TodoChecklistItem[]): void {
    const todosJson = JSON.stringify(todos);
    this.enqueue('updateTodos', () => {
      this.stUpdateSessionTodos.run(updatedAt, todosJson, sessionId);
    });
  }

  scheduleUpdateAllowedTools(sessionId: string, allowedTools: readonly string[] | undefined): void {
    const allowedToolsJson = encodeAllowedTools(allowedTools);
    this.enqueue('updateAllowedTools', () => {
      this.stUpdateSessionAllowedTools.run(allowedToolsJson, sessionId);
    });
  }

  scheduleDeleteSession(sessionId: string): void {
    this.enqueue('deleteSession', () => {
      this.clearSessionFtsByRowIds(sessionId);
      this.stDeleteSession.run(sessionId);
    });
  }

  searchSessions(query: string, limit = 20, offset = 0): SessionSearchHit[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const clean = query.trim();
    if (!clean) return [];
    const capped = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(limit) ? limit : 20)));
    const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));

    if (this.ftsMode !== 'none' && !requiresLikeFallback(clean)) {
      const ftsQuery = buildFtsMatchQuery(clean);
      if (ftsQuery) {
        try {
          const rows = this.stSearchFts.all(ftsQuery, capped, safeOffset);
          return rows.map((r) => {
            const title = String(r.title ?? '');
            const isTitleHit = typeof r.entry_id !== 'string' || !r.entry_id || r.entry_id === '__title__';
            const rawText = isTitleHit ? title : extractEntryContent(r.payload_json) || title;
            return {
              sessionId: String(r.session_id),
              title,
              updatedAt: String(r.updated_at ?? ''),
              ...(!isTitleHit ? { entryId: String(r.entry_id) } : {}),
              snippet: extractRawSnippet(rawText, clean, 180),
            };
          });
        } catch { /* fallback to LIKE */ }
      }
    }

    const likePattern = `%${escapeLikePattern(clean.toLowerCase())}%`;
    const lowerClean = clean.toLowerCase();
    return this.stSearchLike.all(likePattern, likePattern, likePattern, capped, safeOffset).map((r) => {
      const title = String(r.title ?? '');
      const preview = String(r.last_preview ?? '');
      const matchedEntryId = typeof r.matched_entry_id === 'string' && r.matched_entry_id ? r.matched_entry_id : undefined;
      const matchedContent = typeof r.matched_content === 'string' ? r.matched_content : '';
      const rawText = matchedEntryId && matchedContent
        ? matchedContent
        : title.toLowerCase().includes(lowerClean)
          ? title
          : preview || title;
      return {
        sessionId: String(r.session_id),
        title,
        updatedAt: String(r.updated_at ?? ''),
        ...(matchedEntryId ? { entryId: matchedEntryId } : {}),
        snippet: extractRawSnippet(rawText, clean, 180),
      };
    });
  }

  scheduleAddCheckpoint(cp: FileCheckpointRecord, maxCheckpoints: number): void {
    const snap = { ...cp };
    this.enqueue('addCheckpoint', () => this.writeCheckpointSync(snap, maxCheckpoints));
  }

  scheduleMarkCheckpointRolledBack(checkpointId: string): void {
    this.enqueue('markCheckpointRolledBack', () => {
      this.stMarkCheckpointRolledBack.run(checkpointId);
    });
  }

  listCheckpointsMeta(sessionId?: string): FileCheckpointRecord[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const rows = sessionId?.trim()
      ? this.stSelectCheckpointsBySession.all(sessionId.trim())
      : this.stSelectCheckpointsAll.all();
    return rows.map(rowToCheckpointMeta);
  }

  getCheckpointWithBlobs(checkpointId: string): FileCheckpointRecord | undefined {
    this.flushBeforeRead();
    if (this.closed) return undefined;
    const row = this.stSelectCheckpointById.get(checkpointId.trim());
    if (!row) return undefined;
    const base = rowToCheckpointMeta(row);
    const blob = this.stSelectCheckpointBlob.get(base.checkpointId);
    if (!blob) {
      if (Number(row.truncated) === 1) return base;
      throw new Error(
        `Missing checkpoint blob row for "${base.checkpointId}" in "${this.dbPath}"; workspace restore aborted.`,
      );
    }
    base.beforeContent = decodeBlob(blob.before_content, Number(blob.before_compressed ?? 0), this.dbPath);
    base.afterContent = decodeBlob(blob.after_content, Number(blob.after_compressed ?? 0), this.dbPath);
    return base;
  }

  checkpointExists(checkpointId: string): boolean {
    this.flushBeforeRead();
    if (this.closed) return false;
    return this.stSelectCheckpointById.get(checkpointId.trim()) !== undefined;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flushSync();
    } catch { /* ignore on shutdown */ }
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch { /* ignore */ }
    try {
      this.db.close();
    } catch { /* ignore */ }
  }

  /** Releases the handle without flushing or checkpointing, so a quarantined WAL keeps its original bytes. */
  closeWithoutCheckpoint(): void {
    this.closed = true;
    try {
      this.db.close();
    } catch { /* ignore */ }
  }
}
