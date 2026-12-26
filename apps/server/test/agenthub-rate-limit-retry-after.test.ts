/**
 * End-to-end server proxy regression tests for HTTP 429 `Retry-After` propagation and zero-amplification fast-fail.
 * Uses two real local mock HTTP endpoints injecting delta-seconds and HTTP-date `Retry-After` headers
 * plus subsequent recovery, verifying 1x amplification, zero 20s stall, header forwarding, local-direct enrichment,
 * SSE `Retry-After` forwarding, and 0 duplicate writes.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

function listenServer(srv: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return reject(new Error('expected tcp address'));
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(srv: Server): Promise<void> {
  return new Promise((resolve) => srv.close(() => resolve()));
}

describe('AgentHub server proxy HTTP 429 Retry-After propagation', () => {
  let server: OsmatServerHandle | undefined;
  let root = '';
  const mockServers: Server[] = [];

  afterEach(async () => {
    if (server) await server.shutdown();
    server = undefined;
    while (mockServers.length > 0) {
      const srv = mockServers.pop()!;
      await closeServer(srv);
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  it('fast-fails 429 in 1 upstream request without 20s stall, forwards Retry-After (delta-seconds & HTTP-date) on JSON/SSE/POST, and recovers cleanly', async () => {
    // Mock Endpoint A: delta-seconds Retry-After: 60 (JSON GET, SSE stream, and POST write)
    let epAGetHits = 0;
    let epASseHits = 0;
    let epAPostHits = 0;
    let epARecovered = false;
    const endpointA = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/v3/remote/stream') {
        epASseHits += 1;
        if (!epARecovered) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
          res.end(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Stream rate limited' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('id: 101\ndata: {"ok":true}\n\n');
        return;
      }
      if (req.method === 'POST') {
        epAPostHits += 1;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
        res.end(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Write rate limited' }));
        return;
      }
      epAGetHits += 1;
      if (!epARecovered) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
        res.end(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Slow down A' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cursor: 101, runners: [{ runner_id: 'remote-a', online: true }], sessions: [] }));
    });
    mockServers.push(endpointA);

    // Mock Endpoint B: HTTP-date Retry-After (+45s) with recovery
    let epBGetHits = 0;
    let epBRecovered = false;
    let lastHttpDateHeader = '';
    const endpointB = createServer((req, res) => {
      epBGetHits += 1;
      if (!epBRecovered) {
        lastHttpDateHeader = new Date(Date.now() + 45_000).toUTCString();
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': lastHttpDateHeader });
        res.end(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Slow down B' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        cursor: 202,
        runners: [{ runner_id: 'remote-b', online: true }],
        sessions: [{ runner_id: 'remote-b', hub_session_id: 'chat-b', online: true }],
      }));
    });
    mockServers.push(endpointB);

    const [urlA, urlB] = await Promise.all([listenServer(endpointA), listenServer(endpointB)]);

    root = mkdtempSync(join(tmpdir(), 'osmat-429-e2e-'));
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    server.productStore.updateSettings({ agentHubBaseUrl: urlA, agentHubToken: 'tok-a', agentHubCookie: '' });
    const osmatBase = (await server.start(0)).url;
    const directClient = new AgentHubGatewayClient(server.productStore);

    // 1. Direct AgentHubGatewayClient.proxyJson on Endpoint A: 1x request, fast-fail (<1000ms), exposes retryAfter & retryAfterMs
    const t0 = Date.now();
    const proxyRes = await directClient.proxyJson('GET', '/v3/remote/sessions');
    const elapsedMs = Date.now() - t0;
    expect(epAGetHits).toBe(1);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(proxyRes).toMatchObject({
      ok: false,
      status: 429,
      code: 'rate_limited',
      retryAfter: '60',
      retryAfterMs: 60_000,
    });

    // 2. Raw HTTP route /v3/remote/sessions forwards Retry-After: 60 without local runner
    const rawSessionsRes = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(rawSessionsRes.status).toBe(429);
    expect(rawSessionsRes.headers.get('retry-after')).toBe('60');
    expect(epAGetHits).toBe(2);

    // 3. SSE route /v3/remote/stream forwards Retry-After: 60 on upstream 429
    const sse429Res = await fetch(`${osmatBase}/v3/remote/stream`);
    expect(sse429Res.status).toBe(429);
    expect(sse429Res.headers.get('retry-after')).toBe('60');
    expect(epASseHits).toBe(1);

    // 4. POST write route issues single attempt (0 duplicate writes) and forwards Retry-After: 60
    const postRes = await fetch(`${osmatBase}/v3/remote/runners/remote-a/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_cmd_id: 'cmd-1', command: { action: 'ping' } }),
    });
    expect(postRes.status).toBe(429);
    expect(postRes.headers.get('retry-after')).toBe('60');
    expect(epAPostHits).toBe(1);

    // 5. Recovery on Endpoint A
    epARecovered = true;
    const recoveredA = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(recoveredA.status).toBe(200);
    expect(await recoveredA.json()).toMatchObject({ ok: true, cursor: 101 });
    const recoveredSse = await fetch(`${osmatBase}/v3/remote/stream`);
    expect(recoveredSse.status).toBe(200);
    expect(await recoveredSse.text()).toContain('id: 101');

    // 6. Switch to Endpoint B (HTTP-date Retry-After)
    server.productStore.updateSettings({ agentHubBaseUrl: urlB, agentHubToken: 'tok-b', agentHubCookie: '' });
    const tB = Date.now();
    const proxyB = await directClient.proxyJson('GET', '/v3/remote/sessions');
    expect(Date.now() - tB).toBeLessThan(1_000);
    expect(epBGetHits).toBe(1);
    expect(proxyB.status).toBe(429);
    expect(proxyB.retryAfter).toBe(lastHttpDateHeader);
    expect(proxyB.retryAfterMs).toBeGreaterThanOrEqual(42_000);
    expect(proxyB.retryAfterMs).toBeLessThanOrEqual(47_000);

    // Raw route forwards HTTP-date Retry-After header intact
    const rawB = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(rawB.status).toBe(429);
    expect(rawB.headers.get('retry-after')).toBe(lastHttpDateHeader);
    expect(epBGetHits).toBe(2);

    // Recovery on Endpoint B
    epBRecovered = true;
    const recoveredB = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(recoveredB.status).toBe(200);
    expect(await recoveredB.json()).toMatchObject({
      ok: true,
      cursor: 202,
      sessions: [{ hub_session_id: 'chat-b' }],
    });
  });

  it('includes gateway_retry_after_ms when localDirect enriches HTTP 200 local-first sessions during cloud 429', async () => {
    root = mkdtempSync(join(tmpdir(), 'osmat-429-local-'));
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    const localIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(localIdentity));
    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: localIdentity.device_id,
      registered: true,
      gateway: 'https://cloud.example.org',
    }));

    let cloudHits = 0;
    const binding = { hub_session_id: 'local-readable', provider_session_id: 'native-1', workspace_path: 'ws' };
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-1' });
        if (url.pathname === '/api/snapshot') return Response.json({ sessions: [binding] });
        if (url.pathname === '/v3/remote/sessions') {
          cloudHits += 1;
          return Response.json(
            { ok: false, error: 'rate_limited', message: 'Quota exceeded' },
            { status: 429, headers: { 'Retry-After': '60' } },
          );
        }
        return Response.json({});
      },
    });
    server.productStore.updateSettings({
      agentHubBaseUrl: 'https://cloud.example.org',
      agentHubToken: 'tok-local',
      agentHubCookie: '',
    });
    const base = (await server.start(0)).url;

    const res = await fetch(`${base}/v3/remote/sessions`);
    expect(res.status).toBe(200);
    expect(cloudHits).toBe(1);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: 429,
      gateway_error: 'rate_limited',
      gateway_message: 'Quota exceeded',
      gateway_auth_error: false,
      gateway_retry_after_ms: 60_000,
      sessions: [{ hub_session_id: 'local-readable' }],
    });
  });

  it('does not fail over bound Tailnet route 429 to secondary route or base on JSON GET or SSE, preserving Retry-After in 1 request', async () => {
    const gateway = 'https://gateway.example.org';
    const tailnetA = 'https://station-a.example.ts.net:3443';
    const tailnetB = 'https://station-b.example.ts.net:3443';

    root = mkdtempSync(join(tmpdir(), 'osmat-429-tailnet-'));
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    const tnIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(tnIdentity));
    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: tnIdentity.device_id,
      registered: true,
      gateway,
      preferred_gateways: [tailnetA, tailnetB],
    }));

    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      calls.push(url.href);
      if (url.origin === tailnetA) {
        return Response.json(
          { ok: false, error: 'rate_limited', message: 'Tailnet gateway rate limited' },
          { status: 429, headers: { 'Retry-After': '60' } },
        );
      }
      if (url.pathname === '/v3/remote/stream') {
        return new Response('id: 99\ndata: {"ok":true}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({ ok: true, cursor: 99, runners: [], sessions: [] });
    };

    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: fakeFetch,
    });
    server.productStore.updateSettings({
      agentHubBaseUrl: gateway,
      agentHubToken: 'tok-tn',
      agentHubCookie: '',
    });
    server.runnerSidecar.syncGatewayHint(gateway, server.productStore.getPublicSettings().agentHubAuthFingerprint);
    const osmatBase = (await server.start(0)).url;

    // 1. Direct proxyJson with bound Tailnet routes: single request to tailnetA, returns 429 + Retry-After: 60
    const client = new AgentHubGatewayClient(server.productStore, fakeFetch, () => [tailnetA, tailnetB]);
    const proxyRes = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(calls).toEqual([`${tailnetA}/v3/remote/sessions`]);
    expect(proxyRes).toMatchObject({
      ok: false,
      status: 429,
      code: 'rate_limited',
      retryAfter: '60',
      retryAfterMs: 60_000,
      body: { ok: false, error: 'rate_limited', message: 'Tailnet gateway rate limited' },
    });

    // 2. SSE /v3/remote/stream with bound Tailnet routes: single request to tailnetA, returns 429 + Retry-After: 60
    calls.length = 0;
    const sseRes = await fetch(`${osmatBase}/v3/remote/stream`);
    expect(calls).toEqual([`${tailnetA}/v3/remote/stream`]);
    expect(sseRes.status).toBe(429);
    expect(sseRes.headers.get('retry-after')).toBe('60');
  });
});
