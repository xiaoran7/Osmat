import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import {
  useAgentHubActions,
  type ActiveRemoteTarget,
  type UseAgentHubActionsParams,
} from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

afterEach(() => vi.unstubAllGlobals());

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    hostGeneration: 'gen-1',
    online: true,
    workspaces: ['/repo'],
    workspaceLabels: {},
    remoteFsSupported: false,
    candidates: [],
    pendingQuestions: [],
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<RemoteDiscoveryCandidate> = {}): RemoteDiscoveryCandidate {
  return {
    provider: 'codex',
    providerSessionId: 'prov-1',
    workspacePath: '/repo',
    title: 'Candidate Session',
    executionState: 'idle',
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function setupHarness(opts?: {
  deferSetSessions?: boolean;
  runnerOverrides?: Partial<RemoteRunnerInfo>;
  nativeIds?: Set<string>;
  onSelectNative?: (sessionId: string) => void;
}) {
  const runner = makeRunner(opts?.runnerOverrides);
  const queuedSessionUpdaters: Array<(prev: RemoteSessionInfo[]) => RemoteSessionInfo[]> = [];
  const state: {
    sessions: RemoteSessionInfo[];
    activeTarget: ActiveRemoteTarget | null;
    optimisticOpenCalls: Array<{ runnerId: string; hubSessionId: string; seenInRef: boolean; matchedControlConnected?: boolean }>;
  } = {
    sessions: [],
    activeTarget: null,
    optimisticOpenCalls: [],
  };

  const setActiveTarget = vi.fn((next: ActiveRemoteTarget | null | ((prev: ActiveRemoteTarget | null) => ActiveRemoteTarget | null)) => {
    state.activeTarget = typeof next === 'function' ? next(state.activeTarget) : next;
  });

  const setSessions = vi.fn((next: RemoteSessionInfo[] | ((prev: RemoteSessionInfo[]) => RemoteSessionInfo[])) => {
    if (typeof next === 'function') {
      if (opts?.deferSetSessions) {
        queuedSessionUpdaters.push(next);
      } else {
        state.sessions = next(state.sessions);
      }
    } else {
      state.sessions = next;
    }
  });

  const params: UseAgentHubActionsParams = {
    activeSession: null,
    activeRunner: runner,
    runners: [runner],
    sessionsRef: { current: state.sessions },
    navigationEpochRef: { current: 1 },
    canonicalItems: [],
    optimisticPrompts: [],
    setOptimisticPrompts: vi.fn(),
    setSessions,
    setActiveTarget,
    setControlPhase: vi.fn(),
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef: { current: createIdempotencyGuard() },
    timersRef: { current: { schedule: vi.fn(), clearAll: vi.fn() } },
    onToastRef: { current: vi.fn() },
  };

  let actions!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    actions = useAgentHubActions(params);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  // Mirrors useAgentHubStore.selectRemoteSession (L707-L713)
  const selectRemoteSession = (runnerId: string, hubSessionId: string) => {
    params.navigationEpochRef.current += 1;
    const match = params.sessionsRef.current.find(
      (s) => s.runnerId === runnerId && s.hubSessionId === hubSessionId,
    );
    state.optimisticOpenCalls.push({
      runnerId,
      hubSessionId,
      seenInRef: Boolean(match),
      matchedControlConnected: match?.controlConnected,
    });
    applyExplicitRemoteSelection(
      { runnerId, hubSessionId },
      {
        nativeIds: opts?.nativeIds ?? new Set<string>(),
        runners: [runner],
        sessions: params.sessionsRef.current,
        fromCache: false,
        verifiedLocalRunnerId: runner.localDirect ? runner.id : null,
        onSelectNative: opts?.onSelectNative,
        setActiveTarget,
      },
    );
  };

  const flushDeferredSessions = () => {
    while (queuedSessionUpdaters.length > 0) {
      const updater = queuedSessionUpdaters.shift()!;
      state.sessions = updater(state.sessions);
    }
  };

  return { runner, state, params, actions, selectRemoteSession, flushDeferredSessions };
}

describe('resumeCandidate navigation epoch and sessionsRef synchronization', () => {
  it('re-selects authoritative hub_session_id when onOptimisticOpen increments navigationEpochRef', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          receipt: {
            status: 'succeeded',
            result: {
              binding: {
                hub_session_id: 'hub-authoritative-1',
                workspace_path: '/repo',
                execution_state: 'idle',
                control_connected: true,
              },
            },
          },
        }),
      ),
    );

    const result = await actions.resumeCandidate(runner, makeCandidate(), {
      onOptimisticOpen: selectRemoteSession,
    });

    expect(result).toBe('hub-authoritative-1');
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'hub-authoritative-1' });
    expect(params.sessionsRef.current).toHaveLength(1);
    expect(params.sessionsRef.current[0]?.hubSessionId).toBe('hub-authoritative-1');
    expect(params.sessionsRef.current[0]?.controlConnected).toBe(true);
    expect(state.optimisticOpenCalls).toHaveLength(2);
    expect(state.optimisticOpenCalls[0]?.seenInRef).toBe(true);
    expect(state.optimisticOpenCalls[1]).toMatchObject({
      runnerId: 'runner-1',
      hubSessionId: 'hub-authoritative-1',
      seenInRef: true,
      matchedControlConnected: true,
    });
    expect(params.refreshActiveHistory).not.toHaveBeenCalled();
  });

  it('triggers refreshActiveHistory(false, { background: false }) when hub_session_id is unchanged', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id?: string };
        return Response.json({
          hub_session_id: body.hub_session_id,
          receipt: {
            status: 'succeeded',
            result: {
              binding: {
                hub_session_id: body.hub_session_id,
                workspace_path: '/repo',
                execution_state: 'idle',
                control_connected: false,
              },
            },
          },
        });
      }),
    );

    const result = await actions.resumeCandidate(runner, makeCandidate(), {
      onOptimisticOpen: selectRemoteSession,
    });

    expect(result).toBeTruthy();
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: result });
    expect(params.refreshActiveHistory).toHaveBeenCalledTimes(1);
    expect(params.refreshActiveHistory).toHaveBeenCalledWith(false, { background: false });
  });

  it('clears activeTarget and rolls back optimistic session in sessionsRef on explicit connect failure', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { receipt: { status: 'failed', code: 'connect_failed', message: 'connect failed' } },
          { status: 200 },
        ),
      ),
    );

    const result = await actions.resumeCandidate(runner, makeCandidate(), {
      onOptimisticOpen: selectRemoteSession,
    });

    expect(result).toBeNull();
    expect(state.activeTarget).toBeNull();
    expect(params.sessionsRef.current).toEqual([]);
    expect(params.onToastRef.current).toHaveBeenCalledTimes(1);
  });

  it('cancels post-connect navigation and rollback when user clicks another session during in-flight connect', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    const deferredOk = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferredOk.promise));

    const pendingOk = actions.resumeCandidate(runner, makeCandidate({ providerSessionId: 'prov-in-flight-ok' }), {
      onOptimisticOpen: selectRemoteSession,
    });

    // Simulate real user click to another session while connect is in flight
    selectRemoteSession('runner-1', 'other-session');
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session' });

    deferredOk.resolve(
      Response.json({
        receipt: {
          status: 'succeeded',
          result: { binding: { hub_session_id: 'hub-late-ok', execution_state: 'idle', control_connected: true } },
        },
      }),
    );

    expect(await pendingOk).toBeNull();
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session' });
    expect(params.refreshActiveHistory).not.toHaveBeenCalled();

    // Also verify explicit failed connect does not clear activeTarget if user clicked away
    const deferredFail = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferredFail.promise));

    const pendingFail = actions.resumeCandidate(runner, makeCandidate({ providerSessionId: 'prov-in-flight-fail' }), {
      onOptimisticOpen: selectRemoteSession,
    });
    selectRemoteSession('runner-1', 'other-session-2');
    deferredFail.resolve(Response.json({ receipt: { status: 'failed', code: 'connect_failed' } }, { status: 200 }));

    expect(await pendingFail).toBeNull();
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-2' });
  });

  it('does not roll back unknown connect receipt as explicit failure and reuses stable hubSessionId + clientCmdId on retry', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    const posted: Array<{ hubSessionId: string; clientCmdId: string }> = [];
    let postCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
          postCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id: string; client_cmd_id: string };
          posted.push({ hubSessionId: body.hub_session_id, clientCmdId: body.client_cmd_id });
          if (postCount === 1) {
            return Response.json({ error: 'gateway_timeout' }, { status: 408 });
          }
          return Response.json({
            hub_session_id: body.hub_session_id,
            receipt: {
              client_cmd_id: body.client_cmd_id,
              status: 'accepted',
              result: {
                binding: {
                  hub_session_id: body.hub_session_id,
                  workspace_path: '/repo',
                  execution_state: 'idle',
                  control_connected: true,
                },
              },
            },
          });
        }
        // Detail query for reconcileUnknownCandidateConnect: command not found yet -> unknown
        return Response.json({ binding: null, commands: [], events: [], cursor: 0 });
      }),
    );

    const cand = makeCandidate({ provider: 'claude', providerSessionId: 'claude-prov-timeout-1' });
    const first = await actions.resumeCandidate(runner, cand, { onOptimisticOpen: selectRemoteSession });

    expect(first).toBeNull();
    expect(posted).toHaveLength(1);
    const firstHubId = posted[0]!.hubSessionId;
    const firstCmdId = posted[0]!.clientCmdId;
    // Unknown outcome must NOT roll back activeTarget or optimistic session
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: firstHubId });
    expect(params.sessionsRef.current).toHaveLength(1);
    expect(params.sessionsRef.current[0]?.hubSessionId).toBe(firstHubId);

    // Retry while offline must preserve pending identity and avoid POST or rollback
    vi.stubGlobal('navigator', { onLine: false });
    const offlineRetry = await actions.resumeCandidate(runner, cand, { onOptimisticOpen: selectRemoteSession });
    expect(offlineRetry).toBeNull();
    expect(posted).toHaveLength(1);
    expect(params.sessionsRef.current).toHaveLength(1);

    // Retry when back online reuses exact same hubSessionId and clientCmdId without duplicate session
    vi.stubGlobal('navigator', { onLine: true });
    const second = await actions.resumeCandidate(runner, cand, { onOptimisticOpen: selectRemoteSession });
    expect(second).toBe(firstHubId);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual({ hubSessionId: firstHubId, clientCmdId: firstCmdId });
    expect(params.sessionsRef.current).toHaveLength(1);
    expect(params.sessionsRef.current[0]).toMatchObject({
      hubSessionId: firstHubId,
      controlConnected: true,
    });
  });

  it('keeps focus on switched session across timeout, late reconcile receipt, and subsequent retry without duplicate sessions', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    const cand = makeCandidate({ provider: 'claude', providerSessionId: 'claude-prov-switch-1' });
    const posted: Array<{ hubSessionId: string; clientCmdId: string }> = [];
    const deferredReconcile = Promise.withResolvers<Response>();
    let phase: 'timeout_then_late_reconcile' | 'timeout_then_retry_reconciled' = 'timeout_then_late_reconcile';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id: string; client_cmd_id: string };
          posted.push({ hubSessionId: body.hub_session_id, clientCmdId: body.client_cmd_id });
          return Response.json({ error: 'gateway_timeout' }, { status: 408 });
        }
        if (phase === 'timeout_then_late_reconcile') {
          return deferredReconcile.promise;
        }
        const last = posted[posted.length - 1]!;
        return Response.json({
          binding: {
            hub_session_id: 'hub-authoritative-reconciled',
            provider_session_id: cand.providerSessionId,
            workspace_path: '/repo',
            execution_state: 'idle',
            control_connected: true,
          },
          commands: [{
            command: { client_cmd_id: last.clientCmdId, hub_session_id: last.hubSessionId },
            receipt: {
              client_cmd_id: last.clientCmdId,
              status: 'accepted',
              result: { binding: { hub_session_id: 'hub-authoritative-reconciled', execution_state: 'idle', control_connected: true } },
            },
          }],
          events: [],
          cursor: 1,
        });
      }),
    );

    // 1) Connect times out (408); while reconcileUnknownCandidateConnect is in flight, user switches to another session
    const pendingConnect = actions.resumeCandidate(runner, cand, { onOptimisticOpen: selectRemoteSession });
    await Promise.resolve();
    await Promise.resolve();
    selectRemoteSession('runner-1', 'other-session-focus');
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-focus' });

    // Late reconcile confirms the server bound an authoritative hub_session_id
    deferredReconcile.resolve(
      Response.json({
        binding: {
          hub_session_id: 'hub-late-reconciled',
          provider_session_id: cand.providerSessionId,
          workspace_path: '/repo',
          execution_state: 'idle',
          control_connected: true,
        },
        commands: [{
          command: { client_cmd_id: posted[0]!.clientCmdId, hub_session_id: posted[0]!.hubSessionId },
          receipt: {
            client_cmd_id: posted[0]!.clientCmdId,
            status: 'accepted',
            result: { binding: { hub_session_id: 'hub-late-reconciled', execution_state: 'idle', control_connected: true } },
          },
        }],
        events: [],
        cursor: 1,
      }),
    );

    expect(await pendingConnect).toBeNull();
    // Focus MUST remain on other-session-focus, while sessionsRef deduplicates to single bound session
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-focus' });
    expect(params.refreshActiveHistory).not.toHaveBeenCalled();
    expect(params.sessionsRef.current).toHaveLength(1);
    expect(params.sessionsRef.current[0]?.hubSessionId).toBe('hub-late-reconciled');

    // 2) Clicking the candidate again switches to the already-reconciled session without posting a duplicate connect
    const reopened = await actions.resumeCandidate(runner, cand, { onOptimisticOpen: selectRemoteSession });
    expect(reopened).toBe('hub-late-reconciled');
    expect(posted).toHaveLength(1);
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'hub-late-reconciled' });

    // 3) Separate candidate: timeout -> reconcile unknown -> switch session -> retry pre-reconciles without duplicate POST
    const cand2 = makeCandidate({ provider: 'claude', providerSessionId: 'claude-prov-switch-2' });
    let detailCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id: string; client_cmd_id: string };
          posted.push({ hubSessionId: body.hub_session_id, clientCmdId: body.client_cmd_id });
          return Response.json({ error: 'gateway_timeout' }, { status: 408 });
        }
        detailCalls += 1;
        if (detailCalls === 1) {
          return Response.json({ binding: null, commands: [], events: [], cursor: 0 });
        }
        const last = posted[posted.length - 1]!;
        return Response.json({
          binding: {
            hub_session_id: last.hubSessionId,
            provider_session_id: cand2.providerSessionId,
            workspace_path: '/repo',
            execution_state: 'idle',
            control_connected: true,
          },
          commands: [{
            command: { client_cmd_id: last.clientCmdId, hub_session_id: last.hubSessionId },
            receipt: { client_cmd_id: last.clientCmdId, status: 'accepted' },
          }],
          events: [],
          cursor: 2,
        });
      }),
    );

    phase = 'timeout_then_retry_reconciled';
    expect(await actions.resumeCandidate(runner, cand2, { onOptimisticOpen: selectRemoteSession })).toBeNull();
    expect(posted).toHaveLength(2);
    const cand2HubId = posted[1]!.hubSessionId;
    selectRemoteSession('runner-1', 'other-session-focus-2');
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-focus-2' });

    const retried = await actions.resumeCandidate(runner, cand2, { onOptimisticOpen: selectRemoteSession });
    expect(retried).toBe(cand2HubId);
    // Pre-reconcile succeeded, so NO second POST was sent and no duplicate session was created
    expect(posted).toHaveLength(2);
    expect(params.sessionsRef.current.filter((s) => s.providerSessionId === cand2.providerSessionId)).toHaveLength(1);
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: cand2HubId });

    // 4) Retry after timeout where user switches away while retry POST is in flight -> late receipt reuses IDs, no focus steal, no duplicates
    const cand3 = makeCandidate({ provider: 'claude', providerSessionId: 'claude-prov-switch-3' });
    const deferredRetryPost = Promise.withResolvers<Response>();
    let cand3PostCount = 0;
    const cand3Posted: Array<{ hubSessionId: string; clientCmdId: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
          cand3PostCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id: string; client_cmd_id: string };
          cand3Posted.push({ hubSessionId: body.hub_session_id, clientCmdId: body.client_cmd_id });
          if (cand3PostCount === 1) return Response.json({ error: 'gateway_timeout' }, { status: 408 });
          return deferredRetryPost.promise;
        }
        return Response.json({ binding: null, commands: [], events: [], cursor: 0 });
      }),
    );

    expect(await actions.resumeCandidate(runner, cand3, { onOptimisticOpen: selectRemoteSession })).toBeNull();
    selectRemoteSession('runner-1', 'other-session-focus-3');
    const pendingRetry = actions.resumeCandidate(runner, cand3, { onOptimisticOpen: selectRemoteSession });
    await Promise.resolve();
    await Promise.resolve();
    selectRemoteSession('runner-1', 'other-session-focus-4');
    deferredRetryPost.resolve(
      Response.json({
        receipt: {
          client_cmd_id: cand3Posted[0]!.clientCmdId,
          status: 'accepted',
          result: {
            binding: {
              hub_session_id: 'hub-cand3-authoritative',
              workspace_path: '/repo',
              execution_state: 'idle',
              control_connected: true,
            },
          },
        },
      }),
    );

    expect(await pendingRetry).toBeNull();
    expect(cand3Posted).toHaveLength(2);
    expect(cand3Posted[1]).toEqual(cand3Posted[0]);
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-focus-4' });
    expect(params.sessionsRef.current.filter((s) => s.providerSessionId === cand3.providerSessionId)).toHaveLength(1);
    expect(
      params.sessionsRef.current.find((s) => s.providerSessionId === cand3.providerSessionId)?.hubSessionId,
    ).toBe('hub-cand3-authoritative');
  });

  it('fences concurrent clicks when called without onOptimisticOpen', async () => {
    const { runner, state, params, actions } = setupHarness();
    const initialEpoch = params.navigationEpochRef.current;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id?: string };
        return Response.json({
          receipt: { status: 'succeeded', result: { binding: { hub_session_id: body.hub_session_id } } },
        });
      }),
    );

    const result = await actions.resumeCandidate(runner, makeCandidate({ providerSessionId: 'prov-no-cb' }));

    expect(result).toBeTruthy();
    expect(params.navigationEpochRef.current).toBe(initialEpoch + 1);
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: result });
    expect(params.refreshActiveHistory).toHaveBeenCalledWith(false, { background: false });
  });

  it('exposes inserted optimistic session to applyExplicitRemoteSelection even when React defers setSessions', async () => {
    const onSelectNative = vi.fn();
    const { runner, state, params, actions, selectRemoteSession, flushDeferredSessions } = setupHarness({
      deferSetSessions: true,
      runnerOverrides: { localDirect: true },
      nativeIds: new Set(['prov-native-1']),
      onSelectNative,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          receipt: { status: 'succeeded', result: { binding: { hub_session_id: 'hub-native-1' } } },
        }),
      ),
    );

    await actions.resumeCandidate(
      runner,
      makeCandidate({ provider: 'osmat', providerSessionId: 'prov-native-1' }),
      { onOptimisticOpen: selectRemoteSession },
    );
    flushDeferredSessions();

    expect(state.optimisticOpenCalls[0]?.seenInRef).toBe(true);
    expect(onSelectNative).toHaveBeenCalledWith('prov-native-1');
    expect(params.sessionsRef.current.some((s) => s.hubSessionId === 'hub-native-1')).toBe(true);
  });
});
