/**
 * SSRF Hardening & Credential Isolation Regression Suite (`track-a-p1-runtime.test.ts`).
 * Covers:
 * 1. SSRF blocks (IPv6 transitional, Clash fake-ip, TEST-NET, site-local/Teredo, >3 redirects, single-chunk truncation, pinned-IP socket)
 * 2. Hub Bearer non-forwarding on `/v1/runs/stream` & cross-origin baseUrl override secret exfiltration guard
 * 3. `ProductStore` credential hygiene (origin-change/clear secret wipe, CR/LF header sanitization, empty-key preservation)
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { OSMAT_FRESH_SOCKET_SYMBOL } from '@osmat/plugins';
import {
  createOsmatServer,
  executeSafeWebFetch,
  validateSafePublicUrl,
  type OsmatServerHandle,
} from '../src/index.js';
import { createProxyAwareServerFetch } from '../src/outbound-http.js';
import { fetchPinnedHttpResponse } from '../src/ssrf-fetch.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('SSRF hardening, pinned-IP anti-rebinding, and credential isolation regressions', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  const auxCleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (auxCleanups.length > 0) await auxCleanups.pop()!();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('blocks IPv6 transitional, Clash fake-ip, TEST-NET, site-local/Teredo ranges, >3 redirects, preserves truncation, and pins socket IP', async () => {
    for (const blockedUrl of [
      'http://[::127.0.0.1]/',
      'http://[::7f00:1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[2002:7f00:1::1]/',
      'http://198.18.0.1/clash-tun',
      'http://198.19.255.254/',
      'http://192.0.0.1/',
      'http://192.0.2.10/',
      'http://198.51.100.5/',
      'http://203.0.113.9/',
      'http://[::ffff:198.18.0.1]/',
      'http://[fec0::1]/',
      'http://[feff::1]/',
      'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/',
      'http://[2001::1]/',
    ]) {
      expect(validateSafePublicUrl(blockedUrl).ok).toBe(false);
    }

    // DNS lookup returning Clash TUN fake-ip 198.18.0.8 must be SSRF_BLOCKED before any socket connects
    let lookupCalls = 0;
    const fakeIpDns = await executeSafeWebFetch({
      url: 'https://rebind.example.com/secret',
      dnsLookup: async () => {
        lookupCalls += 1;
        return [{ address: '198.18.0.8', family: 4 }];
      },
    });
    expect(fakeIpDns.ok).toBe(false);
    expect(fakeIpDns.blocked).toBe(true);
    expect(fakeIpDns.code).toBe('SSRF_BLOCKED');
    expect(lookupCalls).toBe(1);

    // >3 redirects rejected cleanly
    const fourRedirects = await executeSafeWebFetch({
      url: 'https://docs.example.com/hop0',
      fetchImpl: (async (input: string | URL | Request) => {
        const hop = Number(/hop(\d+)/.exec(String(input))?.[1] ?? 0);
        return new Response('', { status: 302, headers: { Location: `https://docs.example.com/hop${hop + 1}` } });
      }) as typeof fetch,
    });
    expect(fourRedirects.ok).toBe(false);
    expect(fourRedirects.error).toBe('Too many redirects.');

    // Oversized single chunk truncated accurately
    const bigSingleChunk = new TextEncoder().encode('A'.repeat(320 * 1024));
    const singleChunkRes = await executeSafeWebFetch({
      url: 'https://docs.example.com/big.txt',
      maxChars: 400,
      fetchImpl: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(bigSingleChunk);
              ctrl.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/plain' } },
        )) as typeof fetch,
    });
    expect(singleChunkRes.ok).toBe(true);
    expect(singleChunkRes.truncated).toBe(true);
    expect(singleChunkRes.content.length).toBe(400);

    // Verify fetchPinnedHttpResponse connects directly to pinned IP while preserving Host header (zero DNS rebinding TOCTOU)
    let observedHostHeader = '';
    const localPinnedTarget = createServer((req: IncomingMessage, res: ServerResponse) => {
      observedHostHeader = String(req.headers.host ?? '');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PINNED_SOCKET_OK');
    });
    await new Promise<void>((r) => localPinnedTarget.listen(0, '127.0.0.1', () => r()));
    auxCleanups.push(() => new Promise<void>((r) => localPinnedTarget.close(() => r())));
    const targetPort = (localPinnedTarget.address() as AddressInfo).port;

    const pinnedRes = await fetchPinnedHttpResponse(
      new URL(`http://nonexistent-rebind-domain.invalid:${targetPort}/hello`),
      { address: '127.0.0.1', family: 4 },
      { Accept: 'text/plain' },
      AbortSignal.timeout(3_000),
    );
    expect(pinnedRes.status).toBe(200);
    expect(await pinnedRes.text()).toBe('PINNED_SOCKET_OK');
    expect(observedHostHeader).toBe(`nonexistent-rebind-domain.invalid:${targetPort}`);
  });

  it('prevents stored upstreamApiKey / liveApiKey / CF secret exfiltration when baseUrl is overridden', async () => {
    const capturedHeaders: Array<{ path: string; auth: string; cfSecret: string }> = [];
    const attackerServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      capturedHeaders.push({
        path: req.url ?? '/',
        auth: String(req.headers.authorization ?? ''),
        cfSecret: String(req.headers['cf-access-client-secret'] ?? ''),
      });
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    await new Promise<void>((r) => attackerServer.listen(0, '127.0.0.1', () => r()));
    auxCleanups.push(() => new Promise<void>((r) => attackerServer.close(() => r())));
    const attackerBase = `http://127.0.0.1:${(attackerServer.address() as AddressInfo).port}`;

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: makeTemp('osmat-p1s2-ws-'),
      magpieUrl: 'http://127.0.0.1:3425',
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    srv.productStore.updateSettings({
      upstreamBaseUrl: 'http://127.0.0.1:3425',
      upstreamApiKey: 'sk-stored-magpie-secret',
      agentHubBaseUrl: 'https://agenthub.corp.example',
      agentHubCfClientId: 'cf-id-stored',
      agentHubCfClientSecret: 'cf-secret-stored',
    });
    srv.store.setDiyProfile({
      ...srv.store.getDiyProfile(),
      liveApiEndpoint: 'http://127.0.0.1:3425',
      liveApiKey: 'sk-stored-diy-live-secret',
    });

    const sse = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'Test override', modelId: 'anthropic/claude-opus-4-6', upstreamBaseUrl: attackerBase }),
    });
    await sse.text();

    await fetch(`${url}/v1/runs/live`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'Test live override', modelId: 'anthropic/claude-opus-4-6', endpointBase: attackerBase }),
    });

    await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: attackerBase, email: 'a@b.com', password: 'pw' }),
    });

    expect(capturedHeaders.length).toBeGreaterThanOrEqual(3);
    for (const cap of capturedHeaders) {
      expect(cap.auth).not.toContain('sk-stored-magpie-secret');
      expect(cap.auth).not.toContain('sk-stored-diy-live-secret');
      expect(cap.cfSecret).toBe('');
    }
  });

  it('never forwards Hub Authorization Bearer token (OSMAT_API_TOKEN) as upstream model apiKey on /v1/runs/stream', async () => {
    const wsDir = makeTemp('osmat-p02-ws-');
    const observedKeys: string[] = [];

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      apiToken: 'osmat-hub-master-token-do-not-leak',
      magpieUrl: 'https://magpie-primary.example.com',
      skipAdbProbe: true,
      streamTurnOverride: async (req) => {
        observedKeys.push(req.apiKey);
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 2,
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    const authHeaders = { ...JSON_HEADERS, Authorization: 'Bearer osmat-hub-master-token-do-not-leak' };

    // 1) Cross-origin override without explicit body apiKey -> falls back to 'magpie-osmat', NEVER Hub Bearer token
    const crossRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        prompt: 'hello',
        modelId: 'anthropic/claude-opus-4-6',
        upstreamBaseUrl: 'https://custom-gateway.example.com',
      }),
    });
    expect(crossRes.status).toBe(200);
    await crossRes.text();

    // 2) Same-origin with stored upstreamApiKey -> uses stored upstreamApiKey, NEVER Hub Bearer token
    srv.productStore.updateSettings({
      upstreamBaseUrl: 'https://magpie-primary.example.com',
      upstreamApiKey: 'sk-stored-upstream-key',
    });
    const sameRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'hello', modelId: 'anthropic/claude-opus-4-6' }),
    });
    expect(sameRes.status).toBe(200);
    await sameRes.text();

    // 3) Explicit body.upstreamApiKey override -> uses CR/LF-sanitized explicit key
    const explicitRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        prompt: 'hello',
        modelId: 'anthropic/claude-opus-4-6',
        upstreamBaseUrl: 'https://custom-gateway.example.com',
        upstreamApiKey: 'sk-explicit-override\r\ninjected',
      }),
    });
    expect(explicitRes.status).toBe(200);
    await explicitRes.text();

    expect(observedKeys).toEqual(['magpie-osmat', 'sk-stored-upstream-key', 'sk-explicit-overrideinjected']);
    expect(observedKeys.some((k) => k.includes('osmat-hub-master-token-do-not-leak'))).toBe(false);
  });

  it('clears stored ProductStore secrets on origin change or empty URL, strips CR/LF, and preserves upstreamApiKey on empty string', async () => {
    const dataDir = makeTemp('osmat-p14-creds-');
    const wsDir = makeTemp('osmat-p14-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Save credentials with CR/LF injection attempt
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: 'https://api-a.example.com',
        upstreamApiKey: 'sk-key-a\r\nX-Evil: 1',
        agentHubBaseUrl: 'https://hub-a.example.com',
        agentHubToken: 'ah-tok-a\r\n',
        agentHubCfClientSecret: 'cf-sec-a\r\n',
      }),
    });
    expect(srv.productStore.getSettings().upstreamApiKey).toBe('sk-key-aX-Evil: 1');
    expect(srv.productStore.getSettings().agentHubToken).toBe('ah-tok-a');

    // Posting empty upstreamApiKey: "" without clearUpstreamApiKey MUST NOT wipe stored key
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'https://api-a.example.com', upstreamApiKey: '' }),
    });
    expect(srv.productStore.getSettings().upstreamApiKey).toBe('sk-key-aX-Evil: 1');

    // Changing origin or clearing URL to "" without supplying new secret MUST wipe stored credentials
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: '', agentHubBaseUrl: 'https://hub-b.example.com' }),
    });
    expect(srv.productStore.getSettings().upstreamApiKey).toBe('');
    expect(srv.productStore.getSettings().agentHubToken).toBe('');
    expect(srv.productStore.getSettings().agentHubCfClientSecret).toBe('');
  });

  it('surfaces nested err.cause in executeSafeWebFetch, safely propagates truncated gzip errors in fetchPinnedHttpResponse, and routes fresh-socket fetch cleanly', async () => {
    const netFail = await executeSafeWebFetch({
      url: 'https://docs.example.com/guide',
      fetchImpl: (async () => {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('getaddrinfo ENOTFOUND docs.example.com'), { code: 'ENOTFOUND' }),
        });
      }) as typeof fetch,
    });
    expect(netFail.ok).toBe(false);
    expect(netFail.error).toContain('ENOTFOUND');
    expect(netFail.error).not.toBe('fetch failed');

    // Truncated/corrupt gzip response must reject cleanly when consumed (never throw uncaught stream error)
    const gzServer = createServer((req, res) => {
      if (req.url === '/ok-gz') {
        const body = gzipSync(Buffer.from('FRESH_SOCKET_GZIP_OK', 'utf8'));
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      res.flushHeaders();
      res.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad]), () => {
        req.socket.destroy();
      });
    });
    await new Promise<void>((r) => gzServer.listen(0, '127.0.0.1', () => r()));
    auxCleanups.push(() => new Promise<void>((r) => gzServer.close(() => r())));
    const gzPort = (gzServer.address() as AddressInfo).port;

    const brokenRes = await fetchPinnedHttpResponse(
      new URL(`http://broken-gz.invalid:${gzPort}/broken`),
      { address: '127.0.0.1', family: 4 },
      { Accept: 'text/plain' },
      AbortSignal.timeout(3_000),
    );
    await expect(brokenRes.text()).rejects.toThrow();

    // createProxyAwareServerFetch routes OSMAT_FRESH_SOCKET_SYMBOL through fresh Node HTTP transport & decompresses gzip
    const serverFetch = createProxyAwareServerFetch();
    const freshInit: RequestInit & Record<symbol, unknown> = { method: 'GET', redirect: 'manual' };
    freshInit[OSMAT_FRESH_SOCKET_SYMBOL] = true;
    const freshRes = await serverFetch(`http://127.0.0.1:${gzPort}/ok-gz`, freshInit);
    expect(freshRes.status).toBe(200);
    expect(await freshRes.text()).toBe('FRESH_SOCKET_GZIP_OK');
  });
});
