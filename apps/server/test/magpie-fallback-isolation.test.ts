/**
 * Regression tests for centralized lifecycle-gated fallback Magpie URL resolution.
 * Verifies zero outbound HTTP requests to `options.magpieUrl` or `OSMAT_MAGPIE_URL`
 * when Magpie is `not_installed` or `installed_disabled`, while preserving explicit
 * user endpoints and live enable/disable/uninstall transitions.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isFallbackMagpieAllowed,
  resolveFallbackMagpieUrl,
} from '../src/gateway-adapter-resolver.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { resolveModelDescriptor } from '../src/magpie-model-discovery.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const FALLBACK_MAGPIE_URL = 'https://fallback-magpie.example.test:3425';
const ENV_MAGPIE_URL = 'https://env-magpie.example.test:3425';

function makeModelsResponse(ids: string[]): Response {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({ id, name: id, owned_by: 'magpie' })),
    }),
    { status: 200, headers: JSON_HEADERS },
  );
}

describe('@osmat/server lifecycle-gated fallback Magpie URL isolation', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  const originalEnv = {
    OSMAT_MAGPIE_URL: process.env.OSMAT_MAGPIE_URL,
    MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL,
    MAGPIE_URL: process.env.MAGPIE_URL,
  };

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('resolveFallbackMagpieUrl and isFallbackMagpieAllowed honor lifecycle state and omit-lifecycle compatibility', () => {
    const enabledLifecycle = { isEnabled: () => true };
    const disabledLifecycle = { isEnabled: () => false };

    expect(isFallbackMagpieAllowed(enabledLifecycle, FALLBACK_MAGPIE_URL)).toBe(true);
    expect(resolveFallbackMagpieUrl(enabledLifecycle, `  ${FALLBACK_MAGPIE_URL}  `)).toBe(FALLBACK_MAGPIE_URL);
    expect(resolveFallbackMagpieUrl(enabledLifecycle, '   ')).toBe('');

    expect(isFallbackMagpieAllowed(disabledLifecycle, FALLBACK_MAGPIE_URL)).toBe(false);
    expect(resolveFallbackMagpieUrl(disabledLifecycle, FALLBACK_MAGPIE_URL)).toBe('');

    expect(isFallbackMagpieAllowed(undefined, FALLBACK_MAGPIE_URL)).toBe(true);
    expect(resolveFallbackMagpieUrl(undefined, ` ${FALLBACK_MAGPIE_URL} `)).toBe(FALLBACK_MAGPIE_URL);
    expect(isFallbackMagpieAllowed(undefined, '')).toBe(false);
    expect(resolveFallbackMagpieUrl(undefined, undefined)).toBe('');
  });

  it('uninstalled server with magpieUrl and OSMAT_MAGPIE_URL set makes zero outbound requests across all routes', async () => {
    process.env.OSMAT_MAGPIE_URL = ENV_MAGPIE_URL;
    const dataDir = makeDir('osmat-fb-iso-data-');
    const wsDir = makeDir('osmat-fb-iso-ws-');
    const outboundRequests: string[] = [];

    const stubFetch: typeof fetch = (async (input) => {
      outboundRequests.push(String(input));
      return makeModelsResponse(['openai/gpt-5-mini']);
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: FALLBACK_MAGPIE_URL,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. POST /v1/models/probe -> 400 MODEL_ENDPOINT_NOT_CONFIGURED, 0 outbound calls
    const probeRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(probeRes.status).toBe(400);
    const probeJson = (await probeRes.json()) as { ok: boolean; error: string };
    expect(probeJson.ok).toBe(false);
    expect(probeJson.error).toBe('MODEL_ENDPOINT_NOT_CONFIGURED');

    // 2. POST /v1/runs/stream (no saved endpoint, no model) -> SSE run_error no_model, 0 outbound calls
    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: 'sess-fb-1', prompt: 'hello' }),
    });
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('"type":"run_error"');
    expect(sseText).toContain('"code":"no_model"');

    // 3. GET /v1/osmat-runner/models (resolveLiveOsmatModels in routes-agenthub-v3) -> 0 outbound calls
    const runnerModelsRes = await fetch(`${url}/v1/osmat-runner/models`);
    expect(runnerModelsRes.status).toBe(200);
    const runnerModelsJson = (await runnerModelsRes.json()) as { models: unknown[] };
    expect(runnerModelsJson.models).toEqual([]);

    // 4. POST /v1/memory/dream (dreamSummarizer in routes-workspace-dreams) -> 0 outbound calls
    srv.productStore.createSession({ sessionId: 'sess-dream-src', title: 'Dream Src' });
    srv.productStore.appendSessionEntries('sess-dream-src', [
      { id: 'u1', kind: 'user', text: 'Remember concise answers', createdAt: new Date().toISOString() },
    ]);
    const dreamRes = await fetch(`${url}/v1/memory/dream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ action: 'run', modelId: 'openai/gpt-5-mini' }),
    });
    expect(dreamRes.status).toBeLessThan(500);

    // 5. POST /v1/runs/live (routes-m1) -> 0 outbound calls to fallback Magpie host
    const liveRes = await fetch(`${url}/v1/runs/live`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess-m1-iso',
        modelId: 'custom/non-builtin-model',
        prompt: 'hello m1',
      }),
    });
    expect(liveRes.status).toBe(200);

    // 6. POST /v1/prompt/compile, GET /v1/product/bootstrap, GET /v1/magpie/discover -> 0 outbound calls
    const compileRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ modelId: 'openai/gpt-5-mini' }),
    });
    expect(compileRes.status).toBe(200);
    expect((await fetch(`${url}/v1/product/bootstrap?refresh=1`)).status).toBe(200);
    expect((await fetch(`${url}/v1/magpie/discover`)).status).toBe(200);

    // 7. resolveModelDescriptor with skipEnvFallback: true ignores OSMAT_MAGPIE_URL
    await resolveModelDescriptor({
      requestedModelId: 'custom/skip-env-model',
      store: srv.store,
      upstreamBaseUrl: '',
      upstreamApiKey: '',
      probeLiveMagpie: true,
      skipEnvFallback: true,
      fetchImpl: stubFetch,
    });

    expect(outboundRequests).toEqual([]);
  });

  it('preserves explicit user endpoints while uninstalled and toggles fallback live across install/enable/disable/uninstall', async () => {
    process.env.OSMAT_MAGPIE_URL = ENV_MAGPIE_URL;
    const dataDir = makeDir('osmat-fb-toggle-data-');
    const wsDir = makeDir('osmat-fb-toggle-ws-');
    const outboundRequests: string[] = [];

    const stubFetch: typeof fetch = (async (input) => {
      const target = String(input);
      outboundRequests.push(target);
      if (target.startsWith('https://explicit.example.test')) {
        return makeModelsResponse(['explicit/model-1']);
      }
      if (target.startsWith(FALLBACK_MAGPIE_URL)) {
        return makeModelsResponse(['magpie/model-live']);
      }
      return new Response('{}', { status: 404, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: FALLBACK_MAGPIE_URL,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Explicit user endpoint works while Magpie is uninstalled
    const explicitProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://explicit.example.test/v1' }),
    });
    expect(explicitProbe.status).toBe(200);
    const explicitJson = (await explicitProbe.json()) as { connected: boolean; models: Array<{ id: string }> };
    expect(explicitJson.connected).toBe(true);
    expect(explicitJson.models.map((m) => m.id)).toEqual(['explicit/model-1']);
    expect(outboundRequests.every((u) => u.startsWith('https://explicit.example.test'))).toBe(true);
    outboundRequests.length = 0;

    // Install & enable Magpie -> fallback resolution resumes without restart
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);

    const enabledProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(enabledProbe.status).toBe(200);
    const enabledJson = (await enabledProbe.json()) as { connected: boolean; models: Array<{ id: string }> };
    expect(enabledJson.connected).toBe(true);
    expect(enabledJson.models.map((m) => m.id)).toEqual(['magpie/model-live']);
    expect(outboundRequests.some((u) => u.startsWith(FALLBACK_MAGPIE_URL))).toBe(true);
    expect(outboundRequests.some((u) => u.includes(':3430'))).toBe(false);
    outboundRequests.length = 0;

    // Disable Magpie -> immediately blocks fallback again
    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(disableRes.status).toBe(200);

    const disabledProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(disabledProbe.status).toBe(400);
    expect(((await disabledProbe.json()) as { error: string }).error).toBe('MODEL_ENDPOINT_NOT_CONFIGURED');
    expect(outboundRequests).toEqual([]);

    // Uninstall Magpie -> remains blocked
    const uninstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(uninstallRes.status).toBe(200);

    const uninstalledStream = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: 'sess-after-uninstall', prompt: 'hi' }),
    });
    expect(await uninstalledStream.text()).toContain('"code":"no_model"');
    expect(outboundRequests).toEqual([]);
  });

  it('gates M1 live run /v1/magpie/route probes on enabled same-origin Magpie across lifecycle states', async () => {
    const dataDir = makeDir('osmat-m1-route-probe-data-');
    const wsDir = makeDir('osmat-m1-route-probe-ws-');
    const nonMagpieEndpoint = 'https://third-party-llm.example.test/v1';
    const crossPortMagpieEndpoint = 'https://fallback-magpie.example.test:3426/v1';
    const sameOriginMagpieEndpoint = `${FALLBACK_MAGPIE_URL}/v1`;
    const placeholderApiKey = 'sk-placeholder-non-magpie-key';

    const outboundCalls: string[] = [];
    const stubFetch: typeof fetch = (async (input) => {
      const target = String(input);
      outboundCalls.push(target);
      if (target.includes('/v1/magpie/route')) {
        return new Response(
          JSON.stringify({
            provider: 'magpie-anthropic',
            model: 'anthropic/claude-opus-4-6',
            account: 'acct-primary',
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return makeModelsResponse(['anthropic/claude-opus-4-6']);
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
      streamTurnOverride: async (req) => ({
        ok: true,
        text: 'synthetic live answer',
        toolCalls: [],
        stopReason: 'end_turn',
        resolvedProvider: 'wire-direct-provider',
        resolvedModel: req.model.id,
        ttftMs: 12,
        totalMs: 24,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    type LiveRunPayload = {
      ok: boolean;
      usedLiveWire: boolean;
      magpieRoute: {
        resolvedProvider: string;
        resolvedModel: string;
        hops: Array<{ candidate: string; status: string; latencyMs: number }>;
      };
    };

    const runLive = async (
      path: '/v1/runs/live' | '/v1/runs',
      sessionId: string,
      endpointBase: string,
    ): Promise<LiveRunPayload> => {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId,
          modelId: 'anthropic/claude-opus-4-6',
          prompt: 'ping live route',
          endpointBase,
          apiKey: placeholderApiKey,
          ...(path === '/v1/runs' ? { liveToolLoop: true } : {}),
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as LiveRunPayload;
    };

    // 1. not_installed -> zero /v1/magpie/route calls, loopRes metadata preserved
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    const notInstalledRes = await runLive('/v1/runs/live', 'sess-m1-uninstalled', nonMagpieEndpoint);
    expect(notInstalledRes.ok).toBe(true);
    expect(notInstalledRes.usedLiveWire).toBe(true);
    expect(notInstalledRes.magpieRoute.resolvedProvider).toBe('wire-direct-provider');
    expect(notInstalledRes.magpieRoute.resolvedModel).toBe('anthropic/claude-opus-4-6');
    expect(notInstalledRes.magpieRoute.hops).toEqual([]);
    expect(outboundCalls.filter((u) => u.includes('/v1/magpie/route'))).toEqual([]);

    // 2. installed_disabled -> zero /v1/magpie/route calls
    const installDisabledRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(installDisabledRes.status).toBe(200);
    expect(srv.magpieLifecycle.getState()).toBe('installed_disabled');

    const disabledRes = await runLive('/v1/runs/live', 'sess-m1-disabled', nonMagpieEndpoint);
    expect(disabledRes.ok).toBe(true);
    expect(disabledRes.magpieRoute.hops).toEqual([]);
    expect(outboundCalls.filter((u) => u.includes('/v1/magpie/route'))).toEqual([]);

    // 3. installed_enabled with explicit Magpie baseUrl -> cross-origin host & port blocked
    const configRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: FALLBACK_MAGPIE_URL,
      }),
    });
    expect(configRes.status).toBe(200);
    expect(srv.magpieLifecycle.getState()).toBe('installed_enabled');

    const crossHostRes = await runLive('/v1/runs/live', 'sess-m1-cross-host', nonMagpieEndpoint);
    expect(crossHostRes.ok).toBe(true);
    expect(crossHostRes.magpieRoute.resolvedProvider).toBe('wire-direct-provider');
    expect(crossHostRes.magpieRoute.hops).toEqual([]);

    const crossPortRes = await runLive('/v1/runs', 'sess-m1-cross-port', crossPortMagpieEndpoint);
    expect(crossPortRes.ok).toBe(true);
    expect(crossPortRes.magpieRoute.hops).toEqual([]);
    expect(outboundCalls.filter((u) => u.includes('/v1/magpie/route'))).toEqual([]);

    // 4. same-origin installed_enabled -> exactly one /v1/magpie/route call populates hops
    const sameOriginRes = await runLive('/v1/runs/live', 'sess-m1-same-origin', sameOriginMagpieEndpoint);
    expect(sameOriginRes.ok).toBe(true);
    expect(sameOriginRes.magpieRoute.resolvedProvider).toBe('magpie-anthropic');
    expect(sameOriginRes.magpieRoute.resolvedModel).toBe('anthropic/claude-opus-4-6');
    expect(sameOriginRes.magpieRoute.hops).toEqual([
      {
        candidate: 'magpie-anthropic/acct-primary',
        status: 'selected',
        latencyMs: 12,
      },
    ]);
    const routeCalls = outboundCalls.filter((u) => u.includes('/v1/magpie/route'));
    expect(routeCalls).toEqual([`${FALLBACK_MAGPIE_URL}/v1/magpie/route?session=sess-m1-same-origin`]);
    expect(outboundCalls.some((u) => u.includes(':3430'))).toBe(false);
  });
});
