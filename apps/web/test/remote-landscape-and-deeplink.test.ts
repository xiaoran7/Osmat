/**
 * Regression Suite for `useRemoteLandscape` unmount/fullscreenchange guards and
 * `useRemoteDesktopStore.dismissAllOverlays()` session/deep-link dismissal
 * (`remote-landscape-and-deeplink.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
  effIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const runEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(fn, deps);
    const idx = h.effIdx++;
    const prev = h.effects[idx];
    if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
    prev?.cleanup?.();
    const cleanup = fn();
    h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
  };
  return {
    ...actual,
    useId: () => 'test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.cbIdx++;
      const prev = h.callbacks[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.fn;
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
    useEffect: runEffect,
    useLayoutEffect: runEffect,
  };
});

import { useRemoteLandscape } from '../src/components/useRemoteLandscape';
import { useAndroidPushAndDeepLink } from '../src/state/androidPushSync';
import { useRemoteDesktopStore, type ActiveDeviceDetailTarget } from '../src/state/useRemoteDesktopStore';
import { useWebPushDeepLink } from '../src/state/useWebPushDeepLink';

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], effects: [], stateIdx: 0, refIdx: 0, cbIdx: 0, effIdx: 0 };
}

function renderHook<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.cbIdx = 0;
  h.effIdx = 0;
  return fn();
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
  h.effects = [];
}

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeDomEnv(opts?: { androidBridge?: { setRemoteLandscape: ReturnType<typeof vi.fn> } }) {
  const docListeners = new Map<string, Set<EventListener>>();
  const winListeners = new Map<string, Set<EventListener>>();
  const swListeners = new Map<string, Set<EventListener>>();

  let fullscreenEl: HTMLDivElement | null = null;
  let locked = false;
  let exitFsCalls = 0;
  let unlockCalls = 0;

  const doc = {
    get fullscreenElement() {
      return fullscreenEl;
    },
    set fullscreenElement(el: HTMLDivElement | null) {
      fullscreenEl = el;
    },
    exitFullscreen: vi.fn(async () => {
      exitFsCalls += 1;
      fullscreenEl = null;
    }),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      docListeners.get(type)?.delete(fn);
    }),
    dispatchEvent(type: string) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn({ type } as Event);
    },
  };

  const orientation = {
    lock: vi.fn(async () => {
      locked = true;
    }),
    unlock: vi.fn(() => {
      unlockCalls += 1;
      locked = false;
    }),
  };

  const win = {
    location: new URL('http://localhost/'),
    setTimeout,
    clearTimeout,
    OsmatAndroidBridge: opts?.androidBridge,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      winListeners.get(type)?.delete(fn);
    }),
    dispatchEvent(type: string, detail?: unknown) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type, detail } as unknown as Event);
    },
  };

  const nav = {
    serviceWorker: {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!swListeners.has(type)) swListeners.set(type, new Set());
        swListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        swListeners.get(type)?.delete(fn);
      }),
      dispatchMessage(data: unknown) {
        for (const fn of [...(swListeners.get('message') ?? [])]) fn({ data } as MessageEvent);
      },
    },
  };

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('screen', { orientation });
  vi.stubGlobal('navigator', nav);

  return {
    doc,
    win,
    nav,
    orientation,
    docListeners,
    state: () => ({ fullscreenElement: fullscreenEl, locked, exitFsCalls, unlockCalls }),
  };
}

const sampleTarget: ActiveDeviceDetailTarget = {
  deviceKey: 'runner-1',
  deviceName: 'Studio-PC',
  runnerId: 'runner-1',
  online: true,
  runningTaskCount: 1,
};

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  if (harnessBox.current) {
    unmountHarness(harnessBox.current);
    harnessBox.current = null;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useRemoteLandscape unmount & fullscreenchange regression guards', () => {
  it('rolls back fullscreen and orientation lock when unmounted during pending requestFullscreen()', async () => {
    const env = createFakeDomEnv();
    env.orientation.lock.mockRejectedValueOnce(new Error('mount lock requires gesture'));
    const fsGate = deferred<void>();
    const overlay = {
      requestFullscreen: vi.fn(async () => {
        await fsGate.promise;
        env.doc.fullscreenElement = overlay as unknown as HTMLDivElement;
      }),
    } as unknown as HTMLDivElement;
    const overlayRef = { current: overlay as HTMLDivElement | null };
    const onToast = vi.fn();

    const h = createHarness();
    let res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    await flush();
    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    expect(res.landscape).toBe(false);

    const togglePromise = res.toggleLandscape();
    // Unmount while requestFullscreen() is still pending (React also nulls overlayRef.current)
    unmountHarness(h);
    overlayRef.current = null;

    fsGate.resolve();
    await togglePromise;

    const st = env.state();
    expect(st.fullscreenElement).toBeNull();
    expect(st.locked).toBe(false);
    expect(st.exitFsCalls).toBeGreaterThanOrEqual(1);
    expect(st.unlockCalls).toBeGreaterThanOrEqual(1);
    expect(onToast).not.toHaveBeenCalled();
  });

  it('rolls back fullscreen and orientation lock when unmounted during pending orientation.lock()', async () => {
    const env = createFakeDomEnv();
    const lockGate = deferred<void>();
    env.orientation.lock
      .mockRejectedValueOnce(new Error('mount lock requires gesture'))
      .mockImplementationOnce(async () => {
        await lockGate.promise;
      });
    const overlay = {
      requestFullscreen: vi.fn(async () => {
        env.doc.fullscreenElement = overlay as unknown as HTMLDivElement;
      }),
    } as unknown as HTMLDivElement;
    const overlayRef = { current: overlay as HTMLDivElement | null };
    const onToast = vi.fn();

    const h = createHarness();
    let res = renderHook(h, () => useRemoteLandscape(true, overlayRef, true, onToast));
    await flush();
    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, true, onToast));

    const togglePromise = res.toggleLandscape();
    await flush();
    expect(env.state().fullscreenElement).toBe(overlay);

    // Unmount while orientation.lock('landscape') is in flight
    unmountHarness(h);
    overlayRef.current = null;

    lockGate.resolve();
    await togglePromise;

    const st = env.state();
    expect(st.fullscreenElement).toBeNull();
    expect(st.locked).toBe(false);
    expect(st.exitFsCalls).toBeGreaterThanOrEqual(1);
    expect(st.unlockCalls).toBeGreaterThanOrEqual(2);
    expect(onToast).not.toHaveBeenCalled();
  });

  it('syncs landscape to false and unlocks orientation on native fullscreenchange exit so next tap re-enters immediately', async () => {
    const env = createFakeDomEnv();
    env.orientation.lock.mockRejectedValueOnce(new Error('mount lock requires gesture'));
    const overlay = {
      requestFullscreen: vi.fn(async () => {
        env.doc.fullscreenElement = overlay as unknown as HTMLDivElement;
      }),
    } as unknown as HTMLDivElement;
    const overlayRef = { current: overlay as HTMLDivElement | null };
    const onToast = vi.fn();

    const h = createHarness();
    let res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    await flush();
    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    expect(res.landscape).toBe(false);

    await res.toggleLandscape();
    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    expect(res.landscape).toBe(true);
    expect(env.state().fullscreenElement).toBe(overlay);
    expect(env.state().locked).toBe(true);

    // Native Escape / system back exits fullscreen without calling toggleLandscape()
    env.doc.fullscreenElement = null;
    env.doc.dispatchEvent('fullscreenchange');

    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    expect(res.landscape).toBe(false);
    expect(env.state().locked).toBe(false);

    // Next click on rotate button re-enters fullscreen + landscape on the first try
    await res.toggleLandscape();
    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, onToast));
    expect(res.landscape).toBe(true);
    expect(env.state().fullscreenElement).toBe(overlay);
    expect(env.state().locked).toBe(true);
    expect(overlay.requestFullscreen).toHaveBeenCalledTimes(2);
  });

  it('preserves OsmatAndroidBridge.setRemoteLandscape and pagehide cleanup without attaching browser fullscreenchange', async () => {
    const setRemoteLandscape = vi.fn();
    const env = createFakeDomEnv({ androidBridge: { setRemoteLandscape } });
    const overlayRef = { current: null as HTMLDivElement | null };
    const h = createHarness();

    let res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, vi.fn()));
    expect(setRemoteLandscape).toHaveBeenCalledWith(true);
    expect(env.docListeners.get('fullscreenchange')?.size ?? 0).toBe(0);

    res = renderHook(h, () => useRemoteLandscape(true, overlayRef, false, vi.fn()));
    expect(res.landscape).toBe(true);

    await res.toggleLandscape();
    expect(setRemoteLandscape).toHaveBeenCalledWith(false);

    env.win.dispatchEvent('pagehide');
    expect(setRemoteLandscape).toHaveBeenLastCalledWith(false);
  });
});

describe('useRemoteDesktopStore.dismissAllOverlays() and deep-link overlay dismissal', () => {
  it('clears both detailTarget and activeDesktopTarget in one dismissAllOverlays() call', () => {
    const h = createHarness();
    let store = renderHook(h, () => useRemoteDesktopStore());
    expect(store.detailTarget).toBeNull();
    expect(store.activeDesktopTarget).toBeNull();

    store.openRemoteDesktop(sampleTarget);
    store.openDeviceDetail(sampleTarget);
    store = renderHook(h, () => useRemoteDesktopStore());
    expect(store.activeDesktopTarget).toEqual(sampleTarget);
    expect(store.detailTarget).toEqual(sampleTarget);

    store.dismissAllOverlays();
    store = renderHook(h, () => useRemoteDesktopStore());
    expect(store.activeDesktopTarget).toBeNull();
    expect(store.detailTarget).toBeNull();
  });

  it('dismisses remote desktop overlays when Android push deep-link opens local, remote, or lobby target', async () => {
    const env = createFakeDomEnv();
    const h = createHarness();
    const openedLocal: string[] = [];
    const openedRemote: Array<[string, string]> = [];
    let lobbyOpens = 0;

    const renderCombined = () => {
      const remoteDesktop = useRemoteDesktopStore();
      const closeSettingsAndOverlays = () => remoteDesktop.dismissAllOverlays();
      useAndroidPushAndDeepLink({
        connectionMode: 'server-hub',
        agentHubConfigured: true,
        agentHubFcmEnabled: false,
        floatingSessionKey: '',
        activeSessionKey: '',
        agentHubHydrated: true,
        agentHubSessions: [{ runnerId: 'runner-1', hubSessionId: 'hub-2' }],
        pendingDeepLinkTimeoutMs: 0,
        onOpenLocalSession: (sid) => {
          remoteDesktop.dismissAllOverlays();
          openedLocal.push(sid);
        },
        onOpenRemoteSession: (rid, sid) => {
          remoteDesktop.dismissAllOverlays();
          openedRemote.push([rid, sid]);
        },
        onOpenAgentHubLobby: () => {
          remoteDesktop.dismissAllOverlays();
          lobbyOpens += 1;
        },
        onCloseSettings: closeSettingsAndOverlays,
      });
      return remoteDesktop;
    };

    let rd = renderHook(h, renderCombined);
    rd.openRemoteDesktop(sampleTarget);
    rd.openDeviceDetail(sampleTarget);
    rd = renderHook(h, renderCombined);
    expect(rd.activeDesktopTarget).not.toBeNull();
    expect(rd.detailTarget).not.toBeNull();

    // Local session deep-link clears both overlays
    env.win.dispatchEvent('osmat-open-session', { sessionKey: 'local-session-9' });
    rd = renderHook(h, renderCombined);
    expect(openedLocal).toEqual(['local-session-9']);
    expect(rd.activeDesktopTarget).toBeNull();
    expect(rd.detailTarget).toBeNull();

    // Remote session deep-link clears active desktop overlay
    rd.openRemoteDesktop(sampleTarget);
    rd = renderHook(h, renderCombined);
    expect(rd.activeDesktopTarget).not.toBeNull();

    env.win.dispatchEvent('osmat-open-session', { sessionKey: 'ah:runner-1::hub-2' });
    rd = renderHook(h, renderCombined);
    expect(openedRemote).toEqual([['runner-1', 'hub-2']]);
    expect(rd.activeDesktopTarget).toBeNull();
    expect(rd.detailTarget).toBeNull();

    // Unresolved AgentHub deep-link falls back to lobby and still clears overlays
    rd.openDeviceDetail(sampleTarget);
    rd = renderHook(h, renderCombined);
    env.win.dispatchEvent('osmat-open-session', { sessionKey: 'ah::unknown-session' });
    await flush();
    rd = renderHook(h, renderCombined);
    expect(lobbyOpens).toBe(1);
    expect(rd.activeDesktopTarget).toBeNull();
    expect(rd.detailTarget).toBeNull();
  });

  it('dismisses remote desktop overlays when Web Push serviceWorker deep-link opens a remote session', () => {
    const env = createFakeDomEnv();
    const h = createHarness();
    const openedRemote: Array<[string, string]> = [];

    const renderCombined = () => {
      const remoteDesktop = useRemoteDesktopStore();
      useWebPushDeepLink({
        connectionMode: 'platform-gateway',
        primaryStage: 'local',
        activeTarget: null,
        configured: true,
        fromCache: false,
        lastSyncedAt: Date.now(),
        sessions: [{ runnerId: 'runner-1', hubSessionId: 'hub-9' }],
        onOpenRemoteSession: (rid, sid) => {
          remoteDesktop.dismissAllOverlays();
          openedRemote.push([rid, sid]);
        },
        onClearRemoteTarget: () => {},
        onCloseSettings: () => remoteDesktop.dismissAllOverlays(),
      });
      return remoteDesktop;
    };

    let rd = renderHook(h, renderCombined);
    rd.openRemoteDesktop(sampleTarget);
    rd.openDeviceDetail(sampleTarget);
    rd = renderHook(h, renderCombined);
    expect(rd.activeDesktopTarget).not.toBeNull();
    expect(rd.detailTarget).not.toBeNull();

    env.nav.serviceWorker.dispatchMessage({
      type: 'osmat:open-remote-session',
      runnerId: 'runner-1',
      sessionId: 'hub-9',
    });

    rd = renderHook(h, renderCombined);
    expect(openedRemote).toEqual([['runner-1', 'hub-9']]);
    expect(rd.activeDesktopTarget).toBeNull();
    expect(rd.detailTarget).toBeNull();
  });

  it('wires remoteDesktop.dismissAllOverlays() into App.tsx session transitions and deep-link callbacks', () => {
    const appSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/App.tsx'), 'utf8');
    expect(appSrc).toContain('remoteDesktop.dismissAllOverlays()');
    expect(appSrc).toContain('onOpenLocalSession: openLocalSessionWithTransition');
    expect(appSrc).toContain('onCloseSettings: closeSettingsAndOverlays');
  });
});
