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
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import {
  extractFrameHubSessionId,
  isHostGenerationMismatchCode,
  isLocalBindingTurnActive,
  mapLocalFallbackEventFrames,
  resolveCrossIdSessionPrecedence,
  translateLocalEventsResponse,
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

  it('translates snapshot_required with newer or missing snapshot.cursor to v3 truncated reset', () => {
    const withNewerCursor = translateLocalEventsResponse(
      { ok: true, result: { status: 'snapshot_required', snapshot: { cursor: 512, sessions: [] } } },
      'runner_1',
      42,
      200,
      'hub_1',
    );
    expect(withNewerCursor).toEqual({
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        truncated: true,
        snapshot_required: true,
        events: [],
        cursor: 512,
        server_cursor: 512,
        has_more: false,
      },
    });

    const missingCursor = translateLocalEventsResponse(
      { ok: true, result: { status: 'snapshot_required', snapshot: { sessions: [] } } },
      'runner_1',
      42,
      200,
    );
    expect(missingCursor.body).toMatchObject({
      ok: true,
      local_direct: true,
      truncated: true,
      snapshot_required: true,
      events: [],
      cursor: 42,
      server_cursor: 42,
      has_more: false,
    });

    const invalidCursor = translateLocalEventsResponse(
      { ok: true, result: { status: 'snapshot_required', snapshot: { cursor: -7 } } },
      'runner_1',
      42,
      200,
    );
    expect(invalidCursor.body.cursor).toBe(42);
    expect(invalidCursor.body.server_cursor).toBe(42);
    expect(invalidCursor.body.truncated).toBe(true);
    expect(invalidCursor.body.snapshot_required).toBe(true);
  });

  it('detects active local turns and enforces generation-first cross-ID precedence', () => {
    expect(isLocalBindingTurnActive({ execution_state: 'running' })).toBe(true);
    expect(isLocalBindingTurnActive({ execution_state: 'awaiting_permission' })).toBe(true);
    expect(isLocalBindingTurnActive({ execution_state: 'idle', current_turn_id: 'turn-1' })).toBe(true);
    expect(isLocalBindingTurnActive({ execution_state: 'idle', current_turn_id: null })).toBe(false);
    const base = { incomingStale: false, incomingNewer: false, prevPriorityScore: 7, incomingPriorityScore: 1 };
    expect(resolveCrossIdSessionPrecedence({ ...base, prevHostGen: 'gen-1', liveHostGen: 'gen-2' })).toEqual({ keepExisting: false, stampLiveHostGen: false, prevGenerationStale: true });
    expect(resolveCrossIdSessionPrecedence({ ...base, prevHostGen: 'gen-2', liveHostGen: 'gen-2' })).toEqual({ keepExisting: true, stampLiveHostGen: true, prevGenerationStale: false });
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

  it('starts a fresh fetchLiveSnapshot after 409 host_generation_mismatch instead of joining a stale in-flight promise', async () => {
    const runnerId = 'runner_inflight_409';
    let currentGen = 'gen-1';
    let discoverCalls = 0;
    let releaseFirstDiscover!: () => void;
    let notifyFirstDiscoverArrived!: () => void;
    const firstDiscoverArrived = new Promise<void>((resolve) => { notifyFirstDiscoverArrived = resolve; });
    const firstDiscoverGate = new Promise<void>((resolve) => { releaseFirstDiscover = resolve; });

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': 'abcdef0123456789abcdef0123456789' });
        res.end('<html></html>');
        return;
      }
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: currentGen, workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: currentGen === 'gen-1' ? 10 : 20, sessions: [] }));
        return;
      }
      if (url.pathname === '/api/discover') {
        discoverCalls += 1;
        const callNum = discoverCalls;
        if (callNum === 1) {
          notifyFirstDiscoverArrived();
          void firstDiscoverGate.then(() => {
            res.writeHead(200, JSON_HEADERS);
            res.end(JSON.stringify({ result: { candidates: [{ provider_session_id: 'stale_1' }], available_agents: [] } }));
          });
          return;
        }
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [{ provider_session_id: 'fresh_2' }], available_agents: [] } }));
        return;
      }
      if (url.pathname === '/api/execute') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ type: 'error', result: { code: 'host_generation_mismatch' } }));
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
        invalidateStatusCache: () => { currentGen = 'gen-2'; },
        getStatus: async (force = false) => {
          if (force) currentGen = 'gen-2';
          return { running: true, port, deviceId: runnerId, hostGeneration: currentGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const stalePromise = client.fetchLiveSnapshot();
    await firstDiscoverArrived;

    const cmdRes = await client.executeCommandDirect(runnerId, {
      client_cmd_id: 'cmd_409',
      hub_session_id: 'hub_1',
      command: { action: 'interrupt' },
    });
    expect(cmdRes.status).toBe(409);

    const freshSnap = await Promise.race([
      client.fetchLiveSnapshot(),
      new Promise<null>((_, reject) => setTimeout(() => reject(new Error('fresh fetchLiveSnapshot joined stale promise')), 1_500)),
    ]);
    expect(discoverCalls).toBe(2);
    expect(freshSnap?.hostGeneration).toBe('gen-2');
    expect(freshSnap?.cursor).toBe(20);
    expect(freshSnap?.candidates).toEqual([{ provider_session_id: 'fresh_2' }]);

    releaseFirstDiscover();
    const staleSnap = await stalePromise;
    expect(staleSnap?.cursor).toBe(10);

    const cachedAfterStale = await client.fetchLiveSnapshot();
    expect(cachedAfterStale?.hostGeneration).toBe('gen-2');
    expect(cachedAfterStale?.cursor).toBe(20);
  });

  it('invalidates localRunnerDirect snapshot caches on desktop runner start and stop routes', async () => {
    const runnerId = 'runner_lifecycle_1';
    // /api/status and /api/snapshot race. Only the cursor should depend on the snapshot count.
    const hostGeneration = 'gen-lifecycle';
    let snapshotCalls = 0;
    let invalidateStatusCalls = 0;
    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: hostGeneration, workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: snapshotCalls * 100, sessions: [] }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [] } }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const runnerPort = (mockRunner.address() as AddressInfo).port;

    const runnerSidecar = {
      invalidateStatusCache: () => { invalidateStatusCalls += 1; },
      getStatus: async () => ({ running: true, port: runnerPort, deviceId: runnerId, hostGeneration }),
      getCandidateLocalWebTokens: () => [],
      start: async () => ({ ok: true, statusCode: 200, status: { running: true, port: runnerPort } }),
      stop: async () => ({ ok: true, statusCode: 200, status: { running: false, port: runnerPort } }),
    };

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: runnerSidecar as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const routeCtx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: {},
      runnerSidecar,
      localRunnerDirect: client,
      productStore: {},
    } as unknown as AgentHubRouteContext;

    const apiServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, routeCtx).then((handled) => {
        if (!handled) {
          res.writeHead(404, JSON_HEADERS);
          res.end(JSON.stringify({ error: 'not_found' }));
        }
      });
    });
    servers.push(apiServer);
    await new Promise<void>((done) => apiServer.listen(0, '127.0.0.1', () => done()));
    const apiPort = (apiServer.address() as AddressInfo).port;
    const initial = await client.fetchLiveSnapshot();
    expect(initial?.cursor).toBe(100);
    expect(snapshotCalls).toBe(1);
    expect(invalidateStatusCalls).toBe(0);

    const startRes = await fetch(`http://127.0.0.1:${apiPort}/v1/desktop/osmat-runner/start`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(startRes.status).toBe(200);
    const afterStart = await client.fetchLiveSnapshot();
    expect(afterStart?.cursor).toBe(200);
    expect(snapshotCalls).toBe(2);
    expect(invalidateStatusCalls).toBe(1);

    const stopRes = await fetch(`http://127.0.0.1:${apiPort}/v1/desktop/osmat-runner/stop`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(stopRes.status).toBe(200);
    const afterStop = await client.fetchLiveSnapshot();
    expect(afterStop?.cursor).toBe(300);
    expect(snapshotCalls).toBe(3);
    expect(invalidateStatusCalls).toBe(2);
  });

  it('emits has_more:false and truncated:false for complete local discovery even when cloudDiscovery is partial', async () => {
    const runnerId = 'runner_discovery_auth';
    let localPartial = false;

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-5', workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ cursor: 5, sessions: [] }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          result: {
            candidates: [{ provider: 'codex', provider_session_id: 'local_1', title: 'Live', last_activity_at_ms: 2000 }],
            has_more: localPartial,
            truncated: false,
            available_agents: [{ id: 'codex', available: true }],
          },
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
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-5' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {
        getSettings: () => ({ defaultModelId: '' }),
        listSessionSummaries: () => [],
        getActiveRun: () => undefined,
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const completeRes = await client.enrichRemoteRunnerHelloResponse(
      runnerId,
      200,
      {
        ok: true,
        hello: {
          discovery: {
            candidates: [{ provider: 'codex', provider_session_id: 'cloud_1', last_activity_at_ms: 1000 }],
            has_more: true,
            truncated: true,
          },
        },
      },
      [],
    );
    const completeDiscovery = (completeRes.body.hello as Record<string, unknown>).discovery as Record<string, unknown>;
    expect(completeDiscovery.has_more).toBe(false);
    expect(completeDiscovery.truncated).toBe(false);

    localPartial = true;
    client.invalidateAccountCaches();
    const partialRes = await client.enrichRemoteRunnerHelloResponse(
      runnerId,
      200,
      {
        ok: true,
        hello: {
          discovery: {
            candidates: [],
            has_more: false,
            truncated: true,
          },
        },
      },
      [],
    );
    const partialDiscovery = (partialRes.body.hello as Record<string, unknown>).discovery as Record<string, unknown>;
    expect(partialDiscovery.has_more).toBe(true);
    expect(partialDiscovery.truncated).toBe(true);
  });

  it('returns truncated + snapshot_required and invalidates cached snapshots on snapshot_required', async () => {
    const runnerId = 'runner_snap_req_cache';
    let snapshotCalls = 0;

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-6', workspaces: [] } }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: snapshotCalls === 1 ? 42 : 512,
          sessions: [{ hub_session_id: 'hub_1', execution_state: 'idle' }],
        }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: { candidates: [], available_agents: [] } }));
        return;
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          ok: true,
          result: { status: 'snapshot_required', snapshot: { cursor: 512, sessions: [] } },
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
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-6' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const initialSnap = await client.fetchLiveSnapshot();
    expect(initialSnap?.cursor).toBe(42);
    expect(snapshotCalls).toBe(1);

    const evRes = await client.fetchLocalEventsFallback(runnerId, 42, 200, 'hub_1');
    expect(evRes).toEqual({
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        truncated: true,
        snapshot_required: true,
        events: [],
        cursor: 512,
        server_cursor: 512,
        has_more: false,
      },
    });

    const refreshedSnap = await client.fetchLiveSnapshot();
    expect(refreshedSnap?.cursor).toBe(512);
    expect(snapshotCalls).toBe(2);
  });
});
