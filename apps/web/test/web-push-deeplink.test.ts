/**
 * Unit tests for Service Worker workbench-first deep-link routing,
 * `RemoteDeepLinkTarget` URL synchronization, and `PlatformGatewayShell`
 * pre-auth service worker message syncing.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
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
  Fragment: Symbol.for('react.fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...(props ?? {}), children },
  }),
  createContext: (def: unknown) => ({
    _def: def,
    Provider: ({ children }: { children?: unknown }) => children,
  }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useMemo: <T>(fn: () => T) => fn(),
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

import {
  OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
  buildRemoteDeepLinkTargetSearch,
  claimWebPushDeepLinkConsumer,
  isWebPushDeepLinkConsumerActive,
  syncRemoteDeepLinkTargetToWindow,
} from '../src/lib/remoteDeepLink';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';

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

function loadServiceWorker(origin = 'https://gateway.osmat.example') {
  const swPath = resolve(process.cwd(), 'apps/web/public/sw.js');
  const source = readFileSync(swPath, 'utf8');
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const showNotification = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => [] as Array<Record<string, unknown>>);
  const openWindow = vi.fn(async () => null);
  const selfObj = {
    location: { origin },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll, openWindow },
    registration: { showNotification },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  vm.runInNewContext(source, { self: selfObj, URL, URLSearchParams });
  return { listeners, showNotification, matchAll, openWindow };
}

async function dispatchPush(
  sw: ReturnType<typeof loadServiceWorker>,
  payload: Record<string, unknown>,
) {
  const pushHandler = sw.listeners.get('push')?.[0];
  expect(pushHandler).toBeDefined();
  let pending: Promise<unknown> | undefined;
  pushHandler!({
    data: { json: () => payload },
    waitUntil: (promise: Promise<unknown>) => {
      pending = promise;
    },
  });
  await pending;
}

async function dispatchNotificationClick(
  sw: ReturnType<typeof loadServiceWorker>,
  data: Record<string, unknown>,
) {
  const clickHandler = sw.listeners.get('notificationclick')?.[0];
  expect(clickHandler).toBeDefined();
  let pending: Promise<unknown> | undefined;
  const close = vi.fn();
  clickHandler!({
    notification: { close, data },
    waitUntil: (promise: Promise<unknown>) => {
      pending = promise;
    },
  });
  await pending;
  return { close };
}

describe('sw.js workbench-first notificationclick routing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefers workbench tabs over focused or visible auth sub-route tabs', async () => {
    const sw = loadServiceWorker('https://gateway.osmat.example');
    expect(sw.listeners.has('fetch')).toBe(false);

    const authNavigate = vi.fn();
    const authPostMessage = vi.fn();
    const authFocus = vi.fn();
    const workbenchPostMessage = vi.fn();
    const workbenchFocus = vi.fn(async () => undefined);

    sw.matchAll.mockResolvedValueOnce([
      {
        url: 'https://gateway.osmat.example/verify-email?token=abc',
        focused: true,
        visibilityState: 'visible',
        navigate: authNavigate,
        postMessage: authPostMessage,
        focus: authFocus,
      },
      {
        url: 'https://gateway.osmat.example/reset-password/step-2',
        focused: false,
        visibilityState: 'visible',
        navigate: vi.fn(),
        postMessage: vi.fn(),
        focus: vi.fn(),
      },
      {
        url: 'https://gateway.osmat.example/?theme=dark',
        focused: false,
        visibilityState: 'hidden',
        postMessage: workbenchPostMessage,
        focus: workbenchFocus,
      },
    ]);

    const { close } = await dispatchNotificationClick(sw, {
      url: '/?runner=r1&session=s1',
      runnerId: 'r1',
      sessionId: 's1',
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(workbenchPostMessage).toHaveBeenCalledWith({
      type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
      url: '/?runner=r1&session=s1',
      runnerId: 'r1',
      sessionId: 's1',
    });
    expect(workbenchFocus).toHaveBeenCalledTimes(1);
    expect(authNavigate).not.toHaveBeenCalled();
    expect(authPostMessage).not.toHaveBeenCalled();
    expect(authFocus).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it('navigates auth sub-route tabs to targetUrl and focuses navigated client when no workbench tab exists', async () => {
    const sw = loadServiceWorker('https://gateway.osmat.example');

    for (const authUrl of [
      'https://gateway.osmat.example/verify-email',
      'https://gateway.osmat.example/verify-email/confirm?token=t1',
      'https://gateway.osmat.example/reset-password',
      'https://gateway.osmat.example/reset-password/confirm#token=t2',
    ]) {
      const navigatedFocus = vi.fn(async () => undefined);
      const authNavigate = vi.fn(async () => ({ focus: navigatedFocus }));
      const authPostMessage = vi.fn();
      const authFocus = vi.fn(async () => undefined);

      sw.matchAll.mockResolvedValueOnce([
        {
          url: authUrl,
          focused: true,
          visibilityState: 'visible',
          navigate: authNavigate,
          postMessage: authPostMessage,
          focus: authFocus,
        },
      ]);

      await dispatchNotificationClick(sw, {
        url: '/?runner=r1&session=s1',
        runnerId: 'r1',
        sessionId: 's1',
      });

      expect(authNavigate).toHaveBeenCalledWith('/?runner=r1&session=s1');
      expect(navigatedFocus).toHaveBeenCalledTimes(1);
      expect(authPostMessage).not.toHaveBeenCalled();
      expect(sw.openWindow).not.toHaveBeenCalled();
    }
  });

  it('falls back to clients.openWindow when auth tab navigate is unavailable, throws, or rejects', async () => {
    const sw = loadServiceWorker('https://gateway.osmat.example');

    // 1. navigate unavailable
    sw.matchAll.mockResolvedValueOnce([
      {
        url: 'https://gateway.osmat.example/verify-email',
        focused: true,
        postMessage: vi.fn(),
        focus: vi.fn(),
      },
    ]);
    await dispatchNotificationClick(sw, {
      url: '/?runner=r1&session=s1',
      runnerId: 'r1',
      sessionId: 's1',
    });
    expect(sw.openWindow).toHaveBeenLastCalledWith('/?runner=r1&session=s1');

    // 2. navigate rejects
    sw.matchAll.mockResolvedValueOnce([
      {
        url: 'https://gateway.osmat.example/reset-password',
        focused: true,
        navigate: vi.fn(async () => {
          throw new Error('navigate failed');
        }),
        postMessage: vi.fn(),
        focus: vi.fn(),
      },
    ]);
    await dispatchNotificationClick(sw, {
      url: '/?runner=r2&session=s2',
      runnerId: 'r2',
      sessionId: 's2',
    });
    expect(sw.openWindow).toHaveBeenLastCalledWith('/?runner=r2&session=s2');

    // 3. navigate throws synchronously
    sw.matchAll.mockResolvedValueOnce([
      {
        url: 'https://gateway.osmat.example/verify-email/pending',
        focused: true,
        navigate: vi.fn(() => {
          throw new TypeError('sync throw');
        }),
        postMessage: vi.fn(),
        focus: vi.fn(),
      },
    ]);
    await dispatchNotificationClick(sw, {
      url: '/?runner=r3&session=s3',
      runnerId: 'r3',
      sessionId: 's3',
    });
    expect(sw.openWindow).toHaveBeenLastCalledWith('/?runner=r3&session=s3');
    expect(sw.openWindow).toHaveBeenCalledTimes(3);
  });

  it('merges runner and session onto non-root, parameterized, and hashed same-origin URLs while rejecting cross-origin URLs', async () => {
    const sw = loadServiceWorker('https://gateway.osmat.example');

    const cases = [
      {
        payload: { url: '/?lang=en', runnerId: 'r1', sessionId: 's1' },
        expectedUrl: '/?lang=en&runner=r1&session=s1',
      },
      {
        payload: { url: '/chat', runnerId: 'r1', sessionId: 's1' },
        expectedUrl: '/chat?runner=r1&session=s1',
      },
      {
        payload: { url: '/index.html#pane', runnerId: 'r1', sessionId: 's1' },
        expectedUrl: '/index.html?runner=r1&session=s1#pane',
      },
      {
        payload: { url: '/chat?lang=en#pane', sessionId: 's2' },
        expectedUrl: '/chat?lang=en&session=s2#pane',
      },
      {
        payload: { url: 'https://evil.example/phish?x=1', runnerId: 'r1', sessionId: 's1' },
        expectedUrl: '/?runner=r1&session=s1',
      },
    ];

    for (const { payload, expectedUrl } of cases) {
      await dispatchPush(sw, payload);
      const lastNotificationOpts = sw.showNotification.mock.calls.at(-1)?.[1] as { data?: { url?: string } };
      expect(lastNotificationOpts?.data?.url).toBe(expectedUrl);

      // Cold click opens merged URL
      sw.matchAll.mockResolvedValueOnce([]);
      await dispatchNotificationClick(sw, payload);
      expect(sw.openWindow).toHaveBeenLastCalledWith(expectedUrl);

      // Auth sub-route navigates to merged URL
      const navigatedFocus = vi.fn(async () => undefined);
      const authNavigate = vi.fn(async () => ({ focus: navigatedFocus }));
      sw.matchAll.mockResolvedValueOnce([
        {
          url: 'https://gateway.osmat.example/verify-email?token=abc',
          focused: true,
          visibilityState: 'visible',
          navigate: authNavigate,
          postMessage: vi.fn(),
          focus: vi.fn(),
        },
      ]);
      await dispatchNotificationClick(sw, payload);
      expect(authNavigate).toHaveBeenCalledWith(expectedUrl);
      expect(navigatedFocus).toHaveBeenCalledTimes(1);
    }
  });
});

describe('remoteDeepLink target URL sync helpers', () => {
  it('syncs runner+session and session-only targets via replaceState while preserving unrelated params and hash', () => {
    expect(
      buildRemoteDeepLinkTargetSearch('?theme=dark', { runnerId: 'r1', sessionId: 's1' }),
    ).toBe('?theme=dark&runner=r1&session=s1');

    expect(
      buildRemoteDeepLinkTargetSearch('?theme=dark&runner=stale&session=old', { runnerId: '', sessionId: 's2' }),
    ).toBe('?theme=dark&session=s2');

    expect(
      buildRemoteDeepLinkTargetSearch('?theme=dark&runner=r1&session=s1', null),
    ).toBe('?theme=dark');

    const replaceState = vi.fn();
    const fakeWin = {
      location: { pathname: '/', search: '?lang=zh', hash: '#pane' },
      history: { state: { v: 1 }, replaceState },
    } as unknown as Pick<Window, 'location' | 'history'>;

    syncRemoteDeepLinkTargetToWindow({ runnerId: 'r1', sessionId: 's1' }, fakeWin);
    expect(replaceState).toHaveBeenLastCalledWith({ v: 1 }, '', '/?lang=zh&runner=r1&session=s1#pane');

    fakeWin.location.search = '?lang=zh&runner=r1&session=s1';
    syncRemoteDeepLinkTargetToWindow({ runnerId: '', sessionId: 's2' }, fakeWin);
    expect(replaceState).toHaveBeenLastCalledWith({ v: 1 }, '', '/?lang=zh&session=s2#pane');
  });
});

describe('PlatformGatewayShell pre-auth service worker message listener', () => {
  afterEach(() => {
    resetHarness();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupBrowserEnv(opts: { pathname?: string; search?: string; hash?: string } = {}) {
    const swListeners = new Set<(event: MessageEvent) => void>();
    const addEventListener = vi.fn((type: string, fn: (event: MessageEvent) => void) => {
      if (type === 'message') swListeners.add(fn);
    });
    const removeEventListener = vi.fn((type: string, fn: (event: MessageEvent) => void) => {
      if (type === 'message') swListeners.delete(fn);
    });
    const location = {
      origin: 'https://gateway.osmat.example',
      pathname: opts.pathname ?? '/',
      search: opts.search ?? '?theme=dark',
      hash: opts.hash ?? '#section',
    };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, location.origin);
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
    });
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      location,
      history: { state: null, replaceState },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    });
    vi.stubGlobal('document', {
      title: '',
      documentElement: {
        lang: 'zh-CN',
        dataset: {},
        setAttribute: vi.fn(),
        classList: { toggle: vi.fn() },
      },
      querySelector: vi.fn(() => null),
    });
    vi.stubGlobal('navigator', {
      language: 'zh-CN',
      serviceWorker: {
        addEventListener,
        removeEventListener,
      },
    });
    return { swListeners, addEventListener, removeEventListener, location, replaceState };
  }

  function renderShell() {
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effIdx = 0;
      return PlatformGatewayShell({ children: 'workbench' });
    };
    harness.rerender = () => {
      render();
    };
    return { render, result: render() };
  }

  it('syncs messages across BootSkeleton, AccountGateView, and authenticated Suspense until consumer claims ownership, and resumes after sign-out', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const env = setupBrowserEnv({ pathname: '/', search: '?theme=dark', hash: '#top' });

    let resolveAuthMe!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveAuthMe = resolve;
          }),
      ),
    );

    renderShell();

    // 1. BootSkeleton (account === undefined): listener is registered
    expect(env.swListeners.size).toBe(1);

    // Invalid / cross-origin message is ignored
    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          url: 'https://evil.example/?runner=bad&session=bad',
        },
      } as MessageEvent);
    }
    expect(env.replaceState).not.toHaveBeenCalled();

    // Valid message during BootSkeleton updates window.location.search
    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          url: '/?runner=r1&session=s1',
          runnerId: 'r1',
          sessionId: 's1',
        },
      } as MessageEvent);
    }
    expect(env.location.search).toBe('?theme=dark&runner=r1&session=s1');
    expect(env.location.hash).toBe('#top');

    // 2. Transition to AccountGateView (401 -> account === null): listener stays active
    resolveAuthMe(new Response(null, { status: 401 }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.swListeners.size).toBe(1);

    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          sessionId: 's2',
        },
      } as MessageEvent);
    }
    expect(env.location.search).toBe('?theme=dark&session=s2');

    // 3. Sign in completes (account becomes truthy) while LazyApp is still loading under Suspense:
    //    pre-app listener stays active and syncs warm clicks into window.location.search.
    const signedInAccount = {
      user: { user_id: 'u1', email: 'tanner@example.com', display_name: 'Tanner', role: 'admin', status: 'active' },
      workspace: { workspace_owner_id: 'w1', name: 'Main' },
    };
    const accountStateIdx = harness.states.findIndex((s) => s === null);
    expect(accountStateIdx).toBeGreaterThanOrEqual(0);
    harness.states[accountStateIdx] = signedInAccount;
    harness.rerender();

    // Pre-app deep-link listener + authenticated push subscription sync listener.
    expect(env.swListeners.size).toBe(2);
    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          runnerId: 'r3',
          sessionId: 's3',
        },
      } as MessageEvent);
    }
    expect(env.location.search).toBe('?theme=dark&session=s3&runner=r3');

    // 4. LazyApp mounts and useWebPushDeepLink claims ownership: shell listener yields immediately
    const releaseConsumer = claimWebPushDeepLinkConsumer();
    try {
      expect(isWebPushDeepLinkConsumerActive()).toBe(true);
      env.replaceState.mockClear();
      for (const fn of env.swListeners) {
        fn({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'r-ignored',
            sessionId: 's-ignored',
          },
        } as MessageEvent);
      }
      expect(env.replaceState).not.toHaveBeenCalled();
      expect(env.location.search).toBe('?theme=dark&session=s3&runner=r3');
    } finally {
      releaseConsumer();
    }

    // 5. Sign out unmounts LazyApp and releases ownership: shell listener resumes syncing
    expect(isWebPushDeepLinkConsumerActive()).toBe(false);
    harness.states[accountStateIdx] = null;
    harness.rerender();
    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          runnerId: 'r4',
          sessionId: 's4',
        },
      } as MessageEvent);
    }
    expect(env.location.search).toBe('?theme=dark&session=s4&runner=r4');

    // 6. Shell unmount removes listener
    resetHarness();
    expect(env.swListeners.size).toBe(0);
    expect(env.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('keeps pre-auth listener active during bootError and cleans up on unmount', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const env = setupBrowserEnv({ pathname: '/', search: '' });

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));

    renderShell();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(env.swListeners.size).toBe(1);
    for (const fn of env.swListeners) {
      fn({
        data: {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          runnerId: 'r-err',
          sessionId: 's-err',
        },
      } as MessageEvent);
    }
    expect(env.location.search).toBe('?runner=r-err&session=s-err');

    resetHarness();
    expect(env.swListeners.size).toBe(0);
  });

  it('does not register pre-auth listener on /verify-email, /reset-password, or non-gateway mode', () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const verifyEnv = setupBrowserEnv({ pathname: '/verify-email' });
    vi.stubGlobal('fetch', vi.fn());
    renderShell();
    expect(verifyEnv.addEventListener).not.toHaveBeenCalled();

    resetHarness();
    const resetEnv = setupBrowserEnv({ pathname: '/reset-password/token' });
    renderShell();
    expect(resetEnv.addEventListener).not.toHaveBeenCalled();

    resetHarness();
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'local');
    const localEnv = setupBrowserEnv({ pathname: '/' });
    renderShell();
    expect(localEnv.addEventListener).not.toHaveBeenCalled();
  });
});
