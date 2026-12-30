/**
 * Regression tests for local-direct snapshot_required event recovery,
 * paginated has_more propagation, and verified host_generation reconciliation.
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchSessionEventsSince } from '@xiaoran7/agenthub-remote-core';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import {
  detectBindingHostGenerationMismatch,
  translateLocalEventsResponse,
} from '../src/local-runner-protocol.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('local-runner-protocol event & host_generation helpers', () => {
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
        snapshot_required: true,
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
    expect(snapReqTopCursor.body).toMatchObject({
      truncated: true,
      events: [],
      cursor: 88,
      server_cursor: 88,
      has_more: false,
    });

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
    expect(detectBindingHostGenerationMismatch('gen-1', [])).toBe(false);
    expect(detectBindingHostGenerationMismatch('gen-1', [{ hub_session_id: 'hub_1', host_generation: '  ' }])).toBe(false);
    expect(detectBindingHostGenerationMismatch('gen-1', [{ hub_session_id: 'hub_1', host_generation: 'gen-1' }])).toBe(false);
    expect(
      detectBindingHostGenerationMismatch('gen-1', [
        { hub_session_id: 'hub_1', host_generation: 'gen-1' },
        { hub_session_id: 'hub_2', host_generation: 'gen-2' },
      ]),
    ).toBe(true);
    expect(
      detectBindingHostGenerationMismatch('gen-2', [
        { hub_session_id: 'hub_old', host_generation: 'gen-1' },
        { hub_session_id: 'hub_new', host_generation: 'gen-2' },
      ]),
    ).toBe(true);
  });
});

describe('LocalOsmatRunnerDirectClient event recovery and verified host_generation reconciliation', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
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

  it('prefers the latest verified runner status across true restarts, mixed old/new bindings, and unchanged refreshes', async () => {
    const runnerId = 'runner_gen_reconcile';
    let cachedGen = 'gen-1';
    let liveVerifiedGen: string | null = 'gen-2';
    let snapshotSessions: Array<Record<string, unknown>> = [];
    let invalidateCount = 0;
    const forceCalls: boolean[] = [];

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: 15,
          sessions: snapshotSessions,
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
        },
        getStatus: async (force = false) => {
          forceCalls.push(force);
          if (force) {
            if (!liveVerifiedGen) {
              return { running: false, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: '' };
            }
            cachedGen = liveVerifiedGen;
          }
          return { running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: cachedGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const makeSession = (hubId: string, gen: string) => ({
      hub_session_id: hubId,
      agent: 'codex',
      provider_session_id: `01950000-0000-7000-8000-${hubId.slice(-12).padStart(12, '0')}`,
      host_generation: gen,
      execution_state: 'idle',
      control_connected: false,
    });

    // 1. True restart: stale cached gen-1 + live binding gen-2 -> force refresh verifies gen-2
    cachedGen = 'gen-1';
    liveVerifiedGen = 'gen-2';
    snapshotSessions = [makeSession('hub_codex_1', 'gen-2')];
    const restarted = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }], sessions: [] },
      false,
    );
    expect(restarted.status).toBe(200);
    const restartedRunner = (restarted.body.runners as Array<Record<string, unknown>>)[0]!;
    const restartedSession = (restarted.body.sessions as Array<Record<string, unknown>>)[0]!;
    expect(restartedRunner.host_generation).toBe('gen-2');
    expect((restartedRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect((restartedSession.binding as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);

    // 2. Mixed old/new bindings while runner is already gen-2: old gen-1 listed first must NOT downgrade runner to gen-1
    cachedGen = 'gen-2';
    liveVerifiedGen = 'gen-2';
    snapshotSessions = [makeSession('hub_old_1', 'gen-1'), makeSession('hub_new_2', 'gen-2')];
    forceCalls.length = 0;
    client.invalidateAccountCaches();
    const mixedAlreadyNew = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }], sessions: [] },
      false,
    );
    const mixedNewRunner = (mixedAlreadyNew.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(mixedNewRunner.host_generation).toBe('gen-2');
    expect((mixedNewRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(forceCalls).toEqual([false, true]);

    // 3. Mixed old/new bindings after true restart (stale cached gen-1): force refresh advances runner to gen-2
    cachedGen = 'gen-1';
    liveVerifiedGen = 'gen-2';
    snapshotSessions = [makeSession('hub_old_1', 'gen-1'), makeSession('hub_new_2', 'gen-2')];
    forceCalls.length = 0;
    client.invalidateAccountCaches();
    const mixedRestarted = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }], sessions: [] },
      false,
    );
    const mixedRestartedRunner = (mixedRestarted.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(mixedRestartedRunner.host_generation).toBe('gen-2');
    expect((mixedRestartedRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(forceCalls).toEqual([false, true]);

    // 4. Refresh confirms generation unchanged (runner is gen-2, only stale gen-1 binding present): stays gen-2
    cachedGen = 'gen-2';
    liveVerifiedGen = 'gen-2';
    snapshotSessions = [makeSession('hub_stale_only', 'gen-1')];
    forceCalls.length = 0;
    client.invalidateAccountCaches();
    const unchanged = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }], sessions: [] },
      false,
    );
    const unchangedRunner = (unchanged.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(unchangedRunner.host_generation).toBe('gen-2');
    expect((unchangedRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(forceCalls).toEqual([false, true]);

    // 5. Refresh fails to verify live status (returns null): keeps last verified status gen-2 instead of stale binding gen-1
    cachedGen = 'gen-2';
    liveVerifiedGen = null;
    snapshotSessions = [makeSession('hub_stale_only', 'gen-1')];
    forceCalls.length = 0;
    client.invalidateAccountCaches();
    const refreshUnavailable = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }], sessions: [] },
      false,
    );
    const unavailableRunner = (refreshUnavailable.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(unavailableRunner.host_generation).toBe('gen-2');
    expect(forceCalls).toEqual([false, true]);
  });

  it('reconciles host_generation and invalidates sidecar cache in fetchLiveSnapshot and live enrichment', async () => {
    const runnerId = 'runner_live_gen_reconcile';
    let cachedGen = 'gen-1';
    let liveVerifiedGen: string | null = 'gen-2';
    let statusHttpCode = 200;
    let statusBody: Record<string, unknown> = { host_generation: 'gen-1', workspaces: [] };
    let snapshotSessions: Array<Record<string, unknown>> = [];
    let snapshotCalls = 0;
    let invalidateCount = 0;
    let onSnapshotRequest: (() => void) | null = null;
    const forceCalls: boolean[] = [];

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/status') {
        res.writeHead(statusHttpCode, JSON_HEADERS);
        res.end(JSON.stringify(statusBody));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        onSnapshotRequest?.();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          cursor: 21,
          sessions: snapshotSessions,
          pending_approvals: [],
          pending_questions: [],
        }));
        return;
      }
      if (url.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ candidates: [], available_agents: [] }));
        return;
      }
      if (url.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ models: [] }));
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
        },
        getStatus: async (force = false) => {
          forceCalls.push(force);
          if (force) {
            if (!liveVerifiedGen) {
              return { running: false, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: '' };
            }
            cachedGen = liveVerifiedGen;
          }
          return { running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: cachedGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const makeSession = (hubId: string, gen: string) => ({
      hub_session_id: hubId,
      agent: 'codex',
      provider_session_id: `01950000-0000-7000-8000-${hubId.slice(-12).padStart(12, '0')}`,
      host_generation: gen,
      execution_state: 'running',
      control_connected: true,
    });

    // 1. /api/status 503 with gen-2 bindings -> invalidates sidecar cache, refreshes to gen-2, and caches live snapshot
    cachedGen = 'gen-1';
    liveVerifiedGen = 'gen-2';
    statusHttpCode = 503;
    statusBody = { error: 'service_unavailable' };
    snapshotSessions = [makeSession('hub_live_1', 'gen-2')];
    const snap503 = await client.fetchLiveSnapshot();
    expect(snap503?.hostGeneration).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);
    const callsAfterFirst = snapshotCalls;
    const cachedFollowup = await client.fetchLiveSnapshot();
    expect(cachedFollowup?.hostGeneration).toBe('gen-2');
    expect(snapshotCalls).toBe(callsAfterFirst);

    // 2. /api/status returns gen-2 while cached status is gen-1 -> invalidates sidecar cache & arms force refresh
    client.invalidateAccountCaches();
    cachedGen = 'gen-1';
    liveVerifiedGen = 'gen-2';
    statusHttpCode = 200;
    statusBody = { host_generation: 'gen-2', workspaces: [] };
    snapshotSessions = [makeSession('hub_live_2', 'gen-2')];
    invalidateCount = 0;
    forceCalls.length = 0;
    const liveEnriched = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }], sessions: [] },
      'live',
    );
    const liveRunner = (liveEnriched.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(liveRunner.host_generation).toBe('gen-2');
    expect((liveRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);
    expect(cachedGen).toBe('gen-2');
    // Sidecar already converged to gen-2 during reconciliation; subsequent lookup uses cached gen-2 status
    expect(await client.resolveLocalRunnerId()).toBe(runnerId);
    expect(forceCalls).toEqual([false, true, false]);
    expect(cachedGen).toBe('gen-2');

    // 3. Mixed old (gen-1) and new (gen-2) bindings: already gen-2 runner must NOT downgrade to gen-1
    client.invalidateAccountCaches();
    cachedGen = 'gen-2';
    liveVerifiedGen = 'gen-2';
    statusHttpCode = 503;
    statusBody = { error: 'service_unavailable' };
    snapshotSessions = [makeSession('hub_old_1', 'gen-1'), makeSession('hub_new_2', 'gen-2')];
    invalidateCount = 0;
    forceCalls.length = 0;
    const mixedLive = await client.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }], sessions: [] },
      'live',
    );
    const mixedRunner = (mixedLive.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(mixedRunner.host_generation).toBe('gen-2');
    expect((mixedRunner.hello as Record<string, unknown>).host_generation).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);

    // 4. Failed refresh fallback: keeps last verified gen-2 instead of downgrading to stale gen-1 binding
    client.invalidateAccountCaches();
    cachedGen = 'gen-2';
    liveVerifiedGen = null;
    statusHttpCode = 503;
    statusBody = { error: 'service_unavailable' };
    snapshotSessions = [makeSession('hub_stale_only', 'gen-1')];
    invalidateCount = 0;
    forceCalls.length = 0;
    const failedRefreshSnap = await client.fetchLiveSnapshot();
    expect(failedRefreshSnap?.hostGeneration).toBe('gen-2');
    expect(invalidateCount).toBe(1);
    expect(forceCalls).toEqual([false, true]);

    // 5. Concurrent external invalidation during fetchLiveSnapshot must prevent caching stale result
    client.invalidateAccountCaches();
    cachedGen = 'gen-1';
    liveVerifiedGen = 'gen-2';
    statusHttpCode = 503;
    statusBody = { error: 'service_unavailable' };
    snapshotSessions = [makeSession('hub_race_1', 'gen-2')];
    onSnapshotRequest = () => {
      onSnapshotRequest = null;
      client.invalidateAccountCaches();
    };
    const racedSnap = await client.fetchLiveSnapshot();
    expect(racedSnap?.hostGeneration).toBe('gen-2');
    const callsAfterRace = snapshotCalls;
    await client.fetchLiveSnapshot();
    expect(snapshotCalls).toBe(callsAfterRace + 1);
  });

  it('routes GET /v3/remote/events?after=0 to /api/events first and gates disk snapshot fallback to osmat_snapshot=1 or idle empty catchup', async () => {
    const runnerId = 'runner_events_gate_1';
    const hubId = 'hub_live_gate_1';
    let execState = 'running';
    let turnId: string | null = 'turn-live-1';
    let emitEvents = true;
    let eventsHits = 0;
    let convHits = 0;

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, JSON_HEADERS);
      if (url.pathname === '/api/snapshot') {
        res.end(JSON.stringify({
          cursor: 120,
          sessions: [{
            hub_session_id: hubId,
            provider_session_id: '01950000-0000-7000-8000-000000000902',
            agent: 'codex',
            execution_state: execState,
            current_turn_id: turnId,
          }],
        }));
        return;
      }
      if (url.pathname === '/api/conversation') {
        convHits += 1;
        res.end(JSON.stringify({ result: [{ id: 'd1', kind: 'assistant', text: 'disk snapshot' }] }));
        return;
      }
      if (url.pathname === '/api/events') {
        eventsHits += 1;
        res.end(JSON.stringify(
          emitEvents
            ? {
                status: 'events',
                cursor: 121,
                has_more: false,
                events: [{ cursor: 121, payload: { type: 'event', event: { kind: 'turn/started', hub_session_id: hubId } } }],
              }
            : { status: 'events', cursor: 0, has_more: false, events: [] },
        ));
        return;
      }
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const runnerPort = (mockRunner.address() as AddressInfo).port;

    const runnerSidecar = {
      getStatus: async () => ({ running: true, port: runnerPort, deviceId: runnerId, hostGeneration: 'gen-2' }),
      getCandidateLocalWebTokens: () => [],
    };
    const localRunnerDirect = new LocalOsmatRunnerDirectClient({
      runnerSidecar: runnerSidecar as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
    const ctx = {
      workspaceBrowser: { resolveRegisteredWorkspacePath: () => null },
      agentHubClient: { getStatusSummary: () => ({ configured: false }) },
      runnerSidecar,
      localRunnerDirect,
      productStore: {},
    } as unknown as AgentHubRouteContext;

    const apiServer = createServer((req, res) => {
      void handleEmbeddedAgentHubRoute(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), ctx);
    });
    servers.push(apiServer);
    await new Promise<void>((done) => apiServer.listen(0, '127.0.0.1', () => done()));
    const base = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/v3/remote/events?runner=${runnerId}&hub=${hubId}&after=0`;

    // 1) Normal after=0 during active turn queries /api/events directly without hitting /api/conversation
    const liveRes = await (await fetch(base)).json() as { cursor: number; events: Array<{ payload: { event: { kind: string } } }> };
    expect(eventsHits).toBe(1);
    expect(convHits).toBe(0);
    expect(liveRes.cursor).toBe(121);
    expect(liveRes.events[0]?.payload.event.kind).toBe('turn/started');

    // 2) Empty /api/events while binding is active skips disk snapshot fallback
    emitEvents = false;
    const activeEmpty = await (await fetch(base)).json() as { cursor: number; events: unknown[] };
    expect(eventsHits).toBe(2);
    expect(convHits).toBe(0);
    expect(activeEmpty.events).toEqual([]);

    // 3) Empty /api/events while binding is idle falls back to disk snapshot
    execState = 'idle';
    turnId = null;
    localRunnerDirect.invalidateSnapshotCaches();
    const idleSnap = await (await fetch(base)).json() as { cursor: number; events: Array<{ payload: { event: { kind: string } } }> };
    expect(eventsHits).toBe(3);
    expect(convHits).toBe(1);
    expect(idleSnap.cursor).toBe(120);
    expect(idleSnap.events[0]?.payload.event.kind).toBe('history/snapshot');

    // 4) Explicit osmat_snapshot=1 still takes fast disk preview shortcut without hitting /api/events
    const previewSnap = await (await fetch(`${base}&osmat_snapshot=1`)).json() as { cursor: number; events: Array<{ payload: { event: { kind: string } } }> };
    expect(eventsHits).toBe(3);
    expect(convHits).toBe(2);
    expect(previewSnap.cursor).toBe(120);
    expect(previewSnap.events[0]?.payload.event.kind).toBe('history/snapshot');
  });

  const makeFetchClient = (runnerId: string, fetchImpl: typeof fetch) =>
    new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: runnerId, hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl,
    });

  it('clamps /api/events limit to 256 and drains >256 events without runner has_more', async () => {
    const runnerId = 'runner_cap_256';
    const seenQueries: string[] = [];
    const totalEvents = 300;
    const client = makeFetchClient(runnerId, async (url) => {
      const u = new URL(String(url));
      seenQueries.push(`${u.pathname}${u.search}`);
      const after = Number(u.searchParams.get('after') ?? '0');
      const reqLimit = Math.max(1, Math.min(256, Number(u.searchParams.get('limit') ?? '256')));
      const events = [];
      for (let c = after + 1; c <= Math.min(totalEvents, after + reqLimit); c += 1) {
        events.push({ cursor: c, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: 'hub_300', delta: `e${c}` } } });
      }
      const cursor = events.length ? events[events.length - 1]!.cursor : after;
      return new Response(JSON.stringify({ type: 'events', result: { status: 'events', cursor, events } }), { status: 200, headers: JSON_HEADERS });
    });

    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const syncRes = await fetchSessionEventsSince({
      startCursor: 0,
      pageLimit: 1000,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 1000, 'hub_300');
        return {
          events: (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [],
          truncated: res.body.truncated === true,
          has_more: res.body.has_more === true,
        } as never;
      },
    });

    expect(seenQueries).toEqual(['/api/events?after=0&limit=256', '/api/events?after=256&limit=256']);
    expect(syncRes.nextHttpCursor).toBe(300);
    expect(accumulated).toHaveLength(300);
    expect(accumulated[299]?.cursor).toBe(300);
  });

  it('skips empty cross-session 256-event pages server-side and caps at 8 raw pages without stalling', async () => {
    const runnerId = 'runner_skip_empty';
    const seenAfter: number[] = [];
    let matchAtCursor = 520;
    const client = makeFetchClient(runnerId, async (url) => {
      const u = new URL(String(url));
      const after = Number(u.searchParams.get('after') ?? '0');
      seenAfter.push(after);
      const end = Math.min(matchAtCursor > 0 ? matchAtCursor : 2560, after + 256);
      const events = [];
      for (let c = after + 1; c <= end; c += 1) {
        events.push({ cursor: c, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: c === matchAtCursor ? 'hub_target' : 'hub_other' } } });
      }
      return new Response(JSON.stringify({ type: 'events', result: { status: 'events', cursor: end, events } }), { status: 200, headers: JSON_HEADERS });
    });

    // 1) Skips 2 empty cross-session pages (1..256, 257..512) and returns matching event at 520
    const found = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_target');
    expect(found.status).toBe(200);
    expect(seenAfter).toEqual([0, 256, 512]);
    expect((found.body.events as Array<{ cursor: number }>).map((e) => e.cursor)).toEqual([520]);
    expect(found.body.cursor).toBe(520);
    expect(found.body.has_more).toBe(false);

    // 2) 9 empty pages before target at cursor 2310 -> first call stops at 8 raw pages (2048) with has_more: false,
    //    and the next fetch resumes from returned cursor 2048 to recover cursor 2310
    matchAtCursor = 2310;
    seenAfter.length = 0;
    const capped = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_target');
    expect(capped.status).toBe(200);
    expect(seenAfter).toEqual([0, 256, 512, 768, 1024, 1280, 1536, 1792]);
    expect(capped.body.events).toEqual([]);
    expect(capped.body.cursor).toBe(2048);
    expect(capped.body.server_cursor).toBe(2048);
    expect(capped.body.truncated).toBe(true);
    expect(capped.body.snapshot_required).toBe(true);
    expect(capped.body.has_more).toBe(false);

    seenAfter.length = 0;
    const resumed = await client.fetchLocalEventsFallback(runnerId, capped.body.cursor as number, 1000, 'hub_target');
    expect(resumed.status).toBe(200);
    expect(seenAfter).toEqual([2048, 2304]);
    expect((resumed.body.events as Array<{ cursor: number }>).map((e) => e.cursor)).toEqual([2310]);
    expect(resumed.body.cursor).toBe(2310);
    expect(resumed.body.server_cursor).toBe(2310);
    expect(resumed.body.has_more).toBe(false);
  });

  it('reconciles tail indeterminate receipts past cursor 200/256, drains forward pages, and handles snapshot_required', async () => {
    const runnerId = 'runner_tail_receipts';
    const seenPaths: string[] = [];
    let snapshotCursor = 220;
    let eventsMode: 'c205' | 'c405_forward' | 'snapshot_required' = 'c205';
    const client = makeFetchClient(runnerId, async (url, init) => {
      const u = new URL(String(url));
      seenPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') return new Response('', { status: 200, headers: { 'X-AgentHub-Csrf': '0123456789abcdef0123456789abcdef' } });
      if (u.pathname === '/api/execute') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; hub_session_id: string };
        return new Response(JSON.stringify({ type: 'receipt', result: { status: 'indeterminate', client_cmd_id: body.client_cmd_id, hub_session_id: body.hub_session_id } }), { status: 200, headers: JSON_HEADERS });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({ type: 'snapshot', result: { cursor: snapshotCursor, sessions: [{ hub_session_id: 'hub_tail', agent: 'codex', execution_state: 'idle' }] } }), { status: 200, headers: JSON_HEADERS });
      }
      if (u.pathname === '/api/events') {
        const after = Number(u.searchParams.get('after') ?? '0');
        if (eventsMode === 'snapshot_required') {
          return new Response(JSON.stringify({ type: 'events', result: { status: 'snapshot_required', snapshot: { cursor: snapshotCursor } } }), { status: 200, headers: JSON_HEADERS });
        }
        if (eventsMode === 'c205') {
          return new Response(JSON.stringify({ type: 'events', result: { status: 'events', cursor: 220, events: [{ cursor: 205, payload: { type: 'receipt', receipt: { client_cmd_id: 'cmd-takeover-205', hub_session_id: 'hub_tail', status: 'accepted' } } }] } }), { status: 200, headers: JSON_HEADERS });
        }
        if (after < 400) {
          const filler = Array.from({ length: 200 }, (_, i) => ({ cursor: after + 1 + i, payload: { type: 'event', event: { kind: 'item/delta', hub_session_id: 'hub_tail' } } }));
          return new Response(JSON.stringify({ type: 'events', result: { status: 'events', cursor: after + 200, events: filler } }), { status: 200, headers: JSON_HEADERS });
        }
        return new Response(JSON.stringify({ type: 'events', result: { status: 'events', cursor: 405, events: [{ cursor: 405, payload: { type: 'receipt', receipt: { client_cmd_id: 'cmd-post-snap-405', hub_session_id: 'hub_tail', status: 'accepted' } } }] } }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response('{}', { status: 404 });
    });

    // 1) Receipt at cursor 205 (past old 200 cap) reconciled via cursor-anchored tail lookup
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-takeover-205', hub_session_id: 'hub_tail', command: { action: 'takeover' } });
    seenPaths.length = 0;
    const d1 = await client.fetchLocalSessionDetailFallback(runnerId, 'hub_tail');
    expect(d1.status).toBe(200);
    expect(seenPaths).toEqual(['/api/snapshot', '/api/events?after=0&limit=200']);
    expect((d1.body.commands as Array<{ receipt: { client_cmd_id: string; status: string } }>).find((c) => c.receipt.client_cmd_id === 'cmd-takeover-205')?.receipt.status).toBe('accepted');

    // 2) Snapshot at cursor 400 -> starts from anchor lookback (220-20=200), drains forward page after=400, reconciles cursor 405
    snapshotCursor = 400;
    eventsMode = 'c405_forward';
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-post-snap-405', hub_session_id: 'hub_tail', command: { action: 'release' } });
    seenPaths.length = 0;
    const d2 = await client.fetchLocalSessionDetailFallback(runnerId, 'hub_tail');
    expect(d2.status).toBe(200);
    expect(seenPaths).toEqual(['/api/snapshot', '/api/events?after=200&limit=200', '/api/events?after=400&limit=200']);
    expect((d2.body.commands as Array<{ receipt: { client_cmd_id: string; status: string } }>).find((c) => c.receipt.client_cmd_id === 'cmd-post-snap-405')?.receipt.status).toBe('accepted');

    // 3) snapshot_required stops gracefully after bounded tail retries without failing session detail
    snapshotCursor = 600;
    eventsMode = 'snapshot_required';
    await client.executeCommandDirect(runnerId, { client_cmd_id: 'cmd-snap-req', hub_session_id: 'hub_tail', command: { action: 'takeover' } });
    seenPaths.length = 0;
    const d3 = await client.fetchLocalSessionDetailFallback(runnerId, 'hub_tail');
    expect(d3.status).toBe(200);
    expect(d3.body.ok).toBe(true);
    expect(seenPaths).toEqual([
      '/api/snapshot',
      '/api/events?after=385&limit=200',
      '/api/events?after=400&limit=200',
      '/api/events?after=550&limit=200',
    ]);
  });
});
