/**
 * Behavioral regression tests for local-direct readback reset cache eviction,
 * synthetic `local-osmat-runner` fail-fast isolation, and local command receipt alignment.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-protocol.js';
import { LocalCommandReceiptBuffer, readSessionDirect } from '../src/local-runner-readback.js';
import { LocalReplyDeltaCache } from '../src/local-runner-reply-assembler.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = 'test-csrf-reset-receipts-0123456789';

const noopResolveRemoteControl: Parameters<typeof executePcControlAction>[0]['resolveRemoteControl'] = async () => ({
  ok: false,
  source: 'manual',
  runnerId: LOCAL_UNBOUND_RUNNER_ID,
  deviceName: '',
  deviceCode: '',
  tailnetCoordUrl: '',
  tailnetRelayUrl: '',
  publicCoordUrl: '',
  publicRelayUrl: '',
  hostRunning: false,
  requiresPin: false,
});

describe('local-direct readback reset eviction, synthetic runner ID guards, and receipt alignment', () => {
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

  function makeLocalDirectClient(port: number): LocalOsmatRunnerDirectClient {
    return new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port,
          deviceId: null,
          deviceName: 'Local-Dev-PC',
          hostGeneration: 'gen-local-reset-1',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
  }

  it('evicts pre-restart cached deltas unconditionally even when resetCursor >= cachedCursor', async () => {
    let phase: 'pre-restart' | 'reset-advanced' | 'post-restart' = 'pre-restart';
    const port = await startMockRunner((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: phase === 'pre-restart' ? 5 : 12,
            sessions: [{ hub_session_id: 'hub-reset-adv', agent: 'codex', execution_state: 'running' }],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        if (phase === 'pre-restart') {
          res.end(JSON.stringify({
            type: 'events',
            result: {
              cursor: 5,
              has_more: false,
              events: [
                {
                  cursor: 5,
                  payload: {
                    type: 'event',
                    event: {
                      kind: 'item/agentMessage/delta',
                      hub_session_id: 'hub-reset-adv',
                      params: { itemId: 'item-1', delta: 'Pre-restart ' },
                    },
                  },
                },
              ],
            },
          }));
          return;
        }
        if (phase === 'reset-advanced') {
          // New runner journal already advanced to cursor 10 (>= cached pre-restart cursor 5)
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', cursor: 10 },
          }));
          return;
        }
        res.end(JSON.stringify({
          type: 'events',
          result: {
            cursor: 12,
            has_more: false,
            events: [
              {
                cursor: 12,
                payload: {
                  type: 'event',
                  event: {
                    kind: 'item/completed',
                    hub_session_id: 'hub-reset-adv',
                    params: { item: { id: 'item-1', type: 'agentMessage', text: 'Pre-restart fresh body' } },
                  },
                },
              },
            ],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = makeLocalDirectClient(port);

    const p1 = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-adv', 0);
    expect(p1.status).toBe(200);
    expect(p1.body.replies).toEqual([{ cursor: 5, text: 'Pre-restart ', itemId: 'item-1' }]);

    phase = 'reset-advanced';
    const pReset = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-adv', 5);
    expect(pReset.status).toBe(200);
    expect(pReset.body.reset).toBe(true);
    expect(pReset.body.cursor).toBe(10);

    phase = 'post-restart';
    const pPost = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-adv', 10);
    expect(pPost.status).toBe(200);
    // Pre-restart cached delta at cursor 5 must have been evicted so post-restart reply is intact
    expect(pPost.body.replies).toEqual([{ cursor: 12, text: 'Pre-restart fresh body', itemId: 'item-1' }]);
  });

  it('retains post-reset deltas recorded on a reset page for subsequent pages without duplicating prefixes', async () => {
    const cache = new LocalReplyDeltaCache(16);
    const receiptBuffer = new LocalCommandReceiptBuffer();
    cache.recordDelta(LOCAL_UNBOUND_RUNNER_ID, 'hub-post-delta', 'item-1', 4, 'Stale ');

    // Simulate a reset page followed by a post-reset delta and a completed frame on the next page
    const resetRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return { ok: true, status: 200, json: { type: 'events', result: { status: 'snapshot_required', cursor: 8 } } };
        }
        return {
          ok: true,
          status: 200,
          json: { type: 'snapshot', result: { cursor: 8, sessions: [{ hub_session_id: 'hub-post-delta', execution_state: 'running' }] } },
        };
      },
      receiptBuffer,
      replyDeltaCache: cache,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-post-delta',
      after: 4,
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.reset).toBe(true);
    expect(cache.getPrefixAtOrBefore(LOCAL_UNBOUND_RUNNER_ID, 'hub-post-delta', 'item-1', 100)).toBe('');

    // Page 2 after reset emits a new delta at cursor 9
    const deltaRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: {
              type: 'events',
              result: {
                cursor: 9,
                has_more: true,
                events: [
                  {
                    cursor: 9,
                    payload: {
                      type: 'event',
                      event: { kind: 'item/agentMessage/delta', hub_session_id: 'hub-post-delta', params: { itemId: 'item-1', delta: 'Fresh ' } },
                    },
                  },
                ],
              },
            },
          };
        }
        return {
          ok: true,
          status: 200,
          json: { type: 'snapshot', result: { cursor: 9, sessions: [{ hub_session_id: 'hub-post-delta', execution_state: 'running' }] } },
        };
      },
      receiptBuffer,
      replyDeltaCache: cache,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-post-delta',
      after: 8,
    });
    expect(deltaRes.body.replies).toEqual([{ cursor: 9, text: 'Fresh ', itemId: 'item-1' }]);

    // Page 3 emits completed text; only the unemitted suffix must be returned
    const completedRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: {
              type: 'events',
              result: {
                cursor: 10,
                has_more: false,
                events: [
                  {
                    cursor: 10,
                    payload: {
                      type: 'event',
                      event: { kind: 'item/completed', hub_session_id: 'hub-post-delta', params: { item: { id: 'item-1', type: 'agentMessage', text: 'Fresh answer' } } },
                    },
                  },
                ],
              },
            },
          };
        }
        return {
          ok: true,
          status: 200,
          json: { type: 'snapshot', result: { cursor: 10, sessions: [{ hub_session_id: 'hub-post-delta', execution_state: 'idle' }] } },
        };
      },
      receiptBuffer,
      replyDeltaCache: cache,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-post-delta',
      after: 9,
    });
    expect(completedRes.body.replies).toEqual([{ cursor: 10, text: 'answer', itemId: 'item-1' }]);
  });

  it('fails fast with 503 runner_offline for synthetic local-osmat-runner without calling Cloud Gateway', async () => {
    const cloudCalls: Array<{ method: string; path: string }> = [];
    const cloudClient = {
      proxyJson: async (method: string, path: string) => {
        cloudCalls.push({ method, path });
        return { ok: false, status: 404, body: {} };
      },
    } as unknown as AgentHubGatewayClient;

    const expectedOffline = {
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    };
    const expectedReadSessionOffline = {
      ...expectedOffline,
      data: {
        status: 503,
        code: 'runner_offline',
        error: 'runner_offline',
        message: 'Local osmat-runner is offline.',
      },
    };

    // 1. Offline / absent localRunnerDirect across dispatch_session, cancel_session, read_session, system_status
    for (const input of [
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'dispatch_session', prompt: 'hello' },
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'cancel_session', hubSessionId: 'hub-1' },
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'read_session', hubSessionId: 'hub-1', after: 0 },
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'system_status' },
    ]) {
      const res = await executePcControlAction({
        agentHubClient: cloudClient,
        resolveRemoteControl: noopResolveRemoteControl,
        input,
      });
      expect(res).toEqual(input.action === 'read_session' ? expectedReadSessionOffline : expectedOffline);
    }

    // 2. Local runner goes offline between resolveOnlineRunnerTarget and submitRunnerCommand (handled: false)
    const flakyLocalDirect = {
      matchesLocalRunnerId: async () => true,
      enrichRemoteSessionsResponse: async () => ({
        status: 200,
        body: {
          local_cursor: 15,
          runners: [
            {
              runner_id: LOCAL_UNBOUND_RUNNER_ID,
              online: true,
              hello: {
                device_name: 'Local-PC',
                host_generation: 'gen-flaky-1',
                workspaces: ['ws-local-0123456789abcdef'],
                available_agents: [{ id: 'codex', available: true, launchable: true }],
              },
            },
          ],
        },
      }),
      executeCommandDirect: async () => ({ handled: false, status: 503, body: {} }),
      readSessionDirect: async () => ({ handled: false, status: 503, body: {} }),
    } as unknown as LocalOsmatRunnerDirectClient;

    const dispatchMidOffline = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: flakyLocalDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'dispatch_session', hubSessionId: 'hub-1', prompt: 'hi' },
    });
    expect(dispatchMidOffline).toEqual(expectedOffline);

    const readMidOffline = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: flakyLocalDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'read_session', hubSessionId: 'hub-1', after: 0 },
    });
    expect(readMidOffline).toEqual(expectedReadSessionOffline);
    expect(cloudCalls).toEqual([]);
  });

  it('preserves terminal receipt data on cancelled/failed/rejected local commands and passes through running/succeeded statuses', async () => {
    const cloudClient = {
      proxyJson: async () => {
        throw new Error('Cloud gateway should not be called');
      },
    } as unknown as AgentHubGatewayClient;

    let nextReceipt: Record<string, unknown> = { status: 'accepted' };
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
          result: { host_generation: 'gen-local-reset-1', workspaces: ['/tmp/ws'], remote_enabled: true },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'snapshot', result: { cursor: 33, sessions: [] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'discovery',
          result: { candidates: [], available_agents: [{ id: 'codex', available: true }] },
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
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'receipt',
            result: { client_cmd_id: body.client_cmd_id, hub_session_id: body.hub_session_id, ...nextReceipt },
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const localDirect = makeLocalDirectClient(port);

    // 1. Cancelled receipt preserves data (commandId, status: 'cancelled', local: true)
    nextReceipt = { status: 'cancelled', code: 'user_cancelled', message: 'Interrupted by user' };
    const cancelledRes = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: localDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'cancel_session', hubSessionId: 'hub-rec-1' },
    });
    expect(cancelledRes).toMatchObject({
      ok: false,
      code: 'user_cancelled',
      status: 400,
      message: 'Interrupted by user',
      data: {
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-rec-1',
        cursor: 33,
        status: 'cancelled',
        local: true,
      },
    });
    expect(typeof (cancelledRes.data as Record<string, unknown>).commandId).toBe('string');

    // 2. Failed receipt preserves data (commandId, status: 'failed', local: true)
    nextReceipt = { status: 'failed', code: 'agent_crashed', message: 'Worker exited' };
    const failedRes = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: localDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'dispatch_session', hubSessionId: 'hub-rec-2', prompt: 'run' },
    });
    expect(failedRes).toMatchObject({
      ok: false,
      code: 'agent_crashed',
      status: 400,
      message: 'Worker exited',
      data: {
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-rec-2',
        cursor: 33,
        status: 'failed',
        local: true,
      },
    });
    expect(typeof (failedRes.data as Record<string, unknown>).commandId).toBe('string');

    // 3. Rejected receipt preserves data and 409 status on host_generation_mismatch
    nextReceipt = { status: 'rejected', code: 'host_generation_mismatch', message: 'Runner restarted' };
    const rejectedRes = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: localDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'cancel_session', hubSessionId: 'hub-rec-3' },
    });
    expect(rejectedRes).toMatchObject({
      ok: false,
      code: 'host_generation_mismatch',
      status: 409,
      message: 'Runner restarted',
      data: {
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-rec-3',
        status: 'rejected',
        local: true,
      },
    });

    // 4. OK receipts preserve 'running', 'succeeded', and 'accepted' statuses
    for (const status of ['running', 'succeeded', 'accepted'] as const) {
      nextReceipt = { status };
      const okRes = await executePcControlAction({
        agentHubClient: cloudClient,
        localRunnerDirect: localDirect,
        resolveRemoteControl: noopResolveRemoteControl,
        input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'cancel_session', hubSessionId: `hub-${status}` },
      });
      expect(okRes).toMatchObject({
        ok: true,
        data: {
          runnerId: LOCAL_UNBOUND_RUNNER_ID,
          hubSessionId: `hub-${status}`,
          status,
          accepted: true,
          local: true,
        },
      });
      expect(typeof (okRes.data as Record<string, unknown>).commandId).toBe('string');
    }

    // 5. Indeterminate receipt stays ok: false with COMMAND_OUTCOME_UNKNOWN and status: 'indeterminate'
    nextReceipt = { status: 'indeterminate' };
    const indetRes = await executePcControlAction({
      agentHubClient: cloudClient,
      localRunnerDirect: localDirect,
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'cancel_session', hubSessionId: 'hub-indet' },
    });
    expect(indetRes).toMatchObject({
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      data: {
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-indet',
        status: 'indeterminate',
      },
    });
    expect(typeof (indetRes.data as Record<string, unknown>).commandId).toBe('string');
  });
});
