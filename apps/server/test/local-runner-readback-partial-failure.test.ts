/**
 * Regression tests for local-direct readback partial `/api/events` failures
 * and post-reset `LocalReplyDeltaCache` eviction (`local-runner-readback-partial-failure.test.ts`).
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { LOCAL_UNBOUND_RUNNER_ID, LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer, readSessionDirect } from '../src/local-runner-readback.js';
import { LocalReplyDeltaCache } from '../src/local-runner-reply-assembler.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = '0123456789abcdef0123456789abcdef';

function makeLocalDirectClient(port: number, runnerId: string | null = null): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port,
        deviceId: runnerId,
        deviceName: 'Offline-Workstation',
        hostGeneration: 'gen-local-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
  });
}

describe('Local-direct readback partial failures and post-reset delta cache eviction', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startServer(
    handler: Parameters<typeof createServer>[0],
  ): Promise<{ server: Server; port: number }> {
    const server = createServer(handler);
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, port: (server.address() as AddressInfo).port };
  }

  it('fails closed with LOCAL_RUNNER_UNAVAILABLE when /api/events returns 503/500 and /api/snapshot returns 200 with higher snapCursor', async () => {
    let eventsStatus = 503;
    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(eventsStatus, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'events_unavailable' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 500,
            sessions: [{ hub_session_id: 'hub-partial', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = makeLocalDirectClient(port);
    const dummyGateway = {} as unknown as AgentHubGatewayClient;

    for (const status of [503, 500]) {
      eventsStatus = status;
      const direct = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-partial', 100);
      expect(direct.handled).toBe(true);
      expect(direct.status).toBe(status);
      expect(direct.body).toMatchObject({
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: 'local_runner_unavailable',
      });
      expect(direct.body.cursor).toBeUndefined();

      const viaAction = await executePcControlAction({
        agentHubClient: dummyGateway,
        localRunnerDirect: client,
        resolveRemoteControl: async () => ({ ok: false, runnerId: LOCAL_UNBOUND_RUNNER_ID, message: 'unused' }),
        input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'read_session', hubSessionId: 'hub-partial', after: 100 },
      });
      expect(viaAction.ok).toBe(false);
      expect(viaAction.code).toBe('LOCAL_RUNNER_UNAVAILABLE');
      expect(viaAction.status).toBe(status);
    }
  });

  it('returns LOCAL_RUNNER_UNAVAILABLE (not CURSOR_REGRESSION) when /api/events fails and snapCursor < after', async () => {
    let eventsStatus = 503;
    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(eventsStatus, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'events_unavailable' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 20,
            sessions: [{ hub_session_id: 'hub-regress', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = makeLocalDirectClient(port);
    for (const status of [503, 500]) {
      eventsStatus = status;
      const res = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-regress', 100);
      expect(res.handled).toBe(true);
      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: 'local_runner_unavailable',
      });
    }
  });

  it('maps /api/events status 0 to 502 LOCAL_RUNNER_UNAVAILABLE while preserving 499 abort and 404 SESSION_NOT_FOUND', async () => {
    const receiptBuffer = new LocalCommandReceiptBuffer();

    const statusZeroRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) =>
        path.startsWith('/api/events')
          ? { ok: false, status: 0, json: null }
          : { ok: true, status: 200, json: { type: 'snapshot', result: { cursor: 500, sessions: [] } } },
      receiptBuffer,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-zero',
      after: 100,
    });
    expect(statusZeroRes.status).toBe(502);
    expect(statusZeroRes.body).toMatchObject({ ok: false, code: 'LOCAL_RUNNER_UNAVAILABLE' });

    const abortRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) =>
        path.startsWith('/api/events')
          ? { ok: false, status: 499, json: null }
          : { ok: true, status: 200, json: { type: 'snapshot', result: { cursor: 10, sessions: [] } } },
      receiptBuffer,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-abort',
      after: 10,
    });
    expect(abortRes.status).toBe(499);
    expect(abortRes.body).toMatchObject({ ok: false, code: 'CLIENT_ABORTED' });

    const notFoundRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) =>
        path.startsWith('/api/events')
          ? { ok: true, status: 200, json: { type: 'events', result: { cursor: 10, events: [], has_more: false } } }
          : { ok: true, status: 200, json: { type: 'snapshot', result: { cursor: 10, sessions: [] } } },
      receiptBuffer,
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: 'hub-missing',
      after: 10,
    });
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body).toMatchObject({ ok: false, code: 'SESSION_NOT_FOUND' });
  });

  it('clears cached delta prefixes on reset:true so post-reset reused itemId preserves full text', async () => {
    let phase: 'pre-reset-delta' | 'reset' | 'post-reset-completed' = 'pre-reset-delta';
    const { port } = await startServer((req, res) => {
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
            cursor: phase === 'pre-reset-delta' ? 10 : phase === 'reset' ? 2 : 12,
            sessions: [{ hub_session_id: 'hub-reset-delta', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        if (phase === 'pre-reset-delta') {
          res.end(JSON.stringify({
            type: 'events',
            result: {
              status: 'events',
              cursor: 10,
              has_more: false,
              events: [
                {
                  cursor: 10,
                  payload: {
                    type: 'event',
                    event: {
                      kind: 'item/agentMessage/delta',
                      hub_session_id: 'hub-reset-delta',
                      raw: { params: { itemId: 'item-1', delta: 'Hello ' } },
                    },
                  },
                },
              ],
            },
          }));
          return;
        }
        if (phase === 'reset') {
          res.end(JSON.stringify({
            type: 'events',
            result: {
              status: 'snapshot_required',
              snapshot: { cursor: 2, sessions: [] },
            },
          }));
          return;
        }
        res.end(JSON.stringify({
          type: 'events',
          result: {
            status: 'events',
            cursor: 12,
            has_more: false,
            events: [
              {
                cursor: 12,
                payload: {
                  type: 'event',
                  event: {
                    kind: 'item/completed',
                    hub_session_id: 'hub-reset-delta',
                    raw: { params: { itemId: 'item-1', item: { id: 'item-1', type: 'agentMessage', text: 'Hello world!' } } },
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

    const p1 = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-delta', 0);
    expect(p1.status).toBe(200);
    expect(p1.body.replies).toEqual([{ cursor: 10, text: 'Hello ', itemId: 'item-1' }]);

    phase = 'reset';
    const pReset = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-delta', 100);
    expect(pReset.status).toBe(200);
    expect(pReset.body.reset).toBe(true);

    phase = 'post-reset-completed';
    const pAfterReset = await client.readSessionDirect(LOCAL_UNBOUND_RUNNER_ID, 'hub-reset-delta', 11);
    expect(pAfterReset.status).toBe(200);
    expect(pAfterReset.body.replies).toEqual([{ cursor: 12, text: 'Hello world!', itemId: 'item-1' }]);
  });

  it('evicts only the targeted session in LocalReplyDeltaCache.clearSession and respects maxRetainedCursor', () => {
    const cache = new LocalReplyDeltaCache(16);
    cache.recordDelta('runner-1', 'session-a', 'item-1', 10, 'Alpha ');
    cache.recordDelta('runner-1', 'session-a', 'item-2', 11, 'Beta ');
    cache.recordDelta('runner-1', 'session-b', 'item-1', 10, 'Other ');
    cache.recordDelta('runner-2', 'session-a', 'item-1', 10, 'AnotherRunner ');

    // Non-regressing reset cursor (>= max cached cursor 11) preserves replayable entries
    cache.clearSession('runner-1', 'session-a', 11);
    expect(cache.getPrefixAtOrBefore('runner-1', 'session-a', 'item-1', 100)).toBe('Alpha ');
    expect(cache.size).toBe(4);

    // Regressing reset cursor (< 11) evicts only the targeted session
    cache.clearSession('runner-1', 'session-a', 2);

    expect(cache.getPrefixAtOrBefore('runner-1', 'session-a', 'item-1', 100)).toBe('');
    expect(cache.getPrefixAtOrBefore('runner-1', 'session-a', 'item-2', 100)).toBe('');
    expect(cache.getPrefixAtOrBefore('runner-1', 'session-b', 'item-1', 100)).toBe('Other ');
    expect(cache.getPrefixAtOrBefore('runner-2', 'session-a', 'item-1', 100)).toBe('AnotherRunner ');
    expect(cache.size).toBe(2);

    // Unconditional clearSession (no maxRetainedCursor) evicts regardless of cursor
    cache.clearSession('runner-1', 'session-b');
    expect(cache.getPrefixAtOrBefore('runner-1', 'session-b', 'item-1', 100)).toBe('');
    expect(cache.size).toBe(1);
  });
});
