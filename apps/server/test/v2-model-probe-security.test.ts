/**
 * Server `/v1/models/probe` Credential Redaction & Discovery Cache Epoch Guard Tests.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { resolveModelDescriptor } from '../src/magpie-model-discovery.js';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { OsmatHubStore } from '../src/store.js';

describe('@osmat/server /v1/models/probe security & discovery cache epoch guard', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];
  const jsonHeaders = { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4390' };

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
    }
  });

  it('redacts URL credentials, query keys, and Bearer tokens in /v1/models/probe and blocks stale cache writes after invalidation', async () => {
    const dataDir = await makeDir('osmat-v2-probe-redact-');
    const workspaceDir = await makeDir('osmat-v2-probe-ws-');

    let probeMode: 'http401' | 'network' = 'http401';
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      fetchImpl: (async () => {
        if (probeMode === 'http401') {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  'Rejected Bearer sk-upstream-bearer-secret-999 at https://api.example.com/v1/models?api_key=query-secret-777&token=tok-secret-888',
              },
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(
          'socket failed for Bearer sk-net-bearer-444 on https://bob:pw-secret-555@api.example.com/v1/models?key=net-query-666',
        );
      }) as typeof fetch,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1) MAGPIE_CREDENTIALS_IN_URL redacts embedded userinfo from endpoint and message
    const credRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://alice:top-secret-pass@api.example.com/v1' }),
    });
    expect(credRes.status).toBe(400);
    const credJson = (await credRes.json()) as { error: string; endpoint: string; message: string };
    expect(credJson.error).toBe('MAGPIE_CREDENTIALS_IN_URL');
    expect(credJson.endpoint).not.toContain('alice');
    expect(credJson.endpoint).not.toContain('top-secret-pass');
    expect(credJson.message).not.toContain('top-secret-pass');

    // 2) HTTP 401 redacts query secrets and Bearer tokens
    const httpRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-other-key-1234' }),
    });
    expect(httpRes.status).toBe(502);
    const httpJson = (await httpRes.json()) as { message: string };
    expect(httpJson.message).not.toContain('sk-upstream-bearer-secret-999');
    expect(httpJson.message).not.toContain('query-secret-777');
    expect(httpJson.message).not.toContain('tok-secret-888');
    expect(httpJson.message).toContain('Bearer ***');

    // 3) Network error redacts Bearer tokens, embedded credentials, and query keys
    probeMode = 'network';
    const netRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://api.example.com/v1' }),
    });
    expect(netRes.status).toBe(502);
    const netJson = (await netRes.json()) as { message: string };
    expect(netJson.message).not.toContain('sk-net-bearer-444');
    expect(netJson.message).not.toContain('pw-secret-555');
    expect(netJson.message).not.toContain('net-query-666');

    // 4) invalidateMagpieDiscoveryCache() epoch prevents stale in-flight probe from repopulating cache
    const origFetch = globalThis.fetch;
    const hubStore = new OsmatHubStore();
    let calls = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return new Response(JSON.stringify({ data: [{ id: 'openai/stale-model' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: [{ id: 'openai/fresh-model' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      invalidateMagpieDiscoveryCache();
      const firstPromise = discoverMagpieModelsReadOnly(hubStore, 'https://epoch-guard.example.com', 'sk-epoch-1');
      await new Promise((r) => setTimeout(r, 10));
      invalidateMagpieDiscoveryCache();
      releaseFirst();
      const firstResult = await firstPromise;
      expect(firstResult.models.map((m) => m.id)).toEqual(['openai/stale-model']);

      const secondResult = await discoverMagpieModelsReadOnly(hubStore, 'https://epoch-guard.example.com', 'sk-epoch-1');
      expect(secondResult.models.map((m) => m.id)).toEqual(['openai/fresh-model']);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
      invalidateMagpieDiscoveryCache();
    }
  });

  it('discovers native Gemini models via /v1beta/models with x-goog-api-key and preserves token limits and thinking', async () => {
    const hubStore = new OsmatHubStore();
    const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenRequests.push({ url: String(input), headers: flat });
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              displayName: 'Gemini 2.5 Pro',
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 65_536,
              thinking: true,
              supportedGenerationMethods: ['generateContent', 'countTokens'],
            },
            {
              name: 'models/aqa',
              displayName: 'Attributed Question Answering',
              inputTokenLimit: 7168,
              outputTokenLimit: 1024,
              supportedGenerationMethods: ['generateAnswer'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const resV1Beta = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://generativelanguage.googleapis.com/v1beta',
      'AIza-server-test-key',
      mockFetch,
      { useCache: false },
    );
    expect(resV1Beta.connected).toBe(true);
    expect(seenRequests[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(seenRequests[0]?.headers['x-goog-api-key']).toBe('AIza-server-test-key');
    expect(seenRequests[0]?.headers.authorization).toBeUndefined();
    expect(seenRequests[0]?.headers['x-api-key']).toBeUndefined();
    expect(seenRequests[0]?.headers['anthropic-version']).toBeUndefined();
    expect(resV1Beta.models).toHaveLength(1);
    expect(resV1Beta.models[0]).toMatchObject({
      id: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'google',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      reasoning: true,
      preferredWireApi: 'gemini-generate-content',
    });

    const resRoot = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://generativelanguage.googleapis.com',
      'AIza-root-key',
      mockFetch,
      { useCache: false },
    );
    expect(resRoot.connected).toBe(true);
    expect(seenRequests[1]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(seenRequests[1]?.headers['x-goog-api-key']).toBe('AIza-root-key');
  });

  it('backfills builtin capabilities for bare Anthropic and OpenAI IDs during discovery and resolution', async () => {
    const hubStore = new OsmatHubStore();
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'claude-opus-4-6' },
            { id: 'gpt-5.4-pro', context_window: 500_000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const discovered = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://api.anthropic.com',
      'sk-ant-test',
      mockFetch,
      { useCache: false },
    );
    expect(discovered.connected).toBe(true);

    const opus = discovered.models.find((m) => m.id === 'claude-opus-4-6');
    expect(opus).toMatchObject({
      id: 'claude-opus-4-6',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(opus?.modalities.input).toContain('image');

    const gptPro = discovered.models.find((m) => m.id === 'gpt-5.4-pro');
    expect(gptPro).toMatchObject({
      id: 'gpt-5.4-pro',
      contextWindow: 500_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['medium', 'high', 'xhigh'],
    });
    expect(gptPro?.modalities.input).toContain('image');

    const resolvedLive = await resolveModelDescriptor({
      requestedModelId: 'claude-opus-4-6',
      store: hubStore,
      upstreamBaseUrl: 'https://api.anthropic.com',
      upstreamApiKey: 'sk-ant-test',
      probeLiveMagpie: true,
      fetchImpl: mockFetch,
    });
    expect(resolvedLive).toMatchObject({
      id: 'claude-opus-4-6',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(resolvedLive.modalities.input).toContain('image');

    const resolvedFallback = await resolveModelDescriptor({
      requestedModelId: 'claude-opus-4-6',
      store: hubStore,
      upstreamBaseUrl: 'https://api.anthropic.com',
      upstreamApiKey: 'sk-ant-test',
      probeLiveMagpie: false,
    });
    expect(resolvedFallback).toMatchObject({
      id: 'claude-opus-4-6',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      preferredWireApi: 'anthropic-messages',
    });
    expect(resolvedFallback.modalities.input).toContain('image');
  });

  it('forwards X-Magpie-Account and CF Access headers in POST /v1/models/probe only for same-origin Magpie gateways', async () => {
    const dataDir = await makeDir('osmat-v2-probe-magpie-hdrs-');
    const workspaceDir = await makeDir('osmat-v2-probe-magpie-ws-');
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: (async (input, init) => {
        const hdrs = new Headers(init?.headers);
        const flat: Record<string, string> = {};
        hdrs.forEach((v, k) => { flat[k] = v; });
        seenHeaders.push({ url: String(input), headers: flat });
        return new Response(
          JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie.example.com',
        apiKey: 'mp-key-1',
        pinnedAccount: 'acct-primary',
        cfClientId: 'cf-id-1',
        cfClientSecret: 'cf-secret-1',
      }),
    });
    expect(cfgRes.status).toBe(200);

    const sameOriginProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://magpie.example.com/v1' }),
    });
    expect(sameOriginProbe.status).toBe(200);
    expect(seenHeaders[0]?.headers['x-magpie-account']).toBe('acct-primary');
    expect(seenHeaders[0]?.headers['cf-access-client-id']).toBe('cf-id-1');
    expect(seenHeaders[0]?.headers['cf-access-client-secret']).toBe('cf-secret-1');

    const crossOriginProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://other.example.com/v1', apiKey: 'sk-other' }),
    });
    expect(crossOriginProbe.status).toBe(200);
    expect(seenHeaders[1]?.headers['x-magpie-account']).toBeUndefined();
    expect(seenHeaders[1]?.headers['cf-access-client-id']).toBeUndefined();
    expect(seenHeaders[1]?.headers['cf-access-client-secret']).toBeUndefined();
  });
});
