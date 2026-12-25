/**
 * Targeted tests for Desktop local-direct readback (`read_session`, `system_status`),
 * `commandId` receipt reconciliation, real `has_more`, `commands` detail population,
 * and `AbortSignal` pre-send / mid-flight cancellation (`local-runner-readback.test.ts`).
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { LOCAL_UNBOUND_RUNNER_ID, LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = 'fedcba9876543210fedcba9876543210';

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

describe('Desktop local-direct readback, receipt reconciliation, has_more, and AbortSignal', () => {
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

  it('completes offline pc_control dispatch_session -> read_session -> system_status without AgentHub Gateway', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-local-readback-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let dispatchedHubId = '';
    let dispatchedCmdId = '';
    let statusEmpty = false;
    const events: Array<{ cursor: number; payload: Record<string, unknown> }> = [];

    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        if (statusEmpty) {
          res.end(JSON.stringify({ type: 'status', result: {} }));
          return;
        }
        res.end(JSON.stringify({
          type: 'status',
          result: {
            host_generation: 'gen-local-1',
            workspaces: ['D:/Work/osmat'],
            remote_enabled: false,
            remote_connected: false,
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'discovery',
          result: { candidates: [], available_agents: [{ id: 'codex', available: true, launchable: true }] },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: events.at(-1)?.cursor ?? 0,
            sessions: dispatchedHubId
              ? [{ hub_session_id: dispatchedHubId, agent: 'codex', execution_state: 'idle' }]
              : [],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '200');
        const filtered = events.filter((e) => e.cursor > after);
        const page = filtered.slice(0, limit);
        const cursor = page.at(-1)?.cursor ?? after;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: {
            status: 'events',
            events: page,
            cursor,
            has_more: filtered.length > limit,
          },
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          dispatchedHubId = String(body.hub_session_id ?? '');
          dispatchedCmdId = String(body.client_cmd_id ?? '');
          events.push(
            {
              cursor: 10,
              payload: {
                type: 'event',
                event: {
                  kind: 'item/agentMessage/delta',
                  hub_session_id: dispatchedHubId,
                  raw: { params: { itemId: 'msg-1', delta: 'Hello ' } },
                },
              },
            },
            {
              cursor: 11,
              payload: {
                type: 'event',
                event: {
                  kind: 'item/agentMessage/delta',
                  hub_session_id: dispatchedHubId,
                  raw: { params: { itemId: 'msg-1', delta: 'offline world!' } },
                },
              },
            },
          );
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'receipt',
            result: { status: 'accepted', hub_session_id: dispatchedHubId, client_cmd_id: dispatchedCmdId },
          }));
        });
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const store = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => store.close());
    // AgentHub Gateway intentionally unconfigured!
    const ahClient = new AgentHubGatewayClient(store);
    const localDirect = makeLocalDirectClient(port, null);
    const bridge = new CrossDeviceBridge(ahClient, undefined, undefined, tempDir, localDirect);

    // 1. Offline dispatch_session succeeds via local-osmat-runner
    const dispatchRes = await bridge.executeTool('pc_control', {
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      action: 'dispatch_session',
      prompt: 'say hello offline',
    });
    expect(dispatchRes.ok).toBe(true);
    const dispatchData = dispatchRes.data as Record<string, unknown>;
    expect(dispatchData.local).toBe(true);
    expect(dispatchData.hubSessionId).toBe(dispatchedHubId);
    expect(dispatchData.commandId).toBe(dispatchedCmdId);

    // 2. Offline read_session succeeds with coalesced incremental reply, cursor, has_more, and commandId receipt
    const readRes = await bridge.executeTool('pc_control', {
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      action: 'read_session',
      hubSessionId: dispatchedHubId,
      after: 0,
      commandId: dispatchedCmdId,
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.data).toMatchObject({
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      hubSessionId: dispatchedHubId,
      cursor: 11,
      state: 'idle',
      has_more: false,
      commandId: dispatchedCmdId,
      status: 'accepted',
      replies: [{ cursor: 11, text: 'Hello offline world!', itemId: 'msg-1' }],
    });

    // 3. Offline system_status succeeds with real local runner status fields
    const sysRes = await bridge.executeTool('pc_control', {
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      action: 'system_status',
    });
    expect(sysRes.ok).toBe(true);
    expect(sysRes.data).toMatchObject({
      ok: true,
      local_direct: true,
      runner_id: LOCAL_UNBOUND_RUNNER_ID,
      host_generation: 'gen-local-1',
      remote_enabled: false,
      remote_connected: false,
    });

    // 4. Honest 501 / UNSUPPORTED_GATEWAY_FEATURE when status telemetry is absent
    statusEmpty = true;
    const emptySysRes = await bridge.executeTool('pc_control', {
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      action: 'system_status',
    });
    expect(emptySysRes).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_GATEWAY_FEATURE',
      status: 501,
    });
  });

  it('reconciles accepted, rejected, indeterminate, and event-frame receipts, computes real has_more, and populates session detail commands', async () => {
    const runnerId = 'local-dev-receipts';
    let emitReceiptEventForCmd = '';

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
            cursor: 30,
            sessions: [{ hub_session_id: 'hub-rec', agent: 'codex', execution_state: 'running' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const limit = Number(url.searchParams.get('limit') ?? '200');
        const list: Array<{ cursor: number; payload: Record<string, unknown> }> = [
          {
            cursor: 21,
            payload: { type: 'event', event: { kind: 'reply', hub_session_id: 'hub-rec', text: 'line-1' } },
          },
          {
            cursor: 22,
            payload: { type: 'event', event: { kind: 'reply', hub_session_id: 'hub-rec', text: 'line-2' } },
          },
        ];
        if (emitReceiptEventForCmd) {
          list.push({
            cursor: 23,
            payload: {
              type: 'receipt',
              receipt: { status: 'accepted', client_cmd_id: emitReceiptEventForCmd, hub_session_id: 'hub-rec' },
            },
          });
        }
        const sliced = list.slice(0, limit);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: { status: 'events', events: sliced, cursor: sliced.at(-1)?.cursor ?? 20 },
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          const cmdId = String(body.client_cmd_id ?? '');
          res.writeHead(200, JSON_HEADERS);
          if (cmdId === 'cmd-acc') {
            res.end(JSON.stringify({ type: 'receipt', result: { status: 'accepted', hub_session_id: 'hub-rec', client_cmd_id: cmdId } }));
            return;
          }
          if (cmdId === 'cmd-rej') {
            res.end(JSON.stringify({ type: 'receipt', result: { status: 'rejected', code: 'busy', hub_session_id: 'hub-rec', client_cmd_id: cmdId } }));
            return;
          }
          res.end(JSON.stringify({ type: 'receipt', result: { status: 'indeterminate', hub_session_id: 'hub-rec', client_cmd_id: cmdId } }));
        });
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const client = makeLocalDirectClient(port, runnerId);

    // Record accepted, rejected, and indeterminate receipts via executeCommandDirect
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-acc', hub_session_id: 'hub-rec', command: { action: 'send_prompt' } });
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-rej', hub_session_id: 'hub-rec', command: { action: 'send_prompt' } });
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-indet', hub_session_id: 'hub-rec', command: { action: 'send_prompt' } });

    // 1. Reconcile each receipt via readSessionDirect
    const rAcc = await client.readSessionDirect(runnerId, 'hub-rec', 0, 'cmd-acc');
    expect(rAcc.status).toBe(200);
    expect(rAcc.body).toMatchObject({ commandId: 'cmd-acc', status: 'accepted' });

    const rRej = await client.readSessionDirect(runnerId, 'hub-rec', 0, 'cmd-rej');
    expect(rRej.status).toBe(200);
    expect(rRej.body).toMatchObject({ commandId: 'cmd-rej', status: 'rejected', code: 'busy' });

    const rIndet = await client.readSessionDirect(runnerId, 'hub-rec', 0, 'cmd-indet');
    expect(rIndet.status).toBe(200);
    expect(rIndet.body).toMatchObject({ commandId: 'cmd-indet', status: 'indeterminate' });

    // 2. Daemon receipt event frame upgrades indeterminate -> accepted
    emitReceiptEventForCmd = 'cmd-indet';
    const rUpgraded = await client.readSessionDirect(runnerId, 'hub-rec', 0, 'cmd-indet');
    expect(rUpgraded.status).toBe(200);
    expect(rUpgraded.body).toMatchObject({ commandId: 'cmd-indet', status: 'accepted' });

    // 3. Unknown commandId fails closed with COMMAND_STATUS_UNAVAILABLE (no fake receipts)
    const rMissing = await client.readSessionDirect(runnerId, 'hub-rec', 0, 'cmd-never-seen');
    expect(rMissing.status).toBe(502);
    expect(rMissing.body).toMatchObject({ ok: false, code: 'COMMAND_STATUS_UNAVAILABLE' });

    // 4. fetchLocalEventsFallback computes real has_more when rawEvents.length >= limit
    const evLimited = await client.fetchLocalEventsFallback(runnerId, 0, 2, 'hub-rec');
    expect(evLimited.status).toBe(200);
    expect(evLimited.body.has_more).toBe(true);

    const evFull = await client.fetchLocalEventsFallback(runnerId, 0, 10, 'hub-rec');
    expect(evFull.status).toBe(200);
    expect(evFull.body.has_more).toBe(false);

    // 5. fetchLocalSessionDetailFallback populates commands from receipt buffer
    const detail = await client.fetchLocalSessionDetailFallback(runnerId, 'hub-rec');
    expect(detail.status).toBe(200);
    const commands = detail.body.commands as Array<{ command: { client_cmd_id: string }; receipt: { status: string } }>;
    expect(commands.map((c) => [c.command.client_cmd_id, c.receipt.status])).toEqual([
      ['cmd-acc', 'accepted'],
      ['cmd-rej', 'rejected'],
      ['cmd-indet', 'accepted'],
    ]);
  });

  it('aborts pre-send with 499 CLIENT_ABORTED and cancels hung local-direct requests immediately while preserving commandId on mid-POST abort', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-local-abort-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let postCount = 0;
    const openResponses: Array<import('node:http').ServerResponse> = [];
    cleanups.push(async () => {
      for (const r of openResponses) {
        try { r.destroy(); } catch { /* ignore */ }
      }
    });

    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status' && !url.searchParams.has('hang')) {
        // Allow catalog enrichment during dispatch_session to succeed
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: { host_generation: 'gen-local-1', workspaces: ['D:/Work/osmat'], remote_enabled: false, remote_connected: false },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: { cursor: 5, sessions: [{ hub_session_id: 'hub-hang', execution_state: 'running' }], pending_approvals: [], pending_questions: [] },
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
        // Intentionally hang to prove AbortSignal terminates promptly
        openResponses.push(res);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        postCount += 1;
        // Intentionally hang mid-POST to prove AbortSignal terminates promptly and preserves commandId
        openResponses.push(res);
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const store = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => store.close());
    const ahClient = new AgentHubGatewayClient(store);
    const localDirect = makeLocalDirectClient(port, null);
    const bridge = new CrossDeviceBridge(ahClient, undefined, undefined, tempDir, localDirect);

    // 1. Pre-send abort fails fast with 499 CLIENT_ABORTED and never sends POST
    const preAc = new AbortController();
    preAc.abort();
    const preRes = await localDirect.executeCommandDirect(
      LOCAL_UNBOUND_RUNNER_ID,
      { client_cmd_id: 'cmd-pre', hub_session_id: 'hub-hang', command: { action: 'interrupt' } },
      preAc.signal,
    );
    expect(preRes).toMatchObject({ handled: true, status: 499, body: { ok: false, code: 'CLIENT_ABORTED', pre_send_abort: true } });
    expect(postCount).toBe(0);

    // 2. Mid-flight read_session abort terminates promptly (< 1.5s) with 499 CLIENT_ABORTED
    const readAc = new AbortController();
    const readTimer = setTimeout(() => readAc.abort(), 80);
    const readStart = Date.now();
    const readAborted = await bridge.executeTool(
      'pc_control',
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'read_session', hubSessionId: 'hub-hang', after: 0 },
      { signal: readAc.signal },
    );
    clearTimeout(readTimer);
    expect(Date.now() - readStart).toBeLessThan(1_500);
    expect(readAborted).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });

    // 3. Mid-POST dispatch_session abort terminates promptly (< 1.5s) and preserves COMMAND_OUTCOME_UNKNOWN + commandId
    const postAc = new AbortController();
    const postTimer = setTimeout(() => postAc.abort(), 120);
    const postStart = Date.now();
    const postAborted = await bridge.executeTool(
      'pc_control',
      { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'dispatch_session', hubSessionId: 'hub-hang', prompt: 'abort me' },
      { signal: postAc.signal },
    );
    clearTimeout(postTimer);
    expect(Date.now() - postStart).toBeLessThan(1_500);
    expect(postCount).toBe(1);
    expect(postAborted).toMatchObject({
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      status: 499,
      data: {
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-hang',
        status: 'indeterminate',
      },
    });
    const abortedCmdId = (postAborted.data as Record<string, unknown>).commandId;
    expect(typeof abortedCmdId).toBe('string');
    expect((abortedCmdId as string).length).toBeGreaterThan(0);

    // The mid-POST abort was recorded as indeterminate in the receipt buffer
    const detail = await localDirect.fetchLocalSessionDetailFallback(LOCAL_UNBOUND_RUNNER_ID, 'hub-hang');
    const cmds = detail.body.commands as Array<{ command: { client_cmd_id: string }; receipt: { status: string } }>;
    expect(cmds.some((c) => c.command.client_cmd_id === abortedCmdId && c.receipt.status === 'indeterminate')).toBe(true);

    // 4. fetchLocalEventsFallback honors pre-send and mid-flight AbortSignal promptly
    const evPreAc = new AbortController();
    evPreAc.abort();
    const evPreRes = await localDirect.fetchLocalEventsFallback(LOCAL_UNBOUND_RUNNER_ID, 0, 10, 'hub-hang', evPreAc.signal);
    expect(evPreRes).toMatchObject({ handled: true, status: 499, body: { ok: false, code: 'CLIENT_ABORTED', pre_send_abort: true } });

    const evMidAc = new AbortController();
    const evMidTimer = setTimeout(() => evMidAc.abort(), 80);
    const evMidStart = Date.now();
    const evMidRes = await localDirect.fetchLocalEventsFallback(LOCAL_UNBOUND_RUNNER_ID, 0, 10, 'hub-hang', evMidAc.signal);
    clearTimeout(evMidTimer);
    expect(Date.now() - evMidStart).toBeLessThan(1_500);
    expect(evMidRes).toMatchObject({ handled: true, status: 499, body: { ok: false, code: 'CLIENT_ABORTED' } });
  });

  it('honors explicit has_more=false and snapshot_required via unified translateLocalEventsResponse in both fallback and readSessionDirect', async () => {
    const runnerId = 'runner-explicit-has-more';
    let mode: 'explicit_false' | 'snapshot_required' = 'explicit_false';
    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        if (mode === 'snapshot_required') {
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', snapshot: { cursor: 42, sessions: [] } },
          }));
          return;
        }
        res.end(JSON.stringify({
          type: 'events',
          result: {
            status: 'events',
            cursor: 2,
            has_more: false,
            events: [
              { cursor: 1, payload: { type: 'event', event: { kind: 'turn/started', hub_session_id: 'hub-hm' } } },
              { cursor: 2, payload: { type: 'event', event: { kind: 'reply', hub_session_id: 'hub-hm', text: 'done' } } },
            ],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: { cursor: 42, sessions: [{ hub_session_id: 'hub-hm', execution_state: 'idle' }], pending_approvals: [], pending_questions: [] },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const client = makeLocalDirectClient(port, runnerId);

    // Explicit has_more=false must not be overridden to true even when rawEvents.length === limit
    const evExplicitFalse = await client.fetchLocalEventsFallback(runnerId, 0, 2, 'hub-hm');
    expect(evExplicitFalse.status).toBe(200);
    expect(evExplicitFalse.body.has_more).toBe(false);

    const readExplicitFalse = await client.readSessionDirect(runnerId, 'hub-hm', 0);
    expect(readExplicitFalse.status).toBe(200);
    expect(readExplicitFalse.body).toMatchObject({ cursor: 2, has_more: false });

    // snapshot_required maps to truncated:true, has_more:false, and advances cursor to snapshot.cursor
    mode = 'snapshot_required';
    const evSnapReq = await client.fetchLocalEventsFallback(runnerId, 10, 200, 'hub-hm');
    expect(evSnapReq.status).toBe(200);
    expect(evSnapReq.body).toMatchObject({ truncated: true, has_more: false, cursor: 42, events: [] });

    const readSnapReq = await client.readSessionDirect(runnerId, 'hub-hm', 10);
    expect(readSnapReq.status).toBe(200);
    expect(readSnapReq.body).toMatchObject({ cursor: 42, has_more: false });
  });

  it('propagates reset:true on journal reset and byte-cap eviction through readSessionDirect and executePcControlAction while keeping normal pages unflagged', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-local-reset-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerId = 'runner-snapshot-reset';
    let mode: 'normal' | 'reset' | 'eviction' = 'normal';
    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        if (mode === 'reset') {
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', snapshot: { cursor: 3, sessions: [] } },
          }));
          return;
        }
        if (mode === 'eviction') {
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', snapshot: { cursor: 250, sessions: [] } },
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
              { cursor: 12, payload: { type: 'event', event: { kind: 'reply', hub_session_id: 'hub-reset', text: 'ok' } } },
            ],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        const cursor = mode === 'reset' ? 3 : mode === 'eviction' ? 250 : 12;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor,
            sessions: [{ hub_session_id: 'hub-reset', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const store = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => store.close());
    const gateway = new AgentHubGatewayClient(store);
    const localDirect = makeLocalDirectClient(port, runnerId);
    const bridge = new CrossDeviceBridge(gateway, undefined, undefined, tempDir, localDirect);

    // Normal incremental page must not set `reset`
    const normalDirect = await localDirect.readSessionDirect(runnerId, 'hub-reset', 10);
    expect(normalDirect.status).toBe(200);
    expect(normalDirect.body).toMatchObject({ cursor: 12, has_more: false, replies: [{ cursor: 12, text: 'ok' }] });
    expect('reset' in normalDirect.body).toBe(false);

    // Journal reset (cursor 3 < after 100) must return HTTP 200 with reset: true instead of 502 CURSOR_REGRESSION
    mode = 'reset';
    const resetDirect = await localDirect.readSessionDirect(runnerId, 'hub-reset', 100);
    expect(resetDirect.status).toBe(200);
    expect(resetDirect.body).toMatchObject({ cursor: 3, reset: true, has_more: false, replies: [] });

    const resetPc = await bridge.executeTool('pc_control', {
      action: 'read_session',
      runnerId,
      hubSessionId: 'hub-reset',
      after: 100,
    });
    expect(resetPc.ok).toBe(true);
    expect(resetPc.data).toMatchObject({
      runnerId,
      hubSessionId: 'hub-reset',
      cursor: 3,
      reset: true,
      has_more: false,
      replies: [],
    });

    // Byte-cap eviction (cursor 250 > after 10) must surface reset: true instead of an unflagged empty page
    mode = 'eviction';
    const evictDirect = await localDirect.readSessionDirect(runnerId, 'hub-reset', 10);
    expect(evictDirect.status).toBe(200);
    expect(evictDirect.body).toMatchObject({ cursor: 250, reset: true, has_more: false, replies: [] });

    const evictPc = await bridge.executeTool('pc_control', {
      action: 'read_session',
      runnerId,
      hubSessionId: 'hub-reset',
      after: 10,
    });
    expect(evictPc.ok).toBe(true);
    expect(evictPc.data).toMatchObject({
      runnerId,
      hubSessionId: 'hub-reset',
      cursor: 250,
      reset: true,
      has_more: false,
      replies: [],
    });
  });

  it('invalidates local snapshot caches immediately when readSessionDirect observes snapshot_required', async () => {
    const runnerId = 'runner-snapshot-cache-invalidation';
    let currentCursor = 100;
    let snapshotRequests = 0;

    const { port } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: { status: 'snapshot_required', snapshot: { cursor: currentCursor, sessions: [] } },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        snapshotRequests += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: currentCursor,
            sessions: [{
              hub_session_id: 'hub-cache',
              provider: 'codex',
              provider_session_id: 'prov-cache-1',
              execution_state: 'idle',
            }],
            pending_approvals: [],
            pending_questions: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversation') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'conversation',
          result: [{ role: 'assistant', text: 'snapshot-ready' }],
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const client = makeLocalDirectClient(port, runnerId);

    // Prime the 2,000 ms light snapshot cache with cursor=100
    const primed = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-cache');
    expect(primed.status).toBe(200);
    expect(primed.body.cursor).toBe(100);
    expect(snapshotRequests).toBe(1);

    // Immediate second call serves cached cursor=100 without hitting /api/snapshot again
    const cached = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-cache');
    expect(cached.status).toBe(200);
    expect(cached.body.cursor).toBe(100);
    expect(snapshotRequests).toBe(1);

    // Runner restarts and resets journal cursor to 3; readSessionDirect observes snapshot_required
    currentCursor = 3;
    const readReset = await client.readSessionDirect(runnerId, 'hub-cache', 100);
    expect(readReset.status).toBe(200);
    expect(readReset.body).toMatchObject({ cursor: 3, reset: true, has_more: false });
    expect(snapshotRequests).toBe(2);

    // Immediate snapshot fallback must refetch /api/snapshot and return fresh cursor=3
    const refreshed = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-cache');
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.cursor).toBe(3);
    expect(snapshotRequests).toBe(3);
  });
});
