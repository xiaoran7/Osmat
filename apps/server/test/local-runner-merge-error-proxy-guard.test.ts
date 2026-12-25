/**
 * Regression tests for local-direct occupancy merge freshness, error translation
 * (`command_timeout` -> 504 indeterminate, pre-delivery transient errors -> 503),
 * and synthetic `local-osmat-runner` Cloud proxy guard in `routes-agenthub-v3`.
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient, LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';
import {
  isSyntheticLocalRunnerId,
  syntheticRunnerUnavailableResult,
  translateLocalExecuteResponse,
} from '../src/local-runner-protocol.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('mergeDedupedRemoteSessions desktop_active freshness', () => {
  it('clears stale Cloud desktop_active: true when a strictly newer local released binding omits desktop_active (0/20 leaks)', () => {
    let leaks = 0;
    for (let i = 0; i < 20; i++) {
      const pid = `01950000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const hid = `hub-codex-release-${i}`;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'dev_1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          online: true,
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000 + i,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            desktop_active: true,
            control_connected: false,
            execution_state: 'running',
            last_activity_at_ms: 1_700_000_010_000 + i,
          },
        }],
        'dev_1',
        'gen-2',
        [{
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          control_connected: false,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_020_000 + i,
        }],
        new Map(),
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      expect(row.hub_session_id).toBe(hid);
      expect(binding.provider_session_id).toBe(pid);
      expect(row.control_connected).toBe(false);
      expect(row.desktop_active).toBe(false);
      expect(binding.desktop_active).toBe(false);
      if (row.desktop_active === true || binding.desktop_active === true) {
        leaks += 1;
      }
    }
    expect(leaks).toBe(0);
  });

  it('preserves Cloud desktop_active: true when local binding is stale, equal timestamp, or Cloud timestamp is missing, and respects explicit local desktop_active: true', () => {
    const cloudBase = (hid: string, pid: string, ts?: number) => ({
      runner_id: 'dev_1',
      hub_session_id: hid,
      provider_session_id: pid,
      provider: 'codex',
      online: true,
      desktop_active: true,
      control_connected: false,
      execution_state: 'running',
      ...(ts !== undefined ? { last_activity_at_ms: ts } : {}),
      binding: {
        hub_session_id: hid,
        provider_session_id: pid,
        desktop_active: true,
        control_connected: false,
        execution_state: 'running',
        ...(ts !== undefined ? { last_activity_at_ms: ts } : {}),
      },
    });

    // 1. Stale local binding (older timestamp than Cloud)
    const stale = mergeDedupedRemoteSessions(
      [cloudBase('hub-stale', 'pid-stale', 20_000)],
      'dev_1',
      'gen-2',
      [{ hub_session_id: 'hub-stale', provider_session_id: 'pid-stale', control_connected: false, last_activity_at_ms: 10_000 }],
      new Map(),
    );
    expect(stale[0]?.desktop_active).toBe(true);
    expect((stale[0]?.binding as Record<string, unknown>)?.desktop_active).toBe(true);

    // 2. Equal timestamp (does not prove local is strictly newer)
    const equal = mergeDedupedRemoteSessions(
      [cloudBase('hub-eq', 'pid-eq', 20_000)],
      'dev_1',
      'gen-2',
      [{ hub_session_id: 'hub-eq', provider_session_id: 'pid-eq', control_connected: false, last_activity_at_ms: 20_000 }],
      new Map(),
    );
    expect(equal[0]?.desktop_active).toBe(true);
    expect((equal[0]?.binding as Record<string, unknown>)?.desktop_active).toBe(true);

    // 3. Missing Cloud timestamp (prevActivityMs === 0)
    const missingCloudTs = mergeDedupedRemoteSessions(
      [cloudBase('hub-nots', 'pid-nots')],
      'dev_1',
      'gen-2',
      [{ hub_session_id: 'hub-nots', provider_session_id: 'pid-nots', control_connected: false, last_activity_at_ms: 20_000 }],
      new Map(),
    );
    expect(missingCloudTs[0]?.desktop_active).toBe(true);
    expect((missingCloudTs[0]?.binding as Record<string, unknown>)?.desktop_active).toBe(true);

    // 4. Newer local binding explicitly reports desktop_active: true
    const explicitLocalTrue = mergeDedupedRemoteSessions(
      [cloudBase('hub-explicit', 'pid-explicit', 10_000)],
      'dev_1',
      'gen-2',
      [{
        hub_session_id: 'hub-explicit',
        provider_session_id: 'pid-explicit',
        control_connected: false,
        desktop_active: true,
        last_activity_at_ms: 20_000,
      }],
      new Map(),
    );
    expect(explicitLocalTrue[0]?.desktop_active).toBe(true);
    expect((explicitLocalTrue[0]?.binding as Record<string, unknown>)?.desktop_active).toBe(true);
  });
});

describe('translateLocalExecuteResponse error classification and synthetic runner helpers', () => {
  it('maps command_timeout to HTTP 504 indeterminate with commandId and snapshot invalidation', () => {
    const withCmd = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'error', result: { code: 'command_timeout' } } },
      'runner_1',
      'hub_1',
      'cmd_timeout_1',
    );
    expect(withCmd.result).toEqual({
      handled: true,
      status: 504,
      body: {
        ok: false,
        local_direct: true,
        indeterminate: true,
        error: 'command_timeout',
        message: 'command_timeout',
        commandId: 'cmd_timeout_1',
      },
    });
    expect(withCmd.invalidateRunnerStatus).toBe(false);
    expect(withCmd.invalidateSnapshots).toBe(true);

    const withoutCmd = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'error', result: { code: 'command_timeout' } } },
      'runner_1',
      'hub_1',
    );
    expect(withoutCmd.result.status).toBe(504);
    expect(withoutCmd.result.body.ok).toBe(false);
    expect(withoutCmd.result.body.indeterminate).toBe(true);
    expect('commandId' in withoutCmd.result.body).toBe(false);
  });

  it('maps pre-delivery local runner error codes to HTTP 503 with pre_delivery: true and status/snapshot invalidation', () => {
    for (const code of [
      'daemon_starting',
      'host_queue_timeout',
      'host_not_running',
      'runner_not_running',
      'local_runner_unavailable',
    ]) {
      const translated = translateLocalExecuteResponse(
        { ok: true, status: 200, json: { type: 'error', result: { code } } },
        'runner_1',
        'hub_1',
        'cmd_transient',
      );
      expect(translated.result).toEqual({
        handled: true,
        status: 503,
        body: { ok: false, local_direct: true, pre_delivery: true, error: code, message: code },
      });
      expect(translated.invalidateRunnerStatus).toBe(true);
      expect(translated.invalidateSnapshots).toBe(true);
    }
  });

  it('recognizes LOCAL_UNBOUND_RUNNER_ID and builds HTTP 503 runner_offline result', () => {
    expect(isSyntheticLocalRunnerId(LOCAL_UNBOUND_RUNNER_ID)).toBe(true);
    expect(isSyntheticLocalRunnerId(` ${LOCAL_UNBOUND_RUNNER_ID} `)).toBe(true);
    expect(isSyntheticLocalRunnerId('dev_real_123')).toBe(false);
    expect(isSyntheticLocalRunnerId(undefined)).toBe(false);
    expect(syntheticRunnerUnavailableResult()).toEqual({
      handled: true,
      status: 503,
      body: { ok: false, local_direct: true, error: 'runner_offline' },
    });
  });
});

describe('routes-agenthub-v3 synthetic local-osmat-runner proxy guard', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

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
        if (!handled) {
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        }
      });
    });
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    return (srv.address() as AddressInfo).port;
  }

  it('never proxies local-osmat-runner to Cloud Gateway during runner restarts or when localDirect is absent', async () => {
    let proxyCalls = 0;
    const offlineLocalDirect = new LocalOsmatRunnerDirectClient({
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

    const makeCtx = (localRunnerDirect?: LocalOsmatRunnerDirectClient) => ({
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, hasAuth: false, baseUrl: 'https://cloud.example', authFingerprint: '' }),
        proxyJson: async () => {
          proxyCalls += 1;
          return { ok: false, status: 404, body: { ok: false, error: 'runner_not_found' } };
        },
      },
      runnerSidecar: {
        hasConfirmedBindingFor: () => ({ bound: false, deviceId: null, boundGateway: null, routes: [] }),
      },
      ...(localRunnerDirect ? { localRunnerDirect } : {}),
      productStore: {
        getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      },
    }) as unknown as AgentHubRouteContext;

    for (const localDirect of [offlineLocalDirect, undefined]) {
      const port = await startRouteServer(makeCtx(localDirect));
      const checks: Array<{ method: string; path: string; body?: string }> = [
        {
          method: 'POST',
          path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/commands`,
          body: JSON.stringify({ client_cmd_id: 'c1', hub_session_id: 'h1', command: { action: 'connect', workspace_path: '/tmp/ws' } }),
        },
        { method: 'GET', path: `/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/hello` },
        { method: 'GET', path: `/v3/remote/sessions/${LOCAL_UNBOUND_RUNNER_ID}/h1` },
        { method: 'GET', path: `/v3/remote/events?runner=${LOCAL_UNBOUND_RUNNER_ID}&hub=h1&after=0` },
      ];
      for (const check of checks) {
        const resp = await fetch(`http://127.0.0.1:${port}${check.path}`, {
          method: check.method,
          headers: check.body ? JSON_HEADERS : undefined,
          body: check.body,
        });
        expect(resp.status).toBe(503);
        expect(await resp.json()).toEqual({ ok: false, local_direct: true, error: 'runner_offline' });
      }
    }
    expect(proxyCalls).toBe(0);
  });

  it('serves live local-osmat-runner /hello and empty /events directly without calling agentHubClient.proxyJson', async () => {
    let proxyCalls = 0;
    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-local-9', workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: 7, sessions: [], pending_approvals: [], pending_questions: [] }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [{ id: 'codex', available: true }] } }));
        return;
      }
      if (url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { agents: {} } }));
        return;
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: 7, events: [] }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const runnerPort = (mockRunner.address() as AddressInfo).port;

    const productStore = {
      getSettings: () => ({ defaultModelId: '', upstreamBaseUrl: '', upstreamApiKey: '' }),
      listSessionSummaries: () => [],
      getActiveRun: () => undefined,
    };
    const localDirect = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: runnerPort,
          deviceId: null,
          deviceName: 'Unbound Local PC',
          hostGeneration: 'gen-local-9',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: productStore as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const routeCtx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, hasAuth: false, baseUrl: 'https://cloud.example', authFingerprint: '' }),
        proxyJson: async () => {
          proxyCalls += 1;
          return { ok: false, status: 404, body: { ok: false, error: 'runner_not_found' } };
        },
      },
      runnerSidecar: {
        hasConfirmedBindingFor: () => ({ bound: false, deviceId: null, boundGateway: null, routes: [] }),
      },
      localRunnerDirect: localDirect,
      productStore,
    } as unknown as AgentHubRouteContext;

    const apiPort = await startRouteServer(routeCtx);

    const helloResp = await fetch(`http://127.0.0.1:${apiPort}/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/hello`);
    expect(helloResp.status).toBe(200);
    const helloBody = (await helloResp.json()) as Record<string, unknown>;
    expect(helloBody.ok).toBe(true);
    expect(helloBody.local_direct).toBe(true);
    expect(helloBody.runner_id).toBe(LOCAL_UNBOUND_RUNNER_ID);

    const eventsResp = await fetch(`http://127.0.0.1:${apiPort}/v3/remote/events?runner=${LOCAL_UNBOUND_RUNNER_ID}&hub=hub-1&after=0`);
    expect(eventsResp.status).toBe(200);
    const eventsBody = (await eventsResp.json()) as Record<string, unknown>;
    expect(eventsBody.ok).toBe(true);
    expect(eventsBody.local_direct).toBe(true);
    expect(eventsBody.events).toEqual([]);

    expect(proxyCalls).toBe(0);
  });
});
