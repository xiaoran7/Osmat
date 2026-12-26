/**
 * Behavioral regression tests for synthetic `local-osmat-runner` cloud proxy boundary
 * and HTTP 502 `command_outcome_unknown` indeterminate + snapshot cache invalidation.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LOCAL_UNBOUND_RUNNER_ID, translateLocalExecuteResponse } from '../src/local-runner-protocol.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import { extractRemoteV3RunnerId } from '../src/routes-agenthub-v3-helpers.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function makeOfflineLocalDirect(): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({ running: false, port: 0, deviceId: null, hostGeneration: '' }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {
      getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      listSessionSummaries: () => [],
      getActiveRun: () => undefined,
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
  });
}

describe('synthetic local-osmat-runner boundary and 502 indeterminate reconciliation', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  async function startRouteServer(ctx: AgentHubRouteContext): Promise<number> {
    const srv = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, ctx).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        }
      });
    });
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    return (srv.address() as AddressInfo).port;
  }

  it('extracts runnerId from runners/sessions paths and runner/runner_id query parameters', () => {
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/runners/local-osmat-runner/desktop/stream',
        new URL('http://127.0.0.1/v3/remote/runners/local-osmat-runner/desktop/stream'),
      ),
    ).toBe('local-osmat-runner');
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/sessions/local-osmat-runner/hub-1/queue',
        new URL('http://127.0.0.1/v3/remote/sessions/local-osmat-runner/hub-1/queue'),
      ),
    ).toBe('local-osmat-runner');
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/runners/local%2Dosmat%2Drunner/system',
        new URL('http://127.0.0.1/v3/remote/runners/local%2Dosmat%2Drunner/system'),
      ),
    ).toBe('local-osmat-runner');
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/events',
        new URL('http://127.0.0.1/v3/remote/events?runner=local-osmat-runner'),
      ),
    ).toBe('local-osmat-runner');
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/events',
        new URL('http://127.0.0.1/v3/remote/events?runner_id=dev-cloud-9'),
      ),
    ).toBe('dev-cloud-9');
    expect(
      extractRemoteV3RunnerId(
        '/v3/remote/sessions',
        new URL('http://127.0.0.1/v3/remote/sessions'),
      ),
    ).toBeNull();
  });

  it('blocks N=20 synthetic local-osmat-runner queue and composer writes without leaking to Cloud Gateway', async () => {
    let cloudProxyCalls = 0;
    let cloudSseCalls = 0;
    let leakedQueue = 0;
    let leakedComposer = 0;

    const ctx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, hasAuth: true, baseUrl: 'https://cloud.example', authFingerprint: 'fp-1' }),
        proxyJson: async (_method: string, path: string) => {
          cloudProxyCalls += 1;
          if (path.includes('/queue')) leakedQueue += 1;
          if (path.includes('/composer')) leakedComposer += 1;
          return { ok: false, status: 404, body: { ok: false, error: 'runner_not_found' } };
        },
        proxySseStream: async (_req: unknown, res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }) => {
          cloudSseCalls += 1;
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'runner_not_found' }));
        },
      },
      runnerSidecar: {
        hasConfirmedBindingFor: () => ({ bound: false, deviceId: null, boundGateway: null, routes: [] }),
      },
      localRunnerDirect: makeOfflineLocalDirect(),
      productStore: {
        getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      },
    } as unknown as AgentHubRouteContext;

    const port = await startRouteServer(ctx);
    for (let i = 0; i < 20; i += 1) {
      const queueRes = await fetch(
        `http://127.0.0.1:${port}/v3/remote/sessions/${LOCAL_UNBOUND_RUNNER_ID}/hub-${i}/queue`,
        {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ prompt: `private-local-prompt-${i}` }),
        },
      );
      expect(queueRes.status).toBe(503);
      expect(await queueRes.json()).toEqual({ ok: false, local_direct: true, error: 'runner_offline' });

      const composerRes = await fetch(
        `http://127.0.0.1:${port}/v3/remote/sessions/${LOCAL_UNBOUND_RUNNER_ID}/hub-${i}/composer`,
        {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ draft: `private-draft-${i}` }),
        },
      );
      expect(composerRes.status).toBe(503);
      expect(await composerRes.json()).toEqual({ ok: false, local_direct: true, error: 'runner_offline' });
    }

    expect(leakedQueue).toBe(0);
    expect(leakedComposer).toBe(0);
    expect(cloudProxyCalls).toBe(0);
    expect(cloudSseCalls).toBe(0);
  });

  it('blocks synthetic local-osmat-runner across fs, desktop, desktop/stream, system, DELETE, and query routes', async () => {
    let cloudProxyCalls = 0;
    let cloudSseCalls = 0;

    const ctx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, hasAuth: true, baseUrl: 'https://cloud.example', authFingerprint: 'fp-1' }),
        proxyJson: async () => {
          cloudProxyCalls += 1;
          return { ok: false, status: 404, body: { ok: false, error: 'runner_not_found' } };
        },
        proxySseStream: async (_req: unknown, res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }) => {
          cloudSseCalls += 1;
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'runner_not_found' }));
        },
      },
      runnerSidecar: {
        hasConfirmedBindingFor: () => ({ bound: false, deviceId: null, boundGateway: null, routes: [] }),
      },
      localRunnerDirect: makeOfflineLocalDirect(),
      productStore: {
        getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      },
    } as unknown as AgentHubRouteContext;

    const port = await startRouteServer(ctx);
    const cases: Array<{ method: string; path: string; body?: string }> = [
      { method: 'GET', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/desktop/stream` },
      { method: 'GET', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/desktop` },
      { method: 'POST', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/desktop`, body: JSON.stringify({ action: 'capture' }) },
      { method: 'GET', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/fs/dirs?path=/tmp` },
      { method: 'POST', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/fs/mkdir`, body: JSON.stringify({ path: '/tmp', name: 'x' }) },
      { method: 'GET', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/system` },
      { method: 'DELETE', path: `/v3/remote/sessions/${LOCAL_UNBOUND_RUNNER_ID}/hub-1` },
      { method: 'PATCH', path: `/v3/remote/sessions/${LOCAL_UNBOUND_RUNNER_ID}/hub-1/composer`, body: JSON.stringify({ draft: 'x' }) },
      { method: 'GET', path: `/v3/remote/custom?runner=${LOCAL_UNBOUND_RUNNER_ID}` },
      { method: 'POST', path: `/v3/remote/custom?runner_id=${LOCAL_UNBOUND_RUNNER_ID}`, body: JSON.stringify({ text: 'secret' }) },
    ];

    for (const tc of cases) {
      const res = await fetch(`http://127.0.0.1:${port}${tc.path}`, {
        method: tc.method,
        headers: tc.body ? JSON_HEADERS : undefined,
        body: tc.body,
      });
      expect(res.status, `${tc.method} ${tc.path}`).toBe(503);
      expect(await res.json(), `${tc.method} ${tc.path}`).toEqual({
        ok: false,
        local_direct: true,
        error: 'runner_offline',
      });
    }

    expect(cloudProxyCalls).toBe(0);
    expect(cloudSseCalls).toBe(0);
  });

  it('preserves local-direct /system telemetry fast path and real cloud runner proxying', async () => {
    const proxiedRequests: string[] = [];
    let sseStreamRequests = 0;

    const liveLocalDirect = {
      matchesLocalRunnerId: async (runnerId: string) => runnerId === LOCAL_UNBOUND_RUNNER_ID,
    } as unknown as LocalOsmatRunnerDirectClient;

    const ctx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, hasAuth: true, baseUrl: 'https://cloud.example', authFingerprint: 'fp-1' }),
        proxyJson: async (method: string, path: string) => {
          proxiedRequests.push(`${method} ${path}`);
          return { ok: true, status: 200, body: { ok: true, proxied: true, path } };
        },
        proxySseStream: async (_req: unknown, res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }, _search: string, safePath?: string) => {
          sseStreamRequests += 1;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, stream: safePath }));
        },
      },
      runnerSidecar: {
        hasConfirmedBindingFor: () => ({ bound: false, deviceId: null, boundGateway: null, routes: [] }),
      },
      localRunnerDirect: liveLocalDirect,
      systemTelemetry: {
        getSnapshot: async () => ({ ok: true, local_telemetry: true, cpuPercent: 12 }),
      },
      productStore: {
        getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      },
    } as unknown as AgentHubRouteContext;

    const port = await startRouteServer(ctx);

    const localSysRes = await fetch(`http://127.0.0.1:${port}/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/system`);
    expect(localSysRes.status).toBe(200);
    expect(await localSysRes.json()).toMatchObject({ ok: true, local_telemetry: true });

    const cloudQueueRes = await fetch(`http://127.0.0.1:${port}/v3/remote/sessions/dev-cloud-1/hub-9/queue`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'cloud-ok' }),
    });
    expect(cloudQueueRes.status).toBe(200);
    expect(await cloudQueueRes.json()).toMatchObject({ ok: true, proxied: true });

    const cloudStreamRes = await fetch(`http://127.0.0.1:${port}/v3/remote/runners/dev-cloud-1/desktop/stream`);
    expect(cloudStreamRes.status).toBe(200);
    expect(await cloudStreamRes.json()).toMatchObject({ ok: true, stream: '/v3/remote/runners/dev-cloud-1/desktop/stream' });

    const cloudSysRes = await fetch(`http://127.0.0.1:${port}/v3/remote/runners/dev-cloud-1/system`);
    expect(cloudSysRes.status).toBe(200);
    expect(await cloudSysRes.json()).toMatchObject({ ok: true, proxied: true });

    expect(proxiedRequests).toEqual([
      'POST /v3/remote/sessions/dev-cloud-1/hub-9/queue',
      'GET /v3/remote/runners/dev-cloud-1/system',
    ]);
    expect(sseStreamRequests).toBe(1);
  });

  it('marks N=20 HTTP 502 command_outcome_unknown translations as indeterminate and invalidates snapshot caches immediately', async () => {
    let missingIndeterminate = 0;
    let skippedInvalidate = 0;

    for (let i = 0; i < 20; i += 1) {
      const translated = translateLocalExecuteResponse(
        { ok: false, status: 502, json: null },
        LOCAL_UNBOUND_RUNNER_ID,
        `hub-${i}`,
        `cmd-502-${i}`,
      );
      if (translated.result.body.indeterminate !== true) missingIndeterminate += 1;
      if (translated.invalidateSnapshots !== true) skippedInvalidate += 1;
      expect(translated.result.status).toBe(502);
      expect(translated.result.body).toMatchObject({
        ok: false,
        local_direct: true,
        indeterminate: true,
        error: 'command_outcome_unknown',
        commandId: `cmd-502-${i}`,
      });
      expect(translated.invalidateRunnerStatus).toBe(false);
    }

    expect(missingIndeterminate).toBe(0);
    expect(skippedInvalidate).toBe(0);

    // Behavioral cache invalidation check on LocalOsmatRunnerDirectClient.executeCommandDirect
    let snapshotReads = 0;
    const mockDaemon = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/csrf') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ csrf_token: 'tok-502' }));
        return;
      }
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-502', workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotReads += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: snapshotReads,
          sessions: [{ hub_session_id: 'hub-502', execution_state: snapshotReads === 1 ? 'idle' : 'running' }],
          pending_approvals: [],
          pending_questions: [],
        }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [] } }));
        return;
      }
      if (url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { agents: {} } }));
        return;
      }
      if (url.pathname === '/api/execute') {
        res.writeHead(502, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'bad_gateway' }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockDaemon);
    await new Promise<void>((done) => mockDaemon.listen(0, '127.0.0.1', () => done()));
    const daemonPort = (mockDaemon.address() as AddressInfo).port;

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: daemonPort,
          deviceId: null,
          deviceName: 'Local PC',
          hostGeneration: 'gen-502',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {
        getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
        listSessionSummaries: () => [],
        getActiveRun: () => undefined,
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    // Warm both live & light caches
    const beforeSnap = await client.fetchLiveSnapshot();
    expect(beforeSnap?.cursor).toBe(1);
    expect(snapshotReads).toBe(1);

    // Execute command -> daemon returns HTTP 502
    const execRes = await client.executeCommandDirect(LOCAL_UNBOUND_RUNNER_ID, {
      client_cmd_id: 'cmd-live-502',
      hub_session_id: 'hub-502',
      command: { action: 'send_message', text: 'hello' },
    });
    expect(execRes.handled).toBe(true);
    expect(execRes.status).toBe(502);
    expect(execRes.body).toMatchObject({
      ok: false,
      local_direct: true,
      indeterminate: true,
      error: 'command_outcome_unknown',
      commandId: 'cmd-live-502',
    });

    // Immediate post-failure reconciliation must NOT return the stale cached snapshot (cursor=1)
    const afterSnap = await client.fetchLiveSnapshot();
    expect(snapshotReads).toBe(2);
    expect(afterSnap?.cursor).toBe(2);
  });
});
