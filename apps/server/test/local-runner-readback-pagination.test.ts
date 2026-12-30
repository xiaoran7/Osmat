/**
 * Regression tests for runner-scoped `LocalCommandReceiptBuffer` and `readSessionDirect`
 * forward pagination when receipts sit past the 200-event page limit.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer, readSessionDirect } from '../src/local-runner-readback.js';
import type { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = '1234567890abcdef1234567890abcdef';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number }> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  return { port };
}

function makeLocalDirectClient(port: number, runnerId: string): LocalOsmatRunnerDirectClient {
  const sidecar = {
    getStatus: async () => ({
      running: true,
      port,
      deviceId: runnerId,
      deviceName: 'Local Test Runner',
      hostGeneration: 'gen-pagination-1',
    }),
    getCandidateLocalWebTokens: () => ['test-local-token'],
    invalidateStatusCache: () => undefined,
  } as unknown as AgentHubRunnerSidecarManager;

  const productStore = {
    getAgentHubState: () => ({ device_id: runnerId, base_url: 'http://127.0.0.1:9' }),
  } as unknown as ProductStore;

  return new LocalOsmatRunnerDirectClient({ runnerSidecar: sidecar, productStore });
}

describe('local-runner readback pagination & runner-scoped receipt buffer', () => {
  it('returns HTTP 200 status=pending with advancing cursor on page 1 and reconciles receipt at cursor 205 on page 2', async () => {
    const totalEvents = 205;
    for (let trial = 0; trial < 20; trial += 1) {
      const cmdId = `cmd-page2-${trial}`;
      const receiptBuffer = new LocalCommandReceiptBuffer();
      const requestLocalApi = async (_port: number, _method: 'GET' | 'POST', path: string) => {
        if (path.startsWith('/api/snapshot')) {
          return {
            ok: true,
            status: 200,
            json: {
              type: 'snapshot',
              result: {
                cursor: totalEvents,
                sessions: [{ hub_session_id: 'hub-pag', execution_state: 'running' }],
              },
            },
          };
        }
        const url = new URL(`http://127.0.0.1${path}`);
        const after = Number(url.searchParams.get('after') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '200');
        const events: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
        for (let cur = after + 1; cur <= Math.min(after + limit, totalEvents); cur += 1) {
          if (cur === totalEvents) {
            events.push({
              cursor: cur,
              payload: {
                type: 'receipt',
                hub_session_id: 'hub-pag',
                receipt: {
                  client_cmd_id: cmdId,
                  hub_session_id: 'hub-pag',
                  status: 'accepted',
                },
              },
            });
          } else {
            events.push({
              cursor: cur,
              payload: {
                type: 'event',
                event: { kind: 'reply', hub_session_id: 'hub-pag', text: `reply-${cur}` },
              },
            });
          }
        }
        const lastCursor = events.at(-1)?.cursor ?? after;
        return {
          ok: true,
          status: 200,
          json: {
            type: 'events',
            result: {
              events,
              cursor: lastCursor,
              has_more: lastCursor < totalEvents,
            },
          },
        };
      };

      const page1 = await readSessionDirect({
        requestLocalApi,
        receiptBuffer,
        port: 4200,
        runnerId: 'local-osmat-runner',
        hubSessionId: 'hub-pag',
        after: 0,
        commandId: cmdId,
      });
      expect(page1.status).toBe(200);
      expect(page1.body).toMatchObject({
        cursor: 200,
        has_more: true,
        commandId: cmdId,
        status: 'pending',
        runnerId: 'local-osmat-runner',
        hubSessionId: 'hub-pag',
      });
      expect(Array.isArray(page1.body.replies)).toBe(true);
      expect((page1.body.replies as unknown[]).length).toBeGreaterThan(0);

      const page2 = await readSessionDirect({
        requestLocalApi,
        receiptBuffer,
        port: 4200,
        runnerId: 'local-osmat-runner',
        hubSessionId: 'hub-pag',
        after: page1.body.cursor as number,
        commandId: cmdId,
      });
      expect(page2.status).toBe(200);
      expect(page2.body).toMatchObject({
        cursor: 205,
        has_more: false,
        commandId: cmdId,
        status: 'accepted',
      });
    }
  });

  it('isolates buffered receipts across runner IDs in get(), ingestRawEventReceipts(), and readSessionDirect()', async () => {
    for (let trial = 0; trial < 20; trial += 1) {
      const cmdId = `cmd-shared-${trial}`;
      const receiptBuffer = new LocalCommandReceiptBuffer();
      receiptBuffer.record({
        client_cmd_id: cmdId,
        hub_session_id: 'hub-iso',
        runner_id: 'local-osmat-runner',
        status: 'accepted',
      });

      expect(receiptBuffer.get('local-osmat-runner', cmdId)?.status).toBe('accepted');
      expect(receiptBuffer.get('dev-local-1', cmdId)).toBeNull();

      // Ingesting an indeterminate receipt for dev-local-1 must not collide with local-osmat-runner
      const ingested = receiptBuffer.ingestRawEventReceipts(
        'dev-local-1',
        [{ cursor: 1, payload: { type: 'receipt', receipt: { client_cmd_id: cmdId, hub_session_id: 'hub-iso', status: 'rejected', code: 'busy' } } }],
        'hub-iso',
      );
      expect(ingested).toBe(1);
      expect(receiptBuffer.get('local-osmat-runner', cmdId)?.status).toBe('accepted');
      expect(receiptBuffer.get('dev-local-1', cmdId)?.status).toBe('rejected');

      // Querying a third runner must never receive either runner's buffered receipt
      const res = await readSessionDirect({
        requestLocalApi: async (_port, _method, path) => {
          if (path.startsWith('/api/snapshot')) {
            return {
              ok: true,
              status: 200,
              json: { type: 'snapshot', result: { cursor: 12, sessions: [{ hub_session_id: 'hub-iso', execution_state: 'idle' }] } },
            };
          }
          return {
            ok: true,
            status: 200,
            json: { type: 'events', result: { events: [], cursor: 12, has_more: false } },
          };
        },
        receiptBuffer,
        port: 4200,
        runnerId: 'dev-local-2',
        hubSessionId: 'hub-iso',
        after: 0,
        commandId: cmdId,
      });
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        ok: false,
        code: 'COMMAND_STATUS_UNAVAILABLE',
        cursor: 12,
        has_more: false,
      });
    }
  });

  it('clears receiptBuffer when invalidateRunnerStatusCache() is called', async () => {
    const runnerId = 'local-osmat-runner';
    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'receipt',
          result: { status: 'accepted', hub_session_id: 'hub-inv', client_cmd_id: 'cmd-inv-1' },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: { cursor: 15, sessions: [{ hub_session_id: 'hub-inv', execution_state: 'idle' }] },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: { events: [], cursor: 15, has_more: false },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const client = makeLocalDirectClient(port, runnerId);
    const execRes = await client.executeCommandDirect(runnerId, {
      client_cmd_id: 'cmd-inv-1',
      hub_session_id: 'hub-inv',
      command: { action: 'send_prompt' },
    });
    expect(execRes.status).toBe(200);

    const beforeInvalidate = await client.readSessionDirect(runnerId, 'hub-inv', 0, 'cmd-inv-1');
    expect(beforeInvalidate.status).toBe(200);
    expect(beforeInvalidate.body).toMatchObject({ commandId: 'cmd-inv-1', status: 'accepted' });

    client.invalidateRunnerStatusCache();

    const afterInvalidate = await client.readSessionDirect(runnerId, 'hub-inv', 0, 'cmd-inv-1');
    expect(afterInvalidate.status).toBe(502);
    expect(afterInvalidate.body).toMatchObject({
      ok: false,
      code: 'COMMAND_STATUS_UNAVAILABLE',
      cursor: 15,
      has_more: false,
    });
  });

  it('fails closed with HTTP 502 COMMAND_STATUS_UNAVAILABLE including cursor and has_more=false at journal tail', async () => {
    const res = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/snapshot')) {
          return {
            ok: true,
            status: 200,
            json: { type: 'snapshot', result: { cursor: 42, sessions: [{ hub_session_id: 'hub-tail', execution_state: 'idle' }] } },
          };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'events',
            result: {
              events: [
                { cursor: 42, payload: { type: 'event', event: { kind: 'reply', hub_session_id: 'hub-tail', text: 'done' } } },
              ],
              cursor: 42,
              has_more: false,
            },
          },
        };
      },
      receiptBuffer: new LocalCommandReceiptBuffer(),
      port: 4200,
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub-tail',
      after: 0,
      commandId: 'cmd-never-existed',
    });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'COMMAND_STATUS_UNAVAILABLE',
      error: 'COMMAND_STATUS_UNAVAILABLE',
      cursor: 42,
      has_more: false,
    });
    expect(res.body).not.toHaveProperty('status', 'accepted');
  });

  it('isolates different runners sharing the same hubSessionId across listForSession, hasPendingIndeterminate, and cross-page readback', async () => {
    const sharedHub = 'hub-same-session';
    const cmdId = 'cmd-shared-cross-page';
    const totalEvents = 205;
    const receiptBuffer = new LocalCommandReceiptBuffer();

    // Runner A already has a buffered accepted receipt for cmdId and an indeterminate command in the same hubSessionId
    receiptBuffer.record({
      client_cmd_id: cmdId,
      hub_session_id: sharedHub,
      runner_id: 'runner-a',
      status: 'accepted',
    });
    receiptBuffer.record({
      client_cmd_id: 'cmd-pending-a',
      hub_session_id: sharedHub,
      runner_id: 'runner-a',
      status: 'indeterminate',
    });

    expect(receiptBuffer.hasPendingIndeterminate('runner-a', sharedHub)).toBe(true);
    expect(receiptBuffer.hasPendingIndeterminate('runner-b', sharedHub)).toBe(false);
    expect(receiptBuffer.listForSession('runner-a', sharedHub)).toHaveLength(2);
    expect(receiptBuffer.listForSession('runner-b', sharedHub)).toHaveLength(0);

    // Runner B shares the same hubSessionId; its receipt for cmdId sits at cursor 205 (page 2),
    // and the daemon omits `has_more` just like vendor/agenthub RemoteJournal::events_after.
    const requestRunnerBApi = async (_port: number, _method: 'GET' | 'POST', path: string) => {
      if (path.startsWith('/api/snapshot')) {
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: totalEvents,
              sessions: [{ hub_session_id: sharedHub, execution_state: 'running' }],
            },
          },
        };
      }
      const url = new URL(`http://127.0.0.1${path}`);
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const events: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
      for (let cur = after + 1; cur <= Math.min(after + limit, totalEvents); cur += 1) {
        if (cur === totalEvents) {
          events.push({
            cursor: cur,
            payload: {
              type: 'receipt',
              hub_session_id: sharedHub,
              receipt: {
                client_cmd_id: cmdId,
                hub_session_id: sharedHub,
                status: 'rejected',
                code: 'busy',
              },
            },
          });
        } else {
          events.push({
            cursor: cur,
            payload: {
              type: 'event',
              event: { kind: 'reply', hub_session_id: sharedHub, text: `b-reply-${cur}` },
            },
          });
        }
      }
      const lastCursor = events.at(-1)?.cursor ?? after;
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: {
            events,
            cursor: lastCursor,
          },
        },
      };
    };

    // Page 1 for runner-b must NOT leak runner-a's buffered `accepted` receipt; it must paginate with `pending`
    const page1 = await readSessionDirect({
      requestLocalApi: requestRunnerBApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-b',
      hubSessionId: sharedHub,
      after: 0,
      commandId: cmdId,
    });
    expect(page1.status).toBe(200);
    expect(page1.body).toMatchObject({
      runnerId: 'runner-b',
      hubSessionId: sharedHub,
      cursor: 200,
      has_more: true,
      commandId: cmdId,
      status: 'pending',
    });

    // Page 2 for runner-b reconciles cursor 205 (`rejected` / `busy`) without clobbering runner-a
    const page2 = await readSessionDirect({
      requestLocalApi: requestRunnerBApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-b',
      hubSessionId: sharedHub,
      after: page1.body.cursor as number,
      commandId: cmdId,
    });
    expect(page2.status).toBe(200);
    expect(page2.body).toMatchObject({
      runnerId: 'runner-b',
      hubSessionId: sharedHub,
      cursor: 205,
      has_more: false,
      commandId: cmdId,
      status: 'rejected',
      code: 'busy',
    });

    // Runner A's buffered receipts remain intact and isolated from Runner B
    expect(receiptBuffer.get('runner-a', cmdId)?.status).toBe('accepted');
    expect(receiptBuffer.get('runner-b', cmdId)?.status).toBe('rejected');
    expect(receiptBuffer.listForSession('runner-a', sharedHub)).toHaveLength(2);
    expect(receiptBuffer.listForSession('runner-b', sharedHub)).toHaveLength(1);
    expect(receiptBuffer.hasPendingIndeterminate('runner-a', sharedHub)).toBe(true);
    expect(receiptBuffer.hasPendingIndeterminate('runner-b', sharedHub)).toBe(false);
  });

  it('does not return premature 404 SESSION_NOT_FOUND when a foreign-only page still has has_more=true', async () => {
    const totalEvents = 205;
    const receiptBuffer = new LocalCommandReceiptBuffer();
    const requestLocalApi = async (_port: number, _method: 'GET' | 'POST', path: string) => {
      if (path.startsWith('/api/snapshot')) {
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: totalEvents,
              sessions: [{ hub_session_id: 'hub-busy', execution_state: 'running' }],
            },
          },
        };
      }
      const url = new URL(`http://127.0.0.1${path}`);
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const events: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
      for (let cur = after + 1; cur <= Math.min(after + limit, totalEvents); cur += 1) {
        const hub = cur <= 200 ? 'hub-busy' : 'hub-quiet';
        events.push({
          cursor: cur,
          payload: {
            type: 'event',
            event: { kind: 'reply', hub_session_id: hub, text: `reply-${hub}-${cur}` },
          },
        });
      }
      const lastCursor = events.at(-1)?.cursor ?? after;
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: {
            events,
            cursor: lastCursor,
            has_more: lastCursor < totalEvents,
          },
        },
      };
    };

    const page1 = await readSessionDirect({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub-quiet',
      after: 0,
    });
    expect(page1.status).toBe(200);
    expect(page1.body).toMatchObject({
      cursor: 200,
      has_more: true,
      replies: [],
      hubSessionId: 'hub-quiet',
    });

    const page2 = await readSessionDirect({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub-quiet',
      after: page1.body.cursor as number,
    });
    expect(page2.status).toBe(200);
    expect(page2.body).toMatchObject({
      cursor: 205,
      has_more: false,
      hubSessionId: 'hub-quiet',
    });
    expect((page2.body.replies as Array<{ cursor: number }>).map((r) => r.cursor)).toEqual([201, 202, 203, 204, 205]);

    const missingPage2 = await readSessionDirect({
      requestLocalApi,
      receiptBuffer,
      port: 4200,
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub-absent',
      after: 200,
    });
    expect(missingPage2.status).toBe(404);
    expect(missingPage2.body).toMatchObject({ ok: false, code: 'SESSION_NOT_FOUND' });
  });
});
