/**
 * Behavior regression tests for monotonic gateway cursor fencing on SSE binding updates
 * and ownership-gated `bindingStateAtMs` stamping across disconnect/wake cycles.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  extractCursorBindingUpdates,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type SnapshotBindingUpdate,
  type StreamFrame,
} from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { applyConfirmedControlToSessions } from '../src/lib/codexControlView';
import { applyAcceptedTurnStartToSessions } from '../src/lib/remoteCommandRetry';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { retainMissingSessions } from '../src/state/agentHubGatewayFeedback';
import { reconcileHistoryRefresh, resolvePreloadedAdoption } from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

const makeRunner = (
  id: string,
  overrides: Partial<RemoteRunnerInfo> = {},
): RemoteRunnerInfo => ({
  id,
  deviceName: `Workstation ${id}`,
  online: true,
  hostGeneration: `gen-${id}`,
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  hasFullDiscovery: true,
  candidates: [],
  ...overrides,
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
  currentTurnId: 'turn-42',
  hostGeneration: 'gen-ws-a',
  online: true,
  desktopActive: false,
  lastActivityAtMs: 1_700_000_010_000,
  ...overrides,
});

const makeBindingUpdate = (
  overrides: {
    runnerId?: string;
    provider?: string;
    cursor?: number;
    binding?: Record<string, unknown>;
  } = {},
): SnapshotBindingUpdate => ({
  runnerId: overrides.runnerId ?? 'ws-a',
  provider: overrides.provider ?? 'codex',
  ...(overrides.cursor !== undefined ? { cursor: overrides.cursor } : {}),
  binding: {
    hub_session_id: 'hub-a',
    provider_session_id: 'prov-a',
    workspace_path: '/work/osmat',
    host_generation: 'gen-ws-a',
    execution_state: 'idle',
    control_connected: true,
    current_turn_id: null,
    ...(overrides.binding ?? {}),
  } as SnapshotBindingUpdate['binding'],
});

describe('SSE binding cursor fencing and ownership gates', () => {
  it('extracts positive gateway cursors from frame id and JSON payload during SSE binding extraction', () => {
    const frames: StreamFrame[] = [
      {
        id: '142',
        event: 'event',
        data: JSON.stringify({
          runner_id: 'ws-a',
          payload: {
            type: 'event',
            event: {
              binding: {
                hub_session_id: 'hub-a',
                provider_session_id: 'prov-a',
                workspace_path: '/work/osmat',
                execution_state: 'running',
                control_connected: true,
                current_turn_id: 'turn-42',
              },
            },
          },
        }),
      },
      {
        event: 'receipt',
        data: JSON.stringify({
          cursor: 145,
          runner_id: 'ws-b',
          payload: {
            type: 'receipt',
            receipt: {
              result: {
                binding: {
                  hub_session_id: 'hub-b',
                  provider_session_id: 'prov-b',
                  workspace_path: '/work/osmat',
                  execution_state: 'idle',
                  control_connected: true,
                  current_turn_id: null,
                },
              },
            },
          },
        }),
      },
      {
        event: 'event',
        data: JSON.stringify({
          runner_id: 'ws-a',
          payload: {
            type: 'event',
            event: {
              binding: {
                hub_session_id: 'hub-no-cursor',
                provider_session_id: 'prov-nc',
                workspace_path: '/work/osmat',
                execution_state: 'idle',
                control_connected: false,
                current_turn_id: null,
              },
            },
          },
        }),
      },
    ];

    const updates = extractCursorBindingUpdates(frames);
    expect(updates).toHaveLength(3);
    expect(updates[0]).toMatchObject({ runnerId: 'ws-a', cursor: 142 });
    expect(updates[1]).toMatchObject({ runnerId: 'ws-b', cursor: 145 });
    expect(updates[2]).toMatchObject({ runnerId: 'ws-a' });
    expect(updates[2]?.cursor).toBeUndefined();
  });

  it('repro-2a: fences delayed SSE idle frames against active turn-42 and accepts newer in-flight running snapshots', () => {
    const runnerA = makeRunner('ws-a');
    const runnerB = makeRunner('ws-b');

    // Parallel turns on Workstation A (active turn-42 at cursor 120) and Workstation B (active turn-9 at cursor 121)
    const initialSessions: RemoteSessionInfo[] = [
      makeSession({
        runnerId: 'ws-a',
        hubSessionId: 'hub-a',
        providerSessionId: 'prov-a',
        hostGeneration: 'gen-ws-a',
        executionState: 'running',
        currentTurnId: 'turn-42',
        controlConnected: true,
        bindingStateAtMs: 1_700_000_010_000,
        bindingCursor: 120,
      }),
      makeSession({
        runnerId: 'ws-b',
        hubSessionId: 'hub-b',
        providerSessionId: 'prov-b',
        hostGeneration: 'gen-ws-b',
        executionState: 'running',
        currentTurnId: 'turn-9',
        controlConnected: true,
        bindingStateAtMs: 1_700_000_010_500,
        bindingCursor: 121,
      }),
    ];

    // 1. Delayed SSE idle for Workstation A (older cursor 110) + legitimate completion for Workstation B (cursor 130)
    //    arrive at a later client wall clock (Date.now() = 1_700_000_020_000).
    const afterDelayedSse = applyBindingUpdatesToSessions(
      initialSessions,
      [
        makeBindingUpdate({ runnerId: 'ws-a', cursor: 110 }),
        makeBindingUpdate({
          runnerId: 'ws-b',
          cursor: 130,
          binding: {
            hub_session_id: 'hub-b',
            provider_session_id: 'prov-b',
            host_generation: 'gen-ws-b',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
          },
        }),
      ],
      [runnerA, runnerB],
      1_700_000_020_000,
    );

    const sessionAAfterDelayed = afterDelayedSse.find((s) => s.hubSessionId === 'hub-a')!;
    const sessionBAfterDone = afterDelayedSse.find((s) => s.hubSessionId === 'hub-b')!;
    expect(sessionAAfterDelayed.executionState).toBe('running');
    expect(sessionAAfterDelayed.currentTurnId).toBe('turn-42');
    expect(sessionAAfterDelayed.bindingCursor).toBe(120);
    expect(sessionBAfterDone.executionState).toBe('idle');
    expect(sessionBAfterDone.currentTurnId).toBeNull();
    expect(sessionBAfterDone.bindingCursor).toBe(130);

    // 2. Equal-cursor (120) and cursorless SSE idle frames are also rejected while turn-42 is running
    const afterEqualCursorIdle = applyBindingUpdatesToSessions(
      afterDelayedSse,
      [makeBindingUpdate({ runnerId: 'ws-a', cursor: 120 })],
      [runnerA, runnerB],
      1_700_000_021_000,
    );
    expect(afterEqualCursorIdle.find((s) => s.hubSessionId === 'hub-a')?.executionState).toBe('running');

    const afterCursorlessIdle = applyBindingUpdatesToSessions(
      afterEqualCursorIdle,
      [makeBindingUpdate({ runnerId: 'ws-a' })],
      [runnerA, runnerB],
      1_700_000_022_000,
    );
    expect(afterCursorlessIdle.find((s) => s.hubSessionId === 'hub-a')?.executionState).toBe('running');
    expect(afterCursorlessIdle.find((s) => s.hubSessionId === 'hub-a')?.currentTurnId).toBe('turn-42');

    // 3. In-flight snapshot started earlier (snapshotStartedAt < client Date.now()) but with a newer gateway cursor (150)
    //    keeps Workstation A running with turn-42 and advances bindingCursor to 150.
    const inFlightSnapshotSessions: RemoteSessionInfo[] = [
      makeSession({
        runnerId: 'ws-a',
        hubSessionId: 'hub-a',
        providerSessionId: 'prov-a',
        hostGeneration: 'gen-ws-a',
        executionState: 'running',
        currentTurnId: 'turn-42',
        controlConnected: true,
      }),
      makeSession({
        runnerId: 'ws-b',
        hubSessionId: 'hub-b',
        providerSessionId: 'prov-b',
        hostGeneration: 'gen-ws-b',
        executionState: 'idle',
        currentTurnId: null,
        controlConnected: true,
      }),
    ];
    const reconciled = stabilizeSessions(
      afterCursorlessIdle,
      inFlightSnapshotSessions,
      1_700_000_015_000,
      150,
    );
    const reconciledA = reconciled.find((s) => s.hubSessionId === 'hub-a')!;
    expect(reconciledA.executionState).toBe('running');
    expect(reconciledA.currentTurnId).toBe('turn-42');
    expect(reconciledA.bindingCursor).toBe(150);

    // 4. Even if an older SSE idle at cursor 110 was previously applied on an owned idle session at T=20s,
    //    an in-flight running snapshot started at T=15s with newer cursor 150 still wins by causal cursor order.
    const staleIdleWithHigherClientTs = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      controlConnected: true,
      bindingStateAtMs: 1_700_000_020_000,
      bindingCursor: 110,
    });
    const recoveredFromSnap = reconcileSessionSnapshot(
      staleIdleWithHigherClientTs,
      inFlightSnapshotSessions[0]!,
      1_700_000_015_000,
      150,
    );
    expect(recoveredFromSnap.executionState).toBe('running');
    expect(recoveredFromSnap.currentTurnId).toBe('turn-42');
    expect(recoveredFromSnap.bindingCursor).toBe(150);

    // 5. A legitimately newer SSE idle frame (cursor 160 > 150) settles turn-42 cleanly.
    const settled = applyBindingUpdatesToSessions(
      reconciled,
      [makeBindingUpdate({ runnerId: 'ws-a', cursor: 160 })],
      [runnerA, runnerB],
      1_700_000_025_000,
    );
    expect(settled.find((s) => s.hubSessionId === 'hub-a')).toMatchObject({
      executionState: 'idle',
      currentTurnId: null,
      bindingCursor: 160,
    });
  });

  it('repro-2b: keeps unowned idle sessions unstamped across disconnect/wake so desktopActive recovers immediately', () => {
    const unownedIdle = makeSession({
      hubSessionId: 'hub-unowned',
      providerSessionId: 'codex-thread-unowned',
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      desktopActive: false,
      online: true,
      lastActivityAtMs: 1_700_000_010_000,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    // Workstation disconnects (online: true -> false) then wakes (online: false -> true) under +15s client clock lead
    const offline = reconcileSessionSnapshot(
      unownedIdle,
      { ...unownedIdle, online: false },
      1_700_000_020_000,
      200,
    );
    expect(offline.online).toBe(false);
    expect(offline.bindingStateAtMs).toBeUndefined();
    expect(offline.bindingCursor).toBeUndefined();

    const woken = reconcileSessionSnapshot(
      offline,
      { ...unownedIdle, online: true },
      1_700_000_025_000,
      210,
    );
    expect(woken.online).toBe(true);
    expect(woken.bindingStateAtMs).toBeUndefined();
    expect(woken.bindingCursor).toBeUndefined();

    // Unowned SSE binding update (unknown -> idle) also stays unstamped
    const runner = makeRunner('ws-a', {
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'codex-thread-unowned',
          title: 'Desktop Codex',
          workspacePath: '/work/osmat',
          executionState: 'running',
          desktopActive: true,
          lastActivityAtMs: 1_700_000_010_000,
        },
      ],
    });
    const afterUnownedSse = applyBindingUpdatesToSessions(
      [{ ...woken, executionState: 'unknown' }],
      [
        makeBindingUpdate({
          runnerId: 'ws-a',
          cursor: 215,
          binding: {
            hub_session_id: 'hub-unowned',
            provider_session_id: 'codex-thread-unowned',
            host_generation: 'gen-ws-a',
            execution_state: 'idle',
            control_connected: false,
            current_turn_id: null,
          },
        }),
      ],
      [runner],
      1_700_000_026_000,
    );
    expect(afterUnownedSse[0]?.bindingStateAtMs).toBeUndefined();

    // /hello discovery reports the unowned Codex desktop thread is running (workstation clock <= client clock)
    const enriched = enrichSessionsWithRunners(afterUnownedSse, [runner])[0]!;
    expect(enriched.executionState).toBe('running');
    expect(enriched.desktopActive).toBe(true);
  });

  it('preserves bindingCursor floor on optimistic local turn start while fencing pre-send snapshots', () => {
    const idleWithOldCursor = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 100,
    });
    const optimistic = applyAcceptedTurnStartToSessions(
      [idleWithOldCursor],
      'ws-a',
      'hub-a',
      'gen-ws-a',
      1_700_000_020_000,
      'turn-new',
      () => true,
    );
    expect(optimistic[0]?.executionState).toBe('running');
    expect(optimistic[0]?.currentTurnId).toBe('turn-new');
    expect(optimistic[0]?.bindingCursor).toBe(100);

    // A pre-send snapshot (started before Date.now()) with an unrelated cursor tick from another workstation
    // must NOT overwrite the newly accepted optimistic turn.
    const preSendIdleSnap = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    });
    const reconciled = stabilizeSessions(optimistic, [preSendIdleSnap], 1_700_000_015_000, 105);
    expect(reconciled[0]?.executionState).toBe('running');
    expect(reconciled[0]?.currentTurnId).toBe('turn-new');
  });

  it('preserves bindingCursor floor on confirmed control takeover/release while fencing older high-cursor snapshots', () => {
    const idleWithOldCursor = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 100,
    });
    const takenOver = applyConfirmedControlToSessions(
      [idleWithOldCursor],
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
    expect(takenOver[0]?.bindingStateAtMs).toBe(1_700_000_020_000);
    expect(takenOver[0]?.bindingCursor).toBe(100);

    // An in-flight /sessions snapshot started BEFORE takeover (T=15s < T=20s) whose global cursor
    // advanced to 105 due to another workstation's event must NOT roll back controlConnected to false.
    const inFlightPreTakeover = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    });
    const afterStaleSnap = stabilizeSessions(takenOver, [inFlightPreTakeover], 1_700_000_015_000, 105);
    expect(afterStaleSnap[0]?.controlConnected).toBe(true);

    // Same invariant on release: preserved bindingCursor floor + same-client timestamp fences out pre-release high-cursor snapshots.
    const controlledWithCursor = makeSession({
      executionState: 'releasing_control',
      controlConnected: true,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_025_000,
      bindingCursor: 120,
    });
    const released = applyConfirmedControlToSessions(
      [controlledWithCursor],
      'ws-a',
      {
        hubSessionId: 'hub-a',
        hostGeneration: 'gen-ws-a',
        providerSessionId: 'prov-a',
        controlConnected: false,
        executionState: 'idle',
        currentTurnId: null,
      },
      1_700_000_030_000,
    );
    expect(released[0]?.controlConnected).toBe(false);
    expect(released[0]?.bindingCursor).toBe(120);

    const inFlightPreRelease = makeSession({
      executionState: 'idle',
      controlConnected: true,
      currentTurnId: null,
    });
    const afterPreReleaseSnap = stabilizeSessions(released, [inFlightPreRelease], 1_700_000_028_000, 125);
    expect(afterPreReleaseSnap[0]?.controlConnected).toBe(false);
  });

  it('clears stale bindingCursor on cursorless state-changing binding updates while preserving cursor on no-op updates', () => {
    const runner = makeRunner('ws-a');
    const idleWithOldCursor = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 100,
    });

    // Cursorless metadata-only update (stateChanged === false) keeps existing bindingCursor.
    const afterMetadataOnly = applyBindingUpdatesToSessions(
      [idleWithOldCursor],
      [
        makeBindingUpdate({
          runnerId: 'ws-a',
          binding: {
            execution_state: 'idle',
            control_connected: false,
            current_turn_id: null,
            title: 'Renamed title',
          },
        }),
      ],
      [runner],
      1_700_000_012_000,
    );
    expect(afterMetadataOnly[0]?.title).toBe('Renamed title');
    expect(afterMetadataOnly[0]?.bindingCursor).toBe(100);

    // Cursorless state change (idle -> running, controlConnected -> true) clears stale bindingCursor.
    const afterCursorlessStart = applyBindingUpdatesToSessions(
      afterMetadataOnly,
      [
        makeBindingUpdate({
          runnerId: 'ws-a',
          binding: {
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-77',
          },
        }),
      ],
      [runner],
      1_700_000_020_000,
    );
    expect(afterCursorlessStart[0]?.executionState).toBe('running');
    expect(afterCursorlessStart[0]?.currentTurnId).toBe('turn-77');
    expect(afterCursorlessStart[0]?.bindingCursor).toBeUndefined();

    // An older in-flight snapshot (T=15s < T=20s) with global cursor 108 (> old 100) must NOT roll it back.
    const staleInFlight = makeSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    });
    const reconciled = stabilizeSessions(afterCursorlessStart, [staleInFlight], 1_700_000_015_000, 108);
    expect(reconciled[0]?.executionState).toBe('running');
    expect(reconciled[0]?.currentTurnId).toBe('turn-77');
  });

  it('forwards positive detail.cursor in reconcileHistoryRefresh and resolvePreloadedAdoption so authoritative idle settles running turns', () => {
    const runner = makeRunner('ws-a');
    const runningSession = makeSession({
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-42',
      bindingStateAtMs: 1_700_000_010_000,
      bindingCursor: 120,
    });

    // 1. reconcileHistoryRefresh forwards positive result.detail.cursor (160 > 120)
    const idleBinding = {
      hub_session_id: 'hub-a',
      provider_session_id: 'prov-a',
      workspace_path: '/work/osmat',
      host_generation: 'gen-ws-a',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
    } as SnapshotBindingUpdate['binding'];
    const refreshed = reconcileHistoryRefresh({
      result: {
        events: [],
        commands: [],
        detail: {
          runner_id: 'ws-a',
          provider: 'codex',
          cursor: 160,
          replay_epoch: 'epoch-1',
          binding: idleBinding,
        } as never,
        direct: false,
        truncatedReset: false,
        cursorMeta: { cursor: 160, lastPolledGlobalCursor: 160, replayEpoch: 'epoch-1' },
      },
      cachedHit: null,
      liveEvents: [],
      isBackground: false,
      currentSession: runningSession,
      detailRequestedAt: 1_700_000_020_000,
      runnerId: 'ws-a',
    });
    expect(refreshed.bindingUpdate?.cursor).toBe(160);

    const settledFromHistory = applyBindingUpdatesToSessions(
      [runningSession],
      refreshed.bindingUpdate ? [refreshed.bindingUpdate] : [],
      [runner],
      1_700_000_020_000,
    );
    expect(settledFromHistory[0]?.executionState).toBe('idle');
    expect(settledFromHistory[0]?.currentTurnId).toBeNull();
    expect(settledFromHistory[0]?.bindingCursor).toBe(160);

    // 2. Non-positive detail.cursor (0) is omitted
    const zeroCursorRefreshed = reconcileHistoryRefresh({
      result: {
        events: [],
        commands: [],
        detail: {
          runner_id: 'ws-a',
          provider: 'codex',
          cursor: 0,
          replay_epoch: 'epoch-1',
          binding: idleBinding,
        } as never,
        direct: false,
        truncatedReset: false,
        cursorMeta: { cursor: 0, lastPolledGlobalCursor: 0, replayEpoch: 'epoch-1' },
      },
      cachedHit: null,
      liveEvents: [],
      isBackground: false,
      currentSession: runningSession,
      detailRequestedAt: 1_700_000_020_000,
      runnerId: 'ws-a',
    });
    expect(zeroCursorRefreshed.bindingUpdate?.cursor).toBeUndefined();

    // 3. resolvePreloadedAdoption forwards positive bindingSnapshot.cursor so preloaded idle settles running turn
    const cachedHit: CachedRemoteSessionEntry = {
      events: [
        {
          cursor: 165,
          runner_id: 'ws-a',
          payload: {
            type: 'event',
            event: {
              kind: 'history/snapshot',
              hub_session_id: 'hub-a',
              raw: {
                params: {
                  items: [{ kind: 'message', role: 'assistant', id: 'a1', text: 'Done' }],
                },
              },
            },
          },
        } as never,
      ],
      commands: [],
      cursor: 165,
      cursorMeta: { cursor: 165, lastPolledGlobalCursor: 165, replayEpoch: 'epoch-1' },
      fetchedAt: 1_700_000_020_000,
      bindingSnapshot: {
        runnerId: 'ws-a',
        provider: 'codex',
        binding: idleBinding,
        cursor: 165,
        requestedAt: 1_700_000_019_500,
      },
    };
    const adopted = resolvePreloadedAdoption({
      cachedHit,
      currentSession: runningSession,
      now: 1_700_000_020_500,
    });
    expect(adopted?.bindingUpdate?.cursor).toBe(165);

    const settledFromPreload = applyBindingUpdatesToSessions(
      [runningSession],
      adopted?.bindingUpdate ? [adopted.bindingUpdate] : [],
      [runner],
      adopted?.requestedAt,
    );
    expect(settledFromPreload[0]?.executionState).toBe('idle');
    expect(settledFromPreload[0]?.currentTurnId).toBeNull();
    expect(settledFromPreload[0]?.bindingCursor).toBe(165);
  });

  it('restores online flag on retained gatewayHistory sessions after live or idle SSE binding updates while respecting offline runners and fences', () => {
    const onlineRunner = makeRunner('ws-a', { online: true });
    const offlineRunner = makeRunner('ws-a', { online: false });
    const initialHistorySession = makeSession({
      gatewayHistory: true,
      online: true,
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingCursor: 100,
      bindingStateAtMs: 1_700_000_010_000,
    });

    const retained = retainMissingSessions(
      { cursor: 100, runners: [], sessions: [] },
      { cursor: 100, runners: [onlineRunner], sessions: [initialHistorySession] },
      'unavailable',
    );
    expect(retained.sessions[0]?.online).toBe(false);

    // 1. Live SSE binding update after unavailable gateway restores online, running dotClass, and activeCount
    const afterLiveSse = applyBindingUpdatesToSessions(
      retained.sessions,
      [
        makeBindingUpdate({
          cursor: 120,
          binding: {
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-live',
          },
        }),
      ],
      [onlineRunner],
      1_700_000_020_000,
    );
    expect(afterLiveSse[0]?.online).toBe(true);
    const enrichedLive = enrichSessionsWithRunners(afterLiveSse, [onlineRunner]);
    expect(enrichedLive[0]?.online).toBe(true);
    const sidebar = buildAgentHubSidebarModel({
      runners: [onlineRunner],
      sessions: enrichedLive,
      selectedRunnerId: 'ws-a',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });
    expect(sidebar.items[0]?.status.dotClass).toBe('running');
    expect(sidebar.activeCount).toBe(1);

    // 2. Idle accepted update with identical execution/control fields still restores online: true
    const afterIdleSse = applyBindingUpdatesToSessions(
      retained.sessions,
      [
        makeBindingUpdate({
          cursor: 121,
          binding: {
            execution_state: 'idle',
            control_connected: false,
            current_turn_id: null,
          },
        }),
      ],
      [onlineRunner],
      1_700_000_021_000,
    );
    expect(afterIdleSse[0]?.online).toBe(true);

    // 3. Offline runner keeps online: false even when binding update is accepted
    const afterOfflineRunnerSse = applyBindingUpdatesToSessions(
      retained.sessions,
      [
        makeBindingUpdate({
          cursor: 122,
          binding: {
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-offline',
          },
        }),
      ],
      [offlineRunner],
      1_700_000_022_000,
    );
    expect(afterOfflineRunnerSse[0]?.online).toBe(false);

    // 4. Fenced stale binding update (older cursor) is rejected and keeps online: false
    const afterStaleSse = applyBindingUpdatesToSessions(
      retained.sessions,
      [
        makeBindingUpdate({
          cursor: 90,
          binding: {
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-stale',
          },
        }),
      ],
      [onlineRunner],
      1_700_000_005_000,
    );
    expect(afterStaleSse[0]?.online).toBe(false);
    expect(afterStaleSse[0]?.executionState).toBe('idle');
  });
});
