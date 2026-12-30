/**
 * Osmat Embedded SQLite Session Search SQL, Query Planning & Snippet Helpers (`product-sqlite-search.ts`).
 * Extracted from `product-sqlite.ts` and `product-sqlite-schema.ts` to keep every module cohesive and below line limits.
 * Author: Tanner
 */

import type { SqliteDatabaseLike } from './product-sqlite-schema.js';
import type { SessionSearchOptions, SessionSearchRole } from './product-search-params.js';

export type { SessionSearchOptions, SessionSearchRole };

export interface SessionSearchMatch {
  entryId?: string;
  role?: string;
  snippet: string;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  entryId?: string;
  role?: string;
  snippet: string;
  matchCount?: number;
  matches?: SessionSearchMatch[];
}

export interface SessionSearchPlan {
  mode: 'fts' | 'fts-like' | 'like';
  ftsQuery: string;
  likePattern: string;
}

export const SAFE_ENTRY_CONTENT_SQL = `CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.content') END`;

function searchFtsSql(phraseFilter: string): string {
  return `
  WITH matched AS (
    SELECT
      fm.session_id,
      MAX(f.rowid) AS best_rowid
    FROM session_fts f
    JOIN session_fts_map fm ON fm.fts_rowid = f.rowid
    WHERE session_fts MATCH ?${phraseFilter}
    GROUP BY fm.session_id
  ),
  paged AS (
    SELECT
      m.session_id,
      m.best_rowid,
      s.title,
      s.updated_at,
      s.pinned
    FROM matched m
    JOIN sessions s ON s.session_id = m.session_id
    ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
    LIMIT ? OFFSET ?
  )
  SELECT
    p.session_id,
    CASE WHEN p.best_rowid > 0 THEN e.entry_id ELSE '__title__' END AS entry_id,
    p.title,
    p.updated_at,
    e.payload_json
  FROM paged p
  LEFT JOIN session_entries e ON p.best_rowid > 0 AND e.row_id = p.best_rowid
  ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC
`;
}

export const SQL_SEARCH_SESSIONS_FTS = searchFtsSql('');
export const SQL_SEARCH_SESSIONS_FTS_PHRASES = searchFtsSql(`
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS phrase
        WHERE instr(CASE WHEN f.rowid > 0
          THEN (SELECT ${SAFE_ENTRY_CONTENT_SQL} FROM session_entries e WHERE e.row_id = f.rowid)
          ELSE (SELECT s.title FROM sessions s WHERE s.session_id = fm.session_id)
        END, phrase.value) = 0
      )`);

export function buildSearchSessionsFtsLikeSql(
  lowerFn: 'unicode_lower' | 'lower' = 'unicode_lower',
  options?: { rawJsonPrefilter?: boolean },
): string {
  const rawPrefilterSql =
    lowerFn === 'lower' && options?.rawJsonPrefilter !== false
      ? `\n      AND (e.payload_json LIKE ?2 ESCAPE '\\' OR instr(e.payload_json, '\\u') > 0)`
      : '';
  return `
  WITH matched AS (
    SELECT
      e.session_id,
      MAX(e.row_id) AS best_rowid
    FROM session_fts f
    JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid
    WHERE session_fts MATCH ?1${rawPrefilterSql}
      AND ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ?2 ESCAPE '\\'
    GROUP BY e.session_id
  ),
  paged AS (
    SELECT
      s.session_id,
      s.title,
      s.updated_at,
      s.last_preview,
      s.pinned,
      m.best_rowid
    FROM sessions s
    LEFT JOIN matched m ON m.session_id = s.session_id
    WHERE ${lowerFn}(s.title) LIKE ?3 ESCAPE '\\'
       OR ${lowerFn}(s.last_preview) LIKE ?4 ESCAPE '\\'
       OR m.session_id IS NOT NULL
    ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
    LIMIT ?5 OFFSET ?6
  )
  SELECT
    p.session_id,
    p.title,
    p.updated_at,
    p.last_preview,
    e.entry_id AS matched_entry_id,
    ${SAFE_ENTRY_CONTENT_SQL} AS matched_content
  FROM paged p
  LEFT JOIN session_entries e ON p.best_rowid IS NOT NULL AND e.row_id = p.best_rowid
  ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC
`;
}

export function buildSearchSessionsLikeSql(lowerFn: 'unicode_lower' | 'lower' = 'unicode_lower'): string {
  return `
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
      ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
      ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC) AS rn
    FROM session_entries e
    WHERE ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'
  ) m ON m.session_id = s.session_id AND m.rn = 1
  WHERE ${lowerFn}(s.title) LIKE ? ESCAPE '\\'
     OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\'
     OR m.session_id IS NOT NULL
  ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
  LIMIT ? OFFSET ?
`;
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;

export function getFtsPhrases(raw: string): string[] {
  return (raw.match(CJK_RUN_RE) ?? []).filter(run => run.length > 2);
}
const FTS_QUERY_TOKEN_RE = /([\u3400-\u9fff\uf900-\ufaff]+)|((?:(?![\u3400-\u9fff\uf900-\ufaff])[\p{L}\p{N}\p{M}])+)/gu;
const CONTIGUOUS_MIXED_CJK_RE =
  /[\u3400-\u9fff\uf900-\ufaff](?:(?![\u3400-\u9fff\uf900-\ufaff])[\p{L}\p{N}\p{M}])|(?:(?![\u3400-\u9fff\uf900-\ufaff])[\p{L}\p{N}\p{M}])[\u3400-\u9fff\uf900-\ufaff]/u;
const JSON_ESCAPED_CHAR_RE = /["\\\x00-\x1f]/;

// In Unicode default case conversion (JS String.prototype.toLowerCase()), only U+0130 ('İ' -> 'i\u0307')
// and U+212A ('K' -> 'k') map non-ASCII code points onto ASCII or caseless characters. Excluding those
// targets plus any non-ASCII cased character guarantees SQLite native ASCII lower() matches identically.
const UNICODE_LOWER_SENSITIVE_CHAR_RE = /[ikIK\u0307]/;

export function requiresUnicodeLower(raw: string): boolean {
  if (UNICODE_LOWER_SENSITIVE_CHAR_RE.test(raw)) return true;
  for (const ch of raw) {
    if (ch.charCodeAt(0) < 0x80) continue;
    if (ch.toLowerCase() !== ch.toUpperCase()) return true;
  }
  return false;
}

export function hasJsonEscapedChars(raw: string): boolean {
  return JSON_ESCAPED_CHAR_RE.test(raw);
}

export function tokenizeForFts(raw: string): string {
  // Emit overlapping CJK bigrams + trailing unigram so detail=none contentless FTS5 answers CJK queries without phrase intersections
  if (!CJK_CHAR_RE.test(raw)) return raw;
  return raw.replace(CJK_RUN_RE, (run) => {
    if (run.length === 1) return ` ${run} `;
    const tokens: string[] = [];
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
    tokens.push(run[run.length - 1]!);
    return ` ${tokens.join(' ')} `;
  });
}

export function buildFtsMatchQuery(raw: string): string {
  const terms: string[] = [];
  const seen = new Set<string>();
  const addTerm = (term: string): void => {
    if (seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };

  for (const match of raw.matchAll(FTS_QUERY_TOKEN_RE)) {
    const cjkRun = match[1];
    if (cjkRun) {
      if (cjkRun.length === 1) {
        addTerm(`"${cjkRun}"*`);
      } else {
        for (let i = 0; i < cjkRun.length - 1; i += 1) {
          addTerm(`"${cjkRun.slice(i, i + 2)}"`);
        }
      }
      continue;
    }
    const nonCjk = match[2];
    if (nonCjk && /[\p{L}\p{N}]/u.test(nonCjk)) {
      addTerm(`"${nonCjk}"`);
    }
  }
  return terms.join(' ');
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function requiresLikeFallback(raw: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(raw)) return true;
  if (/[^\p{L}\p{N}\p{M}\s]/u.test(raw)) return true;
  // detail=none FTS5 cannot express cross-script phrase adjacency; route contiguous mixed-script words (e.g. AI助手, UI设计) through fts-like exact verification
  return CONTIGUOUS_MIXED_CJK_RE.test(raw);
}

const GUARANTEED_FTS_BOUNDARY_RE = /^[\x01-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f\u3400-\u9fff\uf900-\ufaff]$/;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
const CJK_ANCHOR_RE = /[\u4e00-\u9fcc]+/g;

function isGuaranteedFtsBoundary(ch: string | undefined): boolean {
  return ch !== undefined && GUARANTEED_FTS_BOUNDARY_RE.test(ch);
}

/**
 * Builds an FTS5 `unicode61` pre-filter query that is a guaranteed superset of
 * `lower(content) LIKE '%raw%' ESCAPE '\'`.
 *
 * Only ASCII tokens (`[A-Za-z0-9]{2,}`) preceded by a guaranteed `unicode61`
 * boundary (ASCII non-alphanumeric or CJK ideograph spaced by `tokenizeForFts`)
 * and BMP CJK runs (`U+4E00..U+9FCC`, always space-isolated by `tokenizeForFts`)
 * are used as anchors. Returns `''` when no safe anchor exists (e.g. `100%`,
 * `abc_`, `🚀`, `%%`) so callers fall back to full `stSearchLike`.
 */
export function buildFtsLikePrefilterQuery(raw: string): string {
  const anchors: string[] = [];
  const seen = new Set<string>();
  const addAnchor = (term: string): void => {
    if (seen.has(term)) return;
    seen.add(term);
    anchors.push(term);
  };

  for (const match of raw.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0];
    const start = match.index ?? 0;
    const end = start + token.length;
    if (token.length < 2 || start === 0 || !isGuaranteedFtsBoundary(raw[start - 1])) continue;
    const exact = end < raw.length && isGuaranteedFtsBoundary(raw[end]);
    const lower = token.toLowerCase();
    addAnchor(exact ? `"${lower}"` : `"${lower}"*`);
  }

  for (const match of raw.matchAll(CJK_ANCHOR_RE)) {
    const run = match[0];
    if (run.length === 1) {
      addAnchor(`"${run}"*`);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        addAnchor(`"${run.slice(i, i + 2)}"`);
      }
    }
  }

  return anchors.join(' ');
}

export function buildSessionSearchPlan(cleanQuery: string, ftsEnabled: boolean): SessionSearchPlan {
  const likePattern = `%${escapeLikePattern(cleanQuery.toLowerCase())}%`;
  if (!ftsEnabled) return { mode: 'like', ftsQuery: '', likePattern };
  if (requiresLikeFallback(cleanQuery)) {
    const ftsQuery = buildFtsLikePrefilterQuery(cleanQuery);
    return ftsQuery
      ? { mode: 'fts-like', ftsQuery, likePattern }
      : { mode: 'like', ftsQuery: '', likePattern };
  }
  const ftsQuery = buildFtsMatchQuery(cleanQuery);
  if (!ftsQuery) return { mode: 'like', ftsQuery: '', likePattern };
  return { mode: 'fts', ftsQuery, likePattern };
}

export function extractEntryContent(payloadJson: unknown): string {
  if (typeof payloadJson !== 'string' || !payloadJson) return '';
  try {
    const parsed = JSON.parse(payloadJson) as { content?: unknown };
    return typeof parsed?.content === 'string' ? parsed.content : '';
  } catch {
    return '';
  }
}

function adjustSurrogateBounds(text: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s += 1;
  }
  if (e > s && e < text.length) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e -= 1;
  }
  return [s, e];
}

export function extractRawSnippet(rawText: string, query: string, maxLen = 180): string {
  const cleanText = rawText.replace(/\s+/g, ' ').trim();
  if (!cleanText || maxLen <= 0) return '';
  if (cleanText.length <= maxLen) return cleanText;

  const lowerText = cleanText.toLowerCase();
  const cleanQuery = query.replace(/\s+/g, ' ').trim().toLowerCase();
  let matchIdx = cleanQuery ? lowerText.indexOf(cleanQuery) : -1;
  let matchLen = matchIdx >= 0 ? cleanQuery.length : 0;

  if (matchIdx < 0 && cleanQuery) {
    const terms = cleanQuery.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const term of terms) {
      const idx = lowerText.indexOf(term);
      if (idx >= 0) {
        matchIdx = idx;
        matchLen = term.length;
        break;
      }
    }
  }

  if (matchIdx < 0) {
    const budget = Math.max(1, maxLen - 1);
    const [, end] = adjustSurrogateBounds(cleanText, 0, Math.min(cleanText.length, budget));
    return `${cleanText.slice(0, end)}…`;
  }

  let start = Math.max(0, matchIdx - Math.floor(Math.max(0, maxLen - matchLen) / 2));
  let end = Math.min(cleanText.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }

  const hasPrefix = start > 0;
  const hasSuffix = end < cleanText.length;
  const ellipsisCount = (hasPrefix ? 1 : 0) + (hasSuffix ? 1 : 0);
  if (ellipsisCount > 0 && end - start > maxLen - ellipsisCount) {
    const trim = end - start - (maxLen - ellipsisCount);
    const trimLeft = hasPrefix ? Math.ceil(trim / 2) : 0;
    const trimRight = trim - trimLeft;
    start = Math.min(matchIdx, start + trimLeft);
    end = Math.max(matchIdx + Math.min(matchLen, maxLen - ellipsisCount), end - trimRight);
    if (end - start > maxLen - ellipsisCount) {
      end = start + (maxLen - ellipsisCount);
    }
  }

  const [safeStart, safeEnd] = adjustSurrogateBounds(cleanText, start, end);
  return `${hasPrefix ? '…' : ''}${cleanText.slice(safeStart, safeEnd)}${hasSuffix ? '…' : ''}`;
}

export function rowToFtsSearchHit(row: Record<string, unknown>, cleanQuery: string): SessionSearchHit {
  const title = String(row.title ?? '');
  const isTitleHit = typeof row.entry_id !== 'string' || !row.entry_id || row.entry_id === '__title__';
  const rawText = isTitleHit ? title : extractEntryContent(row.payload_json) || title;
  return {
    sessionId: String(row.session_id),
    title,
    updatedAt: String(row.updated_at ?? ''),
    ...(!isTitleHit ? { entryId: String(row.entry_id) } : {}),
    snippet: extractRawSnippet(rawText, cleanQuery, 180),
  };
}

export interface SessionFtsIndexWriter {
  clearSession: (sessionId: string, entryRowIds: Array<Record<string, unknown>>) => void;
  upsertTitle: (sessionId: string, title: string) => void;
  upsertEntry: (sessionId: string, existingRowId: number | undefined, insertedRowId: number | bigint | undefined, content: string) => void;
}

export function createSessionFtsIndexWriter(db: SqliteDatabaseLike): SessionFtsIndexWriter {
  const stDeleteFtsByRowId = db.prepare(`DELETE FROM session_fts WHERE rowid = ?`);
  const stDeleteFtsMapByRowId = db.prepare(`DELETE FROM session_fts_map WHERE fts_rowid = ?`);
  const stInsertFtsWithRowId = db.prepare(`INSERT INTO session_fts (rowid, body) VALUES (?, ?)`);
  const stInsertFtsMap = db.prepare(`INSERT OR REPLACE INTO session_fts_map (fts_rowid, session_id) VALUES (?, ?)`);
  const stInsertFtsTitle = db.prepare(`INSERT OR REPLACE INTO session_title_fts_map (session_id, fts_rowid) VALUES (?, ?)`);
  const stSelectFtsTitle = db.prepare(`SELECT fts_rowid FROM session_title_fts_map WHERE session_id = ?`);
  const stSelectFtsTitleByRowId = db.prepare(`SELECT 1 FROM session_title_fts_map WHERE fts_rowid = ?`);
  const stDeleteFtsTitleMap = db.prepare(`DELETE FROM session_title_fts_map WHERE session_id = ?`);
  const stAllocFtsTitleSeq = db.prepare(`INSERT INTO session_title_fts_seq DEFAULT VALUES`);

  const deleteRow = (rowId: unknown): void => {
    stDeleteFtsByRowId.run(rowId);
    stDeleteFtsMapByRowId.run(rowId);
  };
  const insertRow = (rowId: number, sessionId: string, text: string): void => {
    const tokenized = tokenizeForFts(text);
    if (!tokenized.trim()) return;
    stInsertFtsWithRowId.run(rowId, tokenized);
    stInsertFtsMap.run(rowId, sessionId);
  };

  return {
    clearSession(sessionId, entryRowIds) {
      const titleRow = stSelectFtsTitle.get(sessionId);
      if (titleRow && titleRow.fts_rowid !== undefined) {
        deleteRow(titleRow.fts_rowid);
      }
      for (let i = 0; i < entryRowIds.length; i += 1) {
        deleteRow(entryRowIds[i]!.row_id);
      }
    },
    upsertTitle(sessionId, title) {
      const prev = stSelectFtsTitle.get(sessionId);
      if (prev && prev.fts_rowid !== undefined) {
        const existingRowId = Number(prev.fts_rowid);
        deleteRow(existingRowId);
        if (title.trim()) {
          insertRow(existingRowId, sessionId, title);
        } else {
          stDeleteFtsTitleMap.run(sessionId);
        }
        return;
      }
      if (title.trim()) {
        // Negative monotonic rowid space reserved for session titles so it never collides with positive entry row_ids or other titles
        let titleRowId: number;
        do {
          const seqRes = stAllocFtsTitleSeq.run();
          titleRowId = -Number(seqRes.lastInsertRowid);
        } while (stSelectFtsTitleByRowId.get(titleRowId) !== undefined);
        insertRow(titleRowId, sessionId, title);
        stInsertFtsTitle.run(sessionId, titleRowId);
      }
    },
    upsertEntry(sessionId, existingRowId, insertedRowId, content) {
      if (existingRowId !== undefined) {
        deleteRow(existingRowId);
        if (content) insertRow(existingRowId, sessionId, content);
      } else if (content && insertedRowId !== undefined) {
        insertRow(Number(insertedRowId), sessionId, content);
      }
    },
  };
}

export function rebuildSessionFtsIndex(db: SqliteDatabaseLike): void {
  db.exec('DELETE FROM session_fts;');
  db.exec('DELETE FROM session_fts_map;');
  const stAllocTitleSeq = db.prepare('INSERT INTO session_title_fts_seq DEFAULT VALUES');
  const stInsertFts = db.prepare('INSERT INTO session_fts (rowid, body) VALUES (?, ?)');
  const stInsertFtsMap = db.prepare('INSERT OR REPLACE INTO session_fts_map (fts_rowid, session_id) VALUES (?, ?)');
  const stInsertTitleMap = db.prepare('INSERT INTO session_title_fts_map (session_id, fts_rowid) VALUES (?, ?)');

  const sessionRows = db.prepare('SELECT session_id, title FROM sessions').all();
  for (let i = 0; i < sessionRows.length; i += 1) {
    const row = sessionRows[i]!;
    const sessionId = String(row.session_id);
    const title = typeof row.title === 'string' ? row.title : '';
    const tokenizedTitle = title ? tokenizeForFts(title) : '';
    if (!tokenizedTitle.trim()) continue;
    const seqRes = stAllocTitleSeq.run();
    const titleRowId = -Number(seqRes.lastInsertRowid);
    stInsertFts.run(titleRowId, tokenizedTitle);
    stInsertFtsMap.run(titleRowId, sessionId);
    stInsertTitleMap.run(sessionId, titleRowId);
  }

  const entryRows = db.prepare('SELECT row_id, session_id, payload_json FROM session_entries').all();
  for (let i = 0; i < entryRows.length; i += 1) {
    const row = entryRows[i]!;
    const content = extractEntryContent(row.payload_json);
    const tokenizedContent = content ? tokenizeForFts(content) : '';
    if (!tokenizedContent.trim()) continue;
    const rowId = Number(row.row_id);
    stInsertFts.run(rowId, tokenizedContent);
    stInsertFtsMap.run(rowId, String(row.session_id));
  }
}

export function rowToLikeSearchHit(row: Record<string, unknown>, cleanQuery: string): SessionSearchHit {
  const title = String(row.title ?? '');
  const preview = String(row.last_preview ?? '');
  const matchedEntryId = typeof row.matched_entry_id === 'string' && row.matched_entry_id
    ? row.matched_entry_id
    : undefined;
  const matchedContent = typeof row.matched_content === 'string' ? row.matched_content : '';
  const rawText = matchedEntryId && matchedContent
    ? matchedContent
    : title.toLowerCase().includes(cleanQuery.toLowerCase())
      ? title
      : preview || title;
  return {
    sessionId: String(row.session_id),
    title,
    updatedAt: String(row.updated_at ?? ''),
    ...(matchedEntryId ? { entryId: matchedEntryId } : {}),
    snippet: extractRawSnippet(rawText, cleanQuery, 180),
  };
}
