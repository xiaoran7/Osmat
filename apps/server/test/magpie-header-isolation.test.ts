/**
 * Isolation tests for live per-turn Magpie model headers and explicit empty probe fields.
 * - Verifies mid-run Magpie disable or credential revocation immediately strips `X-Magpie-Account`
 *   and `CF-Access-*` headers on turn 2+ and post-run `suggestNextPrompt`.
 * - Verifies same-origin `POST /v1/plugins/magpie/probe` treats explicit `""` / whitespace strings
 *   for `cfClientId` and `cfClientSecret` as intentional clears while preserving omitted and masked
 *   placeholder compatibility.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamWireModelTurn } from '@osmat/plugins';
import type { WireStreamFn, WireTurnRequest } from '@osmat/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachGatewayAdapterToStreamTurn,
  resolveGatewayAdapter,
} from '../src/gateway-adapter-resolver.js';
import { MagpiePluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { wrapStreamTurnWithLiveMagpieHeaders } from '../src/magpie-plugin-adapter.js';
import { MagpiePluginLifecycleHost } from '../src/magpie-plugin-lifecycle.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const SAVED_MAGPIE_ORIGIN = 'https://magpie-live.example.com';

const TEST_ANTHROPIC_MODEL = {
  id: 'anthropic/claude-opus-4-6',
  provider: 'anthropic',
  preferredWireApi: 'anthropic-messages' as const,
  label: 'Claude',
  contextWindow: 200000,
  maxOutputTokens: 8192,
  modalities: { input: ['text' as const], output: ['text' as const] },
  supportsTools: true,
  supportsVision: false,
  supportsReasoning: true,
  supportedEfforts: ['low' as const, 'medium' as const, 'high' as const],
  costTier: 'high' as const,
};

function resolveStubWireHeaders(req: WireTurnRequest): Record<string, string> | undefined {
  const adapterHeaders = req.gatewayAdapter?.buildRequestHeaders?.({
    endpointBase: req.endpointBase,
    purpose: 'wire',
    protocol: req.protocolOverride ?? req.model.preferredWireApi,
    sessionId: req.sessionId,
  });
  if (!adapterHeaders && !req.extraHeaders) return undefined;
  return { ...adapterHeaders, ...req.extraHeaders };
}

function makeAnthropicOkSseResponse(text: string): Response {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_retry","type":"message","role":"assistant","model":"anthropic/claude-opus-4-6","usage":{"input_tokens":5,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}`,
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');
  return new Response(sse, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function normalizeInitHeaders(rawHeaders: HeadersInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((v, k) => {
      headers[k] = v;
    });
  } else if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, string>)) {
      headers[k] = v;
    }
  }
  return headers;
}

function okTurnResult(req: WireTurnRequest, text: string) {
  return {
    ok: true as const,
    protocolUsed: 'anthropic-messages' as const,
    stopReason: 'end_turn' as const,
    text,
    thinking: '',
    toolCalls: [],
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 1,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('Magpie live per-turn header isolation and probe empty-field clearing', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  let standaloneStore: ProductStore | undefined;

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    standaloneStore?.close();
    standaloneStore = undefined;
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createProbeMockFetch(seen: Array<{ url: string; headers: Record<string, string> }>): typeof fetch {
    return (async (input, init) => {
      const url = String(input);
      const rawHeaders = init?.headers;
      const headers: Record<string, string> = {};
      if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
        for (const [k, v] of Object.entries(rawHeaders as Record<string, string>)) {
          headers[k] = v;
        }
      }
      seen.push({ url, headers });
      if (url.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.1.5568' }), { status: 200 });
      }
      if (url.endsWith('/v1/magpie/limit')) {
        return new Response(JSON.stringify({ full: true, daily_budget_usd: 20, daily_spent_usd: 1 }), { status: 200 });
      }
      if (url.includes('/v1/magpie/statusline')) {
        return new Response(JSON.stringify({ text: 'ok', compact: 'ok', active_requests: 0 }), { status: 200 });
      }
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
  }

  it.each([
    {
      name: 'mid-run plugin disable',
      patchBody: { enabled: false },
    },
    {
      name: 'mid-run Cloudflare secret clear and pinnedAccount clear',
      patchBody: { clearCfSecret: true, pinnedAccount: '' },
    },
  ])('stops sending X-Magpie-Account and CF-Access-* on turn 2 and suggestNextPrompt after $name', async ({ patchBody }) => {
    const dataDir = makeDir('osmat-mp-live-data-');
    const wsDir = makeDir('osmat-mp-live-ws-');
    const recorded: Array<{ kind: 'turn' | 'suggest'; headers: Record<string, string> | undefined }> = [];
    let resolveSuggestionSeen: (() => void) | null = null;
    const suggestionSeen = new Promise<void>((resolve) => {
      resolveSuggestionSeen = resolve;
    });
    let baseUrl = '';
    let turnCount = 0;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      fetchImpl: createProbeMockFetch([]),
      streamTurnOverride: async (req) => {
        const headers = resolveStubWireHeaders(req);
        if (req.sessionId.endsWith(':prompt-suggestion')) {
          recorded.push({ kind: 'suggest', headers });
          resolveSuggestionSeen?.();
          return okTurnResult(req, 'Follow up');
        }
        turnCount += 1;
        recorded.push({ kind: 'turn', headers });
        if (turnCount === 1) {
          const patchRes = await fetch(`${baseUrl}/v1/plugins/magpie/config`, {
            method: 'PATCH',
            headers: JSON_HEADERS,
            body: JSON.stringify(patchBody),
          });
          expect(patchRes.status).toBe(200);
          const steerRes = await fetch(`${baseUrl}/v1/runs/magpie-live-run/steer`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ message: 'continue to turn 2', steerId: 'steer-turn-2' }),
          });
          expect(steerRes.status).toBe(200);
        }
        return okTurnResult(req, `reply-${turnCount}`);
      },
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    baseUrl = (await srv.start(0, '127.0.0.1')).url;

    const settingsRes = await fetch(`${baseUrl}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: SAVED_MAGPIE_ORIGIN,
        upstreamApiKey: 'mp-primary-key-1234',
      }),
    });
    expect(settingsRes.status).toBe(200);

    const cfgRes = await fetch(`${baseUrl}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        cfClientId: 'cf-client-id-live',
        cfClientSecret: 'cf-client-secret-live',
        pinnedAccount: 'acct-alpha',
      }),
    });
    expect(cfgRes.status).toBe(200);

    const streamRes = await fetch(`${baseUrl}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'magpie-live-run',
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'Start multi-turn run',
        maxTurns: 2,
        suggestNextPrompt: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('event: run_done');
    await suggestionSeen;

    const turns = recorded.filter((r) => r.kind === 'turn');
    const suggests = recorded.filter((r) => r.kind === 'suggest');
    expect(turns).toHaveLength(2);
    expect(suggests).toHaveLength(1);

    expect(turns[0]!.headers).toEqual({
      'X-Magpie-Account': 'acct-alpha',
      'CF-Access-Client-Id': 'cf-client-id-live',
      'CF-Access-Client-Secret': 'cf-client-secret-live',
      'X-Magpie-Session': expect.any(String),
    });

    for (const later of [turns[1]!, suggests[0]!]) {
      expect(later.headers?.['X-Magpie-Account']).toBeUndefined();
      expect(later.headers?.['CF-Access-Client-Id']).toBeUndefined();
      expect(later.headers?.['CF-Access-Client-Secret']).toBeUndefined();
    }
  });

  it('respects explicit empty cfClientId/cfClientSecret on same-origin probe while preserving omitted and masked fallback', async () => {
    const dataDir = makeDir('osmat-mp-probe-data-');
    const wsDir = makeDir('osmat-mp-probe-ws-');
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      fetchImpl: createProbeMockFetch(seen),
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: SAVED_MAGPIE_ORIGIN,
        apiKey: 'mp-secret-key-9999',
        cfClientId: 'saved-cf-id',
        cfClientSecret: 'saved-cf-secret-value',
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 1. Omitted cfClientId & cfClientSecret on same origin -> reuses saved CF Access headers
    seen.length = 0;
    const omittedRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: SAVED_MAGPIE_ORIGIN }),
    });
    expect(omittedRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.headers['CF-Access-Client-Id'] === 'saved-cf-id')).toBe(true);
    expect(seen.every((r) => r.headers['CF-Access-Client-Secret'] === 'saved-cf-secret-value')).toBe(true);

    // 2. Explicit empty cfClientId ("") on same origin -> sends zero CF headers (and clears targetCfSecret)
    seen.length = 0;
    const emptyIdRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: SAVED_MAGPIE_ORIGIN, cfClientId: '' }),
    });
    expect(emptyIdRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => !r.headers['CF-Access-Client-Id'] && !r.headers['CF-Access-Client-Secret'])).toBe(true);

    // 3. Explicit whitespace-only cfClientSecret on same origin -> sends zero CF headers
    seen.length = 0;
    const emptySecretRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: SAVED_MAGPIE_ORIGIN, cfClientSecret: '   ' }),
    });
    expect(emptySecretRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => !r.headers['CF-Access-Client-Id'] && !r.headers['CF-Access-Client-Secret'])).toBe(true);

    // 4. Explicit empty cfClientId with masked cfClientSecret placeholder -> still sends zero CF headers
    seen.length = 0;
    const emptyIdMaskedSecretRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: SAVED_MAGPIE_ORIGIN, cfClientId: '  ', cfClientSecret: 'save••••alue' }),
    });
    expect(emptyIdMaskedSecretRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => !r.headers['CF-Access-Client-Id'] && !r.headers['CF-Access-Client-Secret'])).toBe(true);

    // 5. Masked cfClientSecret placeholder with omitted cfClientId on same origin -> reuses saved CF headers
    seen.length = 0;
    const maskedSameOriginRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: SAVED_MAGPIE_ORIGIN, cfClientSecret: 'save••••alue' }),
    });
    expect(maskedSameOriginRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.headers['CF-Access-Client-Id'] === 'saved-cf-id')).toBe(true);
    expect(seen.every((r) => r.headers['CF-Access-Client-Secret'] === 'saved-cf-secret-value')).toBe(true);

    // 6. Masked cfClientSecret placeholder on different origin -> never leaks saved CF headers
    seen.length = 0;
    const maskedCrossOriginRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://magpie-other.example.com', cfClientSecret: 'save••••alue' }),
    });
    expect(maskedCrossOriginRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => !r.headers['CF-Access-Client-Id'] && !r.headers['CF-Access-Client-Secret'])).toBe(true);
  });

  it('wrapStreamTurnWithLiveMagpieHeaders re-evaluates store state per invocation', async () => {
    const dataDir = makeDir('osmat-mp-wrap-data-');
    const wsDir = makeDir('osmat-mp-wrap-ws-');
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    standaloneStore = productStore;
    const magpieStore = new MagpiePluginStore({ dataDir, productStore });
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: SAVED_MAGPIE_ORIGIN,
      cfClientId: 'wrap-id',
      cfClientSecret: 'wrap-secret',
      pinnedAccount: 'wrap-acct',
    });

    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const baseStream: WireStreamFn = async (req) => {
      seenHeaders.push(req.extraHeaders ? { ...req.extraHeaders } : undefined);
      return okTurnResult(req, 'ok');
    };
    const wrapped = wrapStreamTurnWithLiveMagpieHeaders(baseStream, magpieStore, SAVED_MAGPIE_ORIGIN);
    const req = {
      endpointBase: SAVED_MAGPIE_ORIGIN,
      apiKey: 'test-key',
      sessionId: 'sess-1',
      model: {
        id: 'anthropic/claude-opus-4-6',
        provider: 'anthropic',
        api: 'anthropic-messages',
        label: 'Claude',
        contextWindow: 200000,
        maxOutputTokens: 8192,
        supportsTools: true,
        supportsVision: true,
        supportsReasoning: true,
        supportedEfforts: ['low', 'medium', 'high'],
        costTier: 'high',
      },
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxOutputTokens: 128,
    } as unknown as WireTurnRequest;

    await wrapped(req);
    magpieStore.updateConfig({ enabled: false });
    await wrapped(req);

    expect(seenHeaders[0]).toEqual({
      'X-Magpie-Account': 'wrap-acct',
      'CF-Access-Client-Id': 'wrap-id',
      'CF-Access-Client-Secret': 'wrap-secret',
    });
    expect(seenHeaders[1]).toBeUndefined();
  });

  it('rejects disabled probe when reusePrimaryEndpoint is true even with dummy baseUrl, while allowing explicit draft probes', async () => {
    const dataDir = makeDir('osmat-mp-disabled-reuse-data-');
    const wsDir = makeDir('osmat-mp-disabled-reuse-ws-');
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      fetchImpl: createProbeMockFetch(seen),
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const settingsRes = await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: SAVED_MAGPIE_ORIGIN,
        upstreamApiKey: 'mp-primary-secret-key',
      }),
    });
    expect(settingsRes.status).toBe(200);

    const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: false,
        reusePrimaryEndpoint: true,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 1. Disabled + reusePrimaryEndpoint: true + dummy baseUrl -> 403 MAGPIE_PLUGIN_DISABLED with zero upstream hits
    const reuseRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: true,
        baseUrl: 'https://dummy-draft.example.com',
      }),
    });
    expect(reuseRes.status).toBe(403);
    const reuseBody = (await reuseRes.json()) as { ok: boolean; code: string; error: string; enabled: boolean };
    expect(reuseBody).toMatchObject({
      ok: false,
      code: 'MAGPIE_PLUGIN_DISABLED',
      error: 'MAGPIE_PLUGIN_DISABLED',
      enabled: false,
    });
    expect(seen).toHaveLength(0);

    // 2. Disabled + explicit draft baseUrl with reusePrimaryEndpoint omitted -> probes draft URL
    const draftOrigin = 'https://explicit-draft.example.com';
    const omittedRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: draftOrigin }),
    });
    expect(omittedRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.url.startsWith(draftOrigin))).toBe(true);
    expect(seen.every((r) => !r.headers['Authorization'] && !r.headers['authorization'])).toBe(true);

    // 3. Disabled + explicit draft baseUrl with reusePrimaryEndpoint: false -> probes draft URL
    seen.length = 0;
    const falseRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: false, baseUrl: draftOrigin }),
    });
    expect(falseRes.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.url.startsWith(draftOrigin))).toBe(true);
  });

  it.each([
    {
      name: 'plugin disable',
      mutate: (ctx: { lifecycle: MagpiePluginLifecycleHost; productStore: ProductStore }) => {
        ctx.lifecycle.getAdapterIfInstalled()!.updateConfig({ enabled: false });
      },
      assertRetryHeaders: (retryHeaders: Record<string, string>) => {
        expect(retryHeaders['X-Magpie-Account']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Id']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Secret']).toBeUndefined();
        expect(retryHeaders['X-Magpie-Session']).toBeUndefined();
      },
    },
    {
      name: 'plugin uninstall',
      mutate: (ctx: { lifecycle: MagpiePluginLifecycleHost; productStore: ProductStore }) => {
        ctx.lifecycle.uninstall();
      },
      assertRetryHeaders: (retryHeaders: Record<string, string>) => {
        expect(retryHeaders['X-Magpie-Account']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Id']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Secret']).toBeUndefined();
        expect(retryHeaders['X-Magpie-Session']).toBeUndefined();
      },
    },
    {
      name: 'credential rotation',
      mutate: (ctx: { lifecycle: MagpiePluginLifecycleHost; productStore: ProductStore }) => {
        ctx.lifecycle.getAdapterIfInstalled()!.updateConfig({
          pinnedAccount: 'acct-beta',
          cfClientId: 'cf-id-rotated',
          cfClientSecret: 'cf-secret-rotated',
        });
      },
      assertRetryHeaders: (retryHeaders: Record<string, string>) => {
        expect(retryHeaders['X-Magpie-Account']).toBe('acct-beta');
        expect(retryHeaders['CF-Access-Client-Id']).toBe('cf-id-rotated');
        expect(retryHeaders['CF-Access-Client-Secret']).toBe('cf-secret-rotated');
        expect(retryHeaders['X-Magpie-Session']).toBe('sess-retry-1');
      },
    },
    {
      name: 'credential clear',
      mutate: (ctx: { lifecycle: MagpiePluginLifecycleHost; productStore: ProductStore }) => {
        ctx.lifecycle.getAdapterIfInstalled()!.updateConfig({
          clearCfSecret: true,
          pinnedAccount: '',
        });
      },
      assertRetryHeaders: (retryHeaders: Record<string, string>) => {
        expect(retryHeaders['X-Magpie-Account']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Id']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Secret']).toBeUndefined();
        expect(retryHeaders['X-Magpie-Session']).toBe('sess-retry-1');
      },
    },
    {
      name: 'primary origin switch with reusePrimaryEndpoint=true',
      mutate: (ctx: { lifecycle: MagpiePluginLifecycleHost; productStore: ProductStore }) => {
        ctx.productStore.updateSettings({ upstreamBaseUrl: 'https://other-provider.example.com' });
      },
      assertRetryHeaders: (retryHeaders: Record<string, string>) => {
        expect(retryHeaders['X-Magpie-Account']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Id']).toBeUndefined();
        expect(retryHeaders['CF-Access-Client-Secret']).toBeUndefined();
        expect(retryHeaders['X-Magpie-Session']).toBeUndefined();
      },
    },
  ])(
    'evaluates live Magpie headers across HTTP 503 wire retries on $name',
    async ({ mutate, assertRetryHeaders }) => {
      const dataDir = makeDir('osmat-mp-retry-data-');
      const wsDir = makeDir('osmat-mp-retry-ws-');
      const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
      standaloneStore = productStore;
      productStore.updateSettings({
        upstreamBaseUrl: SAVED_MAGPIE_ORIGIN,
        upstreamApiKey: 'mp-primary-key-retry',
      });

      const lifecycle = new MagpiePluginLifecycleHost({ dataDir, productStore });
      lifecycle.install({ enabled: true });
      lifecycle.getAdapterIfInstalled()!.updateConfig({
        enabled: true,
        reusePrimaryEndpoint: true,
        cfClientId: 'cf-id-initial',
        cfClientSecret: 'cf-secret-initial',
        pinnedAccount: 'acct-initial',
      });

      const gatewayAdapter = resolveGatewayAdapter(
        lifecycle.getAdapterIfInstalled(),
        SAVED_MAGPIE_ORIGIN,
        lifecycle,
      );
      expect(gatewayAdapter).toBeDefined();

      const attemptHeaders: Array<Record<string, string>> = [];
      const mockFetch: typeof fetch = (async (_input, init) => {
        attemptHeaders.push(normalizeInitHeaders(init?.headers));
        if (attemptHeaders.length === 1) {
          mutate({ lifecycle, productStore });
          return new Response(JSON.stringify({ error: 'temporary overload' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After-Ms': '0' },
          });
        }
        return makeAnthropicOkSseResponse('recovered-after-503');
      }) as typeof fetch;

      const wrappedStream = attachGatewayAdapterToStreamTurn(
        streamWireModelTurn,
        gatewayAdapter,
        SAVED_MAGPIE_ORIGIN,
      );
      const result = await wrappedStream({
        endpointBase: SAVED_MAGPIE_ORIGIN,
        apiKey: 'mp-primary-key-retry',
        sessionId: 'sess-retry-1',
        protocolOverride: 'anthropic-messages',
        extraHeaders: { 'X-Caller-Trace': 'caller-trace-1' },
        fetchImpl: mockFetch,
        model: TEST_ANTHROPIC_MODEL,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'retry test' }],
        tools: [],
        maxOutputTokens: 128,
      } as unknown as WireTurnRequest);

      expect(result.ok).toBe(true);
      expect(result.text).toBe('recovered-after-503');
      expect(attemptHeaders).toHaveLength(2);

      // Attempt 0 sends initial Magpie headers + explicit caller extraHeaders
      expect(attemptHeaders[0]!['X-Magpie-Account']).toBe('acct-initial');
      expect(attemptHeaders[0]!['CF-Access-Client-Id']).toBe('cf-id-initial');
      expect(attemptHeaders[0]!['CF-Access-Client-Secret']).toBe('cf-secret-initial');
      expect(attemptHeaders[0]!['X-Magpie-Session']).toBe('sess-retry-1');
      expect(attemptHeaders[0]!['X-Caller-Trace']).toBe('caller-trace-1');

      // Attempt 1 reflects mutated Magpie state while preserving caller extraHeaders
      assertRetryHeaders(attemptHeaders[1]!);
      expect(attemptHeaders[1]!['X-Caller-Trace']).toBe('caller-trace-1');
    },
  );

  it('bypasses gatewayAdapter attachment for cross-origin requests while preserving caller extraHeaders', async () => {
    const dataDir = makeDir('osmat-mp-xorigin-data-');
    const wsDir = makeDir('osmat-mp-xorigin-ws-');
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    standaloneStore = productStore;
    productStore.updateSettings({
      upstreamBaseUrl: SAVED_MAGPIE_ORIGIN,
      upstreamApiKey: 'mp-primary-key-xorigin',
    });

    const lifecycle = new MagpiePluginLifecycleHost({ dataDir, productStore });
    lifecycle.install({ enabled: true });
    lifecycle.getAdapterIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      cfClientId: 'cf-id-origin-a',
      cfClientSecret: 'cf-secret-origin-a',
      pinnedAccount: 'acct-origin-a',
    });

    const gatewayAdapter = resolveGatewayAdapter(
      lifecycle.getAdapterIfInstalled(),
      SAVED_MAGPIE_ORIGIN,
      lifecycle,
    );
    expect(gatewayAdapter).toBeDefined();

    const seenHeaders: Array<Record<string, string>> = [];
    const mockFetch: typeof fetch = (async (_input, init) => {
      seenHeaders.push(normalizeInitHeaders(init?.headers));
      return makeAnthropicOkSseResponse('cross-origin-ok');
    }) as typeof fetch;

    const wrappedStream = attachGatewayAdapterToStreamTurn(
      streamWireModelTurn,
      gatewayAdapter,
      SAVED_MAGPIE_ORIGIN,
    );
    const result = await wrappedStream({
      endpointBase: 'https://third-party.example.com',
      apiKey: 'third-party-key',
      sessionId: 'sess-xorigin-1',
      protocolOverride: 'anthropic-messages',
      extraHeaders: { 'X-Caller-Trace': 'caller-xorigin' },
      fetchImpl: mockFetch,
      model: TEST_ANTHROPIC_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'cross origin' }],
      tools: [],
      maxOutputTokens: 128,
    } as unknown as WireTurnRequest);

    expect(result.ok).toBe(true);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]!['X-Caller-Trace']).toBe('caller-xorigin');
    expect(seenHeaders[0]!['X-Magpie-Account']).toBeUndefined();
    expect(seenHeaders[0]!['CF-Access-Client-Id']).toBeUndefined();
    expect(seenHeaders[0]!['CF-Access-Client-Secret']).toBeUndefined();
    expect(seenHeaders[0]!['X-Magpie-Session']).toBeUndefined();
  });
});
