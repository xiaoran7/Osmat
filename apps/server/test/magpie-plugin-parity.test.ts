/**
 * Regression tests for Magpie plugin masked-secret handling, reusePrimaryEndpoint routing,
 * forced dashboard refresh cache eviction, and HTTP 400 JSON payload validation.
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server /v1/plugins/magpie/* secret, endpoint, cache, and JSON parity regressions', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('ignores masked secret placeholders on PATCH /config and POST /probe without corrupting stored keys or triggering ByteString errors', async () => {
    const dataDir = makeDir('osmat-mp-mask-data-');
    const wsDir = makeDir('osmat-mp-mask-ws-');
    const seenHeaders: Array<{ url: string; auth: string | null; cfSec: string | null }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const hdrs = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: hdrs.get('Authorization'),
        cfSec: hdrs.get('CF-Access-Client-Secret'),
      });
      if (String(input).endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.1' }), { status: 200 });
      }
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5.4' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Save real secrets first
    const initRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-mask.example.com',
        apiKey: 'sk-real-secret-5678',
        cfClientId: 'cf-id-1',
        cfClientSecret: 'cf-real-secret-9999',
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { config: { apiKeyMasked: string } };
    expect(initJson.config.apiKeyMasked).toBe('sk-r••••5678');

    // Submitting masked placeholders on PATCH /config preserves stored secrets
    const maskedPatch = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        apiKey: 'sk-r••••5678',
        cfClientSecret: 'cf-r••••9999',
        enabledMcpServers: ['web-search'],
      }),
    });
    expect(maskedPatch.status).toBe(200);
    const persisted = JSON.parse(readFileSync(join(dataDir, 'magpie-plugin.json'), 'utf8')) as {
      apiKey: string;
      cfClientSecret: string;
    };
    expect(persisted.apiKey).toBe('sk-real-secret-5678');
    expect(persisted.cfClientSecret).toBe('cf-real-secret-9999');

    // Probing with masked placeholders on same origin uses real stored secrets (no ByteString TypeError)
    seenHeaders.length = 0;
    const maskedProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-mask.example.com',
        apiKey: 'sk-r••••5678',
        cfClientSecret: 'cf-r••••9999',
      }),
    });
    expect(maskedProbe.status).toBe(200);
    const probeJson = (await maskedProbe.json()) as { ok: boolean };
    expect(probeJson.ok).toBe(true);
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((h) => h.auth === 'Bearer sk-real-secret-5678' && h.cfSec === 'cf-real-secret-9999')).toBe(true);
  });

  it('routes reusePrimaryEndpoint: true strictly to primaryBase even when a stale custom baseUrl is stored', async () => {
    const dataDir = makeDir('osmat-mp-reuse-data-');
    const wsDir = makeDir('osmat-mp-reuse-ws-');
    const requestedUrls: Array<{ url: string; auth: string | null }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      requestedUrls.push({ url: String(input), auth: hdrs.Authorization ?? null });
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5.4' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'https://primary-gw.example.com', upstreamApiKey: 'sk-primary-key' }),
    });

    // Save custom endpoint first
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://stale-custom.example.com',
        apiKey: 'sk-custom-key',
      }),
    });

    // Switch back to reusePrimaryEndpoint: true WITHOUT clearing baseUrl
    const switchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: true }),
    });
    expect(switchRes.status).toBe(200);
    const switchJson = (await switchRes.json()) as { config: { effectiveBaseUrl: string; reusePrimaryEndpoint: boolean } };
    expect(switchJson.config.reusePrimaryEndpoint).toBe(true);
    expect(switchJson.config.effectiveBaseUrl).toBe('https://primary-gw.example.com');

    // Live proxy calls route to primary-gw with primary key, never stale-custom
    requestedUrls.length = 0;
    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(requestedUrls.every((r) => r.url.startsWith('https://primary-gw.example.com/'))).toBe(true);
    expect(requestedUrls.every((r) => r.auth === 'Bearer sk-primary-key')).toBe(true);
  });

  it('evicts cached dashboard snapshot on refresh=1 even when upstream fails, preventing stale ok: true reads', async () => {
    const dataDir = makeDir('osmat-mp-evict-data-');
    const wsDir = makeDir('osmat-mp-evict-ws-');
    let upstreamDown = false;

    const mockFetch: typeof fetch = (async (input) => {
      if (upstreamDown) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      }
      if (String(input).endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: false, baseUrl: 'https://magpie-evict.example.com' }),
    });

    // Warm cache with healthy response
    const healthy = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
    expect(healthy.ok).toBe(true);

    // Upstream goes down; forced refresh fails AND evicts the cached snapshot
    upstreamDown = true;
    const forcedFail = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h&refresh=1`)).json()) as { ok: boolean };
    expect(forcedFail.ok).toBe(false);

    // Subsequent normal read must NOT return stale ok: true from cache
    const afterFail = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
    expect(afterFail.ok).toBe(false);
  });

  it('returns HTTP 400 invalid_json instead of HTTP 502 on malformed or non-object JSON POST bodies', async () => {
    const dataDir = makeDir('osmat-mp-json-data-');
    const wsDir = makeDir('osmat-mp-json-ws-');
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-json.example.com',
        enabledMcpServers: ['web-search'],
      }),
    });

    const endpoints = [
      '/v1/plugins/magpie/usage/requests',
      '/v1/plugins/magpie/mcp/tools',
      '/v1/plugins/magpie/mcp/call',
      '/v1/plugins/magpie/probe',
      '/v1/plugins/magpie/config',
    ];
    for (const path of endpoints) {
      for (const badBody of ['{broken', '[1,2,3]', '"just-a-string"']) {
        const res = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: badBody,
        });
        expect(res.status, `Expected 400 for POST ${path} with ${badBody}`).toBe(400);
        const json = (await res.json()) as { ok: boolean; error: string };
        expect(json.ok).toBe(false);
        expect(json.error).toBe('invalid_json');
      }
    }
  });
});
