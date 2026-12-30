/**
 * Regression tests for same-session navigationEpochRef guards and
 * client-clock / Desktop-occupancy fencing in applyConfirmedControlToSessions.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyConfirmedControlToSessions,
  resolveCodexControlView,
  syncControlPhaseForSession,
} from '../src/lib/codexControlView';
import type { AgentHubControlPhase } from '../src/state/agentHubFsm';
import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import { createTimerBag } from '../src/state/ephemeralStores';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import {
  createIdempotencyGuard,
  readSessionDraft,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const THREAD_ID = '01234567-1234-4321-9123-123456789abc';

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  title: 'Codex Thread',
  agent: 'codex',
  workspacePath: 'ws-osmat-0123456789abcdef',
  providerSessionId: THREAD_ID,
  online: true,
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
};

const baseRunner: RemoteRunnerInfo = {
  id: 'pc',
  online: true,
  hostGeneration: 'gen-1',
  workspaces: [baseSession.workspacePath],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [
    {
      provider: 'codex',
      providerSessionId: THREAD_ID,
      executionState: 'idle',
      desktopActive: false,
      workspacePath: baseSession.workspacePath,
      title: baseSession.title,
    },
  ],
};

function createSelectRemoteSessionHarness(opts: {
  initialTarget: ActiveRemoteTarget | null;
  runners?: RemoteRunnerInfo[];
  sessions?: RemoteSessionInfo[];
  nativeIds?: Set<string>;
  fromCache?: boolean;
  verifiedLocalRunnerId?: string | null;
  onSelectNative?: (id: string) => void;
}) {
  const navigationEpochRef = { current: 1 };
  const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: opts.initialTarget };
  let reactTarget: ActiveRemoteTarget | null = opts.initialTarget;

  const selectRemoteSession = (runnerId: string, hubSessionId: string) => {
    const result = applyExplicitRemoteSelection(
      { runnerId, hubSessionId },
      {
        nativeIds: opts.nativeIds ?? new Set<string>(),
        runners: opts.runners ?? [baseRunner],
        sessions: opts.sessions ?? [baseSession],
        fromCache: opts.fromCache ?? false,
        verifiedLocalRunnerId: opts.verifiedLocalRunnerId ?? null,
        activeTargetRef,
        onSelectNative: opts.onSelectNative,
        setActiveTarget: (updater) => {
          reactTarget = updater(reactTarget);
        },
      },
    );
    if (result.changed) navigationEpochRef.current += 1;
    return result;
  };

  return {
    navigationEpochRef,
    activeTargetRef,
    getReactTarget: () => reactTarget,
    selectRemoteSession,
  };
}

function captureActions(opts: {
  activeSession: RemoteSessionInfo;
  sessions?: RemoteSessionInfo[];
  runner?: RemoteRunnerInfo;
  navigationEpochRef: { current: number };
  optimisticPrompts?: Parameters<typeof useAgentHubActions>[0]['optimisticPrompts'];
  initialPhase?: AgentHubControlPhase;
  migrateAttachments?: (from: ActiveRemoteTarget, to: ActiveRemoteTarget) => void;
}) {
  const runner = opts.runner ?? baseRunner;
  let liveSessions = [...(opts.sessions ?? [opts.activeSession])];
  const sessionsRef = { current: liveSessions };
  let controlPhase: AgentHubControlPhase = opts.initialPhase ?? (opts.activeSession.controlConnected ? 'controlled' : 'readonly');
  let optimisticPrompts = [...(opts.optimisticPrompts ?? [])];

  const setSessions = vi.fn((updater: RemoteSessionInfo[] | ((prev: RemoteSessionInfo[]) => RemoteSessionInfo[])) => {
    liveSessions = typeof updater === 'function' ? updater(liveSessions) : updater;
    sessionsRef.current = liveSessions;
  });
  const setControlPhase = vi.fn((updater: AgentHubControlPhase | ((prev: AgentHubControlPhase) => AgentHubControlPhase)) => {
    controlPhase = typeof updater === 'function' ? updater(controlPhase) : updater;
  });
  const setOptimisticPrompts = vi.fn((updater: typeof optimisticPrompts | ((prev: typeof optimisticPrompts) => typeof optimisticPrompts)) => {
    optimisticPrompts = typeof updater === 'function' ? updater(optimisticPrompts) : updater;
  });

  let api!: ReturnType<typeof useAgentHubActions>;
  const Probe = () => {
    api = useAgentHubActions({
      runners: [runner],
      sessionsRef,
      navigationEpochRef: opts.navigationEpochRef,
      activeSession: opts.activeSession,
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts,
      setOptimisticPrompts,
      setSessions,
      setActiveTarget: vi.fn(),
      setControlPhase,
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
      migrateAttachments: opts.migrateAttachments,
    });
    return null;
  };
  renderToStaticMarkup(createElement(Probe));

  return {
    api,
    sessionsRef,
    getSessions: () => liveSessions,
    setLiveSessions: (next: RemoteSessionInfo[]) => {
      liveSessions = next;
      sessionsRef.current = next;
    },
    getControlPhase: () => controlPhase,
    setControlPhaseDirect: (next: AgentHubControlPhase) => {
      controlPhase = next;
    },
    getOptimisticPrompts: () => optimisticPrompts,
    setControlPhase,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function idleCodexSnapshotResponse(binding: Record<string, unknown>) {
  return Response.json({
    runners: [{
      runner_id: 'pc',
      online: true,
      hello: {
        host_generation: 'gen-1',
        discovery: {
          candidates: [{
            provider_session_id: THREAD_ID,
            provider: 'codex',
            desktop_active: false,
            execution_state: 'idle',
          }],
        },
      },
    }],
    sessions: [{
      runner_id: 'pc',
      provider: 'codex',
      online: true,
      binding: { ...binding, control_connected: false, execution_state: 'idle' },
    }],
  });
}

describe('Same-session navigationEpochRef guard & control merge fencing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does not bump navigationEpochRef on same-session re-click and bumps on remote switch or native handoff', () => {
    const onSelectNative = vi.fn();
    const nativeSession: RemoteSessionInfo = {
      ...baseSession,
      hubSessionId: 'hub-native',
      agent: 'osmat',
      providerSessionId: 'osmat_local-1',
    };
    const harness = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      runners: [{ ...baseRunner, localDirect: true }],
      sessions: [baseSession, { ...baseSession, hubSessionId: 'hub-2' }, nativeSession],
      nativeIds: new Set(['local-1']),
      verifiedLocalRunnerId: 'pc',
      onSelectNative,
    });

    // Same-session re-click is a no-op for navigationEpochRef.
    expect(harness.selectRemoteSession('pc', 'hub-1')).toEqual({ changed: false });
    expect(harness.navigationEpochRef.current).toBe(1);
    expect(harness.getReactTarget()).toEqual({ runnerId: 'pc', hubSessionId: 'hub-1' });

    // Switching to another remote session bumps navigationEpochRef.
    expect(harness.selectRemoteSession('pc', 'hub-2')).toEqual({ changed: true });
    expect(harness.navigationEpochRef.current).toBe(2);
    expect(harness.getReactTarget()).toEqual({ runnerId: 'pc', hubSessionId: 'hub-2' });

    // Re-clicking the newly active session does not bump again.
    expect(harness.selectRemoteSession('pc', 'hub-2')).toEqual({ changed: false });
    expect(harness.navigationEpochRef.current).toBe(2);

    // Handing off to a native session clears remote target and bumps navigationEpochRef.
    expect(harness.selectRemoteSession('pc', 'hub-native')).toEqual({ changed: true, nativeId: 'local-1' });
    expect(harness.navigationEpochRef.current).toBe(3);
    expect(harness.getReactTarget()).toBeNull();
    expect(onSelectNative).toHaveBeenCalledWith('local-1');
  });

  it('settles controlPhase cleanly when re-clicking the active session during takeover, release, and interrupt', async () => {
    const binding = {
      hub_session_id: 'hub-1',
      provider_session_id: THREAD_ID,
      workspace_path: baseSession.workspacePath,
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
    };

    // 1. Takeover + same-session re-click + mid-flight SYNC_HOST
    const acquireGate = deferred<void>();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return idleCodexSnapshotResponse(binding);
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      await acquireGate.promise;
      return Response.json({
        receipt: { client_cmd_id, status: 'accepted', result: { binding } },
      });
    }));

    const acquireNav = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
    });
    const acquireCtx = captureActions({
      activeSession: baseSession,
      navigationEpochRef: acquireNav.navigationEpochRef,
      initialPhase: 'readonly',
    });

    const acquirePromise = acquireCtx.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(acquireCtx.getControlPhase()).toBe('acquiring');
    // Re-click same active session while acquiring; SYNC_HOST preserves acquiring until CMD_OK.
    acquireNav.selectRemoteSession('pc', 'hub-1');
    expect(acquireNav.navigationEpochRef.current).toBe(1);
    expect(syncControlPhaseForSession(acquireCtx.getControlPhase(), 'pc::hub-1', baseSession)).toBe('acquiring');
    acquireGate.resolve();
    await expect(acquirePromise).resolves.toBe('hub-1');
    expect(acquireCtx.getControlPhase()).toBe('controlled');
    expect(acquireCtx.getSessions()[0]?.controlConnected).toBe(true);

    // 2. Release + same-session re-click
    const releaseGate = deferred<void>();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      await releaseGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: { ...binding, control_connected: false, execution_state: 'unknown' } },
        },
      });
    }));
    const releaseNav = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
    });
    const controlledSession: RemoteSessionInfo = { ...baseSession, controlConnected: true };
    const releaseCtx = captureActions({
      activeSession: controlledSession,
      navigationEpochRef: releaseNav.navigationEpochRef,
      initialPhase: 'controlled',
    });

    const releasePromise = releaseCtx.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    expect(releaseCtx.getControlPhase()).toBe('releasing');
    releaseNav.selectRemoteSession('pc', 'hub-1');
    expect(releaseNav.navigationEpochRef.current).toBe(1);
    releaseGate.resolve();
    await expect(releasePromise).resolves.toBe('hub-1');
    expect(releaseCtx.getControlPhase()).toBe('readonly');
    expect(releaseCtx.getSessions()[0]?.controlConnected).toBe(false);

    // 3. Interrupt + same-session re-click
    const interruptGate = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async () => interruptGate.promise));
    const interruptNav = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
    });
    const runningControlled: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: true,
      executionState: 'running',
      currentTurnId: 'turn-9',
    };
    const interruptCtx = captureActions({
      activeSession: runningControlled,
      navigationEpochRef: interruptNav.navigationEpochRef,
      initialPhase: 'controlled',
    });

    const interruptPromise = interruptCtx.api.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
    expect(interruptCtx.getControlPhase()).toBe('interrupting');
    interruptNav.selectRemoteSession('pc', 'hub-1');
    expect(interruptNav.navigationEpochRef.current).toBe(1);
    interruptGate.resolve(Response.json({ receipt: { status: 'accepted', result: {} } }));
    await expect(interruptPromise).resolves.toBe(true);
    expect(interruptCtx.getControlPhase()).toBe('controlled');
  });

  it('fences stale takeover completion when user switches to another session mid-flight', async () => {
    const gate = deferred<void>();
    const binding = {
      hub_session_id: 'hub-1',
      provider_session_id: THREAD_ID,
      workspace_path: baseSession.workspacePath,
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return idleCodexSnapshotResponse(binding);
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      await gate.promise;
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding } } });
    }));

    const nav = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      sessions: [baseSession, { ...baseSession, hubSessionId: 'hub-2' }],
    });
    const ctx = captureActions({
      activeSession: baseSession,
      navigationEpochRef: nav.navigationEpochRef,
      initialPhase: 'readonly',
    });

    const pending = ctx.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    // User switches away to hub-2 -> navigationEpochRef increments.
    nav.selectRemoteSession('pc', 'hub-2');
    expect(nav.navigationEpochRef.current).toBe(2);
    ctx.setControlPhaseDirect('readonly');
    gate.resolve();

    await expect(pending).resolves.toBeUndefined();
    expect(ctx.getControlPhase()).toBe('readonly');
    expect(ctx.getSessions()[0]?.controlConnected).toBe(false);
  });

  it('preserves sibling draft, attachment, and failed native_writer_busy prompt migration across same-session re-click', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost', port: '', pathname: '/', href: 'http://localhost/' },
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, val: string) => { storage.set(key, val); },
      },
    });
    const siblingBinding = {
      hub_session_id: 'hub-owner',
      provider_session_id: THREAD_ID,
      workspace_path: baseSession.workspacePath,
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
    };
    const gate = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async () => gate.promise));

    const nav = createSelectRemoteSessionHarness({
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      runners: [{ ...baseRunner, localDirect: true }],
    });
    const migrateAttachments = vi.fn();
    const ctx = captureActions({
      activeSession: baseSession,
      runner: { ...baseRunner, localDirect: true },
      navigationEpochRef: nav.navigationEpochRef,
      optimisticPrompts: [{
        id: 'opt-fail-1',
        runnerId: 'pc',
        hubSessionId: 'hub-1',
        text: 'retry me',
        createdAt: 1,
        status: 'failed',
        errorCode: 'native_writer_busy',
      }],
      migrateAttachments,
    });

    const fromDraftKey = 'ah:pc::hub-1';
    const toDraftKey = 'ah:pc::hub-owner';
    const pending = ctx.api.changeSessionControl(
      'acquire',
      new AbortController().signal,
      vi.fn(),
      () => writeSessionDraft(fromDraftKey, 'carry across re-click'),
    );
    // Re-click active session while sibling takeover is in flight.
    expect(nav.selectRemoteSession('pc', 'hub-1')).toEqual({ changed: false });
    gate.resolve(Response.json({
      runners: [{
        runner_id: 'pc',
        online: true,
        local_direct: true,
        hello: {
          host_generation: 'gen-1',
          discovery: {
            candidates: [{
              provider_session_id: THREAD_ID,
              provider: 'codex',
              desktop_active: false,
              execution_state: 'idle',
            }],
          },
        },
      }],
      sessions: [
        { runner_id: 'pc', provider: 'codex', online: true, binding: siblingBinding },
        { runner_id: 'pc', provider: 'codex', online: true, binding: { ...siblingBinding, hub_session_id: 'hub-1', control_connected: false } },
      ],
    }));

    await expect(pending).resolves.toBe('hub-owner');
    expect(ctx.getControlPhase()).toBe('controlled');
    expect(readSessionDraft(toDraftKey)).toBe('carry across re-click');
    expect(readSessionDraft(fromDraftKey)).toBe('');
    expect(migrateAttachments).toHaveBeenCalledWith(
      { runnerId: 'pc', hubSessionId: 'hub-1' },
      { runnerId: 'pc', hubSessionId: 'hub-owner' },
    );
    expect(ctx.getOptimisticPrompts()[0]?.hubSessionId).toBe('hub-owner');
  });

  it('fences delayed release confirmations against newer bindingStateAtMs, desktopActive, and active states without cross-clock comparison', () => {
    const delayedRelease = {
      hubSessionId: 'hub-1',
      hostGeneration: 'gen-1',
      providerSessionId: THREAD_ID,
      controlConnected: false,
      executionState: 'unknown',
      currentTurnId: null,
    };

    // 1. Newer client-clock bindingStateAtMs rejects stale release confirmation.
    const newerBound: RemoteSessionInfo[] = [{
      ...baseSession,
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 500,
    }];
    expect(applyConfirmedControlToSessions(newerBound, 'pc', delayedRelease, 400)).toBe(newerBound);

    // 2. Live Desktop occupancy (desktopActive: true) rejects delayed release even when bindingStateAtMs is unstamped.
    const desktopLive: RemoteSessionInfo[] = [{
      ...baseSession,
      controlConnected: false,
      executionState: 'running',
      desktopActive: true,
    }];
    const afterDelayed = applyConfirmedControlToSessions(desktopLive, 'pc', delayedRelease, 900);
    expect(afterDelayed).toBe(desktopLive);
    expect(afterDelayed[0]?.desktopActive).toBe(true);
    expect(afterDelayed[0]?.executionState).toBe('running');

    const view = resolveCodexControlView({
      session: afterDelayed[0]!,
      runner: {
        ...baseRunner,
        candidates: [{ ...baseRunner.candidates[0]!, desktopActive: true, executionState: 'running' }],
      },
      sessions: afterDelayed,
      controlPhase: 'readonly',
      browserOnline: true,
      fromCache: false,
      isEn: true,
      waiting: false,
      isRemoteRunning: true,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: false,
      controlNotice: '',
      controlReleased: false,
    });
    expect(view.desktopOccupied).toBe(true);
    expect(view.canTakeoverIdleCodex).toBe(false);

    // 3. Active executionState (running / awaiting_permission / awaiting_input) rejects delayed release even if desktopActive is false.
    for (const activeState of ['running', 'awaiting_permission', 'awaiting_input'] as const) {
      const activeList: RemoteSessionInfo[] = [{
        ...baseSession,
        controlConnected: false,
        executionState: activeState,
        desktopActive: false,
      }];
      expect(applyConfirmedControlToSessions(activeList, 'pc', delayedRelease, 900)).toBe(activeList);
    }

    // 4. Clock discipline: future workstation lastActivityAtMs does NOT reject valid release when bindingStateAtMs is unstamped.
    const skewedClockSession: RemoteSessionInfo[] = [{
      ...baseSession,
      controlConnected: true,
      executionState: 'idle',
      lastActivityAtMs: 9_999_999_999_999,
    }];
    const appliedRelease = applyConfirmedControlToSessions(skewedClockSession, 'pc', delayedRelease, 1_000);
    expect(appliedRelease[0]).toMatchObject({
      controlConnected: false,
      executionState: 'unknown',
      bindingStateAtMs: 1_000,
    });
    expect(appliedRelease[0]?.desktopActive).toBeUndefined();

    // 5. Genuine takeover (controlConnected: true) still clears desktopActive and sets controlConnected: true.
    const takeoverConfirmed = {
      ...delayedRelease,
      controlConnected: true,
      executionState: 'idle',
    };
    const takenOver = applyConfirmedControlToSessions(desktopLive, 'pc', takeoverConfirmed, 1_200);
    expect(takenOver[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      desktopActive: false,
      bindingStateAtMs: 1_200,
    });
  });

  it('prevents delayed release HTTP response in changeSessionControl from clobbering a live Desktop turn that started mid-flight', async () => {
    const releaseGate = deferred<void>();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      await releaseGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: {
            binding: {
              hub_session_id: 'hub-1',
              provider_session_id: THREAD_ID,
              workspace_path: baseSession.workspacePath,
              host_generation: 'gen-1',
              execution_state: 'unknown',
              control_connected: false,
              current_turn_id: null,
            },
          },
        },
      });
    }));

    const controlledSession: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: true,
      executionState: 'idle',
      bindingStateAtMs: 100,
    };
    const ctx = captureActions({
      activeSession: controlledSession,
      navigationEpochRef: { current: 1 },
      initialPhase: 'controlled',
    });

    const pendingRelease = ctx.api.changeSessionControl('release', new AbortController().signal, vi.fn());

    // While HTTP release confirmation is delayed, Codex Desktop starts a new turn and snapshot updates the store.
    ctx.setLiveSessions([{
      ...baseSession,
      controlConnected: false,
      executionState: 'running',
      desktopActive: true,
      bindingStateAtMs: Date.now() + 50,
    }]);

    releaseGate.resolve();

    await expect(pendingRelease).resolves.toBeUndefined();
    expect(ctx.getSessions()[0]).toMatchObject({
      controlConnected: false,
      executionState: 'running',
      desktopActive: true,
    });
    expect(ctx.getControlPhase()).toBe('readonly');
  });

  it('allows confirmed release/takeover to advance past intermediate releasing_control/connecting states and stamps confirmedAt monotonically', () => {
    const releasingIntermediate: RemoteSessionInfo[] = [{
      ...baseSession,
      controlConnected: false,
      executionState: 'releasing_control',
      bindingStateAtMs: 1_500,
    }];
    const confirmedRelease = {
      hubSessionId: 'hub-1',
      hostGeneration: 'gen-1',
      providerSessionId: THREAD_ID,
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
    };
    // Intermediate releasing_control with bindingStateAtMs > confirmedAt does not wedge final release confirmation.
    const released = applyConfirmedControlToSessions(releasingIntermediate, 'pc', confirmedRelease, 1_400);
    expect(released[0]).toMatchObject({
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 1_500,
    });
    // Mid-flight snapshot started before 1_500 cannot clobber confirmed idle back to releasing_control.
    const staleMidFlight = reconcileSessionSnapshot(
      released[0],
      { ...baseSession, controlConnected: false, executionState: 'releasing_control' },
      1_450,
    );
    expect(staleMidFlight).toBe(released[0]);

    const connectingIntermediate: RemoteSessionInfo[] = [{
      ...baseSession,
      controlConnected: false,
      executionState: 'connecting',
      bindingStateAtMs: 2_500,
    }];
    const confirmedTakeover = {
      ...confirmedRelease,
      controlConnected: true,
      executionState: 'idle',
    };
    // Intermediate connecting with bindingStateAtMs > confirmedAt does not split controlPhase from session list.
    const acquired = applyConfirmedControlToSessions(connectingIntermediate, 'pc', confirmedTakeover, 2_400);
    expect(acquired[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      desktopActive: false,
      bindingStateAtMs: 2_500,
    });
  });

  it('settles multi-step release polling and native_writer_busy takeover retries using final confirmedAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const binding = {
      hub_session_id: 'hub-1',
      provider_session_id: THREAD_ID,
      workspace_path: baseSession.workspacePath,
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
    };

    // 1. Multi-step release: POST returns releasing_control; SSE stamps releasing_control at T=10_500;
    // final detail poll at T=11_500 confirms idle and must not be dropped or reverted by a T=10_800 snapshot.
    let releasePolls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const { client_cmd_id } = JSON.parse(String(init.body ?? '{}'));
        return Response.json({
          receipt: {
            client_cmd_id,
            status: 'accepted',
            result: { binding: { ...binding, execution_state: 'releasing_control' } },
          },
        });
      }
      releasePolls += 1;
      return Response.json({ binding: { ...binding, execution_state: 'idle' } });
    }));
    const releaseCtx = captureActions({
      activeSession: { ...baseSession, controlConnected: true, bindingStateAtMs: 9_000 },
      navigationEpochRef: { current: 1 },
      initialPhase: 'controlled',
    });
    const releasePromise = releaseCtx.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(500);
    // Runner SSE/background poll writes releasing_control with timestamp after initial POST.
    releaseCtx.setLiveSessions([{
      ...baseSession,
      controlConnected: false,
      executionState: 'releasing_control',
      bindingStateAtMs: Date.now(),
    }]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(releasePromise).resolves.toBe('hub-1');
    expect(releasePolls).toBe(1);
    expect(releaseCtx.getControlPhase()).toBe('readonly');
    expect(releaseCtx.getSessions()[0]).toMatchObject({
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 11_500,
    });
    const afterOldSnapshot = reconcileSessionSnapshot(
      releaseCtx.getSessions()[0],
      { ...baseSession, controlConnected: false, executionState: 'releasing_control' },
      10_800,
    );
    expect(afterOldSnapshot.executionState).toBe('idle');

    // 2. Multi-step takeover: attempt 1 hits native_writer_busy; SSE stamps connecting at T=13_000;
    // attempt 2 at T=16_500 confirms controlConnected=true and settles list + controlPhase consistently.
    let takeoverPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return idleCodexSnapshotResponse(binding);
      takeoverPosts += 1;
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      if (takeoverPosts === 1) return Response.json({ error: 'native_writer_busy' }, { status: 409 });
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: { ...binding, control_connected: true, execution_state: 'idle' } },
        },
      });
    }));
    const acquireCtx = captureActions({
      activeSession: { ...baseSession, controlConnected: false, bindingStateAtMs: 11_500 },
      navigationEpochRef: { current: 1 },
      initialPhase: 'readonly',
    });
    const acquirePromise = acquireCtx.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(1_500);
    acquireCtx.setLiveSessions([{
      ...baseSession,
      controlConnected: false,
      executionState: 'connecting',
      bindingStateAtMs: Date.now(),
    }]);
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(acquirePromise).resolves.toBe('hub-1');
    expect(takeoverPosts).toBe(2);
    expect(acquireCtx.getControlPhase()).toBe('controlled');
    expect(acquireCtx.getSessions()[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      desktopActive: false,
      bindingStateAtMs: 16_500,
    });
  });
});
