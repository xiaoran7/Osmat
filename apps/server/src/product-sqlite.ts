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
import { deriveBranchPreview, type FileCheckpointRecord, type PersistentChatSession, type SessionContextSummary, type SessionTreeEntry, type TodoChecklistItem } from '@osmat/protocol';
import { encodeGenerationParamsJson } from './generation-params-helpers.js';
import {
  isPoisonPillSqliteError,
  isTransientSqliteError,
  SqlitePermanentFlushError,
} from './product-sqlite-errors.js';
import {
  beginCorruptSqliteQuarantine,
  cleanupLegacySessionsFile,
  clearSqliteRecoveryPendingIfConfirmed,
  decodeBlob,
  encodeActiveLeafId,
  encodeAllowedTools,
  encodeBlob,
  hasPendingSqliteRecovery,
  initProductSqliteSchema,
  inspectLegacyJsonFiles,
  isCorruptSqliteError,
  LEGACY_JSON_SKIPPED,
  loadLegacyJsonMigrationData,
  quarantineCorruptSqliteFiles,
  rowToCheckpointMeta,
  rowToSessionMeta,
  sanitizeSqliteErrorMessage,
  tryLoadNodeSqlite,
  type SessionSummaryRow,
  type SqliteDatabaseLike,
  type SqliteStatementLike,
} from './product-sqlite-schema.js';
import {
  buildSearchSessionsFtsLikeSql,
  buildSearchSessionsLikeSql,
  createSessionFtsIndexWriter,
  SQL_SEARCH_SESSIONS_FTS,
  SQL_SEARCH_SESSIONS_FTS_PHRASES,
  type SessionFtsIndexWriter,
  type SessionSearchHit,
  type SessionSearchOptions,
} from './product-sqlite-search.js';
import { executeSqliteSessionSearch } from './product-sqlite-search-filtered.js';
import { hasSessionBranches, parseSessionEntryRows, readColdBranchPage, type SessionPageOptions } from './session-page-helpers.js';
import { clearCleanSqliteClose, closeSqliteWithWalTruncate, runStartupQuickCheckIfNeeded } from './sqlite-quick-check.js';

export {
  isCorruptSqliteError,
  isPoisonPillSqliteError,
  isTransientSqliteError,
  quarantineCorruptSqliteFiles,
  SqlitePermanentFlushError,
  tryLoadNodeSqlite,
  type SessionSearchHit,
  type SessionSearchOptions,
  type SessionSummaryRow,
};

const MAX_TRANSIENT_RETRIES = 8;
const MAX_TRANSIENT_BACKOFF_MS = 2000;

interface PendingSqliteOp {
  label: string;
  run: () => void;
}

export class ProductSqliteEngine {
  readonly dbPath: string;
  private db!: SqliteDatabaseLike;
  private closed = false;
  private ftsMode: 'trigram' | 'unicode61' | 'none' = 'none';
  private hasUnicodeLower = false;

  // Prepared statements (compiled once, reused O(1))
  private stUpsertSession!: SqliteStatementLike;
  private stDeleteSession!: SqliteStatementLike;
  private stDeleteCheckpointsBySession!: SqliteStatementLike;
  private stSelectSessionsAll!: SqliteStatementLike;
  private stSelectSessionsActive!: SqliteStatementLike;
  private stSelectSessionMeta!: SqliteStatementLike;
  private stSelectSessionEntries!: SqliteStatementLike;
  private stSelectSessionEntriesFromSeq!: SqliteStatementLike;
  private stSelectSessionEntriesTail!: SqliteStatementLike;
  private stSelectLatestEntryId!: SqliteStatementLike;
  private stUpsertEntry!: SqliteStatementLike;
  private stSelectEntryRowId!: SqliteStatementLike;
  private stSelectSessionEntryRowIds!: SqliteStatementLike;
  private stDeleteSessionEntries!: SqliteStatementLike;
  private stUpdateSessionStats!: SqliteStatementLike;
  private stUpdateSessionTodos!: SqliteStatementLike;
  private stUpdateSessionAllowedTools!: SqliteStatementLike;
  private ftsWriter: SessionFtsIndexWriter | null = null;
  private stSearchFts!: SqliteStatementLike;
  private stSearchFtsPhrases!: SqliteStatementLike;
  private stSearchFtsLike!: SqliteStatementLike;
  private stSearchFtsLikeExact!: SqliteStatementLike;
  private stSearchFtsLikeUnicode!: SqliteStatementLike;
  private stSearchLike!: SqliteStatementLike;
  private stSearchLikeUnicode!: SqliteStatementLike;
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
  private stDropPageSummary!: SqliteStatementLike;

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
        runStartupQuickCheckIfNeeded(this.db, this.dbPath, { recoveryPending });
        this.hasUnicodeLower = this.registerUnicodeLower();
        this.prepareStatements();
        this.migrateLegacyJsonIfNeeded(maxCheckpoints, skipLegacyMigration);
        if (recoveryPending) clearSqliteRecoveryPendingIfConfirmed(this.dbPath, this.db, this.stGetKv);
        return;
      } catch (err) {
        if (attempt === 0 && isCorruptSqliteError(err)) {
          const { backupPath } = beginCorruptSqliteQuarantine(this.dbPath, () => this.closeWithoutCheckpoint());
          this.closed = false;
          console.error(
            `[ProductSqliteEngine] Quarantined corrupt SQLite database to "${backupPath}" (${sanitizeSqliteErrorMessage(err)}); initializing clean database (skipping legacy JSON auto-import).`,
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

  private registerUnicodeLower(): boolean {
    if (typeof this.db.function !== 'function') return false;
    this.db.function('unicode_lower', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : '',
    );
    return true;
  }

  private prepareStatements(): void {
    this.stUpsertSession = this.db.prepare(`
      INSERT INTO sessions (
        session_id, title, pinned, archived, group_id, workspace_label, workspace_path,
        agent_id, assistant_id, assistant_instruction, strength_profile, effort, generation_params_json, model_id, harness_mode, permission_policy, execution_plane,
        created_at, updated_at, parent_session_id, branched_from_entry_id,
        active_leaf_id, allowed_tools_json,
        todos_json, entry_count, last_preview, has_branches
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title=excluded.title, pinned=excluded.pinned, archived=excluded.archived,
        group_id=excluded.group_id,
        workspace_label=excluded.workspace_label, workspace_path=excluded.workspace_path,
        agent_id=excluded.agent_id, assistant_id=excluded.assistant_id, assistant_instruction=excluded.assistant_instruction,
        strength_profile=excluded.strength_profile, effort=excluded.effort,
        generation_params_json=excluded.generation_params_json,
        model_id=excluded.model_id, harness_mode=excluded.harness_mode, permission_policy=excluded.permission_policy,
        execution_plane=excluded.execution_plane, updated_at=excluded.updated_at,
        active_leaf_id=excluded.active_leaf_id, allowed_tools_json=excluded.allowed_tools_json,
        todos_json=excluded.todos_json, entry_count=excluded.entry_count, last_preview=excluded.last_preview,
        has_branches=excluded.has_branches
    `);
    this.stDeleteSession = this.db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
    this.stDeleteCheckpointsBySession = this.db.prepare(`DELETE FROM checkpoints WHERE session_id = ?`);
    this.stSelectSessionsAll = this.db.prepare(`SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC`);
    this.stSelectSessionsActive = this.db.prepare(`SELECT * FROM sessions WHERE archived = 0 ORDER BY pinned DESC, updated_at DESC`);
    this.stSelectSessionMeta = this.db.prepare(`SELECT * FROM sessions WHERE session_id = ?`);
    this.stSelectSessionEntries = this.db.prepare(`SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC`);
    this.stSelectSessionEntriesFromSeq = this.db.prepare(`SELECT payload_json FROM session_entries WHERE session_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?`);
    this.stSelectSessionEntriesTail = this.db.prepare(`SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?`);
    this.stSelectLatestEntryId = this.db.prepare(`SELECT entry_id FROM session_entries WHERE session_id = ? ORDER BY seq DESC LIMIT 1`);
    this.stUpsertEntry = this.db.prepare(`
      INSERT INTO session_entries (session_id, entry_id, seq, kind, payload_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, entry_id) DO UPDATE SET
        seq=excluded.seq, kind=excluded.kind, payload_json=excluded.payload_json
    `);
    this.stSelectEntryRowId = this.db.prepare(`SELECT row_id FROM session_entries WHERE session_id = ? AND entry_id = ?`);
    this.stSelectSessionEntryRowIds = this.db.prepare(`SELECT row_id FROM session_entries WHERE session_id = ?`);
    this.stDeleteSessionEntries = this.db.prepare(`DELETE FROM session_entries WHERE session_id = ?`);
    this.stUpdateSessionStats = this.db.prepare(`UPDATE sessions SET updated_at = ?, entry_count = ?, last_preview = ?, todos_json = ?, active_leaf_id = ?, has_branches = ? WHERE session_id = ?`);
    this.stUpdateSessionTodos = this.db.prepare(`UPDATE sessions SET updated_at = ?, todos_json = ? WHERE session_id = ?`);
    this.stUpdateSessionAllowedTools = this.db.prepare(`UPDATE sessions SET allowed_tools_json = ?, updated_at = COALESCE(?, updated_at) WHERE session_id = ?`);

    const unicodeLowerFn = this.hasUnicodeLower ? 'unicode_lower' : 'lower';
    if (this.ftsMode !== 'none') {
      this.ftsWriter = createSessionFtsIndexWriter(this.db);
      this.stSearchFts = this.db.prepare(SQL_SEARCH_SESSIONS_FTS);
      this.stSearchFtsPhrases = this.db.prepare(SQL_SEARCH_SESSIONS_FTS_PHRASES);
      this.stSearchFtsLike = this.db.prepare(buildSearchSessionsFtsLikeSql('lower', { rawJsonPrefilter: true }));
      this.stSearchFtsLikeExact = this.db.prepare(buildSearchSessionsFtsLikeSql('lower', { rawJsonPrefilter: false }));
      this.stSearchFtsLikeUnicode = this.hasUnicodeLower
        ? this.db.prepare(buildSearchSessionsFtsLikeSql(unicodeLowerFn, { rawJsonPrefilter: false }))
        : this.stSearchFtsLikeExact;
    } else {
      this.ftsWriter = null;
    }
    this.stSearchLike = this.db.prepare(buildSearchSessionsLikeSql('lower'));
    this.stSearchLikeUnicode = this.hasUnicodeLower
      ? this.db.prepare(buildSearchSessionsLikeSql(unicodeLowerFn))
      : this.stSearchLike;

    this.stInsertCheckpoint = this.db.prepare(`
      INSERT OR REPLACE INTO checkpoints (
        checkpoint_id, session_id, workspace_path, turn_id, entry_id, file_path, existed_before, exists_after,
        additions, deletions, diff_patch, created_at, rolled_back, truncated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    this.stDropPageSummary = this.db.prepare(`DELETE FROM kv_store WHERE k = 'page_context_v1:' || ?`);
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

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleTransientRetry(err: unknown): void {
    if (this.closed || this.pendingOps.length === 0 || !isTransientSqliteError(err)) return;
    this.transientRetryCount += 1;
    if (this.transientRetryCount <= MAX_TRANSIENT_RETRIES) {
      const base = Math.max(25, this.debounceMs * 2);
      const backoffMs = Math.min(MAX_TRANSIENT_BACKOFF_MS, base * (2 ** (this.transientRetryCount - 1)));
      this.armFlushTimer(backoffMs);
    } else {
      console.error(
        `[ProductSqliteEngine] Stopped background flush retries after ${MAX_TRANSIENT_RETRIES} transient lock failures (${this.pendingOps.length} pending ops): ${sanitizeSqliteErrorMessage(err)}`,
      );
    }
  }

  private armFlushTimer(delayMs: number): void {
    if (this.closed || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flushSync();
      } catch {
        // flushSync() already re-arms transient retries when applicable.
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

  get hasPendingWrites(): boolean { return this.pendingOps.length > 0; }

  flushSync(): void {
    this.clearFlushTimer();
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
        this.scheduleTransientRetry(err);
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
          this.scheduleTransientRetry(opErr);
          throw opErr;
        }
        const error = sanitizeSqliteErrorMessage(opErr);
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
    if (this.ftsMode === 'none' || !this.ftsWriter) return;
    this.ftsWriter.clearSession(sessionId, this.stSelectSessionEntryRowIds.all(sessionId));
  }

  private upsertSessionTitleFts(sessionId: string, title: string): void {
    if (this.ftsMode === 'none' || !this.ftsWriter) return;
    this.ftsWriter.upsertTitle(sessionId, title);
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
      typeof s.groupId === 'string' && s.groupId.trim() ? s.groupId.trim() : null,
      s.workspaceLabel ?? '.osmat-workspace',
      s.workspacePath ?? null,
      s.agentId ?? 'osmat',
      typeof s.assistantId === 'string' && s.assistantId.trim() ? s.assistantId.trim() : null,
      typeof s.assistantInstruction === 'string' && s.assistantInstruction.trim() ? s.assistantInstruction : null,
      s.strengthProfile ?? 'auto',
      s.effort ?? '',
      encodeGenerationParamsJson(s.generationParams),
      s.modelId ?? '',
      s.harnessMode ?? 'auto',
      s.permissionPolicy ?? null,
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
      s.hasBranches === false ? 0 : 1,
    );
    return title;
  }

  private writeSessionFullSync(s: PersistentChatSession): void {
    const rawEntries = Array.isArray(s.entries)
      ? s.entries.filter((e): e is SessionTreeEntry => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
      : [];
    const dedupedById = new Map<string, SessionTreeEntry>();
    for (let i = 0; i < rawEntries.length; i += 1) {
      const e = rawEntries[i]!;
      const key = e.id ?? `entry_${i}`;
      if (dedupedById.has(key)) dedupedById.delete(key);
      dedupedById.set(key, e);
    }
    const entries = Array.from(dedupedById.values());
    const todos = Array.isArray(s.todos) ? s.todos : [];
    const preview = deriveBranchPreview(entries, s.activeLeafId);
    if (this.ftsMode !== 'none') this.clearSessionFtsByRowIds(s.sessionId);
    const title = this.runUpsertSession({ ...s, hasBranches: hasSessionBranches(entries) }, todos, entries.length, preview);
    this.stDropPageSummary.run(s.sessionId);
    this.stDeleteSessionEntries.run(s.sessionId);
    if (this.ftsMode !== 'none') this.upsertSessionTitleFts(s.sessionId, title);
    let seq = 0;
    for (const [entryId, e] of dedupedById) {
      const res = this.stUpsertEntry.run(s.sessionId, entryId, seq, e.kind ?? 'system', JSON.stringify(e));
      if (this.ftsMode !== 'none' && this.ftsWriter) {
        this.ftsWriter.upsertEntry(s.sessionId, undefined, res.lastInsertRowid, e.content ?? '');
      }
      seq += 1;
    }
  }

  private writeCheckpointSync(cp: FileCheckpointRecord & { blobCorrupt?: boolean }, maxCheckpoints: number): void {
    const isTruncated = (cp as { truncated?: boolean }).truncated === true ? 1 : 0;
    this.stInsertCheckpoint.run(
      cp.checkpointId,
      cp.sessionId ?? '',
      cp.workspacePath ?? null,
      cp.turnId ?? null,
      cp.entryId ?? null,
      cp.filePath ?? '',
      cp.existedBefore ? 1 : 0,
      cp.existsAfter === undefined ? null : Number(cp.existsAfter),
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
      console.warn(`[product-sqlite] Malformed kv_store JSON for key "${key}"; returning null`);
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

  getSessionEntries(sessionId: string, opts?: { offset?: number; limit?: number; tail?: boolean }): SessionTreeEntry[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const rows = opts && typeof opts.limit === 'number'
      ? (opts.tail
        ? this.stSelectSessionEntriesTail.all(sessionId, Math.max(1, opts.limit), Math.max(0, opts.offset ?? 0)).reverse()
        : this.stSelectSessionEntriesFromSeq.all(sessionId, Math.max(0, opts.offset ?? 0), Math.max(1, opts.limit)))
      : this.stSelectSessionEntries.all(sessionId);
    return parseSessionEntryRows(sessionId, rows);
  }

  loadPageSummary(meta: SessionSummaryRow): SessionContextSummary | undefined {
    const cached = this.getKvJson<{
      updatedAt: string; entryCount: number; activeLeafId?: string | null; summary: SessionContextSummary;
    }>(`page_context_v1:${meta.sessionId}`);
    if (cached?.updatedAt === meta.updatedAt && cached.entryCount === meta.entryCount && cached.activeLeafId === meta.activeLeafId) {
      return cached.summary;
    }
  }

  savePageSummary({ sessionId, updatedAt, entryCount, activeLeafId }: SessionSummaryRow, summary: SessionContextSummary): void {
    this.setKvJson(`page_context_v1:${sessionId}`, { updatedAt, entryCount, activeLeafId, summary });
  }

  getBranchPage(meta: SessionSummaryRow, opts: SessionPageOptions, summary?: SessionContextSummary) {
    this.flushBeforeRead();
    if (!this.closed) return readColdBranchPage(this.db, meta, opts, summary);
  }

  getLatestSessionEntryId(sessionId: string): string | undefined {
    this.flushBeforeRead();
    if (this.closed) return undefined;
    const row = this.stSelectLatestEntryId.get(sessionId);
    return typeof row?.entry_id === 'string' ? row.entry_id : undefined;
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
    stats: {
      updatedAt: string;
      entryCount: number;
      lastPreview: string;
      todos: TodoChecklistItem[];
      activeLeafId?: string | null;
      hasBranches?: boolean;
    },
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
    const hasBranchesFlag = stats.hasBranches === false ? 0 : 1;
    this.enqueue('appendEntries', () => {
      this.stDropPageSummary.run(sessionId);
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        const existingRow = this.ftsMode !== 'none' ? this.stSelectEntryRowId.get(sessionId, r.id) : undefined;
        const res = this.stUpsertEntry.run(sessionId, r.id, r.seq, r.kind, r.json);
        if (this.ftsMode !== 'none' && this.ftsWriter) {
          this.ftsWriter.upsertEntry(
            sessionId,
            existingRow?.row_id !== undefined ? Number(existingRow.row_id) : undefined,
            res.lastInsertRowid,
            r.content,
          );
        }
      }
      this.stUpdateSessionStats.run(stats.updatedAt, stats.entryCount, stats.lastPreview, todosJson, encodedActiveLeafId, hasBranchesFlag, sessionId);
    });
  }

  scheduleUpdateTodos(sessionId: string, updatedAt: string, todos: TodoChecklistItem[]): void {
    const todosJson = JSON.stringify(todos);
    this.enqueue('updateTodos', () => {
      this.stUpdateSessionTodos.run(updatedAt, todosJson, sessionId);
    });
  }

  scheduleUpdateAllowedTools(sessionId: string, allowedTools: readonly string[] | undefined, updatedAt?: string): void {
    const allowedToolsJson = encodeAllowedTools(allowedTools);
    this.enqueue('updateAllowedTools', () => {
      this.stUpdateSessionAllowedTools.run(allowedToolsJson, updatedAt ?? null, sessionId);
    });
  }

  scheduleDeleteSession(sessionId: string): void {
    this.enqueue('deleteSession', () => {
      this.stDropPageSummary.run(sessionId);
      this.clearSessionFtsByRowIds(sessionId);
      this.stDeleteCheckpointsBySession.run(sessionId);
      this.stDeleteSession.run(sessionId);
    });
  }

  searchSessions(query: string, limit = 20, offset = 0, options?: SessionSearchOptions): SessionSearchHit[] {
    this.flushBeforeRead();
    if (this.closed) return [];
    const clean = query.trim();
    if (!clean) return [];
    const capped = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(limit) ? limit : 20)));
    const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
    return executeSqliteSessionSearch(
      {
        db: this.db,
        ftsEnabled: this.ftsMode !== 'none',
        hasUnicodeLower: this.hasUnicodeLower,
        stSearchFts: this.stSearchFts,
        stSearchFtsPhrases: this.stSearchFtsPhrases,
        stSearchFtsLike: this.stSearchFtsLike,
        stSearchFtsLikeExact: this.stSearchFtsLikeExact,
        stSearchFtsLikeUnicode: this.stSearchFtsLikeUnicode,
        stSearchLike: this.stSearchLike,
        stSearchLikeUnicode: this.stSearchLikeUnicode,
      },
      clean,
      capped,
      safeOffset,
      options,
    );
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
    let flushOk = true;
    try {
      this.flushSync();
    } catch {
      flushOk = false;
    }
    this.closed = true;
    this.clearFlushTimer();
    closeSqliteWithWalTruncate(this.db, flushOk ? this.dbPath : undefined);
    if (!flushOk) clearCleanSqliteClose(this.dbPath);
  }

  /** Releases the handle without flushing or checkpointing, so a quarantined WAL keeps its original bytes. */
  closeWithoutCheckpoint(): void {
    this.closed = true;
    this.clearFlushTimer();
    try {
      this.db.close();
    } catch { /* ignore */ }
    clearCleanSqliteClose(this.dbPath);
  }
}
