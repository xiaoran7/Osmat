/**
 * Embedded SQLite ACP Session Store (`acp-session-store.ts`).
 * - Backed by Node 22+ built-in `node:sqlite` (`DatabaseSync`) via `openSqliteWithCorruptRecovery`
 * - WAL mode with `synchronous = NORMAL` and `0o600` file permissions where supported
 * - Stores session metadata separately from append-only `acp_session_entries` and
 *   `acp_session_history` rows so `agenthub/discover` reads metadata without deserializing
 *   full histories and each turn writes only new rows in a single transaction
 * Author: Tanner
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  HarnessMode,
  LiveAgentLoopResult,
  ResolvedHarnessMode,
  SessionTreeEntry,
  WireProtocol,
  WireTokenUsage,
} from '@osmat/protocol';
import { bootstrapScopedAgentContext } from './context-bootstrap.js';
import { appendLoopEntriesToAcpHistory, OSMAT_SESSION_PREFIX } from './acp-session-helpers.js';
import type { AcpSessionState } from './acp-server.js';
import {
  closeSqliteWithWalTruncate,
  openSqliteWithCorruptRecovery,
  tryLoadNodeSqlite,
  type SqliteDatabaseLike,
  type SqliteStatementLike,
} from './product-sqlite-schema.js';

export type AcpUpdateKind =
  | 'agent_thought_chunk'
  | 'tool_call'
  | 'tool_call_update'
  | 'agent_message_chunk'
  | 'usage_update';

export type AcpHistoryKind = 'thinking' | 'message' | 'tool';

export interface AcpHistoryItem {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  kind: AcpHistoryKind | 'user_message' | AcpUpdateKind;
  text?: string;
  content: string;
  timestamp: string;
  label?: string;
  toolName?: string;
  toolCallId?: string;
  status?: string;
  harnessMode?: ResolvedHarnessMode;
  modelId?: string;
}

export interface AcpSessionMetadata {
  sessionId: string;
  cwd: string;
  title: string;
  modelId: string;
  harnessMode: HarnessMode;
  cancelled: boolean;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
  historyCount: number;
}

export interface AcpPersistedSession extends AcpSessionMetadata {
  entries: SessionTreeEntry[];
  history: AcpHistoryItem[];
}

export interface AcpCommitTurnInput {
  sessionId: string;
  title: string;
  modelId: string;
  harnessMode: HarnessMode;
  cancelled: boolean;
  updatedAt: string;
  lastAccessedAt: string;
  historyCount: number;
  entrySeqStart: number;
  newEntries: SessionTreeEntry[];
  historySeqStart: number;
  newHistoryItems: AcpHistoryItem[];
}

const ACP_SESSION_DDL_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS acp_sessions (
    session_id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    title TEXT NOT NULL,
    model_id TEXT NOT NULL,
    harness_mode TEXT NOT NULL,
    cancelled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_accessed_at TEXT NOT NULL,
    history_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_acp_sessions_updated ON acp_sessions(updated_at DESC);

  CREATE TABLE IF NOT EXISTS acp_session_entries (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    entry_id TEXT NOT NULL,
    entry_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES acp_sessions(session_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS acp_session_history (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    item_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES acp_sessions(session_id) ON DELETE CASCADE
  );
`;

function rowToMetadata(row: Record<string, unknown>): AcpSessionMetadata {
  return {
    sessionId: String(row.session_id ?? ''),
    cwd: String(row.cwd ?? ''),
    title: String(row.title ?? 'Osmat ACP Session'),
    modelId: String(row.model_id ?? ''),
    harnessMode: String(row.harness_mode ?? 'auto') as HarnessMode,
    cancelled: Number(row.cancelled ?? 0) !== 0,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    lastAccessedAt: String(row.last_accessed_at ?? row.updated_at ?? ''),
    historyCount: Number(row.history_count ?? 0),
  };
}

function parseStoredJsonObject<T>(
  raw: unknown,
  table: 'acp_session_entries' | 'acp_session_history',
  sessionId: string,
  seq: unknown,
): T {
  if (typeof raw !== 'string') {
    throw new Error(`Corrupt ACP SQLite row in ${table} (sessionId=${sessionId}, seq=${String(seq)}): expected JSON string`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Corrupt ACP SQLite row in ${table} (sessionId=${sessionId}, seq=${String(seq)}): invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Corrupt ACP SQLite row in ${table} (sessionId=${sessionId}, seq=${String(seq)}): expected JSON object`);
  }
  return parsed as T;
}

export interface AcpTurnPreSnapshot {
  prevTitle: string;
  prevModelId: string;
  prevCancelled: boolean;
  prevUpdatedAt: string;
  priorEntryCount: number;
  priorHistoryCount: number;
  nextTitle: string;
  requestedModelId: string;
}

export function toAcpSessionMetadata(
  session: Pick<AcpSessionState, 'sessionId' | 'cwd' | 'title' | 'modelId' | 'harnessMode' | 'cancelled' | 'createdAt' | 'updatedAt' | 'history'>,
  lastAccessedAt = session.updatedAt,
): AcpSessionMetadata {
  return {
    sessionId: session.sessionId,
    cwd: session.cwd,
    title: session.title,
    modelId: session.modelId,
    harnessMode: session.harnessMode,
    cancelled: session.cancelled,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastAccessedAt,
    historyCount: session.history.length,
  };
}

export function hydratePersistedAcpSession(
  persisted: AcpPersistedSession,
  osmatHomeDir: string,
): AcpSessionState {
  const scopedContext = bootstrapScopedAgentContext({
    osmatHomeDir,
    workspaceDir: persisted.cwd,
  });
  return {
    sessionId: persisted.sessionId,
    cwd: persisted.cwd,
    title: persisted.title,
    modelId: persisted.modelId,
    harnessMode: persisted.harnessMode,
    cancelled: persisted.cancelled,
    createdAt: persisted.createdAt,
    updatedAt: persisted.updatedAt,
    history: persisted.history,
    entries: persisted.entries,
    memoryStore: scopedContext.memoryStore,
    skillsRegistry: scopedContext.skillsRegistry,
    context: scopedContext,
  };
}

export function formatDiscoverSessionRow(
  s: Pick<AcpSessionMetadata, 'sessionId' | 'title' | 'cwd' | 'modelId' | 'cancelled' | 'createdAt' | 'updatedAt'> & {
    historyCount?: number;
    history?: AcpHistoryItem[];
  },
): Record<string, unknown> {
  return {
    sessionId: s.sessionId,
    session_id: s.sessionId,
    title: s.title,
    cwd: s.cwd,
    modelId: s.modelId,
    cancelled: s.cancelled,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    historyCount: s.historyCount ?? s.history?.length ?? 0,
  };
}

function restoreAcpTurn(session: AcpSessionState, snap: AcpTurnPreSnapshot): void {
  session.title = snap.prevTitle;
  session.modelId = snap.prevModelId;
  session.cancelled = snap.prevCancelled;
  session.updatedAt = snap.prevUpdatedAt;
  session.entries.length = snap.priorEntryCount;
  session.history.length = snap.priorHistoryCount;
}

function hasAcpTurnOutput(entries: SessionTreeEntry[]): boolean {
  return entries.some(
    (entry) => entry.kind === 'assistant' || entry.kind === 'tool_call' || entry.kind === 'tool_result',
  );
}

export function settleCompletedAcpTurn(params: {
  session: AcpSessionState;
  store: AcpSessionStore | null;
  snap: AcpTurnPreSnapshot;
  loopEntries: SessionTreeEntry[];
  resolvedMode: ResolvedHarnessMode;
  fallbackModelId: string;
  wasCancelled: boolean;
  partial?: SessionTreeEntry;
  settledAt: string;
}): boolean {
  const { session, store, snap, loopEntries, resolvedMode, fallbackModelId, wasCancelled, partial, settledAt } = params;
  const rawNewEntries = loopEntries.length > snap.priorEntryCount
    ? loopEntries.slice(snap.priorEntryCount)
    : session.entries.slice(snap.priorEntryCount);
  if (wasCancelled && !partial && !hasAcpTurnOutput(rawNewEntries)) {
    restoreAcpTurn(session, snap);
    session.cancelled = true;
    session.updatedAt = settledAt;
    store?.updateSessionStatus(session.sessionId, {
      cancelled: true,
      updatedAt: settledAt,
      lastAccessedAt: settledAt,
    });
    return false;
  }
  if (loopEntries.length > snap.priorEntryCount) {
    session.entries = loopEntries;
  }
  const newEntries = session.entries.slice(snap.priorEntryCount);
  if (partial) {
    const partialEntry = {
      ...partial, parentId: session.entries.at(-1)?.id ?? null,
      title: wasCancelled ? 'Cancelled Partial Assistant Reply' : 'Partial Assistant Reply',
    };
    session.entries = [...session.entries, partialEntry];
    newEntries.push(partialEntry);
  }
  if (!newEntries.length) session.history.length = snap.priorHistoryCount;
  if (newEntries.length > 0) {
    session.title = snap.nextTitle;
    session.modelId = snap.requestedModelId;
    appendLoopEntriesToAcpHistory({
      history: session.history,
      entries: newEntries,
      resolvedMode,
      fallbackModelId,
    });
    session.updatedAt = settledAt;
    try {
      store?.commitTurn({
        sessionId: session.sessionId,
        title: session.title,
        modelId: session.modelId,
        harnessMode: session.harnessMode,
        cancelled: wasCancelled,
        updatedAt: settledAt,
        lastAccessedAt: settledAt,
        historyCount: session.history.length,
        entrySeqStart: snap.priorEntryCount,
        newEntries,
        historySeqStart: snap.priorHistoryCount,
        newHistoryItems: session.history.slice(snap.priorHistoryCount),
      });
    } catch (error) {
      restoreAcpTurn(session, snap);
      throw error;
    }
    return true;
  }
  if (wasCancelled) {
    session.updatedAt = settledAt;
    store?.updateSessionStatus(session.sessionId, {
      cancelled: true,
      updatedAt: settledAt,
      lastAccessedAt: settledAt,
    });
  } else {
    session.cancelled = snap.prevCancelled;
  }
  return false;
}

function selectPreservedRecoveryEntries(entries: SessionTreeEntry[]): SessionTreeEntry[] {
  const kept: SessionTreeEntry[] = [];
  const skippedIds = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (i === 0 || entry.kind === 'compaction' || entry.kind === 'system_delta' || entry.kind === 'context_edit') {
      const parentId = entry.parentId && skippedIds.has(entry.parentId) ? (kept.at(-1)?.id ?? null) : entry.parentId;
      kept.push(parentId === entry.parentId ? entry : { ...entry, parentId });
    } else {
      skippedIds.add(entry.id);
    }
  }
  return kept;
}

export function recoverCaughtAcpTurn(params: {
  session: AcpSessionState;
  store: AcpSessionStore | null;
  snap: AcpTurnPreSnapshot;
  entries: SessionTreeEntry[];
  resolvedMode: ResolvedHarnessMode;
  modelId: string;
  wasCancelled: boolean;
  partial?: SessionTreeEntry;
  caughtAt: string;
}): void {
  const { session, store, snap, entries, resolvedMode, modelId, wasCancelled, partial, caughtAt } = params;
  const completedTurn = entries.some(entry => entry.kind === 'assistant' || entry.kind === 'tool_result');
  const hasCompaction = entries.some(entry => entry.kind === 'compaction' || entry.kind === 'context_edit');
  if (partial || completedTurn || hasCompaction) {
    const completed = completedTurn ? entries : selectPreservedRecoveryEntries(entries);
    session.cancelled = wasCancelled;
    session.history.length = snap.priorHistoryCount + 1;
    settleCompletedAcpTurn({
      session, store, snap, resolvedMode, fallbackModelId: modelId, wasCancelled, partial, settledAt: caughtAt,
      loopEntries: [...session.entries.slice(0, snap.priorEntryCount), ...completed],
    });
    return;
  }
  restoreAcpTurn(session, snap);
  if (wasCancelled) {
    session.cancelled = true;
    session.updatedAt = caughtAt;
    store?.updateSessionStatus(session.sessionId, {
      cancelled: true,
      updatedAt: caughtAt,
      lastAccessedAt: caughtAt,
    });
  }
}

export class AcpSessionStore {
  readonly dbPath: string;
  private readonly db: SqliteDatabaseLike;
  private readonly stmtInsertSession: SqliteStatementLike;
  private readonly stmtListSessions: SqliteStatementLike;
  private readonly stmtGetSession: SqliteStatementLike;
  private readonly stmtGetEntries: SqliteStatementLike;
  private readonly stmtGetHistory: SqliteStatementLike;
  private readonly stmtUpdateTurnMeta: SqliteStatementLike;
  private readonly stmtInsertEntry: SqliteStatementLike;
  private readonly stmtInsertHistory: SqliteStatementLike;
  private readonly stmtUpdateStatus: SqliteStatementLike;
  private readonly stmtTouchSession: SqliteStatementLike;
  private closed = false;

  constructor(dataDir?: string | null) {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is unavailable in this Node.js runtime.');
    const trimmedDir = dataDir?.trim();
    if (trimmedDir) {
      mkdirSync(trimmedDir, { recursive: true, mode: 0o700 });
      this.dbPath = join(trimmedDir, 'osmat-acp-sessions.db');
    } else {
      this.dbPath = ':memory:';
    }
    this.db = openSqliteWithCorruptRecovery({
      sqlite,
      dbPath: this.dbPath,
      label: 'AcpSessionStore',
      init: (db) => {
        db.exec(ACP_SESSION_DDL_SQL);
      },
    });
    this.stmtInsertSession = this.db.prepare(`
      INSERT INTO acp_sessions (
        session_id, cwd, title, model_id, harness_mode, cancelled,
        created_at, updated_at, last_accessed_at, history_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        cwd = excluded.cwd,
        title = excluded.title,
        model_id = excluded.model_id,
        harness_mode = excluded.harness_mode,
        cancelled = excluded.cancelled,
        updated_at = excluded.updated_at,
        last_accessed_at = excluded.last_accessed_at,
        history_count = MAX(acp_sessions.history_count, excluded.history_count)
    `);
    this.stmtListSessions = this.db.prepare(`
      SELECT session_id, cwd, title, model_id, harness_mode, cancelled,
             created_at, updated_at, last_accessed_at, history_count
      FROM acp_sessions
      WHERE session_id >= 'osmat_' AND session_id < 'osmat\`'
      ORDER BY updated_at DESC
    `);
    this.stmtGetSession = this.db.prepare(`
      SELECT session_id, cwd, title, model_id, harness_mode, cancelled,
             created_at, updated_at, last_accessed_at, history_count
      FROM acp_sessions
      WHERE session_id = ?
    `);
    this.stmtGetEntries = this.db.prepare(`
      SELECT seq, entry_json FROM acp_session_entries
      WHERE session_id = ?
      ORDER BY seq ASC
    `);
    this.stmtGetHistory = this.db.prepare(`
      SELECT seq, item_json FROM acp_session_history
      WHERE session_id = ?
      ORDER BY seq ASC
    `);
    this.stmtUpdateTurnMeta = this.db.prepare(`
      UPDATE acp_sessions
      SET title = ?, model_id = ?, harness_mode = ?, cancelled = ?,
          updated_at = ?, last_accessed_at = ?, history_count = ?
      WHERE session_id = ? AND history_count = ?
    `);
    this.stmtInsertEntry = this.db.prepare(`
      INSERT INTO acp_session_entries (session_id, seq, entry_id, entry_json)
      VALUES (?, ?, ?, ?)
    `);
    this.stmtInsertHistory = this.db.prepare(`
      INSERT INTO acp_session_history (session_id, seq, item_id, item_json)
      VALUES (?, ?, ?, ?)
    `);
    this.stmtUpdateStatus = this.db.prepare(`
      UPDATE acp_sessions
      SET cancelled = ?, updated_at = ?, last_accessed_at = ?
      WHERE session_id = ?
    `);
    this.stmtTouchSession = this.db.prepare(`
      UPDATE acp_sessions
      SET last_accessed_at = ?
      WHERE session_id = ?
    `);
  }

  createSession(meta: AcpSessionMetadata): void {
    if (this.closed) return;
    this.stmtInsertSession.run(
      meta.sessionId,
      meta.cwd,
      meta.title,
      meta.modelId,
      meta.harnessMode,
      meta.cancelled ? 1 : 0,
      meta.createdAt,
      meta.updatedAt,
      meta.lastAccessedAt,
      meta.historyCount,
    );
  }

  listSessions(): AcpSessionMetadata[] {
    if (this.closed) return [];
    return this.stmtListSessions.all().map(rowToMetadata);
  }

  loadSession(rawSessionId: string): AcpPersistedSession | undefined {
    if (this.closed) return undefined;
    const trimmed = rawSessionId.trim();
    if (!trimmed) return undefined;
    let row = this.stmtGetSession.get(trimmed);
    if (!row && !trimmed.startsWith(OSMAT_SESSION_PREFIX)) {
      row = this.stmtGetSession.get(`${OSMAT_SESSION_PREFIX}${trimmed}`);
    }
    if (!row) return undefined;
    const meta = rowToMetadata(row);
    const entries: SessionTreeEntry[] = [];
    for (const r of this.stmtGetEntries.all(meta.sessionId)) {
      entries.push(parseStoredJsonObject<SessionTreeEntry>(r.entry_json, 'acp_session_entries', meta.sessionId, r.seq));
    }
    const history: AcpHistoryItem[] = [];
    for (const r of this.stmtGetHistory.all(meta.sessionId)) {
      history.push(parseStoredJsonObject<AcpHistoryItem>(r.item_json, 'acp_session_history', meta.sessionId, r.seq));
    }
    if (history.length !== meta.historyCount) {
      throw new Error(
        `Corrupt ACP SQLite session in acp_session_history (sessionId=${meta.sessionId}): expected ${meta.historyCount} rows, found ${history.length}`,
      );
    }
    return {
      ...meta,
      historyCount: history.length,
      entries,
      history,
    };
  }

  hasNewerHistory(sessionId: string, cachedCount: number): boolean {
    return !this.closed && Number(this.stmtGetSession.get(sessionId)?.history_count) > cachedCount;
  }

  commitTurn(input: AcpCommitTurnInput): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.stmtUpdateTurnMeta.run(
        input.title,
        input.modelId,
        input.harnessMode,
        input.cancelled ? 1 : 0,
        input.updatedAt,
        input.lastAccessedAt,
        input.historyCount,
        input.sessionId,
        input.historySeqStart,
      );
      if (!result.changes) throw new Error('ACP session changed during this turn. Reload the session and retry.');
      for (let i = 0; i < input.newEntries.length; i += 1) {
        const entry = input.newEntries[i]!;
        this.stmtInsertEntry.run(
          input.sessionId,
          input.entrySeqStart + i,
          entry.id,
          JSON.stringify(entry),
        );
      }
      for (let i = 0; i < input.newHistoryItems.length; i += 1) {
        const item = input.newHistoryItems[i]!;
        this.stmtInsertHistory.run(
          input.sessionId,
          input.historySeqStart + i,
          item.id,
          JSON.stringify(item),
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  updateSessionStatus(sessionId: string, status: { cancelled: boolean; updatedAt: string; lastAccessedAt?: string }): void {
    if (this.closed) return;
    this.stmtUpdateStatus.run(
      status.cancelled ? 1 : 0,
      status.updatedAt,
      status.lastAccessedAt ?? status.updatedAt,
      sessionId,
    );
  }

  touchSession(sessionId: string, lastAccessedAt: string): void {
    if (this.closed) return;
    this.stmtTouchSession.run(lastAccessedAt, sessionId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSqliteWithWalTruncate(this.db, this.dbPath);
  }
}

function resolveUsageTotalInputTokens(usage: WireTokenUsage, protocolUsed: WireProtocol): number {
  return (
    usage.totalInputTokens ??
    usage.cacheInputTokens ??
    (protocolUsed === 'anthropic-messages'
      ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
      : usage.inputTokens)
  );
}

export function buildAcpUsageUpdatePayload(
  loopRes: Pick<LiveAgentLoopResult, 'protocolUsed' | 'totalUsage' | 'lastTurnUsage'>,
  contextWindow: number,
): Record<string, unknown> {
  const cumulative = loopRes.totalUsage;
  const cumulativeTotalInputTokens = resolveUsageTotalInputTokens(cumulative, loopRes.protocolUsed);
  const cumulativeTotalTokens = cumulativeTotalInputTokens + cumulative.outputTokens;
  const contextUsage = loopRes.lastTurnUsage ?? cumulative;
  const contextTotalInputTokens = resolveUsageTotalInputTokens(contextUsage, loopRes.protocolUsed);
  const usedTokens = contextTotalInputTokens + contextUsage.outputTokens;
  return {
    used: usedTokens,
    size: contextWindow,
    usage: {
      inputTokens: cumulative.inputTokens,
      totalInputTokens: cumulativeTotalInputTokens,
      outputTokens: cumulative.outputTokens,
      cacheReadTokens: cumulative.cacheReadTokens,
      cacheWriteTokens: cumulative.cacheWriteTokens,
      totalTokens: cumulativeTotalTokens,
      contextWindow,
      ...(cumulative.reported !== undefined ? { reported: cumulative.reported } : {}),
    },
  };
}

export function buildAcpCompactionUsageUpdatePayload(
  newEntries: readonly SessionTreeEntry[],
  contextWindow: number,
): Record<string, unknown> | undefined {
  for (let i = newEntries.length - 1; i >= 0; i -= 1) {
    const entry = newEntries[i];
    if (entry?.kind !== 'compaction') continue;
    const tokensAfter = entry.compaction?.tokensAfter;
    if (typeof tokensAfter === 'number' && Number.isFinite(tokensAfter) && tokensAfter > 0) {
      return {
        used: Math.round(tokensAfter),
        size: contextWindow,
        estimated: true,
        usage: {
          contextWindow,
          estimated: true,
          reported: false,
        },
      };
    }
  }
  return undefined;
}
