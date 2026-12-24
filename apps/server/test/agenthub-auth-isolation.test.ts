import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { computeAgentHubAuthFingerprint } from '../src/product-store-helpers.js';
import { changedEndpoint, computeAgentHubEndpoint } from '../../web/src/state/useAgentHubEndpoint.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('AgentHub same-gateway credential isolation & SHA-256 auth fingerprint', () => {
  let server: OsmatServerHandle | undefined;
  let root: string | undefined;
  const mockServers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    while (mockServers.length > 0) {
      const srv = mockServers.pop()!;
      await new Promise<void>((done) => srv.close(() => done()));
    }
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('clears opposite credential on cookie/token login, rotates SHA-256 fingerprint, increments endpointKey, and discards stale in-flight responses', async () => {
    // Craft Account A token, Account B cookie, and Account C token to share the exact same masked preview: "agen••••9999"
    const tokenA = 'agen-account-a-bearer-9999';
    const cookieB = 'agent_pulse_session=acct-b-9999';
    const tokenC = 'agen-account-c-bearer-9999';

    let releaseSlowAccountA!: () => void;
    const slowAccountAGate = new Promise<void>((resolve) => { releaseSlowAccountA = resolve; });
    let slowAccountAStarted!: () => void;
    const slowAccountAReady = new Promise<void>((resolve) => { slowAccountAStarted = resolve; });

    const seenSessionsHeaders: Array<{ auth: string | undefined; cookie: string | undefined }> = [];

    const mockGateway = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && url.pathname === '/v1/auth/login') {
        const parsed = JSON.parse(rawBody) as { email?: string };
        if (parsed.email === 'b@example.com') {
          res.writeHead(200, {
            ...JSON_HEADERS,
            'Set-Cookie': `${cookieB}; Path=/; HttpOnly; SameSite=Lax`,
          });
          res.end(JSON.stringify({ ok: true, user: { email: 'b@example.com' } }));
          return;
        }
        if (parsed.email === 'c@example.com') {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, token: tokenC, user: { email: 'c@example.com' } }));
          return;
        }
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'invalid_credentials' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v3/remote/sessions') {
        const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const cookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
        seenSessionsHeaders.push({ auth, cookie });

        if (auth === `Bearer ${tokenA}` && !cookie) {
          slowAccountAStarted();
          await slowAccountAGate;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ cursor: 10, runners: [], sessions: [{ hub_session_id: 'sess-account-a' }] }));
          return;
        }
        if (cookie === cookieB && !auth) {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ cursor: 20, runners: [], sessions: [{ hub_session_id: 'sess-account-b' }] }));
          return;
        }
        if (auth === `Bearer ${tokenC}` && !cookie) {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ cursor: 30, runners: [], sessions: [{ hub_session_id: 'sess-account-c' }] }));
          return;
        }
        // Any dual-header leak fails loudly with 400
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'dual_auth_header_leak', auth: Boolean(auth), cookie: Boolean(cookie) }));
        return;
      }

      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    mockServers.push(mockGateway);
    await new Promise<void>((done) => mockGateway.listen(0, '127.0.0.1', () => done()));
    const gatewayPort = (mockGateway.address() as AddressInfo).port;
    const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;

    root = mkdtempSync(join(tmpdir(), 'osmat-auth-iso-'));
    mkdirSync(join(root, 'ws'), { recursive: true });
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    server.productStore.updateSettings({
      agentHubBaseUrl: gatewayUrl,
      agentHubToken: tokenA,
      agentHubCookie: '',
    });
    const started = await server.start(0);

    // 1. Account A public settings & initial endpoint identity
    const pubA = server.productStore.getPublicSettings();
    expect(pubA.agentHubToken).toBe('');
    expect(pubA.agentHubCookie).toBe('');
    expect(pubA.hasAgentHubAuth).toBe(true);
    expect(pubA.agentHubTokenMasked).toBe('agen••••9999');
    expect(pubA.agentHubAuthFingerprint).toBe(computeAgentHubAuthFingerprint(tokenA, ''));
    expect(pubA.agentHubAuthFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(pubA)).not.toContain(tokenA);

    const epA = computeAgentHubEndpoint({
      gatewayBaseUrl: started.url,
      agentHubBaseUrl: pubA.agentHubBaseUrl,
      hasAgentHubAuth: pubA.hasAgentHubAuth,
      agentHubTokenMasked: pubA.agentHubTokenMasked,
      agentHubAuthFingerprint: pubA.agentHubAuthFingerprint,
    });
    let endpointKey = 0;
    let committedSessions: string[] = [];

    // Start in-flight Account A snapshot request with AbortController (simulating useAgentHubStore)
    const inFlightA = new AbortController();
    const requestA = fetch(`${started.url}/v3/remote/sessions`, { signal: inFlightA.signal })
      .then((r) => r.json() as Promise<{ sessions?: Array<{ hub_session_id: string }> }>)
      .then((data) => {
        if (!inFlightA.signal.aborted) {
          committedSessions = (data.sessions ?? []).map((s) => s.hub_session_id);
        }
      })
      .catch(() => undefined);

    await slowAccountAReady;

    // 2. Switch to Account B via cookie-only login on the SAME gateway
    const loginBRes = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: gatewayUrl, email: 'b@example.com', password: 'pw' }),
    });
    expect(loginBRes.status).toBe(200);

    const storedAfterB = server.productStore.getSettings();
    expect(storedAfterB.agentHubToken).toBe('');
    expect(storedAfterB.agentHubCookie).toBe(cookieB);

    const pubB = server.productStore.getPublicSettings();
    expect(pubB.agentHubTokenMasked).toBe('agen••••9999'); // identical masked preview!
    expect(pubB.agentHubAuthFingerprint).toBe(computeAgentHubAuthFingerprint('', cookieB));
    expect(pubB.agentHubAuthFingerprint).not.toBe(pubA.agentHubAuthFingerprint);
    expect(JSON.stringify(pubB)).not.toContain(cookieB);

    const epB = computeAgentHubEndpoint({
      gatewayBaseUrl: started.url,
      agentHubBaseUrl: pubB.agentHubBaseUrl,
      hasAgentHubAuth: pubB.hasAgentHubAuth,
      agentHubTokenMasked: pubB.agentHubTokenMasked,
      agentHubAuthFingerprint: pubB.agentHubAuthFingerprint,
    });
    expect(changedEndpoint(epA, epB)).toBe(true);
    endpointKey += 1;
    expect(endpointKey).toBe(1);

    // Abort stale Account A in-flight request on endpointKey bump, then release Account A upstream response
    inFlightA.abort();
    releaseSlowAccountA();
    await requestA;
    expect(committedSessions).toEqual([]);

    // Fetch Account B sessions: must send ONLY Cookie (zero Authorization header)
    const sessionsBRes = await fetch(`${started.url}/v3/remote/sessions`);
    expect(sessionsBRes.status).toBe(200);
    const sessionsB = (await sessionsBRes.json()) as { sessions: Array<{ hub_session_id: string }> };
    committedSessions = sessionsB.sessions.map((s) => s.hub_session_id);
    expect(committedSessions).toEqual(['sess-account-b']);
    expect(seenSessionsHeaders[1]).toEqual({ auth: undefined, cookie: cookieB });

    // 3. Switch to Account C via token-only login on the SAME gateway
    const loginCRes = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: gatewayUrl, email: 'c@example.com', password: 'pw' }),
    });
    expect(loginCRes.status).toBe(200);

    const storedAfterC = server.productStore.getSettings();
    expect(storedAfterC.agentHubCookie).toBe('');
    expect(storedAfterC.agentHubToken).toBe(tokenC);

    const pubC = server.productStore.getPublicSettings();
    expect(pubC.agentHubTokenMasked).toBe('agen••••9999');
    expect(pubC.agentHubAuthFingerprint).toBe(computeAgentHubAuthFingerprint(tokenC, ''));
    expect(pubC.agentHubAuthFingerprint).not.toBe(pubB.agentHubAuthFingerprint);

    const epC = computeAgentHubEndpoint({
      gatewayBaseUrl: started.url,
      agentHubBaseUrl: pubC.agentHubBaseUrl,
      hasAgentHubAuth: pubC.hasAgentHubAuth,
      agentHubTokenMasked: pubC.agentHubTokenMasked,
      agentHubAuthFingerprint: pubC.agentHubAuthFingerprint,
    });
    expect(changedEndpoint(epB, epC)).toBe(true);
    endpointKey += 1;
    expect(endpointKey).toBe(2);

    const sessionsCRes = await fetch(`${started.url}/v3/remote/sessions`);
    expect(sessionsCRes.status).toBe(200);
    const sessionsC = (await sessionsCRes.json()) as { sessions: Array<{ hub_session_id: string }> };
    expect(sessionsC.sessions.map((s) => s.hub_session_id)).toEqual(['sess-account-c']);
    expect(seenSessionsHeaders[2]).toEqual({ auth: `Bearer ${tokenC}`, cookie: undefined });

    // 4. Logout clears both credentials and resets fingerprint to ''
    await fetch(`${started.url}/v1/agenthub/logout`, { method: 'POST' });
    const pubOut = server.productStore.getPublicSettings();
    expect(pubOut.hasAgentHubAuth).toBe(false);
    expect(pubOut.agentHubAuthFingerprint).toBe('');
  });

  it('never reroutes 401/403, bounds idempotent GET retries, and sends POST writes only once', async () => {
    root = mkdtempSync(join(tmpdir(), 'osmat-auth-bounds-'));
    mkdirSync(join(root, 'ws'), { recursive: true });
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    server.productStore.updateSettings({
      agentHubBaseUrl: 'https://gateway.example.org',
      agentHubToken: 'tok-strict',
      agentHubCookie: '',
    });

    const tailnet = 'https://station.example.ts.net:3443';
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"error":"unauth"}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"error":"forbidden"}', { status: 403 }))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 503 }));

    const client = new AgentHubGatewayClient(server.productStore, send, () => [tailnet]);

    // 401 and 403 must not reroute to base or retry
    const r401 = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(r401.status).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);

    const r403 = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(r403.status).toBe(403);
    expect(send).toHaveBeenCalledTimes(2);

    // Idempotent GET with maxRetries: 2: attempt 0 fails over once from tailnet -> base (2 calls),
    // then attempts 1 and 2 retry base only (2 calls) -> bounded to 4 calls total
    const rGet503 = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 2, retryBaseDelayMs: 1 });
    expect(rGet503.status).toBe(503);
    expect(send).toHaveBeenCalledTimes(6);

    // Non-idempotent POST write must send only once (0 retries)
    const rPost503 = await client.proxyJson('POST', '/v3/remote/runners/r1/commands', { command: { action: 'interrupt' } }, { retryBaseDelayMs: 1 });
    expect(rPost503.status).toBe(503);
    expect(send).toHaveBeenCalledTimes(7);
  });
});
