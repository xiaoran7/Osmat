/**
 * Behavioral regression tests for runner identity fencing on local snapshot caches
 * and in-flight request coalescing (`local-runner-snapshot-cache-identity.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient, LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-direct.js';
import {
  buildLocalRunnerIdentity,
  getFreshCachedLiveCatalog,
  matchesLocalRunnerIdentity,
  selectFreshCachedLightSnapshot,
  type LocalRunnerLightSnapshot,
  type LocalRunnerLiveSnapshot,
  type VerifiedLocalRunnerStatus,
} from '../src/local-runner-snapshot-helpers.js';

const jsonReply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function createMutableStatus(initial: Partial<VerifiedLocalRunnerStatus> = {}) {
  const state: VerifiedLocalRunnerStatus = {
    running: true,
    port: 4200,
    deviceId: 'dev_1',
    deviceName: 'Workstation A',
    hostGeneration: 'gen-1',
    ...initial,
  };
  return state;
}

function createClient(status: VerifiedLocalRunnerStatus, fetchImpl: typeof fetch): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({ ...status }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {
      getSettings: () => ({ defaultModelId: '' }),
      listSessionSummaries: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
}

describe('local snapshot identity helpers', () => {
  it('shares the session read with concurrent discovery but not live takeover or a new generation', async () => {
    const status = createMutableStatus();
    const requests: string[] = [];
    const client = createClient(status, async input => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === '/api/snapshot') return jsonReply({ sessions: [], cursor: requests.length });
      if (path === '/api/status') return jsonReply({ host_generation: status.hostGeneration });
      return jsonReply({ candidates: [] });
    });
    const [sessions, catalog, takeover] = await Promise.all([
      client.fetchLocalSessionSnapshot(status),
      client.fetchLiveSnapshot(status),
      client.enrichRemoteSessionsResponse(404, {}, 'live'),
    ]);
    expect(sessions?.cursor).toBe(catalog?.cursor);
    expect(takeover.body.local_cursor).toBeGreaterThan(sessions!.cursor);
    expect(requests.filter(path => path === '/api/snapshot')).toHaveLength(2);
    expect(requests.filter(path => path === '/api/status')).toHaveLength(2);
    expect(requests.filter(path => path === '/api/discover')).toHaveLength(2);

    client.invalidateRunnerStatusCache();
    const previous = client.fetchLocalSessionSnapshot(status);
    client.invalidateRunnerStatusCache();
    const current = client.fetchLiveSnapshot(status);
    expect((await current)?.cursor).toBeGreaterThan((await previous)!.cursor);
  });

  it('matches only when runnerId, hostGeneration, and port all agree', () => {
    const base = buildLocalRunnerIdentity(createMutableStatus({ deviceId: '  ', hostGeneration: 'gen-1', port: 4200 }));
    expect(base).toEqual({ runnerId: LOCAL_UNBOUND_RUNNER_ID, hostGeneration: 'gen-1', port: 4200 });
    expect(matchesLocalRunnerIdentity(base, { runnerId: LOCAL_UNBOUND_RUNNER_ID, hostGeneration: 'gen-1', port: 4200 })).toBe(true);
    expect(matchesLocalRunnerIdentity(base, { runnerId: 'dev_1', hostGeneration: 'gen-1', port: 4200 })).toBe(false);
    expect(matchesLocalRunnerIdentity(base, { runnerId: LOCAL_UNBOUND_RUNNER_ID, hostGeneration: 'gen-2', port: 4200 })).toBe(false);
    expect(matchesLocalRunnerIdentity(base, { runnerId: LOCAL_UNBOUND_RUNNER_ID, hostGeneration: 'gen-1', port: 4201 })).toBe(false);

    const lightSnap: LocalRunnerLightSnapshot = {
      runnerId: 'dev_1', deviceName: 'PC', hostGeneration: 'gen-1', port: 4200,
      sessions: [], pendingApprovals: [], pendingQuestions: [], cursor: 1,
    };
    const liveSnap: LocalRunnerLiveSnapshot = {
      runnerId: 'dev_1', deviceName: 'PC', hostGeneration: 'gen-2', port: 4200,
      remoteEnabled: true, remoteConnected: true, workspaces: [], workspaceLabels: {},
      sessions: [], pendingApprovals: [], pendingQuestions: [], candidates: [],
      discoveryPartial: false, availableAgents: [], models: null, cursor: 2,
    };
    const now = 10_000;
    expect(getFreshCachedLiveCatalog({ at: now, snap: liveSnap }, { runnerId: 'dev_1', hostGeneration: 'gen-1', port: 4200 }, now)).toBeUndefined();
    expect(getFreshCachedLiveCatalog({ at: now, snap: liveSnap }, { runnerId: 'dev_1', hostGeneration: 'gen-2', port: 4200 }, now)).toBe(liveSnap);
    // Newer gen-1 light cache is skipped in favor of matching gen-2 live cache.
    const selected = selectFreshCachedLightSnapshot(
      { at: now + 50, snap: lightSnap },
      { at: now, snap: liveSnap },
      { runnerId: 'dev_1', hostGeneration: 'gen-2', port: 4200 },
      now + 100,
    );
    expect(selected?.hostGeneration).toBe('gen-2');
    expect(selected?.cursor).toBe(2);
  });
});

describe('LocalOsmatRunnerDirectClient snapshot cache identity enforcement', () => {
  it('invalidates cached gen-1 snapshot after gen-1 -> gen-2 restart within 2s and preserves Cloud running state', async () => {
    const status = createMutableStatus({ deviceId: 'dev_1', hostGeneration: 'gen-1', port: 4200 });
    let snapshotCalls = 0;
    const client = createClient(status, async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/snapshot') {
        snapshotCalls += 1;
        return jsonReply({
          cursor: snapshotCalls,
          sessions: [
            {
              hub_session_id: 'hub-1',
              provider_session_id: 'codex-thread-1',
              provider: 'codex',
              host_generation: status.hostGeneration,
              execution_state: 'idle',
              control_connected: false,
              current_turn_id: null,
              last_activity_at_ms: 1_700_000_010_000,
            },
          ],
          pending_approvals: [],
          pending_questions: [],
        });
      }
      return jsonReply({ result: {} });
    });

    // 1. Prime cachedLightSnap at gen-1.
    const prime = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      cursor: 10,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    });
    expect(prime.status).toBe(200);
    expect(snapshotCalls).toBe(1);

    // 2. Restart to gen-2 within 2s while Cloud reports an active running session at gen-2.
    status.hostGeneration = 'gen-2';
    const enriched = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      cursor: 20,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [
        {
          runner_id: 'dev_1',
          hub_session_id: 'hub-1',
          provider_session_id: 'codex-thread-1',
          provider: 'codex',
          online: true,
          host_generation: 'gen-2',
          execution_state: 'running',
          control_connected: true,
          current_turn_id: 'turn-gen2',
          last_activity_at_ms: 1_700_000_090_000,
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: 'codex-thread-1',
            host_generation: 'gen-2',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-gen2',
            last_activity_at_ms: 1_700_000_090_000,
          },
        },
      ],
    });

    expect(snapshotCalls).toBe(2);
    const runners = enriched.body.runners as Array<Record<string, unknown>>;
    const sessions = enriched.body.sessions as Array<Record<string, unknown>>;
    expect(runners).toHaveLength(1);
    expect(runners[0]?.host_generation).toBe('gen-2');
    expect((runners[0]?.hello as Record<string, unknown>)?.host_generation).toBe('gen-2');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      hub_session_id: 'hub-1',
      host_generation: 'gen-2',
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-gen2',
    });
  });

  it('emits one dev_1 entry after binding local-osmat-runner -> dev_1 within 2s across sessions and hello', async () => {
    const status = createMutableStatus({ deviceId: '', hostGeneration: 'gen-1', port: 4200 });
    let snapshotCalls = 0;
    const client = createClient(status, async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') {
        return jsonReply({ result: { host_generation: status.hostGeneration, workspaces: ['/repo'] } });
      }
      if (path === '/api/snapshot') {
        snapshotCalls += 1;
        return jsonReply({ cursor: snapshotCalls, sessions: [], pending_approvals: [], pending_questions: [] });
      }
      if (path === '/api/discover') {
        return jsonReply({ result: { candidates: [], available_agents: [] } });
      }
      return jsonReply({ result: {} });
    });

    // Prime live & light caches while unbound (local-osmat-runner).
    const unboundLive = await client.fetchLiveSnapshot();
    expect(unboundLive?.runnerId).toBe(LOCAL_UNBOUND_RUNNER_ID);
    const unboundSessions = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: LOCAL_UNBOUND_RUNNER_ID, online: true }],
      sessions: [],
    });
    expect((unboundSessions.body.runners as Array<Record<string, unknown>>)[0]?.runner_id).toBe(LOCAL_UNBOUND_RUNNER_ID);

    // Bind runner to dev_1 within 2s.
    status.deviceId = 'dev_1';
    const boundSessions = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    });
    const boundRunners = boundSessions.body.runners as Array<Record<string, unknown>>;
    expect(boundRunners).toHaveLength(1);
    expect(boundRunners[0]?.runner_id).toBe('dev_1');

    const boundHello = await client.enrichRemoteRunnerHelloResponse(
      'dev_1',
      200,
      { ok: true, runner_id: 'dev_1', hello: { host_generation: 'gen-1' } },
      [],
    );
    expect(boundHello.status).toBe(200);
    expect(boundHello.body.runner_id).toBe('dev_1');
  });

  it('invalidates cached light, live, and catalog snapshots when port changes within 2s', async () => {
    const status = createMutableStatus({ deviceId: 'dev_1', hostGeneration: 'gen-1', port: 4200 });
    const portsHit: number[] = [];
    const client = createClient(status, async (input) => {
      const url = new URL(String(input));
      const port = Number(url.port);
      portsHit.push(port);
      if (url.pathname === '/api/status') {
        return jsonReply({ result: { host_generation: 'gen-1', workspaces: [`/ws-${port}`] } });
      }
      if (url.pathname === '/api/snapshot') {
        return jsonReply({
          cursor: port,
          sessions: [
            {
              hub_session_id: `hub-${port}`,
              provider_session_id: `codex-${port}`,
              provider: 'codex',
              host_generation: 'gen-1',
              execution_state: 'idle',
              control_connected: false,
            },
          ],
          pending_approvals: [],
          pending_questions: [],
        });
      }
      if (url.pathname === '/api/discover') {
        return jsonReply({ result: { candidates: [], available_agents: [] } });
      }
      return jsonReply({ result: {} });
    });

    // Prime live cache on port 4200.
    const snap4200 = await client.fetchLiveSnapshot();
    expect(snap4200?.port).toBe(4200);
    expect(Object.values(snap4200?.workspaceLabels ?? {})).toEqual(['/ws-4200']);

    // Switch port to 4201 within 2s.
    status.port = 4201;
    const listed = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    });
    const listedRunner = (listed.body.runners as Array<Record<string, unknown>>)[0]!;
    const listedHello = listedRunner.hello as Record<string, unknown>;
    expect(listed.body.local_cursor).toBe(4201);
    // Must not attach port 4200's cached live catalog workspaces onto port 4201's runner entry.
    expect(listedHello.workspaces).toBeUndefined();

    const snap4201 = await client.fetchLiveSnapshot();
    expect(snap4201?.port).toBe(4201);
    expect(Object.values(snap4201?.workspaceLabels ?? {})).toEqual(['/ws-4201']);
    expect(portsHit).toContain(4201);
  });

  it('does not coalesce a gen-2 caller onto an in-flight gen-1 light or live snapshot fetch', async () => {
    const status = createMutableStatus({ deviceId: 'dev_1', hostGeneration: 'gen-1', port: 4200 });
    let lightReqCount = 0;
    let releaseGen1Light!: (res: Response) => void;
    let sawGen1Light!: () => void;
    const gen1LightStarted = new Promise<void>((resolve) => { sawGen1Light = resolve; });
    const pendingGen1Light = new Promise<Response>((resolve) => { releaseGen1Light = resolve; });

    const lightClient = createClient(status, async (input) => {
      if (new URL(String(input)).pathname === '/api/snapshot') {
        lightReqCount += 1;
        if (lightReqCount === 1) {
          sawGen1Light();
          return pendingGen1Light;
        }
        return jsonReply({ cursor: 22, sessions: [], pending_approvals: [], pending_questions: [] });
      }
      return jsonReply({ result: {} });
    });

    // Start in-flight gen-1 light snapshot.
    lightClient.prefetchLightSnapshot();
    await gen1LightStarted;

    // Transition to gen-2 before gen-1 completes.
    status.hostGeneration = 'gen-2';
    const gen2Res = await lightClient.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [],
    });
    expect(lightReqCount).toBe(2);
    expect((gen2Res.body.runners as Array<Record<string, unknown>>)[0]?.host_generation).toBe('gen-2');
    expect(gen2Res.body.local_cursor).toBe(22);

    // Late resolution of gen-1 must not poison cachedLightSnap for subsequent gen-2 callers.
    releaseGen1Light(jsonReply({ cursor: 11, sessions: [], pending_approvals: [], pending_questions: [] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const gen2Followup = await lightClient.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [],
    });
    expect(lightReqCount).toBe(2);
    expect(gen2Followup.body.local_cursor).toBe(22);

    // Also verify in-flight live snapshot isolation.
    status.hostGeneration = 'gen-1';
    let liveReqCount = 0;
    let releaseGen1Live!: (res: Response) => void;
    let sawGen1Live!: () => void;
    const gen1LiveStarted = new Promise<void>((resolve) => { sawGen1Live = resolve; });
    const pendingGen1Live = new Promise<Response>((resolve) => { releaseGen1Live = resolve; });

    const liveClient = createClient(status, async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/snapshot') {
        liveReqCount += 1;
        if (liveReqCount === 1) {
          sawGen1Live();
          return pendingGen1Live;
        }
        return jsonReply({ cursor: 99, sessions: [], pending_approvals: [], pending_questions: [] });
      }
      if (path === '/api/status') {
        return jsonReply({ result: { host_generation: status.hostGeneration, workspaces: [] } });
      }
      if (path === '/api/discover') {
        return jsonReply({ result: { candidates: [], available_agents: [] } });
      }
      return jsonReply({ result: {} });
    });

    const gen1LivePromise = liveClient.fetchLiveSnapshot();
    await gen1LiveStarted;

    status.hostGeneration = 'gen-2';
    const gen2Live = await liveClient.fetchLiveSnapshot();
    expect(liveReqCount).toBe(2);
    expect(gen2Live?.hostGeneration).toBe('gen-2');
    expect(gen2Live?.cursor).toBe(99);

    releaseGen1Live(jsonReply({ cursor: 10, sessions: [], pending_approvals: [], pending_questions: [] }));
    await gen1LivePromise;
    const gen2LiveCached = await liveClient.fetchLiveSnapshot();
    expect(liveReqCount).toBe(2);
    expect(gen2LiveCached?.hostGeneration).toBe('gen-2');
    expect(gen2LiveCached?.cursor).toBe(99);
  });

  it('falls back to unmerged cloud hello when runner finishes binding mid-fetch during enrichRemoteRunnerHelloResponse', async () => {
    const createMidFetchBindingClient = () => {
      let bound = false;
      return new LocalOsmatRunnerDirectClient({
        runnerSidecar: {
          getStatus: async (force?: boolean) => {
            if (force) bound = true;
            return {
              running: true,
              port: 4200,
              deviceId: bound ? 'dev_bound_1' : '',
              deviceName: bound ? 'Bound Workstation' : 'Unbound Workstation',
              hostGeneration: bound ? 'gen-2' : 'gen-1',
            };
          },
          getCandidateLocalWebTokens: () => [],
        } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
        productStore: {
          getSettings: () => ({ defaultModelId: '' }),
          listSessionSummaries: () => [],
        } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
        fetchImpl: async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === '/api/status') {
            // Report gen-2 while initial status was gen-1 so reconcileLocalLiveCatalogMismatch refreshes sidecar status.
            return jsonReply({
              result: {
                host_generation: 'gen-2',
                workspaces: ['/bound-local-ws'],
              },
            });
          }
          if (path === '/api/snapshot') {
            return jsonReply({ cursor: 55, sessions: [], pending_approvals: [], pending_questions: [] });
          }
          if (path === '/api/discover') {
            return jsonReply({
              result: {
                candidates: [{ provider: 'codex', provider_session_id: 'bound_cand_1', workspace_path: '/bound-local-ws' }],
                available_agents: [{ id: 'codex', label: 'Codex', available: true }],
              },
            });
          }
          if (path === '/api/models') {
            return jsonReply({ result: { codex: [{ id: 'gpt-5.4' }] } });
          }
          return jsonReply({ result: {} });
        },
      });
    };

    // 1. 200 cloud hello must not overwrite body.runner_id with dev_bound_1 or mix bound local workspaces/candidates.
    const cloudOkBody = {
      ok: true,
      runner_id: LOCAL_UNBOUND_RUNNER_ID,
      hello: {
        device_name: 'Cloud Unbound',
        workspaces: ['/cloud-unbound-ws'],
      },
    };
    const okRes = await createMidFetchBindingClient().enrichRemoteRunnerHelloResponse(
      LOCAL_UNBOUND_RUNNER_ID,
      200,
      cloudOkBody,
      [],
    );
    expect(okRes).toEqual({ status: 200, body: cloudOkBody });
    expect(okRes.body.runner_id).toBe(LOCAL_UNBOUND_RUNNER_ID);
    expect(okRes.body.local_direct).toBeUndefined();

    // 2. Non-2xx cloud error must not fabricate status 200 / ok: true under dev_bound_1.
    const cloudErrBody = { ok: false, error: 'runner_offline' };
    const errRes = await createMidFetchBindingClient().enrichRemoteRunnerHelloResponse(
      LOCAL_UNBOUND_RUNNER_ID,
      503,
      cloudErrBody,
      [],
    );
    expect(errRes).toEqual({ status: 503, body: cloudErrBody });
    expect(errRes.body.ok).toBe(false);
    expect(errRes.body.runner_id).toBeUndefined();
  });

  it('enriches remote runner hello normally when live.runnerId stays aligned with requested runnerId', async () => {
    const status = createMutableStatus({ deviceId: 'dev_bound_1', hostGeneration: 'gen-1', port: 4200 });
    const client = createClient(status, async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') {
        return jsonReply({ result: { host_generation: 'gen-1', workspaces: ['/local-ws'] } });
      }
      if (path === '/api/snapshot') {
        return jsonReply({ cursor: 12, sessions: [], pending_approvals: [], pending_questions: [] });
      }
      if (path === '/api/discover') {
        return jsonReply({
          result: {
            candidates: [{ provider: 'codex', provider_session_id: 'cand_stable_1', workspace_path: '/local-ws' }],
            available_agents: [{ id: 'codex', label: 'Codex', available: true }],
          },
        });
      }
      if (path === '/api/models') {
        return jsonReply({ result: { codex: [{ id: 'gpt-5.4' }] } });
      }
      return jsonReply({ result: {} });
    });

    const enriched = await client.enrichRemoteRunnerHelloResponse(
      'dev_bound_1',
      200,
      { ok: true, runner_id: 'dev_bound_1', hello: { host_generation: 'gen-1', workspaces: [] } },
      [],
    );
    expect(enriched.status).toBe(200);
    expect(enriched.body.ok).toBe(true);
    expect(enriched.body.local_direct).toBe(true);
    expect(enriched.body.runner_id).toBe('dev_bound_1');
    const hello = enriched.body.hello as Record<string, unknown>;
    expect(Object.values((hello.workspace_labels as Record<string, string>) ?? {})).toContain('/local-ws');
    const discovery = hello.discovery as Record<string, unknown>;
    expect(discovery.candidates).toEqual([
      expect.objectContaining({ provider_session_id: 'cand_stable_1' }),
    ]);
  });
});
