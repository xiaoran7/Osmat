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

  it('clears activeTarget and rolls back optimistic session in sessionsRef on connect failure', async () => {
    const { runner, state, params, actions, selectRemoteSession } = setupHarness();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { receipt: { status: 'failed', code: 'connect_failed', message: 'connect failed' } },
          { status: 500 },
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

    // Also verify failed connect does not clear activeTarget if user clicked away
    const deferredFail = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferredFail.promise));

    const pendingFail = actions.resumeCandidate(runner, makeCandidate({ providerSessionId: 'prov-in-flight-fail' }), {
      onOptimisticOpen: selectRemoteSession,
    });
    selectRemoteSession('runner-1', 'other-session-2');
    deferredFail.resolve(Response.json({ receipt: { status: 'failed' } }, { status: 500 }));

    expect(await pendingFail).toBeNull();
    expect(state.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'other-session-2' });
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
