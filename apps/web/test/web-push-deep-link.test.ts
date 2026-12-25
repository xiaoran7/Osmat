/**
 * Regression tests for `useWebPushDeepLink` warm-click refresh race & non-gateway URL guard.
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
  rerender: () => {},
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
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

import {
  OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
  attachPreAppWebPushDeepLinkSync,
  isWebPushDeepLinkConsumerActive,
} from '../src/lib/remoteDeepLink';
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
  harness.rerender = () => {};
}

describe('useWebPushDeepLink review guards', () => {
  afterEach(() => {
    resetHarness();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('never mutates window.location.search outside platform-gateway mode (protects Android ?osmat_token= and Tauri URLs)', () => {
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4391', pathname: '/', search: '?osmat_token=secret123', hash: '' },
      history: { state: null, replaceState },
    });
    vi.stubGlobal('navigator', {});

    const params: UseWebPushDeepLinkParams = {
      connectionMode: 'android-standalone',
      primaryStage: 'local',
      activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-1' },
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-1' }],
      onOpenRemoteSession: vi.fn(),
      onClearRemoteTarget: vi.fn(),
      onCloseSettings: vi.fn(),
    };
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      useWebPushDeepLink(params);
    };
    harness.rerender = render;
    render();
    expect(replaceState).not.toHaveBeenCalled();

    params.connectionMode = 'server-hub';
    render();
    expect(replaceState).not.toHaveBeenCalled();

    // Only platform-gateway mode syncs ?runner=&session=
    params.connectionMode = 'platform-gateway';
    render();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?osmat_token=secret123&runner=pc-1&session=hub-1');
  });

  it('waits for refreshSnapshot on warm click for a brand-new session instead of kicking user to Welcome', async () => {
    const swListeners = new Set<(event: MessageEvent) => void>();
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { origin: 'https://gateway.osmat.example', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState },
    });
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
      },
    });

    let resolveRefresh!: () => void;
    const onRefreshSnapshot = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onOpenRemoteSession = vi.fn();
    const onClearRemoteTarget = vi.fn();
    const onCloseSettings = vi.fn();

    let currentParams: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-existing' },
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-existing' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onClearRemoteTarget,
      onCloseSettings,
    };

    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      useWebPushDeepLink(currentParams);
    };
    harness.rerender = render;
    render();

    // Warm click arrives for brand-new session not yet in sessions while hydrated === true
    for (const fn of swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          url: '/?runner=pc-1&session=hub-brand-new',
          runnerId: 'pc-1',
          sessionId: 'hub-brand-new',
        },
      } as MessageEvent);
    }

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onClearRemoteTarget).not.toHaveBeenCalled();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Snapshot refresh finishes and adds hub-brand-new to sessions
    currentParams = {
      ...currentParams,
      lastSyncedAt: 2000,
      sessions: [
        { runnerId: 'pc-1', hubSessionId: 'hub-existing' },
        { runnerId: 'pc-1', hubSessionId: 'hub-brand-new' },
      ],
    };
    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(onClearRemoteTarget).not.toHaveBeenCalled();
    expect(onCloseSettings).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-1', 'hub-brand-new');
  });

  it('hands off warm clicks from pre-app Suspense sync to useWebPushDeepLink without duplicate handling and resumes after sign-out', () => {
    const swListeners = new Set<(event: MessageEvent) => void>();
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: '/',
      search: '',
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
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
      },
    });

    const detachPreApp = attachPreAppWebPushDeepLinkSync();
    try {
      // 1. Warm click during authenticated Suspense window before useWebPushDeepLink mounts
      expect(isWebPushDeepLinkConsumerActive()).toBe(false);
      for (const fn of swListeners) {
        fn({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'pc-1',
            sessionId: 'hub-suspense',
          },
        } as MessageEvent);
      }
      expect(location.search).toBe('?runner=pc-1&session=hub-suspense');

      // 2. LazyApp finishes loading and useWebPushDeepLink mounts
      const onOpenRemoteSession = vi.fn();
      const onClearRemoteTarget = vi.fn();
      const onCloseSettings = vi.fn();
      let currentParams: UseWebPushDeepLinkParams = {
        connectionMode: 'platform-gateway',
        primaryStage: 'local',
        activeTarget: null,
        configured: true,
        fromCache: true,
        lastSyncedAt: null,
        sessions: [],
        onOpenRemoteSession,
        onClearRemoteTarget,
        onCloseSettings,
      };
      const render = () => {
        harness.stateIdx = 0;
        harness.refIdx = 0;
        harness.effIdx = 0;
        useWebPushDeepLink(currentParams);
      };
      harness.rerender = render;
      render();

      expect(isWebPushDeepLinkConsumerActive()).toBe(true);
      expect(onOpenRemoteSession).not.toHaveBeenCalled();

      // Snapshot hydration completes: opens the Suspense-window target exactly once
      currentParams = {
        ...currentParams,
        fromCache: false,
        lastSyncedAt: 1000,
        sessions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-suspense' },
          { runnerId: 'pc-1', hubSessionId: 'hub-next' },
        ],
      };
      render();
      expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
      expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-1', 'hub-suspense');

      // 3. Subsequent warm click while mounted: handled only by useWebPushDeepLink, shell does not call replaceState
      currentParams = {
        ...currentParams,
        activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-suspense' },
      };
      render();
      replaceState.mockClear();

      for (const fn of swListeners) {
        fn({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'pc-1',
            sessionId: 'hub-next',
          },
        } as MessageEvent);
      }
      expect(onOpenRemoteSession).toHaveBeenCalledTimes(2);
      expect(onOpenRemoteSession).toHaveBeenLastCalledWith('pc-1', 'hub-next');
      expect(replaceState).not.toHaveBeenCalled();

      // 4. Sign out unmounts useWebPushDeepLink: ownership released, shell resumes syncing
      resetHarness();
      expect(isWebPushDeepLinkConsumerActive()).toBe(false);
      for (const fn of swListeners) {
        fn({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'pc-2',
            sessionId: 'hub-signed-out',
          },
        } as MessageEvent);
      }
      expect(location.search).toBe('?runner=pc-2&session=hub-signed-out');
    } finally {
      detachPreApp();
    }
  });

  it('picks up a deep-link target arriving between initial render and effect commit while deduplicating initial targets', () => {
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: '/',
      search: '',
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
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const onOpenRemoteSession = vi.fn();
    const params: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-late' }],
      onOpenRemoteSession,
      onClearRemoteTarget: vi.fn(),
      onCloseSettings: vi.fn(),
    };
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      useWebPushDeepLink(params);
    };
    harness.rerender = render;
    harness.deferEffects = true;

    // Initial render sees empty search; a warm click arrives before effect commit
    render();
    location.search = '?runner=pc-1&session=hub-late';
    harness.deferEffects = false;
    flushEffects();

    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-1', 'hub-late');

    // Deduplication check: initial target present at render time still opens only once
    resetHarness();
    onOpenRemoteSession.mockClear();
    location.search = '?runner=pc-1&session=hub-late';
    harness.rerender = render;
    render();
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
  });

  it('opens replacement target B instead of stale initial target A when replaced between render and batched effect commit while hydrated', () => {
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: '/',
      search: '?runner=pc-1&session=hub-a',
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
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const onOpenRemoteSession = vi.fn();
    const onClearRemoteTarget = vi.fn();
    const onCloseSettings = vi.fn();
    let currentParams: UseWebPushDeepLinkParams = {
      connectionMode: 'platform-gateway',
      primaryStage: 'local',
      activeTarget: null,
      configured: true,
      fromCache: false,
      lastSyncedAt: 1000,
      sessions: [
        { runnerId: 'pc-1', hubSessionId: 'hub-a' },
        { runnerId: 'pc-1', hubSessionId: 'hub-b' },
      ],
      onOpenRemoteSession: (runnerId, hubSessionId) => {
        onOpenRemoteSession(runnerId, hubSessionId);
        currentParams = { ...currentParams, activeTarget: { runnerId, hubSessionId } };
      },
      onClearRemoteTarget,
      onCloseSettings,
    };
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      useWebPushDeepLink(currentParams);
    };
    harness.rerender = render;
    harness.deferEffects = true;

    // Initial render sees target A while already hydrated; target B arrives before commit
    render();
    location.search = '?runner=pc-1&session=hub-b';
    flushEffects();
    harness.deferEffects = false;

    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-1', 'hub-b');
    expect(onClearRemoteTarget).not.toHaveBeenCalled();
    expect(onCloseSettings).toHaveBeenCalledTimes(1);
    expect(harness.states[0]).toBeNull();
    expect(location.search).toBe('?runner=pc-1&session=hub-b');
  });

  it('refreshes snapshot once before opening a brand-new session received during pre-app Suspense sync on an already-hydrated snapshot', async () => {
    const swListeners = new Set<(event: MessageEvent) => void>();
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: '/',
      search: '',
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
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
      },
    });

    const detachPreApp = attachPreAppWebPushDeepLinkSync();
    try {
      // Pre-app Suspense window receives push for brand-new session B
      for (const fn of swListeners) {
        fn({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'pc-1',
            sessionId: 'hub-b',
          },
        } as MessageEvent);
      }
      expect(location.search).toBe('?runner=pc-1&session=hub-b');

      let resolveRefresh!: () => void;
      const onRefreshSnapshot = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      const onOpenRemoteSession = vi.fn();
      const onClearRemoteTarget = vi.fn();
      const onCloseSettings = vi.fn();

      // Hook mounts already hydrated with only session A
      let currentParams: UseWebPushDeepLinkParams = {
        connectionMode: 'platform-gateway',
        primaryStage: 'local',
        activeTarget: null,
        configured: true,
        fromCache: false,
        lastSyncedAt: 1000,
        sessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-a' }],
        onRefreshSnapshot,
        onOpenRemoteSession: (runnerId, hubSessionId) => {
          onOpenRemoteSession(runnerId, hubSessionId);
          currentParams = { ...currentParams, activeTarget: { runnerId, hubSessionId } };
        },
        onClearRemoteTarget,
        onCloseSettings,
      };
      const render = () => {
        harness.stateIdx = 0;
        harness.refIdx = 0;
        harness.effIdx = 0;
        useWebPushDeepLink(currentParams);
      };
      harness.rerender = render;
      render();

      // Must trigger one refresh rather than immediately rejecting B
      expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
      expect(onClearRemoteTarget).not.toHaveBeenCalled();
      expect(onOpenRemoteSession).not.toHaveBeenCalled();
      expect(location.search).toBe('?runner=pc-1&session=hub-b');

      // Snapshot refresh completes and now contains session B
      currentParams = {
        ...currentParams,
        lastSyncedAt: 2000,
        sessions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-a' },
          { runnerId: 'pc-1', hubSessionId: 'hub-b' },
        ],
      };
      resolveRefresh();
      await Promise.resolve();
      await Promise.resolve();
      render();

      expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
      expect(onClearRemoteTarget).not.toHaveBeenCalled();
      expect(onCloseSettings).toHaveBeenCalledTimes(1);
      expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
      expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-1', 'hub-b');
      expect(harness.states[0]).toBeNull();
      expect(location.search).toBe('?runner=pc-1&session=hub-b');
    } finally {
      detachPreApp();
    }
  });

  it('rejects and clears a still-missing query target after a single bounded snapshot refresh', async () => {
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: '/',
      search: '?runner=pc-1&session=hub-missing',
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
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    let resolveRefresh!: () => void;
    const onRefreshSnapshot = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onOpenRemoteSession = vi.fn();
    const onClearRemoteTarget = vi.fn();
    const onCloseSettings = vi.fn();

    let currentParams: UseWebPushDeepLinkParams = {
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
      onCloseSettings,
    };
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      useWebPushDeepLink(currentParams);
    };
    harness.rerender = render;
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onClearRemoteTarget).not.toHaveBeenCalled();

    // Refresh completes but target still does not exist
    currentParams = { ...currentParams, lastSyncedAt: 2000 };
    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onClearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(harness.states[0]).toBeNull();
    expect(location.search).toBe('');
  });
});
