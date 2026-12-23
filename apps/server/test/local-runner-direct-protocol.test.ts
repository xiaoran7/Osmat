/**
 * Unit tests for local-direct runner bridge protocol translation, session approval enrichment
 * (preserving 2.10.7 workspace backfill), generation mismatch recovery, indeterminate receipt
 * contract (`ok: false` + `error: 'indeterminate'` + `indeterminate: true`), CrossDeviceBridge
 * safety, and SSE fallback frame forwarding.
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  extractFrameHubSessionId,
  isHostGenerationMismatchCode,
  mapLocalFallbackEventFrames,
  translateLocalExecuteResponse,
} from '../src/local-runner-protocol.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('local-runner-protocol pure helpers', () => {
  it('recognizes both host_generation_mismatch and stale_host_generation', () => {
    expect(isHostGenerationMismatchCode('host_generation_mismatch')).toBe(true);
    expect(isHostGenerationMismatchCode('stale_host_generation')).toBe(true);
    expect(isHostGenerationMismatchCode('command_rejected')).toBe(false);
    expect(isHostGenerationMismatchCode(undefined)).toBe(false);
  });

  it('translates error envelopes, mismatch receipts, and indeterminate receipts with ok:false contract', () => {
    const mismatchErr = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'error', result: { code: 'host_generation_mismatch' } } },
      'runner_1',
      'hub_1',
    );
    expect(mismatchErr.result.status).toBe(409);
    expect(mismatchErr.result.body).toMatchObject({ ok: false, error: 'host_generation_mismatch' });
    expect(mismatchErr.invalidateRunnerStatus).toBe(true);
    expect(mismatchErr.invalidateSnapshots).toBe(true);

    const staleReceipt = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'receipt', result: { status: 'rejected', code: 'stale_host_generation' } } },
      'runner_1',
      'hub_1',
    );
    expect(staleReceipt.result.status).toBe(409);
    expect(staleReceipt.result.body).toMatchObject({ ok: false, error: 'stale_host_generation' });
    expect(staleReceipt.invalidateRunnerStatus).toBe(true);

    const indet = translateLocalExecuteResponse(
      {
        ok: true,
        status: 200,
        json: { type: 'receipt', result: { status: 'indeterminate', hub_session_id: 'hub_1', client_cmd_id: 'cmd_9' } },
      },
      'runner_1',
      'hub_1',
      'cmd_9',
    );
    expect(indet.result.status).toBe(200);
    expect(indet.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      error: 'indeterminate',
      indeterminate: true,
      commandId: 'cmd_9',
      runner_id: 'runner_1',
      hub_session_id: 'hub_1',
      receipt: { status: 'indeterminate', hub_session_id: 'hub_1', client_cmd_id: 'cmd_9' },
    });
    expect(indet.invalidateRunnerStatus).toBe(false);
    expect(indet.invalidateSnapshots).toBe(true);
  });

  it('forwards event, receipt, ready, and host_lost frames with session-only filtering', () => {
    const rawEvents = [
      { cursor: 11, payload: { type: 'event', event: { kind: 'approval/requested', hub_session_id: 'hub_a' } } },
      { cursor: 12, payload: { type: 'event', event: { kind: 'approval/requested', binding: { hub_session_id: 'hub_b' } } } },
      { cursor: 13, payload: { type: 'receipt', receipt: { status: 'accepted', hub_session_id: 'hub_a', result: { approval_id: 'ap_1' } } } },
      { cursor: 14, payload: { type: 'receipt', receipt: { status: 'accepted', result: { binding: { hub_session_id: 'hub_b' } } } } },
      { cursor: 15, payload: { type: 'receipt', receipt: { status: 'accepted', client_cmd_id: 'global_cmd' } } },
      { cursor: 16, payload: { type: 'ready', host_generation: 'gen-2' } },
      { cursor: 17, payload: { type: 'host_lost', reason: 'runner_restarted' } },
      { cursor: 18, payload: { type: 'unknown_noise' } },
    ];

    expect(extractFrameHubSessionId(rawEvents[3]!.payload)).toBe('hub_b');

    const filtered = mapLocalFallbackEventFrames(rawEvents, 'runner_local', 'hub_a');
    expect(filtered.map((f) => [f.cursor, f.payload.type])).toEqual([
      [11, 'event'],
      [13, 'receipt'],
      [16, 'ready'],
      [17, 'host_lost'],
    ]);
    expect(filtered.every((f) => f.runner_id === 'runner_local')).toBe(true);

    const unfiltered = mapLocalFallbackEventFrames(rawEvents, 'runner_local');
    expect(unfiltered.map((f) => f.cursor)).toEqual([11, 12, 13, 14, 15, 16, 17]);
  });
});

describe('LocalOsmatRunnerDirectClient protocol translation and enrichment', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('enriches live pending_approvals/pending_questions and preserves 2.10.7 workspaces backfill for an existing Cloud runner', async () => {
    const runnerId = 'runner_existing_1';
    const liveApproval = { approval_id: 'appr_live_1', hub_session_id: 'hub_1', tool: 'bash' };
    const liveQuestion = { question_id: 'q_live_1', hub_session_id: 'hub_1', prompt: 'Continue?' };

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: { host_generation: 'gen-2', workspaces: ['D:/Work/demo'], remote_enabled: true, remote_connected: true },
        }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: 25,
          sessions: [{ hub_session_id: 'hub_1', agent: 'codex', execution_state: 'waiting_approval' }],
          pending_approvals: [liveApproval],
          pending_questions: [liveQuestion],
        }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [{ id: 'codex', available: true }] } }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const enriched = await client.enrichRemoteSessionsResponse(
      200,
      {
        ok: true,
        runners: [
          {
            runner_id: runnerId,
            online: true,
            hello: {
              host_generation: 'gen-1',
              pending_approvals: [{ approval_id: 'stale_cloud_approval' }],
              pending_questions: [],
            },
          },
        ],
        sessions: [],
      },
      'catalog',
    );

    expect(enriched.status).toBe(200);
    const runner = (enriched.body.runners as Array<Record<string, unknown>>)[0]!;
    const hello = runner.hello as Record<string, unknown>;
    expect(hello.host_generation).toBe('gen-2');
    expect(hello.pending_approvals).toEqual([liveApproval]);
    expect(hello.pending_questions).toEqual([liveQuestion]);
    expect(Array.isArray(hello.workspaces) && (hello.workspaces as string[]).length).toBeGreaterThan(0);
    expect(Object.values((hello.workspace_labels ?? {}) as Record<string, string>)).toContain('D:/Work/demo');
  });

  it('returns HTTP 409 on host_generation_mismatch, invalidates cached status, and retries with fresh generation', async () => {
    const runnerId = 'runner_gen_retry';
    const activeGen = 'gen-2';
    let cachedGen = 'gen-1';
    let invalidateCalled = 0;
    const forceFlags: boolean[] = [];
    const seenGenerations: string[] = [];

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': 'abcdef0123456789abcdef0123456789' });
        res.end('<html></html>');
        return;
      }
      if (url.pathname === '/api/execute') {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          const body = JSON.parse(raw) as { host_generation?: string; hub_session_id?: string };
          seenGenerations.push(String(body.host_generation ?? ''));
          res.writeHead(200, JSON_HEADERS);
          if (body.host_generation !== activeGen) {
            res.end(JSON.stringify({ type: 'error', result: { code: 'host_generation_mismatch' } }));
            return;
          }
          res.end(JSON.stringify({
            type: 'receipt',
            result: { status: 'accepted', hub_session_id: body.hub_session_id, result: { approval_id: 'ap_1', response_sent: true } },
          }));
        });
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        invalidateStatusCache: () => {
          invalidateCalled += 1;
          cachedGen = activeGen;
        },
        getStatus: async (force = false) => {
          forceFlags.push(force);
          if (force) cachedGen = activeGen;
          return { running: true, port, deviceId: runnerId, hostGeneration: cachedGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const first = await client.executeCommandDirect(runnerId, {
      client_cmd_id: 'cmd_1',
      hub_session_id: 'hub_1',
      command: { action: 'resolve_approval', approval_id: 'ap_1', decision: 'approve' },
    });
    expect(first.handled).toBe(true);
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ ok: false, error: 'host_generation_mismatch' });
    expect(invalidateCalled).toBe(1);

    const second = await client.executeCommandDirect(runnerId, {
      client_cmd_id: 'cmd_1',
      hub_session_id: 'hub_1',
      command: { action: 'resolve_approval', approval_id: 'ap_1', decision: 'approve' },
    });
    expect(second.handled).toBe(true);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, local_direct: true });
    expect(seenGenerations).toEqual(['gen-1', 'gen-2']);
    expect(forceFlags).toEqual([false, true]);
  });

  it('preserves indeterminate receipt with ok:false, prevents CrossDeviceBridge false-accepted, and forwards fallback frames', async () => {
    const runnerId = 'runner_fallback_1';
    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': 'abcdef0123456789abcdef0123456789' });
        res.end('<html></html>');
        return;
      }
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-3', workspaces: ['D:/Work/app'] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: 54, sessions: [{ hub_session_id: 'hub_1', execution_state: 'idle' }] }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [{ id: 'codex', available: true }] } }));
        return;
      }
      if (url.pathname === '/api/execute') {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}') as { client_cmd_id?: string; hub_session_id?: string };
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'receipt',
            result: {
              status: 'indeterminate',
              hub_session_id: parsed.hub_session_id ?? 'hub_1',
              client_cmd_id: parsed.client_cmd_id ?? 'cmd_indet',
            },
          }));
        });
        return;
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: 54,
          events: [
            { cursor: 51, payload: { type: 'event', event: { kind: 'turn/started', hub_session_id: 'hub_1' } } },
            { cursor: 52, payload: { type: 'receipt', receipt: { status: 'accepted', hub_session_id: 'hub_1', result: { approval_id: 'ap_2', response_sent: true } } } },
            { cursor: 53, payload: { type: 'ready', host_generation: 'gen-3' } },
            { cursor: 54, payload: { type: 'host_lost', reason: 'restart' } },
          ],
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-3' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const indet = await client.executeCommandDirect(runnerId, {
      client_cmd_id: 'cmd_indet',
      hub_session_id: 'hub_1',
      command: { action: 'resolve_approval', approval_id: 'ap_2', decision: 'approve' },
    });
    expect(indet.handled).toBe(true);
    expect(indet.status).toBe(200);
    expect(indet.body).toMatchObject({
      ok: false,
      error: 'indeterminate',
      indeterminate: true,
      commandId: 'cmd_indet',
      receipt: { status: 'indeterminate', client_cmd_id: 'cmd_indet' },
    });

    // CrossDeviceBridge must NEVER report an indeterminate local-direct receipt as ok:true/accepted
    const bridge = new CrossDeviceBridge(
      {
        proxyJson: async () => ({ ok: true, status: 200, body: { cursor: 54, runners: [], sessions: [] } }),
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      {} as ConstructorParameters<typeof CrossDeviceBridge>[1],
      { isAvailable: async () => false, invoke: async () => ({ ok: false }) },
      null,
      client,
    );
    const xdevRes = await bridge.executeTool('pc_control', {
      action: 'dispatch_session',
      runnerId,
      hubSessionId: 'hub_1',
      prompt: 'check status',
    });
    expect(xdevRes.ok).toBe(false);
    expect(xdevRes.code).toBe('COMMAND_OUTCOME_UNKNOWN');
    expect((xdevRes.data as Record<string, unknown>)?.status).toBe('indeterminate');
    expect((xdevRes.data as Record<string, unknown>)?.commandId).toBeTruthy();

    const fallback = await client.fetchLocalEventsFallback(runnerId, 50, 200, 'hub_1');
    expect(fallback.handled).toBe(true);
    expect(fallback.status).toBe(200);
    expect(fallback.body.cursor).toBe(54);
    expect(fallback.body.server_cursor).toBe(54);
    const events = fallback.body.events as Array<{ cursor: number; payload: { type: string } }>;
    expect(events.map((e) => [e.cursor, e.payload.type])).toEqual([
      [51, 'event'],
      [52, 'receipt'],
      [53, 'ready'],
      [54, 'host_lost'],
    ]);
  });
});

describe('cross-device abort propagation, 404/501 split, and HTTP 499 translation', () => {
  it('translates HTTP 499 in translateLocalExecuteResponse to CLIENT_ABORTED instead of local_runner_rejected', () => {
    const plain499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: null },
      'runner_1',
      'hub_1',
    );
    expect(plain499.result.handled).toBe(true);
    expect(plain499.result.status).toBe(499);
    expect(plain499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      message: 'Client disconnected.',
    });
    expect(plain499.result.body.pre_send_abort).toBeUndefined();
    expect(plain499.invalidateRunnerStatus).toBe(false);
    expect(plain499.invalidateSnapshots).toBe(false);

    const preSend499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: { pre_send_abort: true, message: 'Aborted before send.' } },
      'runner_1',
      'hub_1',
    );
    expect(preSend499.result.status).toBe(499);
    expect(preSend499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      pre_send_abort: true,
      message: 'Aborted before send.',
    });
  });

  it('prevents dispatch after pre-abort or abort during peer discovery and propagates mid-flight abort to LocalPhoneExecutorAdapter', async () => {
    let localInvokeCalls = 0;
    let proxyCalls = 0;
    let observedSignal: AbortSignal | undefined;

    const mockAgentHub = {
      getStatusSummary: () => ({ configured: false, hasAuth: false }),
      proxyJson: async () => {
        proxyCalls += 1;
        return { ok: true, status: 200, body: {} };
      },
    } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0];

    const preAborted = new AbortController();
    preAborted.abort();

    const bridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          localInvokeCalls += 1;
          observedSignal = opts?.signal;
          return { ok: true, data: { screen: 'ok' } };
        },
      },
      null,
    );

    const preRes = await bridge.executeTool('remote_phone_control', { action: 'observe' }, { signal: preAborted.signal });
    expect(preRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(localInvokeCalls).toBe(0);
    expect(proxyCalls).toBe(0);

    // Abort triggered during listPeers must NOT proceed to invoke()
    const midListController = new AbortController();
    let midListInvokeCalls = 0;
    const midListBridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (_method: string, path: string) => {
          if (path === '/v3/remote/mobile-nodes') {
            midListController.abort();
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', online: true }] } };
          }
          if (path.includes('/invoke')) {
            midListInvokeCalls += 1;
          }
          return { ok: true, status: 200, body: { runners: [], sessions: [] } };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      {
        isAvailable: async () => true,
        invoke: async () => {
          midListInvokeCalls += 1;
          return { ok: true };
        },
      },
      null,
    );
    const midListRes = await midListBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midListController.signal },
    );
    expect(midListRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(midListInvokeCalls).toBe(0);

    // Mid-flight abort inside LocalPhoneExecutorAdapter.invoke passes signal and resolves promptly
    const midInvokeController = new AbortController();
    let releaseHungInvoke!: () => void;
    const midInvokeBridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          observedSignal = opts?.signal;
          await new Promise<void>((resolve) => {
            releaseHungInvoke = resolve;
          });
          return { ok: true };
        },
      },
      null,
    );

    const startMs = Date.now();
    const pending = midInvokeBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midInvokeController.signal },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignal).toBe(midInvokeController.signal);
    midInvokeController.abort();
    const midInvokeRes = await pending;
    releaseHungInvoke();

    expect(midInvokeRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(Date.now() - startMs).toBeLessThan(1_000);
  });

  it('forwards signal to /v3/remote/mobile-nodes/:id/invoke and strictly splits HTTP 404 vs 501 for remote_phone_control and system_status', async () => {
    let forwardedInvokeSignal: AbortSignal | undefined;
    let mobileInvokeResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'PHONE_NODE_OFFLINE',
      body: { message: 'Phone node offline.' },
    };
    let systemStatusResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'RUNNER_OFFLINE_404',
      body: { message: 'Runner missing.' },
    };

    const bridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (
          _method: string,
          path: string,
          _body?: unknown,
          opts?: { signal?: AbortSignal },
        ) => {
          if (path === '/v3/remote/sessions') return { ok: true, status: 200, body: { runners: [], sessions: [] } };
          if (path === '/v3/remote/mobile-nodes') {
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', device_name: 'Pixel', online: true }] } };
          }
          if (path === '/v3/remote/mobile-nodes/phone-1/invoke') {
            forwardedInvokeSignal = opts?.signal;
            return mobileInvokeResponse;
          }
          if (path === '/v3/remote/runners/pc-1/system') {
            return systemStatusResponse;
          }
          return { ok: false, status: 404, body: {} };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      undefined,
      null,
    );

    const reqController = new AbortController();
    const phone404Custom = await bridge.executeTool(
      'remote_phone_control',
      { nodeId: 'phone-1', action: 'observe' },
      { signal: reqController.signal },
    );
    expect(forwardedInvokeSignal).toBe(reqController.signal);
    expect(phone404Custom).toMatchObject({ ok: false, code: 'PHONE_NODE_OFFLINE', status: 404 });

    mobileInvokeResponse = { ok: false, status: 404, body: {} };
    const phone404Default = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone404Default).toMatchObject({ ok: false, code: 'MOBILE_NODE_NOT_FOUND', status: 404 });

    mobileInvokeResponse = { ok: false, status: 501, body: {} };
    const phone501 = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });

    const sys404Custom = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Custom).toMatchObject({ ok: false, code: 'RUNNER_OFFLINE_404', status: 404 });

    systemStatusResponse = { ok: false, status: 404, body: {} };
    const sys404Default = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Default).toMatchObject({ ok: false, code: 'RUNNER_NOT_FOUND', status: 404 });

    systemStatusResponse = { ok: false, status: 501, body: {} };
    const sys501 = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });
  });
});
