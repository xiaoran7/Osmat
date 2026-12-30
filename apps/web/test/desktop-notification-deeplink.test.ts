/**
 * Regression tests for desktop Tauri notification deep-link hydration guard & StrictMode drain
 * (`desktop-notification-deeplink.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  stateIdx: 0,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  effIdx: 0,
  contextOverrides: new Map<unknown, unknown>(),
  rerender: () => {},
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    createContext: (def: unknown) => ({ _def: def }),
    useContext: (ctx: { _def?: unknown }) =>
      harness.contextOverrides.has(ctx) ? harness.contextOverrides.get(ctx) : ctx._def,
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useState: (init: unknown) => {
      const idx = harness.stateIdx++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setState = (next: unknown) => {
        const prev = harness.states[idx];
        const val = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, val)) {
          harness.states[idx] = val;
          harness.rerender();
        }
      };
      return [harness.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const idx = harness.refIdx++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: init };
      return harness.refs[idx];
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = harness.effIdx++;
      const prev = harness.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn();
        harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import { setReviewedNativeApprovalKey } from '../src/state/nativeApprovalStore';
import type { ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import {
  useDesktopNotificationDeepLink,
  type UseDesktopNotificationDeepLinkParams,
} from '../src/state/useDesktopNotificationDeepLink';
import {
  OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT,
  clearPendingDesktopNotificationTargetCache,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../src/utils/tauriNotificationBridge';

function unmountHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects.length = 0;
  harness.states.length = 0;
  harness.refs.length = 0;
  harness.contextOverrides.clear();
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function resetHarness() {
  unmountHarness();
  harness.rerender = () => {};
}

async function flushMicrotasks(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createFakeTauriWindow(
  invoke: ReturnType<typeof vi.fn>,
): {
  emitClick: (detail: DesktopNotificationTarget | null | undefined) => void;
  listenerCount: () => number;
} {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke },
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  });
  return {
    emitClick: (detail) => {
      const ev = { detail } as unknown as Event;
      for (const fn of listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT) ?? []) {
        fn(ev);
      }
    },
    listenerCount: () => listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT)?.size ?? 0,
  };
}

function mountHook(initialParams: UseDesktopNotificationDeepLinkParams) {
  let params = { ...initialParams };
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    harness.effIdx = 0;
    useDesktopNotificationDeepLink(params);
  };
  harness.rerender = render;
  render();
  return {
    rerender: (patch?: Partial<UseDesktopNotificationDeepLinkParams>) => {
      if (patch) params = { ...params, ...patch };
      render();
    },
    getParams: () => params,
  };
}

describe('desktop notification deep-link hydration guard', () => {
  afterEach(() => {
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    setReviewedNativeApprovalKey(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('survives React StrictMode mount-unmount-remount without draining the one-shot Rust slot to null', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'win-1',
      hubSessionId: 'hub-42',
      sessionId: 'ah:win-1::hub-42',
    };
    let resolveIpc!: (value: DesktopNotificationTarget | null) => void;
    const invoke = vi.fn((cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return Promise.resolve(null);
      const taken = rustSlot;
      rustSlot = null;
      return new Promise<DesktopNotificationTarget | null>((resolve) => {
        resolveIpc = () => resolve(taken);
      });
    });
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    const baseParams: UseDesktopNotificationDeepLinkParams = {
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession,
    };

    // StrictMode Mount 1
    mountHook(baseParams);
    expect(invoke).toHaveBeenCalledTimes(1);

    // StrictMode simulated unmount before IPC resolves
    unmountHarness();

    // StrictMode Mount 2 shares the same in-flight startup drain instead of re-reading null
    const mounted = mountHook(baseParams);
    expect(invoke).toHaveBeenCalledTimes(1);

    resolveIpc(null);
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Bootstrap & AgentHub live hydration complete -> target dispatches once
    mounted.rerender({
      bootstrapped: true,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_700_000_000_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-42' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-42');
    expect(onOpenLocalSession).not.toHaveBeenCalled();
  });

  it('preserves resolved startup target across StrictMode unmount and clears cache when a warm click arrives', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'win-old',
      hubSessionId: 'hub-old',
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return null;
      const taken = rustSlot;
      rustSlot = null;
      return taken;
    });
    const fakeWin = createFakeTauriWindow(invoke);

    // First drain populates the startup cache; second call shares cached target without hitting Rust again
    const first = await takePendingDesktopNotificationTarget();
    const second = await takePendingDesktopNotificationTarget();
    expect(first).toEqual({ runnerId: 'win-old', hubSessionId: 'hub-old' });
    expect(second).toEqual({ runnerId: 'win-old', hubSessionId: 'hub-old' });
    expect(invoke).toHaveBeenCalledTimes(1);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });

    // Warm click arrives before startup microtask settles -> clears startup cache and wins
    fakeWin.emitClick({ runnerId: 'win-new', hubSessionId: 'hub-new' });
    await flushMicrotasks();

    mounted.rerender({
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2000,
      agentHubSessions: [{ runnerId: 'win-new', hubSessionId: 'hub-new' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-new', 'hub-new');
  });

  it('holds cold-start remote toast across resetConnection() and fromCache until live handoff succeeds', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'local-runner',
      hubSessionId: 'hub-native-1',
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return null;
      const taken = rustSlot;
      rustSlot = null;
      return taken;
    });
    createFakeTauriWindow(invoke);

    let activeTarget: ActiveRemoteTarget | null = { runnerId: 'stale-r', hubSessionId: 'stale-s' };
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: activeTarget };
    let fromCache = true;
    const onSelectNative = vi.fn();
    const onOpenRemoteSession = vi.fn((runnerId: string, hubSessionId: string) => {
      applyExplicitRemoteSelection(
        { runnerId, hubSessionId },
        {
          nativeIds: new Set(['native-sess-1']),
          runners: [{ id: 'local-runner', localDirect: true }],
          sessions: [
            {
              runnerId: 'local-runner',
              hubSessionId: 'hub-native-1',
              providerSessionId: 'native-sess-1',
              agent: 'osmat',
            },
          ],
          fromCache,
          verifiedLocalRunnerId: 'local-runner',
          activeTargetRef,
          onSelectNative,
          setActiveTarget: (updater) => {
            activeTarget = updater(activeTarget);
          },
        },
      );
    });

    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: activeTarget,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Simulate useAgentHubStore.resetConnection() clearing activeTarget & configured during startup
    activeTarget = null;
    activeTargetRef.current = null;
    fromCache = false;
    mounted.rerender({
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Bootstrap finishes and automatically restores persisted local session (localNavigationSeq unchanged);
    // AgentHub loads cached snapshot (fromCache: true)
    fromCache = true;
    mounted.rerender({
      bootstrapped: true,
      localNavigationSeq: 0,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1500,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onSelectNative).not.toHaveBeenCalled();

    // Live AgentHub snapshot finishes (fromCache: false) -> dispatches and performs native handoff
    fromCache = false;
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2500,
      agentHubSessions: [{ runnerId: 'local-runner', hubSessionId: 'hub-native-1' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('local-runner', 'hub-native-1');
    expect(onSelectNative).toHaveBeenCalledTimes(1);
    expect(onSelectNative).toHaveBeenCalledWith('native-sess-1');
  });

  it('cancels queued remote target when the user manually switches local or remote sessions first', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-9' }
        : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // Bootstrap automatically restores local-1 (localNavigationSeq unchanged)
    mounted.rerender({ bootstrapped: true, localNavigationSeq: 0 });
    // User explicitly switches to local-2 before AgentHub hydrates (increments localNavigationSeq)
    mounted.rerender({ localNavigationSeq: 1 });
    // AgentHub finishes live hydration -> must not hijack navigation
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 3000,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Also test explicit remote session selection cancellation
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    createFakeTauriWindow(invoke);
    const onOpenRemote2 = vi.fn();
    const mounted2 = mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 1,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession: onOpenRemote2,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // User clicks another remote session from cached sidebar
    mounted2.rerender({ activeRemoteTarget: { runnerId: 'win-2', hubSessionId: 'hub-manual' } });
    // Live hydration finishes -> must not override user selection
    mounted2.rerender({ agentHubFromCache: false, agentHubLastSyncedAt: 4000 });
    expect(onOpenRemote2).not.toHaveBeenCalled();
  });

  it('preserves queued remote target across automatic post-bootstrap local restores until AgentHub live-hydrates', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-async-restore' }
        : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // Cold-start fallback sets bootstrapped=true in browser-local mode with no active local session yet
    mounted.rerender({ bootstrapped: true, localNavigationSeq: 0 });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Delayed wakeup retry (resolveBootstrapLocalSession) or fetchActiveProductRuns live-run restore
    // updates activeSessionId with { automatic: true }, leaving localNavigationSeq unchanged
    mounted.rerender({
      bootstrapped: true,
      localNavigationSeq: 0,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1_500,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // AgentHub finishes live hydration -> queued remote toast target still dispatches
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2_500,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-async-restore' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-async-restore');
  });

  it('cancels queued remote target when explicit local navigation increments localNavigationSeq before or after bootstrap', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-cancel-explicit' }
        : null,
    );
    createFakeTauriWindow(invoke);

    // Pre-bootstrap explicit user navigation (e.g. clicking New Chat or a cached local session)
    const onOpenRemoteBeforeBoot = vi.fn();
    const mountedBefore = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession: onOpenRemoteBeforeBoot,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    mountedBefore.rerender({ localNavigationSeq: 1 });
    mountedBefore.rerender({
      bootstrapped: true,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2_000,
    });
    expect(onOpenRemoteBeforeBoot).not.toHaveBeenCalled();

    // Post-bootstrap explicit re-click on already-active session or gateway switch increments seq
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    createFakeTauriWindow(invoke);
    const onOpenRemoteAfterBoot = vi.fn();
    const mountedAfter = mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 2,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1_000,
      onOpenRemoteSession: onOpenRemoteAfterBoot,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    mountedAfter.rerender({ localNavigationSeq: 3 });
    mountedAfter.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 3_000,
    });
    expect(onOpenRemoteAfterBoot).not.toHaveBeenCalled();
  });

  it('dispatches local targets once bootstrapped even if AgentHub is unconfigured', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target' ? { sessionId: 'local-77' } : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenLocalSession = vi.fn();
    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();
    expect(onOpenLocalSession).not.toHaveBeenCalled();

    mounted.rerender({ bootstrapped: true, localNavigationSeq: 0 });
    expect(onOpenLocalSession).toHaveBeenCalledTimes(1);
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-77');
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('expires queued remote target after bounded timeout when AgentHub remains unconfigured', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-stale' }
        : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      pendingTimeoutMs: 5_000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    mounted.rerender({ bootstrapped: true, localNavigationSeq: 0 });
    vi.advanceTimersByTime(5_000);

    // Later AgentHub becomes configured & live-hydrated -> stale target must not fire
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 9_000,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('dispatches warm toast clicks immediately when already bootstrapped and live-hydrated', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 5_000,
      agentHubSessions: [{ runnerId: 'win-live', hubSessionId: 'hub-live' }],
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();

    fakeWin.emitClick({ runnerId: 'win-live', hubSessionId: 'hub-live' });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-live', 'hub-live');

    fakeWin.emitClick({ sessionId: 'local-live' });
    expect(onOpenLocalSession).toHaveBeenCalledTimes(1);
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-live');

    unmountHarness();
    expect(fakeWin.listenerCount()).toBe(0);
  });

  it('is a complete no-op when disabled (non-Tauri host)', async () => {
    const invoke = vi.fn(async () => ({ runnerId: 'win-1', hubSessionId: 'hub-1' }));
    const fakeWin = createFakeTauriWindow(invoke);
    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();

    mountHook({
      enabled: false,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1' });
    expect(invoke).not.toHaveBeenCalled();
    expect(fakeWin.listenerCount()).toBe(0);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenLocalSession).not.toHaveBeenCalled();
  });
});
