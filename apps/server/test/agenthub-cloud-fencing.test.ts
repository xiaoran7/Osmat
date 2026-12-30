/**
 * Dual-endpoint regression tests for Cloud `keepStatus` parity, `loginGeneration` fencing,
 * `cachedPathToWsId` protection, and `fetchLocalConversationSnapshotFallback` AbortSignal propagation.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { ProductStore } from '../src/product-store.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

interface MockHttpServer {
  port: number;
  url: string;
  close: () => Promise<void>;
}

const LOCAL_TOKEN = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockHttpServer> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function createDeferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('AgentHub Cloud keepStatus parity, loginGeneration fencing, and snapshot abort', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootOsmat(options: {
    cloudUrl: string;
    token?: string;
    runnerPort?: number;
    identity?: ReturnType<typeof makeSyntheticRunnerIdentity>;
  }): Promise<{ app: OsmatServerHandle; baseUrl: string }> {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-cloud-fencing-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    writeFileSync(join(runnerDir, 'local-web.token'), `${LOCAL_TOKEN}\n`, 'utf8');
    if (options.identity) {
      writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(options.identity), 'utf8');
      writeFileSync(
        join(runnerDir, 'binding.json'),
        JSON.stringify({ device_id: options.identity.device_id, registered: true, gateway: options.cloudUrl }),
        'utf8',
      );
    }

    const app = createOsmatServer({
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy'),
      autoStartRunner: false,
      skipAdbProbe: true,
      ...(options.runnerPort ? { agentHubRunnerPort: options.runnerPort } : {}),
    });
    const { port } = await app.start(0, '127.0.0.1');
    cleanups.push(() => app.shutdown());
    const baseUrl = `http://127.0.0.1:${port}`;
    await fetch(`${baseUrl}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentHubBaseUrl: options.cloudUrl,
        agentHubToken: options.token ?? 'tok-account-a',
      }),
    });
    return { app, baseUrl };
  }

  it('preserves 429 + Retry-After and 401/403 non-bypass on truncated Cloud bodies with 1.0x GET amplification and 0 duplicate POST writes', async () => {
    const identity = makeSyntheticRunnerIdentity();
    const deviceId = identity.device_id;
    let sessionsGetHits = 0;
    let commandPostHits = 0;
    let eventsGetHits = 0;
    let forbiddenGetHits = 0;

    const sendTruncated = (
      res: ServerResponse,
      status: number,
      retryAfter: string,
      partialBody: string,
    ): void => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': '128',
        'Retry-After': retryAfter,
      });
      res.write(partialBody);
      setTimeout(() => res.destroy(), 15);
    };

    const cloud = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v3/remote/sessions') {
        sessionsGetHits += 1;
        sendTruncated(res, 429, '17', '{"error":"rate_limited"');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v3/remote/runners/remote-only/commands') {
        commandPostHits += 1;
        sendTruncated(res, 429, '9', '{"error":"rate_limited"');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/remote/events') {
        eventsGetHits += 1;
        sendTruncated(res, 401, '99', '{"error":"unauthorized"');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/remote/runners/remote-only/hello') {
        forbiddenGetHits += 1;
        sendTruncated(res, 403, '60', '{"error":"forbidden"');
        return;
      }
      writeJson(res, 200, { ok: true });
    });
    cleanups.push(() => cloud.close());

    const runner = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        writeJson(res, 200, {
          type: 'status',
          result: {
            host_generation: 'gen-ks',
            remote_connected: true,
            device_id: deviceId,
            device_name: 'Local-KeepStatus',
            gateway_url: cloud.url,
          },
        });
        return;
      }
      if (url.pathname === '/api/events') {
        writeJson(res, 200, { type: 'events', result: { events: [], cursor: 0, truncated: false } });
        return;
      }
      if (url.pathname === '/api/snapshot') {
        writeJson(res, 200, { type: 'snapshot', result: { cursor: 0, sessions: [], pending_approvals: [], pending_questions: [] } });
        return;
      }
      if (url.pathname === '/api/discover') {
        writeJson(res, 200, { type: 'discover', result: { candidates: [], available_agents: [] } });
        return;
      }
      writeJson(res, 200, { ok: true, result: {} });
    });
    cleanups.push(() => runner.close());

    // 1. N=5 GET /v3/remote/sessions without local runner -> hits Cloud directly, 1.0x amplification
    const { baseUrl: cloudOnlyUrl } = await bootOsmat({ cloudUrl: cloud.url });
    let lost429 = 0;
    let lostRetryAfter = 0;
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${cloudOnlyUrl}/v3/remote/sessions`);
      if (r.status !== 429) lost429 += 1;
      if (r.headers.get('retry-after') !== '17') lostRetryAfter += 1;
      await r.text();
    }
    expect(sessionsGetHits).toBe(5);
    expect(lost429).toBe(0);
    expect(lostRetryAfter).toBe(0);

    // 2. Non-GET POST write-once safety on truncated 429 body -> 0 duplicate writes
    const postRes = await fetch(`${cloudOnlyUrl}/v3/remote/runners/remote-only/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hub_session_id: 'hub-post-1',
        client_cmd_id: 'cmd-1',
        command: { action: 'send', text: 'hello' },
      }),
    });
    expect(commandPostHits).toBe(1);
    expect(postRes.status).toBe(429);
    expect(postRes.headers.get('retry-after')).toBe('9');
    await postRes.text();

    // 3. Truncated 403 preserves 403 and strips Retry-After
    const forbiddenRes = await fetch(`${cloudOnlyUrl}/v3/remote/runners/remote-only/hello`);
    expect(forbiddenGetHits).toBe(1);
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.headers.get('retry-after')).toBeNull();
    await forbiddenRes.text();

    // 4. N=5 GET /v3/remote/events with active local runner returning empty events + Cloud 401 truncated body -> 0/5 bypass
    const { baseUrl: dualUrl } = await bootOsmat({ cloudUrl: cloud.url, runnerPort: runner.port, identity });
    let authBypassCount = 0;
    for (let i = 0; i < 5; i += 1) {
      const evRes = await fetch(`${dualUrl}/v3/remote/events?runner=${deviceId}&after=0&limit=50`);
      if (evRes.status !== 401) authBypassCount += 1;
      expect(evRes.headers.get('retry-after')).toBeNull();
      await evRes.text();
    }
    expect(eventsGetHits).toBe(5);
    expect(authBypassCount).toBe(0);
  });

  it('discards Account A sessions/hello and blocks cachedPathToWsId poisoning on mid-enrichment logout and account switch', async () => {
    const identity = makeSyntheticRunnerIdentity();
    const deviceId = identity.device_id;
    const snapshotEntered = createDeferred<void>();
    const releaseSnapshot = createDeferred<void>();
    const discoverEntered = createDeferred<void>();
    const releaseDiscover = createDeferred<void>();
    let holdSnapshot = true;
    let holdDiscover = true;

    const cloud = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v3/remote/sessions') {
        writeJson(res, 200, {
          ok: true,
          cursor: 12,
          runners: [
            {
              runner_id: deviceId,
              online: true,
              workspaces: ['ws_account_a'],
              workspace_labels: { ws_account_a: '/secret/account-a' },
            },
          ],
          sessions: [
            {
              runner_id: deviceId,
              hub_session_id: 'hub-account-a',
              title: 'Account A Confidential Session',
              workspace_path: 'ws_account_a',
            },
          ],
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === `/v3/remote/runners/${deviceId}/hello`) {
        writeJson(res, 200, {
          ok: true,
          runner_id: deviceId,
          online: true,
          hello: {
            device_name: 'Account-A-PC',
            workspaces: ['ws_account_a_hello'],
            workspace_labels: { ws_account_a_hello: '/secret/account-a-hello' },
            discovery: {
              candidates: [
                { provider: 'codex', provider_session_id: 'sid-a', title: 'Account A Hello Candidate' },
              ],
            },
          },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/auth/login') {
        writeJson(res, 200, { ok: true, token: 'tok-account-b', user: { email: 'b@example.com' } });
        return;
      }
      writeJson(res, 200, { ok: true });
    });
    cleanups.push(() => cloud.close());

    const runner = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        writeJson(res, 200, {
          type: 'status',
          result: {
            host_generation: 'gen-fence',
            remote_connected: true,
            device_id: deviceId,
            device_name: 'Local-Fence-PC',
            gateway_url: cloud.url,
            workspaces: ['/secret/account-a'],
          },
        });
        return;
      }
      if (url.pathname === '/api/snapshot') {
        const reply = () => {
          writeJson(res, 200, {
            type: 'snapshot',
            result: {
              cursor: 5,
              sessions: [
                {
                  hub_session_id: 'hub-local-1',
                  provider_session_id: 'sid-local-1',
                  workspace_path: '/secret/account-a',
                  host_generation: 'gen-fence',
                },
              ],
              pending_approvals: [],
              pending_questions: [],
            },
          });
        };
        if (holdSnapshot) {
          snapshotEntered.resolve();
          void releaseSnapshot.promise.then(reply);
          return;
        }
        reply();
        return;
      }
      if (url.pathname === '/api/discover') {
        const reply = () => {
          writeJson(res, 200, { type: 'discover', result: { candidates: [], available_agents: [] } });
        };
        if (holdDiscover) {
          discoverEntered.resolve();
          void releaseDiscover.promise.then(reply);
          return;
        }
        reply();
        return;
      }
      if (url.pathname === '/api/models') {
        writeJson(res, 200, { type: 'models', result: { models: [] } });
        return;
      }
      writeJson(res, 200, { ok: true, result: {} });
    });
    cleanups.push(() => runner.close());

    const { baseUrl } = await bootOsmat({ cloudUrl: cloud.url, runnerPort: runner.port, identity });
    const proxy = vi.spyOn(AgentHubGatewayClient.prototype, 'proxyJson');
    cleanups.push(() => { proxy.mockRestore(); });
    const waitForCloud = async (path: string) => {
      const callIndex = () => proxy.mock.calls.findIndex(([, url]) => url === path);
      await waitUntil(() => callIndex() >= 0);
      expect(await proxy.mock.results[callIndex()]!.value).toMatchObject({ status: 200 });
    };

    // A) Mid-enrichment logout during GET /v3/remote/sessions
    const sessionsPromise = fetch(`${baseUrl}/v3/remote/sessions`);
    await Promise.all([snapshotEntered.promise, waitForCloud('/v3/remote/sessions')]);
    const logoutRes = await fetch(`${baseUrl}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes.status).toBe(200);
    holdSnapshot = false;
    releaseSnapshot.resolve();

    const sessionsRes = await sessionsPromise;
    const sessionsBody = (await sessionsRes.json()) as Record<string, unknown>;
    expect(sessionsRes.status).toBe(401);
    expect(sessionsBody.error).toBe('AGENTHUB_UNAUTHENTICATED');
    expect(JSON.stringify(sessionsBody)).not.toContain('hub-account-a');

    // Verify cachedPathToWsId was NOT re-poisoned with Account A's ws_account_a mapping
    const afterLogoutLocal = await (await fetch(`${baseUrl}/v3/remote/sessions?osmat_local=1`)).json() as {
      sessions?: Array<{ workspace_path?: string; binding?: { workspace_path?: string } }>;
    };
    const localSession = afterLogoutLocal.sessions?.[0];
    expect(localSession?.workspace_path ?? localSession?.binding?.workspace_path).not.toBe('ws_account_a');

    // B) Mid-enrichment account switch during GET /v3/remote/runners/:id/hello
    await fetch(`${baseUrl}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: cloud.url, agentHubToken: 'tok-account-a-2' }),
    });
    const helloPromise = fetch(`${baseUrl}/v3/remote/runners/${deviceId}/hello`);
    await Promise.all([discoverEntered.promise, waitForCloud(`/v3/remote/runners/${deviceId}/hello`)]);
    const loginRes = await fetch(`${baseUrl}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: cloud.url, email: 'b@example.com', password: 'secret' }),
    });
    expect(loginRes.status).toBe(200);
    holdDiscover = false;
    releaseDiscover.resolve();

    const helloRes = await helloPromise;
    const helloBody = (await helloRes.json()) as Record<string, unknown>;
    expect(helloRes.status).toBe(401);
    expect(helloBody.error).toBe('AGENTHUB_ACCOUNT_SWITCHED');
    expect(JSON.stringify(helloBody)).not.toContain('Account A Hello Candidate');
    expect(JSON.stringify(helloBody)).not.toContain('ws_account_a_hello');
  });

  it('never returns HTTP 200 with stale hasAuth=true and statusCode=499 on /v1/agenthub/status or /v1/agenthub/overview after logout', async () => {
    let probeCount = 0;
    const cloud = await startHttpServer((req, res) => {
      if (req.url?.startsWith('/v3/remote/sessions')) {
        probeCount += 1;
        return;
      }
      writeJson(res, 200, { ok: true });
    });
    cleanups.push(() => cloud.close());

    const { baseUrl } = await bootOsmat({ cloudUrl: cloud.url });

    const statusPromise = fetch(`${baseUrl}/v1/agenthub/status`);
    const overviewPromise = fetch(`${baseUrl}/v1/agenthub/overview`);
    await waitUntil(() => probeCount >= 1);

    const logoutRes = await fetch(`${baseUrl}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes.status).toBe(200);

    const [statusRes, overviewRes] = await Promise.all([statusPromise, overviewPromise]);
    const statusBody = (await statusRes.json()) as Record<string, unknown>;
    const overviewBody = (await overviewRes.json()) as Record<string, unknown>;

    expect(statusRes.status).toBe(401);
    expect(statusBody.hasAuth).toBe(false);
    expect(statusBody.statusCode).toBe(401);
    expect(statusBody.code).toBe('AGENTHUB_UNAUTHENTICATED');

    expect(overviewRes.status).toBe(401);
    expect(overviewBody.hasAuth).toBe(false);
    expect(overviewBody.statusCode).toBe(401);
    expect(overviewBody.code).toBe('AGENTHUB_UNAUTHENTICATED');
    expect(overviewBody.runners).toEqual([]);
    expect(overviewBody.sessions).toEqual([]);
  });

  it('aborts /api/conversation promptly on client disconnect for osmat_snapshot=1 and after=0 without aborting shared coalesced snapshots', async () => {
    const identity = makeSyntheticRunnerIdentity();
    const deviceId = identity.device_id;
    let convHits = 0;
    let convAbortedCount = 0;
    let convCompletedCount = 0;
    let holdSnapshot = false;
    let snapshotEntered = createDeferred<void>();
    let releaseSnapshot = createDeferred<void>();
    let snapshotRequests = 0;

    const cloud = await startHttpServer((_req, res) => {
      writeJson(res, 200, { ok: true, events: [], cursor: 0 });
    });
    cleanups.push(() => cloud.close());

    const runner = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        writeJson(res, 200, {
          type: 'status',
          result: {
            host_generation: 'gen-abort',
            remote_connected: true,
            device_id: deviceId,
            device_name: 'Local-Abort-PC',
            gateway_url: cloud.url,
          },
        });
        return;
      }
      if (url.pathname === '/api/events') {
        writeJson(res, 200, { type: 'events', result: { events: [], cursor: 3, truncated: false } });
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotRequests += 1;
        const reply = () => {
          writeJson(res, 200, {
            type: 'snapshot',
            result: {
              cursor: 3,
              sessions: [
                {
                  hub_session_id: 'hub-abort-1',
                  provider_session_id: '01950000-0000-7000-8000-000000000777',
                  provider: 'codex',
                  execution_state: 'idle',
                  host_generation: 'gen-abort',
                },
              ],
              pending_approvals: [],
              pending_questions: [],
            },
          });
        };
        if (holdSnapshot) {
          snapshotEntered.resolve();
          void releaseSnapshot.promise.then(reply);
          return;
        }
        reply();
        return;
      }
      if (url.pathname === '/api/conversation') {
        convHits += 1;
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            convCompletedCount += 1;
            writeJson(res, 200, { ok: true, result: [{ kind: 'message', text: 'late' }] });
          }
        }, 5_000);
        res.on('close', () => {
          clearTimeout(timer);
          if (!res.writableEnded) convAbortedCount += 1;
        });
        return;
      }
      writeJson(res, 200, { ok: true, result: {} });
    });
    cleanups.push(() => runner.close());

    const { baseUrl } = await bootOsmat({ cloudUrl: cloud.url, runnerPort: runner.port, identity });

    // 1. Client aborts GET /v3/remote/events?osmat_snapshot=1
    const ac1 = new AbortController();
    const p1 = fetch(
      `${baseUrl}/v3/remote/events?runner=${deviceId}&hub=hub-abort-1&after=0&osmat_snapshot=1&provider=codex&native_id=01950000-0000-7000-8000-000000000777`,
      { signal: ac1.signal },
    ).catch(() => null);
    await waitUntil(() => convHits >= 1);
    ac1.abort();
    await p1;
    await waitUntil(() => convAbortedCount === 1);
    expect(convCompletedCount).toBe(0);

    // 2. Client aborts GET /v3/remote/events?after=0 (fallback path after empty local events)
    const ac2 = new AbortController();
    const p2 = fetch(
      `${baseUrl}/v3/remote/events?runner=${deviceId}&hub=hub-abort-1&after=0`,
      { signal: ac2.signal },
    ).catch(() => null);
    await waitUntil(() => convHits >= 2);
    ac2.abort();
    await p2;
    await waitUntil(() => convAbortedCount === 2);
    expect(convCompletedCount).toBe(0);

    // 3. Aborting Caller 1 during shared coalesced inFlightLightSnap does NOT abort Caller 2
    const directDir = mkdtempSync(join(tmpdir(), 'osmat-direct-coalesce-'));
    cleanups.push(() => rmSync(directDir, { recursive: true, force: true }));
    const productStore = new ProductStore(join(directDir, 'product.sqlite'));
    cleanups.push(() => productStore.close());
    const direct = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: runner.port,
          deviceId,
          deviceName: 'Local-Abort-PC',
          hostGeneration: 'gen-abort',
        }),
        getCandidateLocalWebTokens: () => [LOCAL_TOKEN],
      } as unknown as AgentHubRunnerSidecarManager,
      productStore,
    });

    holdSnapshot = true;
    snapshotRequests = 0;
    snapshotEntered = createDeferred<void>();
    releaseSnapshot = createDeferred<void>();

    const caller1Abort = new AbortController();
    const caller1 = direct.fetchLocalConversationSnapshotFallback(
      deviceId, 'hub-abort-1', undefined, undefined, false, caller1Abort.signal,
    );
    await snapshotEntered.promise;

    const caller2 = direct.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: deviceId, online: true }],
      sessions: [],
    });
    caller1Abort.abort();
    const caller1Res = await caller1;
    expect(caller1Res.status).toBe(499);

    holdSnapshot = false;
    releaseSnapshot.resolve();
    const caller2Res = await caller2;
    expect(caller2Res.status).toBe(200);
    expect(snapshotRequests).toBe(1);
  });
});
