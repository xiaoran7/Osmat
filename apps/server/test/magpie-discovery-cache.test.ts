/**
 * Dedicated tests for per-store positive-only Magpie model discovery cache (`routes-v2.ts`).
 * Uses mocked `globalThis.fetch` with zero external network calls.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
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

  it('lists models from the path of the configured OpenAI-compatible base', async () => {
    const requested: string[] = [];
    globalThis.fetch = (async (input) => {
      requested.push(String(input));
      return modelsResponse(['openai/gpt-5']);
    }) as typeof fetch;
    for (const base of ['/openai', '/openai/v1/', '/v1beta/openai', '/v1/models']) {
      await discoverMagpieModelsReadOnly(new OsmatHubStore(), `https://gw.example.com${base}`, 'sk-list', undefined, { useCache: false });
    }
    expect(requested).toEqual([
      'https://gw.example.com/openai/models',
      'https://gw.example.com/openai/v1/models',
      'https://gw.example.com/v1beta/openai/models',
      'https://gw.example.com/v1/models',
    ]);
  });

  it('AgentHub and chat discover models on gateways that only serve /openai/v1/models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-openai-v1-'));
    const usedModels: string[] = [];
    const srv = createOsmatServer({
      port: 0, skipAdbProbe: true, workspaceDir: dir, dataDir: join(dir, 'data'), magpieUrl: 'https://gw.example.com/openai/v1',
      fetchImpl: async (input) =>
        String(input) === 'https://gw.example.com/openai/v1/models' ? modelsResponse(['openai/gpt-live']) : new Response('', { status: 404 }),
      streamTurnOverride: async (req) => {
        usedModels.push(req.model.id);
        return {
          ok: true, protocolUsed: 'openai-completions', stopReason: 'end_turn', text: 'ok', thinking: '', toolCalls: [],
          resolvedModel: req.model.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const { url } = await srv.start(0, '127.0.0.1');
    try {
      const listed = (await (await fetch(`${url}/v1/osmat-runner/models`)).json()) as { models: Array<{ id: string }> };
      expect(listed.models.map((m) => m.id)).toEqual(['openai/gpt-live']);
      invalidateMagpieDiscoveryCache();
      const run = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'openai-v1', prompt: 'hi', modelId: '' }),
      });
      expect(await run.text()).not.toContain('run_error');
      expect(usedModels[0]).toBe('openai/gpt-live');
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('invalidates both model discovery cache and tool preview promptCache only when Magpie plugin config save succeeds', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-magpie-sync-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-magpie-sync-ws-'));
    const upstreamBase = 'https://magpie-sync.example.com';
    let upstreamCalls = 0;
    let activeModelId = 'openai/model-v1';

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`${upstreamBase}/v1/models`)) {
        upstreamCalls += 1;
        return modelsResponse([activeModelId]);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      magpieUrl: upstreamBase,
      skipAdbProbe: true,
    });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      const sessionRes = await origFetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Magpie Cache Sync', workspacePath: wsDir }),
      });
      const { session } = (await sessionRes.json()) as { session: { sessionId: string } };

      const compilePrompt = async () => {
        const res = await origFetch(`${base}/v1/prompt/compile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: session.sessionId, workspacePath: wsDir }),
        });
        return (await res.json()) as {
          ok: boolean;
          fromCache: boolean;
          prompt: { registeredTools?: Array<{ name: string }> };
        };
      };

      const discoverCached = async () => {
        const res = await origFetch(`${base}/v1/magpie/discover?cached=1`);
        return (await res.json()) as { ok: boolean; connected: boolean; models: Array<{ id: string }> };
      };

      // 1) Warm up both model discovery cache and tool preview promptCache
      const disc1 = await discoverCached();
      expect(disc1.connected).toBe(true);
      expect(disc1.models.map((m) => m.id)).toEqual(['openai/model-v1']);
      expect(upstreamCalls).toBe(1);

      const disc2 = await discoverCached();
      expect(disc2.models.map((m) => m.id)).toEqual(['openai/model-v1']);
      expect(upstreamCalls).toBe(1);

      const prompt1 = await compilePrompt();
      expect(prompt1.fromCache).toBe(false);
      expect(prompt1.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(false);

      const prompt2 = await compilePrompt();
      expect(prompt2.fromCache).toBe(true);

      // 2) Rejected config save (:3430 -> HTTP 400) must NOT invalidate either cache
      activeModelId = 'openai/model-v2';
      const rejectedRes = await origFetch(`${base}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'http://127.0.0.1:3430',
          enabledMcpServers: ['docs'],
        }),
      });
      expect(rejectedRes.status).toBe(400);

      const discAfterReject = await discoverCached();
      expect(discAfterReject.models.map((m) => m.id)).toEqual(['openai/model-v1']);
      expect(upstreamCalls).toBe(1);

      const promptAfterReject = await compilePrompt();
      expect(promptAfterReject.fromCache).toBe(true);
      expect(promptAfterReject.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(false);

      // 3) Valid config save must invalidate BOTH model discovery cache and tool preview promptCache
      const savedRes = await origFetch(`${base}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'http://127.0.0.1:3425',
          enabledMcpServers: ['docs'],
        }),
      });
      expect(savedRes.status).toBe(200);

      const discAfterSave = await discoverCached();
      expect(discAfterSave.connected).toBe(true);
      expect(discAfterSave.models.map((m) => m.id)).toEqual(['openai/model-v2']);
      expect(upstreamCalls).toBe(2);

      const promptAfterSave = await compilePrompt();
      expect(promptAfterSave.fromCache).toBe(false);
      expect(promptAfterSave.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(true);
    } finally {
      await srv.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('forwards Cloudflare Access headers across all discovery routes when enabled and omits them when disabled', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-cf-headers-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-cf-headers-ws-'));
    const upstreamBase = 'https://cf-gw.example.com';
    const seenAuthRequests: Array<{ url: string; cfId: string | null; cfSec: string | null }> = [];
    const streamedModels: string[] = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const cfId = headers.get('CF-Access-Client-Id');
      const cfSec = headers.get('CF-Access-Client-Secret');
      seenAuthRequests.push({ url, cfId, cfSec });
      if (cfId !== 'cf-id-live' || cfSec !== 'cf-sec-live') {
        return new Response(JSON.stringify({ error: 'cf_access_required' }), { status: 403 });
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'custom/cf-live-model', owned_by: 'custom', context_window: 200_000 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      magpieUrl: upstreamBase,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
      streamTurnOverride: async (req) => {
        streamedModels.push(req.model.id);
        return {
          ok: true,
          protocolUsed: 'openai-completions',
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'custom',
          ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const { url } = await srv.start(0, '127.0.0.1');
    try {
      const saveRes = await origFetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: true,
          cfClientId: 'cf-id-live',
          cfClientSecret: 'cf-sec-live',
        }),
      });
      expect(saveRes.status).toBe(200);

      // 1) GET /v1/product/bootstrap
      const bootRes = await origFetch(`${url}/v1/product/bootstrap?refresh=1`);
      expect(bootRes.status).toBe(200);
      const bootJson = (await bootRes.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
      expect(bootJson.magpieConnected).toBe(true);
      expect(bootJson.models.map((m) => m.id)).toEqual(['custom/cf-live-model']);

      // 2) GET /v1/magpie/discover
      const discRes = await origFetch(`${url}/v1/magpie/discover`);
      expect(discRes.status).toBe(200);
      const discJson = (await discRes.json()) as { connected: boolean; models: Array<{ id: string }> };
      expect(discJson.connected).toBe(true);
      expect(discJson.models.map((m) => m.id)).toEqual(['custom/cf-live-model']);

      // 3) POST /v1/prompt/compile (prompt preview)
      const prevCount = seenAuthRequests.length;
      const compileRes = await origFetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'custom/cf-live-model', workspacePath: wsDir }),
      });
      expect(compileRes.status).toBe(200);
      expect(seenAuthRequests.length).toBeGreaterThan(prevCount);
      expect(seenAuthRequests.at(-1)?.cfId).toBe('cf-id-live');
      expect(seenAuthRequests.at(-1)?.cfSec).toBe('cf-sec-live');

      // 4) POST /v1/runs/stream (auto-model discovery + explicit model resolution)
      const autoRunRes = await origFetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'cf-auto', prompt: 'hello', modelId: '' }),
      });
      expect(autoRunRes.status).toBe(200);
      expect(await autoRunRes.text()).not.toContain('run_error');
      expect(streamedModels[0]).toBe('custom/cf-live-model');

      const explicitRunRes = await origFetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'cf-explicit', prompt: 'hello', modelId: 'custom/cf-live-model' }),
      });
      expect(explicitRunRes.status).toBe(200);
      expect(await explicitRunRes.text()).not.toContain('run_error');
      expect(streamedModels[1]).toBe('custom/cf-live-model');

      // 5) GET /v1/osmat-runner/models
      const runnerModelsRes = await origFetch(`${url}/v1/osmat-runner/models`);
      expect(runnerModelsRes.status).toBe(200);
      const runnerModelsJson = (await runnerModelsRes.json()) as { models: Array<{ id: string }> };
      expect(runnerModelsJson.models.map((m) => m.id)).toEqual(['custom/cf-live-model']);

      expect(seenAuthRequests.every((r) => r.cfId === 'cf-id-live' && r.cfSec === 'cf-sec-live')).toBe(true);

      // 6) Disabled plugin must NOT send Access headers on any discovery route
      const disableRes = await origFetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);
      seenAuthRequests.length = 0;

      const disabledBoot = (await (await origFetch(`${url}/v1/product/bootstrap?refresh=1`)).json()) as {
        magpieConnected: boolean;
        models: Array<{ id: string }>;
      };
      expect(disabledBoot.magpieConnected).toBe(false);
      expect(disabledBoot.models).toEqual([]);

      const disabledDisc = (await (await origFetch(`${url}/v1/magpie/discover`)).json()) as { connected: boolean };
      expect(disabledDisc.connected).toBe(false);

      await origFetch(`${url}/v1/osmat-runner/models`);
      expect(seenAuthRequests.length).toBeGreaterThanOrEqual(3);
      expect(seenAuthRequests.every((r) => r.cfId === null && r.cfSec === null)).toBe(true);
    } finally {
      await srv.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('invalidates bootstrap ETag on same-count model swap and writes through or evicts discovery cache on forced refresh', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-boot-refresh-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-boot-refresh-ws-'));
    const upstreamBase = 'https://boot-refresh.example.com';
    let upstreamCalls = 0;
    let mode: 'alpha' | 'beta' | 'down' = 'alpha';

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`${upstreamBase}/v1/models`)) {
        upstreamCalls += 1;
        if (mode === 'down') {
          return new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 503 });
        }
        return modelsResponse([mode === 'alpha' ? 'openai/model-alpha' : 'openai/model-beta']);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      magpieUrl: upstreamBase,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      // 1) Initial bootstrap populates discovery cache and response ETag
      const boot1Res = await origFetch(`${base}/v1/product/bootstrap`);
      expect(boot1Res.status).toBe(200);
      const etag1 = boot1Res.headers.get('etag');
      const boot1 = (await boot1Res.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
      expect(boot1.magpieConnected).toBe(true);
      expect(boot1.models.map((m) => m.id)).toEqual(['openai/model-alpha']);
      expect(upstreamCalls).toBe(1);

      // 2) Same-count catalog swap + forced refresh returns new model IDs and new ETag
      mode = 'beta';
      const refreshRes = await origFetch(`${base}/v1/product/bootstrap?refresh=1`, {
        headers: etag1 ? { 'If-None-Match': etag1 } : {},
      });
      expect(refreshRes.status).toBe(200);
      const etag2 = refreshRes.headers.get('etag');
      expect(etag2).not.toBe(etag1);
      const refreshed = (await refreshRes.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
      expect(refreshed.magpieConnected).toBe(true);
      expect(refreshed.models.map((m) => m.id)).toEqual(['openai/model-beta']);
      expect(upstreamCalls).toBe(2);

      // 3) Subsequent normal bootstrap reads updated catalog from cache (no extra upstream call)
      const bootAfterRefresh = (await (await origFetch(`${base}/v1/product/bootstrap`)).json()) as {
        magpieConnected: boolean;
        models: Array<{ id: string }>;
      };
      expect(bootAfterRefresh.magpieConnected).toBe(true);
      expect(bootAfterRefresh.models.map((m) => m.id)).toEqual(['openai/model-beta']);
      expect(upstreamCalls).toBe(2);

      // 4) Failed forced refresh evicts stale cache entry instead of serving stale beta on next bootstrap
      mode = 'down';
      const failedRefresh = (await (await origFetch(`${base}/v1/product/bootstrap?refresh=1`)).json()) as {
        magpieConnected: boolean;
        models: Array<{ id: string }>;
      };
      expect(failedRefresh.magpieConnected).toBe(false);
      expect(failedRefresh.models).toEqual([]);
      expect(upstreamCalls).toBe(3);

      const bootAfterEvict = (await (await origFetch(`${base}/v1/product/bootstrap`)).json()) as {
        magpieConnected: boolean;
        models: Array<{ id: string }>;
      };
      expect(bootAfterEvict.magpieConnected).toBe(false);
      expect(bootAfterEvict.models).toEqual([]);
      expect(upstreamCalls).toBe(4);
    } finally {
      await srv.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
