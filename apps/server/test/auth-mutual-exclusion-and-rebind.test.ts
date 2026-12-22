/**
 * Unit tests for server-side AgentHub auth mutual exclusion & same-gateway runner rebind:
 * - Cookie login clears prior Bearer token; token login clears prior cookie
 * - buildHeaders sends at most one primary auth header even if both exist in persisted settings
 * - Same-gateway account switch triggers runner rebind instead of returning alreadyBound: true
 * Author: Tanner
 */
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

async function startStubServer(
  handler: (method: string, url: string, body: Record<string, unknown>, headers: IncomingHttpHeaders) => {
    status: number;
    headers?: Record<string, string | string[]>;
    body?: Record<string, unknown>;
    rawText?: string;
  },
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    const out = handler((req.method ?? 'GET').toUpperCase(), req.url ?? '/', parsed, req.headers);
    const extraHeaders = out.headers ?? {};
    if (out.rawText !== undefined) {
      const buf = Buffer.from(out.rawText, 'utf8');
      res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(buf.length), ...extraHeaders });
      res.end(buf);
      return;
    }
    const buf = Buffer.from(JSON.stringify(out.body ?? {}), 'utf8');
    res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.length), ...extraHeaders });
    res.end(buf);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe('Server auth mutual exclusion & same-gateway auto-bind rebind', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('clears prior Bearer token on cookie login, clears prior cookie on token login, and never sends both headers', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-auth-mutex-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const seenHeaders: Array<{ auth?: string; cookie?: string }> = [];
    const gateway = await startStubServer((method, url, body, headers) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        if (body.email === 'cookie-user@example.com') {
          return {
            status: 200,
            headers: { 'Set-Cookie': ['agent_pulse_session=cookie_acct_b; Path=/; HttpOnly'] },
            body: { ok: true, user: { email: 'cookie-user@example.com' } },
          };
        }
        return {
          status: 200,
          body: { ok: true, token: 'token_acct_c', user: { email: 'token-user@example.com' } },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        seenHeaders.push({
          auth: typeof headers.authorization === 'string' ? headers.authorization : undefined,
          cookie: typeof headers.cookie === 'string' ? headers.cookie : undefined,
        });
        return { status: 200, body: { runners: [], sessions: [] } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(gateway.close);

    const store = new ProductStore({ dataDir: tempDir });
    const client = new AgentHubGatewayClient(store, fetch);

    // Seed Account A with a Bearer token
    store.updateSettings({ agentHubBaseUrl: gateway.url, agentHubToken: 'token_acct_a', agentHubCookie: '' });
    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: 'Bearer token_acct_a', cookie: undefined });

    // Switch to Account B via cookie login on the same gateway -> prior token must be cleared
    const cookieLogin = await client.login({ baseUrl: gateway.url, email: 'cookie-user@example.com', password: 'pw' });
    expect(cookieLogin.ok).toBe(true);
    expect(store.getSettings().agentHubToken).toBe('');
    expect(store.getSettings().agentHubCookie).toBe('agent_pulse_session=cookie_acct_b');

    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: undefined, cookie: 'agent_pulse_session=cookie_acct_b' });

    // Switch to Account C via token login on the same gateway -> prior cookie must be cleared
    const tokenLogin = await client.login({ baseUrl: gateway.url, email: 'token-user@example.com', password: 'pw' });
    expect(tokenLogin.ok).toBe(true);
    expect(store.getSettings().agentHubToken).toBe('token_acct_c');
    expect(store.getSettings().agentHubCookie).toBe('');

    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: 'Bearer token_acct_c', cookie: undefined });

    // Even if both somehow coexist in settings, buildHeaders must send at most one primary credential
    store.updateSettings({ agentHubToken: 'dual_token', agentHubCookie: 'agent_pulse_session=dual_cookie' });
    await client.proxyJson('GET', '/v3/remote/sessions');
    const last = seenHeaders.at(-1);
    expect(Boolean(last?.auth) && Boolean(last?.cookie)).toBe(false);
    expect(last?.auth).toBe('Bearer dual_token');
    expect(last?.cookie).toBeUndefined();
  });

  it('triggers runner rebind on same-gateway account switch instead of returning alreadyBound: true', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-rebind-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    const LOCAL_WEB_TOKEN = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    const CSRF_TOKEN = 'abcdef1234567890abcdef1234567890';
    writeFileSync(join(runnerDir, 'local-web.token'), `${LOCAL_WEB_TOKEN}\n`, 'utf8');

    const bindCalls: Array<{ gateway: string; bindingCode: string }> = [];
    let gatewayUrl = '';
    const fakeRunner = await startStubServer((method, url, body, headers) => {
      if (method === 'GET' && url === '/api/status') {
        return { status: 200, body: { ok: true, device_id: 'dev-same-gw', device_name: 'Dev-Box' } };
      }
      if (method === 'GET' && url === '/') {
        return { status: 200, rawText: `<script>window.AppLayout = { csrfToken: "${CSRF_TOKEN}" };</script>` };
      }
      if (method === 'POST' && url === '/api/device/bind') {
        if (headers.authorization !== `Bearer ${LOCAL_WEB_TOKEN}` || headers['x-agenthub-csrf'] !== CSRF_TOKEN) {
          return { status: 403, body: { error: 'forbidden' } };
        }
        const gw = String(body.gateway ?? '');
        const code = String(body.binding_code ?? '');
        bindCalls.push({ gateway: gw, bindingCode: code });
        writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: 'dev-same-gw' }), 'utf8');
        writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({ device_id: 'dev-same-gw', gateway: gw, registered: true }), 'utf8');
        return { status: 200, body: { ok: true, binding: { device_id: 'dev-same-gw', registered: true } } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakeRunner.close);

    let bindingSeq = 0;
    const fakeGateway = await startStubServer((method, url, body) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        const email = String(body.email ?? '');
        return {
          status: 200,
          headers: { 'Set-Cookie': [`agent_pulse_session=sess_${email.replace(/[^a-z0-9]/gi, '_')}; Path=/; HttpOnly`] },
          body: { ok: true, user: { email } },
        };
      }
      if (method === 'POST' && url === '/v1/device-bindings') {
        bindingSeq += 1;
        return { status: 201, body: { binding_code: `CODE-${bindingSeq}`, expires_at: '2026-12-22T23:59:59Z' } };
      }
      return { status: 404, body: { ok: false } };
    });
    gatewayUrl = fakeGateway.url;
    cleanups.push(fakeGateway.close);

    const hub = createOsmatServer({
      workspaceDir: tempDir,
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: fakeRunner.port,
      fetchImpl: fetch,
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());

    // 1. Login as Account A -> auto-binds runner
    const loginA = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: gatewayUrl, email: 'acct-a@example.com', password: 'pw' }),
    });
    expect(loginA.status).toBe(200);
    expect(bindCalls.length).toBe(1);
    expect(bindCalls[0]?.bindingCode).toBe('CODE-1');

    // 2. Repeated auto-bind for the SAME Account A -> returns alreadyBound: true without rebinding
    const repeatBind = await fetch(`${started.url}/v1/desktop/osmat-runner/auto-bind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const repeatJson = (await repeatBind.json()) as { ok: boolean; alreadyBound?: boolean };
    expect(repeatBind.status).toBe(200);
    expect(repeatJson.ok).toBe(true);
    expect(repeatJson.alreadyBound).toBe(true);
    expect(bindCalls.length).toBe(1);

    // 3. Switch to Account B on the SAME gateway -> must rebind runner instead of alreadyBound: true
    hub.productStore.updateSettings({ agentHubBaseUrl: gatewayUrl, agentHubToken: 'acct-b-token' });
    const rebindB = await fetch(`${started.url}/v1/desktop/osmat-runner/auto-bind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const rebindJson = (await rebindB.json()) as { ok: boolean; alreadyBound?: boolean };
    expect(rebindB.status).toBe(200);
    expect(rebindJson.ok).toBe(true);
    expect(rebindJson.alreadyBound).toBe(false);
    expect(bindCalls.length).toBe(2);
    expect(bindCalls[1]?.bindingCode).toBe('CODE-2');
  });
});
