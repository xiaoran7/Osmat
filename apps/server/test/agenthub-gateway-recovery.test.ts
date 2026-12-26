import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const deskIdentity = makeSyntheticRunnerIdentity();

const gateway = 'https://gateway.example.org';
const tailnet = 'https://station.example.ts.net:3443';
const settings = {
  agentHubBaseUrl: gateway, agentHubToken: 'fixture', agentHubCookie: '',
  agentHubCfClientId: 'public-only', agentHubCfClientSecret: 'test',
};
const unreachable = () => Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });

describe('AgentHub multi-route reads', () => {
  let server: OsmatServerHandle | undefined;
  let root: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function start(fetchImpl: typeof fetch) {
    root = mkdtempSync(join(tmpdir(), 'osmat-gateway-'));
    const runner = join(root, 'data', 'runner');
    mkdirSync(runner, { recursive: true });
    mkdirSync(join(root, 'ws'));
    writeFileSync(join(runner, 'identity.json'), JSON.stringify(deskIdentity));
    writeFileSync(join(runner, 'binding.json'), JSON.stringify({
      device_id: deskIdentity.device_id, registered: true, gateway, preferred_gateways: [
        'http://unsafe.ts.net', 'https://other.example.org', tailnet + '?bad', tailnet + '#bad', tailnet,
      ],
    }));
    server = createOsmatServer({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true, autoStartRunner: false, fetchImpl,
    });
    server.productStore.updateSettings(settings);
    server.runnerSidecar.syncGatewayHint(gateway, server.productStore.getPublicSettings().agentHubAuthFingerprint);
    return (await server.start(0)).url + '/v3/remote';
  }

  it('keeps local lists, discovery, detail and history independent of an outstanding gateway request', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const binding = { hub_session_id: 'chat', provider_session_id: 'native', workspace_path: 'ws' };
    const reads: string[] = [];
    const base = await start(async input => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case '/api/status': return Response.json({ host_generation: 'gen' });
        case '/api/snapshot': return Response.json({ sessions: [binding] });
        case '/api/discover': return Response.json({ candidates: [binding], has_more: true });
        case '/api/conversation': return Response.json({ result: [{ kind: 'message', text: 'body' }] });
        case '/v3/remote/sessions':
          reads.push(url.href);
          await pending;
          return Response.json({ cursor: 19, runners: [{ runner_id: deskIdentity.device_id }], sessions: [] });
        default: return Response.json({});
      }
    });
    const full = fetch(base + '/sessions');
    try {
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const read = async (path: string) => (await fetch(base + path)).json();
      expect(await read('/sessions?osmat_local=1')).toMatchObject({
        gateway_pending: true, sessions: [{ hub_session_id: 'chat' }],
      });
      expect(await read(`/runners/${deskIdentity.device_id}/hello?osmat_local=1`)).toMatchObject({
        gateway_pending: true, hello: { discovery: { has_more: true } },
      });
      expect(await read(`/sessions/${deskIdentity.device_id}/chat`)).toMatchObject({ local_direct: true, binding });
      expect(await read(`/events?runner=${deskIdentity.device_id}&hub=chat`)).toMatchObject({ local_direct: true, events: [
        { payload: { event: { kind: 'history/snapshot' } } },
      ] });
      expect(reads).toEqual([tailnet + '/v3/remote/sessions']);
    } finally {
      release();
    }
    expect(await (await full).json()).toMatchObject({ cursor: 19, sessions: [{ hub_session_id: 'chat' }] });
  });

  it('preserves every binding on takeover, even when a cached preview of the same thread is idle', async () => {
    let state = 'idle';
    let modelReads = 0;
    const base = await start(async input => {
      const binding = { hub_session_id: 'chat', provider_session_id: 'native', execution_state: state };
      switch (new URL(String(input)).pathname) {
        case '/api/models': modelReads++; return Response.json({ data: [] });
        case '/api/status': return Response.json({ host_generation: 'gen' });
        case '/api/snapshot': return Response.json({ sessions: [
          binding, { ...binding, hub_session_id: 'preview', execution_state: 'idle' },
        ] });
        case '/api/discover': return Response.json({ candidates: [binding] });
        default: return Response.json({});
      }
    });
    await fetch(`${base}/runners/${deskIdentity.device_id}/hello?osmat_local=1`);
    expect(modelReads).toBe(1);
    state = 'running';
    const fresh = await (await fetch(base + '/sessions?osmat_local=live')).json();
    expect(modelReads).toBe(1);
    expect(fresh).toMatchObject({
      sessions: [
        { binding: { hub_session_id: 'chat', execution_state: 'running' } },
        { binding: { hub_session_id: 'preview', execution_state: 'idle' } },
      ],
      runners: [{ local_direct: true, hello: { discovery: { candidates: [{ execution_state: 'running' }] } } }],
    });
  });

  it('fails over SSE on connect, preserves replay headers, then probes the preferred address again', async () => {
    const calls: Array<{ origin: string; headers: Headers }> = [];
    let failed = true;
    const base = await start(async (input, init) => {
      const { origin, pathname } = new URL(String(input));
      if (!pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      calls.push({ origin, headers: new Headers(init?.headers) });
      if (origin === tailnet && failed) throw unreachable();
      if (pathname.endsWith('/stream')) return new Response('id: 19\ndata: {}\n\n', {
        headers: { 'x-agenthub-replay-epoch': 'resume', 'Content-Type': 'text/event-stream' },
      });
      return Response.json({ cursor: 19, runners: [], sessions: [] });
    });
    const stream = await fetch(base + '/stream?after=18', { headers: { 'Last-Event-ID': '18' } });
    expect(stream.headers.get('x-agenthub-replay-epoch')).toBe('resume');
    expect(await stream.text()).toContain('id: 19');
    expect(calls.map(call => call.origin)).toEqual([tailnet, gateway]);
    expect(calls.every(call => call.headers.get('Last-Event-ID') === '18')).toBe(true);
    expect(calls[0]?.headers.has('CF-Access-Client-Secret')).toBe(false);
    expect(calls[1]?.headers.get('CF-Access-Client-Id')).toBe('public-only');
    await (await fetch(`${base}/sessions/${deskIdentity.device_id}/chat`)).json();
    expect(calls.at(-1)?.origin).toBe(gateway);
    failed = false;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await (await fetch(base + '/sessions')).json();
    expect(calls.at(-1)?.origin).toBe(tailnet);
    expect(server!.runnerSidecar.hasConfirmedBindingFor('https://other.example.org').routes).toEqual([]);
  });

  it('does not replay writes or forward authentication failures and redirects to another gateway', async () => {
    await start(async () => new Response(null, { status: 404 }));
    const send = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockRejectedValueOnce(unreachable());
    const client = new AgentHubGatewayClient(server!.productStore, send, () => [tailnet]);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(401);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(403);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).code).toBe('AGENTHUB_REDIRECT_BLOCKED');
    expect((await client.proxyJson('POST', '/v3/remote/runners/desk/commands', {})).status).toBe(502);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.every(([url]) => url.startsWith(tailnet))).toBe(true);
  });

  it('fails over JSON GET and SSE from Tailnet on 502/503 in one pass, cools down, and recovers after cooldown', async () => {
    for (const status of [502, 503] as const) {
      const calls: Array<{ origin: string; pathname: string; headers: Headers }> = [];
      const cancelledBodies: number[] = [];
      let tailnetStatus: number = status;
      const base = await start(async (input, init) => {
        const { origin, pathname } = new URL(String(input));
        if (!pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
        calls.push({ origin, pathname, headers: new Headers(init?.headers) });
        if (origin === tailnet && tailnetStatus !== 200) {
          const stream = new ReadableStream<Uint8Array>({
            cancel() { cancelledBodies.push(tailnetStatus); },
          });
          return new Response(stream, { status: tailnetStatus });
        }
        if (pathname.endsWith('/stream')) {
          return new Response('id: 42\ndata: {"ok":true}\n\n', {
            status: 200,
            headers: { 'x-agenthub-replay-epoch': `epoch-${status}`, 'Content-Type': 'text/event-stream' },
          });
        }
        return Response.json({ cursor: 42, origin, runners: [], sessions: [] });
      });

      // 1. JSON GET fails over in a single pass (1 Tailnet hit + 1 public hit) and cancels discarded error body
      const jsonResp = await (await fetch(base + '/sessions')).json();
      expect(jsonResp).toMatchObject({ cursor: 42, origin: gateway });
      expect(calls.map(c => c.origin)).toEqual([tailnet, gateway]);
      expect(calls[0]?.headers.has('CF-Access-Client-Secret')).toBe(false);
      expect(calls[1]?.headers.get('CF-Access-Client-Id')).toBe('public-only');
      await vi.waitFor(() => expect(cancelledBodies).toEqual([status]));

      // 2. Subsequent JSON GET and SSE stay on public gateway during 60s cooldown (0 extra Tailnet hits)
      const followUp = await (await fetch(`${base}/sessions/${deskIdentity.device_id}/chat`)).json();
      expect(followUp).toMatchObject({ origin: gateway });
      expect(calls.at(-1)?.origin).toBe(gateway);
      const sseWhileCooled = await fetch(base + '/stream?after=41', { headers: { 'Last-Event-ID': '41' } });
      expect(sseWhileCooled.status).toBe(200);
      expect(sseWhileCooled.headers.get('x-agenthub-replay-epoch')).toBe(`epoch-${status}`);
      expect(await sseWhileCooled.text()).toContain('id: 42');
      expect(calls.at(-1)?.origin).toBe(gateway);

      // 3. After cooldown expires, Tailnet is probed again and recovers on HTTP 200
      tailnetStatus = 200;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      try {
        const recovered = await (await fetch(base + '/sessions')).json();
        expect(recovered).toMatchObject({ cursor: 42, origin: tailnet });
        expect(calls.at(-1)?.origin).toBe(tailnet);
      } finally {
        nowSpy.mockRestore();
      }
      await server!.shutdown();
      server = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails over SSE immediately on Tailnet 502 and never bypasses 401/403 or replays POST writes', async () => {
    const sseCalls: string[] = [];
    const sseBase = await start(async (input) => {
      const { origin, pathname } = new URL(String(input));
      if (!pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      sseCalls.push(origin);
      if (origin === tailnet) return new Response('bad gateway', { status: 502 });
      return new Response('id: 77\ndata: {}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'x-agenthub-replay-epoch': 'sse-ok' },
      });
    });
    const sseResp = await fetch(sseBase + '/stream?after=76', { headers: { 'Last-Event-ID': '76' } });
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get('x-agenthub-replay-epoch')).toBe('sse-ok');
    expect(await sseResp.text()).toContain('id: 77');
    expect(sseCalls).toEqual([tailnet, gateway]);

    // 401/403 non-bypass & POST single-send safety on Tailnet 502/503/429
    const send = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'bad_gateway' }), { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }));
    const client = new AgentHubGatewayClient(server!.productStore, send, () => [tailnet]);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(401);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(403);
    expect((await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 1 })).status).toBe(502);
    expect((await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 2 })).status).toBe(503);
    expect((await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 3 })).status).toBe(429);
    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls.every(([url]) => String(url).startsWith(tailnet))).toBe(true);
  });

  it('serves local sessions immediately when only Osmat runs locally without a configured cloud gateway', async () => {
    const binding = { hub_session_id: 'local-only-chat', provider_session_id: 'native-local', workspace_path: 'ws' };
    let cloudCalls = 0;
    const base = await start(async input => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/v3/remote/')) {
        cloudCalls += 1;
        return new Response(null, { status: 500 });
      }
      if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-local' });
      if (url.pathname === '/api/snapshot') return Response.json({ sessions: [binding] });
      return Response.json({});
    });
    server!.productStore.updateSettings({ agentHubBaseUrl: '', agentHubToken: '', agentHubCookie: '' });
    const res = await fetch(base + '/sessions');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      local_direct: true,
      cursor: 0,
      sessions: [{ hub_session_id: 'local-only-chat' }],
    });
    expect(body.gateway_unavailable).toBeUndefined();
    expect(cloudCalls).toBe(0);
  });

  it('emits structured gateway auth metadata on cloud 401/403 without rerouting or emitting cursor 0', async () => {
    const binding = { hub_session_id: 'local-chat', provider_session_id: 'native-1', workspace_path: 'ws' };
    const cloudRequests: string[] = [];
    let cloudStatus = 401;
    const base = await start(async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-auth' });
      if (url.pathname === '/api/snapshot') return Response.json({ sessions: [binding] });
      if (url.pathname === '/v3/remote/sessions') {
        cloudRequests.push(url.origin);
        return Response.json(
          { ok: false, error: cloudStatus === 401 ? 'unauthorized' : 'forbidden', message: 'Token expired' },
          { status: cloudStatus },
        );
      }
      return Response.json({});
    });

    const res401 = await fetch(base + '/sessions');
    expect(res401.status).toBe(200);
    const body401 = await res401.json();
    expect(body401).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: 401,
      gateway_error: 'unauthorized',
      gateway_message: 'Token expired',
      gateway_auth_error: true,
      sessions: [{ hub_session_id: 'local-chat' }],
    });
    expect(body401.cursor).toBeUndefined();

    cloudStatus = 403;
    const res403 = await fetch(base + '/sessions');
    expect(res403.status).toBe(200);
    const body403 = await res403.json();
    expect(body403).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: 403,
      gateway_error: 'forbidden',
      gateway_message: 'Token expired',
      gateway_auth_error: true,
      sessions: [{ hub_session_id: 'local-chat' }],
    });
    expect(body403.cursor).toBeUndefined();
    expect(cloudRequests).toEqual([tailnet, tailnet]);
  });

  it('emits structured rate-limit metadata on cloud 429 and restores remote cursor on recovery', async () => {
    const binding = { hub_session_id: 'local-chat', provider_session_id: 'native-2', workspace_path: 'ws' };
    let rateLimited = false;
    const base = await start(async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-429' });
      if (url.pathname === '/api/snapshot') return Response.json({ sessions: [binding] });
      if (url.pathname === '/v3/remote/sessions') {
        if (rateLimited) {
          return Response.json(
            { ok: false, error: 'rate_limited', message: 'Slow down' },
            { status: 429, headers: { 'Retry-After': '0' } },
          );
        }
        return Response.json({
          ok: true,
          cursor: 88,
          runners: [{ runner_id: deskIdentity.device_id, online: true }, { runner_id: 'remote-mac', online: true }],
          sessions: [{ runner_id: 'remote-mac', hub_session_id: 'mac-chat', online: true }],
        });
      }
      return Response.json({});
    });

    const healthy = await (await fetch(base + '/sessions')).json();
    expect(healthy.cursor).toBe(88);
    expect(healthy.gateway_unavailable).toBeUndefined();

    rateLimited = true;
    const limitedRes = await fetch(base + '/sessions');
    expect(limitedRes.status).toBe(200);
    const limited = await limitedRes.json();
    expect(limited).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: 429,
      gateway_error: 'rate_limited',
      gateway_message: 'Slow down',
      gateway_auth_error: false,
      gateway_retry_after_ms: 0,
      sessions: [{ hub_session_id: 'local-chat' }],
    });
    expect(limited.cursor).toBeUndefined();

    rateLimited = false;
    const recovered = await (await fetch(base + '/sessions')).json();
    expect(recovered.cursor).toBe(88);
    expect(recovered.gateway_unavailable).toBeUndefined();
    expect(recovered.sessions.map((s: { hub_session_id?: string }) => s.hub_session_id)).toEqual(
      expect.arrayContaining(['local-chat', 'mac-chat']),
    );
  });

  it('limits post-cooldown Tailnet reprobing to a single GET while routing concurrent GET/POST traffic to public', async () => {
    await start(async () => new Response(null, { status: 404 }));
    let tailnetMode: 'fail503' | 'hang' | 'ok' = 'fail503';
    let tailnetHits = 0;
    let tailnetPostHits = 0;
    const publicPostOps: string[] = [];
    const pendingRes = new Set<import('node:http').ServerResponse>();

    const tailnetServer = createServer((req, res) => {
      tailnetHits += 1;
      if (req.method === 'POST') tailnetPostHits += 1;
      if (tailnetMode === 'fail503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      if (tailnetMode === 'hang') {
        pendingRes.add(res);
        req.on('close', () => { pendingRes.delete(res); });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', method: req.method, path: req.url }));
    });
    const publicServer = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        if (req.method === 'POST') {
          publicPostOps.push(String((JSON.parse(raw || '{}') as { op?: string }).op ?? ''));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ origin: 'public', method: req.method, path: req.url }));
      });
    });

    const listen = (srv: Server) => new Promise<string>(resolve => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    const close = (srv: Server) => new Promise<void>(resolve => srv.close(() => resolve()));

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);
    const client = new AgentHubGatewayClient(
      server!.productStore,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnet ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnet],
    );

    try {
      // 1. Trigger 60s cooldown via retryable Tailnet 503
      const warmup = await client.proxyJson('GET', '/v3/remote/sessions/desk/warmup', undefined, { maxRetries: 0 });
      expect(warmup).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(tailnetHits).toBe(1);

      // 2. Expire cooldown and hold the single half-open GET probe in flight on Tailnet
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      tailnetMode = 'hang';
      const probeAc = new AbortController();
      const probePromise = client.proxyJson('GET', '/v3/remote/sessions', undefined, {
        maxRetries: 0, signal: probeAc.signal,
      });
      await vi.waitFor(() => expect(tailnetHits).toBe(2));

      // 3. Concurrent distinct GETs, signal-bearing /sessions GET, and POST writes all go directly to public
      const peerAc = new AbortController();
      const [getA, getB, getSignal, post1, post2] = await Promise.all([
        client.proxyJson('GET', '/v3/remote/sessions/desk/a', undefined, { maxRetries: 0 }),
        client.proxyJson('GET', '/v3/remote/sessions/desk/b', undefined, { maxRetries: 0 }),
        client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0, signal: peerAc.signal }),
        client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'write-1' }),
        client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'write-2' }),
      ]);
      for (const res of [getA, getB, getSignal, post1, post2]) {
        expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      }
      expect(tailnetHits).toBe(2);
      expect(tailnetPostHits).toBe(0);
      expect(publicPostOps.sort()).toEqual(['write-1', 'write-2']);

      // 4. Aborting the probe releases the gate while keeping retryAt expired so the next GET can probe
      probeAc.abort();
      expect((await probePromise).status).toBe(499);

      // 5. Once Tailnet is healthy, a probe returns 200 and normal GET/POST traffic resumes on Tailnet
      tailnetMode = 'ok';
      const recovered = await client.proxyJson('GET', '/v3/remote/sessions/desk/recover', undefined, { maxRetries: 0 });
      expect(recovered).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      const resumedGet = await client.proxyJson('GET', '/v3/remote/sessions/desk/after', undefined, { maxRetries: 0 });
      const resumedPost = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'write-3' });
      expect(resumedGet).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      expect(resumedPost).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      expect(tailnetHits).toBe(5);
      expect(tailnetPostHits).toBe(1);
    } finally {
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetServer), close(publicServer)]);
    }
  });

  it('fails over GET on Tailnet mid-body TCP reset, cools down, and recovers after 60s', async () => {
    await start(async () => new Response(null, { status: 404 }));
    let tailnetMode: 'reset' | 'ok' = 'reset';
    let tailnetHits = 0;
    let publicHits = 0;

    const tailnetServer = createServer((req, res) => {
      tailnetHits += 1;
      if (tailnetMode === 'reset') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
        res.write('{"partial":');
        setTimeout(() => { res.socket?.destroy(); }, 5);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', path: req.url }));
    });
    const publicServer = createServer((req, res) => {
      publicHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', path: req.url }));
    });

    const listen = (srv: Server) => new Promise<string>(resolve => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    const close = (srv: Server) => new Promise<void>(resolve => srv.close(() => resolve()));

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);
    const client = new AgentHubGatewayClient(
      server!.productStore,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnet ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnet],
    );

    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { retryBaseDelayMs: 10 });
        expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      }
      expect(tailnetHits).toBe(1);
      expect(publicHits).toBe(5);

      tailnetMode = 'ok';
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      const recovered = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { retryBaseDelayMs: 10 });
      expect(recovered).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      const steady = await client.proxyJson('GET', '/v3/remote/sessions/desk/chat', undefined, { retryBaseDelayMs: 10 });
      expect(steady).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      expect(tailnetHits).toBe(3);
      expect(publicHits).toBe(5);
    } finally {
      await Promise.all([close(tailnetServer), close(publicServer)]);
    }
  });

  it('aborts Tailnet post-header body stall, preserves 401/403 and POST write safety, and honors caller abort', async () => {
    await start(async () => new Response(null, { status: 404 }));
    let tailnetMode: 'stall' | 'reset401' | 'reset403' | 'reset200' | 'ok' = 'stall';
    let tailnetHits = 0;
    let tailnetPostHits = 0;
    let publicHits = 0;
    let publicPostHits = 0;
    const pendingRes = new Set<import('node:http').ServerResponse>();

    const tailnetServer = createServer((req, res) => {
      tailnetHits += 1;
      if (req.method === 'POST') tailnetPostHits += 1;
      if (tailnetMode === 'stall') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
        res.write('{"stalled":');
        pendingRes.add(res);
        req.on('close', () => { pendingRes.delete(res); });
        return;
      }
      if (tailnetMode === 'reset401' || tailnetMode === 'reset403' || tailnetMode === 'reset200') {
        const status = tailnetMode === 'reset401' ? 401 : tailnetMode === 'reset403' ? 403 : 200;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': '200' });
        res.write('{"partial":');
        setTimeout(() => { res.socket?.destroy(); }, 5);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', method: req.method }));
    });
    const publicServer = createServer((req, res) => {
      publicHits += 1;
      if (req.method === 'POST') publicPostHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', method: req.method }));
    });

    const listen = (srv: Server) => new Promise<string>(resolve => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    const close = (srv: Server) => new Promise<void>(resolve => srv.close(() => resolve()));

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);
    const makeClient = () => new AgentHubGatewayClient(
      server!.productStore,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnet ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnet],
    );

    try {
      // 1. Post-header body stall fails over within clamped timeoutMs=1000 in a single pass
      tailnetMode = 'stall';
      const stallClient = makeClient();
      const stallStart = Date.now();
      const stallRes = await stallClient.proxyJson('GET', '/v3/remote/sessions', undefined, {
        timeoutMs: 1_000, retryBaseDelayMs: 10,
      });
      expect(stallRes).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(Date.now() - stallStart).toBeLessThan(950);
      expect(tailnetHits).toBe(1);
      expect(publicHits).toBe(1);

      // 2. 401 and 403 mid-body resets never fail over to public gateway
      const authClient = makeClient();
      tailnetMode = 'reset401';
      expect((await authClient.proxyJson('GET', '/v3/remote/sessions')).status).toBe(401);
      tailnetMode = 'reset403';
      expect((await authClient.proxyJson('GET', '/v3/remote/sessions')).status).toBe(403);
      expect(publicHits).toBe(1);

      // 3. POST mid-body reset never replays on public (0 duplicate writes) and marks cooldown for future requests
      const writeClient = makeClient();
      tailnetMode = 'reset200';
      const postRes = await writeClient.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'once' });
      expect(postRes.status).toBe(502);
      expect(tailnetPostHits).toBe(1);
      expect(publicPostHits).toBe(0);
      const afterPostGet = await writeClient.proxyJson('GET', '/v3/remote/sessions', undefined, { retryBaseDelayMs: 10 });
      expect(afterPostGet).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(publicHits).toBe(2);

      // 4. Caller abort during Tailnet body read returns 499 immediately without marking route cooldown
      const abortClient = makeClient();
      tailnetMode = 'stall';
      const ac = new AbortController();
      const hitsBeforeAbort = tailnetHits;
      const abortedPromise = abortClient.proxyJson('GET', '/v3/remote/sessions', undefined, { signal: ac.signal });
      await vi.waitFor(() => expect(tailnetHits).toBe(hitsBeforeAbort + 1));
      ac.abort();
      expect(await abortedPromise).toMatchObject({ ok: false, status: 499, code: 'CLIENT_ABORTED' });

      tailnetMode = 'ok';
      const afterAbort = await abortClient.proxyJson('GET', '/v3/remote/sessions');
      expect(afterAbort).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
    } finally {
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetServer), close(publicServer)]);
    }
  });

  it('exempts non-GET Tailnet writes from the 2s header timer while keeping GET failover and POST timeoutMs', async () => {
    await start(async () => new Response(null, { status: 404 }));
    let tailnetMode: 'slowPost' | 'stallGet' | 'stallPost' | 'ok' = 'slowPost';
    let tailnetHits = 0;
    let tailnetPostHits = 0;
    let publicHits = 0;
    let publicPostHits = 0;
    const pendingRes = new Set<import('node:http').ServerResponse>();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const tailnetServer = createServer((req, res) => {
      tailnetHits += 1;
      if (req.method === 'POST') tailnetPostHits += 1;
      req.resume();
      if (tailnetMode === 'slowPost' && req.method === 'POST') {
        const delayMs = req.url?.includes('/queue') ? 2_400 : 2_300;
        const t = setTimeout(() => {
          timers.delete(t);
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ origin: 'tailnet', method: req.method, path: req.url }));
        }, delayMs);
        timers.add(t);
        res.on('close', () => {
          if (!res.writableEnded) { clearTimeout(t); timers.delete(t); }
        });
        return;
      }
      if ((tailnetMode === 'stallGet' && req.method === 'GET') || (tailnetMode === 'stallPost' && req.method === 'POST')) {
        pendingRes.add(res);
        res.on('close', () => { pendingRes.delete(res); });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', method: req.method, path: req.url }));
    });
    const publicServer = createServer((req, res) => {
      publicHits += 1;
      if (req.method === 'POST') publicPostHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', method: req.method, path: req.url }));
    });

    const listen = (srv: Server) => new Promise<string>(resolve => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    const close = (srv: Server) => new Promise<void>(resolve => srv.close(() => resolve()));

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);
    const makeClient = () => new AgentHubGatewayClient(
      server!.productStore,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnet ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnet],
    );

    try {
      // 1. Slow Tailnet POST command & queue writes (2.3s-2.4s > 2s TAILNET_CONNECT_MS) succeed without public fallback or cooldown
      const client = makeClient();
      const [cmdRes, queueRes] = await Promise.all([
        client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'slow-cmd' }, { timeoutMs: 8_000 }),
        client.proxyJson('POST', '/v3/remote/sessions/desk/chat/queue', { text: 'slow-queue' }, { timeoutMs: 8_000 }),
      ]);
      expect(cmdRes).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet', path: '/v3/remote/runners/desk/commands' } });
      expect(queueRes).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet', path: '/v3/remote/sessions/desk/chat/queue' } });
      expect(tailnetPostHits).toBe(2);
      expect(publicPostHits).toBe(0);
      expect(publicHits).toBe(0);

      // Follow-up GET still routes to Tailnet (not placed on cooldown)
      tailnetMode = 'ok';
      const afterWriteGet = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
      expect(afterWriteGet).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
      expect(publicHits).toBe(0);

      // 2. Stalled Tailnet GET still fails over to public gateway within ~2.0s
      tailnetMode = 'stallGet';
      const getStart = Date.now();
      const getRes = await makeClient().proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 10_000, maxRetries: 0 });
      const getElapsed = Date.now() - getStart;
      expect(getRes).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(getElapsed).toBeGreaterThanOrEqual(1_800);
      expect(getElapsed).toBeLessThan(3_500);
      expect(publicHits).toBe(1);

      // 3. Tailnet POST exceeding request.timeoutMs aborts cleanly with AGENTHUB_TIMEOUT without public failover
      tailnetMode = 'stallPost';
      const postStart = Date.now();
      const timedOutPost = await makeClient().proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'hang' }, { timeoutMs: 1_000 });
      const postElapsed = Date.now() - postStart;
      expect(timedOutPost).toMatchObject({ ok: false, status: 502, code: 'AGENTHUB_UNREACHABLE', body: { causeCode: 'AGENTHUB_TIMEOUT' } });
      expect(postElapsed).toBeGreaterThanOrEqual(900);
      expect(postElapsed).toBeLessThan(2_500);
      expect(tailnetPostHits).toBe(3);
      expect(publicPostHits).toBe(0);
      expect(tailnetHits).toBe(5);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetServer), close(publicServer)]);
    }
  }, 15_000);
});
