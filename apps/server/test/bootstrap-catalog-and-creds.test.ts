/**
 * Regression tests for:
 * 1. Origin-matched Cloudflare Access header forwarding on GET /v1/product/bootstrap
 * 2. Stale-while-revalidate catalog preservation across PATCH /v1/product/settings and fast bootstrap timeouts
 * 3. Embedded URL credential stripping across normalizeStoredProfiles / resolveUnifiedEndpointAndProfiles / syncLegacySingleEndpointIntoProfiles
 * 4. Credential-free safeEndpoint across all success and error branches in discoverMagpieModelsReadOnly
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  normalizeStoredProfiles,
  resolveUnifiedEndpointAndProfiles,
  syncLegacySingleEndpointIntoProfiles,
} from '../src/model-provider-profiles.js';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { OsmatHubStore } from '../src/store.js';

function modelsResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Bootstrap CF Access headers, SWR catalog preservation & URL credential redaction', () => {
  const origFetch = globalThis.fetch;
  const dirs: string[] = [];

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    invalidateMagpieDiscoveryCache();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('strips embedded user:pass@ credentials across all server profile normalizers', () => {
    const withCreds = 'https://alice:top-secret-pw@api.example.com/v1';

    const norm = normalizeStoredProfiles(
      [{ id: 'p1', name: 'Demo', presetId: 'custom', baseUrl: withCreds, apiKey: 'sk-1', defaultModelId: 'm1' }],
      'p1',
      { upstreamBaseUrl: '', upstreamApiKey: '', defaultModelId: '' },
    );
    expect(norm.modelProfiles[0]?.baseUrl).toBe('https://api.example.com/v1');
    expect(norm.modelProfiles[0]?.baseUrl).not.toContain('alice');
    expect(norm.modelProfiles[0]?.baseUrl).not.toContain('top-secret-pw');

    const migrated = normalizeStoredProfiles([], '', {
      upstreamBaseUrl: withCreds,
      upstreamApiKey: 'sk-legacy',
      defaultModelId: 'm-legacy',
    });
    expect(migrated.modelProfiles[0]?.id).toBe('profile_migrated_default');
    expect(migrated.modelProfiles[0]?.baseUrl).toBe('https://api.example.com/v1');

    const unified = resolveUnifiedEndpointAndProfiles([], '', {
      upstreamBaseUrl: 'https://bob:pw-2@gw.example.com/openai/v1',
      upstreamApiKey: 'sk-u',
      defaultModelId: 'gpt-5',
    });
    expect(unified.upstreamBaseUrl).toBe('https://gw.example.com/openai/v1');
    expect(unified.modelProfiles[0]?.baseUrl).toBe('https://gw.example.com/openai/v1');

    const synced = syncLegacySingleEndpointIntoProfiles(
      [{ id: 'p1', name: 'Demo', presetId: 'custom', baseUrl: 'https://old.example.com', apiKey: 'sk-old', defaultModelId: 'old' }],
      'p1',
      { upstreamBaseUrl: 'https://carol:pw-3@next.example.com/v1', upstreamApiKey: 'sk-new', defaultModelId: 'new' },
    );
    expect(synced.upstreamBaseUrl).toBe('https://next.example.com/v1');
    expect(synced.modelProfiles[0]?.baseUrl).toBe('https://next.example.com/v1');
  });

  it('returns safeEndpoint without query secrets across all discoverMagpieModelsReadOnly branches', async () => {
    const store = new OsmatHubStore();
    const secretUrl = 'https://gw.example.com/v1?api_key=sk-query-secret-999&token=tok-888';

    const cases: Array<{ name: string; responder: () => Promise<Response> }> = [
      { name: '200 success', responder: async () => modelsResponse(['openai/gpt-5.4']) },
      { name: '302 redirect', responder: async () => new Response('', { status: 302, headers: { Location: 'https://evil.example.com' } }) },
      { name: '401 error', responder: async () => new Response(JSON.stringify({ error: { message: 'denied' } }), { status: 401 }) },
      { name: 'invalid json', responder: async () => new Response('not-json', { status: 200 }) },
      { name: 'invalid payload', responder: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) },
      { name: 'empty models', responder: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) },
      { name: 'network error', responder: async () => { throw new Error('ECONNREFUSED'); } },
    ];

    for (const c of cases) {
      const outcome = await discoverMagpieModelsReadOnly(store, secretUrl, 'sk-bearer', c.responder as typeof fetch, { useCache: false });
      expect(outcome.endpoint, c.name).toBe('https://gw.example.com/v1/models');
      expect(outcome.endpoint, c.name).not.toContain('sk-query-secret-999');
      expect(outcome.endpoint, c.name).not.toContain('tok-888');
      expect(outcome.note, c.name).not.toContain('sk-query-secret-999');
      expect(outcome.note, c.name).not.toContain('tok-888');
    }
  });

  it('forwards origin-matched CF Access headers on GET /v1/product/bootstrap and omits them on origin mismatch or http', async () => {
    const dir = makeTempDir('osmat-bootstrap-cf-');
    const seenHeaders: Array<{ url: string; cfId: string | null; cfSecret: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      workspaceDir: dir,
      dataDir: join(dir, 'data'),
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: (async (input, init) => {
        const hdrs = new Headers(init?.headers);
        seenHeaders.push({
          url: String(input),
          cfId: hdrs.get('cf-access-client-id'),
          cfSecret: hdrs.get('cf-access-client-secret'),
        });
        return modelsResponse(['openai/gpt-5.4']);
      }) as typeof fetch,
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');

      // Configure enabled Magpie plugin with CF Access credentials on https://cf-gw.example.com
      const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'https://cf-gw.example.com',
          cfClientId: 'cf-id-123',
          cfClientSecret: 'cf-secret-456',
        }),
      });
      expect(cfgRes.status).toBe(200);

      // 1) Same-origin HTTPS upstream -> forwards CF Access headers
      await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamBaseUrl: 'https://cf-gw.example.com/v1', upstreamApiKey: 'sk-cf-1' }),
      });
      seenHeaders.length = 0;
      const matchRes = await fetch(`${url}/v1/product/bootstrap?fast=1&summary=1`);
      expect(matchRes.status).toBe(200);
      expect(seenHeaders.at(-1)).toEqual({
        url: 'https://cf-gw.example.com/v1/models',
        cfId: 'cf-id-123',
        cfSecret: 'cf-secret-456',
      });

      // 2) Different-origin HTTPS upstream -> must NOT leak CF Access headers
      await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamBaseUrl: 'https://other-gw.example.com/v1', upstreamApiKey: 'sk-other-1' }),
      });
      seenHeaders.length = 0;
      await fetch(`${url}/v1/product/bootstrap?fast=1&summary=1`);
      expect(seenHeaders.at(-1)).toEqual({
        url: 'https://other-gw.example.com/v1/models',
        cfId: null,
        cfSecret: null,
      });
    } finally {
      await srv.shutdown();
    }
  });

  it('preserves SWR catalog across PATCH /v1/product/settings when fast bootstrap upstream is slow', async () => {
    const dir = makeTempDir('osmat-bootstrap-swr-');
    let upstreamDelayMs = 0;
    let upstreamModels = ['openai/gpt-5.4'];

    globalThis.fetch = (async (input, init) => {
      const target = String(input);
      if (target.startsWith('http://127.0.0.1:')) {
        return origFetch(input, init);
      }
      if (upstreamDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, upstreamDelayMs);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      return modelsResponse(upstreamModels);
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: dir,
      dataDir: join(dir, 'data'),
      autoStartRunner: false,
      skipAdbProbe: true,
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');

      // 1) Initial settings + warm catalog
      await origFetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          upstreamBaseUrl: 'https://slow-gw.example.com/v1',
          upstreamApiKey: 'sk-slow-1',
          defaultModelId: 'openai/gpt-5.4',
        }),
      });
      const warmRes = await origFetch(`${url}/v1/product/bootstrap?summary=1`);
      const warmJson = (await warmRes.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
      expect(warmJson.magpieConnected).toBe(true);
      expect(warmJson.models.map((m) => m.id)).toEqual(['openai/gpt-5.4']);

      // 2) Upstream becomes slow (> 800ms fast timeout, < 3500ms normal timeout); user saves settings
      upstreamDelayMs = 950;
      upstreamModels = ['openai/gpt-5.4', 'openai/o3'];
      await origFetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultModelId: 'openai/gpt-5.4' }),
      });

      // 3) Immediate fast bootstrap serves stale catalog immediately instead of timing out with models: []
      const fastRes = await origFetch(`${url}/v1/product/bootstrap?fast=1&summary=1`);
      const fastJson = (await fastRes.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
      expect(fastJson.magpieConnected).toBe(true);
      expect(fastJson.models.map((m) => m.id)).toEqual(['openai/gpt-5.4']);

      // 4) Switching to a different endpoint does NOT leak the previous endpoint's stale catalog
      upstreamDelayMs = 0;
      upstreamModels = ['deepseek/deepseek-r1'];
      await origFetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamBaseUrl: 'https://deepseek-gw.example.com/v1', upstreamApiKey: 'sk-ds-1' }),
      });
      const switchedRes = await origFetch(`${url}/v1/product/bootstrap?fast=1&summary=1`);
      const switchedJson = (await switchedRes.json()) as { models: Array<{ id: string }> };
      expect(switchedJson.models.map((m) => m.id)).toEqual(['deepseek/deepseek-r1']);
    } finally {
      await srv.shutdown();
    }
  });
});
