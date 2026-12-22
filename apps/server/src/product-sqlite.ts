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
import type { FileCheckpointRecord, PersistentChatSession, SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import {
  buildFtsMatchQuery,
  cleanupLegacySessionsFile,
  decodeBlob,
  derivePreview,
  encodeBlob,
  initProductSqliteSchema,
  inspectLegacyJsonFiles,
  loadLegacyJsonMigrationData,
  rowToCheckpointMeta,
  rowToSessionMeta,
  tokenizeForFts,
  tryLoadNodeSqlite,
  type SessionSearchHit,
  type SessionSummaryRow,
  type SqliteDatabaseLike,
  type SqliteStatementLike,
} from './product-sqlite-schema.js';

export { tryLoadNodeSqlite, type SessionSearchHit, type SessionSummaryRow };

export interface ParkedApprovalSqliteRow {
  approvalId: string;
  parkId: string;
  runId: string;
  sessionId: string;
  toolCallId: string;
  status: 'parked' | 'resumed' | 'expired';
  ticketJson: string;
  descriptorJson: string;
  createdAt: string;
  updatedAt: string;
}

export class ProductSqliteEngine {
  readonly dbPath: string;
  private db: SqliteDatabaseLike;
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
  private stDeleteFtsByRowId!: SqliteStatementLike;
  private stInsertFtsWithRowId!: SqliteStatementLike;
  private stInsertFtsTitle!: SqliteStatementLike;
  private stDeleteFtsTitle!: SqliteStatementLike;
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
  private stUpsertParkedApproval!: SqliteStatementLike;
  private stSelectParkedApprovalById!: SqliteStatementLike;
  private stSelectParkedApprovalsByStatus!: SqliteStatementLike;
  private stSelectParkedApprovalsBySessionStatus!: SqliteStatementLike;
  private stTransitionParkedApprovalStatus!: SqliteStatementLike;
  private stExpireParkedApprovalsBySession!: SqliteStatementLike;
  private stExpireParkedApprovalsByRun!: SqliteStatementLike;

  // Coalesced async batcher for write-behind durability
  private readonly pendingOps: Array<() => void> = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;

  constructor(readonly dataDir: string, options?: { debounceMs?: number; maxCheckpoints?: number }) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dbPath = join(dataDir, 'osmat-product.db');
    this.debounceMs = Math.max(0, options?.debounceMs ?? 15);
    this.db = new sqlite.DatabaseSync(this.dbPath);
    try {
      chmodSync(this.dbPath, 0o600);
    } catch { /* ignore on platforms without POSIX chmod */ }
    try {
      this.initSchema();
      this.prepareStatements();
      this.migrateLegacyJsonIfNeeded(options?.maxCheckpoints ?? 100);
    } catch (err) {
      this.closed = true;
      try {
        this.db.close();
      } catch { /* ignore */ }
      throw err;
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
        todos_json, entry_count, last_preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title=excluded.title, pinned=excluded.pinned, archived=excluded.archived,
        workspace_label=excluded.workspace_label, workspace_path=excluded.workspace_path,
        agent_id=excluded.agent_id, strength_profile=excluded.strength_profile, effort=excluded.effort,
        model_id=excluded.model_id, harness_mode=excluded.harness_mode,
        execution_plane=excluded.execution_plane, updated_at=excluded.updated_at,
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
    this.stUpdateSessionStats = this.db.prepare(`UPDATE sessions SET updated_at = ?, entry_count = ?, last_preview = ?, todos_json = ? WHERE session_id = ?`);
    this.stUpdateSessionTodos = this.db.prepare(`UPDATE sessions SET updated_at = ?, todos_json = ? WHERE session_id = ?`);

    if (this.ftsMode !== 'none') {
      this.stDeleteFtsByRowId = this.db.prepare(`DELETE FROM session_fts WHERE rowid = ?`);
      this.stInsertFtsWithRowId = this.db.prepare(`INSERT INTO session_fts (rowid, session_id, entry_id, body) VALUES (?, ?, ?, ?)`);
      this.stInsertFtsTitle = this.db.prepare(`INSERT OR REPLACE INTO session_title_fts_map (session_id, fts_rowid) VALUES (?, ?)`);
      this.stDeleteFtsTitle = this.db.prepare(`SELECT fts_rowid FROM session_title_fts_map WHERE session_id = ?`);
      this.stSearchFts = this.db.prepare(`
        SELECT f.session_id, f.entry_id, s.title, s.updated_at,
               substr(f.body, 1, 180) AS snippet
        FROM session_fts f
        JOIN sessions s ON s.session_id = f.session_id
        WHERE session_fts MATCH ?
        GROUP BY f.session_id
        ORDER BY s.pinned DESC, s.updated_at DESC
        LIMIT ?
      `);
    }
    this.stSearchLike = this.db.prepare(`
      SELECT s.session_id, '' AS entry_id, s.title, s.updated_at, s.last_preview AS snippet
      FROM sessions s
      WHERE lower(s.title) LIKE ? OR lower(s.last_preview) LIKE ?
      ORDER BY s.pinned DESC, s.updated_at DESC
      LIMIT ?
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
    this.stUpsertParkedApproval = this.db.prepare(`
      INSERT INTO parked_approvals (
        approval_id, park_id, run_id, session_id, tool_call_id,
        status, ticket_json, descriptor_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(approval_id) DO UPDATE SET
        status=excluded.status, ticket_json=excluded.ticket_json,
        descriptor_json=excluded.descriptor_json, updated_at=excluded.updated_at
    `);
    this.stSelectParkedApprovalById = this.db.prepare(`
      SELECT * FROM parked_approvals
      WHERE approval_id = ? OR tool_call_id = ?
      ORDER BY created_at DESC LIMIT 1
    `);
    this.stSelectParkedApprovalsByStatus = this.db.prepare(`
      SELECT * FROM parked_approvals WHERE status = ? ORDER BY created_at ASC
    `);
    this.stSelectParkedApprovalsBySessionStatus = this.db.prepare(`
      SELECT * FROM parked_approvals WHERE session_id = ? AND status = ? ORDER BY created_at ASC
    `);
    this.stTransitionParkedApprovalStatus = this.db.prepare(`
      UPDATE parked_approvals
      SET status = ?, ticket_json = ?, updated_at = ?
      WHERE approval_id = ? AND status = ?
    `);
    this.stExpireParkedApprovalsBySession = this.db.prepare(`
      UPDATE parked_approvals SET status = 'expired', updated_at = ?
      WHERE session_id = ? AND status = 'parked'
    `);
    this.stExpireParkedApprovalsByRun = this.db.prepare(`
      UPDATE parked_approvals SET status = 'expired', updated_at = ?
      WHERE run_id = ? AND status = 'parked'
    `);
  }

  private migrateLegacyJsonIfNeeded(maxCheckpoints: number): void {
    const migrated = this.stGetKv.get('legacy_json_migrated');
    const { hasAnyLegacy, legacySessionsExists } = inspectLegacyJsonFiles(this.dataDir);
    if (migrated && !legacySessionsExists) return;
    if (!hasAnyLegacy) {
      this.stSetKv.run('legacy_json_migrated', '1');
      return;
    }

    const legacy = loadLegacyJsonMigrationData(this.dataDir, maxCheckpoints);
    this.runInTransaction(() => {
      if (legacy.settings) this.stSetKv.run('settings', JSON.stringify(legacy.settings));
      if (Array.isArray(legacy.skills)) this.stSetKv.run('skills', JSON.stringify(legacy.skills));
      const extMap: Record<string, { activeLeafId?: string | null; allowedTools?: string[] }> = {};
      for (const s of legacy.sessions) {
        const entries = Array.isArray(s.entries) ? s.entries : [];
        const todos = Array.isArray(s.todos) ? s.todos : [];
        this.writeSessionFullSync({ ...s, entries, todos });
        const ext: { activeLeafId?: string | null; allowedTools?: string[] } = {};
        if (s.activeLeafId !== undefined) ext.activeLeafId = s.activeLeafId;
        if (Array.isArray(s.allowedTools) && s.allowedTools.length > 0) ext.allowedTools = [...s.allowedTools];
        if (ext.activeLeafId !== undefined || ext.allowedTools) extMap[s.sessionId] = ext;
      }
      if (Object.keys(extMap).length > 0) {
        this.stSetKv.run('session_ext_map', JSON.stringify(extMap));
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
      } catch {
        // Pending batch was restored by flushSync(); schedule backoff retry without crashing Node.
        if (!this.closed && this.pendingOps.length > 0) {
          this.armFlushTimer(Math.max(25, this.debounceMs * 2));
        }
      }
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private enqueue(op: () => void): void {
    if (this.closed) return;
    this.pendingOps.push(op);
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
        for (let i = 0; i < batch.length; i += 1) batch[i]!();
      });
    } catch (err) {
      this.pendingOps.unshift(...batch);
      throw err;
    }
  }

  private clearSessionFtsByRowIds(sessionId: string): void {
    if (this.ftsMode === 'none') return;
    const titleRow = this.stDeleteFtsTitle.get(sessionId);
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
    const prev = this.stDeleteFtsTitle.get(sessionId);
    if (prev && prev.fts_rowid !== undefined) {
      this.stDeleteFtsByRowId.run(prev.fts_rowid);
    }
    if (title) {
      // Negative rowid space reserved for session titles so it never collides with positive AUTOINCREMENT entry row_ids
      let hash = 0;
      for (let i = 0; i < sessionId.length; i += 1) hash = ((hash << 5) - hash + sessionId.charCodeAt(i)) | 0;
      const titleRowId = -((Math.abs(hash) % 2_000_000_000) + 1);
      this.stDeleteFtsByRowId.run(titleRowId);
      this.stInsertFtsWithRowId.run(titleRowId, sessionId, '__title__', tokenizeForFts(title));
      this.stInsertFtsTitle.run(sessionId, titleRowId);
    }
  }

  private writeSessionFullSync(s: PersistentChatSession): void {
    const preview = derivePreview(s.entries);
    if (this.ftsMode !== 'none') this.clearSessionFtsByRowIds(s.sessionId);
    this.stUpsertSession.run(
      s.sessionId, s.title, s.pinned ? 1 : 0, s.archived ? 1 : 0,
      s.workspaceLabel, s.workspacePath ?? null,
      s.agentId ?? 'osmat', s.strengthProfile ?? 'auto', s.effort ?? '',
      s.modelId, s.harnessMode, s.executionPlane,
      s.createdAt, s.updatedAt,
      s.parentSessionId ?? null, s.branchedFromEntryId ?? null,
      JSON.stringify(s.todos), s.entries.length, preview,
    );
    this.stDeleteSessionEntries.run(s.sessionId);
    if (this.ftsMode !== 'none') this.upsertSessionTitleFts(s.sessionId, s.title);
    for (let i = 0; i < s.entries.length; i += 1) {
      const e = s.entries[i]!;
      const res = this.stUpsertEntry.run(s.sessionId, e.id, i, e.kind, JSON.stringify(e));
      if (this.ftsMode !== 'none' && e.content && res.lastInsertRowid !== undefined) {
        this.stInsertFtsWithRowId.run(Number(res.lastInsertRowid), s.sessionId, e.id, tokenizeForFts(e.content));
      }
    }
  }

  private writeCheckpointSync(cp: FileCheckpointRecord, maxCheckpoints: number): void {
    const isTruncated = (cp as { truncated?: boolean }).truncated === true ? 1 : 0;
    this.stInsertCheckpoint.run(
      cp.checkpointId, cp.sessionId, cp.workspacePath ?? null, cp.filePath,
      cp.existedBefore ? 1 : 0, cp.additions, cp.deletions, cp.diffPatch,
      cp.createdAt, cp.rolledBack ? 1 : 0, isTruncated,
    );
    const bEnc = encodeBlob(cp.beforeContent ?? '');
    const aEnc = encodeBlob(cp.afterContent ?? '');
    this.stUpsertCheckpointBlob.run(cp.checkpointId, bEnc.data, bEnc.compressed, aEnc.data, aEnc.compressed);
    this.stPruneCheckpoints.run(maxCheckpoints);
  }

  // ---- Public read APIs (flush pending writes first only if needed, keeping memory+DB coherent) ----

  getKvJson<T>(key: string): T | null {
    this.flushSync();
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
    this.enqueue(() => {
      this.stSetKv.run(key, serialized);
    });
  }

  listSessionMeta(includeArchived: boolean): SessionSummaryRow[] {
    this.flushSync();
    if (this.closed) return [];
    const rows = includeArchived ? this.stSelectSessionsAll.all() : this.stSelectSessionsActive.all();
    return rows.map(rowToSessionMeta);
  }

  getSessionMeta(sessionId: string): SessionSummaryRow | undefined {
    this.flushSync();
    if (this.closed) return undefined;
    const row = this.stSelectSessionMeta.get(sessionId);
    return row ? rowToSessionMeta(row) : undefined;
  }

  getSessionEntries(sessionId: string, opts?: { offset?: number; limit?: number }): SessionTreeEntry[] {
    this.flushSync();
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
    };
    this.enqueue(() => this.writeSessionFullSync(snapshot));
  }

  scheduleUpdateSessionMeta(meta: SessionSummaryRow): void {
    const snap = { ...meta, todos: [...meta.todos] };
    this.enqueue(() => {
      this.stUpsertSession.run(
        snap.sessionId, snap.title, snap.pinned ? 1 : 0, snap.archived ? 1 : 0,
        snap.workspaceLabel, snap.workspacePath ?? null,
        snap.agentId, snap.strengthProfile ?? 'auto', snap.effort ?? '',
        snap.modelId, snap.harnessMode, snap.executionPlane,
        snap.createdAt, snap.updatedAt,
        snap.parentSessionId ?? null, snap.branchedFromEntryId ?? null,
        JSON.stringify(snap.todos), snap.entryCount, snap.lastPreview,
      );
      if (this.ftsMode !== 'none') {
        this.upsertSessionTitleFts(snap.sessionId, snap.title);
      }
    });
  }

  /** O(k) incremental write: only inserts/updates the k newly arrived entries with O(1) FTS5 rowid maintenance! */
  scheduleAppendEntries(
    sessionId: string,
    deltaEntries: Array<{ seq: number; entry: SessionTreeEntry }>,
    stats: { updatedAt: string; entryCount: number; lastPreview: string; todos: TodoChecklistItem[] },
  ): void {
    const rows = deltaEntries.map(({ seq, entry }) => ({
      seq,
      id: entry.id,
      kind: entry.kind,
      content: entry.content ?? '',
      json: JSON.stringify(entry),
    }));
    const todosJson = JSON.stringify(stats.todos);
    this.enqueue(() => {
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
      this.stUpdateSessionStats.run(stats.updatedAt, stats.entryCount, stats.lastPreview, todosJson, sessionId);
    });
  }

  scheduleUpdateTodos(sessionId: string, updatedAt: string, todos: TodoChecklistItem[]): void {
    const todosJson = JSON.stringify(todos);
    this.enqueue(() => {
      this.stUpdateSessionTodos.run(updatedAt, todosJson, sessionId);
    });
  }

  scheduleDeleteSession(sessionId: string): void {
    this.enqueue(() => {
      this.clearSessionFtsByRowIds(sessionId);
      this.stDeleteSession.run(sessionId);
    });
  }

  searchSessions(query: string, limit = 20): SessionSearchHit[] {
    this.flushSync();
    if (this.closed) return [];
    const clean = query.trim();
    if (!clean) return [];
    const capped = Math.max(1, Math.min(100, limit));

    if (this.ftsMode !== 'none') {
      const ftsQuery = buildFtsMatchQuery(clean);
      if (ftsQuery) {
        try {
          const rows = this.stSearchFts.all(ftsQuery, capped);
          if (rows.length > 0) {
            return rows.map((r) => ({
              sessionId: String(r.session_id),
              title: String(r.title ?? ''),
              updatedAt: String(r.updated_at ?? ''),
              ...(typeof r.entry_id === 'string' && r.entry_id !== '__title__' ? { entryId: r.entry_id } : {}),
              snippet: String(r.snippet ?? ''),
            }));
          }
        } catch { /* fallback to LIKE */ }
      }
    }

    const likePattern = `%${clean.toLowerCase()}%`;
    return this.stSearchLike.all(likePattern, likePattern, capped).map((r) => ({
      sessionId: String(r.session_id),
      title: String(r.title ?? ''),
      updatedAt: String(r.updated_at ?? ''),
      snippet: String(r.snippet ?? ''),
    }));
  }

  scheduleAddCheckpoint(cp: FileCheckpointRecord, maxCheckpoints: number): void {
    const snap = { ...cp };
    this.enqueue(() => this.writeCheckpointSync(snap, maxCheckpoints));
  }

  scheduleMarkCheckpointRolledBack(checkpointId: string): void {
    this.enqueue(() => {
      this.stMarkCheckpointRolledBack.run(checkpointId);
    });
  }

  listCheckpointsMeta(sessionId?: string): FileCheckpointRecord[] {
    this.flushSync();
    if (this.closed) return [];
    const rows = sessionId?.trim()
      ? this.stSelectCheckpointsBySession.all(sessionId.trim())
      : this.stSelectCheckpointsAll.all();
    return rows.map(rowToCheckpointMeta);
  }

  getCheckpointWithBlobs(checkpointId: string): FileCheckpointRecord | undefined {
    this.flushSync();
    if (this.closed) return undefined;
    const row = this.stSelectCheckpointById.get(checkpointId.trim());
    if (!row) return undefined;
    const base = rowToCheckpointMeta(row);
    const blob = this.stSelectCheckpointBlob.get(base.checkpointId);
    if (blob) {
      base.beforeContent = decodeBlob(blob.before_content, Number(blob.before_compressed ?? 0));
      base.afterContent = decodeBlob(blob.after_content, Number(blob.after_compressed ?? 0));
    }
    return base;
  }

  checkpointExists(checkpointId: string): boolean {
    this.flushSync();
    if (this.closed) return false;
    return this.stSelectCheckpointById.get(checkpointId.trim()) !== undefined;
  }

  private rowToParkedApproval(row: Record<string, unknown>): ParkedApprovalSqliteRow {
    const rawStatus = String(row.status ?? 'parked');
    const status: ParkedApprovalSqliteRow['status'] =
      rawStatus === 'resumed' || rawStatus === 'expired' ? rawStatus : 'parked';
    return {
      approvalId: String(row.approval_id),
      parkId: String(row.park_id),
      runId: String(row.run_id),
      sessionId: String(row.session_id),
      toolCallId: String(row.tool_call_id),
      status,
      ticketJson: String(row.ticket_json ?? '{}'),
      descriptorJson: String(row.descriptor_json ?? '{}'),
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    };
  }

  upsertParkedApprovalSync(row: ParkedApprovalSqliteRow): void {
    if (this.closed) return;
    this.flushSync();
    this.runInTransaction(() => {
      this.stUpsertParkedApproval.run(
        row.approvalId, row.parkId, row.runId, row.sessionId, row.toolCallId,
        row.status, row.ticketJson, row.descriptorJson, row.createdAt, row.updatedAt,
      );
    });
  }

  getParkedApprovalByIdOrToolCall(id: string): ParkedApprovalSqliteRow | undefined {
    if (this.closed) return undefined;
    this.flushSync();
    const clean = id.trim();
    const row = this.stSelectParkedApprovalById.get(clean, clean);
    return row ? this.rowToParkedApproval(row) : undefined;
  }

  listParkedApprovalsByStatus(
    status: ParkedApprovalSqliteRow['status'],
    sessionId?: string,
  ): ParkedApprovalSqliteRow[] {
    if (this.closed) return [];
    this.flushSync();
    const cleanSid = sessionId?.trim();
    const rows = cleanSid
      ? this.stSelectParkedApprovalsBySessionStatus.all(cleanSid, status)
      : this.stSelectParkedApprovalsByStatus.all(status);
    return rows.map((r) => this.rowToParkedApproval(r));
  }

  transitionParkedApprovalStatusSync(
    approvalId: string,
    fromStatus: ParkedApprovalSqliteRow['status'],
    toStatus: ParkedApprovalSqliteRow['status'],
    ticketJson: string,
    updatedAt: string,
  ): boolean {
    if (this.closed) return false;
    this.flushSync();
    let changed = false;
    this.runInTransaction(() => {
      const res = this.stTransitionParkedApprovalStatus.run(toStatus, ticketJson, updatedAt, approvalId.trim(), fromStatus);
      changed = Number(res.changes ?? 0) === 1;
    });
    return changed;
  }

  expireParkedApprovalsForSessionSync(sessionId: string, updatedAt: string): number {
    if (this.closed) return 0;
    this.flushSync();
    let count = 0;
    this.runInTransaction(() => {
      const res = this.stExpireParkedApprovalsBySession.run(updatedAt, sessionId.trim());
      count = Number(res.changes ?? 0);
    });
    return count;
  }

  expireParkedApprovalsForRunSync(runId: string, updatedAt: string): number {
    if (this.closed) return 0;
    this.flushSync();
    let count = 0;
    this.runInTransaction(() => {
      const res = this.stExpireParkedApprovalsByRun.run(updatedAt, runId.trim());
      count = Number(res.changes ?? 0);
    });
    return count;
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
}
