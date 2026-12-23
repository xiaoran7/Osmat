/**
 * Dedicated tests for per-store positive-only Magpie model discovery cache (`routes-v2.ts`).
 * Uses mocked `globalThis.fetch` with zero external network calls.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { OsmatHubStore } from '../src/store.js';

function modelsResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@osmat/server Magpie discovery cache (per-store, positive-only)', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    invalidateMagpieDiscoveryCache();
  });

  it('does not poison normal 3500ms probes or other stores when a fast-mode 800ms probe times out, and does not coalesce across timeout tiers', async () => {
    let calls = 0;
    globalThis.fetch = (async (_input, init) => {
      calls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 90);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
      return modelsResponse(['openai/gpt-5']);
    }) as typeof fetch;

    const storeA = new OsmatHubStore();
    const storeB = new OsmatHubStore();
    const endpoint = 'https://timeout-tier.example.com';

    // Concurrent fast-tier (50ms) and normal-tier (3500ms) probes must not coalesce
    const [fastRes, normalRes] = await Promise.all([
      discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-tier', undefined, {
        useCache: true,
        allowStale: true,
        timeoutMs: 50,
      }),
      discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-tier', undefined, {
        useCache: true,
        allowStale: true,
        timeoutMs: 3_500,
      }),
    ]);

    expect(fastRes.connected).toBe(false);
    expect(normalRes.connected).toBe(true);
    expect(normalRes.models.map((m) => m.id)).toEqual(['openai/gpt-5']);
    expect(calls).toBe(2);

    // Sequential fast-mode timeout on storeB must not poison an immediate 3500ms probe on storeB or storeA
    const storeBFast = await discoverMagpieModelsReadOnly(storeB, endpoint, 'sk-tier', undefined, {
      useCache: true,
      allowStale: true,
      timeoutMs: 50,
    });
    expect(storeBFast.connected).toBe(false);

    const storeBNormal = await discoverMagpieModelsReadOnly(storeB, endpoint, 'sk-tier', undefined, {
      useCache: true,
      allowStale: true,
      timeoutMs: 3_500,
    });
    expect(storeBNormal.connected).toBe(true);
    expect(storeBNormal.models.map((m) => m.id)).toEqual(['openai/gpt-5']);
  });

  it('never caches transient HTTP 503 errors and preserves healthy stale catalogs on failed SWR refreshes', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    let mode: '503' | 'v1' | 'v2' = '503';
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (mode === '503') {
        return new Response(JSON.stringify({ error: { message: 'temporarily unavailable' } }), { status: 503 });
      }
      return modelsResponse(mode === 'v1' ? ['openai/model-v1'] : ['openai/model-v2']);
    }) as typeof fetch;

    const store = new OsmatHubStore();
    const endpoint = 'https://swr-guard.example.com';

    // 1) Initial transient 503 must not be cached
    const first503 = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr');
    expect(first503.connected).toBe(false);
    expect(first503.upstreamStatus).toBe(503);

    mode = 'v1';
    const recovered = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr');
    expect(recovered.connected).toBe(true);
    expect(recovered.models.map((m) => m.id)).toEqual(['openai/model-v1']);
    expect(calls).toBe(2);

    // 2) Within 15s fresh TTL, cache hits without upstream calls
    for (let i = 0; i < 4; i += 1) {
      const hit = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr');
      expect(hit.connected).toBe(true);
      expect(hit.models.map((m) => m.id)).toEqual(['openai/model-v1']);
    }
    expect(calls).toBe(2);

    // 3) Advance into stale window (20s > 15s TTL, < 120s stale) while upstream returns 503
    nowMs += 20_000;
    mode = '503';
    const staleWhileError = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(staleWhileError.connected).toBe(true);
    expect(staleWhileError.models.map((m) => m.id)).toEqual(['openai/model-v1']);
    // Let background SWR 503 settle
    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toBe(3);

    // Existing healthy stale catalog must remain intact after failed SWR refresh
    nowMs += 5_000;
    mode = 'v2';
    const stillStale = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(stillStale.connected).toBe(true);
    expect(stillStale.models.map((m) => m.id)).toEqual(['openai/model-v1']);
    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toBe(4);

    // Successful background SWR refresh replaces the stale entry with fresh v2
    const refreshed = await discoverMagpieModelsReadOnly(store, endpoint, 'sk-swr', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(refreshed.connected).toBe(true);
    expect(refreshed.models.map((m) => m.id)).toEqual(['openai/model-v2']);
    expect(calls).toBe(4);
  });

  it('isolates cache entries per OsmatHubStore and by extraHeaders digest, and scopes store invalidation', async () => {
    let calls = 0;
    globalThis.fetch = (async (_input, init) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const acct = headers['X-Magpie-Account'] ?? headers['x-magpie-account'] ?? 'default';
      return modelsResponse([`openai/model-${acct}-${calls}`]);
    }) as typeof fetch;

    const storeA = new OsmatHubStore();
    const storeB = new OsmatHubStore();
    const endpoint = 'https://isolation.example.com';

    // Different stores do not share cached results
    const resA1 = await discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-iso');
    const resB1 = await discoverMagpieModelsReadOnly(storeB, endpoint, 'sk-iso');
    expect(resA1.models[0]?.id).toBe('openai/model-default-1');
    expect(resB1.models[0]?.id).toBe('openai/model-default-2');

    // Invalidating storeA does not invalidate storeB
    invalidateMagpieDiscoveryCache(storeA);
    const resB2 = await discoverMagpieModelsReadOnly(storeB, endpoint, 'sk-iso');
    expect(resB2.models[0]?.id).toBe('openai/model-default-2');
    expect(calls).toBe(2);

    const resA2 = await discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-iso');
    expect(resA2.models[0]?.id).toBe('openai/model-default-3');
    expect(calls).toBe(3);

    // Different extraHeaders do not share cache entries
    const hdr1 = await discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-iso', undefined, {
      extraHeaders: { 'X-Magpie-Account': 'acct-a', 'CF-Access-Client-Id': 'id-1' },
    });
    const hdr2 = await discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-iso', undefined, {
      extraHeaders: { 'X-Magpie-Account': 'acct-b', 'CF-Access-Client-Id': 'id-1' },
    });
    expect(hdr1.models[0]?.id).toBe('openai/model-acct-a-4');
    expect(hdr2.models[0]?.id).toBe('openai/model-acct-b-5');

    // Reordered / case-variant equivalent extraHeaders hit the same cache entry
    const hdr1Again = await discoverMagpieModelsReadOnly(storeA, endpoint, 'sk-iso', undefined, {
      extraHeaders: { 'cf-access-client-id': 'id-1', 'x-magpie-account': 'acct-a' },
    });
    expect(hdr1Again.models[0]?.id).toBe('openai/model-acct-a-4');
    expect(calls).toBe(5);
  });
});
