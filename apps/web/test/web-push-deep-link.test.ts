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
}));

import { OSMAT_OPEN_REMOTE_SESSION_MESSAGE } from '../src/lib/remoteDeepLink';
import { useWebPushDeepLink, type UseWebPushDeepLinkParams } from '../src/state/useWebPushDeepLink';

function resetHarness() {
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
});
