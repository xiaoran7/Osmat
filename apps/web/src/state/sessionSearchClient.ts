/**
 * Osmat — Cross-Session Full-Text Search API Client (`sessionSearchClient.ts`).
 * Split from `productApiClient.ts` to keep every file well below the 800-line limit.
 * Author: Tanner
 */
import type { ConnectionRuntimeMode } from '../types/product';
import { resolveHubApiUrl } from './productApiClient';
import { fetchWithLoopbackTokenRetry } from './productSseReplayRecovery';

export const DEFAULT_SESSION_SEARCH_LIMIT = 20;
export const DEFAULT_HITS_PER_SESSION = 5;
const SEARCH_TIMEOUT_MS = 6_000;

export type SessionSearchRoleFilter = 'all' | 'user' | 'assistant' | 'tool';
export type SessionSearchTimeFilter = 'all' | 'today' | '7d' | '30d';

export interface SessionSearchFilters {
  role?: SessionSearchRoleFilter;
  updatedAfter?: string;
  workspacePath?: string;
  groupId?: string;
  modelId?: string;
  includeArchived?: boolean;
  hitsPerSession?: number;
}

export interface SessionSearchMatch {
  entryId?: string;
  role?: string;
  snippet: string;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  snippet: string;
  entryId?: string;
  role?: string;
  matchCount?: number;
  matches?: SessionSearchMatch[];
}

export function resolveUpdatedAfterIso(timeFilter: SessionSearchTimeFilter, nowMs = Date.now()): string | undefined {
  if (timeFilter === 'all') return undefined;
  if (timeFilter === 'today') {
    const now = new Date(nowMs);
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  }
  const days = timeFilter === '7d' ? 7 : 30;
  return new Date(nowMs - days * 86_400_000).toISOString();
}

export function resolveUpdatedAfterMs(timeFilter: SessionSearchTimeFilter, nowMs = Date.now()): number | undefined {
  const iso = resolveUpdatedAfterIso(timeFilter, nowMs);
  return iso ? Date.parse(iso) : undefined;
}

export function formatSearchRoleLabel(role: string | undefined, isEn: boolean): string {
  if (!role) return '';
  if (role === 'user') return isEn ? 'User' : '用户';
  if (role === 'assistant') return isEn ? 'Assistant' : '助手';
  if (role === 'tool' || role === 'tool_call' || role === 'tool_result') return isEn ? 'Tool' : '工具';
  return '';
}

export interface SessionSearchResponse {
  ok: boolean;
  query: string;
  hits: SessionSearchHit[];
  count: number;
  offset: number;
  limit: number;
  status?: number;
  aborted?: boolean;
}

export function supportsCrossSessionSearch(mode: ConnectionRuntimeMode): boolean {
  return mode === 'server-hub' || mode === 'android-standalone';
}

export function dedupeAndAppendSearchHits(
  existing: readonly SessionSearchHit[],
  incoming: readonly SessionSearchHit[],
): SessionSearchHit[] {
  if (incoming.length === 0) return existing.length === 0 ? [] : [...existing];
  const seen = new Set<string>();
  const out: SessionSearchHit[] = [];
  for (const hit of existing) {
    const key = `${hit.sessionId}\0${hit.entryId ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(hit);
    }
  }
  for (const hit of incoming) {
    const key = `${hit.sessionId}\0${hit.entryId ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(hit);
    }
  }
  return out;
}

function normalizeSearchMatch(raw: unknown): SessionSearchMatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const snippet = typeof obj.snippet === 'string' ? obj.snippet : '';
  const entryId = typeof obj.entryId === 'string' && obj.entryId.trim() ? obj.entryId.trim() : undefined;
  const role = typeof obj.role === 'string' && obj.role.trim() ? obj.role.trim() : undefined;
  if (!snippet && !entryId) return null;
  return {
    ...(entryId ? { entryId } : {}),
    ...(role ? { role } : {}),
    snippet,
  };
}

function normalizeSearchHit(raw: unknown): SessionSearchHit | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!sessionId) return null;
  const title = typeof obj.title === 'string' ? obj.title : '';
  const updatedAt = typeof obj.updatedAt === 'string'
    ? obj.updatedAt
    : typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? new Date(obj.updatedAt).toISOString()
      : '';
  const snippet = typeof obj.snippet === 'string' ? obj.snippet : '';
  const entryId = typeof obj.entryId === 'string' && obj.entryId.trim() ? obj.entryId.trim() : undefined;
  const role = typeof obj.role === 'string' && obj.role.trim() ? obj.role.trim() : undefined;
  const matchCount = typeof obj.matchCount === 'number' && Number.isFinite(obj.matchCount) && obj.matchCount >= 1
    ? Math.trunc(obj.matchCount)
    : undefined;
  const rawMatches = Array.isArray(obj.matches)
    ? obj.matches.map(normalizeSearchMatch).filter((m): m is SessionSearchMatch => m !== null)
    : undefined;
  return {
    sessionId,
    title,
    updatedAt,
    snippet,
    ...(entryId ? { entryId } : {}),
    ...(role ? { role } : {}),
    ...(matchCount !== undefined ? { matchCount } : {}),
    ...(rawMatches && rawMatches.length > 0 ? { matches: rawMatches } : {}),
  };
}

export async function searchProductSessions(params: SessionSearchFilters & {
  query: string;
  limit?: number;
  offset?: number;
  connectionMode: ConnectionRuntimeMode;
  signal?: AbortSignal;
}): Promise<SessionSearchResponse> {
  const query = params.query.trim();
  const limit = Math.max(1, Math.min(100, Math.trunc(params.limit ?? DEFAULT_SESSION_SEARCH_LIMIT)));
  const offset = Math.max(0, Math.trunc(params.offset ?? 0));

  if (!supportsCrossSessionSearch(params.connectionMode) || !query) {
    return { ok: true, query, hits: [], count: 0, offset, limit };
  }

  const qs = new URLSearchParams({
    q: query,
    limit: String(limit),
    offset: String(offset),
  });
  if (params.role && params.role !== 'all') qs.set('role', params.role);
  if (params.updatedAfter?.trim()) qs.set('updatedAfter', params.updatedAfter.trim());
  if (params.workspacePath?.trim()) qs.set('workspacePath', params.workspacePath.trim());
  if (params.groupId?.trim()) qs.set('groupId', params.groupId.trim());
  if (params.modelId?.trim()) qs.set('modelId', params.modelId.trim());
  if (typeof params.includeArchived === 'boolean') qs.set('includeArchived', String(params.includeArchived));
  if (typeof params.hitsPerSession === 'number' && Number.isFinite(params.hitsPerSession) && params.hitsPerSession >= 1) {
    qs.set('hitsPerSession', String(Math.min(20, Math.trunc(params.hitsPerSession))));
  }
  const url = resolveHubApiUrl(`/v1/sessions/search?${qs.toString()}`);

  const timeoutCtrl = new AbortController();
  const timer = globalThis.setTimeout(() => timeoutCtrl.abort(), SEARCH_TIMEOUT_MS);
  const callerSignal = params.signal;
  const onCallerAbort = () => timeoutCtrl.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      globalThis.clearTimeout(timer);
      return { ok: false, query, hits: [], count: 0, offset, limit, status: 0, aborted: true };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const res = await fetchWithLoopbackTokenRetry(url, { method: 'GET', signal: timeoutCtrl.signal });
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!res.ok || !contentType.includes('application/json')) {
      return { ok: false, query, hits: [], count: 0, offset, limit, status: res.status };
    }
    const payload = (await res.json()) as Record<string, unknown>;
    const rawHits = Array.isArray(payload.hits) ? payload.hits : [];
    const hits = rawHits.map(normalizeSearchHit).filter((h): h is SessionSearchHit => h !== null);
    const parsedOffset = typeof payload.offset === 'number' && Number.isFinite(payload.offset) ? payload.offset : offset;
    const parsedLimit = typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? payload.limit : limit;
    const parsedQuery = typeof payload.query === 'string' ? payload.query : query;
    return {
      ok: payload.ok !== false,
      query: parsedQuery,
      hits,
      count: typeof payload.count === 'number' && Number.isFinite(payload.count) ? payload.count : hits.length,
      offset: parsedOffset,
      limit: parsedLimit,
      status: res.status,
    };
  } catch {
    const aborted = Boolean(callerSignal?.aborted);
    return { ok: false, query, hits: [], count: 0, offset, limit, status: 0, aborted };
  } finally {
    globalThis.clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}
