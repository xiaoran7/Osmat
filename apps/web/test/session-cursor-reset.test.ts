/**
 * Regression tests for resetting per-session `bindingCursor` fences on gateway cursor reset
 * and cold-cache hydration (>30s), while preserving steady-state monotonic anti-flicker fencing.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo, SnapshotBindingUpdate } from '../src/lib/agenthubRemoteClient';
import {
  resolveInitialStreamAfterCursor,
  sanitizeColdCachedSessions,
  stabilizeSessions,
} from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { resolveGatewaySnapshotFeedback } from '../src/state/agentHubGatewayFeedback';
import {
  reconcileSessionSnapshot,
  shouldRejectBindingUpdate,
} from '../src/state/sessionStateFence';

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
  executionState: 'running',
  controlConnected: true,
  currentTurnId: 'turn-1',
  hostGeneration: 'gen-ws-a',
  online: true,
  desktopActive: false,
  lastActivityAtMs: 1_700_000_010_000,
  ...overrides,
});

const makeBindingUpdate = (
  cursor: number,
  bindingOverrides: Record<string, unknown> = {},
): SnapshotBindingUpdate => ({
  runnerId: 'ws-a',
  provider: 'codex',
  cursor,
  binding: {
    hub_session_id: 'hub-a',
    provider_session_id: 'prov-a',
    workspace_path: '/work/osmat',
    host_generation: 'gen-ws-a',
    execution_state: 'idle',
    control_connected: true,
    current_turn_id: null,
    ...bindingOverrides,
  } as SnapshotBindingUpdate['binding'],
});

describe('Per-session cursor fence reset on gateway cursor reset and cold reload', () => {
  it('converges running session to idle on first post-reset snapshot and accepts subsequent low-cursor SSE updates', () => {
    const regression = { armed: true, regressedWatermark: null as number | null };
    const feedback = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 50,
      currentSnapshotCursor: 50,
      incomingCursor: 3,
      regression,
    });
    expect(feedback.cursorReset).toBe(true);
    expect(feedback.nextGlobalCursor).toBe(3);

    const prevSession = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 50,
    });
    const postResetIdleSnapshot = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    const stabilized = stabilizeSessions(
      [prevSession],
      [postResetIdleSnapshot],
      1_700_000_020_000,
      3,
      feedback.cursorReset,
    );
    expect(stabilized[0]?.executionState).toBe('idle');
    expect(stabilized[0]?.currentTurnId).toBeNull();
    expect(stabilized[0]?.bindingCursor).toBe(3);

    // Subsequent SSE update at cursor 5 (> 3, but < stale 50) passes shouldRejectBindingUpdate
    expect(
      shouldRejectBindingUpdate(
        stabilized[0]!,
        { executionState: 'running', currentTurnId: 'turn-2' },
        1_700_000_025_000,
        5,
      ),
    ).toBe(false);

    const afterSse = applyBindingUpdatesToSessions(
      stabilized,
      [
        makeBindingUpdate(5, {
          execution_state: 'running',
          current_turn_id: 'turn-2',
        }),
      ],
      [makeRunner()],
      1_700_000_025_000,
    );
    expect(afterSse[0]?.executionState).toBe('running');
    expect(afterSse[0]?.currentTurnId).toBe('turn-2');
    expect(afterSse[0]?.bindingCursor).toBe(5);

    // Following SSE completion at cursor 6 also applies cleanly
    const afterDoneSse = applyBindingUpdatesToSessions(
      afterSse,
      [makeBindingUpdate(6, { execution_state: 'idle', current_turn_id: null })],
      [makeRunner()],
      1_700_000_030_000,
    );
    expect(afterDoneSse[0]?.executionState).toBe('idle');
    expect(afterDoneSse[0]?.currentTurnId).toBeNull();
    expect(afterDoneSse[0]?.bindingCursor).toBe(6);
  });

  it('replaces stale bindingCursor on unchanged running sessions and clears it when reset cursor is 0', () => {
    const prevRunning = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 50,
    });
    const stillRunningSnap = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
    });

    const resetToLowCursor = reconcileSessionSnapshot(
      prevRunning,
      stillRunningSnap,
      1_700_000_020_000,
      3,
      true,
    );
    expect(resetToLowCursor.executionState).toBe('running');
    expect(resetToLowCursor.bindingCursor).toBe(3);

    // SSE completion at cursor 5 must now be accepted
    expect(
      shouldRejectBindingUpdate(
        resetToLowCursor,
        { executionState: 'idle', currentTurnId: null },
        1_700_000_025_000,
        5,
      ),
    ).toBe(false);

    // Reset with incoming cursor 0 (no positive cursor yet) strips stale cursor 50
    const resetToZero = reconcileSessionSnapshot(
      prevRunning,
      makeSession({ executionState: 'idle', currentTurnId: null }),
      1_700_000_020_000,
      0,
      true,
    );
    expect(resetToZero.executionState).toBe('idle');
    expect(resetToZero.bindingCursor).toBeUndefined();
  });

  it('clears bindingCursor in sanitizeColdCachedSessions after 30s while keeping live badges until 60s', () => {
    const cachedAt = 1_700_000_000_000;
    const cachedRunning = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
      desktopActive: true,
      bindingStateAtMs: cachedAt - 1_000,
      bindingCursor: 80,
    });
    const cachedIdle = makeSession({
      hubSessionId: 'hub-b',
      providerSessionId: 'prov-b',
      executionState: 'idle',
      currentTurnId: null,
      desktopActive: false,
      bindingStateAtMs: cachedAt - 1_000,
      bindingCursor: 80,
    });

    // 1. Warm cache (<= 30s): preserves both bindingCursor and live badges
    const warmNow = cachedAt + 20_000;
    expect(resolveInitialStreamAfterCursor(cachedAt, 80, warmNow)).toBe(80);
    const warm = sanitizeColdCachedSessions(cachedAt, [cachedRunning, cachedIdle], warmNow);
    expect(warm[0]?.bindingCursor).toBe(80);
    expect(warm[0]?.executionState).toBe('running');
    expect(warm[0]?.desktopActive).toBe(true);
    expect(warm[1]?.bindingCursor).toBe(80);

    // 2. Cold stream cache (> 30s and <= 60s): clears bindingCursor while keeping live badges
    const midColdNow = cachedAt + 45_000;
    expect(resolveInitialStreamAfterCursor(cachedAt, 80, midColdNow)).toBe(0);
    const midCold = sanitizeColdCachedSessions(cachedAt, [cachedRunning, cachedIdle], midColdNow);
    expect(midCold[0]?.bindingCursor).toBeUndefined();
    expect(midCold[0]?.executionState).toBe('running');
    expect(midCold[0]?.desktopActive).toBe(true);
    expect(midCold[0]?.currentTurnId).toBe('turn-1');
    expect(midCold[1]?.bindingCursor).toBeUndefined();

    // First post-reload snapshot at lower cursor 3 converges immediately
    const afterMidColdSnap = stabilizeSessions(
      midCold,
      [
        makeSession({ executionState: 'idle', currentTurnId: null, desktopActive: false }),
        makeSession({ hubSessionId: 'hub-b', providerSessionId: 'prov-b', executionState: 'running', currentTurnId: 'turn-b' }),
      ],
      midColdNow + 500,
      3,
    );
    expect(afterMidColdSnap[0]?.executionState).toBe('idle');
    expect(afterMidColdSnap[0]?.bindingCursor).toBe(3);
    expect(afterMidColdSnap[1]?.executionState).toBe('running');
    expect(afterMidColdSnap[1]?.bindingCursor).toBe(3);

    // 3. Stale cache (> 60s): clears both bindingCursor and live badges
    const staleNow = cachedAt + 90_000;
    const stale = sanitizeColdCachedSessions(cachedAt, [cachedRunning, cachedIdle], staleNow);
    expect(stale[0]?.bindingCursor).toBeUndefined();
    expect(stale[0]?.executionState).toBe('idle');
    expect(stale[0]?.desktopActive).toBe(false);
    expect(stale[0]?.currentTurnId).toBeNull();
    expect(stale[1]?.bindingCursor).toBeUndefined();

    // 4. Absent cachedAt: clears both bindingCursor and live badges
    const noTimestamp = sanitizeColdCachedSessions(undefined, [cachedRunning, cachedIdle], staleNow);
    expect(noTimestamp[0]?.bindingCursor).toBeUndefined();
    expect(noTimestamp[0]?.executionState).toBe('idle');
    expect(noTimestamp[1]?.bindingCursor).toBeUndefined();
  });

  it('preserves steady-state monotonic bindingCursor anti-flicker fencing when cursorReset is false', () => {
    const prevRunning = makeSession({
      executionState: 'running',
      currentTurnId: 'turn-1',
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 50,
    });
    const laggingIdleSnap = makeSession({
      executionState: 'idle',
      currentTurnId: null,
    });

    // Without cursorReset, a lower-cursor snapshot (45 < 50) is still fenced out
    const fencedDefault = stabilizeSessions([prevRunning], [laggingIdleSnap], 1_700_000_020_000, 45);
    expect(fencedDefault[0]?.executionState).toBe('running');
    expect(fencedDefault[0]?.bindingCursor).toBe(50);

    const fencedExplicitFalse = stabilizeSessions([prevRunning], [laggingIdleSnap], 1_700_000_020_000, 45, false);
    expect(fencedExplicitFalse[0]?.executionState).toBe('running');
    expect(fencedExplicitFalse[0]?.bindingCursor).toBe(50);

    // Lower-cursor SSE update is also still rejected in steady state
    expect(
      shouldRejectBindingUpdate(
        fencedExplicitFalse[0]!,
        { executionState: 'idle', currentTurnId: null },
        1_700_000_025_000,
        45,
      ),
    ).toBe(true);
  });
});
