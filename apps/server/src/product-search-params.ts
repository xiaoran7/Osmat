/**
 * Osmat Session Search Query Parameters, Validation & In-Memory Fallback (`product-search-params.ts`).
 * Extracted from `routes-product.ts` and `product-store-helpers.ts` to keep every module cohesive and below 800 lines.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import { extractRawSnippet, type SessionSearchHit, type SessionSearchMatch } from './product-sqlite-search.js';

export type SessionSearchRole = 'user' | 'assistant' | 'tool';

export const MAX_HITS_PER_SESSION = 20;

export interface SessionSearchOptions {
  role?: SessionSearchRole;
  updatedAfter?: string;
  workspacePath?: string;
  groupId?: string;
  modelId?: string;
  includeArchived?: boolean;
  hitsPerSession?: number;
}

export type ParsedSessionSearchRequest =
  | {
      ok: true;
      query: string;
      limit: number;
      offset: number;
      options: SessionSearchOptions;
    }
  | {
      ok: false;
      error: 'invalid_search_param';
      message: string;
    };

const VALID_ROLES = new Set(['all', 'user', 'assistant', 'tool']);

function parseStrictInt(raw: string): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parseUpdatedAfterParam(raw: string): string | null {
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms < 0) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseOptionalBoolParam(raw: string): boolean | null {
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0') return false;
  return null;
}

export function parseSessionSearchRequest(searchParams: URLSearchParams): ParsedSessionSearchRequest {
  const query = (searchParams.get('q') ?? '').trim();

  const limitRaw = Number.parseInt(searchParams.get('limit') ?? '20', 10);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 20;

  const offsetRaw = Number.parseInt(searchParams.get('offset') ?? '0', 10);
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;

  const options: SessionSearchOptions = {};

  const roleParam = searchParams.get('role')?.trim().toLowerCase();
  if (roleParam) {
    if (!VALID_ROLES.has(roleParam)) {
      return {
        ok: false,
        error: 'invalid_search_param',
        message: 'Invalid "role" parameter; expected one of: all, user, assistant, tool.',
      };
    }
    if (roleParam !== 'all') {
      options.role = roleParam as SessionSearchRole;
    }
  }

  const updatedAfterParam = searchParams.get('updatedAfter')?.trim();
  if (updatedAfterParam) {
    const normalized = parseUpdatedAfterParam(updatedAfterParam);
    if (!normalized) {
      return {
        ok: false,
        error: 'invalid_search_param',
        message: 'Invalid "updatedAfter" parameter; expected an ISO-8601 timestamp or epoch milliseconds.',
      };
    }
    options.updatedAfter = normalized;
  }

  const workspacePath = searchParams.get('workspacePath')?.trim();
  if (workspacePath) options.workspacePath = workspacePath;

  const groupId = searchParams.get('groupId')?.trim();
  if (groupId) options.groupId = groupId;

  const modelId = searchParams.get('modelId')?.trim();
  if (modelId) options.modelId = modelId;

  const includeArchivedParam = searchParams.get('includeArchived')?.trim();
  if (includeArchivedParam) {
    const parsed = parseOptionalBoolParam(includeArchivedParam);
    if (parsed === null) {
      return {
        ok: false,
        error: 'invalid_search_param',
        message: 'Invalid "includeArchived" parameter; expected true, false, 1, or 0.',
      };
    }
    options.includeArchived = parsed;
  }

  const hitsPerSessionParam = searchParams.get('hitsPerSession')?.trim();
  if (hitsPerSessionParam) {
    const parsed = parseStrictInt(hitsPerSessionParam);
    if (parsed === null || parsed < 1 || parsed > MAX_HITS_PER_SESSION) {
      return {
        ok: false,
        error: 'invalid_search_param',
        message: `Invalid "hitsPerSession" parameter; expected an integer between 1 and ${MAX_HITS_PER_SESSION}.`,
      };
    }
    options.hitsPerSession = parsed;
  }

  return { ok: true, query, limit, offset, options };
}

export function normalizeHitsPerSession(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(MAX_HITS_PER_SESSION, Math.trunc(raw)));
}

export function hasActiveSearchFilters(options?: SessionSearchOptions): boolean {
  if (!options) return false;
  return Boolean(
    options.role
    || options.updatedAfter
    || options.workspacePath
    || options.groupId
    || options.modelId
    || options.includeArchived === false,
  );
}

export function matchesEntryRole(kind: string, role?: SessionSearchRole): boolean {
  if (!role) return true;
  if (role === 'user') return kind === 'user';
  if (role === 'assistant') return kind === 'assistant';
  return kind === 'tool_call' || kind === 'tool_result';
}

export function searchSessionsInMemory(
  sessions: Iterable<PersistentChatSession>,
  query: string,
  limit = 20,
  offset = 0,
  options?: SessionSearchOptions,
): SessionSearchHit[] {
  const clean = query.trim();
  if (!clean) return [];
  const capped = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(limit) ? limit : 20)));
  const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const hitsPerSession = normalizeHitsPerSession(options?.hitsPerSession);
  const role = options?.role;
  const updatedAfter = options?.updatedAfter;
  const workspacePath = options?.workspacePath;
  const groupId = options?.groupId;
  const modelId = options?.modelId;
  const includeArchived = options?.includeArchived;
  const lower = clean.toLowerCase();

  const ordered = Array.from(sessions).sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const byTime = b.updatedAt.localeCompare(a.updatedAt);
    return byTime !== 0 ? byTime : a.sessionId.localeCompare(b.sessionId);
  });

  const hits: SessionSearchHit[] = [];
  for (const s of ordered) {
    if (includeArchived === false && s.archived) continue;
    if (workspacePath && s.workspacePath !== workspacePath) continue;
    if (groupId && s.groupId !== groupId) continue;
    if (modelId && s.modelId !== modelId) continue;
    if (updatedAfter && s.updatedAt < updatedAfter) continue;

    let matchCount = 0;
    const matches: SessionSearchMatch[] = [];
    for (let i = s.entries.length - 1; i >= 0; i -= 1) {
      const e = s.entries[i]!;
      if (!matchesEntryRole(e.kind, role)) continue;
      const content = e.content ?? '';
      if (!content.toLowerCase().includes(lower)) continue;
      matchCount += 1;
      if (matches.length < hitsPerSession) {
        matches.push({
          entryId: e.id,
          role: e.kind,
          snippet: extractRawSnippet(content, clean, 180),
        });
      }
    }

    if (matchCount > 0 && matches.length > 0) {
      const primary = matches[0]!;
      hits.push({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
        ...(primary.entryId ? { entryId: primary.entryId } : {}),
        ...(primary.role ? { role: primary.role } : {}),
        snippet: primary.snippet,
        matchCount,
        matches,
      });
    } else if (!role && s.title.toLowerCase().includes(lower)) {
      const snippet = extractRawSnippet(s.title, clean, 180);
      hits.push({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
        snippet,
        matchCount: 1,
        matches: [{ snippet }],
      });
    }

    if (hits.length >= safeOffset + capped) break;
  }

  return hits.slice(safeOffset, safeOffset + capped);
}
