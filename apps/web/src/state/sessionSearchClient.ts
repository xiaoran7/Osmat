/**
 * Osmat — Cross-Session Full-Text Search API Client (`sessionSearchClient.ts`).
 * Split from `productApiClient.ts` to keep every file well below the 800-line limit.
 * Author: Tanner
 */
import type { ConnectionRuntimeMode } from '../types/product';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from './productApiClient';

export const DEFAULT_SESSION_SEARCH_LIMIT = 20;
const SEARCH_TIMEOUT_MS = 6_000;

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  snippet: string;
  entryId?: string;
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
  return { sessionId, title, updatedAt, snippet, ...(entryId ? { entryId } : {}) };
}

export async function searchProductSessions(params: {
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
    const init = withAndroidLoopbackAuth(url, { method: 'GET', signal: timeoutCtrl.signal });
    const res = await fetch(url, init);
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
