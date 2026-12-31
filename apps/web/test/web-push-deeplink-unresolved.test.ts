/**
 * Regression tests for unresolved Web Push & URL query deep-link toast feedback.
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
  deferEffects: false,
  flushingEffects: false,
  queuedEffects: [] as Array<() => void>,
  queuedUpdates: [] as Array<{ idx: number; next: unknown }>,
  contextOverrides: new Map<unknown, unknown>(),
  rerender: () => {},
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) =>
    harness.contextOverrides.has(ctx) ? harness.contextOverrides.get(ctx) : ctx._def,
  useState: (init: unknown) => {
    const idx = harness.stateIdx++;
    if (!(idx in harness.states)) {
      harness.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
    }
    const setState = (next: unknown) => {
      if (harness.flushingEffects) {
        harness.queuedUpdates.push({ idx, next });
        return;
      }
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
      const run = () => {
        prev?.cleanup?.();
        const cleanup = fn();
        harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      };
      if (harness.deferEffects) {
        harness.queuedEffects.push(run);
      } else {
        run();
      }
    }
  },
}));

import { STORE_TOAST_MESSAGES_EN } from '../src/i18n/storeToastMessagesEn';
import { STORE_TOAST_MESSAGES_ZH } from '../src/i18n/storeToastMessagesZh';
import { PlatformGatewayContext } from '../src/lib/platformGateway';
import { OSMAT_OPEN_REMOTE_SESSION_MESSAGE } from '../src/lib/remoteDeepLink';
import { useWebPushDeepLink, type UseWebPushDeepLinkParams } from '../src/state/useWebPushDeepLink';

function flushEffects() {
  while (harness.queuedEffects.length > 0) {
    const batch = harness.queuedEffects.splice(0, harness.queuedEffects.length);
    harness.flushingEffects = true;
    try {
      for (const fn of batch) {
        fn();
      }
    } finally {
      harness.flushingEffects = false;
    }
    let changed = false;
    while (harness.queuedUpdates.length > 0) {
      const { idx, next } = harness.queuedUpdates.shift()!;
      const prev = harness.states[idx];
      const val = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, val)) {
        harness.states[idx] = val;
        changed = true;
      }
    }
    if (changed) {
      harness.rerender();
    }
  }
}

function resetHarness() {
  harness.queuedEffects.length = 0;
  harness.queuedUpdates.length = 0;
  harness.flushingEffects = false;
  harness.deferEffects = false;
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.states.length = 0;
  harness.refs.length = 0;
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
  harness.contextOverrides.clear();
  harness.rerender = () => {};
}

function stubGatewayEnv(initialSearch = '', lang = 'zh-CN') {
  const swListeners = new Set<(event: MessageEvent) => void>();
  const location = {
    origin: 'https://gateway.osmat.example',
    pathname: '/',
    search: initialSearch,
    hash: '',
  };
  const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
    const parsed = new URL(url, location.origin);
    location.pathname = parsed.pathname;
    location.search = parsed.search;
    location.hash = parsed.hash;
  });
  vi.stubGlobal('window', {
    location,
    history: { state: null, replaceState },
  });
  vi.stubGlobal('document', {
    documentElement: { lang },
  });
  vi.stubGlobal('navigator', {
    serviceWorker: {
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
    },
  });
  return { location, replaceState, swListeners };
}

function mountHook(getParams: () => UseWebPushDeepLinkParams) {
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    harness.effIdx = 0;
    useWebPushDeepLink(getParams());
  };
  harness.rerender = render;
  return render;
}

describe('useWebPushDeepLink unresolved toast feedback', () => {
  afterEach(() => {
    resetHarness();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('emits localized zh toast once on unresolved warm Service Worker click without clearing active session or looping', async () => {
    const { swListeners } = stubGatewayEnv('', 'zh-CN');
    let resolveRefresh!: () => void;
    const onRefreshSnapshot = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onOpenRemoteSession = vi.fn();
    const onClearRemoteTarget = vi.fn();
    const onToast = vi.fn();

    let params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-current' },
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-current' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onClearRemoteTarget,
      onCloseSettings: vi.fn(),
      onToast,
    };

    const render = mountHook(() => params);
    render();

    for (const fn of swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          url: '/?runner=pc-other&session=hub-missing',
          runnerId: 'pc-other',
          sessionId: 'hub-missing',
        },
      } as MessageEvent);
    }

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onToast).not.toHaveBeenCalled();

    params = { ...params, lastSyncedAt: 2000 };
    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onClearRemoteTarget).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastRemoteDeepLinkUnavailable);
    expect(harness.states[0]).toBeNull();
  });

  it('emits localized en toast once on unresolved cold query deep link and clears stale URL params', async () => {
    const { location } = stubGatewayEnv('?runner=pc-deleted&session=hub-deleted', 'en-US');
    let resolveRefresh!: () => void;
    const onRefreshSnapshot = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onOpenRemoteSession = vi.fn();
    const onClearRemoteTarget = vi.fn();
    const onToast = vi.fn();

    let params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-a' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onClearRemoteTarget,
      onCloseSettings: vi.fn(),
      onToast,
    };

    const render = mountHook(() => params);
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onToast).not.toHaveBeenCalled();

    params = { ...params, lastSyncedAt: 2000 };
    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onClearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(location.search).toBe('');
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_EN.toastRemoteDeepLinkUnavailable);
    expect(harness.states[0]).toBeNull();
  });

  it('deduplicates unresolved toast across concurrent re-renders before pending clears', () => {
    stubGatewayEnv('?runner=pc-1&session=hub-missing', 'zh-CN');
    harness.deferEffects = true;
    const onToast = vi.fn();

    let params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-a' }],
      onOpenRemoteSession: vi.fn(),
      onClearRemoteTarget: vi.fn(),
      onCloseSettings: vi.fn(),
      onToast,
    };

    const render = mountHook(() => params);
    render();
    // Simulate a concurrent snapshot update re-running the effect with the same pending object before state commits
    params = { ...params, lastSyncedAt: 1001 };
    render();
    flushEffects();

    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastRemoteDeepLinkUnavailable);
    expect(harness.states[0]).toBeNull();
  });

  it('settles cleanly and emits toast once when onRefreshSnapshot rejects', async () => {
    const { location } = stubGatewayEnv('?runner=pc-1&session=hub-missing', 'zh-CN');
    const onRefreshSnapshot = vi.fn(() => Promise.reject(new Error('network down')));
    const onClearRemoteTarget = vi.fn();
    const onToast = vi.fn();

    const params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-a' }],
      onRefreshSnapshot,
      onOpenRemoteSession: vi.fn(),
      onClearRemoteTarget,
      onCloseSettings: vi.fn(),
      onToast,
    };

    const render = mountHook(() => params);
    render();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onClearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(location.search).toBe('');
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(harness.states[0]).toBeNull();
  });

  it('does not emit unresolved toast on intentional workspace switch or resolved deep link, and safely no-ops without onToast', () => {
    const { location } = stubGatewayEnv('?runner=pc-1&session=hub-missing', 'zh-CN');
    const setWorkspaceOwner = (ownerId: string) => {
      harness.contextOverrides.set(PlatformGatewayContext, {
        enabled: true,
        account: { workspace: { workspace_owner_id: ownerId, name: ownerId, role: 'owner', current: true } },
      });
    };
    const onToast = vi.fn();
    const onClearRemoteTarget = vi.fn();

    let params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: true, // not hydrated yet while pending exists
      lastSyncedAt: null,
      sessions: [],
      onOpenRemoteSession: vi.fn(),
      onClearRemoteTarget,
      onCloseSettings: vi.fn(),
      onToast,
    };

    const render = mountHook(() => params);
    setWorkspaceOwner('owner-A');
    render();
    expect(onToast).not.toHaveBeenCalled();

    // Intentional workspace switch clears pending & URL silently without emitting unresolved toast
    setWorkspaceOwner('owner-B');
    render();
    expect(onClearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(location.search).toBe('');
    expect(onToast).not.toHaveBeenCalled();

    // Omitting onToast on an unresolved deep link remains a safe no-op
    resetHarness();
    stubGatewayEnv('?runner=pc-1&session=hub-missing', 'zh-CN');
    params = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [],
      onOpenRemoteSession: vi.fn(),
      onClearRemoteTarget: vi.fn(),
      onCloseSettings: vi.fn(),
    };
    const renderNoToast = mountHook(() => params);
    expect(() => renderNoToast()).not.toThrow();
    expect(harness.states[0]).toBeNull();

    // Resolved deep link never emits unresolved toast
    resetHarness();
    stubGatewayEnv('?runner=pc-1&session=hub-ok', 'zh-CN');
    const onOpenResolved = vi.fn();
    const onToastResolved = vi.fn();
    const resolvedParams: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-ok' }],
      onOpenRemoteSession: onOpenResolved,
      onClearRemoteTarget: vi.fn(),
      onCloseSettings: vi.fn(),
      onToast: onToastResolved,
    };
    mountHook(() => resolvedParams)();
    expect(onOpenResolved).toHaveBeenCalledWith('pc-1', 'hub-ok');
    expect(onToastResolved).not.toHaveBeenCalled();
  });
});
