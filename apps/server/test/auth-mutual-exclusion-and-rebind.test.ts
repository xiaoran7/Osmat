/**
 * Unit tests for server-side AgentHub auth mutual exclusion, same-gateway runner rebind,
 * and localRunnerDirect account cache invalidation:
 * - Cookie login clears prior Bearer token; token login clears prior cookie; dual login persists only one
 * - applyOriginSafeSettingsPatch enforces single-primary credential write on same origin
 * - buildHeaders sends at most one primary auth header even if legacy persisted settings contain both
 * - Same-gateway account switch triggers runner rebind instead of returning alreadyBound: true
 * - Login & logout invalidate LocalOsmatRunnerDirectClient cached snapshots and path mappings
 * Author: Tanner
 */
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer } from '../src/index.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { ProductStore } from '../src/product-store.js';
import { computeAgentHubAuthFingerprint } from '../src/product-store-helpers.js';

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

describe('Server auth mutual exclusion, same-gateway auto-bind rebind & local runner cache reset', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('clears opposite credentials on login/settings patch, persists single credential on dual login, and never sends both headers', async () => {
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
        if (body.email === 'dual-user@example.com') {
          return {
            status: 200,
            headers: { 'Set-Cookie': ['agent_pulse_session=cookie_dual; Path=/; HttpOnly'] },
            body: { ok: true, token: 'token_dual', user: { email: 'dual-user@example.com' } },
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
    cleanups.push(async () => store.close());
    const client = new AgentHubGatewayClient(store, fetch);

    // Seed Account A with a Bearer token
    store.updateSettings({ agentHubBaseUrl: gateway.url, agentHubToken: 'token_acct_a', agentHubCookie: '' });
    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: 'Bearer token_acct_a', cookie: undefined });
    expect(client.getStatusSummary().authFingerprint).toBe(computeAgentHubAuthFingerprint('token_acct_a', ''));
    expect(client.getStatusSummary().authFingerprint).toHaveLength(16);

    // Switch to Account B via cookie login on the same gateway -> prior token must be cleared
    const cookieLogin = await client.login({ baseUrl: gateway.url, email: 'cookie-user@example.com', password: 'pw' });
    expect(cookieLogin.ok).toBe(true);
    expect(store.getSettings().agentHubToken).toBe('');
    expect(store.getSettings().agentHubCookie).toBe('agent_pulse_session=cookie_acct_b');

    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: undefined, cookie: 'agent_pulse_session=cookie_acct_b' });

    // Dual-credential login response (both Set-Cookie and body token) persists only one primary credential
    const dualLogin = await client.login({ baseUrl: gateway.url, email: 'dual-user@example.com', password: 'pw' });
    expect(dualLogin.ok).toBe(true);
    expect(store.getSettings().agentHubCookie).toBe('agent_pulse_session=cookie_dual');
    expect(store.getSettings().agentHubToken).toBe('');

    // Switch to Account C via token login on the same gateway -> prior cookie must be cleared
    const tokenLogin = await client.login({ baseUrl: gateway.url, email: 'token-user@example.com', password: 'pw' });
    expect(tokenLogin.ok).toBe(true);
    expect(store.getSettings().agentHubToken).toBe('token_acct_c');
    expect(store.getSettings().agentHubCookie).toBe('');

    await client.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: 'Bearer token_acct_c', cookie: undefined });

    // Even if both somehow coexist via same-origin patch or legacy state, only one credential is sent
    store.updateSettings({ agentHubToken: 'dual_token', agentHubCookie: 'agent_pulse_session=dual_cookie' });
    expect(store.getSettings().agentHubToken).toBe('dual_token');
    expect(store.getSettings().agentHubCookie).toBe('');
    await client.proxyJson('GET', '/v3/remote/sessions');
    const last = seenHeaders.at(-1);
    expect(Boolean(last?.auth) && Boolean(last?.cookie)).toBe(false);
    expect(last?.auth).toBe('Bearer dual_token');
    expect(last?.cookie).toBeUndefined();

    // Verify else-if header fallback directly even if persisted state had both fields populated
    const legacyClient = new AgentHubGatewayClient(
      {
        getSettings: () => ({
          ...store.getSettings(),
          agentHubToken: 'legacy_tok',
          agentHubCookie: 'agent_pulse_session=legacy_cookie',
        }),
      } as unknown as ProductStore,
      fetch,
    );
    await legacyClient.proxyJson('GET', '/v3/remote/sessions');
    expect(seenHeaders.at(-1)).toEqual({ auth: 'Bearer legacy_tok', cookie: undefined });
  });

  it('triggers runner rebind on same-gateway account switch and invalidates local runner caches on login/logout', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-rebind-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    const LOCAL_WEB_TOKEN = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    const CSRF_TOKEN = 'abcdef1234567890abcdef1234567890';
    writeFileSync(join(runnerDir, 'local-web.token'), `${LOCAL_WEB_TOKEN}\n`, 'utf8');

    const bindCalls: Array<{ gateway: string; bindingCode: string }> = [];
    let snapHits = 0;
    let gatewayUrl = '';
    const fakeRunner = await startStubServer((method, url, body, headers) => {
      if (method === 'GET' && url === '/api/status') {
        return { status: 200, body: { ok: true, device_id: 'dev-same-gw', device_name: 'Dev-Box', host_generation: 'gen-1' } };
      }
      if (method === 'GET' && url === '/api/snapshot') {
        snapHits += 1;
        return { status: 200, body: { ok: true, result: { sessions: [], pending_approvals: [], pending_questions: [], cursor: snapHits } } };
      }
      if (method === 'GET' && url === '/api/discover') {
        return { status: 200, body: { ok: true, result: { workspaces: [], candidates: [] } } };
      }
      if (method === 'GET' && url === '/api/models') {
        return { status: 200, body: { ok: true, result: {} } };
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
        const sameGwIdentity = makeSyntheticRunnerIdentity();
        writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(sameGwIdentity), 'utf8');
        writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({ device_id: sameGwIdentity.device_id, gateway: gw, registered: true }), 'utf8');
        return { status: 200, body: { ok: true, binding: { device_id: sameGwIdentity.device_id, registered: true } } };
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

    // 1. Login as Account A -> auto-binds runner and persists 16-hex SHA-256 fingerprint
    const loginA = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: gatewayUrl, email: 'acct-a@example.com', password: 'pw' }),
    });
    expect(loginA.status).toBe(200);
    expect(bindCalls.length).toBe(1);
    expect(bindCalls[0]?.bindingCode).toBe('CODE-1');
    const syncHint = JSON.parse(readFileSync(join(runnerDir, 'gateway-sync.json'), 'utf8')) as { authFingerprint?: string };
    expect(syncHint.authFingerprint).toMatch(/^[0-9a-f]{16}$/);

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

    // 4. LocalOsmatRunnerDirectClient.invalidateAccountCaches() clears snapshot & workspace path caches
    const direct = new LocalOsmatRunnerDirectClient({
      runnerSidecar: hub.runnerSidecar,
      productStore: hub.productStore,
      fetchImpl: fetch,
    });
    const beforeHits = snapHits;
    const snap1 = await direct.fetchLiveSnapshot();
    expect(snap1).not.toBeNull();
    expect(snapHits).toBe(beforeHits + 1);
    // Warm cache hit does not re-hit runner
    await direct.fetchLiveSnapshot();
    expect(snapHits).toBe(beforeHits + 1);
    // Invalidate on account switch/logout forces fresh fetch
    direct.invalidateAccountCaches();
    await direct.fetchLiveSnapshot();
    expect(snapHits).toBe(beforeHits + 2);
  });

  it('invalidates localRunnerDirect & runnerSidecar caches on /v1/product/settings credential/URL change', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-settings-inval-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    writeFileSync(join(runnerDir, 'local-web.token'), '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef\n', 'utf8');

    let runnerSnapHits = 0;
    const fakeRunner = await startStubServer((method, url) => {
      if (method === 'GET' && url === '/api/status') {
        return { status: 200, body: { ok: true, device_id: 'dev-cache-1', device_name: 'Dev-Box', host_generation: 'gen-1' } };
      }
      if (method === 'GET' && url === '/api/snapshot') {
        runnerSnapHits += 1;
        return { status: 200, body: { ok: true, result: { sessions: [], pending_approvals: [], pending_questions: [], cursor: runnerSnapHits } } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakeRunner.close);

    const fakeGateway = await startStubServer((method, url) => {
      if (method === 'GET' && url.startsWith('/v3/remote/sessions')) {
        return { status: 200, body: { ok: true, cursor: 1, runners: [] } };
      }
      return { status: 404, body: { ok: false } };
    });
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

    hub.productStore.updateSettings({ agentHubBaseUrl: fakeGateway.url, agentHubToken: 'tok-acct-a' });

    // Warm localRunnerDirect snapshot cache via /v3/remote/sessions
    const r1 = await fetch(`${started.url}/v3/remote/sessions`);
    expect(r1.status).toBe(200);
    const hitsAfterWarm = runnerSnapHits;
    expect(hitsAfterWarm).toBeGreaterThanOrEqual(1);

    // Unrelated settings update must NOT invalidate localRunnerDirect cache
    const unrelated = await fetch(`${started.url}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultModelId: 'gpt-5-mini' }),
    });
    expect(unrelated.status).toBe(200);
    await fetch(`${started.url}/v3/remote/sessions`);
    expect(runnerSnapHits).toBe(hitsAfterWarm);

    // Updating agentHubToken via /v1/product/settings MUST invalidate caches so next request re-fetches
    const switched = await fetch(`${started.url}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubToken: 'tok-acct-b' }),
    });
    expect(switched.status).toBe(200);
    await fetch(`${started.url}/v3/remote/sessions`);
    expect(runnerSnapHits).toBeGreaterThan(hitsAfterWarm);
  });

  it('prevents Account B on the same Gateway origin from inheriting Account A Tailnet routes or /hello local trust', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-fp-routes-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    const claudeDir = join(tempDir, 'claude-cfg');
    mkdirSync(claudeDir, { recursive: true });
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    cleanups.push(async () => {
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    });

    const gatewayBase = 'https://gw.example.com';
    const tailnetBase = 'https://gw-a.ts.net';
    const upstreamBase = 'https://upstream.example.com';
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-6',
        env: {
          ANTHROPIC_BASE_URL: upstreamBase,
          CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-4-6=effort',
        },
      }),
      'utf8',
    );
    const tailnetIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(tailnetIdentity), 'utf8');
    writeFileSync(
      join(runnerDir, 'binding.json'),
      JSON.stringify({
        device_id: tailnetIdentity.device_id,
        gateway: gatewayBase,
        registered: true,
        preferred_gateways: [tailnetBase],
      }),
      'utf8',
    );

    const seenUrls: string[] = [];
    const customFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes(`/v3/remote/runners/${tailnetIdentity.device_id}/hello`)) {
        return new Response(
          JSON.stringify({
            ok: true,
            hello: {
              models: {
                agents: {
                  claude_code: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v3/remote/sessions')) {
        return new Response(JSON.stringify({ ok: true, cursor: 1, runners: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    };

    const hub = createOsmatServer({
      workspaceDir: tempDir,
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: 1, // unreachable so matchesLocalRunnerId is false and /hello relies on hasConfirmedBindingFor
      fetchImpl: customFetch,
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());

    // Account A owns gateway-sync.json fingerprint
    hub.productStore.updateSettings({
      upstreamBaseUrl: upstreamBase,
      agentHubBaseUrl: gatewayBase,
      agentHubToken: 'tok-acct-a',
    });
    const fpA = hub.productStore.getPublicSettings().agentHubAuthFingerprint;
    hub.runnerSidecar.syncGatewayHint(gatewayBase, fpA);

    // Account A uses Tailnet route and receives local Claude effort enrichment on /hello
    seenUrls.length = 0;
    const sessA = await fetch(`${started.url}/v3/remote/sessions`);
    expect(sessA.status).toBe(200);
    expect(seenUrls.some((u) => u.startsWith(tailnetBase))).toBe(true);

    const helloA = await fetch(`${started.url}/v3/remote/runners/${tailnetIdentity.device_id}/hello`);
    expect(helloA.status).toBe(200);
    const helloAJson = (await helloA.json()) as {
      hello?: { models?: { agents?: { claude_code?: Array<{ is_default?: boolean }> } } };
    };
    expect(helloAJson.hello?.models?.agents?.claude_code?.[0]?.is_default).toBe(true);

    // Switch to Account B on the SAME gateway origin via /v1/product/settings
    const patchB = await fetch(`${started.url}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubToken: 'tok-acct-b' }),
    });
    expect(patchB.status).toBe(200);

    // Account B must NOT use Account A's Tailnet route
    seenUrls.length = 0;
    const sessB = await fetch(`${started.url}/v3/remote/sessions`);
    expect(sessB.status).toBe(200);
    expect(seenUrls.some((u) => u.startsWith(tailnetBase))).toBe(false);
    expect(seenUrls.some((u) => u.startsWith(gatewayBase))).toBe(true);

    // Account B must NOT inherit local-runner trust on /hello
    const helloB = await fetch(`${started.url}/v3/remote/runners/${tailnetIdentity.device_id}/hello`);
    expect(helloB.status).toBe(200);
    const helloBJson = (await helloB.json()) as {
      hello?: { models?: { agents?: { claude_code?: Array<{ is_default?: boolean }> } } };
    };
    expect(helloBJson.hello?.models?.agents?.claude_code?.[0]?.is_default).toBeUndefined();
  });
});
