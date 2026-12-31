/**
 * Regression tests for full live catalog re-fetch on runner port/generation drift
 * and `cachedLiveSnap` admission gating (`local-runner-live-catalog-drift.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';
import {
  getFreshCachedLiveCatalog,
  isCacheableLocalLiveSnapshot,
  reconcileLocalLiveCatalogMismatch,
  type LocalRunnerLiveSnapshot,
} from '../src/local-runner-snapshot-helpers.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const jsonReply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function makeBinding(hubId: string, gen: string, state = 'running', connected = true) {
  return {
    hub_session_id: hubId,
    agent: 'codex',
    provider_session_id: `01950000-0000-7000-8000-${hubId.slice(-12).padStart(12, '0')}`,
    host_generation: gen,
    execution_state: state,
    control_connected: connected,
  };
}

describe('LocalOsmatRunnerDirectClient full live catalog reconciliation on drift', () => {
  it('re-fetches /api/status, /api/snapshot, /api/discover, and /api/models on port drift (41001 -> 41002) and caches only complete gen-2 catalog', async () => {
    const runnerId = 'runner_port_drift';
    let activePort = 41001;
    let activeGen = 'gen-1';
    const hits: Array<{ port: number; path: string }> = [];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async (force?: boolean) => {
          if (force) {
            activePort = 41002;
            activeGen = 'gen-2';
          }
          return {
            running: true,
            port: activePort,
            deviceId: runnerId,
            deviceName: 'Workstation Drift',
            hostGeneration: activeGen,
          };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const port = Number(url.port);
        hits.push({ port, path: url.pathname });

        if (port === 41001) {
          if (url.pathname === '/api/status') {
            return jsonReply({ result: { host_generation: 'gen-2', workspaces: [] } });
          }
          if (url.pathname === '/api/snapshot') {
            return jsonReply({
              cursor: 11,
              sessions: [makeBinding('hub_stale_41001', 'gen-1', 'running', true)],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          if (url.pathname === '/api/discover' || url.pathname === '/api/models') {
            return jsonReply({ error: 'restarting' }, 503);
          }
        }

        if (port === 41002) {
          if (url.pathname === '/api/status') {
            return jsonReply({
              result: {
                host_generation: 'gen-2',
                remote_enabled: true,
                remote_connected: true,
                workspaces: ['/workspace/project-a'],
              },
            });
          }
          if (url.pathname === '/api/snapshot') {
            return jsonReply({
              cursor: 42,
              sessions: [makeBinding('hub_fresh_41002', 'gen-2', 'idle', false)],
              pending_approvals: [{ id: 'ap-gen2' }],
              pending_questions: [],
            });
          }
          if (url.pathname === '/api/discover') {
            return jsonReply({
              result: {
                candidates: [
                  {
                    provider: 'codex',
                    provider_session_id: 'codex_cand_41002',
                    workspace_path: '/workspace/project-a',
                    title: 'Fresh Gen-2 Thread',
                  },
                ],
                available_agents: [{ id: 'codex', label: 'Codex', available: true }],
                codex_goal: true,
                codex_turn_steer: true,
              },
            });
          }
          if (url.pathname === '/api/models') {
            return jsonReply({
              result: {
                agents: {
                  codex: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
                },
              },
            });
          }
        }

        return jsonReply({ error: 'not_found' }, 404);
      },
    });

    const first = await client.fetchLiveSnapshot();
    expect(first).not.toBeNull();
    expect(first?.port).toBe(41002);
    expect(first?.hostGeneration).toBe('gen-2');
    expect(first?.cursor).toBe(42);
    expect(first?.workspaces.length).toBeGreaterThan(0);
    expect(Object.values(first?.workspaceLabels ?? {})).toEqual(['/workspace/project-a']);
    expect(first?.candidates).toEqual([
      expect.objectContaining({ provider_session_id: 'codex_cand_41002' }),
    ]);
    expect(first?.discoveryPartial).toBe(false);
    expect(first?.models).toMatchObject({ agents: { codex: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] } });
    expect(first?.sessions).toEqual([makeBinding('hub_fresh_41002', 'gen-2', 'idle', false)]);

    const hits41002 = hits.filter((h) => h.port === 41002).map((h) => h.path).sort();
    expect(hits41002).toEqual(['/api/discover', '/api/models', '/api/snapshot', '/api/status']);

    // Complete gen-2 catalog is cached: immediate second call issues zero extra HTTP requests.
    const hitsBeforeSecond = hits.length;
    const second = await client.fetchLiveSnapshot();
    expect(hits.length).toBe(hitsBeforeSecond);
    expect(second?.port).toBe(41002);
    expect(second?.hostGeneration).toBe('gen-2');
    expect(second?.candidates).toEqual(first?.candidates);
  });

  it('refuses to cache degraded catalog when reconciled /api/discover still fails, while keeping cachedLightSnap aligned', async () => {
    const runnerId = 'runner_partial_discover';
    let activePort = 41001;
    let activeGen = 'gen-1';
    let discover41002Calls = 0;
    let snapshot41002Calls = 0;

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async (force?: boolean) => {
          if (force) {
            activePort = 41002;
            activeGen = 'gen-2';
          }
          return {
            running: true,
            port: activePort,
            deviceId: runnerId,
            deviceName: 'Workstation Warmup',
            hostGeneration: activeGen,
          };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const port = Number(url.port);
        if (port === 41001) {
          if (url.pathname === '/api/status') return jsonReply({ result: { host_generation: 'gen-2', workspaces: [] } });
          if (url.pathname === '/api/snapshot') {
            return jsonReply({ cursor: 5, sessions: [makeBinding('hub_old', 'gen-1')], pending_approvals: [], pending_questions: [] });
          }
          return jsonReply({ error: 'restarting' }, 503);
        }
        if (port === 41002) {
          if (url.pathname === '/api/status') {
            return jsonReply({ result: { host_generation: 'gen-2', workspaces: ['/workspace/project-b'] } });
          }
          if (url.pathname === '/api/snapshot') {
            snapshot41002Calls += 1;
            return jsonReply({
              cursor: 70 + snapshot41002Calls,
              sessions: [makeBinding('hub_gen2_live', 'gen-2', 'idle', false)],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          if (url.pathname === '/api/discover') {
            discover41002Calls += 1;
            if (discover41002Calls === 1) {
              return jsonReply({ error: 'warming_up' }, 503);
            }
            return jsonReply({
              result: {
                candidates: [{ provider: 'codex', provider_session_id: 'codex_recovered' }],
                available_agents: [{ id: 'codex', label: 'Codex', available: true }],
              },
            });
          }
          if (url.pathname === '/api/models') {
            return jsonReply({ result: { codex: [{ id: 'gpt-5.4' }] } });
          }
        }
        return jsonReply({ error: 'not_found' }, 404);
      },
    });

    // 1. Reconciled /api/discover fails on 41002 -> returns snapshot data with candidates: null, must NOT poison cachedLiveSnap.
    const degraded = await client.fetchLiveSnapshot();
    expect(degraded?.port).toBe(41002);
    expect(degraded?.hostGeneration).toBe('gen-2');
    expect(degraded?.candidates).toBeNull();
    expect(degraded?.discoveryPartial).toBe(true);
    expect(discover41002Calls).toBe(1);
    expect(snapshot41002Calls).toBe(1);

    // 2. Lightweight session read hits aligned cachedLightSnap for verified 41002 gen-2 without extra /api/snapshot call.
    const lightListing = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [],
    });
    expect(snapshot41002Calls).toBe(1);
    expect((lightListing.body.sessions as Array<Record<string, unknown>>)[0]).toMatchObject({
      hub_session_id: 'hub_gen2_live',
      host_generation: 'gen-2',
    });

    // 3. Next fetchLiveSnapshot misses cachedLiveSnap, re-fetches from 41002, and recovers full catalog.
    const recovered = await client.fetchLiveSnapshot();
    expect(discover41002Calls).toBe(2);
    expect(snapshot41002Calls).toBe(2);
    expect(recovered?.candidates).toEqual([{ provider: 'codex', provider_session_id: 'codex_recovered' }]);
    expect(recovered?.discoveryPartial).toBe(false);

    // 4. Subsequent fetchLiveSnapshot now hits the warm complete cache.
    const cached = await client.fetchLiveSnapshot();
    expect(discover41002Calls).toBe(2);
    expect(cached?.candidates).toEqual(recovered?.candidates);
  });

  it('preserves filterOnPersistentMismatch for catalog mode and unfiltered takeover compatibility for live mode', async () => {
    const runnerId = 'runner_mismatch_modes';
    const modelsHits: number[] = [];
    let snapshotHits = 0;

    const createClient = () =>
      new LocalOsmatRunnerDirectClient({
        runnerSidecar: {
          getStatus: async () => ({
            running: true,
            port: 41002,
            deviceId: runnerId,
            deviceName: 'Workstation Mismatch',
            hostGeneration: 'gen-2',
          }),
          getCandidateLocalWebTokens: () => [],
        } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
        productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === '/api/status') {
            return jsonReply({ result: { host_generation: 'gen-2', workspaces: ['/workspace/p'] } });
          }
          if (url.pathname === '/api/snapshot') {
            snapshotHits += 1;
            return jsonReply({
              cursor: 10 + snapshotHits,
              sessions: [
                makeBinding('hub_stale_gen1', 'gen-1', 'running', true),
                makeBinding('hub_live_gen2', 'gen-2', 'idle', false),
              ],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          if (url.pathname === '/api/discover') {
            return jsonReply({ result: { candidates: [], available_agents: [] } });
          }
          if (url.pathname === '/api/models') {
            modelsHits.push(1);
            return jsonReply({ result: { codex: [{ id: 'gpt-5.4' }] } });
          }
          return jsonReply({ error: 'not_found' }, 404);
        },
      });

    // 1. Catalog mode: bounded to 1 retry (2 snapshot hits), filters stale gen-1, refuses cache.
    const catalogClient = createClient();
    const catalogSnap = await catalogClient.fetchLiveSnapshot();
    expect(snapshotHits).toBe(2);
    expect(modelsHits.length).toBe(2);
    expect(catalogSnap?.sessions.map((s) => s.hub_session_id)).toEqual(['hub_live_gen2']);

    // Must not cache persistent mismatch: second call retries again.
    await catalogClient.fetchLiveSnapshot();
    expect(snapshotHits).toBe(4);

    // 2. Takeover ('live') mode: bounded to 1 retry, skips /api/models, preserves both bindings without stripping.
    snapshotHits = 0;
    modelsHits.length = 0;
    const takeoverClient = createClient();
    const takeoverRes = await takeoverClient.enrichRemoteSessionsResponse(
      200,
      { ok: true, runners: [], sessions: [] },
      'live',
    );
    expect(snapshotHits).toBe(2);
    expect(modelsHits.length).toBe(0);
    const takeoverSessions = takeoverRes.body.sessions as Array<Record<string, unknown>>;
    expect(takeoverSessions.map((s) => s.hub_session_id)).toEqual(['hub_stale_gen1', 'hub_live_gen2']);
  });

  it('rejects degraded or mismatched live snapshots in isCacheableLocalLiveSnapshot and getFreshCachedLiveCatalog', () => {
    const base: LocalRunnerLiveSnapshot = {
      runnerId: 'dev_1',
      deviceName: 'PC',
      port: 41002,
      hostGeneration: 'gen-2',
      remoteEnabled: true,
      remoteConnected: true,
      workspaces: ['ws-1'],
      workspaceLabels: { 'ws-1': '/repo' },
      sessions: [makeBinding('hub_ok', 'gen-2', 'idle', false)],
      pendingApprovals: [],
      pendingQuestions: [],
      candidates: [],
      discoveryPartial: false,
      availableAgents: [],
      models: null,
      cursor: 10,
    };
    expect(isCacheableLocalLiveSnapshot(base)).toBe(true);
    expect(getFreshCachedLiveCatalog({ at: 1_000, snap: base }, base, 1_500)).toBe(base);

    const degradedDiscovery: LocalRunnerLiveSnapshot = { ...base, candidates: null, discoveryPartial: true };
    expect(isCacheableLocalLiveSnapshot(degradedDiscovery)).toBe(false);
    expect(getFreshCachedLiveCatalog({ at: 1_000, snap: degradedDiscovery }, base, 1_500)).toBeUndefined();

    const mismatchedBindings: LocalRunnerLiveSnapshot = {
      ...base,
      sessions: [makeBinding('hub_stale', 'gen-1', 'running', true)],
    };
    expect(isCacheableLocalLiveSnapshot(mismatchedBindings)).toBe(false);
    expect(getFreshCachedLiveCatalog({ at: 1_000, snap: mismatchedBindings }, base, 1_500)).toBeUndefined();
  });

  it('filters retryParsed.sessions against retryParsed.hostGeneration on gen-1 -> gen-2 -> gen-3 drift and preserves running sessions in mergeDedupedRemoteSessions', async () => {
    const runnerId = 'runner_rapid_restart';
    const initialStatus = {
      running: true,
      port: 41001,
      deviceId: runnerId,
      deviceName: 'Workstation Rapid Restart',
      hostGeneration: 'gen-1',
    };
    const refreshedStatus = {
      ...initialStatus,
      port: 41002,
      hostGeneration: 'gen-2',
    };
    const initialParsed: LocalRunnerLiveSnapshot = {
      runnerId,
      deviceName: initialStatus.deviceName,
      port: 41001,
      hostGeneration: 'gen-1',
      remoteEnabled: true,
      remoteConnected: true,
      workspaces: ['/workspace/project-c'],
      workspaceLabels: { '/workspace/project-c': '/workspace/project-c' },
      sessions: [makeBinding('hub_old_gen1', 'gen-1', 'idle', false)],
      pendingApprovals: [],
      pendingQuestions: [],
      candidates: [],
      discoveryPartial: false,
      availableAgents: [],
      models: null,
      cursor: 10,
    };

    const activeGen3Binding = {
      ...makeBinding('hub_live_gen3', 'gen-3', 'running', true),
      current_turn_id: 'turn-gen3',
    };
    const staleGen2Binding = {
      ...makeBinding('hub_stale_gen2', 'gen-2', 'running', true),
      current_turn_id: 'turn-gen2',
    };

    const result = await reconcileLocalLiveCatalogMismatch({
      initialStatus,
      parsed: initialParsed,
      getVerifiedStatus: async () => refreshedStatus,
      fetchCatalog: async (status) => {
        expect(status.port).toBe(41002);
        return {
          statusRes: { ok: true, json: { result: { host_generation: 'gen-3', workspaces: ['/workspace/project-c'] } } },
          snapRes: {
            ok: true,
            json: {
              cursor: 99,
              sessions: [activeGen3Binding, staleGen2Binding],
              pending_approvals: [],
              pending_questions: [],
            },
          },
          discoverRes: { ok: true, json: { result: { candidates: [], available_agents: [] } } },
          modelsRes: { ok: true, json: { result: { codex: [{ id: 'gpt-5.4' }] } } },
        };
      },
    });

    expect(result.snapshot.hostGeneration).toBe('gen-3');
    expect(result.snapshot.sessions).toEqual([activeGen3Binding]);
    expect(result.allowLiveCache).toBe(false);
    expect(result.allowLightCache).toBe(false);

    const merged = mergeDedupedRemoteSessions(
      [
        {
          runner_id: runnerId,
          hub_session_id: 'hub_live_gen3',
          provider_session_id: activeGen3Binding.provider_session_id,
          host_generation: 'gen-3',
          execution_state: 'running',
          control_connected: true,
          current_turn_id: 'turn-gen3',
          binding: { ...activeGen3Binding },
        },
      ],
      result.snapshot.runnerId,
      result.snapshot.hostGeneration,
      result.snapshot.sessions,
      new Map(),
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      hub_session_id: 'hub_live_gen3',
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-gen3',
    });
  });

  it('keeps filtering parsed.sessions against refreshed.hostGeneration when retryParsed is null', async () => {
    const runnerId = 'runner_retry_null';
    const initialStatus = {
      running: true,
      port: 41001,
      deviceId: runnerId,
      deviceName: 'Workstation Retry Null',
      hostGeneration: 'gen-1',
    };
    const refreshedStatus = {
      ...initialStatus,
      port: 41002,
      hostGeneration: 'gen-2',
    };
    const gen2Binding = makeBinding('hub_gen2', 'gen-2', 'running', true);
    const initialParsed: LocalRunnerLiveSnapshot = {
      runnerId,
      deviceName: initialStatus.deviceName,
      port: 41001,
      hostGeneration: 'gen-1',
      remoteEnabled: true,
      remoteConnected: true,
      workspaces: [],
      workspaceLabels: {},
      sessions: [makeBinding('hub_gen1', 'gen-1', 'running', true), gen2Binding],
      pendingApprovals: [],
      pendingQuestions: [],
      candidates: [],
      discoveryPartial: false,
      availableAgents: [],
      models: null,
      cursor: 12,
    };

    const result = await reconcileLocalLiveCatalogMismatch({
      initialStatus,
      parsed: initialParsed,
      getVerifiedStatus: async () => refreshedStatus,
      fetchCatalog: async () => ({
        statusRes: { ok: false, json: null },
        snapRes: { ok: false, json: null },
        discoverRes: { ok: false, json: null },
        modelsRes: null,
      }),
    });

    expect(result.snapshot.hostGeneration).toBe('gen-2');
    expect(result.snapshot.sessions).toEqual([gen2Binding]);
    expect(result.allowLiveCache).toBe(false);
    expect(result.allowLightCache).toBe(false);
  });
});
