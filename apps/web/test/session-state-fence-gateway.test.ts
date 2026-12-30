/**
 * Regression tests for local-direct session convergence during cloud gateway outages
 * (`unavailable` / `pending`) while preserving cloud cursor fencing and client-clock fencing.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { retainMissingSessions } from '../src/state/agentHubGatewayFeedback';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeRunner(id: string, overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id,
    online: true,
    hostGeneration: `${id}-gen-1`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    codexTurnSteer: true,
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub-local',
    runnerId: 'ws-local',
    title: 'Local Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'running',
    controlConnected: true,
    hostGeneration: 'ws-local-gen-1',
    online: true,
    providerSessionId: 'prov-local',
    currentTurnId: 'turn-1',
    bindingStateAtMs: 10_000,
    bindingCursor: 50,
    lastActivityAtMs: 10_000,
    ...overrides,
  };
}

describe('local-direct convergence during cloud gateway outages', () => {
  for (const gatewayState of ['unavailable', 'pending'] as const) {
    it(`converges fresh local-direct running session to idle during gateway ${gatewayState} outage and clears stale bindingCursor`, () => {
      const localRunner = makeRunner('ws-local', { localDirect: true });
      const cloudRunner = makeRunner('ws-cloud', { localDirect: false });
      const prevLocal = makeSession({
        runnerId: 'ws-local',
        hubSessionId: 'hub-local',
        executionState: 'running',
        currentTurnId: 'turn-1',
        bindingStateAtMs: 10_000,
        bindingCursor: 50,
      });
      const prevCloud = makeSession({
        runnerId: 'ws-cloud',
        hubSessionId: 'hub-cloud',
        hostGeneration: 'ws-cloud-gen-1',
        providerSessionId: 'prov-cloud',
        executionState: 'running',
        currentTurnId: 'turn-cloud-1',
        bindingStateAtMs: 10_000,
        bindingCursor: 50,
      });
      const freshLocalIdle = makeSession({
        runnerId: 'ws-local',
        hubSessionId: 'hub-local',
        executionState: 'idle',
        currentTurnId: null,
        bindingStateAtMs: undefined,
        bindingCursor: undefined,
      });

      const retained = retainMissingSessions(
        { cursor: 0, runners: [localRunner], sessions: [freshLocalIdle] },
        { cursor: 50, runners: [localRunner, cloudRunner], sessions: [prevLocal, prevCloud] },
        gatewayState,
      );

      expect(retained.snapshotCursor).toBe(0);
      expect(retained.retainedSessionKeys).toEqual(new Set(['ws-cloud::hub-cloud']));
      expect(retained.localDirectSessionKeys).toEqual(new Set(['ws-local::hub-local']));

      const stabilized = stabilizeSessions(
        [prevLocal, prevCloud],
        retained.sessions,
        20_000,
        retained.snapshotCursor,
        false,
        retained.retainedSessionKeys,
        retained.localDirectSessionKeys,
      );

      const nextLocal = stabilized.find((s) => s.runnerId === 'ws-local' && s.hubSessionId === 'hub-local')!;
      expect(nextLocal.executionState).toBe('idle');
      expect(nextLocal.currentTurnId).toBeNull();
      expect(nextLocal.online).toBe(true);
      expect(nextLocal.bindingStateAtMs).toBe(20_000);
      expect(nextLocal.bindingCursor).toBeUndefined();

      const nextCloud = stabilized.find((s) => s.runnerId === 'ws-cloud' && s.hubSessionId === 'hub-cloud')!;
      if (gatewayState === 'pending') {
        expect(nextCloud).toBe(prevCloud);
        expect(nextCloud.executionState).toBe('running');
        expect(nextCloud.bindingCursor).toBe(50);
      } else {
        expect(nextCloud.online).toBe(false);
        expect(nextCloud.executionState).toBe('idle');
        expect(nextCloud.bindingCursor).toBe(50);
      }
    });
  }

  it('preserves cursorless passive-downgrade rejection for cloud-only sessions and retained local-direct rows', () => {
    const cloudRunner = makeRunner('ws-cloud', { localDirect: false });
    const localRunner = makeRunner('ws-local', { localDirect: true });
    const prevCloud = makeSession({
      runnerId: 'ws-cloud',
      hubSessionId: 'hub-cloud',
      hostGeneration: 'ws-cloud-gen-1',
      providerSessionId: 'prov-cloud',
      executionState: 'running',
      currentTurnId: 'turn-cloud-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 50,
    });
    const prevLocalOmitted = makeSession({
      runnerId: 'ws-local',
      hubSessionId: 'hub-omitted',
      providerSessionId: 'prov-omitted',
      executionState: 'running',
      currentTurnId: 'turn-omitted-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 50,
    });
    const freshCloudIdle = makeSession({
      runnerId: 'ws-cloud',
      hubSessionId: 'hub-cloud',
      hostGeneration: 'ws-cloud-gen-1',
      providerSessionId: 'prov-cloud',
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    const retained = retainMissingSessions(
      { cursor: 0, runners: [cloudRunner, localRunner], sessions: [freshCloudIdle] },
      { cursor: 50, runners: [cloudRunner, localRunner], sessions: [prevCloud, prevLocalOmitted] },
      'pending',
    );

    expect(retained.localDirectSessionKeys.size).toBe(0);
    expect(retained.retainedSessionKeys).toEqual(new Set(['ws-local::hub-omitted']));

    const stabilized = stabilizeSessions(
      [prevCloud, prevLocalOmitted],
      retained.sessions,
      20_000,
      retained.snapshotCursor,
      false,
      retained.retainedSessionKeys,
      retained.localDirectSessionKeys,
    );

    // Cloud-only cursorless downgrade is still fenced out.
    expect(stabilized.find((s) => s.hubSessionId === 'hub-cloud')).toBe(prevCloud);
    // Omitted session on localDirect runner was retained, not fresh, so it stays fenced.
    expect(stabilized.find((s) => s.hubSessionId === 'hub-omitted')).toBe(prevLocalOmitted);

    // Direct call with retained=true ignores allowCursorlessDowngrade=true.
    const idleIncoming = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    expect(reconcileSessionSnapshot(prevCloud, idleIncoming, 20_000, 0, false, true, true)).toBe(prevCloud);
  });

  it('still rejects stale in-flight local-direct polls via client clock (oldAtMs > snapshotStartedAt)', () => {
    const active = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-2',
      bindingStateAtMs: 25_000,
      bindingCursor: 50,
    });
    const staleIdle = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    const result = reconcileSessionSnapshot(active, staleIdle, 20_000, 0, false, false, true);
    expect(result).toBe(active);
    expect(result.executionState).toBe('running');
    expect(result.bindingCursor).toBe(50);
  });

  it('re-stamps bindingCursor cleanly on post-outage cloud recovery and propagates localDirectSessionKeys via readSessionSnapshots', async () => {
    const localRunner = makeRunner('ws-local', { localDirect: true });
    const prevLocal = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 50,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            cursor: 0,
            gateway_unavailable: true,
            gateway_status: 503,
            runners: [{ runner_id: 'ws-local', online: true, local_direct: true, host_generation: 'ws-local-gen-1' }],
            sessions: [
              {
                runner_id: 'ws-local',
                hub_session_id: 'hub-local',
                provider_session_id: 'prov-local',
                host_generation: 'ws-local-gen-1',
                provider: 'codex',
                workspace_path: '/repo',
                execution_state: 'idle',
                control_connected: true,
                current_turn_id: null,
                online: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    let sessions = [prevLocal];
    let appliedLocalDirectKeys: ReadonlySet<string> | undefined;
    const ac = new AbortController();
    await readSessionSnapshots(
      ac.signal,
      false,
      () => ({ cursor: 50, runners: [localRunner], sessions }),
      (snap) => {
        appliedLocalDirectKeys = snap.localDirectSessionKeys;
        sessions = stabilizeSessions(
          sessions,
          snap.sessions,
          20_000,
          snap.cursor,
          false,
          snap.retainedSessionKeys,
          snap.localDirectSessionKeys,
        );
      },
    );

    expect(appliedLocalDirectKeys).toEqual(new Set(['ws-local::hub-local']));
    expect(sessions[0]).toMatchObject({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: 20_000,
    });
    expect(sessions[0]?.bindingCursor).toBeUndefined();

    // Cloud gateway recovers at positive cursor 60 with same idle state: re-stamps bindingCursor.
    const cloudIdle = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    const recoveredIdle = stabilizeSessions(sessions, [cloudIdle], 25_000, 60, false);
    expect(recoveredIdle[0]?.executionState).toBe('idle');
    expect(recoveredIdle[0]?.bindingCursor).toBe(60);

    // Subsequent steady-state idle poll at cursor 65 preserves reference stability (no churn).
    const steadyIdle = stabilizeSessions(recoveredIdle, [cloudIdle], 30_000, 65, false);
    expect(steadyIdle).toBe(recoveredIdle);
    expect(steadyIdle[0]?.bindingCursor).toBe(60);

    // New cloud-tracked turn at cursor 70 advances bindingCursor cleanly.
    const nextTurn = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-2',
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    const runningAgain = stabilizeSessions(steadyIdle, [nextTurn], 35_000, 70, false);
    expect(runningAgain[0]?.executionState).toBe('running');
    expect(runningAgain[0]?.currentTurnId).toBe('turn-2');
    expect(runningAgain[0]?.bindingCursor).toBe(70);
  });
});
