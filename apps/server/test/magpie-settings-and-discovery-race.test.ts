/**
 * Regression tests for `/v1/product/settings` URL validation parity (`validateConfigBaseUrl`)
 * and `discoverMagpieModelsReadOnly` forced-refresh cache epoch isolation against stale SWR probes.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatHubStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { resolveModelDescriptor } from '../src/magpie-model-discovery.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function makeModelsResponse(modelIds: string[]): Response {
  return new Response(
    JSON.stringify({
      data: modelIds.map((id) => ({ id, owned_by: 'openai' })),
    }),
    { status: 200, headers: JSON_HEADERS },
  );
}

describe('@osmat/server settings URL validation and discovery epoch isolation', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('rejects port 3430, invalid schemes, credentials, and control chars across POST and PATCH /v1/product/settings', async () => {
    const dataDir = makeDir('osmat-settings-val-data-');
    const wsDir = makeDir('osmat-settings-val-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Seed a valid initial configuration
    const seedRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: 'http://127.0.0.1:3425',
        agentHubBaseUrl: 'https://hub.example.com',
        modelProfiles: [
          { id: 'p-valid', name: 'Primary', baseUrl: 'http://127.0.0.1:3425' },
        ],
      }),
    });
    expect(seedRes.status).toBe(200);

    const cases: Array<{
      method: 'POST' | 'PATCH';
      body: Record<string, unknown>;
      expectedCode: string;
      expectedField: string;
      expectedMessageSubstr: string;
    }> = [
      {
        method: 'POST',
        body: { upstreamBaseUrl: 'http://127.0.0.1:3430' },
        expectedCode: 'FORBIDDEN_CONTROL_PLANE_PORT',
        expectedField: 'upstreamBaseUrl',
        expectedMessageSubstr: 'upstreamBaseUrl：端口 3430 为 Magpie 控制面保留端口，禁止配置',
      },
      {
        method: 'PATCH',
        body: { apiBaseUrl: 'http://127.0.0.1:3430/v1' },
        expectedCode: 'FORBIDDEN_CONTROL_PLANE_PORT',
        expectedField: 'apiBaseUrl',
        expectedMessageSubstr: 'apiBaseUrl：端口 3430 为 Magpie 控制面保留端口，禁止配置',
      },
      {
        method: 'POST',
        body: { agentHubBaseUrl: 'http://127.0.0.1:3430' },
        expectedCode: 'FORBIDDEN_CONTROL_PLANE_PORT',
        expectedField: 'agentHubBaseUrl',
        expectedMessageSubstr: 'agentHubBaseUrl：端口 3430 为 Magpie 控制面保留端口，禁止配置',
      },
      {
        method: 'PATCH',
        body: {
          modelProfiles: [
            { id: 'p-valid', baseUrl: 'http://127.0.0.1:3425' },
            { id: 'p-bad', baseUrl: 'http://127.0.0.1:3430' },
          ],
        },
        expectedCode: 'FORBIDDEN_CONTROL_PLANE_PORT',
        expectedField: 'modelProfiles[1].baseUrl',
        expectedMessageSubstr: 'modelProfiles[1].baseUrl：端口 3430 为 Magpie 控制面保留端口，禁止配置',
      },
      {
        method: 'POST',
        body: { upstreamBaseUrl: 'ftp://example.com/v1' },
        expectedCode: 'INVALID_URL_SCHEME',
        expectedField: 'upstreamBaseUrl',
        expectedMessageSubstr: 'upstreamBaseUrl：URL 校验失败',
      },
      {
        method: 'PATCH',
        body: { agentHubBaseUrl: 'https://user:pass@hub.example.com' },
        expectedCode: 'INVALID_URL_CREDENTIALS',
        expectedField: 'agentHubBaseUrl',
        expectedMessageSubstr: 'agentHubBaseUrl：URL 校验失败',
      },
      {
        method: 'POST',
        body: { upstreamBaseUrl: 'http://127.0.0.1:3425/\n' },
        expectedCode: 'INVALID_URL_CONTROL_CHARS',
        expectedField: 'upstreamBaseUrl',
        expectedMessageSubstr: 'upstreamBaseUrl：URL 校验失败',
      },
    ];

    for (const tc of cases) {
      const res = await fetch(`${url}/v1/product/settings`, {
        method: tc.method,
        headers: JSON_HEADERS,
        body: JSON.stringify(tc.body),
      });
      expect(res.status, `${tc.method} ${tc.expectedField}`).toBe(400);
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        code?: string;
        field?: string;
        message?: string;
      };
      expect(json.ok).toBe(false);
      expect(json.code ?? json.error).toBe(tc.expectedCode);
      expect(json.field).toBe(tc.expectedField);
      expect(json.message).toContain(tc.expectedMessageSubstr);
    }

    // Stored settings must remain intact and restorable via /v1/config/restore
    const getRes = await fetch(`${url}/v1/product/settings`);
    const getJson = (await getRes.json()) as {
      settings: { upstreamBaseUrl: string; agentHubBaseUrl: string };
    };
    expect(getJson.settings.upstreamBaseUrl).toBe('http://127.0.0.1:3425');
    expect(getJson.settings.agentHubBaseUrl).toBe('https://hub.example.com');

    const backupRes = await fetch(`${url}/v1/config/backup`);
    expect(backupRes.status).toBe(200);
    const bundle = await backupRes.json();
    const restoreRes = await fetch(`${url}/v1/config/restore`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ dryRun: true, mode: 'merge', bundle }),
    });
    expect(restoreRes.status).toBe(200);
  });

  it('allows empty string clearing and preserves read-only tolerance for legacy on-disk :3430 configs', async () => {
    const dataDir = makeDir('osmat-settings-legacy-data-');
    const wsDir = makeDir('osmat-settings-legacy-ws-');

    // Simulate a legacy on-disk config that already contains port 3430
    writeFileSync(
      join(dataDir, 'product-settings.json'),
      JSON.stringify({
        upstreamBaseUrl: 'http://127.0.0.1:3430',
        agentHubBaseUrl: 'http://127.0.0.1:3430',
        startInstruction: 'legacy-boot',
        modelProfiles: [
          {
            id: 'legacy-p1',
            name: 'Legacy Magpie',
            presetId: 'custom',
            baseUrl: 'http://127.0.0.1:3430',
            apiKey: '',
            defaultModelId: '',
          },
        ],
        activeModelProfileId: 'legacy-p1',
      }),
      'utf8',
    );

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Startup and read-only GET succeed without crashing
    const bootGet = await fetch(`${url}/v1/product/settings`);
    expect(bootGet.status).toBe(200);
    const bootJson = (await bootGet.json()) as {
      settings: { upstreamBaseUrl: string; agentHubBaseUrl: string; startInstruction: string };
    };
    expect(bootJson.settings.upstreamBaseUrl).toBe('http://127.0.0.1:3430');
    expect(bootJson.settings.startInstruction).toBe('legacy-boot');

    // Unrelated update omitting URL fields still succeeds
    const unrelatedRes = await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ startInstruction: 'updated-instruction' }),
    });
    expect(unrelatedRes.status).toBe(200);

    // Omitting baseUrl on a profile patch also succeeds
    const profileRenameRes = await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ modelProfiles: [{ id: 'legacy-p1', name: 'Renamed Legacy' }] }),
    });
    expect(profileRenameRes.status).toBe(200);

    // Writing a new :3430 URL is rejected
    const rejectRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:3430' }),
    });
    expect(rejectRes.status).toBe(400);

    // Clearing all URLs with empty string "" succeeds
    const clearRes = await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: '',
        agentHubBaseUrl: '',
        modelProfiles: [{ id: 'legacy-p1', baseUrl: '' }],
      }),
    });
    expect(clearRes.status).toBe(200);
    const clearedJson = (await clearRes.json()) as {
      settings: {
        upstreamBaseUrl: string;
        agentHubBaseUrl: string;
        modelProfiles: Array<{ id: string; baseUrl: string }>;
      };
    };
    expect(clearedJson.settings.upstreamBaseUrl).toBe('');
    expect(clearedJson.settings.agentHubBaseUrl).toBe('');
    expect(clearedJson.settings.modelProfiles[0]?.baseUrl).toBe('');
  });

  it('prevents an older background SWR probe from overwriting a forced refresh (useCache: false) while preserving normal cache hits', async () => {
    const store = new OsmatHubStore();
    invalidateMagpieDiscoveryCache(store);
    const endpoint = 'http://127.0.0.1:3425';

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    let fetchCount = 0;
    let resolveStaleSwr!: (res: Response) => void;
    const staleSwrPromise = new Promise<Response>((resolve) => {
      resolveStaleSwr = resolve;
    });

    const stubFetch: typeof fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return makeModelsResponse(['openai/gpt-4.1-v1']);
      }
      if (fetchCount === 2) {
        // Background SWR probe: resolves slowly with stale model list
        return staleSwrPromise;
      }
      // Forced refresh probe (useCache: false): resolves immediately with fresh model list
      return makeModelsResponse(['openai/gpt-5-fresh']);
    }) as typeof fetch;

    // Stub global fetch so isDefaultFetch === true inside discoverMagpieModelsReadOnly
    vi.stubGlobal('fetch', stubFetch);

    // 1. Initial discovery populates cache
    const first = await discoverMagpieModelsReadOnly(store, endpoint, 'test-key', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(first.connected).toBe(true);
    expect(first.models.map((m) => m.id)).toEqual(['openai/gpt-4.1-v1']);
    expect(fetchCount).toBe(1);

    // 2. Normal useCache: true within 15s TTL hits cache without another fetch
    nowMs += 5_000;
    const cachedHit = await discoverMagpieModelsReadOnly(store, endpoint, 'test-key', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(cachedHit.models.map((m) => m.id)).toEqual(['openai/gpt-4.1-v1']);
    expect(fetchCount).toBe(1);

    // 3. Advance past 15s TTL (still within 120s stale window) and trigger SWR background probe
    nowMs += 20_000;
    const staleRead = await discoverMagpieModelsReadOnly(store, endpoint, 'test-key', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(staleRead.models.map((m) => m.id)).toEqual(['openai/gpt-4.1-v1']);
    expect(fetchCount).toBe(2);

    // 4. While SWR probe (#2) is still pending, trigger forced refresh (useCache: false)
    const forced = await discoverMagpieModelsReadOnly(store, endpoint, 'test-key', undefined, {
      useCache: false,
    });
    expect(forced.connected).toBe(true);
    expect(forced.models.map((m) => m.id)).toEqual(['openai/gpt-5-fresh']);
    expect(fetchCount).toBe(3);

    // 5. Older SWR probe (#2) now resolves later with stale data
    resolveStaleSwr(makeModelsResponse(['openai/gpt-4.1-stale-overwrite']));
    await new Promise((r) => setTimeout(r, 20));

    // 6. Cached read MUST still hold the fresh forced-refresh result (0 stale overwrites) and hit cache
    const afterRace = await discoverMagpieModelsReadOnly(store, endpoint, 'test-key', undefined, {
      useCache: true,
      allowStale: true,
    });
    expect(afterRace.models.map((m) => m.id)).toEqual(['openai/gpt-5-fresh']);
    expect(fetchCount).toBe(3);
  });

  it('classifies native Anthropic discovered models and non-builtin fallback descriptors as anthropic-messages', async () => {
    const store = new OsmatHubStore();
    const anthropicFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
            { id: 'claude-future-nonbuiltin', display_name: 'Claude Future' },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      )) as typeof fetch;

    const discovered = await discoverMagpieModelsReadOnly(
      store,
      'https://api.anthropic.com',
      'sk-ant-test',
      anthropicFetch,
      { useCache: false },
    );
    expect(discovered.connected).toBe(true);
    expect(discovered.models.find((m) => m.id === 'claude-opus-4-6')?.preferredWireApi).toBe('anthropic-messages');
    expect(discovered.models.find((m) => m.id === 'claude-future-nonbuiltin')?.preferredWireApi).toBe('anthropic-messages');

    const nonBuiltinAnthropic = await resolveModelDescriptor({
      requestedModelId: 'claude-brand-new-2026',
      store,
      upstreamBaseUrl: 'https://api.anthropic.com/v1',
      upstreamApiKey: 'sk-ant-test',
      probeLiveMagpie: false,
    });
    expect(nonBuiltinAnthropic.preferredWireApi).toBe('anthropic-messages');

    const nonBuiltinGemini = await resolveModelDescriptor({
      requestedModelId: 'gemini-future-preview',
      store,
      upstreamBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      upstreamApiKey: 'AIza-test',
      probeLiveMagpie: false,
    });
    expect(nonBuiltinGemini.preferredWireApi).toBe('gemini-generate-content');
  });

  it('isolates active-profile discovery cache and in-flight promises from ad-hoc POST /v1/models/probe and unrelated forced refreshes', async () => {
    const store = new OsmatHubStore();
    invalidateMagpieDiscoveryCache(store);
    const activeUrl = 'http://127.0.0.1:3425';
    const draftUrl = 'http://127.0.0.1:3426';

    let nowMs = 1_700_100_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    let activeFetches = 0;
    let draftFetches = 0;
    let resolveInFlightActive!: (res: Response) => void;
    const inFlightActivePromise = new Promise<Response>((resolve) => {
      resolveInFlightActive = resolve;
    });

    const stubFetch: typeof fetch = (async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(activeUrl)) {
        activeFetches += 1;
        return inFlightActivePromise;
      }
      if (url.startsWith(draftUrl)) {
        draftFetches += 1;
        return makeModelsResponse(['draft/custom-model']);
      }
      return makeModelsResponse(['unexpected/model']);
    }) as typeof fetch;

    vi.stubGlobal('fetch', stubFetch);

    // 1. Start concurrent active-profile discovery (in-flight)
    const activePromise1 = discoverMagpieModelsReadOnly(store, activeUrl, 'sk-active', undefined, {
      useCache: true,
    });
    expect(activeFetches).toBe(1);

    // 2. Run stateless ad-hoc probe (same options as POST /v1/models/probe) for a draft URL
    const draftProbe = await discoverMagpieModelsReadOnly(store, draftUrl, 'sk-draft', undefined, {
      useCache: false,
      bypassCache: true,
    });
    expect(draftProbe.connected).toBe(true);
    expect(draftProbe.models.map((m) => m.id)).toEqual(['draft/custom-model']);
    expect(draftFetches).toBe(1);

    // 3. Also run a non-stateless forced refresh for an unrelated key; active in-flight must stay intact
    const unrelatedForced = await discoverMagpieModelsReadOnly(store, draftUrl, 'sk-other', undefined, {
      useCache: false,
    });
    expect(unrelatedForced.connected).toBe(true);
    expect(draftFetches).toBe(2);

    // 4. Second concurrent caller for active profile must STILL coalesce on the original in-flight promise
    const activePromise2 = discoverMagpieModelsReadOnly(store, activeUrl, 'sk-active', undefined, {
      useCache: true,
    });
    expect(activeFetches).toBe(1);

    // 5. Resolve active in-flight probe; its result must populate the active cache (epoch was not bumped)
    resolveInFlightActive(makeModelsResponse(['openai/gpt-5.4-active']));
    const [res1, res2] = await Promise.all([activePromise1, activePromise2]);
    expect(res1.models.map((m) => m.id)).toEqual(['openai/gpt-5.4-active']);
    expect(res2.models.map((m) => m.id)).toEqual(['openai/gpt-5.4-active']);

    // 6. Subsequent cached read for active profile hits cache with 0 extra fetches
    nowMs += 1_000;
    const cachedActive = await discoverMagpieModelsReadOnly(store, activeUrl, 'sk-active', undefined, {
      useCache: true,
    });
    expect(cachedActive.models.map((m) => m.id)).toEqual(['openai/gpt-5.4-active']);
    expect(activeFetches).toBe(1);

    // 7. Draft probe did NOT pollute cache for (draftUrl, 'sk-draft')
    const draftCacheCheck = await discoverMagpieModelsReadOnly(store, draftUrl, 'sk-draft', undefined, {
      useCache: true,
    });
    expect(draftCacheCheck.connected).toBe(true);
    expect(draftFetches).toBe(3);
  });
});
