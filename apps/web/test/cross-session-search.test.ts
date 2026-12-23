import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import {
  dedupeAndAppendSearchHits,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../src/state/sessionSearchClient';
import { resolveLeafIdContainingEntry } from '../src/state/productSessionTree';

describe('cross-session search client and branch jump resolution', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('gates cross-session search strictly to server-hub and android-standalone modes', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    expect(supportsCrossSessionSearch('server-hub')).toBe(true);
    expect(supportsCrossSessionSearch('android-standalone')).toBe(true);
    expect(supportsCrossSessionSearch('browser-local')).toBe(false);
    expect(supportsCrossSessionSearch('platform-gateway')).toBe(false);

    const localRes = await searchProductSessions({ query: 'SQLite', connectionMode: 'browser-local' });
    const gatewayRes = await searchProductSessions({ query: 'SQLite', connectionMode: 'platform-gateway' });

    expect(localRes.ok).toBe(true);
    expect(localRes.hits).toEqual([]);
    expect(gatewayRes.ok).toBe(true);
    expect(gatewayRes.hits).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('calls GET /v1/sessions/search with q, limit, and offset and parses paginated hits', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'SQLite FTS5',
      hits: [
        {
          sessionId: 'sess-1',
          title: '排查安卓回环搜索 404',
          updatedAt: '2026-12-23T14:20:00.000Z',
          snippet: '建议在本地索引层改用 SQLite FTS5 虚表承载全文检索',
          entryId: 'entry-2',
        },
      ],
      count: 1,
      offset: 20,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await searchProductSessions({
      query: '  SQLite FTS5  ',
      limit: 20,
      offset: 20,
      connectionMode: 'server-hub',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0]?.[0] ?? '');
    expect(calledUrl).toContain('/v1/sessions/search?');
    expect(calledUrl).toContain('q=SQLite+FTS5');
    expect(calledUrl).toContain('limit=20');
    expect(calledUrl).toContain('offset=20');
    expect(res.ok).toBe(true);
    expect(res.count).toBe(1);
    expect(res.offset).toBe(20);
    expect(res.limit).toBe(20);
    expect(res.hits[0]).toEqual({
      sessionId: 'sess-1',
      title: '排查安卓回环搜索 404',
      updatedAt: '2026-12-23T14:20:00.000Z',
      snippet: '建议在本地索引层改用 SQLite FTS5 虚表承载全文检索',
      entryId: 'entry-2',
    });
  });

  it('does not permanently blacklist search after a 404 and respects per-caller AbortController', async () => {
    let callCount = 0;
    const fetchSpy = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ ok: false, error: 'not_found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(JSON.stringify({
        ok: true,
        query: 'FTS5',
        hits: [{ sessionId: 'sess-2', title: 'Recovery', updatedAt: '2026-12-23T15:00:00.000Z', snippet: 'FTS5 ok', entryId: 'e-9' }],
        count: 1,
        offset: 0,
        limit: 20,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const first = await searchProductSessions({ query: 'FTS5', connectionMode: 'android-standalone' });
    expect(first.ok).toBe(false);
    expect(first.status).toBe(404);
    expect(first.hits).toEqual([]);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const aborted = await searchProductSessions({
      query: 'FTS5',
      connectionMode: 'android-standalone',
      signal: abortedCtrl.signal,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.aborted).toBe(true);

    // Subsequent call still executes (no 404 blacklist)
    const recovered = await searchProductSessions({ query: 'FTS5', connectionMode: 'android-standalone' });
    expect(recovered.ok).toBe(true);
    expect(recovered.hits).toHaveLength(1);
    expect(recovered.hits[0]?.entryId).toBe('e-9');
  });

  it('deduplicates paginated hits by sessionId + entryId when appending pages', () => {
    const page1: SessionSearchHit[] = [
      { sessionId: 's1', entryId: 'e1', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'alpha' },
      { sessionId: 's1', entryId: 'e2', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'beta' },
    ];
    const page2: SessionSearchHit[] = [
      { sessionId: 's1', entryId: 'e2', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'beta duplicate' },
      { sessionId: 's2', entryId: 'e1', title: 'Two', updatedAt: '2026-12-23T09:00:00Z', snippet: 'gamma' },
      { sessionId: 's3', title: 'Title match', updatedAt: '2026-12-23T08:00:00Z', snippet: 'Title match' },
    ];
    const merged = dedupeAndAppendSearchHits(page1, page2);
    expect(merged.map((h) => `${h.sessionId}:${h.entryId ?? ''}`)).toEqual([
      's1:e1',
      's1:e2',
      's2:e1',
      's3:',
    ]);
  });

  it('resolves deepest leaf for an entry on an inactive branch and detects active-branch entries', () => {
    const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant'): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-23T10:00:00.000Z',
      kind,
      harnessMode: 'pi-sovereign',
      content: `content-${id}`,
    });
    // Tree: u1 -> a1 -> u2_branchA -> a2_branchA
    //          \-> a1_branchB -> u2_branchB -> a2_branchB (active)
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user'),
      mk('a1', 'u1', 'assistant'),
      mk('u2_a', 'a1', 'user'),
      mk('a2_a', 'u2_a', 'assistant'),
      mk('a1_b', 'u1', 'assistant'),
      mk('u2_b', 'a1_b', 'user'),
      mk('a2_b', 'u2_b', 'assistant'),
    ];

    // Entry on active branch (a2_b)
    expect(resolveLeafIdContainingEntry(entries, 'a1_b', 'a2_b')).toEqual({
      found: true,
      onActiveBranch: true,
      targetLeafId: null,
    });

    // Entry on inactive branch (a1) resolves to deepest descendant leaf (a2_a)
    expect(resolveLeafIdContainingEntry(entries, 'a1', 'a2_b')).toEqual({
      found: true,
      onActiveBranch: false,
      targetLeafId: 'a2_a',
    });

    // Missing entry
    expect(resolveLeafIdContainingEntry(entries, 'nonexistent', 'a2_b')).toEqual({
      found: false,
      onActiveBranch: false,
      targetLeafId: null,
    });
  });
});
