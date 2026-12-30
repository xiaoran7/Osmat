/**
 * Behavioral regression tests for PlatformAccountPanel session abort guards,
 * Sign out busy guard, and PlatformGatewayShell sign-out / notifyAuthExpired
 * race coalescing (`platform-account-sessions-signout-race.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccountView, PlatformWebSession } from '../src/lib/platformGateway';
import type { OsmatProductStore } from '../src/types/product';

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
    useLayoutEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      return harnessState.active ? ':r0:' : actual.useId();
    },
  };
});

const mocks = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'zh',
  account: null as PlatformAccountView | null,
  signOut: vi.fn<() => Promise<void>>(async () => undefined),
  refreshAccount: vi.fn<() => Promise<PlatformAccountView | null>>(async () => null),
  setAccount: vi.fn(),
  fetchPlatformWebSessions: vi.fn<(signal?: AbortSignal) => Promise<PlatformWebSession[]>>(),
  revokePlatformWebSession: vi.fn<(sessionId: string) => Promise<void>>(),
  fetchPlatformAccount: vi.fn<() => Promise<PlatformAccountView | null>>(),
  performPlatformSignOut: vi.fn<() => Promise<void>>(),
  recheckPlatformAuthSession: vi.fn<() => Promise<boolean>>(),
  realFetchPlatformWebSessions: null as null | ((signal?: AbortSignal) => Promise<PlatformWebSession[]>),
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mocks.locale }),
}));

vi.mock('../src/lib/platformCacheReset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/platformCacheReset')>()),
  clearPlatformTenantCaches: vi.fn(),
}));

vi.mock('../src/lib/platformPush', () => ({
  attachPlatformWebPushSubscriptionSync: vi.fn(() => () => {}),
  disablePlatformWebPush: vi.fn(async () => undefined),
  teardownForeignPlatformWebPush: vi.fn(async () => false),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  mocks.realFetchPlatformWebSessions = actual.fetchPlatformWebSessions;
  return {
    ...actual,
    isPlatformGatewayBuild: () => true,
    usePlatformGateway: () => ({
      enabled: true,
      account: mocks.account,
      setAccount: mocks.setAccount,
      refreshAccount: mocks.refreshAccount,
      signOut: mocks.signOut,
      notifyAuthExpired: vi.fn(),
    }),
    fetchPlatformWebSessions: (signal?: AbortSignal) => mocks.fetchPlatformWebSessions(signal),
    revokePlatformWebSession: (sessionId: string) => mocks.revokePlatformWebSession(sessionId),
    fetchPlatformAccount: () => mocks.fetchPlatformAccount(),
  };
});

vi.mock('../src/lib/platformAccountScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformAccountScope')>();
  return {
    ...actual,
    performPlatformSignOut: () => mocks.performPlatformSignOut(),
    recheckPlatformAuthSession: () => mocks.recheckPlatformAuthSession(),
  };
});

import { PlatformAccountPanel } from '../src/components/PlatformAccountPanel';
import { AccountGateView, PlatformGatewayShell } from '../src/components/PlatformGatewayShell';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAccount(userId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: `User ${userId}`,
      status: 'active',
      email_verified_at: '2026-01-01T00:00:00Z',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 3,
      history_days: 30,
      remote_tasks: true,
      team_members: 1,
    },
  };
}

function makeSession(sessionId: string, current = false): PlatformWebSession {
  return {
    session_id: sessionId,
    created_at: '2026-04-01T00:00:00Z',
    last_seen_at: '2026-04-01T01:00:00Z',
    expires_at: '2026-05-01T00:00:00Z',
    current,
  };
}

function makeStore(): OsmatProductStore {
  return { pushToast: vi.fn() } as unknown as OsmatProductStore;
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if ('type' in el && 'props' in el) {
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) findElements(el.props.children, predicate, out);
  }
  return out;
}

function textContent(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in (node as ReactElement<Record<string, unknown>>)) {
    return textContent((node as ReactElement<Record<string, unknown>>).props.children);
  }
  return '';
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

describe('fetchPlatformWebSessions AbortSignal forwarding', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('forwards caller AbortSignal to fetch and propagates abort', async () => {
    const ctrl = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            rej(new DOMException('The operation was aborted', 'AbortError'));
          });
        });
      }),
    );

    const pending = mocks.realFetchPlatformWebSessions!(ctrl.signal);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    ctrl.abort();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('PlatformAccountPanel session abort guards and Sign out busy guard', () => {
  beforeEach(() => {
    mocks.locale = 'en';
    mocks.account = makeAccount('u-1');
    mocks.signOut.mockReset().mockResolvedValue(undefined);
    mocks.fetchPlatformWebSessions.mockReset();
    mocks.revokePlatformWebSession.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aborts and ignores out-of-order session responses when switching users', async () => {
    const first = deferred<PlatformWebSession[]>();
    const second = deferred<PlatformWebSession[]>();
    const signals: Array<AbortSignal | undefined> = [];
    mocks.fetchPlatformWebSessions
      .mockImplementationOnce((sig) => {
        signals.push(sig);
        return first.promise;
      })
      .mockImplementationOnce((sig) => {
        signals.push(sig);
        return second.promise;
      });

    const h = createHookHarness();
    const store = makeStore();

    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Switch account from u-1 to u-2 before u-1 resolves
    mocks.account = makeAccount('u-2');
    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // u-2 resolves first
    second.resolve([makeSession('u2-sess-aaa1', true), makeSession('u2-sess-bbb2', false)]);
    await flushMicrotasks();
    let tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    expect(textContent(tree)).toContain('u2-sess-');

    // Late u-1 response resolves after u-2 -> must NOT overwrite u-2 sessions
    first.resolve([makeSession('u1-stale-9999', true)]);
    await flushMicrotasks();
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const renderedText = textContent(tree);
    expect(renderedText).toContain('u2-sess-');
    expect(renderedText).not.toContain('u1-stale');

    unmountHarness(h);
  });

  it('ignores AbortError silently while preserving TimeoutError retryable banner', async () => {
    const abortReject = deferred<PlatformWebSession[]>();
    const timeoutReject = deferred<PlatformWebSession[]>();
    mocks.fetchPlatformWebSessions
      .mockImplementationOnce(() => abortReject.promise)
      .mockImplementationOnce(() => timeoutReject.promise);

    const h = createHookHarness();
    const store = makeStore();

    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);

    abortReject.reject(new DOMException('Aborted', 'AbortError'));
    await flushMicrotasks();

    let tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);

    // Switch user to trigger a second fetch that rejects with TimeoutError
    mocks.account = makeAccount('u-2');
    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);

    timeoutReject.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await flushMicrotasks();

    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const banners = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Retry');
    expect(banners.length).toBe(0);
    // PlatformInlineErrorBanner is a function component element in the tree
    const errorBanners = findElements(
      tree,
      (el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'PlatformInlineErrorBanner',
    );
    expect(errorBanners).toHaveLength(1);
    expect(String(errorBanners[0].props.message)).toContain('timed out');
    expect(errorBanners[0].props.retrying).toBe(false);

    unmountHarness(h);
  });

  it('aborts in-flight fetch on unmount and ignores late settlement', async () => {
    const pending = deferred<PlatformWebSession[]>();
    let capturedSignal: AbortSignal | undefined;
    mocks.fetchPlatformWebSessions.mockImplementationOnce((sig) => {
      capturedSignal = sig;
      return pending.promise;
    });

    const h = createHookHarness();
    const store = makeStore();

    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);
    expect(capturedSignal?.aborted).toBe(false);

    const statesSnapshot = [...h.states];
    unmountHarness(h);
    expect(capturedSignal?.aborted).toBe(true);

    pending.resolve([makeSession('late-after-unmount', true)]);
    await flushMicrotasks();
    expect(h.states).toEqual(statesSnapshot);
  });

  it('aborts in-flight session fetch before applying optimistic single-session revocation', async () => {
    const initial = [makeSession('cur-1111', true), makeSession('old-2222', false)];
    const staleRefresh = deferred<PlatformWebSession[]>();
    const signals: Array<AbortSignal | undefined> = [];

    mocks.fetchPlatformWebSessions
      .mockImplementationOnce((sig) => {
        signals.push(sig);
        return Promise.resolve(initial);
      })
      .mockImplementationOnce((sig) => {
        signals.push(sig);
        return staleRefresh.promise;
      });

    const h = createHookHarness();
    const store = makeStore();

    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);
    await flushMicrotasks();

    let tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    expect(textContent(tree)).toContain('old-2222');

    // Trigger a concurrent refresh via error-free retry simulation: fail then retry or password change
    // Simpler: invoke Retry after an error or trigger password change? Let's test via revoke while a second loadSessions is in flight.
    // Simulate a second loadSessions by triggering a password change that calls loadSessions()
    // Actually we can simulate a second loadSessions directly by temporarily rejecting first? No, we already have sessions rendered.
    // Let's open password form or call revoke while a refresh is started via handleChangePassword?
    // Even cleaner: render with initial sessions, then trigger password submit -> starts staleRefresh, then click Revoke!
    const revokeBtn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Revoke')[0];
    expect(revokeBtn).toBeDefined();

    // Start a refresh by failing password? No, password change succeeds and calls loadSessions().
    // Actually we can just trigger a second fetch by mocking revokePlatformWebSession to start a refresh? No, loadSessions is internal.
    // Wait: clicking "Change password" + submitting calls loadSessions(), OR if sessionsError is present, clicking Retry calls loadSessions().
    // Let's test the exact real user path: initial load fails? No, if initial load succeeded, we have sessions.
    // Let's use the "Revoke others" or "Change password" path, OR test when initial loadSessions is still in-flight during revoke:
    // Actually, let's test the Retry path: first load resolves [cur, old], then second load is started via onRetry? No banner when no error.
    // What about when initial load succeeded, then user switches back? No, that resets sessions.
    // Let's click "Change password", enter passwords, submit -> triggers loadSessions() (staleRefresh), then click Revoke on old-2222!
    const togglePwBtn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Change password')[0];
    (togglePwBtn.props.onClick as () => void)();
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));

    const curInput = findElements(tree, (el) => el.type === 'input' && el.props.name === 'current_password')[0];
    const newInput = findElements(tree, (el) => el.type === 'input' && el.props.name === 'new_password')[0];
    (curInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'old-password-123' } });
    (newInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'new-password-12345' } });
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));

    // Mock global fetch for changePlatformPassword (/v1/auth/password)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ changed: true, revoked: 0 }), { status: 200 })),
    );
    const pwForm = findElements(tree, (el) => el.type === 'form')[0];
    const submitPromise = (pwForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await submitPromise;
    await flushMicrotasks();

    // Now staleRefresh is in-flight (signals[1]) while old-2222 is still rendered
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const activeRevokeBtn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Revoke')[0];
    await (activeRevokeBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();

    // Revoke aborted staleRefresh and removed old-2222 optimistically
    expect(signals[1]?.aborted).toBe(true);
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    expect(textContent(tree)).not.toContain('old-2222');

    // Stale refresh resolves late with old-2222 still included -> must NOT restore old-2222
    staleRefresh.resolve(initial);
    await flushMicrotasks();
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    expect(textContent(tree)).not.toContain('old-2222');

    vi.unstubAllGlobals();
    unmountHarness(h);
  });

  it('guards Sign out button against rapid double-clicks and shows busy label in EN/ZH', async () => {
    mocks.fetchPlatformWebSessions.mockResolvedValue([makeSession('cur-1', true)]);
    const signOutDeferred = deferred<void>();
    mocks.signOut.mockImplementation(() => signOutDeferred.promise);

    const h = createHookHarness();
    const store = makeStore();

    renderWithHarness(h, () => PlatformAccountPanel({ store }));
    flushEffects(h);
    await flushMicrotasks();

    let tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const signOutBtn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Sign out')[0];
    expect(signOutBtn).toBeDefined();
    expect(signOutBtn.props.disabled).toBe(false);

    // Rapid synchronous double-click before re-render
    (signOutBtn.props.onClick as () => void)();
    (signOutBtn.props.onClick as () => void)();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);

    // Re-render while in flight: disabled + busy label (EN)
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const busyBtnEn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Signing out…')[0];
    expect(busyBtnEn).toBeDefined();
    expect(busyBtnEn.props.disabled).toBe(true);

    // Verify ZH busy label as well
    mocks.locale = 'zh';
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const busyBtnZh = findElements(tree, (el) => el.type === 'button' && textContent(el) === '退出中…')[0];
    expect(busyBtnZh).toBeDefined();
    expect(busyBtnZh.props.disabled).toBe(true);

    // Resolve sign-out -> button re-enables
    signOutDeferred.resolve(undefined);
    await flushMicrotasks();
    mocks.locale = 'en';
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    const idleBtn = findElements(tree, (el) => el.type === 'button' && textContent(el) === 'Sign out')[0];
    expect(idleBtn).toBeDefined();
    expect(idleBtn.props.disabled).toBe(false);

    unmountHarness(h);
  });
});

describe('PlatformGatewayShell signOut coalescing and notifyAuthExpired fencing', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    const listeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      location: { pathname: '/', search: '', hash: '' },
      history: { replaceState: vi.fn() },
      localStorage: storage,
      matchMedia: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal('document', {
      documentElement: { lang: 'en', dataset: {}, style: { colorScheme: '' }, classList: { toggle: vi.fn() } },
      title: '',
      querySelector: vi.fn(() => null),
    });
    mocks.fetchPlatformAccount.mockReset().mockResolvedValue(makeAccount('u-1'));
    mocks.performPlatformSignOut.mockReset().mockResolvedValue(undefined);
    mocks.recheckPlatformAuthSession.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mountSignedInShell() {
    const h = createHookHarness();
    renderWithHarness(h, () => PlatformGatewayShell({ children: null }));
    flushEffects(h);
    await flushMicrotasks();
    const tree = renderWithHarness(h, () => PlatformGatewayShell({ children: null }));
    flushEffects(h);
    const providerVal = (tree as ReactElement<{ value: { signOut: () => Promise<void>; notifyAuthExpired: () => void } }>).props.value;
    return { h, providerVal };
  }

  it('coalesces concurrent PlatformGatewayShell.signOut calls into a single performPlatformSignOut', async () => {
    const signOutDeferred = deferred<void>();
    mocks.performPlatformSignOut.mockImplementation(() => signOutDeferred.promise);

    const { h, providerVal } = await mountSignedInShell();
    const p1 = providerVal.signOut();
    const p2 = providerVal.signOut();
    expect(mocks.performPlatformSignOut).toHaveBeenCalledTimes(1);

    // Calling notifyAuthExpired while signOut is active is skipped
    providerVal.notifyAuthExpired();
    expect(mocks.recheckPlatformAuthSession).not.toHaveBeenCalled();

    signOutDeferred.resolve(undefined);
    await Promise.all([p1, p2]);
    unmountHarness(h);
  });

  it('prevents an in-flight notifyAuthExpired check from setting expired notice after manual sign-out', async () => {
    const recheckDeferred = deferred<boolean>();
    mocks.recheckPlatformAuthSession.mockImplementation(() => recheckDeferred.promise);

    const { h, providerVal } = await mountSignedInShell();

    // Start notifyAuthExpired before manual sign-out
    providerVal.notifyAuthExpired();
    expect(mocks.recheckPlatformAuthSession).toHaveBeenCalledTimes(1);

    // User manually signs out while recheck is still pending
    await providerVal.signOut();
    let tree = renderWithHarness(h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(tree.type).toBe(AccountGateView);
    expect(tree.props.notice).toBeUndefined();

    // In-flight recheck resolves true (expired) -> must be dropped by authGenRef
    recheckDeferred.resolve(true);
    await flushMicrotasks();

    tree = renderWithHarness(h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(tree.type).toBe(AccountGateView);
    expect(tree.props.notice).toBeUndefined();

    unmountHarness(h);
  });

  it('prevents a pre-login notifyAuthExpired check from clearing a freshly authenticated session', async () => {
    const recheckDeferred = deferred<boolean>();
    mocks.recheckPlatformAuthSession.mockImplementation(() => recheckDeferred.promise);
    mocks.fetchPlatformAccount.mockResolvedValue(makeAccount('u-1'));
    const signedIn = await mountSignedInShell();

    signedIn.providerVal.notifyAuthExpired();
    expect(mocks.recheckPlatformAuthSession).toHaveBeenCalledTimes(1);

    // Sign out to reach AccountGateView
    await signedIn.providerVal.signOut();
    const gateTree = renderWithHarness(signedIn.h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(gateTree.type).toBe(AccountGateView);

    // Fresh login via onAuthenticated while pre-login recheck is still pending
    (gateTree.props.onAuthenticated as (acc: PlatformAccountView) => void)(makeAccount('u-2'));
    let authedTree = renderWithHarness(signedIn.h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(authedTree.type).not.toBe(AccountGateView);

    // Pre-login recheck resolves true -> must NOT clear u-2 or set expired notice
    recheckDeferred.resolve(true);
    await flushMicrotasks();

    authedTree = renderWithHarness(signedIn.h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(authedTree.type).not.toBe(AccountGateView);

    unmountHarness(signedIn.h);
  });

  it('still shows expired notice on genuine 401 expiry when no sign-out or fresh login occurred', async () => {
    mocks.recheckPlatformAuthSession.mockResolvedValue(true);

    const { h, providerVal } = await mountSignedInShell();
    providerVal.notifyAuthExpired();
    await flushMicrotasks();

    const tree = renderWithHarness(h, () => PlatformGatewayShell({ children: null })) as ReactElement<Record<string, unknown>>;
    expect(tree.type).toBe(AccountGateView);
    expect(String(tree.props.notice)).toMatch(/expired|已过期/);

    unmountHarness(h);
  });
});
