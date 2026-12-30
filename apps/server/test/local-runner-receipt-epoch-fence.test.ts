/**
 * Regression tests for local receipt buffer `clearEpoch` fencing, retryable error non-poisoning,
 * and account-switch / client-disconnect `AbortSignal` forwarding (`local-runner-receipt-epoch-fence.test.ts`).
 * Author: Tanner
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { fetchLocalEventsPaginated } from '../src/local-runner-events-pagination.js';
import {
  finalizeLocalExecuteResult,
  LocalCommandReceiptBuffer,
  readSessionDirect,
  recordTranslatedLocalExecuteReceipt,
  type LocalApiRequester,
} from '../src/local-runner-readback.js';
import { reconcilePendingLocalReceipts } from '../src/local-runner-receipt-reconcile.js';
import type { ProductStore } from '../src/product-store.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import type { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';

const CSRF_TOKEN = 'abcdef0123456789abcdef0123456789';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

function makeDirectClient(port: number, runnerId = 'runner-local-1', hostGeneration = 'gen-1') {
  let currentGen = hostGeneration;
  const sidecar = {
    getStatus: vi.fn(async () => ({
      running: true,
      port,
      deviceId: runnerId,
      deviceName: 'Local Test PC',
      hostGeneration: currentGen,
      pid: 1234,
    })),
    getCandidateLocalWebTokens: () => ['test-local-token'],
    invalidateStatusCache: vi.fn(),
    hasConfirmedBindingFor: () => ({ bound: true, deviceId: runnerId, boundGateway: 'https://hub.example', routes: [] }),
  } as unknown as AgentHubRunnerSidecarManager;

  const productStore = {
    listSessions: () => [],
    getSettings: () => ({ defaultModelId: 'gpt-5', upstreamBaseUrl: '', upstreamApiKey: '' }),
  } as unknown as ProductStore;

  const client = new LocalOsmatRunnerDirectClient({ runnerSidecar: sidecar, productStore });
  return {
    client,
    sidecar,
    setGeneration: (gen: string) => { currentGen = gen; },
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('LocalCommandReceiptBuffer retryable errors & clearEpoch fencing', () => {
  it('skips recording terminal rejected for retryable 503 pre_delivery and 409 host_generation_mismatch so retries with same client_cmd_id record accepted', () => {
    const retryableCases = [
      {
        name: '503 daemon_starting pre_delivery',
        res: { ok: true, status: 200, json: { type: 'error', result: { code: 'daemon_starting' } } },
        expectedStatus: 503,
      },
      {
        name: '503 host_queue_full pre_delivery',
        res: { ok: true, status: 200, json: { type: 'error', result: { code: 'host_queue_full' } } },
        expectedStatus: 503,
      },
      {
        name: '409 host_generation_mismatch error envelope',
        res: { ok: true, status: 200, json: { type: 'error', result: { code: 'host_generation_mismatch' } } },
        expectedStatus: 409,
      },
      {
        name: '409 host_generation_mismatch rejected receipt',
        res: {
          ok: true,
          status: 200,
          json: { result: { status: 'rejected', code: 'host_generation_mismatch', client_cmd_id: 'cmd-1', hub_session_id: 'hub-1' } },
        },
        expectedStatus: 409,
      },
      {
        name: '409 stale_host_generation error envelope',
        res: { ok: true, status: 200, json: { type: 'error', result: { code: 'stale_host_generation' } } },
        expectedStatus: 409,
      },
    ];

    for (const tc of retryableCases) {
      const buffer = new LocalCommandReceiptBuffer();
      const cmdId = `cmd-${tc.name.replace(/\s+/g, '-')}`;
      const first = finalizeLocalExecuteResult({
        res: tc.res,
        localId: 'runner-1',
        hubSessionId: 'hub-1',
        clientCmdId: cmdId,
        expectedClearEpoch: buffer.getClearEpoch(),
        buffer,
      });
      expect(first.result.status).toBe(tc.expectedStatus);
      expect(first.result.body.ok).toBe(false);
      expect(buffer.get('runner-1', cmdId)).toBeNull();

      // Retry with the exact same client_cmd_id succeeds and records accepted cleanly.
      const retry = finalizeLocalExecuteResult({
        res: {
          ok: true,
          status: 200,
          json: { result: { client_cmd_id: cmdId, hub_session_id: 'hub-1', status: 'accepted' } },
        },
        localId: 'runner-1',
        hubSessionId: 'hub-1',
        clientCmdId: cmdId,
        expectedClearEpoch: buffer.getClearEpoch(),
        buffer,
      });
      expect(retry.result.status).toBe(200);
      expect(retry.result.body.ok).toBe(true);
      expect(buffer.get('runner-1', cmdId)?.status).toBe('accepted');
    }
  });

  it('preserves indeterminate (ok: false, indeterminate: true) and genuine terminal 400 rejections', () => {
    const buffer = new LocalCommandReceiptBuffer();

    const indeterminateRes = finalizeLocalExecuteResult({
      res: { ok: false, status: 503, json: { error: 'upstream_503_no_pre_delivery' } },
      localId: 'runner-1',
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-indet',
      anchorCursor: 42,
      expectedClearEpoch: buffer.getClearEpoch(),
      buffer,
    });
    expect(indeterminateRes.result.body.ok).toBe(false);
    expect(indeterminateRes.result.body.indeterminate).toBe(true);
    expect(buffer.get('runner-1', 'cmd-indet')?.status).toBe('indeterminate');
    expect(buffer.get('runner-1', 'cmd-indet')?.anchor_cursor).toBe(42);

    const terminal400 = finalizeLocalExecuteResult({
      res: { ok: false, status: 400, json: { error: 'invalid_payload', message: 'Bad command' } },
      localId: 'runner-1',
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-400',
      expectedClearEpoch: buffer.getClearEpoch(),
      buffer,
    });
    expect(terminal400.result.status).toBe(400);
    expect(terminal400.result.body.ok).toBe(false);
    expect(buffer.get('runner-1', 'cmd-400')?.status).toBe('rejected');

    // Genuine terminal 400 rejection remains terminal rank-3 and cannot be overwritten by accepted.
    recordTranslatedLocalExecuteReceipt({
      buffer,
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-400',
      result: { handled: true, status: 200, body: { ok: true, receipt: { status: 'accepted' } } },
    });
    expect(buffer.get('runner-1', 'cmd-400')?.status).toBe('rejected');
  });

  it('drops buffer.record and ingestRawEventReceipts silently when expectedClearEpoch does not match clearEpoch', () => {
    const buffer = new LocalCommandReceiptBuffer();
    const epoch0 = buffer.getClearEpoch();
    buffer.clear();
    expect(buffer.getClearEpoch()).toBe(epoch0 + 1);

    const wrote = buffer.record(
      { client_cmd_id: 'cmd-stale', hub_session_id: 'hub-a', runner_id: 'runner-1', status: 'accepted' },
      epoch0,
    );
    expect(wrote).toBe(false);
    expect(buffer.get('runner-1', 'cmd-stale')).toBeNull();

    const ingested = buffer.ingestRawEventReceipts(
      'runner-1',
      [{ cursor: 10, payload: { type: 'receipt', receipt: { client_cmd_id: 'cmd-stale-ev', hub_session_id: 'hub-a', status: 'succeeded' } } }],
      'hub-a',
      epoch0,
    );
    expect(ingested).toBe(0);
    expect(buffer.get('runner-1', 'cmd-stale-ev')).toBeNull();
  });

  it('does not fall through to a new cloud account while checking whether a command is local', async () => {
    const { client } = makeDirectClient(1);
    const pending = client.executeCommandDirect('other-runner', {
      client_cmd_id: 'old-account',
      command: { action: 'resolve_approval' },
    });
    client.invalidateAccountCaches();
    expect(await pending).toMatchObject({ handled: true, status: 499, body: { pre_send_abort: true } });
  });

  it('drops post-clear() writeback for in-flight executeCommandDirect', async () => {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();

    const port = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        req.resume();
        req.on('end', () => {
          started.resolve();
          void gate.promise.then(() => {
            if (!res.writableEnded) {
              res.writeHead(200, JSON_HEADERS);
              res.end(JSON.stringify({ result: { client_cmd_id: 'cmd-old-acct', hub_session_id: 'hub-old', status: 'accepted' } }));
            }
          });
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'snapshot', result: { cursor: 5, sessions: [{ hub_session_id: 'hub-old', execution_state: 'idle' }] } }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const { client } = makeDirectClient(port, 'runner-exec-fence');
    const execPromise = client.executeCommandDirect('runner-exec-fence', {
      client_cmd_id: 'cmd-old-acct',
      hub_session_id: 'hub-old',
      command: { action: 'approve' },
    });
    await started.promise;

    // Trigger runner status invalidation (clears receiptBuffer -> increments clearEpoch without aborting HTTP).
    client.invalidateRunnerStatusCache();
    gate.resolve();
    await execPromise;

    const detail = await client.fetchLocalSessionDetailFallback('runner-exec-fence', 'hub-old');
    expect(detail.status).toBe(200);
    expect(detail.body.commands).toEqual([]);
  });

  it('drops post-clear() writeback for in-flight readSessionDirect', async () => {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();
    const receiptBuffer = new LocalCommandReceiptBuffer();

    const requestLocalApi: LocalApiRequester = async (_port, _method, path) => {
      if (path.startsWith('/api/events')) {
        started.resolve();
        await gate.promise;
        return {
          ok: true,
          status: 200,
          json: {
            type: 'events',
            result: {
              cursor: 20,
              has_more: false,
              events: [
                {
                  cursor: 20,
                  payload: {
                    type: 'receipt',
                    receipt: { client_cmd_id: 'cmd-read-stale', hub_session_id: 'hub-read', status: 'succeeded' },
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
        json: { type: 'snapshot', result: { cursor: 20, sessions: [{ hub_session_id: 'hub-read', execution_state: 'idle' }] } },
      };
    };

    const readPromise = readSessionDirect({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-read',
      hubSessionId: 'hub-read',
      after: 0,
    });
    await started.promise;
    receiptBuffer.clear();
    gate.resolve();
    await readPromise;

    expect(receiptBuffer.get('runner-read', 'cmd-read-stale')).toBeNull();
  });

  it('drops post-clear() writeback for in-flight fetchLocalEventsPaginated / fetchLocalEventsFallback', async () => {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();
    const receiptBuffer = new LocalCommandReceiptBuffer();

    const requestLocalApi: LocalApiRequester = async () => {
      started.resolve();
      await gate.promise;
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: {
            cursor: 30,
            has_more: false,
            events: [
              {
                cursor: 30,
                payload: {
                  type: 'receipt',
                  receipt: { client_cmd_id: 'cmd-events-stale', hub_session_id: 'hub-ev', status: 'succeeded' },
                },
              },
            ],
          },
        },
      };
    };

    const eventsPromise = fetchLocalEventsPaginated({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      localId: 'runner-ev',
      afterCursor: 0,
      limit: 50,
      hubSessionId: 'hub-ev',
    });
    await started.promise;
    receiptBuffer.clear();
    gate.resolve();
    await eventsPromise;

    expect(receiptBuffer.get('runner-ev', 'cmd-events-stale')).toBeNull();
  });

  it('drops post-clear() writeback for in-flight reconcilePendingLocalReceipts', async () => {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();
    const receiptBuffer = new LocalCommandReceiptBuffer();

    receiptBuffer.record({
      client_cmd_id: 'cmd-rec-stale',
      hub_session_id: 'hub-rec',
      runner_id: 'runner-rec',
      status: 'indeterminate',
      anchor_cursor: 10,
    });

    const requestLocalApi: LocalApiRequester = async () => {
      started.resolve();
      await gate.promise;
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: {
            cursor: 15,
            has_more: false,
            events: [
              {
                cursor: 15,
                payload: {
                  type: 'receipt',
                  receipt: { client_cmd_id: 'cmd-rec-stale', hub_session_id: 'hub-rec', status: 'succeeded' },
                },
              },
            ],
          },
        },
      };
    };

    const recPromise = reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-rec',
      hubSessionId: 'hub-rec',
      lightCursor: 15,
    });
    await started.promise;
    receiptBuffer.clear();
    gate.resolve();
    await recPromise;

    expect(receiptBuffer.get('runner-rec', 'cmd-rec-stale')).toBeNull();
  });

  it('aborts in-flight POST /v3/remote/runners/:id/commands on account switch (invalidateAccountCaches) with zero stale receipts', async () => {
    const executeStarted = createDeferred<void>();
    const upstreamAborted = createDeferred<void>();
    const releaseUpstream = createDeferred<void>();

    const runnerPort = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        req.resume();
        req.on('end', () => {
          executeStarted.resolve();
          req.on('close', () => upstreamAborted.resolve());
          void releaseUpstream.promise.then(() => {
            if (!res.writableEnded) {
              res.writeHead(200, JSON_HEADERS);
              res.end(JSON.stringify({ result: { client_cmd_id: 'cmd-acct-switch', hub_session_id: 'hub-a', status: 'accepted' } }));
            }
          });
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'snapshot', result: { cursor: 12, sessions: [{ hub_session_id: 'hub-a', execution_state: 'idle' }] } }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const { client, sidecar } = makeDirectClient(runnerPort, 'runner-switch-1');
    const ctx: AgentHubRouteContext = {
      workspaceBrowser: { listWorkspaces: async () => [], resolveRegisteredWorkspacePath: () => null } as unknown as RegisteredWorkspaceBrowser,
      agentHubClient: {
        getStatusSummary: () => ({ configured: true, baseUrl: 'https://hub.example', hasAuth: true, authFingerprint: 'fp-1' }),
        logout: vi.fn(),
        proxyJson: vi.fn(),
      } as unknown as AgentHubGatewayClient,
      runnerSidecar: sidecar,
      localRunnerDirect: client,
      productStore: { getSettings: () => ({ defaultModelId: 'gpt-5', upstreamBaseUrl: '', upstreamApiKey: '' }) } as unknown as ProductStore,
    };

    const routePort = await startServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, ctx).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ error: 'not_found' }));
        }
      });
    });

    const cmdReqPromise = fetch(`http://127.0.0.1:${routePort}/v3/remote/runners/runner-switch-1/commands`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        client_cmd_id: 'cmd-acct-switch',
        hub_session_id: 'hub-a',
        command: { action: 'approve', request_id: 'req-1' },
      }),
    });

    await executeStarted.promise;

    // Trigger account switch via /v1/agenthub/logout (which calls localRunnerDirect.invalidateAccountCaches()).
    const logoutRes = await fetch(`http://127.0.0.1:${routePort}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes.status).toBe(200);

    await upstreamAborted.promise;
    const cmdResp = await cmdReqPromise;
    expect(cmdResp.status).toBe(499);
    const cmdBody = (await cmdResp.json()) as Record<string, unknown>;
    expect(cmdBody.ok).toBe(false);

    // Even if upstream finishes later, the post-switch account buffer must contain zero stale receipts.
    releaseUpstream.resolve();
    const detail = await client.fetchLocalSessionDetailFallback('runner-switch-1', 'hub-a');
    expect(detail.status).toBe(200);
    expect(detail.body.commands).toEqual([]);
  });

  it('forwards client disconnect AbortSignal from routes-agenthub-v3 into executeCommandDirect', async () => {
    const executeStarted = createDeferred<void>();
    let observedSignal: AbortSignal | undefined;

    const fakeLocalDirect = {
      executeCommandDirect: vi.fn(async (_runnerId: string, _body: Record<string, unknown>, signal?: AbortSignal) => {
        observedSignal = signal;
        executeStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { handled: true, status: 499, body: { ok: false, error: 'CLIENT_ABORTED' } };
      }),
    } as unknown as LocalOsmatRunnerDirectClient;

    const ctx: AgentHubRouteContext = {
      workspaceBrowser: { listWorkspaces: async () => [], resolveRegisteredWorkspacePath: () => null } as unknown as RegisteredWorkspaceBrowser,
      agentHubClient: {
        getStatusSummary: () => ({ configured: false, baseUrl: '', hasAuth: false, authFingerprint: '' }),
        proxyJson: vi.fn(),
      } as unknown as AgentHubGatewayClient,
      runnerSidecar: {} as unknown as AgentHubRunnerSidecarManager,
      localRunnerDirect: fakeLocalDirect,
      productStore: { getSettings: () => ({ defaultModelId: 'gpt-5', upstreamBaseUrl: '', upstreamApiKey: '' }) } as unknown as ProductStore,
    };

    const routePort = await startServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, ctx);
    });

    const clientController = new AbortController();
    const reqPromise = fetch(`http://127.0.0.1:${routePort}/v3/remote/runners/runner-abort-1/commands`, {
      method: 'POST',
      headers: JSON_HEADERS,
      signal: clientController.signal,
      body: JSON.stringify({ client_cmd_id: 'cmd-abort-1', hub_session_id: 'hub-1', command: { action: 'send' } }),
    }).catch(() => null);

    await executeStarted.promise;
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    clientController.abort();
    await reqPromise;
    await vi.waitFor(() => {
      expect(observedSignal?.aborted).toBe(true);
    });
  });
});
