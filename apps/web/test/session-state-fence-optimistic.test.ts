/**
 * Behavioral regression tests for preserving `bindingCursor` floor across optimistic turn starts
 * and confirmed control transitions, plus same-client timestamp fencing for in-flight snapshots.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo, SnapshotBindingUpdate } from '../src/lib/agenthubRemoteClient';
import { applyConfirmedControlToSessions } from '../src/lib/codexControlView';
import { applyAcceptedTurnStartToSessions } from '../src/lib/remoteCommandReconcile';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { reconcileSessionSnapshot, shouldRejectBindingUpdate } from '../src/state/sessionStateFence';

const makeRunner = (id = 'ws-a'): RemoteRunnerInfo => ({
  id,
  deviceName: `Workstation ${id}`,
  online: true,
  hostGeneration: `gen-${id}`,
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  hasFullDiscovery: true,
  candidates: [],
});

const makeSession = (overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo => ({
  hubSessionId: 'hub-a',
  providerSessionId: 'prov-a',
  runnerId: 'ws-a',
  title: 'Workstation A',
  agent: 'codex',
  workspacePath: '/work/osmat',
  executionState: 'idle',
  controlConnected: true,
  currentTurnId: null,
  hostGeneration: 'gen-ws-a',
  online: true,
  desktopActive: false,
  lastActivityAtMs: 1_700_000_010_000,
  ...overrides,
});

const makeBindingUpdate = (
  cursor: number | undefined,
  binding: Partial<SnapshotBindingUpdate['binding']> = {},
): SnapshotBindingUpdate => ({
  runnerId: 'ws-a',
  provider: 'codex',
  ...(cursor !== undefined ? { cursor } : {}),
  binding: {
    hub_session_id: 'hub-a',
    provider_session_id: 'prov-a',
    workspace_path: '/work/osmat',
    host_generation: 'gen-ws-a',
    execution_state: 'idle',
    control_connected: true,
    current_turn_id: null,
    ...binding,
  } as SnapshotBindingUpdate['binding'],
});

describe('Optimistic turn start and control confirmation bindingCursor floor', () => {
  it('retains bindingCursor floor in applyAcceptedTurnStartToSessions and rejects delayed prior-turn SSE idle frames', () => {
    const settledTurn1 = makeSession({
      executionState: 'idle',
      controlConnected: true,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 110,
    });

    const optimistic = applyAcceptedTurnStartToSessions(
      [settledTurn1],
      'ws-a',
      'hub-a',
      'gen-ws-a',
      1_700_000_020_000,
      'turn-2',
      () => true,
    );

    const running = optimistic[0]!;
    expect(running.executionState).toBe('running');
    expect(running.currentTurnId).toBe('turn-2');
    expect(running.bindingCursor).toBe(110);

    const observedLater = (running.bindingStateAtMs ?? Date.now()) + 50;
    const idleView = { executionState: 'idle', currentTurnId: null, controlConnected: true };

    // Delayed prior-turn SSE idle at cursor 110, older cursor 105, or missing cursor must be rejected.
    expect(shouldRejectBindingUpdate(running, idleView, observedLater, 110)).toBe(true);
    expect(shouldRejectBindingUpdate(running, idleView, observedLater, 105)).toBe(true);
    expect(shouldRejectBindingUpdate(running, idleView, observedLater, undefined)).toBe(true);

    // End-to-end through applyBindingUpdatesToSessions: turn-2 stays running on delayed cursor-110 SSE idle.
    const afterDelayed = applyBindingUpdatesToSessions(
      optimistic,
      [makeBindingUpdate(110)],
      [makeRunner()],
      observedLater,
    );
    expect(afterDelayed[0]?.executionState).toBe('running');
    expect(afterDelayed[0]?.currentTurnId).toBe('turn-2');
    expect(afterDelayed[0]?.bindingCursor).toBe(110);

    // Strictly newer cursor (111 > 110) settles turn-2 immediately.
    expect(shouldRejectBindingUpdate(running, idleView, observedLater + 10, 111)).toBe(false);
    const settled = applyBindingUpdatesToSessions(
      afterDelayed,
      [makeBindingUpdate(111)],
      [makeRunner()],
      observedLater + 10,
    );
    expect(settled[0]?.executionState).toBe('idle');
    expect(settled[0]?.currentTurnId).toBeNull();
    expect(settled[0]?.bindingCursor).toBe(111);
  });

  it('retains bindingCursor floor in applyConfirmedControlToSessions and rejects replayed prior-cursor control rollbacks', () => {
    const unowned = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 110,
    });

    const takenOver = applyConfirmedControlToSessions(
      [unowned],
      'ws-a',
      {
        hubSessionId: 'hub-a',
        hostGeneration: 'gen-ws-a',
        providerSessionId: 'prov-a',
        controlConnected: true,
        executionState: 'idle',
        currentTurnId: null,
      },
      1_700_000_020_000,
    );
    expect(takenOver[0]?.controlConnected).toBe(true);
    expect(takenOver[0]?.bindingCursor).toBe(110);

    // Replayed SSE frame at cursor 110 (or older 108) arriving after confirmation cannot roll back control.
    const afterReplay = applyBindingUpdatesToSessions(
      takenOver,
      [makeBindingUpdate(110, { control_connected: false, execution_state: 'idle' })],
      [makeRunner()],
      1_700_000_020_050,
    );
    expect(afterReplay[0]?.controlConnected).toBe(true);
    expect(afterReplay[0]?.bindingCursor).toBe(110);

    // Strictly newer cursor (111 > 110) applies legitimate control release.
    const afterNewer = applyBindingUpdatesToSessions(
      afterReplay,
      [makeBindingUpdate(111, { control_connected: false, execution_state: 'idle' })],
      [makeRunner()],
      1_700_000_020_100,
    );
    expect(afterNewer[0]?.controlConnected).toBe(false);
    expect(afterNewer[0]?.bindingCursor).toBe(111);
  });

  it('fences pre-mutation in-flight snapshots with higher global cursor while accepting post-mutation, cursorReset, and offline snapshots', () => {
    const optimistic = makeSession({
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-2',
      bindingStateAtMs: 1_700_000_020_000,
      bindingCursor: 110,
    });
    const staleIdle = makeSession({
      executionState: 'idle',
      controlConnected: true,
      currentTurnId: null,
    });

    // In-flight snapshot started BEFORE local mutation (T=15s < T=20s) whose global cursor
    // advanced to 115 due to another workstation must NOT downgrade turn-2 to idle.
    const fenced = reconcileSessionSnapshot(optimistic, staleIdle, 1_700_000_015_000, 115);
    expect(fenced).toBe(optimistic);
    expect(fenced.executionState).toBe('running');
    expect(fenced.currentTurnId).toBe('turn-2');
    expect(fenced.bindingCursor).toBe(110);

    // Post-mutation snapshot (T=20s >= T=20s) with strictly newer cursor 116 settles turn-2 immediately.
    const settled = reconcileSessionSnapshot(optimistic, staleIdle, 1_700_000_020_000, 116);
    expect(settled.executionState).toBe('idle');
    expect(settled.currentTurnId).toBeNull();
    expect(settled.bindingCursor).toBe(116);

    // Gateway restart (cursorReset = true) at post-mutation timestamp still reconciles cleanly.
    const resetSettled = reconcileSessionSnapshot(optimistic, staleIdle, 1_700_000_021_000, 0, true);
    expect(resetSettled.executionState).toBe('idle');
    expect(resetSettled.bindingCursor).toBeUndefined();

    // Genuine offline transition (online: true -> false) always bypasses the fence.
    const offline = reconcileSessionSnapshot(
      optimistic,
      makeSession({ online: false, controlConnected: false, executionState: 'idle', currentTurnId: null }),
      1_700_000_015_000,
      115,
    );
    expect(offline.online).toBe(false);
    expect(offline.executionState).toBe('idle');
    expect(offline.currentTurnId).toBeNull();
  });
});
