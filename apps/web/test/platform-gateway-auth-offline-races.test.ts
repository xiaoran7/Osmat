/**
 * Behavioral regression tests for gateway auth refresh fencing, boot retry
 * deduplication, AccountGateView reconnect auto-retry, and platformFetch
 * timer/listener cleanup (`platform-gateway-auth-offline-races.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_AUTH_EXPIRED_EVENT,
  type PlatformAccountView,
} from '../src/lib/platformGateway';
import {
  GATEWAY_AUTH_HINT_STORAGE_KEY,
} from '../src/lib/gatewayBootPreload';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: readonly unknown[] }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
};

const harnessState = vi.hoisted(() => ({
  active: null as HookHarness | null,
}));

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  harnessState.active = h;
  h.cursor = 0;
  try {
    return renderFn();
  } finally {
    harnessState.active = null;
  }
}

function flushEffects(h: HookHarness): void {
  const items = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      return harnessState.active ? ':r0:' : actual.useId();
    },
  };
});

const mocks = vi.hoisted(() => ({
  fetchPlatformAccount: vi.fn<() => Promise<PlatformAccountView | null>>(),
  fetchPlatformAuthStatus: vi.fn<() => Promise<{ needs_setup: boolean }>>(),
  logoutPlatformAccount: vi.fn<() => Promise<void>>(async () => undefined),
  startGatewaySessionsPreload: vi.fn<(scope: string) => Promise<null>>(async () => null),
  discardGatewayBootPreload: vi.fn<() => void>(),
  maybeStartGatewayBootPreload: vi.fn<() => boolean>(() => false),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    isPlatformGatewayBuild: () => true,
    fetchPlatformAccount: mocks.fetchPlatformAccount,
    fetchPlatformAuthStatus: mocks.fetchPlatformAuthStatus,
    logoutPlatformAccount: mocks.logoutPlatformAccount,
  };
});

vi.mock('../src/lib/gatewayBootPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/gatewayBootPreload')>();
  return {
    ...actual,
    startGatewaySessionsPreload: mocks.startGatewaySessionsPreload,
    discardGatewayBootPreload: mocks.discardGatewayBootPreload,
    maybeStartGatewayBootPreload: mocks.maybeStartGatewayBootPreload,
  };
});

vi.mock('../src/lib/platformPush', () => ({
  attachPlatformWebPushSubscriptionSync: () => () => {},
  disablePlatformWebPush: vi.fn(async () => undefined),
  teardownForeignPlatformWebPush: vi.fn(async () => false),
}));

vi.mock('../src/lib/remoteDeepLink', () => ({
  attachPreAppWebPushDeepLinkSync: () => () => {},
  syncRemoteDeepLinkTargetToWindow: vi.fn(),
}));

import { AccountGateView, BootSkeleton, PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { platformFetch } from '../src/lib/platformGateway';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return Array.from(store.keys())[i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(k, String(v)); },
  };
}

function createFakeWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const win = {
    location: { pathname: '/', search: '', hash: '' },
    localStorage,
    sessionStorage,
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) {
        listener(event);
      }
      return true;
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return win;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (node && typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    out.push(el);
    if (el.props?.children !== undefined) collectElements(el.props.children, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

const SAMPLE_ACCOUNT: PlatformAccountView = {
  user: {
    user_id: 'user-alice',
    email: 'alice@example.com',
    display_name: 'Alice',
    role: 'member',
    email_verified: true,
    created_at: '2026-01-01T00:00:00Z',
  },
  workspace: {
    workspace_owner_id: 'ws-alice',
    workspace_name: 'Alice Workspace',
    role: 'owner',
  },
  workspaces: [],
};

describe('PlatformGatewayShell auth refresh, boot retry, reconnect, and platformFetch cleanup', () => {
  let fakeWindow: ReturnType<typeof createFakeWindow>;
  let navigatorOnline: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    fakeWindow = createFakeWindow();
    navigatorOnline = true;
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('navigator', {
      get onLine() {
        return navigatorOnline;
      },
    });
    vi.stubGlobal('document', {
      title: '',
      documentElement: { lang: 'zh-CN', dataset: {}, style: {} },
      querySelector: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fences stale refreshAccount responses so signOut is never resurrected', async () => {
    mocks.fetchPlatformAccount.mockResolvedValueOnce(SAMPLE_ACCOUNT);
    const h = createHookHarness();
    const render = () =>
      renderWithHarness(h, () => PlatformGatewayShell({ children: 'app-body' })) as ReactElement<{
        value?: {
          refreshAccount: () => Promise<PlatformAccountView | null>;
          signOut: () => Promise<void>;
        };
      }>;

    render();
    flushEffects(h);
    await flushMicrotasks();

    const authedEl = render();
    flushEffects(h);
    expect(authedEl.props.value).toBeDefined();
    expect(fakeWindow.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBe('1');

    const staleRefresh = deferred<PlatformAccountView | null>();
    mocks.fetchPlatformAccount.mockReturnValueOnce(staleRefresh.promise);

    const refreshPromise = authedEl.props.value!.refreshAccount();
    await authedEl.props.value!.signOut();
    await flushMicrotasks();

    const signedOutEl = render();
    flushEffects(h);
    expect(signedOutEl.type).toBe(AccountGateView);
    expect(fakeWindow.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();

    staleRefresh.resolve(SAMPLE_ACCOUNT);
    const result = await refreshPromise;
    await flushMicrotasks();

    expect(result).toBeNull();
    const afterStaleEl = render();
    expect(afterStaleEl.type).toBe(AccountGateView);
    expect(fakeWindow.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();
    unmountHarness(h);
  });

  it('fences stale refreshAccount responses after notifyAuthExpired confirms expiry', async () => {
    mocks.fetchPlatformAccount.mockResolvedValueOnce(SAMPLE_ACCOUNT);
    const h = createHookHarness();
    const render = () =>
      renderWithHarness(h, () => PlatformGatewayShell({ children: 'app-body' })) as ReactElement<{
        value?: {
          refreshAccount: () => Promise<PlatformAccountView | null>;
          notifyAuthExpired: () => void;
        };
        notice?: string;
      }>;

    render();
    flushEffects(h);
    await flushMicrotasks();

    const authedEl = render();
    flushEffects(h);
    expect(authedEl.props.value).toBeDefined();

    const staleRefresh = deferred<PlatformAccountView | null>();
    const expiryRecheck = deferred<PlatformAccountView | null>();
    mocks.fetchPlatformAccount
      .mockReturnValueOnce(staleRefresh.promise)
      .mockReturnValueOnce(expiryRecheck.promise);

    const refreshPromise = authedEl.props.value!.refreshAccount();
    fakeWindow.dispatchEvent(new Event(PLATFORM_AUTH_EXPIRED_EVENT));
    expiryRecheck.resolve(null);
    await flushMicrotasks();

    const expiredEl = render();
    flushEffects(h);
    expect(expiredEl.type).toBe(AccountGateView);
    expect(expiredEl.props.notice).toBeTruthy();
    expect(fakeWindow.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();

    staleRefresh.resolve(SAMPLE_ACCOUNT);
    const result = await refreshPromise;
    await flushMicrotasks();

    expect(result).toBeNull();
    const afterStaleEl = render();
    expect(afterStaleEl.type).toBe(AccountGateView);
    expect(fakeWindow.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();
    unmountHarness(h);
  });

  it('deduplicates concurrent boot retries, keeps bootError with disabled Retry button, and preserves preload', async () => {
    const onBootPreload = vi.fn();
    mocks.fetchPlatformAccount.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const h = createHookHarness();
    const render = () =>
      renderWithHarness(h, () =>
        PlatformGatewayShell({ children: 'app-body', onBootPreload }),
      ) as ReactElement;

    render();
    flushEffects(h);
    await flushMicrotasks();

    const errorEl = render();
    flushEffects(h);
    expect(errorEl.type).not.toBe(BootSkeleton);
    const retryBtnIdle = collectElements(errorEl).find(
      (el) => el.type === 'button' && (el.props as { className?: string }).className === 'osmat-auth-submit',
    );
    expect(retryBtnIdle).toBeDefined();
    expect((retryBtnIdle!.props as { disabled?: boolean }).disabled).toBe(false);
    expect(textContent(retryBtnIdle)).toContain('重新连接');
    expect(mocks.discardGatewayBootPreload).toHaveBeenCalledTimes(1);

    const retryDef = deferred<PlatformAccountView | null>();
    mocks.fetchPlatformAccount.mockReturnValueOnce(retryDef.promise);

    // Fire overlapping online + power-resumed + manual click while retry is in flight.
    fakeWindow.dispatchEvent(new Event('online'));
    fakeWindow.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    (retryBtnIdle!.props as { onClick: () => void }).onClick();

    expect(mocks.fetchPlatformAccount).toHaveBeenCalledTimes(2);

    const retryingEl = render();
    flushEffects(h);
    expect(retryingEl.type).not.toBe(BootSkeleton);
    const retryBtnBusy = collectElements(retryingEl).find(
      (el) => el.type === 'button' && (el.props as { className?: string }).className === 'osmat-auth-submit',
    );
    expect(retryBtnBusy).toBeDefined();
    expect((retryBtnBusy!.props as { disabled?: boolean }).disabled).toBe(true);
    expect(textContent(retryBtnBusy)).toContain('正在重试…');

    retryDef.resolve(SAMPLE_ACCOUNT);
    await flushMicrotasks();

    const recoveredEl = render();
    flushEffects(h);
    expect(mocks.startGatewaySessionsPreload).toHaveBeenCalledWith('user-alice:ws-alice');
    expect(recoveredEl.props).toHaveProperty('value');
    unmountHarness(h);
  });

  it('ignores stale boot rejection after unmount without discarding preload or setting bootError', async () => {
    const pendingBoot = deferred<PlatformAccountView | null>();
    mocks.fetchPlatformAccount.mockReturnValueOnce(pendingBoot.promise);

    const h = createHookHarness();
    renderWithHarness(h, () => PlatformGatewayShell({ children: 'app-body' }));
    flushEffects(h);

    unmountHarness(h);
    pendingBoot.reject(new TypeError('network aborted'));
    await flushMicrotasks();

    expect(mocks.discardGatewayBootPreload).not.toHaveBeenCalled();
  });

  it('auto-retries AccountGateView on online and online OSMAT_POWER_RESUMED_EVENT and cleans up listeners', async () => {
    mocks.fetchPlatformAuthStatus.mockRejectedValueOnce(new TypeError('offline'));

    const h = createHookHarness();
    const render = () =>
      renderWithHarness(h, () =>
        AccountGateView({
          locale: 'zh',
          onToggleLocale: () => {},
          themeMode: 'light',
          onToggleTheme: () => {},
          onAuthenticated: () => {},
        }),
      ) as ReactElement;

    render();
    flushEffects(h);
    await flushMicrotasks();
    render();
    flushEffects(h);

    expect(mocks.fetchPlatformAuthStatus).toHaveBeenCalledTimes(1);
    expect(fakeWindow.listenerCount('online')).toBe(1);
    expect(fakeWindow.listenerCount(OSMAT_POWER_RESUMED_EVENT)).toBe(1);

    // Power resume while offline must not trigger a futile /v1/auth/status call.
    navigatorOnline = false;
    fakeWindow.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    expect(mocks.fetchPlatformAuthStatus).toHaveBeenCalledTimes(1);

    // Power resume while online triggers a retry; concurrent online event is deduplicated.
    navigatorOnline = true;
    const retryDef = deferred<{ needs_setup: boolean }>();
    mocks.fetchPlatformAuthStatus.mockReturnValueOnce(retryDef.promise);
    fakeWindow.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    fakeWindow.dispatchEvent(new Event('online'));
    expect(mocks.fetchPlatformAuthStatus).toHaveBeenCalledTimes(2);

    retryDef.reject(new TypeError('still offline'));
    await flushMicrotasks();
    render();
    flushEffects(h);

    // Subsequent online event recovers and clears listeners.
    mocks.fetchPlatformAuthStatus.mockResolvedValueOnce({ needs_setup: false });
    fakeWindow.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    render();
    flushEffects(h);

    expect(mocks.fetchPlatformAuthStatus).toHaveBeenCalledTimes(3);
    expect(fakeWindow.listenerCount('online')).toBe(0);
    expect(fakeWindow.listenerCount(OSMAT_POWER_RESUMED_EVENT)).toBe(0);

    // Extra events after recovery do not re-fetch.
    fakeWindow.dispatchEvent(new Event('online'));
    fakeWindow.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    expect(mocks.fetchPlatformAuthStatus).toHaveBeenCalledTimes(3);
    unmountHarness(h);
  });

  it('releases fallback setTimeout timer and callerSignal listener in platformFetch on success and error', async () => {
    const origTimeout = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, 'timeout', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    try {
      const caller = new AbortController();
      const addSpy = vi.spyOn(caller.signal, 'addEventListener');
      const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');

      let capturedSignal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }),
      );

      const res = await platformFetch('/v1/push/public-key', { signal: caller.signal });
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(capturedSignal?.aborted).toBe(false);
      expect(await res.json()).toEqual({ ok: true });

      // Verify 401 still dispatches PLATFORM_AUTH_EXPIRED_EVENT and cleans up.
      let expiredEvents = 0;
      fakeWindow.addEventListener(PLATFORM_AUTH_EXPIRED_EVENT, () => { expiredEvents += 1; });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('unauthorized', { status: 401 })),
      );
      const res401 = await platformFetch('/v1/push/subscriptions', { signal: caller.signal });
      expect(res401.status).toBe(401);
      expect(expiredEvents).toBe(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);
      expect(removeSpy).toHaveBeenCalledTimes(2);

      // Verify fetch rejection also cleans up.
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
      await expect(platformFetch('/v1/push/subscriptions', { signal: caller.signal })).rejects.toThrow('network down');
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(3);
      expect(removeSpy).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', {
        value: origTimeout,
        configurable: true,
        writable: true,
      });
    }
  });
});
