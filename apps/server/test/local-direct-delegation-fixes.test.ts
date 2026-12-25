/**
 * Targeted regression tests for local-direct PC delegation defects:
 * 1. Local cursor scoping (`local_cursor` propagation on dispatch/interrupt vs Cloud cursor).
 * 2. Server-side cross-page delta + `item/completed` suffix deduplication (`LocalReplyDeltaCache`).
 * 3. Pre-delivery 503 rejection (`pre_delivery: true` -> `status: 'rejected'`) vs post-send `indeterminate`.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer, recordTranslatedLocalExecuteReceipt } from '../src/local-runner-readback.js';
import { collectRepliesAndLatestState, LocalReplyDeltaCache } from '../src/local-runner-reply-assembler.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = 'test-csrf-token-0123456789abcdef';

describe('local-direct delegation fixes (cursor scoping, suffix dedup, pre-delivery 503)', () => {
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

  function makeLocalClient(port: number, runnerId: string): LocalOsmatRunnerDirectClient {
    return new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port,
          deviceId: runnerId,
          deviceName: 'Local Dev PC',
          hostGeneration: 'gen-local-1',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
  }

  it('propagates local_cursor on local-direct dispatch/interrupt so read_session returns initial replies without reset while keeping Cloud cursor for remote runners', async () => {
    const localRunnerId = 'runner-local-1';
    const remoteRunnerId = 'runner-remote-2';
    let localCursor = 12;
    const events: Array<{ cursor: number; payload: Record<string, unknown> }> = [];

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
          result: { host_generation: 'gen-local-1', workspaces: ['D:/Work/osmat'], remote_enabled: true, remote_connected: true },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: localCursor,
            sessions: [{ hub_session_id: 'hub-cur', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'discovery', result: { candidates: [], available_agents: [{ id: 'codex', available: true }] } }));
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
          const cmd = body.command as Record<string, unknown>;
          if (cmd.action === 'send_prompt') {
            localCursor += 1;
            events.push({
              cursor: localCursor,
              payload: {
                type: 'event',
                event: {
                  kind: 'item/completed',
                  hub_session_id: body.hub_session_id,
                  raw: { params: { itemId: 'item-init', item: { id: 'item-init', type: 'agentMessage', text: 'first-local-reply' } } },
                },
              },
            });
          }
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'receipt',
            result: { status: 'accepted', hub_session_id: body.hub_session_id, client_cmd_id: body.client_cmd_id },
          }));
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after > localCursor) {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', snapshot: { cursor: localCursor, sessions: [] } },
          }));
          return;
        }
        const filtered = events.filter((e) => e.cursor > after);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: { status: 'events', cursor: localCursor, has_more: false, events: filtered },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const localClient = makeLocalClient(port, localRunnerId);
    const cloudGateway = {
      proxyJson: async (method: string, path: string, payload?: Record<string, unknown>) => {
        if (method === 'GET' && path === '/v3/remote/sessions') {
          return {
            ok: true,
            status: 200,
            body: {
              ok: true,
              cursor: 9000,
              runners: [
                { runner_id: localRunnerId, online: true, hello: { host_generation: 'gen-local-1', workspaces: ['ws-local-0123456789abcdef'] } },
                { runner_id: remoteRunnerId, online: true, hello: { host_generation: 'gen-remote-1', workspaces: ['ws-remote-0123456789abcdef'] } },
              ],
              sessions: [],
            },
          };
        }
        if (method === 'POST' && path.endsWith('/commands')) {
          return {
            ok: true,
            status: 200,
            body: { ok: true, status: 'queued', client_cmd_id: payload?.client_cmd_id },
          };
        }
        return { ok: false, status: 404, body: {} };
      },
    } as unknown as AgentHubGatewayClient;

    // 1. Local-direct dispatch returns localCursor (12), not Cloud cursor (9000)
    const dispatchRes = await executePcControlAction({
      agentHubClient: cloudGateway,
      localRunnerDirect: localClient,
      resolveRemoteControl: async () => ({ ok: false, runnerId: localRunnerId, message: 'unused' }),
      input: { runnerId: localRunnerId, action: 'dispatch_session', hubSessionId: 'hub-cur', prompt: 'hello local' },
    });
    expect(dispatchRes.ok).toBe(true);
    expect(dispatchRes.data).toMatchObject({ runnerId: localRunnerId, hubSessionId: 'hub-cur', cursor: 12, status: 'accepted', local: true });

    // 2. Immediate read_session with returned cursor (12) returns the initial reply with zero reset
    const readRes = await executePcControlAction({
      agentHubClient: cloudGateway,
      localRunnerDirect: localClient,
      resolveRemoteControl: async () => ({ ok: false, runnerId: localRunnerId, message: 'unused' }),
      input: { runnerId: localRunnerId, action: 'read_session', hubSessionId: 'hub-cur', after: 12 },
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.data).toMatchObject({
      runnerId: localRunnerId,
      hubSessionId: 'hub-cur',
      cursor: 13,
      replies: [{ cursor: 13, text: 'first-local-reply', itemId: 'item-init' }],
    });
    expect((readRes.data as Record<string, unknown>).reset).toBeUndefined();

    // 3. Local-direct interrupt also returns localCursor (13)
    const interruptRes = await executePcControlAction({
      agentHubClient: cloudGateway,
      localRunnerDirect: localClient,
      resolveRemoteControl: async () => ({ ok: false, runnerId: localRunnerId, message: 'unused' }),
      input: { runnerId: localRunnerId, action: 'interrupt', hubSessionId: 'hub-cur' },
    });
    expect(interruptRes.ok).toBe(true);
    expect(interruptRes.data).toMatchObject({ cursor: 13, status: 'accepted', local: true });

    // 4. Remote runner dispatch still uses Cloud cursor (9000)
    const remoteRes = await executePcControlAction({
      agentHubClient: cloudGateway,
      localRunnerDirect: localClient,
      resolveRemoteControl: async () => ({ ok: false, runnerId: remoteRunnerId, message: 'unused' }),
      input: { runnerId: remoteRunnerId, action: 'dispatch_session', hubSessionId: 'hub-rem', prompt: 'hello remote' },
    });
    expect(remoteRes.ok).toBe(true);
    expect(remoteRes.data).toMatchObject({ runnerId: remoteRunnerId, cursor: 9000, status: 'queued' });
  });

  it('deduplicates cross-page delta and item/completed suffixes and clears cache on reset, turn/completed, and LRU eviction', () => {
    const cache = new LocalReplyDeltaCache(2);
    const opts = { runnerId: 'r1', hubSessionId: 'h1', deltaCache: cache };

    // Case 1: Page 1 delta -> Page 2 item/completed emits only unemitted suffix
    const p1 = collectRepliesAndLatestState(
      [{ cursor: 1, payload: { type: 'event', event: { kind: 'item/agentMessage/delta', raw: { params: { itemId: 'i1', delta: 'Hello ' } } } } }],
      opts,
    );
    const p2 = collectRepliesAndLatestState(
      [{ cursor: 2, payload: { type: 'event', event: { kind: 'item/completed', raw: { params: { itemId: 'i1', item: { id: 'i1', type: 'agentMessage', text: 'Hello world' } } } } } }],
      opts,
    );
    expect(p1.replies).toEqual([{ cursor: 1, text: 'Hello ', itemId: 'i1' }]);
    expect(p2.replies).toEqual([{ cursor: 2, text: 'world', itemId: 'i1' }]);
    expect([...p1.replies, ...p2.replies].map((r) => r.text).join('')).toBe('Hello world');

    // Case 2: Exact duplicate omitted completely on Page 2
    const dup1 = collectRepliesAndLatestState(
      [{ cursor: 3, payload: { type: 'event', event: { kind: 'item/agentMessage/delta', raw: { params: { itemId: 'i2', delta: 'Exact' } } } } }],
      opts,
    );
    const dup2 = collectRepliesAndLatestState(
      [{ cursor: 4, payload: { type: 'event', event: { kind: 'item/completed', raw: { params: { itemId: 'i2', item: { id: 'i2', type: 'agentMessage', text: 'Exact' } } } } } }],
      opts,
    );
    expect(dup1.replies).toEqual([{ cursor: 3, text: 'Exact', itemId: 'i2' }]);
    expect(dup2.replies).toEqual([]);

    // Case 3: Hybrid Page 2 containing both extra delta and item/completed
    const hyb1 = collectRepliesAndLatestState(
      [{ cursor: 5, payload: { type: 'event', event: { kind: 'item/agentMessage/delta', raw: { params: { itemId: 'i3', delta: 'Alpha ' } } } } }],
      opts,
    );
    const hyb2 = collectRepliesAndLatestState(
      [
        { cursor: 6, payload: { type: 'event', event: { kind: 'item/agentMessage/delta', raw: { params: { itemId: 'i3', delta: 'Be' } } } } },
        { cursor: 7, payload: { type: 'event', event: { kind: 'item/completed', raw: { params: { itemId: 'i3', item: { id: 'i3', type: 'agentMessage', text: 'Alpha Beta' } } } } } },
      ],
      opts,
    );
    expect([...hyb1.replies, ...hyb2.replies].map((r) => r.text).join('')).toBe('Alpha Beta');

    // Case 4: turn/completed clears session cache entries
    collectRepliesAndLatestState(
      [
        { cursor: 8, payload: { type: 'event', event: { kind: 'item/agentMessage/delta', raw: { params: { itemId: 'i4', delta: 'Stale' } } } } },
        { cursor: 9, payload: { type: 'event', event: { kind: 'turn/completed' } } },
      ],
      opts,
    );
    expect(cache.size).toBe(0);

    // Case 5: Bounded LRU eviction (capacity = 2)
    cache.append('r1', 'h1', 'k1', 'one');
    cache.append('r1', 'h1', 'k2', 'two');
    cache.append('r1', 'h1', 'k3', 'three');
    expect(cache.size).toBe(2);
    expect(cache.get('r1', 'h1', 'k1')).toBeUndefined();
    expect(cache.get('r1', 'h1', 'k2')).toBe('two');
    expect(cache.get('r1', 'h1', 'k3')).toBe('three');
  });

  it('maps pre-delivery 503 errors to definite rejected status while keeping post-send 502/504/command_timeout as indeterminate', async () => {
    const runnerId = 'runner-503';
    let nextExecuteResponse: { httpStatus: number; body: Record<string, unknown> } = {
      httpStatus: 200,
      body: { type: 'error', result: { code: 'daemon_starting' } },
    };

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
          result: { host_generation: 'gen-local-1', workspaces: ['D:/Work/osmat'], remote_enabled: true, remote_connected: true },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: { cursor: 7, sessions: [{ hub_session_id: 'hub-503', agent: 'codex', execution_state: 'idle' }], pending_approvals: [], pending_questions: [] },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'discovery', result: { candidates: [], available_agents: [{ id: 'codex', available: true }] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'events', result: { status: 'events', cursor: 7, has_more: false, events: [] } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        req.resume();
        req.on('end', () => {
          res.writeHead(nextExecuteResponse.httpStatus, JSON_HEADERS);
          res.end(JSON.stringify(nextExecuteResponse.body));
        });
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const localClient = makeLocalClient(port, runnerId);
    const cloudGateway = {
      proxyJson: async () => ({
        ok: true,
        status: 200,
        body: {
          ok: true,
          cursor: 500,
          runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-local-1', workspaces: ['ws-503-0123456789abcdef'] } }],
          sessions: [],
        },
      }),
    } as unknown as AgentHubGatewayClient;

    for (const code of [
      'daemon_starting',
      'host_queue_timeout',
      'host_not_running',
      'runner_not_running',
      'local_runner_unavailable',
    ]) {
      nextExecuteResponse = { httpStatus: 200, body: { type: 'error', result: { code } } };
      const res = await executePcControlAction({
        agentHubClient: cloudGateway,
        localRunnerDirect: localClient,
        resolveRemoteControl: async () => ({ ok: false, runnerId, message: 'unused' }),
        input: { runnerId, action: 'dispatch_session', hubSessionId: 'hub-503', prompt: 'hello' },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(code);
      expect(res.status).toBe(503);
      expect(res.data).toMatchObject({ runnerId, hubSessionId: 'hub-503', cursor: 7, status: 'rejected', local: true });

      const cmdId = String((res.data as Record<string, unknown>).commandId);
      const readBack = await localClient.readSessionDirect(runnerId, 'hub-503', 7, cmdId);
      expect(readBack.status).toBe(200);
      expect(readBack.body).toMatchObject({ commandId: cmdId, status: 'rejected', code });
    }

    // Post-send command_timeout (504) and 502 remain indeterminate
    for (const scenario of [
      { httpStatus: 200, body: { type: 'error', result: { code: 'command_timeout' } }, expectedStatus: 504 },
      { httpStatus: 502, body: { error: 'bad_gateway' }, expectedStatus: 502 },
    ]) {
      nextExecuteResponse = scenario;
      const res = await executePcControlAction({
        agentHubClient: cloudGateway,
        localRunnerDirect: localClient,
        resolveRemoteControl: async () => ({ ok: false, runnerId, message: 'unused' }),
        input: { runnerId, action: 'dispatch_session', hubSessionId: 'hub-503', prompt: 'post-send' },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('COMMAND_OUTCOME_UNKNOWN');
      expect(res.status).toBe(scenario.expectedStatus);
      expect(res.data).toMatchObject({ status: 'indeterminate' });
    }

    // Direct receipt buffer check: non-pre_delivery 503 stays indeterminate
    const buf = new LocalCommandReceiptBuffer();
    recordTranslatedLocalExecuteReceipt({
      buffer: buf,
      runnerId,
      hubSessionId: 'hub-503',
      clientCmdId: 'cmd-raw-503',
      result: { handled: true, status: 503, body: { ok: false, error: 'unexpected_503' } },
    });
    expect(buf.get('cmd-raw-503')?.status).toBe('indeterminate');
  });
});
