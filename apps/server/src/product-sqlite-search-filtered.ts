/**
 * Osmat Filtered & Multi-Hit SQLite Session Search Execution (`product-sqlite-search-filtered.ts`).
 * Extracted from `product-sqlite-search.ts` so every module stays cohesive and below the 800-line gate.
 * Author: Tanner
 */

import type { SqliteDatabaseLike, SqliteStatementLike } from './product-sqlite-schema.js';
import {
  hasActiveSearchFilters,
  normalizeHitsPerSession,
  type SessionSearchOptions,
  type SessionSearchRole,
} from './product-search-params.js';
import {
  buildSessionSearchPlan,
  extractEntryContent,
  extractRawSnippet,
  getFtsPhrases,
  hasJsonEscapedChars,
  requiresUnicodeLower,
  rowToFtsSearchHit,
  rowToLikeSearchHit,
  SAFE_ENTRY_CONTENT_SQL,
  type SessionSearchHit,
  type SessionSearchMatch,
} from './product-sqlite-search.js';

function buildRolePredicateSql(role: SessionSearchRole | undefined, alias = 'e'): string {
  if (!role) return '';
  if (role === 'user') return `${alias}.kind = 'user'`;
  if (role === 'assistant') return `${alias}.kind = 'assistant'`;
  return `${alias}.kind IN ('tool_call', 'tool_result')`;
}

function buildSessionFilterClauses(options: SessionSearchOptions): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.includeArchived === false) {
    clauses.push('s.archived = 0');
  }
  if (options.workspacePath) {
    clauses.push('s.workspace_path = ?');
    params.push(options.workspacePath);
  }
  if (options.groupId) {
    clauses.push('s.group_id = ?');
    params.push(options.groupId);
  }
  if (options.modelId) {
    clauses.push('s.model_id = ?');
    params.push(options.modelId);
  }
  if (options.updatedAfter) {
    clauses.push('s.updated_at >= ?');
    params.push(options.updatedAfter);
  }
  return { clauses, params };
}

function groupMultiHitRows(
  rows: readonly Record<string, unknown>[],
  cleanQuery: string,
  fromPayloadJson: boolean,
): SessionSearchHit[] {
  const grouped = new Map<string, SessionSearchHit>();
  for (const row of rows) {
    const sessionId = String(row.session_id);
    const title = String(row.title ?? '');
    const updatedAt = String(row.updated_at ?? '');
    const preview = String(row.last_preview ?? '');
    const rawCount = Number(row.match_count ?? 1);
    const matchCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 1;

    const rawEntryId = typeof row.entry_id === 'string' && row.entry_id && row.entry_id !== '__title__'
      ? row.entry_id
      : undefined;
    const role = typeof row.kind === 'string' && row.kind ? row.kind : undefined;

    let match: SessionSearchMatch;
    if (rawEntryId) {
      const content = fromPayloadJson
        ? extractEntryContent(row.payload_json) || title
        : (typeof row.matched_content === 'string' && row.matched_content ? row.matched_content : title);
      match = {
        entryId: rawEntryId,
        ...(role ? { role } : {}),
        snippet: extractRawSnippet(content, cleanQuery, 180),
      };
    } else {
      const rawText = title.toLowerCase().includes(cleanQuery.toLowerCase()) ? title : preview || title;
      match = { snippet: extractRawSnippet(rawText, cleanQuery, 180) };
    }

    const existing = grouped.get(sessionId);
    if (!existing) {
      grouped.set(sessionId, {
        sessionId,
        title,
        updatedAt,
        ...(match.entryId ? { entryId: match.entryId } : {}),
        ...(match.role ? { role: match.role } : {}),
        snippet: match.snippet,
        matchCount,
        matches: [match],
      });
    } else if (match.entryId && !existing.matches!.some((m) => m.entryId === match.entryId)) {
      existing.matches!.push(match);
    }
  }
  return Array.from(grouped.values());
}

function runFilteredFtsSearch(
  db: SqliteDatabaseLike,
  ftsQuery: string,
  cleanQuery: string,
  limit: number,
  offset: number,
  options: SessionSearchOptions,
  hitsPerSession: number,
): SessionSearchHit[] {
  const { clauses, params: sessionParams } = buildSessionFilterClauses(options);
  const sessionAndClause = clauses.length > 0 ? `\n          AND ${clauses.join('\n          AND ')}` : '';
  const roleSql = buildRolePredicateSql(options.role, 'e');
  const phrases = getFtsPhrases(cleanQuery);
  const phraseParams = phrases.length > 0 ? [JSON.stringify(phrases)] : [];

  if (roleSql) {
    const entryPhraseFilter = phrases.length > 0
      ? `\n          AND NOT EXISTS (
            SELECT 1 FROM json_each(?) AS phrase
            WHERE instr(coalesce(${SAFE_ENTRY_CONTENT_SQL}, ''), phrase.value) = 0
          )`
      : '';
    const sql = `
      WITH entry_hits AS MATERIALIZED (
        SELECT
          e.session_id,
          e.entry_id,
          e.kind,
          e.payload_json,
          ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
        FROM session_fts f
        JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid
        JOIN sessions s ON s.session_id = e.session_id
        WHERE session_fts MATCH ?${sessionAndClause}
          AND ${roleSql}${entryPhraseFilter}
      ),
      paged AS (
        SELECT
          s.session_id,
          s.title,
          s.updated_at,
          s.pinned,
          eh.match_count
        FROM (SELECT DISTINCT session_id, match_count FROM entry_hits) eh
        JOIN sessions s ON s.session_id = eh.session_id
        ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
        LIMIT ? OFFSET ?
      )
      SELECT
        p.session_id,
        p.title,
        p.updated_at,
        p.match_count,
        eh.entry_id,
        eh.kind,
        eh.payload_json
      FROM paged p
      JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
      ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, eh.rn ASC
    `;
    const rows = db.prepare(sql).all(ftsQuery, ...sessionParams, ...phraseParams, limit, offset, hitsPerSession);
    return groupMultiHitRows(rows, cleanQuery, true);
  }

  const ftsPhraseFilter = phrases.length > 0
    ? `\n      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS phrase
        WHERE instr(CASE WHEN f.rowid > 0
          THEN (SELECT ${SAFE_ENTRY_CONTENT_SQL} FROM session_entries e WHERE e.row_id = f.rowid)
          ELSE s.title
        END, phrase.value) = 0
      )`
    : '';
  const sql = `
    WITH fts_rows AS MATERIALIZED (
      SELECT fm.session_id, f.rowid AS fts_rowid
      FROM session_fts f
      JOIN session_fts_map fm ON fm.fts_rowid = f.rowid
      JOIN sessions s ON s.session_id = fm.session_id
      WHERE session_fts MATCH ?${sessionAndClause}${ftsPhraseFilter}
    ),
    session_counts AS (
      SELECT
        fr.session_id,
        MAX(1, SUM(CASE WHEN fr.fts_rowid > 0 THEN 1 ELSE 0 END)) AS match_count
      FROM fts_rows fr
      GROUP BY fr.session_id
    ),
    paged AS (
      SELECT
        s.session_id,
        s.title,
        s.updated_at,
        s.pinned,
        sc.match_count
      FROM session_counts sc
      JOIN sessions s ON s.session_id = sc.session_id
      ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
      LIMIT ? OFFSET ?
    ),
    ranked_entries AS (
      SELECT
        e.session_id,
        e.entry_id,
        e.kind,
        e.payload_json,
        ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn
      FROM paged p
      JOIN fts_rows fr ON fr.session_id = p.session_id AND fr.fts_rowid > 0
      JOIN session_entries e ON e.row_id = fr.fts_rowid
    )
    SELECT
      p.session_id,
      p.title,
      p.updated_at,
      p.match_count,
      re.entry_id,
      re.kind,
      re.payload_json
    FROM paged p
    LEFT JOIN ranked_entries re ON re.session_id = p.session_id AND re.rn <= ?
    ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, coalesce(re.rn, 0) ASC
  `;
  const rows = db.prepare(sql).all(ftsQuery, ...sessionParams, ...phraseParams, limit, offset, hitsPerSession);
  return groupMultiHitRows(rows, cleanQuery, true);
}

function runFilteredLikeOrFtsLikeSearch(
  db: SqliteDatabaseLike,
  mode: 'fts-like' | 'like',
  ftsQuery: string,
  likePattern: string,
  cleanQuery: string,
  lowerFn: 'unicode_lower' | 'lower',
  limit: number,
  offset: number,
  options: SessionSearchOptions,
  hitsPerSession: number,
): SessionSearchHit[] {
  const { clauses, params: sessionParams } = buildSessionFilterClauses(options);
  const roleSql = buildRolePredicateSql(options.role, 'e');
  const entrySourceSql = mode === 'fts-like'
    ? `FROM session_fts f JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid WHERE session_fts MATCH ? AND ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'`
    : `FROM session_entries e WHERE ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'`;
  const entryParams = mode === 'fts-like' ? [ftsQuery, likePattern] : [likePattern];
  const entryRoleClause = roleSql ? ` AND ${roleSql}` : '';

  if (roleSql) {
    const sessionWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      WITH entry_hits AS (
        SELECT
          e.session_id,
          e.entry_id,
          e.kind,
          ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
          ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
        ${entrySourceSql}${entryRoleClause}
      ),
      paged AS (
        SELECT
          s.session_id,
          s.title,
          s.updated_at,
          s.last_preview,
          s.pinned,
          eh.match_count
        FROM (SELECT DISTINCT session_id, match_count FROM entry_hits) eh
        JOIN sessions s ON s.session_id = eh.session_id
        ${sessionWhere}
        ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
        LIMIT ? OFFSET ?
      )
      SELECT
        p.session_id,
        p.title,
        p.updated_at,
        p.last_preview,
        p.match_count,
        eh.entry_id,
        eh.kind,
        eh.matched_content
      FROM paged p
      JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
      ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, eh.rn ASC
    `;
    const rows = db.prepare(sql).all(...entryParams, ...sessionParams, limit, offset, hitsPerSession);
    return groupMultiHitRows(rows, cleanQuery, false);
  }

  const allWhereClauses = [
    `(${lowerFn}(s.title) LIKE ? ESCAPE '\\' OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\' OR ec.session_id IS NOT NULL)`,
    ...clauses,
  ];
  const sql = `
    WITH entry_hits AS (
      SELECT
        e.session_id,
        e.entry_id,
        e.kind,
        ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
        ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
        COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
      ${entrySourceSql}
    ),
    entry_counts AS (
      SELECT DISTINCT session_id, match_count FROM entry_hits
    ),
    paged AS (
      SELECT
        s.session_id,
        s.title,
        s.updated_at,
        s.last_preview,
        s.pinned,
        coalesce(ec.match_count, 1) AS match_count
      FROM sessions s
      LEFT JOIN entry_counts ec ON ec.session_id = s.session_id
      WHERE ${allWhereClauses.join(' AND ')}
      ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
      LIMIT ? OFFSET ?
    )
    SELECT
      p.session_id,
      p.title,
      p.updated_at,
      p.last_preview,
      p.match_count,
      eh.entry_id,
      eh.kind,
      eh.matched_content
    FROM paged p
    LEFT JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
    ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, coalesce(eh.rn, 0) ASC
  `;
  const rows = db
    .prepare(sql)
    .all(...entryParams, likePattern, likePattern, ...sessionParams, limit, offset, hitsPerSession);
  return groupMultiHitRows(rows, cleanQuery, false);
}

const FTS_PHRASE_FAST_PATH_MAX_WINDOW = 200;

function rowMatchesFtsPhrases(row: Record<string, unknown>, phrases: readonly string[]): boolean {
  if (row.entry_id === '__title__') {
    const title = typeof row.title === 'string' ? row.title : '';
    return phrases.every((phrase) => title.includes(phrase));
  }
  if (typeof row.entry_id !== 'string' || !row.entry_id) {
    return true;
  }
  const content = extractEntryContent(row.payload_json);
  return phrases.every((phrase) => content.includes(phrase));
}

export interface SqliteSessionSearchDeps {
  db: SqliteDatabaseLike;
  ftsEnabled: boolean;
  hasUnicodeLower: boolean;
  stSearchFts?: SqliteStatementLike;
  stSearchFtsPhrases?: SqliteStatementLike;
  stSearchFtsLike?: SqliteStatementLike;
  stSearchFtsLikeExact?: SqliteStatementLike;
  stSearchFtsLikeUnicode?: SqliteStatementLike;
  stSearchLike: SqliteStatementLike;
  stSearchLikeUnicode: SqliteStatementLike;
}

export function executeSqliteSessionSearch(
  deps: SqliteSessionSearchDeps,
  cleanQuery: string,
  capped: number,
  safeOffset: number,
  options?: SessionSearchOptions,
): SessionSearchHit[] {
  const plan = buildSessionSearchPlan(cleanQuery, deps.ftsEnabled);
  const needsUnicodeLower = deps.hasUnicodeLower && requiresUnicodeLower(cleanQuery);
  const hitsPerSession = normalizeHitsPerSession(options?.hitsPerSession);
  const useFilteredPath = hasActiveSearchFilters(options) || hitsPerSession > 1;

  if (!useFilteredPath) {
    if (plan.mode === 'fts' && deps.stSearchFts) {
      try {
        const phrases = getFtsPhrases(cleanQuery);
        let rows: Array<Record<string, unknown>>;
        if (phrases.length > 0 && deps.stSearchFtsPhrases) {
          const windowLimit = safeOffset + capped;
          const fastRows = windowLimit <= FTS_PHRASE_FAST_PATH_MAX_WINDOW
            ? deps.stSearchFts.all(plan.ftsQuery, windowLimit, 0)
            : null;
          if (fastRows && fastRows.every((row) => rowMatchesFtsPhrases(row, phrases))) {
            rows = fastRows.slice(safeOffset, windowLimit);
          } else {
            rows = deps.stSearchFtsPhrases.all(plan.ftsQuery, JSON.stringify(phrases), capped, safeOffset);
          }
        } else {
          rows = deps.stSearchFts.all(plan.ftsQuery, capped, safeOffset);
        }
        return rows.map((r) => rowToFtsSearchHit(r, cleanQuery));
      } catch { /* fallback to LIKE */ }
    } else if (plan.mode === 'fts-like' && deps.stSearchFtsLike) {
      try {
        const ftsLikeStmt = needsUnicodeLower && deps.stSearchFtsLikeUnicode
          ? deps.stSearchFtsLikeUnicode
          : hasJsonEscapedChars(cleanQuery) && deps.stSearchFtsLikeExact
            ? deps.stSearchFtsLikeExact
            : deps.stSearchFtsLike;
        const rows = ftsLikeStmt.all(
          plan.ftsQuery,
          plan.likePattern,
          plan.likePattern,
          plan.likePattern,
          capped,
          safeOffset,
        );
        return rows.map((r) => rowToLikeSearchHit(r, cleanQuery));
      } catch { /* fallback to LIKE */ }
    }
    const likeStmt = needsUnicodeLower ? deps.stSearchLikeUnicode : deps.stSearchLike;
    return likeStmt
      .all(plan.likePattern, plan.likePattern, plan.likePattern, capped, safeOffset)
      .map((r) => rowToLikeSearchHit(r, cleanQuery));
  }

  const opts = options ?? {};
  const lowerFn = needsUnicodeLower ? 'unicode_lower' : 'lower';
  if (plan.mode === 'fts') {
    try {
      return runFilteredFtsSearch(deps.db, plan.ftsQuery, cleanQuery, capped, safeOffset, opts, hitsPerSession);
    } catch { /* fallback to LIKE */ }
  } else if (plan.mode === 'fts-like') {
    try {
      return runFilteredLikeOrFtsLikeSearch(
        deps.db, 'fts-like', plan.ftsQuery, plan.likePattern, cleanQuery, lowerFn, capped, safeOffset, opts, hitsPerSession,
      );
    } catch { /* fallback to LIKE */ }
  }

  return runFilteredLikeOrFtsLikeSearch(
    deps.db, 'like', '', plan.likePattern, cleanQuery, lowerFn, capped, safeOffset, opts, hitsPerSession,
  );
}
