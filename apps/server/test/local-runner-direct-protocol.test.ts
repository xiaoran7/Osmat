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
import { fetchSessionEventsSince } from '@xiaoran7/agenthub-remote-core';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  detectBindingHostGenerationMismatch,
  extractFrameHubSessionId,
  isHostGenerationMismatchCode,
  mapLocalFallbackEventFrames,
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

  it('translates EventsAfter::SnapshotRequired to truncated:true and propagates has_more accurately', () => {
    const snapReq = translateLocalEventsResponse(
      { type: 'events', result: { status: 'snapshot_required', snapshot: { cursor: 120, sessions: [] } } },
      'runner_1',
      40,
      200,
      'hub_1',
    );
    expect(snapReq).toEqual({
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        truncated: true,
        events: [],
        cursor: 120,
        server_cursor: 120,
        has_more: false,
      },
    });

    const snapReqTopCursor = translateLocalEventsResponse(
      { status: 'snapshot_required', cursor: 88 },
      'runner_1',
      40,
      200,
    );
    expect(snapReqTopCursor.body).toMatchObject({ truncated: true, events: [], cursor: 88, server_cursor: 88, has_more: false });

    const saturated = translateLocalEventsResponse(
      {
        status: 'events',
        cursor: 12,
        events: [
          { cursor: 11, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: 'hub_1' } } },
          { cursor: 12, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: 'hub_1' } } },
        ],
      },
      'runner_1',
      10,
      2,
      'hub_1',
    );
    expect(saturated.body.has_more).toBe(true);
    expect(saturated.body.truncated).toBeUndefined();

    const explicitMore = translateLocalEventsResponse(
      { status: 'events', cursor: 11, has_more: true, events: [{ cursor: 11, payload: { type: 'ready' } }] },
      'runner_1',
      10,
      200,
    );
    expect(explicitMore.body.has_more).toBe(true);

    const partial = translateLocalEventsResponse(
      { status: 'events', cursor: 11, events: [{ cursor: 11, payload: { type: 'ready' } }] },
      'runner_1',
      10,
      200,
    );
    expect(partial.body.has_more).toBe(false);
  });

  it('detects host_generation mismatches between cached status and live snapshot bindings', () => {
    expect(detectBindingHostGenerationMismatch('gen-1', [])).toBeNull();
    expect(detectBindingHostGenerationMismatch('gen-1', [{ hub_session_id: 'hub_1', host_generation: '  ' }])).toBeNull();
    expect(detectBindingHostGenerationMismatch('gen-1', [{ hub_session_id: 'hub_1', host_generation: 'gen-1' }])).toBeNull();
    expect(
      detectBindingHostGenerationMismatch('gen-1', [
        { hub_session_id: 'hub_1', host_generation: 'gen-1' },
        { hub_session_id: 'hub_2', host_generation: 'gen-2' },
      ]),
    ).toBe('gen-2');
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

  it('recovers from snapshot_required and drains saturated event pages without stalling or dropping events', async () => {
    const runnerId = 'runner_events_recovery';
    const seenAfter: number[] = [];

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        seenAfter.push(after);
        res.writeHead(200, JSON_HEADERS);
        if (after === 50) {
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'snapshot_required', snapshot: { cursor: 100, sessions: [] } },
          }));
          return;
        }
        if (after === 0) {
          res.end(JSON.stringify({
            type: 'events',
            result: {
              status: 'events',
              cursor: 2,
              events: [
                { cursor: 1, payload: { type: 'event', event: { kind: 'turn/started', hub_session_id: 'hub_1' } } },
                { cursor: 2, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: 'hub_1', delta: 'a' } } },
              ],
            },
          }));
          return;
        }
        res.end(JSON.stringify({
          type: 'events',
          result: {
            status: 'events',
            cursor: 3,
            events: [
              { cursor: 3, payload: { type: 'event', event: { kind: 'turn/completed', hub_session_id: 'hub_1' } } },
            ],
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
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const syncRes = await fetchSessionEventsSince({
      startCursor: 50,
      pageLimit: 200,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 2, 'hub_1');
        return {
          events: (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [],
          truncated: res.body.truncated === true,
          has_more: res.body.has_more === true,
        } as never;
      },
    });

    expect(syncRes.truncatedReset).toBe(true);
    expect(syncRes.nextHttpCursor).toBe(3);
    expect(seenAfter).toEqual([50, 0, 2]);
    expect(accumulated.map((e) => e.cursor)).toEqual([1, 2, 3]);
  });

  it('reconciles stale 3-second hostGeneration cache against live /api/snapshot bindings in fetchLocalSnapshotLight', async () => {
    const runnerId = 'runner_gen_reconcile';
    let cachedGen = 'gen-1';
    let sidecarRefreshesToNew = true;
    let invalidateCount = 0;
    const forceCalls: boolean[] = [];

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: 15,
          sessions: [
            {
              hub_session_id: 'hub_codex_1',
              agent: 'codex',
              provider_session_id: '01950000-0000-7000-8000-000000000001',
              host_generation: 'gen-2',
              execution_state: 'idle',
              control_connected: false,
            },
          ],
          pending_approvals: [],
          pending_questions: [],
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
        invalidateStatusCache: () => {
          invalidateCount += 1;
          if (sidecarRefreshesToNew) cachedGen = 'gen-2';
        },
        getStatus: async (force = false) => {
          forceCalls.push(force);
          if (force && sidecarRefreshesToNew) cachedGen = 'gen-2';
          return { running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: cachedGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const enriched = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }], sessions: [] },
      false,
    );
    expect(enriched.status).toBe(200);
    const runner = (enriched.body.runners as Array<Record<string, unknown>>)[0]!;
    const session = (enriched.body.sessions as Array<Record<string, unknown>>)[0]!;
    expect(runner.host_generation).toBe('gen-2');
    expect((runner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect((session.binding as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);

    // Fallback when sidecar status refresh still returns the old generation
    cachedGen = 'gen-1';
    sidecarRefreshesToNew = false;
    client.invalidateAccountCaches();
    const fallbackEnriched = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }], sessions: [] },
      false,
    );
    const fallbackRunner = (fallbackEnriched.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(fallbackRunner.host_generation).toBe('gen-2');
  });
});
