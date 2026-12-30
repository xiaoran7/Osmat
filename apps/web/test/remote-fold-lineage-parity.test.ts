import { beforeEach, describe, expect, it } from 'vitest';
import {
  advanceRemoteFoldState,
  clearRemoteFoldLineageCache,
  resolveIncrementalContextUsage,
} from '../src/lib/remoteFoldLineage';
import {
  foldRemoteEvents,
  type RemoteDiscoveryCandidate,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { resolveActiveContextUsage } from '../src/state/agentHubHistory';

function makeTurnStarted(cursor: number, hubSessionId: string, turnId: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: 'runner-1',
    payload: {
      type: 'event',
      event: {
        kind: 'turn/started',
        binding: { hub_session_id: hubSessionId, current_turn_id: turnId },
        raw: { params: { turnId } },
      },
    },
  };
}

function makeErrorEvent(
  cursor: number,
  hubSessionId: string,
  turnId: string,
  message: string,
  willRetry: boolean,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: 'runner-1',
    payload: {
      type: 'event',
      event: {
        kind: 'error',
        binding: { hub_session_id: hubSessionId, current_turn_id: turnId },
        raw: {
          params: {
            turnId,
            willRetry,
            error: { message },
          },
        },
      },
    },
  };
}

function makeHostLost(cursor: number): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: 'runner-1',
    payload: {
      type: 'host_lost',
    },
  };
}

function makeCandidate(overrides: Partial<RemoteDiscoveryCandidate> = {}): RemoteDiscoveryCandidate {
  return {
    providerSessionId: 'prov-session-1',
    workspacePath: '/workspace/demo',
    title: 'Demo session',
    provider: 'anthropic',
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub-1',
    runnerId: 'runner-1',
    title: 'Demo session',
    agent: 'claude',
    workspacePath: '/workspace/demo',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    providerSessionId: 'prov-session-1',
    ...overrides,
  };
}

function makeRunner(candidates: RemoteDiscoveryCandidate[]): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    name: 'Workstation',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/workspace/demo'],
    models: [],
    candidates,
  };
}

describe('remoteFoldLineage parity with @xiaoran7/agenthub-remote-core', () => {
  beforeEach(() => {
    clearRemoteFoldLineageCache();
  });

  it('clears failure.retrying on incremental host_lost to match a fresh full fold', () => {
    const hubSessionId = 'hub-host-lost-retry';
    const initialEvents: RemoteEventEnvelope[] = [
      makeTurnStarted(1, hubSessionId, 'turn-1'),
      makeErrorEvent(2, hubSessionId, 'turn-1', 'Temporary upstream disconnect', true),
    ];

    const initialState = advanceRemoteFoldState(initialEvents, hubSessionId, () => null, () => null);
    expect(initialState.failure).toEqual({
      turnId: 'turn-1',
      message: 'Temporary upstream disconnect',
      retrying: true,
    });

    const withHostLost: RemoteEventEnvelope[] = [...initialEvents, makeHostLost(3)];
    const incrementalState = advanceRemoteFoldState(withHostLost, hubSessionId, () => null, () => null);

    clearRemoteFoldLineageCache();
    const fullFoldState = advanceRemoteFoldState(withHostLost, hubSessionId, () => null, () => null);

    expect(incrementalState.failure).toEqual(fullFoldState.failure);
    expect(incrementalState.failure).toEqual({
      turnId: 'turn-1',
      message: 'Temporary upstream disconnect',
      retrying: false,
    });

    // Also verify end-to-end foldRemoteEvents surfaces the error item once incremental host_lost clears retrying.
    clearRemoteFoldLineageCache();
    const foldedBefore = foldRemoteEvents(initialEvents, hubSessionId);
    expect(foldedBefore.items.some((item) => item.id === 'err:turn-1')).toBe(false);
    const foldedAfter = foldRemoteEvents(withHostLost, hubSessionId);
    expect(foldedAfter.items).toContainEqual({
      id: 'err:turn-1',
      kind: 'system',
      text: 'Temporary upstream disconnect',
    });
  });

  it('keeps failure unchanged on incremental host_lost when no active retrying failure exists', () => {
    const noFailureHub = 'hub-host-lost-none';
    const baseNoFailure = [makeTurnStarted(1, noFailureHub, 'turn-1')];
    expect(advanceRemoteFoldState(baseNoFailure, noFailureHub, () => null, () => null).failure).toBeNull();
    const afterNoFailureHostLost = advanceRemoteFoldState(
      [...baseNoFailure, makeHostLost(2)],
      noFailureHub,
      () => null,
      () => null,
    );
    expect(afterNoFailureHostLost.failure).toBeNull();

    const terminalFailureHub = 'hub-host-lost-non-retrying';
    const baseTerminalFailure = [
      makeTurnStarted(1, terminalFailureHub, 'turn-2'),
      makeErrorEvent(2, terminalFailureHub, 'turn-2', 'Fatal error', false),
    ];
    const beforeTerminal = advanceRemoteFoldState(baseTerminalFailure, terminalFailureHub, () => null, () => null);
    expect(beforeTerminal.failure).toEqual({
      turnId: 'turn-2',
      message: 'Fatal error',
      retrying: false,
    });
    const afterTerminal = advanceRemoteFoldState(
      [...baseTerminalFailure, makeHostLost(3)],
      terminalFailureHub,
      () => null,
      () => null,
    );
    expect(afterTerminal.failure).toEqual({
      turnId: 'turn-2',
      message: 'Fatal error',
      retrying: false,
    });
  });

  it('preserves model, provider, and totalTokens in resolveIncrementalContextUsage and invalidates cache on metadata changes', () => {
    const cacheKey = 'runner-1::hub-context';
    const events: RemoteEventEnvelope[] = [];

    const initial = resolveIncrementalContextUsage(
      cacheKey,
      events,
      makeCandidate({
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        totalTokens: 12_000,
      }),
    );
    expect(initial).toEqual({
      used: 12_000,
      window: 1_000_000,
      source: 'reported',
    });

    // Updating totalTokens with the same events reference must invalidate cached usage.
    const updatedTokens = resolveIncrementalContextUsage(
      cacheKey,
      events,
      makeCandidate({
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        totalTokens: 24_500,
      }),
    );
    expect(updatedTokens).toEqual({
      used: 24_500,
      window: 1_000_000,
      source: 'reported',
    });

    // Updating model must invalidate cached usage and re-infer context window.
    const updatedModel = resolveIncrementalContextUsage(
      cacheKey,
      events,
      makeCandidate({
        provider: 'openai',
        model: 'gpt-5',
        totalTokens: 24_500,
      }),
    );
    expect(updatedModel).toEqual({
      used: 24_500,
      window: 200_000,
      source: 'reported',
    });

    // Updating provider must invalidate cached usage and re-infer context window.
    const updatedProvider = resolveIncrementalContextUsage(
      cacheKey,
      events,
      makeCandidate({
        provider: 'antigravity',
        model: 'custom-agent',
        totalTokens: 24_500,
      }),
    );
    expect(updatedProvider).toEqual({
      used: 24_500,
      window: 1_000_000,
      source: 'reported',
    });
  });

  it('reuses candidate model, provider, and totalTokens in resolveActiveContextUsage fallback path', () => {
    const candidate = makeCandidate({
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      totalTokens: 18_000,
    });
    const session = makeSession();
    const runner = makeRunner([candidate]);

    // Fallback path: historyVisible = false and activeTarget = null.
    expect(resolveActiveContextUsage(session, runner, null, false, [])).toEqual({
      used: 18_000,
      window: 1_000_000,
      source: 'reported',
    });

    // Active incremental path: historyVisible = true with target.
    expect(
      resolveActiveContextUsage(
        session,
        runner,
        { runnerId: 'runner-1', hubSessionId: 'hub-1' },
        true,
        [],
      ),
    ).toEqual({
      used: 18_000,
      window: 1_000_000,
      source: 'reported',
    });
  });

  it('returns null cleanly when candidate token and model/provider fields are undefined', () => {
    const bareCandidate: RemoteDiscoveryCandidate = {
      providerSessionId: 'prov-bare',
      workspacePath: '/workspace/demo',
      title: 'Bare session',
      provider: undefined as unknown as string,
      model: undefined,
      totalTokens: undefined,
      contextUsed: undefined,
      contextWindow: undefined,
    };
    const session = makeSession({ providerSessionId: 'prov-bare' });
    const runner = makeRunner([bareCandidate]);

    expect(resolveIncrementalContextUsage('runner-1::hub-bare', [], bareCandidate)).toBeNull();
    expect(resolveActiveContextUsage(session, runner, null, false, [])).toBeNull();
  });
});
