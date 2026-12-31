/**
 * Regression tests for preserving `releasing_control` during Cloud+local session merges,
 * clearing stale `current_turn_id` on `releasing_control`, mapping authorized `ws-*` IDs
 * in `fetchLocalSessionDetailFallback`, and forwarding `AbortSignal` from route to runner.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions, runnerWorkspaceId } from '../src/local-runner-merge.js';
import { remoteSessionPriorityScore } from '../src/local-runner-session-dedup.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';

function makeDirectClient(
  fetchImpl: typeof fetch,
  runnerId = 'runner-local-1',
  hostGeneration = 'gen-live-1',
): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port: 4200,
        deviceId: runnerId,
        deviceName: 'Test-Workstation',
        hostGeneration,
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {
      listSessionSummaries: () => [],
      getSettings: () => ({}),
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
}

describe('releasing_control merge precedence and turn clearing', () => {
  it('scores releasing_control as an active control-transition state', () => {
    const cloudControlledIdle = remoteSessionPriorityScore({
      online: true,
      control_connected: true,
      execution_state: 'idle',
    });
    const cloudControlledRunning = remoteSessionPriorityScore({
      online: true,
      control_connected: true,
      execution_state: 'running',
    });
    const localReleasing = remoteSessionPriorityScore({
      online: true,
      control_connected: false,
      execution_state: 'releasing_control',
    });
    const offlineReleasing = remoteSessionPriorityScore({
      online: false,
      control_connected: false,
      execution_state: 'releasing_control',
    });

    expect(localReleasing).toBeGreaterThan(cloudControlledIdle);
    expect(localReleasing).toBeGreaterThanOrEqual(cloudControlledRunning);
    expect(cloudControlledRunning).toBeGreaterThan(offlineReleasing);
  });

  it('preserves live local releasing_control over stale same-generation Cloud sibling with equal or omitted activity (0/20 drops)', () => {
    const runnerId = 'runner-codex-1';
    const liveGen = 'gen-same-1';
    const providerSid = '01950000-0000-7000-8000-abcdef000111';
    const wsId = 'ws-osmat-0123456789abcdef';
    const pathToWsId = new Map([['/workspace/osmat', wsId]]);

    let dropped = 0;
    for (let i = 0; i < 20; i += 1) {
      const cloudState = i % 2 === 0 ? 'idle' : 'running';
      const sameActivity = i < 10 ? 1_750_000_000_000 : undefined;
      const baseSessions = [
        {
          runner_id: runnerId,
          hub_session_id: 'hub-cloud-stale',
          provider: 'codex',
          online: true,
          host_generation: liveGen,
          execution_state: cloudState,
          control_connected: true,
          current_turn_id: 'turn-stale-cloud',
          workspace_path: wsId,
          ...(sameActivity ? { last_activity_at_ms: sameActivity } : {}),
          binding: {
            hub_session_id: 'hub-cloud-stale',
            provider_session_id: providerSid,
            provider: 'codex',
            host_generation: liveGen,
            execution_state: cloudState,
            control_connected: true,
            current_turn_id: 'turn-stale-cloud',
            workspace_path: wsId,
            ...(sameActivity ? { last_activity_at_ms: sameActivity } : {}),
          },
        },
      ];
      const liveSessions = [
        {
          hub_session_id: 'hub-local-release',
          provider_session_id: providerSid,
          provider: 'codex',
          host_generation: liveGen,
          execution_state: 'releasing_control',
          control_connected: false,
          workspace_path: '/workspace/osmat',
          ...(sameActivity ? { last_activity_at_ms: sameActivity } : {}),
        },
      ];

      const merged = mergeDedupedRemoteSessions(
        baseSessions,
        runnerId,
        liveGen,
        liveSessions,
        pathToWsId,
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      if (
        row.hub_session_id !== 'hub-local-release' ||
        row.execution_state !== 'releasing_control' ||
        row.control_connected !== false ||
        row.current_turn_id !== null ||
        binding.current_turn_id !== null
      ) {
        dropped += 1;
      }
      expect(row.hub_session_id).toBe('hub-local-release');
      expect(row.execution_state).toBe('releasing_control');
      expect(row.control_connected).toBe(false);
      expect(row.current_turn_id).toBeNull();
      expect(binding.execution_state).toBe('releasing_control');
      expect(binding.current_turn_id).toBeNull();
      expect(binding.workspace_path).toBe(wsId);
    }
    expect(dropped).toBe(0);
  });

  it('clears stale Cloud current_turn_id on same-hub releasing_control merge when local binding omits current_turn_id (0/20 leaks)', () => {
    const runnerId = 'runner-codex-2';
    const liveGen = 'gen-same-2';
    const wsId = 'ws-project-fedcba9876543210';

    let leaked = 0;
    for (let i = 0; i < 20; i += 1) {
      const baseSessions = [
        {
          runner_id: runnerId,
          hub_session_id: 'hub-same-1',
          provider: 'codex',
          online: true,
          host_generation: liveGen,
          execution_state: 'running',
          control_connected: true,
          current_turn_id: `turn-active-${i}`,
          workspace_path: wsId,
          last_activity_at_ms: 1_750_000_001_000,
          binding: {
            hub_session_id: 'hub-same-1',
            provider_session_id: '01950000-0000-7000-8000-abcdef000222',
            provider: 'codex',
            host_generation: liveGen,
            execution_state: 'running',
            control_connected: true,
            current_turn_id: `turn-active-${i}`,
            workspace_path: wsId,
            last_activity_at_ms: 1_750_000_001_000,
          },
        },
      ];
      const liveSessions = [
        {
          hub_session_id: 'hub-same-1',
          provider_session_id: '01950000-0000-7000-8000-abcdef000222',
          provider: 'codex',
          host_generation: liveGen,
          execution_state: 'releasing_control',
          control_connected: false,
          last_activity_at_ms: 1_750_000_001_000,
        },
      ];

      const merged = mergeDedupedRemoteSessions(
        baseSessions,
        runnerId,
        liveGen,
        liveSessions,
        new Map(),
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      if (row.current_turn_id !== null || binding.current_turn_id !== null) {
        leaked += 1;
      }
      expect(row.execution_state).toBe('releasing_control');
      expect(row.control_connected).toBe(false);
      expect(row.current_turn_id).toBeNull();
      expect(binding.current_turn_id).toBeNull();
    }
    expect(leaked).toBe(0);
  });
});

describe('fetchLocalSessionDetailFallback workspace ID mapping and AbortSignal forwarding', () => {
  it('maps raw OS workspace_path to authorized ws-* ID from cachedPathToWsId without extra HTTP calls (0/20 leaks)', async () => {
    const runnerId = 'runner-local-1';
    const posixPath = '/Users/tanner/dev/osmat';
    const winPath = 'C:\\Users\\tanner\\dev\\osmat';
    const posixWsId = 'ws-osmat-1111222233334444';
    const winWsId = 'ws-osmat-5555666677778888';
    const requestedPaths: string[] = [];

    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(u.pathname);
      if (u.pathname === '/api/snapshot') {
        return Response.json({
          type: 'snapshot',
          result: {
            cursor: 42,
            sessions: [
              {
                hub_session_id: 'hub-posix',
                provider: 'codex',
                execution_state: 'idle',
                control_connected: true,
                workspace_path: posixPath,
              },
              {
                hub_session_id: 'hub-win',
                provider: 'codex',
                execution_state: 'idle',
                control_connected: false,
                workspace_path: winPath,
              },
              {
                hub_session_id: 'hub-empty',
                provider: 'codex',
                execution_state: 'idle',
                control_connected: false,
                workspace_path: '',
              },
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        });
      }
      return Response.json({}, { status: 404 });
    }, runnerId);

    // Seed cachedPathToWsId via normal Cloud sessions enrichment.
    await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [
        {
          runner_id: runnerId,
          online: true,
          hello: {
            workspaces: [posixWsId, winWsId],
            workspace_labels: {
              [posixWsId]: posixPath,
              [winWsId]: 'C:/Users/tanner/dev/osmat',
            },
          },
        },
      ],
      sessions: [],
    });

    let rawLeaks = 0;
    for (let i = 0; i < 20; i += 1) {
      requestedPaths.length = 0;
      const hubId = i % 2 === 0 ? 'hub-posix' : 'hub-win';
      const expectedWsId = i % 2 === 0 ? posixWsId : winWsId;
      const detail = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
      expect(detail.handled).toBe(true);
      expect(detail.status).toBe(200);
      expect(requestedPaths).toEqual(['/api/snapshot']);
      const binding = detail.body.binding as Record<string, unknown>;
      if (binding.workspace_path !== expectedWsId) rawLeaks += 1;
      expect(binding.workspace_path).toBe(expectedWsId);
    }
    expect(rawLeaks).toBe(0);

    // Empty workspace_path preserves empty-string fallback behavior.
    const emptyDetail = await client.fetchLocalSessionDetailFallback(runnerId, 'hub-empty');
    expect(emptyDetail.status).toBe(200);
    expect((emptyDetail.body.binding as Record<string, unknown>).workspace_path).toBe('');
  });

  it('maps local workspace paths after the idle runner snapshots expire', async () => {
    const runnerId = 'runner-local-only';
    const rawPath = '/srv/projects/osmat';
    const expectedWsId = runnerWorkspaceId(rawPath);

    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/status') {
        return Response.json({
          type: 'status',
          result: { host_generation: 'gen-live-1', workspaces: [rawPath] },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return Response.json({
          type: 'snapshot',
          result: {
            cursor: 5,
            sessions: [
              {
                hub_session_id: 'hub-local-only',
                provider: 'codex',
                execution_state: 'idle',
                workspace_path: rawPath,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        });
      }
      if (u.pathname === '/api/discover') {
        return Response.json({ type: 'discover', result: { candidates: [], available_agents: [] } });
      }
      if (u.pathname === '/api/models') {
        return Response.json({ type: 'models', result: { agents: {} } });
      }
      return Response.json({}, { status: 404 });
    }, runnerId);

    vi.useFakeTimers();
    try {
      await client.fetchLocalSessionSnapshot();
      await client.fetchLiveSnapshot();
      const epoch = client['epoch'];
      expect(epoch.cachedLiveSnap?.snap.sessions).toHaveLength(1);
      expect(epoch.cachedSessionSnap).not.toBeNull();
      vi.advanceTimersByTime(1_500);
      await client.fetchLocalSnapshotLight(true);
      vi.advanceTimersByTime(500);
      expect(epoch.cachedLiveSnap).toBeNull();
      expect(epoch.cachedSessionSnap).toBeNull();
      expect(epoch.cachedLightSnap).not.toBeNull();
      vi.advanceTimersByTime(1_500);
      expect(epoch.cachedLightSnap).toBeNull();
      expect(epoch.lastKnownCursor?.cursor).toBe(5);
    } finally {
      vi.useRealTimers();
    }
    const detail = await client.fetchLocalSessionDetailFallback(runnerId, 'hub-local-only');
    expect(detail.handled).toBe(true);
    expect(detail.status).toBe(200);
    expect((detail.body.binding as Record<string, unknown>).workspace_path).toBe(expectedWsId);
  });

  it('short-circuits pre-aborted AbortSignal and cancels in-flight /api/snapshot with HTTP 499', async () => {
    let fetchCalls = 0;
    let observedAbort = false;

    const client = makeDirectClient(async (_url, init) => {
      fetchCalls += 1;
      const sig = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        if (sig?.aborted) {
          observedAbort = true;
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => {
          observedAbort = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    // 1. Pre-aborted signal makes zero runner HTTP calls.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1', preAborted.signal);
    expect(preRes).toMatchObject({
      handled: true,
      status: 499,
      body: { ok: false, local_direct: true, error: 'CLIENT_ABORTED', code: 'CLIENT_ABORTED' },
    });
    expect(fetchCalls).toBe(0);

    // 2. In-flight abort cancels /api/snapshot and returns HTTP 499.
    const inFlight = new AbortController();
    const pending = client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1', inFlight.signal);
    await new Promise((r) => setTimeout(r, 15));
    inFlight.abort();
    const abortedRes = await pending;
    expect(observedAbort).toBe(true);
    expect(abortedRes).toMatchObject({
      handled: true,
      status: 499,
      body: { ok: false, local_direct: true, error: 'CLIENT_ABORTED', code: 'CLIENT_ABORTED' },
    });
  });

  it('forwards request AbortSignal from GET /v3/remote/sessions/:runnerId/:hubSessionId to fetchLocalSessionDetailFallback', async () => {
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const proxyJson = vi.fn(async () => ({ status: 200, body: { ok: true } }));

    const resEmitter = new EventEmitter();
    const mockRes = Object.assign(resEmitter, {
      writableEnded: false,
      destroyed: false,
      writeHead: vi.fn(),
      end: vi.fn(() => {
        mockRes.writableEnded = true;
      }),
    }) as unknown as ServerResponse;

    const mockReq = {
      method: 'GET',
      url: '/v3/remote/sessions/runner-local-1/hub-1',
      headers: {},
    } as unknown as IncomingMessage;

    const handled = await handleEmbeddedAgentHubRoute(
      mockReq,
      mockRes,
      new URL('http://127.0.0.1:4390/v3/remote/sessions/runner-local-1/hub-1'),
      {
        workspaceBrowser: {} as never,
        agentHubClient: { proxyJson } as never,
        runnerSidecar: {} as never,
        localRunnerDirect: {
          matchesLocalRunnerId: async () => true,
          fetchLocalSessionDetailFallback: async (_rid: string, _hid: string, signal?: AbortSignal) => {
            receivedSignals.push(signal);
            return {
              handled: true,
              status: 200,
              body: { ok: true, local_direct: true, binding: { hub_session_id: 'hub-1' } },
            };
          },
        } as never,
        productStore: {} as never,
      },
    );

    expect(handled).toBe(true);
    expect(receivedSignals).toHaveLength(1);
    expect(receivedSignals[0]).toBeInstanceOf(AbortSignal);
    expect(proxyJson).not.toHaveBeenCalled();
  });
});
