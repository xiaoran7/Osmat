/**
 * Regression tests for local-first runner bypass in `resolveOnlineRunnerTarget`
 * (`dispatch_session` / `cancel_session`) and 2.5s bounded cloud failover in `CrossDeviceBridge.listPeers`.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { CrossDeviceBridge, type LocalPhoneExecutorAdapter } from '../src/cross-device-bridge.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { REMOTE_WORKSPACE_ID_RE } from '../src/local-runner-merge.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = 'test-csrf-token-0123456789abcdef';

describe('local-first runner bypass and 2.5s bounded cloud failover', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  async function startMockRunner(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<number> {
    const srv = createServer(handler);
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    return (srv.address() as AddressInfo).port;
  }

  function makeLocalClient(port: number, runnerId: string, hostGeneration = 'gen-local-1'): LocalOsmatRunnerDirectClient {
    return new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port,
          deviceId: runnerId,
          deviceName: 'Local Dev PC',
          hostGeneration,
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
  }

  it('bypasses cloud proxyJson for local dispatch_session (resolving workspacePath label to ws-* ID) and cancel_session', async () => {
    const localRunnerId = 'runner-local-bypass';
    const workspacePath = 'D:/Work/osmat-project';
    const executedCommands: Array<Record<string, unknown>> = [];
    const cloudCalls: Array<{ method: string; path: string; opts: unknown }> = [];

    const port = await startMockRunner((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: {
            host_generation: 'gen-local-1',
            workspaces: [workspacePath],
            remote_enabled: true,
            remote_connected: false,
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 77,
            sessions: [{ hub_session_id: 'hub-local-1', agent: 'codex', execution_state: 'running' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'discovery',
          result: {
            candidates: [],
            available_agents: [{ id: 'claude_code', available: true }, { id: 'codex', available: true }],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          executedCommands.push(body);
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'receipt',
            result: { status: 'accepted', client_cmd_id: body.client_cmd_id },
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const localDirect = makeLocalClient(port, localRunnerId);
    const mockAgentHub = {
      proxyJson: async (method: string, path: string, _body?: unknown, opts?: unknown) => {
        cloudCalls.push({ method, path, opts });
        throw new Error('Cloud gateway should not be called for local runner dispatch/cancel');
      },
    } as unknown as AgentHubGatewayClient;

    const dispatchRes = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: localDirect,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: {
        runnerId: localRunnerId,
        action: 'dispatch_session',
        workspacePath: 'd:\\work\\osmat-project\\',
        prompt: 'run local check',
      },
    });
    expect(dispatchRes.ok).toBe(true);
    expect(cloudCalls).toEqual([]);
    const dispatchData = dispatchRes.data as Record<string, unknown>;
    expect(dispatchData.local).toBe(true);
    expect(dispatchData.cursor).toBe(77);
    expect(typeof dispatchData.workspaceId).toBe('string');
    expect(REMOTE_WORKSPACE_ID_RE.test(String(dispatchData.workspaceId))).toBe(true);
    expect(executedCommands[0]).toMatchObject({
      host_generation: 'gen-local-1',
      command: {
        action: 'connect',
        mode: 'create',
        workspace_path: dispatchData.workspaceId,
        agent_type: 'claude_code',
        initial_prompt: { text: 'run local check' },
      },
    });

    const cancelRes = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: localDirect,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: {
        runnerId: localRunnerId,
        action: 'cancel_session',
        hubSessionId: 'hub-local-1',
      },
    });
    expect(cancelRes.ok).toBe(true);
    expect(cloudCalls).toEqual([]);
    expect(cancelRes.data).toMatchObject({
      runnerId: localRunnerId,
      hubSessionId: 'hub-local-1',
      cursor: 77,
      status: 'accepted',
      local: true,
    });
    expect(executedCommands[1]).toMatchObject({
      hub_session_id: 'hub-local-1',
      host_generation: 'gen-local-1',
      command: { action: 'interrupt' },
    });
  });

  it('falls back to cloud GET /v3/remote/sessions with default options when targeting a remote runner', async () => {
    const cloudCalls: Array<{ method: string; path: string; opts?: Record<string, unknown> }> = [];
    const mockLocalDirect = {
      matchesLocalRunnerId: async (id: string) => id === 'runner-local-1',
      enrichRemoteSessionsResponse: async (status: number, body: Record<string, unknown>) => ({ status, body }),
      executeCommandDirect: async () => ({ handled: false, status: 404, body: {} }),
    } as unknown as LocalOsmatRunnerDirectClient;

    const mockAgentHub = {
      proxyJson: async (method: string, path: string, body?: Record<string, unknown>, opts?: Record<string, unknown>) => {
        cloudCalls.push({ method, path, opts });
        if (method === 'GET' && path === '/v3/remote/sessions') {
          return {
            ok: true,
            status: 200,
            body: {
              cursor: 21,
              runners: [
                {
                  runner_id: 'runner-remote-9',
                  online: true,
                  hello: {
                    device_name: 'Remote Workstation',
                    host_generation: 'gen-remote-9',
                    workspaces: ['ws-remote-0123456789abcdef'],
                    workspace_labels: { 'ws-remote-0123456789abcdef': '/srv/repo' },
                    available_agents: [{ id: 'codex', available: true }],
                  },
                },
              ],
            },
          };
        }
        if (method === 'POST' && path === '/v3/remote/runners/runner-remote-9/commands') {
          return {
            ok: true,
            status: 202,
            body: { status: 'queued', client_cmd_id: body?.client_cmd_id },
          };
        }
        return { ok: false, status: 404, body: {} };
      },
    } as unknown as AgentHubGatewayClient;

    const res = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: mockLocalDirect,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: {
        runnerId: 'runner-remote-9',
        action: 'dispatch_session',
        workspacePath: '/srv/repo',
        prompt: 'remote build',
      },
    });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      runnerId: 'runner-remote-9',
      workspaceId: 'ws-remote-0123456789abcdef',
      cursor: 21,
      status: 'queued',
    });
    expect(cloudCalls[0]).toEqual({ method: 'GET', path: '/v3/remote/sessions', opts: {} });
    expect(cloudCalls[0]?.opts).not.toHaveProperty('timeoutMs');
    expect(cloudCalls[0]?.opts).not.toHaveProperty('maxRetries');
  });

  it('returns RUNNER_OFFLINE immediately without cloud fallback when local catalog enrichment fails or omits target, and propagates CLIENT_ABORTED', async () => {
    let cloudCalls = 0;
    const mockAgentHub = {
      proxyJson: async () => {
        cloudCalls += 1;
        return { ok: true, status: 200, body: { runners: [] } };
      },
    } as unknown as AgentHubGatewayClient;

    // 1. matchesLocalRunnerId=true but enrichRemoteSessionsResponse fails (503 {}) -> immediate RUNNER_OFFLINE, 0 cloud calls
    const offlineRes = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: {
        matchesLocalRunnerId: async () => true,
        enrichRemoteSessionsResponse: async () => ({ status: 503, body: {} }),
      } as unknown as LocalOsmatRunnerDirectClient,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: { runnerId: 'runner-local-1', action: 'cancel_session', hubSessionId: 'hub-1' },
    });
    expect(offlineRes).toMatchObject({ ok: false, code: 'RUNNER_OFFLINE' });
    expect(cloudCalls).toBe(0);

    // 2. Abort after matchesLocalRunnerId -> 499 CLIENT_ABORTED, enrichRemoteSessionsResponse never called
    const ac1 = new AbortController();
    let enrichCalls = 0;
    const abortAfterMatch = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: {
        matchesLocalRunnerId: async () => {
          ac1.abort();
          return true;
        },
        enrichRemoteSessionsResponse: async () => {
          enrichCalls += 1;
          return { status: 200, body: { runners: [] } };
        },
      } as unknown as LocalOsmatRunnerDirectClient,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: { runnerId: 'runner-local-1', action: 'cancel_session', hubSessionId: 'hub-1' },
      signal: ac1.signal,
    });
    expect(abortAfterMatch).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(enrichCalls).toBe(0);
    expect(cloudCalls).toBe(0);

    // 3. Abort after enrichRemoteSessionsResponse -> 499 CLIENT_ABORTED
    const ac2 = new AbortController();
    const abortAfterEnrich = await executePcControlAction({
      agentHubClient: mockAgentHub,
      localRunnerDirect: {
        matchesLocalRunnerId: async () => true,
        enrichRemoteSessionsResponse: async () => {
          ac2.abort();
          return {
            status: 200,
            body: {
              runners: [{ runner_id: 'runner-local-1', online: true, hello: { host_generation: 'gen-1' } }],
            },
          };
        },
      } as unknown as LocalOsmatRunnerDirectClient,
      resolveRemoteControl: async () => ({ ok: false } as never),
      input: { runnerId: 'runner-local-1', action: 'cancel_session', hubSessionId: 'hub-1' },
      signal: ac2.signal,
    });
    expect(abortAfterEnrich).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(cloudCalls).toBe(0);
  });

  it('bounds listPeers cloud requests to 2500ms / 0 retries when local runner or local ADB phone is available, caches ADB availability, and returns local devices on cloud timeout', async () => {
    const ac = new AbortController();
    const observedCalls: Array<{ path: string; opts?: Record<string, unknown> }> = [];
    const adbOptsSeen: Array<unknown> = [];
    let adbCalls = 0;

    const mockAgentHub = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: async (_method: string, path: string, _body?: unknown, opts?: Record<string, unknown>) => {
        observedCalls.push({ path, opts });
        return { ok: false, status: 504, code: 'UPSTREAM_TIMEOUT', body: { message: 'Gateway timed out.' } };
      },
    } as unknown as AgentHubGatewayClient;

    const mockLocalDirect = {
      resolveLocalRunnerId: async () => 'runner-local-1',
      enrichRemoteSessionsResponse: async () => ({
        status: 200,
        body: {
          runners: [
            {
              runner_id: 'runner-local-1',
              online: true,
              hello: {
                device_name: 'Local PC',
                host_generation: 'gen-1',
                workspaces: ['ws-local-0123456789abcdef'],
                workspace_labels: { 'ws-local-0123456789abcdef': '/work/osmat' },
                available_agents: [{ id: 'codex', available: true }],
              },
            },
          ],
        },
      }),
    } as unknown as LocalOsmatRunnerDirectClient;

    const mockPhoneAdapter: LocalPhoneExecutorAdapter = {
      isAvailable: async (opts) => {
        adbCalls += 1;
        adbOptsSeen.push(opts);
        return true;
      },
      invoke: async () => ({ ok: true }),
    };

    const bridge = new CrossDeviceBridge(mockAgentHub, undefined, mockPhoneAdapter, null, mockLocalDirect);
    const res = await bridge.listPeers({ signal: ac.signal });

    expect(res.ok).toBe(true);
    expect(res.warning).toBe('Gateway timed out.');
    expect(res.pcs).toHaveLength(1);
    expect(res.pcs[0]).toMatchObject({ id: 'runner-local-1', online: true, name: 'Local PC' });
    expect(res.phones).toHaveLength(1);
    expect(res.phones[0]).toMatchObject({ id: 'local-adb', transport: 'local-adb', online: true });

    // Both cloud calls used bounded 2500ms timeout and 0 retries with signal
    expect(observedCalls).toEqual([
      { path: '/v3/remote/sessions', opts: { timeoutMs: 2_500, maxRetries: 0, signal: ac.signal } },
      { path: '/v3/remote/mobile-nodes', opts: { timeoutMs: 2_500, maxRetries: 0, signal: ac.signal } },
    ]);
    // ADB availability checked once, receiving only { signal } (no timeoutMs / maxRetries)
    expect(adbCalls).toBe(1);
    expect(adbOptsSeen[0]).toEqual({ signal: ac.signal });

    // Also verify local ADB phone alone (no local runner) still triggers 2500ms / 0 retries
    observedCalls.length = 0;
    adbCalls = 0;
    const adbOnlyBridge = new CrossDeviceBridge(mockAgentHub, undefined, mockPhoneAdapter, null, undefined);
    const adbOnlyRes = await adbOnlyBridge.listPeers();
    expect(adbOnlyRes.ok).toBe(true);
    expect(adbOnlyRes.phones[0]?.transport).toBe('local-adb');
    expect(adbCalls).toBe(1);
    expect(observedCalls).toEqual([
      { path: '/v3/remote/sessions', opts: { timeoutMs: 2_500, maxRetries: 0 } },
      { path: '/v3/remote/mobile-nodes', opts: { timeoutMs: 2_500, maxRetries: 0 } },
    ]);
  });

  it('preserves default cloud timeout and retry behavior in listPeers when neither local runner nor local ADB phone is available', async () => {
    const observedCalls: Array<{ path: string; opts?: Record<string, unknown> }> = [];
    const mockAgentHub = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: async (_method: string, path: string, _body?: unknown, opts?: Record<string, unknown>) => {
        observedCalls.push({ path, opts });
        return { ok: true, status: 200, body: { runners: [], nodes: [] } };
      },
    } as unknown as AgentHubGatewayClient;

    const mockLocalDirect = {
      resolveLocalRunnerId: async () => null,
      enrichRemoteSessionsResponse: async (status: number, body: Record<string, unknown>) => ({ status, body }),
    } as unknown as LocalOsmatRunnerDirectClient;

    const mockPhoneAdapter: LocalPhoneExecutorAdapter = {
      isAvailable: async () => false,
      invoke: async () => ({ ok: false }),
    };

    const bridge = new CrossDeviceBridge(mockAgentHub, undefined, mockPhoneAdapter, null, mockLocalDirect);
    const res = await bridge.listPeers();
    expect(res.ok).toBe(true);
    expect(observedCalls).toEqual([
      { path: '/v3/remote/sessions', opts: {} },
      { path: '/v3/remote/mobile-nodes', opts: {} },
    ]);
    for (const call of observedCalls) {
      expect(call.opts).not.toHaveProperty('timeoutMs');
      expect(call.opts).not.toHaveProperty('maxRetries');
    }
  });
});
