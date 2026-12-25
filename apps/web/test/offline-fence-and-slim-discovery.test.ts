import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { mergeSlimRunnersWithoutFlash, stabilizeSessions } from '../src/state/agentHubDiff';
import { retainMissingSessions } from '../src/state/agentHubGatewayFeedback';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    providerSessionId: 'prov-1',
    title: 'Active Task',
    agent: 'codex',
    workspacePath: '/ws/app',
    executionState: 'running',
    currentTurnId: 'turn-1',
    controlConnected: true,
    desktopActive: false,
    hostGeneration: 'gen-1',
    online: true,
    bindingStateAtMs: 1_500,
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/ws/app'],
    workspaceLabels: { '/ws/app': 'App' },
    remoteFsSupported: true,
    hasFullDiscovery: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: 'cand-old',
        workspacePath: '/ws/app',
        title: 'Existing Task',
        executionState: 'idle',
      },
      {
        provider: 'codex',
        providerSessionId: 'cand-active',
        workspacePath: '/ws/app',
        title: 'Active Task',
        executionState: 'idle',
      },
    ],
    ...overrides,
  };
}

describe('offline fence convergence and slim discovery preservation', () => {
  it('converges online sessions to offline even when an in-flight SSE update bumped bindingStateAtMs past snapshotStartedAt', () => {
    const snapshotStartedAt = 1_000;
    const prevSession = makeSession({
      online: true,
      controlConnected: true,
      executionState: 'running',
      currentTurnId: 'turn-live',
      bindingStateAtMs: 1_500,
    });

    const offline = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 10, runners: [], sessions: [prevSession] },
      'unavailable',
    );

    const stabilized = stabilizeSessions([prevSession], offline.sessions, snapshotStartedAt);
    expect(stabilized).toHaveLength(1);
    expect(stabilized[0]).toMatchObject({
      online: false,
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: 1_500,
    });

    // Stale online snapshots predating bindingStateAtMs are still fenced out.
    const staleOnlineSnapshot = makeSession({
      online: true,
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
    });
    expect(reconcileSessionSnapshot(prevSession, staleOnlineSnapshot, snapshotStartedAt)).toBe(prevSession);

    // Offline transition with newer snapshotStartedAt advances bindingStateAtMs monotonically.
    const laterOffline = reconcileSessionSnapshot(prevSession, offline.sessions[0]!, 2_000);
    expect(laterOffline).toMatchObject({
      online: false,
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: 2_000,
    });
  });

  it('clears currentTurnId on offline retained connecting/unknown sessions while preserving terminal executionState', () => {
    const connecting = makeSession({
      hubSessionId: 'hub-conn',
      providerSessionId: 'prov-conn',
      executionState: 'connecting',
      currentTurnId: 'turn-conn',
    });
    const unknown = makeSession({
      hubSessionId: 'hub-unk',
      providerSessionId: 'prov-unk',
      executionState: 'unknown',
      currentTurnId: 'turn-unk',
    });
    const completed = makeSession({
      hubSessionId: 'hub-done',
      providerSessionId: 'prov-done',
      executionState: 'completed',
      currentTurnId: 'turn-done',
      controlConnected: false,
    });

    const offline = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 12, runners: [], sessions: [connecting, unknown, completed] },
      'unavailable',
    );

    expect(offline.sessions).toHaveLength(3);
    expect(offline.sessions[0]).toMatchObject({
      hubSessionId: 'hub-conn',
      online: false,
      controlConnected: false,
      desktopActive: false,
      executionState: 'connecting',
      currentTurnId: null,
    });
    expect(offline.sessions[1]).toMatchObject({
      hubSessionId: 'hub-unk',
      online: false,
      controlConnected: false,
      desktopActive: false,
      executionState: 'unknown',
      currentTurnId: null,
    });
    expect(offline.sessions[2]).toMatchObject({
      hubSessionId: 'hub-done',
      online: false,
      controlConnected: false,
      desktopActive: false,
      executionState: 'completed',
      currentTurnId: null,
    });
  });

  it('preserves merged candidates and hasFullDiscovery on same-generation partial slim snapshots with active candidates', () => {
    const prev = makeRunner({ online: true, hostGeneration: 'gen-1', hasFullDiscovery: true });
    const partialSlimWithActive: RemoteRunnerInfo = {
      id: 'runner-1',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: [],
      workspaceLabels: {},
      remoteFsSupported: true,
      hasFullDiscovery: false,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-active',
          workspacePath: '/ws/app',
          title: 'Active Task',
          executionState: 'running',
          desktopActive: true,
        },
      ],
    };

    const [merged] = mergeSlimRunnersWithoutFlash([prev], [partialSlimWithActive]);
    expect(merged).toBeDefined();
    expect(merged!.hasFullDiscovery).toBe(true);
    expect(merged!.candidates.map((c) => c.providerSessionId)).toEqual(['cand-old', 'cand-active']);
    expect(merged!.candidates.find((c) => c.providerSessionId === 'cand-active')).toMatchObject({
      executionState: 'running',
      desktopActive: true,
    });

    // Offline transition still clears hasFullDiscovery even if partial candidates are present.
    const [offlineMerged] = mergeSlimRunnersWithoutFlash(
      [prev],
      [{ ...partialSlimWithActive, online: false }],
    );
    expect(offlineMerged!.online).toBe(false);
    expect(offlineMerged!.hasFullDiscovery).toBe(false);

    // hostGeneration change still resets hasFullDiscovery to false so /hello re-hydrates.
    const [newGenMerged] = mergeSlimRunnersWithoutFlash(
      [prev],
      [{ ...partialSlimWithActive, hostGeneration: 'gen-2' }],
    );
    expect(newGenMerged!.hostGeneration).toBe('gen-2');
    expect(newGenMerged!.hasFullDiscovery).toBe(false);
  });
});
