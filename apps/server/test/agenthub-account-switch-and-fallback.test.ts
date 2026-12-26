import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const deskIdentity = makeSyntheticRunnerIdentity();
const PUBLIC_ORIGIN = 'https://gateway.example.org';
const TAILNET_ORIGIN = 'https://station.example.ts.net:3443';

interface EndpointServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

async function listenHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<EndpointServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createDualEndpointFetch(params: {
  publicUrl: string;
  tailnetUrl: string;
  localRunnerHandler?: (url: URL, init?: RequestInit) => Promise<Response> | Response;
  onRouteCall?: (endpoint: 'tailnet' | 'public', url: URL, init?: RequestInit) => Promise<Response | void> | Response | void;
}): typeof fetch {
  return async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(raw);
    if (parsed.origin === TAILNET_ORIGIN || parsed.origin === PUBLIC_ORIGIN) {
      const endpoint = parsed.origin === TAILNET_ORIGIN ? 'tailnet' : 'public';
      const intercepted = await params.onRouteCall?.(endpoint, parsed, init);
      if (intercepted) return intercepted;
      const targetBase = endpoint === 'tailnet' ? params.tailnetUrl : params.publicUrl;
      return fetch(`${targetBase}${parsed.pathname}${parsed.search}`, init);
    }
    if (params.localRunnerHandler) {
      return params.localRunnerHandler(parsed, init);
    }
    return new Response(null, { status: 404 });
  };
}

describe('AgentHub account switch fencing, Retry-After preservation, and bounded status probes', () => {
  const closers: Array<() => Promise<void>> = [];
  let server: OsmatServerHandle | undefined;
  let root = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn();
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  async function bootServer(fetchImpl: typeof fetch, configured = true) {
    root = mkdtempSync(join(tmpdir(), 'osmat-acct-switch-'));
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(deskIdentity));
    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: deskIdentity.device_id,
      registered: true,
      gateway: PUBLIC_ORIGIN,
      preferred_gateways: [TAILNET_ORIGIN],
    }));
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl,
    });
    if (configured) {
      server.productStore.updateSettings({
        agentHubBaseUrl: PUBLIC_ORIGIN,
        agentHubToken: 'token-account-a',
        agentHubCookie: '',
        agentHubCfClientId: 'cf-public',
        agentHubCfClientSecret: 'cf-secret',
      });
      server.runnerSidecar.syncGatewayHint(
        PUBLIC_ORIGIN,
        server.productStore.getPublicSettings().agentHubAuthFingerprint,
      );
    }
    return (await server.start(0)).url;
  }

  it('aborts in-flight Account A GET/SSE on login/logout, clears Tailnet cooldown, and prevents Account B poisoning', async () => {
    let tailnetHitsForB = 0;
    let publicHitsForB = 0;
    let accountAGetStarted!: () => void;
    const accountAGetStartedPromise = new Promise<void>((resolve) => { accountAGetStarted = resolve; });
    let accountAAborted = false;
    let releaseStaleTailnetFailure!: () => void;
    const staleTailnetHold = new Promise<void>((resolve) => { releaseStaleTailnetFailure = resolve; });

    const openStreams = new Set<ServerResponse>();
    const tailnetEp = await listenHttp((req, res) => {
      const auth = String(req.headers.authorization ?? '') + String(req.headers.cookie ?? '');
      if (auth.includes('session-b')) {
        tailnetHitsForB += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ origin: 'tailnet', account: 'B', runners: [], sessions: [] }));
        return;
      }
      if (req.url?.startsWith('/v3/remote/stream')) {
        openStreams.add(res);
        req.on('close', () => { openStreams.delete(res); });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('id: 1\ndata: {"account":"A"}\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', account: 'A', runners: [], sessions: [] }));
    });
    closers.push(async () => {
      for (const s of openStreams) if (!s.writableEnded) s.end();
      await tailnetEp.close();
    });

    const publicEp = await listenHttp((req, res) => {
      if (req.url === '/v1/auth/login') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': '__Host-agent_pulse_session=session-b; Path=/; HttpOnly; Secure',
        });
        res.end(JSON.stringify({ ok: true, user: { email: 'b@example.org' } }));
        return;
      }
      if (req.url?.startsWith('/v3/remote/stream')) {
        openStreams.add(res);
        req.on('close', () => { openStreams.delete(res); });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('id: 1\ndata: {"account":"A"}\n\n');
        return;
      }
      const auth = String(req.headers.authorization ?? '') + String(req.headers.cookie ?? '');
      if (auth.includes('session-b')) publicHitsForB += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', runners: [], sessions: [] }));
    });
    closers.push(publicEp.close);

    const customFetch = createDualEndpointFetch({
      publicUrl: publicEp.url,
      tailnetUrl: tailnetEp.url,
      onRouteCall: async (endpoint, url, init) => {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        if (endpoint === 'tailnet' && auth === 'Bearer token-account-a' && url.pathname === '/v3/remote/sessions') {
          accountAGetStarted();
          await new Promise<void>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              accountAAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
            void staleTailnetHold.then(resolve);
          });
          return new Response('stale 503', { status: 503 });
        }
        return undefined;
      },
    });

    const baseUrl = await bootServer(customFetch);

    // Start Account A GET and SSE in flight via real HTTP routes
    const inFlightA = fetch(`${baseUrl}/v3/remote/sessions`);
    const sseResp = await fetch(`${baseUrl}/v3/remote/stream`);
    expect(sseResp.status).toBe(200);
    const sseReader = sseResp.body!.getReader();
    const firstChunk = await sseReader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('"account":"A"');

    await accountAGetStartedPromise;

    // Switch to Account B via login
    const loginRes = await fetch(`${baseUrl}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: PUBLIC_ORIGIN, email: 'b@example.org', password: 'pw-b' }),
    });
    expect(loginRes.status).toBe(200);
    server!.runnerSidecar.syncGatewayHint(
      PUBLIC_ORIGIN,
      server!.productStore.getPublicSettings().agentHubAuthFingerprint,
    );

    const aResp = await inFlightA;
    const aBody = await aResp.json();
    expect(accountAAborted).toBe(true);
    expect(aResp.status).toBe(499);
    expect(aBody.error).toBe('CLIENT_ABORTED');

    // Account A SSE stream must close promptly on account switch
    const afterSwitchChunk = await sseReader.read();
    expect(afterSwitchChunk.done).toBe(true);
    releaseStaleTailnetFailure();

    // 6 sequential reads for Account B should all hit Tailnet (0 poisoned public hits)
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${baseUrl}/v3/remote/sessions`);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ origin: 'tailnet', account: 'B' });
    }
    expect(tailnetHitsForB).toBe(6);
    expect(publicHitsForB).toBe(0);

    // Verify stale Account A response is discarded even if upstream ignores AbortSignal
    let resolveUnabortable!: (resp: Response) => void;
    const unabortableFetch: typeof fetch = async () =>
      new Promise<Response>((resolve) => { resolveUnabortable = resolve; });
    const isolatedClient = new AgentHubGatewayClient(server!.productStore, unabortableFetch, () => [TAILNET_ORIGIN]);
    const staleReq = isolatedClient.proxyJson('GET', '/v3/remote/sessions');
    await vi.waitFor(() => expect(resolveUnabortable).toBeTypeOf('function'));
    isolatedClient.logout();
    resolveUnabortable(Response.json({ leaked: 'account-a-data' }));
    const staleRes = await staleReq;
    expect(staleRes.status).toBe(499);
    expect(staleRes.code).toBe('CLIENT_ABORTED');
    expect(staleRes.body.leaked).toBeUndefined();
  });

  it('preserves HTTP 429 Retry-After on login, status, and events fallback, attaches degradation meta, and enforces 401/403 non-bypass', async () => {
    let cloudStatus = 429;
    let cloudRetryAfter = '17';
    let upstreamStatusCalls = 0;

    const tailnetEp = await listenHttp((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_gateway' }));
    });
    closers.push(tailnetEp.close);

    const publicEp = await listenHttp((req, res) => {
      if (req.url === '/v1/auth/login') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '23' });
        res.end(JSON.stringify({ error: 'rate_limited', message: 'Too many login attempts' }));
        return;
      }
      if (req.url?.startsWith('/v3/remote/sessions')) {
        upstreamStatusCalls += 1;
        res.writeHead(cloudStatus, {
          'Content-Type': 'application/json',
          ...(cloudStatus === 429 ? { 'Retry-After': cloudRetryAfter } : {}),
        });
        res.end(JSON.stringify({ error: `err_${cloudStatus}`, message: `upstream ${cloudStatus}` }));
        return;
      }
      if (req.url?.startsWith('/v3/remote/events')) {
        res.writeHead(cloudStatus, {
          'Content-Type': 'application/json',
          ...(cloudStatus === 429 ? { 'Retry-After': cloudRetryAfter } : {}),
        });
        res.end(JSON.stringify({ error: `events_${cloudStatus}`, message: `events upstream ${cloudStatus}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(publicEp.close);

    const customFetch = createDualEndpointFetch({
      publicUrl: publicEp.url,
      tailnetUrl: tailnetEp.url,
      localRunnerHandler: (url) => {
        if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-1' });
        if (url.pathname === '/api/snapshot') return Response.json({ sessions: [] });
        if (url.pathname === '/api/events') return Response.json({ events: [], cursor: 0, local_direct: true });
        if (url.pathname === '/api/conversation') return new Response(null, { status: 404 });
        return new Response(null, { status: 404 });
      },
    });

    const baseUrl = await bootServer(customFetch);

    // 1. Login 429 preserves Retry-After across 5/5 attempts
    for (let i = 0; i < 5; i += 1) {
      const loginResp = await fetch(`${baseUrl}/v1/agenthub/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: PUBLIC_ORIGIN, email: 'a@example.org', password: 'pw' }),
      });
      expect(loginResp.status).toBe(429);
      expect(loginResp.headers.get('retry-after')).toBe('23');
    }
    const directClient = new AgentHubGatewayClient(server!.productStore, customFetch);
    const directLogin = await directClient.login({
      baseUrl: PUBLIC_ORIGIN, email: 'a@example.org', password: 'pw',
    });
    expect(directLogin.status).toBe(429);
    expect(directLogin.retryAfter).toBe('23');
    expect(directLogin.retryAfterMs).toBe(23_000);

    // 2. Status 429 preserves Retry-After header and retryAfterMs field
    cloudStatus = 429;
    cloudRetryAfter = '17';
    const status429 = await fetch(`${baseUrl}/v1/agenthub/status`);
    expect(status429.status).toBe(200);
    expect(status429.headers.get('retry-after')).toBe('17');
    expect(await status429.json()).toMatchObject({
      ok: true,
      configured: true,
      connected: false,
      statusCode: 429,
      retryAfterMs: 17_000,
    });

    // 3. Status 503 uses maxRetries=0 (3 requests => 3 upstream calls, 1x amplification)
    cloudStatus = 503;
    upstreamStatusCalls = 0;
    for (let i = 0; i < 3; i += 1) {
      const st = await fetch(`${baseUrl}/v1/agenthub/status`);
      expect(st.status).toBe(200);
      expect(await st.json()).toMatchObject({ connected: false, statusCode: 503 });
    }
    expect(upstreamStatusCalls).toBe(3);

    // 4. Events 429 empty local fallback preserves Retry-After + structured degradation metadata (5/5)
    cloudStatus = 429;
    cloudRetryAfter = '19';
    for (let i = 0; i < 5; i += 1) {
      const evResp = await fetch(`${baseUrl}/v3/remote/events?runner=${deskIdentity.device_id}&hub=hub-1&after=0`);
      expect(evResp.status).toBe(200);
      expect(evResp.headers.get('retry-after')).toBe('19');
      expect(await evResp.json()).toMatchObject({
        local_direct: true,
        events: [],
        gateway_unavailable: true,
        gateway_status: 429,
        gateway_error: 'events_429',
        gateway_auth_error: false,
        gateway_retry_after_ms: 19_000,
      });
    }

    // 5. Events 503 empty local fallback attaches structured degradation metadata (5/5)
    cloudStatus = 503;
    for (let i = 0; i < 5; i += 1) {
      const evResp = await fetch(`${baseUrl}/v3/remote/events?runner=${deskIdentity.device_id}&hub=hub-1&after=0`);
      expect(evResp.status).toBe(200);
      expect(evResp.headers.get('retry-after')).toBeNull();
      expect(await evResp.json()).toMatchObject({
        local_direct: true,
        events: [],
        gateway_unavailable: true,
        gateway_status: 503,
        gateway_error: 'events_503',
        gateway_auth_error: false,
      });
    }

    // 6. Events 401 and 403 return directly without local fallback
    for (const authCode of [401, 403] as const) {
      cloudStatus = authCode;
      const evResp = await fetch(`${baseUrl}/v3/remote/events?runner=${deskIdentity.device_id}&hub=hub-1&after=0`);
      expect(evResp.status).toBe(authCode);
      const body = await evResp.json();
      expect(body.local_direct).toBeUndefined();
      expect(body.ok).toBe(false);
    }
  });

  it('bounds status probe timeout to 2500ms and keeps local-first unconfigured reads clean without gateway_unavailable', async () => {
    const baseUrlUnconfigured = await bootServer(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/status') return Response.json({ host_generation: 'gen-local' });
      if (url.pathname === '/api/events') return Response.json({ events: [], cursor: 0, local_direct: true });
      if (url.pathname === '/api/conversation') return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    }, false);

    const localOnlyResp = await fetch(`${baseUrlUnconfigured}/v3/remote/events?runner=${deskIdentity.device_id}&hub=hub-local&after=0`);
    expect(localOnlyResp.status).toBe(200);
    const localBody = await localOnlyResp.json();
    expect(localBody).toMatchObject({ local_direct: true, events: [] });
    expect(localBody.gateway_unavailable).toBeUndefined();

    // Verify status probe passes timeoutMs=2500 and maxRetries=0
    server!.productStore.updateSettings({ agentHubBaseUrl: PUBLIC_ORIGIN, agentHubToken: 'tok' });
    const proxySpy = vi.spyOn(AgentHubGatewayClient.prototype, 'proxyJson').mockResolvedValue({
      ok: false, status: 502, code: 'AGENTHUB_UNREACHABLE', body: { ok: false, causeCode: 'AGENTHUB_TIMEOUT', message: 'timed out' },
    });
    const stResp = await fetch(`${baseUrlUnconfigured}/v1/agenthub/status`);
    expect(stResp.status).toBe(200);
    expect(proxySpy).toHaveBeenCalledWith(
      'GET',
      '/v3/remote/sessions',
      undefined,
      expect.objectContaining({ timeoutMs: 2_500, maxRetries: 0 }),
    );
  });

  it('keeps concurrent POST writes single-send (duplicateWriteCount=0) even across account switch, isolates coalesced GET caller aborts, and re-probes Tailnet after cooldown', async () => {
    const seenCmdIds = new Map<string, number>();
    let tailnetMode: 'refused' | 'mid-stream-drop' | 'ok' = 'refused';
    let tailnetHits = 0;
    let publicHits = 0;

    const publicEp = await listenHttp((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/commands')) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { client_cmd_id?: string };
          const id = parsed.client_cmd_id ?? 'unknown';
          seenCmdIds.set(id, (seenCmdIds.get(id) ?? 0) + 1);
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, command_id: id }));
          }, 25);
        });
        return;
      }
      publicHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', cursor: 55, events: [{ seq: 55 }], runners: [], sessions: [] }));
    });
    closers.push(publicEp.close);

    const tailnetEp = await listenHttp((_req, res) => {
      tailnetHits += 1;
      if (tailnetMode === 'mid-stream-drop') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '128' });
        res.write('{"partial":');
        res.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', cursor: 56, events: [{ seq: 56 }], runners: [], sessions: [] }));
    });
    closers.push(tailnetEp.close);

    const customFetch = createDualEndpointFetch({
      publicUrl: publicEp.url,
      tailnetUrl: tailnetEp.url,
      onRouteCall: (endpoint) => {
        if (endpoint === 'tailnet' && tailnetMode === 'refused') {
          tailnetHits += 1;
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        }
        return undefined;
      },
    });

    await bootServer(customFetch);
    const client = new AgentHubGatewayClient(server!.productStore, customFetch, () => [TAILNET_ORIGIN]);

    // 1. Tailnet connection refused fails over to public & enters cooldown
    const firstRead = await client.proxyJson('GET', '/v3/remote/events?after=54');
    expect(firstRead.ok).toBe(true);
    expect(firstRead.body.origin).toBe('public');
    expect(firstRead.body.cursor).toBe(55);

    // 2. 5 concurrent POST writes send once each even if logout() fires mid-flight (non-GET outside sessionAbort)
    const writes = Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        client.proxyJson('POST', '/v3/remote/runners/remote-1/commands', {
          client_cmd_id: `cmd-${idx}`,
          command: { action: 'send_message', text: `msg-${idx}` },
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 5));
    client.logout();
    const writeResults = await writes;
    expect(writeResults.every((r) => r.ok)).toBe(true);
    const duplicateWriteCount = [...seenCmdIds.values()].filter((count) => count > 1).length;
    expect(duplicateWriteCount).toBe(0);
    expect(seenCmdIds.size).toBe(5);

    // Restore auth for recovery & coalescing checks
    server!.productStore.updateSettings({ agentHubBaseUrl: PUBLIC_ORIGIN, agentHubToken: 'token-account-a' });

    // 3. Mid-stream drop on Tailnet fails over to public, cools down, and re-probes Tailnet after cooldown
    tailnetMode = 'mid-stream-drop';
    const afterDrop = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(afterDrop.ok).toBe(true);
    expect(afterDrop.body.origin).toBe('public');

    const tailnetBeforeCooldown = tailnetHits;
    const whileCooled = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(whileCooled.body.origin).toBe('public');
    expect(tailnetHits).toBe(tailnetBeforeCooldown);

    tailnetMode = 'ok';
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      const recovered = await client.proxyJson('GET', '/v3/remote/sessions');
      expect(recovered.ok).toBe(true);
      expect(recovered.body.origin).toBe('tailnet');
      expect(recovered.body.cursor).toBe(56);
    } finally {
      nowSpy.mockRestore();
    }

    // 4. Coalesced GET isolates single caller disconnect while still aborting all entries on logout()
    let releaseSlow!: () => void;
    let slowCalls = 0;
    const slowClient = new AgentHubGatewayClient(
      server!.productStore,
      async (_input, init) => {
        slowCalls += 1;
        await new Promise<void>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          releaseSlow = resolve;
        });
        return Response.json({ ok: true, coalesced: true });
      },
    );
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = slowClient.proxyJson('GET', '/v3/remote/sessions', undefined, { signal: c1.signal });
    const p2 = slowClient.proxyJson('GET', '/v3/remote/sessions', undefined, { signal: c2.signal });
    await vi.waitFor(() => expect(slowCalls).toBe(1));
    c1.abort();
    expect((await p1).status).toBe(499);
    releaseSlow();
    expect(await p2).toMatchObject({ ok: true, status: 200, body: { coalesced: true } });
    expect(slowCalls).toBe(1);
    expect(publicHits).toBeGreaterThan(0);
  });
});
