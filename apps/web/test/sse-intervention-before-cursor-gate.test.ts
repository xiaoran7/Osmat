/**
 * Behavioral regression tests verifying that SSE intervention frames
 * (`approval_requested`, `approval_resolved`, `question_requested`,
 * `question_resolved`, and `turn/completed`) are applied before the
 * `snapshotCursorRef` binding gate after a silent slim snapshot, while
 * session-binding replay suppression and `/hello` TTL throttling stay intact.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot { deps?: unknown[]; cleanup?: Cleanup; }

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const reactHarness = vi.hoisted(() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  let effects: EffectSlot[] = [];
  let pendingEffects: Array<{ idx: number; fn: () => Cleanup; deps?: unknown[] }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let renderScheduled = false;
  let latestResult: unknown = null;

  const flushEffects = () => {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const item of batch) {
      const slot = effects[item.idx];
      if (slot?.cleanup) slot.cleanup();
      effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
    }
  };
  const render = () => {
    renderScheduled = false;
    if (!renderFn) return latestResult;
    stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };
  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => { if (renderScheduled) render(); });
  };
  return {
    reset() {
      for (const slot of effects) if (slot?.cleanup) slot.cleanup();
      states = []; refs = []; memos = []; effects = []; pendingEffects = [];
      renderFn = null; renderScheduled = false; latestResult = null;
    },
    mount<T>(fn: () => T) {
      this.reset();
      renderFn = fn;
      render();
      return { get: () => latestResult as T, rerender: () => render() as T, unmount: () => this.reset() };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender();
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const slot = memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: unknown[]) {
      const idx = effectIdx++;
      const slot = effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) pendingEffects.push({ idx, fn, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
}));

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return { ...actual, createRemotePreloader: () => preloaderSpy };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (_after: number, onEvent: (env: Record<string, unknown>) => void) => {
      streamSpy.onEvent = onEvent;
      return () => { if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null; };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { createAuthPauseGuard } from '../src/lib/remoteStreamGuard';
import {
  recordAuthoritativeInterventionCursors,
  shouldSkipStaleInterventionFrame,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { startAgentHubStreamSync } from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

function setupBrowserGlobals() {
  const ls = new Map<string, string>();
  const mockWin = {
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v); },
      removeItem: (k: string) => { ls.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    cancelAnimationFrame: vi.fn(),
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
}

afterEach(() => {
  reactHarness.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  streamSpy.onEvent = null;
});

describe('SSE intervention sync before slim snapshot cursor gate', () => {
  it('applies approval, question, resolution, and turn/completed SSE frames at cursor <= snapshotCursor after a silent slim snapshot without extra /hello calls', async () => {
    setupBrowserGlobals();
    let snapshotCursor = 100;
    let helloCallCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/runners/pc/hello')) {
        helloCallCount += 1;
        return Response.json({
          ok: true,
          runner: {
            id: 'pc',
            device_name: 'PC',
            online: true,
            host_generation: 'gen-1',
            workspaces: ['ws-1'],
            workspace_labels: { 'ws-1': 'Repo' },
            has_full_discovery: true,
            pending_approvals: [],
            pending_questions: [],
          },
        });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Response.json({ binding: null, cursor: snapshotCursor, events: [], commands: [] });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: snapshotCursor,
          runners: [{
            id: 'pc',
            device_name: 'PC',
            online: true,
            host_generation: 'gen-1',
            workspaces: ['ws-1'],
            workspace_labels: { 'ws-1': 'Repo' },
            has_full_discovery: false,
          }],
          sessions: [{
            runner_id: 'pc',
            title: 'Live Session',
            agent: 'codex',
            binding: {
              hub_session_id: 'hub-1',
              workspace_path: 'ws-1',
              host_generation: 'gen-1',
              execution_state: 'running',
              control_connected: true,
              current_turn_id: 't1',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(helloCallCount).toBe(1);
      expect(streamSpy.onEvent).toBeTypeOf('function');
    });

    // Silent slim snapshot advances snapshotCursorRef to 105 inside the 20s HELLO_TTL_MS window.
    snapshotCursor = 105;
    await mounted.get().refreshSnapshot({ silent: true });
    expect(helloCallCount).toBe(1);

    // 1. approval_requested at cursor <= snapshotCursor (105) appears immediately.
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          approval: {
            approval_id: 'ap-1',
            hub_session_id: 'hub-1',
            host_generation: 'gen-1',
            turn_id: 't1',
            tool_name: 'Bash',
            command_preview: 'npm test',
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-1']);
    });

    // 2. approval_resolved at cursor <= snapshotCursor (105) clears ap-1 immediately.
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_resolved',
          approval_id: 'ap-1',
          host_generation: 'gen-1',
          turn_id: 't1',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
    });

    // 3. question_requested at cursor <= snapshotCursor (104) appears immediately.
    streamSpy.onEvent?.({
      cursor: 104,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          question: {
            question_id: 'q-1',
            hub_session_id: 'hub-1',
            host_generation: 'gen-1',
            turn_id: 't1',
            prompt: 'Proceed with deploy?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-1']);
    });

    // 4. question_resolved at cursor <= snapshotCursor (105) clears q-1 immediately.
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_resolved',
          question_id: 'q-1',
          host_generation: 'gen-1',
          turn_id: 't1',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingQuestions).toHaveLength(0);
    });

    // 5. turn/completed at cursor <= snapshotCursor (105) clears both pending approval and question for t1.
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          approval: {
            approval_id: 'ap-2',
            hub_session_id: 'hub-1',
            host_generation: 'gen-1',
            turn_id: 't1',
            tool_name: 'Edit',
          },
        },
      },
    });
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          question: {
            question_id: 'q-2',
            hub_session_id: 'hub-1',
            host_generation: 'gen-1',
            turn_id: 't1',
            prompt: 'Pick target',
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-2']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-2']);
    });

    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'turn/completed',
          turn_id: 't1',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
      expect(mounted.get().allPendingQuestions).toHaveLength(0);
    });

    // No extra /hello requests fired during the silent slim refresh window.
    expect(helloCallCount).toBe(1);
  });

  it('keeps applyBindings and refreshActiveHistory fenced at cursor <= snapshotCursorRef while allowing intervention updates', () => {
    setupBrowserGlobals();
    const applyBindings = vi.fn();
    const refreshActiveHistory = vi.fn(async () => {});
    let approvals: Record<string, GlobalRemoteApproval> = {};
    let questions: Record<string, GlobalRemoteQuestion> = {};

    const stop = startAgentHubStreamSync({
      endpointKey: 'https://hub.example.test',
      globalCursorRef: { current: 100 },
      snapshotCursorRef: { current: 105 },
      cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
      activeTargetRef: { current: { runnerId: 'pc', hubSessionId: 'hub-1' } },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: 'pc::hub-1' },
      streamStateRef: { current: 'connected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: createAuthPauseGuard() },
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef: { current: createTimerBag() },
      preloader: preloaderSpy as never,
      applyBindings,
      commitActiveEvents: vi.fn(),
      hydrateRunnerHello: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory,
      setStreamState: vi.fn(),
      setOptimisticPrompts: vi.fn(),
      setGlobalApprovals: (updater) => {
        approvals = typeof updater === 'function' ? updater(approvals) : updater;
      },
      setGlobalQuestions: (updater) => {
        questions = typeof updater === 'function' ? updater(questions) : updater;
      },
    });

    try {
      // 1. Accepted receipt with binding at cursor <= snapshotCursor (105) must stay fenced for bindings/history,
      //    while an approval_requested frame at cursor <= 105 still updates globalApprovals.
      streamSpy.onEvent?.({
        cursor: 105,
        runner_id: 'pc',
        payload: {
          type: 'receipt',
          receipt: {
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: {
              binding: {
                hub_session_id: 'hub-1',
                provider_session_id: 'prov-1',
                workspace_path: 'ws-1',
                host_generation: 'gen-1',
                execution_state: 'idle',
                control_connected: true,
                current_turn_id: null,
              },
            },
          },
        },
      });
      expect(applyBindings).not.toHaveBeenCalled();
      expect(refreshActiveHistory).not.toHaveBeenCalled();

      streamSpy.onEvent?.({
        cursor: 105,
        runner_id: 'pc',
        payload: {
          type: 'event',
          event: {
            kind: 'approval_requested',
            binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
            approval: {
              approval_id: 'ap-fenced',
              hub_session_id: 'hub-1',
              host_generation: 'gen-1',
              turn_id: 't1',
              tool_name: 'Bash',
            },
          },
        },
      });
      expect(Object.values(approvals).map((a) => a.approvalId)).toEqual(['ap-fenced']);
      expect(Object.keys(questions)).toHaveLength(0);

      // 2. Receipt at cursor > snapshotCursor (106) passes the gate and invokes applyBindings & refreshActiveHistory.
      streamSpy.onEvent?.({
        cursor: 106,
        runner_id: 'pc',
        payload: {
          type: 'receipt',
          receipt: {
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: {
              binding: {
                hub_session_id: 'hub-1',
                provider_session_id: 'prov-1',
                workspace_path: 'ws-1',
                host_generation: 'gen-1',
                execution_state: 'running',
                control_connected: true,
                current_turn_id: 't2',
              },
            },
          },
        },
      });
      expect(applyBindings).toHaveBeenCalledTimes(1);
      expect(refreshActiveHistory).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('blocks stale <= authoritativeCursor SSE approval_requested, host_lost, and empty ready after authoritative full snapshots while allowing > cursor, cursorless, and post-generation-change frames', async () => {
    setupBrowserGlobals();
    const wireRunner = (
      id: string,
      hostGen: string,
      full: boolean,
      pendingApprovals: Array<Record<string, unknown>> = [],
      pendingQuestions: Array<Record<string, unknown>> = [],
    ) => ({
      id, device_name: id.toUpperCase(), online: true, host_generation: hostGen,
      hello: {
        host_generation: hostGen, workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
        ...(full ? { discovery: { candidates: [] }, pending_approvals: pendingApprovals, pending_questions: pendingQuestions } : {}),
      },
    });
    const approvalFrame = (cursor: number, runnerId: string, hubSid: string, approvalId: string, hostGen = 'gen-1') => ({
      cursor, runner_id: runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: hubSid, runner_id: runnerId, host_generation: hostGen, current_turn_id: 't1' },
          approval: { approval_id: approvalId, hub_session_id: hubSid, host_generation: hostGen, turn_id: 't1', tool_name: 'Bash' },
        },
      },
    });

    let snapState = {
      cursor: 50,
      hostGen: 'gen-1',
      pendingApprovals: [] as Array<Record<string, unknown>>,
      pendingQuestions: [] as Array<Record<string, unknown>>,
    };

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/runners/pc/hello')) {
        return Response.json({
          ok: true,
          runner: wireRunner('pc', snapState.hostGen, true, snapState.pendingApprovals, snapState.pendingQuestions),
        });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Response.json({ binding: null, cursor: snapState.cursor, events: [], commands: [] });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: snapState.cursor,
          runners: [wireRunner('pc', snapState.hostGen, true, snapState.pendingApprovals, snapState.pendingQuestions)],
          sessions: [{
            runner_id: 'pc', title: 'Live Session', agent: 'codex',
            binding: {
              hub_session_id: 'hub-1', workspace_path: 'ws-1', host_generation: snapState.hostGen,
              execution_state: 'running', control_connected: true, current_turn_id: 't1',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(streamSpy.onEvent).toBeTypeOf('function');
      expect(mounted.get().runners).toHaveLength(1);
    });

    // 1. After authoritative full snapshot at cursor 50 (empty approvals), stale cursor 40 approval_requested must NOT resurrect resolved approval.
    streamSpy.onEvent?.(approvalFrame(40, 'pc', 'hub-1', 'ap-resolved'));
    await Promise.resolve();
    expect(mounted.get().allPendingApprovals).toHaveLength(0);

    // 2. Counterexample: cursor 51 (> 50) approval_requested applies normally.
    streamSpy.onEvent?.(approvalFrame(51, 'pc', 'hub-1', 'ap-fresh'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-fresh']);
    });

    // 3. Authoritative full snapshot at cursor 60 confirms live approval & question; stale cursor 40 host_lost and cursor 42 empty ready must NOT wipe them.
    snapState = {
      cursor: 60,
      hostGen: 'gen-1',
      pendingApprovals: [{ approval_id: 'ap-live', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', tool_name: 'Edit' }],
      pendingQuestions: [{ question_id: 'q-live', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', prompt: 'Continue?' }],
    };
    await mounted.get().refreshSnapshot({ silent: true });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-live']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-live']);
    });

    streamSpy.onEvent?.({ cursor: 40, runner_id: 'pc', payload: { type: 'host_lost' } });
    streamSpy.onEvent?.({ cursor: 42, runner_id: 'pc', payload: { type: 'ready', pending_approvals: [], pending_questions: [] } });
    await Promise.resolve();
    expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-live']);
    expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-live']);

    // 4. Counterexample: frame without positive cursor is not skipped.
    streamSpy.onEvent?.({
      cursor: 0,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          question: { question_id: 'q-nocursor', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', prompt: 'No cursor' },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-live', 'q-nocursor']);
    });

    // 5. hostGeneration change clears runner's authoritative cursor so cursor <= 60 frames for new generation apply.
    snapState = { cursor: 60, hostGen: 'gen-2', pendingApprovals: [], pendingQuestions: [] };
    await mounted.get().refreshSnapshot({ silent: true });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
    });
    streamSpy.onEvent?.(approvalFrame(45, 'pc', 'hub-1', 'ap-gen2', 'gen-2'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-gen2']);
    });
  });

  it('isolates authoritative cursors per runner and clears them on endpoint switch', async () => {
    setupBrowserGlobals();
    let hubUrl = 'https://hub-a.example.test';
    let runnerAFull = true;
    const mkWireRunner = (id: string, full: boolean) => ({
      id, device_name: id.toUpperCase(), online: true, host_generation: 'gen-1',
      hello: {
        host_generation: 'gen-1', workspaces: ['ws-1'], workspace_labels: {},
        ...(full ? { discovery: { candidates: [] }, pending_approvals: [], pending_questions: [] } : {}),
      },
    });
    const mkApproval = (cursor: number, runnerId: string, hubSid: string, approvalId: string) => ({
      cursor, runner_id: runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: hubSid, runner_id: runnerId, host_generation: 'gen-1', current_turn_id: 't1' },
          approval: { approval_id: approvalId, hub_session_id: hubSid, host_generation: 'gen-1', turn_id: 't1', tool_name: 'Bash' },
        },
      },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/hello')) {
        return Response.json({ ok: true, runner: mkWireRunner(url.includes('/pc-b/') ? 'pc-b' : 'pc-a', true) });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 50,
          runners: [mkWireRunner('pc-a', runnerAFull), mkWireRunner('pc-b', false)],
          sessions: [
            { runner_id: 'pc-a', title: 'A', agent: 'codex', binding: { hub_session_id: 's-a', workspace_path: 'ws-1', host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't1' } },
            { runner_id: 'pc-b', title: 'B', agent: 'codex', binding: { hub_session_id: 's-b', workspace_path: 'ws-1', host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't1' } },
          ],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: hubUrl,
      hasAgentHubAuth: true,
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(streamSpy.onEvent).toBeTypeOf('function');
      expect(mounted.get().runners).toHaveLength(2);
    });

    // Runner A (authoritative cursor 50) blocks cursor 40; Runner B (compact snapshot) still allows cursor 40.
    streamSpy.onEvent?.(mkApproval(40, 'pc-a', 's-a', 'ap-a-stale'));
    streamSpy.onEvent?.(mkApproval(40, 'pc-b', 's-b', 'ap-b-live'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-b-live']);
    });

    // Switching endpoints clears the gate; compact snapshot on new endpoint lets cursor 40 through for pc-a.
    runnerAFull = false;
    hubUrl = 'https://hub-b.example.test';
    mounted.rerender();
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
      expect(streamSpy.onEvent).toBeTypeOf('function');
    });
    streamSpy.onEvent?.(mkApproval(40, 'pc-a', 's-a', 'ap-a-new-ep'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-a-new-ep']);
    });
  });

  it('resets per-runner authoritative cursors on cursorReset and offline transitions and ignores stale or partial snapshots', () => {
    const mkRunner = (id: string, extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo => ({
      id, deviceName: id, online: true, hostGeneration: 'gen-1', workspaces: [], workspaceLabels: {}, hasFullDiscovery: true, ...extra,
    });
    const rA = mkRunner('pc-a');
    let map = recordAuthoritativeInterventionCursors(new Map(), [], [rA], [rA], 50, { snapshotStale: false, gatewayPartial: false });
    expect(map.get('pc-a')).toBe(50);
    expect(shouldSkipStaleInterventionFrame({ cursor: 50, runner_id: 'pc-a' }, map)).toBe(true);
    expect(shouldSkipStaleInterventionFrame({ cursor: 51, runner_id: 'pc-a' }, map)).toBe(false);
    expect(shouldSkipStaleInterventionFrame({ runner_id: 'pc-a' }, map)).toBe(false);

    // Compact, stale, or gateway-partial snapshots must not advance cursor 50 -> 60.
    const rACompact = mkRunner('pc-a', { hasFullDiscovery: false });
    expect(recordAuthoritativeInterventionCursors(map, [rA], [rACompact], [rA], 60, { snapshotStale: false, gatewayPartial: false }).get('pc-a')).toBe(50);
    expect(recordAuthoritativeInterventionCursors(map, [rA], [rA], [rA], 60, { snapshotStale: true, gatewayPartial: false }).get('pc-a')).toBe(50);
    expect(recordAuthoritativeInterventionCursors(map, [rA], [rA], [rA], 60, { snapshotStale: false, gatewayPartial: true }).get('pc-a')).toBe(50);

    // cursorReset clears old watermark so new compact snapshot at cursor 10 does not keep 50.
    const afterReset = recordAuthoritativeInterventionCursors(map, [rA], [rACompact], [rACompact], 10, { snapshotStale: false, gatewayPartial: false, cursorReset: true });
    expect(afterReset.size).toBe(0);
    expect(shouldSkipStaleInterventionFrame({ cursor: 40, runner_id: 'pc-a' }, afterReset)).toBe(false);

    // Runner going offline clears its authoritative cursor.
    const rAOffline = mkRunner('pc-a', { online: false });
    map = recordAuthoritativeInterventionCursors(map, [rA], [rAOffline], [rAOffline], 60, { snapshotStale: false, gatewayPartial: false });
    expect(map.has('pc-a')).toBe(false);
  });
});
