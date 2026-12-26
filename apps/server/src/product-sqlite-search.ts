/**
 * Osmat Embedded SQLite Session Search SQL, Query Planning & Snippet Helpers (`product-sqlite-search.ts`).
 * Extracted from `product-sqlite.ts` and `product-sqlite-schema.ts` to keep every module cohesive and below line limits.
 * Author: Tanner
 */

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  entryId?: string;
  snippet: string;
}

export interface SessionSearchPlan {
  mode: 'fts' | 'fts-like' | 'like';
  ftsQuery: string;
  likePattern: string;
}

export const SQL_SEARCH_SESSIONS_FTS = `
  WITH ranked AS (
    SELECT
      f.session_id,
      f.entry_id,
      s.title,
      s.updated_at,
      s.pinned,
      e.payload_json,
      ROW_NUMBER() OVER (
        PARTITION BY f.session_id
        ORDER BY CASE WHEN f.entry_id = '__title__' THEN 0 ELSE 1 END DESC, COALESCE(e.seq, -1) DESC, f.rowid DESC
      ) AS rn
    FROM session_fts f
    JOIN sessions s ON s.session_id = f.session_id
    LEFT JOIN session_entries e ON f.entry_id != '__title__' AND e.row_id = f.rowid
    WHERE session_fts MATCH ?
  )
  SELECT session_id, entry_id, title, updated_at, payload_json
  FROM ranked
  WHERE rn = 1
  ORDER BY pinned DESC, updated_at DESC, session_id ASC
  LIMIT ? OFFSET ?
`;

export function buildSearchSessionsFtsLikeSql(lowerFn: 'unicode_lower' | 'lower' = 'unicode_lower'): string {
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
      json_extract(e.payload_json, '$.content') AS matched_content,
      ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC) AS rn
    FROM session_fts f
    JOIN session_entries e ON f.entry_id != '__title__' AND e.row_id = f.rowid
    WHERE session_fts MATCH ?
      AND ${lowerFn}(coalesce(json_extract(e.payload_json, '$.content'), '')) LIKE ? ESCAPE '\\'
  ) m ON m.session_id = s.session_id AND m.rn = 1
  WHERE ${lowerFn}(s.title) LIKE ? ESCAPE '\\'
     OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\'
     OR m.session_id IS NOT NULL
  ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
  LIMIT ? OFFSET ?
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
      json_extract(e.payload_json, '$.content') AS matched_content,
      ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC) AS rn
    FROM session_entries e
    WHERE ${lowerFn}(coalesce(json_extract(e.payload_json, '$.content'), '')) LIKE ? ESCAPE '\\'
  ) m ON m.session_id = s.session_id AND m.rn = 1
  WHERE ${lowerFn}(s.title) LIKE ? ESCAPE '\\'
     OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\'
     OR m.session_id IS NOT NULL
  ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
  LIMIT ? OFFSET ?
`;
}

export const SQL_SEARCH_SESSIONS_FTS_LIKE = buildSearchSessionsFtsLikeSql();

export const SQL_SEARCH_SESSIONS_LIKE = buildSearchSessionsLikeSql();

export function tokenizeForFts(raw: string): string {
  // Insert spaces around CJK unified ideographs so SQLite unicode61 indexes CJK fast without heavy trigram write amplification
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(raw)
    ? raw.replace(/([\u3400-\u9fff\uf900-\ufaff])/g, ' $1 ')
    : raw;
}

export function buildFtsMatchQuery(raw: string): string {
  const segments = raw.trim().split(/\s+/).filter(Boolean);
  if (segments.length === 0) return '';
  const phrases: string[] = [];
  for (const segment of segments) {
    if (!/[\p{L}\p{N}]/u.test(segment)) continue;
    const tokenized = tokenizeForFts(segment).replace(/\s+/g, ' ').trim();
    if (!tokenized) continue;
    phrases.push(`"${tokenized.replace(/"/g, '""')}"`);
  }
  return phrases.join(' ');
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function requiresLikeFallback(raw: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(raw)) return true;
  return /[^\p{L}\p{N}\p{M}\s]/u.test(raw);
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
    addAnchor(`"${match[0].split('').join(' ')}"`);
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
