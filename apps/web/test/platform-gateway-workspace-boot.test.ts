/**
 * Behavioral Regression Tests for Gateway Boot Error Isolation, Online Recovery,
 * and Workspace Switch Concurrency & Error Handling (`platform-gateway-workspace-boot.test.ts`).
 * Author: Tanner
 */
import type { Context, ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  contexts: Map<unknown, unknown>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(contexts?: Array<[unknown, unknown]>): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    contexts: new Map(contexts ?? []),
  };
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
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
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      const idx = h.cursor++;
      return `:r${idx}:`;
    },
    useContext<T>(ctx: Context<T>): T {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      if (h.contexts.has(ctx)) return h.contexts.get(ctx) as T;
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import {
  PlatformAccountError,
  PlatformGatewayContext,
  type PlatformAccountView,
  type PlatformGatewayContextValue,
} from '../src/lib/platformGateway';
import { AccountGateView, PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { PlatformAccountPanel, PlatformInlineErrorBanner } from '../src/components/PlatformAccountPanel';
import type { OsmatProductStore } from '../src/types/product';

function renderWithHarness<P>(
  Component: (props: P) => ReactElement | null,
  props: P,
  harness: HookHarness,
): ReactElement | null {
  harness.cursor = 0;
  harness.pendingEffects = [];
  activeHarness = harness;
  let tree: ReactElement | null;
  try {
    tree = Component(props);
  } finally {
    activeHarness = null;
  }
  for (const eff of harness.pendingEffects) {
    const prev = harness.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      harness.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  return tree;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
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
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAccount(activeOwnerId = 'ws-a'): PlatformAccountView {
  const workspaces = [
    { workspace_owner_id: 'ws-a', name: 'Workspace A', role: 'owner', current: activeOwnerId === 'ws-a' },
    { workspace_owner_id: 'ws-b', name: 'Workspace B', role: 'member', current: activeOwnerId === 'ws-b' },
    { workspace_owner_id: 'ws-c', name: 'Workspace C', role: 'member', current: activeOwnerId === 'ws-c' },
  ];
  const current = workspaces.find((w) => w.current) ?? workspaces[0]!;
  return {
    user: {
      user_id: 'u1',
      email: 'tanner@example.invalid',
      display_name: 'Tanner',
      status: 'active',
      created_at: '2026-12-23T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: { max_devices: 5, max_concurrent_tasks: 5, history_days: 90, remote_tasks: true, team_members: 5 },
    workspace: { workspace_owner_id: current.workspace_owner_id, name: current.name, role: current.role },
    workspaces,
  };
}

function stubBrowserWindow(pathname = '/') {
  const listeners = new Map<string, Set<EventListener>>();
  const storage = new Map<string, string>([['osmat.locale', 'en']]);
  const fakeWindow = {
    location: { pathname, search: '', hash: '', origin: 'http://127.0.0.1:4173', protocol: 'http:' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      key: (idx: number) => Array.from(storage.keys())[idx] ?? null,
      get length() { return storage.size; },
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (evt: Event) => {
      for (const fn of Array.from(listeners.get(evt.type) ?? [])) {
        fn(evt);
      }
      return true;
    },
  };
  const fakeDocument = {
    title: '',
    documentElement: {
      lang: 'en',
      dataset: {} as Record<string, string>,
      style: { colorScheme: '' },
      setAttribute: () => {},
      removeAttribute: () => {},
    },
    querySelector: () => null,
  };
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('localStorage', fakeWindow.localStorage);
  vi.stubGlobal('document', fakeDocument);
  return { fakeWindow, listeners };
}

describe('PlatformGatewayShell boot error isolation and online recovery', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps context refreshAccount failures out of bootError so signOut renders AccountGateView cleanly', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    stubBrowserWindow('/');

    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/logout')) return Promise.resolve(jsonResponse({ ok: true }));
      if (url.endsWith('/v1/auth/me')) {
        if (fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/auth/me')).length === 1) {
          return Promise.resolve(jsonResponse(makeAccount('ws-a')));
        }
        return Promise.resolve(jsonResponse({ error: 'gateway_unreachable' }, 502));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    await flushMicrotasks();

    const signedInTree = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(signedInTree?.type).toBe(PlatformGatewayContext.Provider);
    const ctx = (signedInTree?.props as { value: PlatformGatewayContextValue }).value;
    expect(ctx.account?.workspace?.workspace_owner_id).toBe('ws-a');

    await expect(ctx.refreshAccount()).rejects.toBeInstanceOf(PlatformAccountError);

    const afterRefreshFailure = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(afterRefreshFailure?.type).toBe(PlatformGatewayContext.Provider);

    await ctx.signOut();
    const afterSignOut = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(afterSignOut?.type).toBe(AccountGateView);
    expect(textContent(afterSignOut)).not.toContain('Unable to reach Osmat Gateway');

    unmountHarness(harness);
  });

  it('clears bootError on notifyAuthExpired and AccountGateView onAuthenticated', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    stubBrowserWindow('/');

    let meCall = 0;
    const fetchMock = vi.fn<typeof fetch>(() => {
      meCall += 1;
      if (meCall === 1) return Promise.resolve(jsonResponse(makeAccount('ws-a')));
      if (meCall === 2) return Promise.resolve(jsonResponse({ error: 'gateway_unreachable' }, 502));
      return Promise.resolve(jsonResponse({ error: 'unauthorized' }, 401));
    });
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    await flushMicrotasks();

    const signedInTree = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    const ctx = (signedInTree?.props as { value: PlatformGatewayContextValue }).value;

    await expect(ctx.refreshAccount()).rejects.toBeInstanceOf(PlatformAccountError);

    ctx.notifyAuthExpired();
    await flushMicrotasks();

    const afterExpired = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(afterExpired?.type).toBe(AccountGateView);
    expect((afterExpired?.props as { notice?: string }).notice).toContain('登录状态已过期');

    const onAuthenticated = (afterExpired?.props as { onAuthenticated: (acc: PlatformAccountView) => void }).onAuthenticated;
    onAuthenticated(makeAccount('ws-b'));

    const afterReAuth = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(afterReAuth?.type).toBe(PlatformGatewayContext.Provider);
    const nextCtx = (afterReAuth?.props as { value: PlatformGatewayContextValue }).value;
    expect(nextCtx.account?.workspace?.workspace_owner_id).toBe('ws-b');

    unmountHarness(harness);
  });

  it('auto-retries boot /v1/auth/me when window online fires on the gateway error card and removes listener on recovery', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const { fakeWindow, listeners } = stubBrowserWindow('/');

    let meCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(() => {
      meCalls += 1;
      if (meCalls === 1) return Promise.resolve(jsonResponse({ error: 'gateway_unreachable' }, 502));
      return Promise.resolve(jsonResponse(makeAccount('ws-a')));
    });
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    await flushMicrotasks();

    const errorTree = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(textContent(errorTree)).toContain('暂时无法连接 Osmat 网关');
    expect(listeners.get('online')?.size).toBe(1);

    fakeWindow.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(meCalls).toBe(2);
    const recoveredTree = renderWithHarness(PlatformGatewayShell, { children: null }, harness);
    expect(recoveredTree?.type).toBe(PlatformGatewayContext.Provider);
    expect(listeners.get('online')?.size ?? 0).toBe(0);

    unmountHarness(harness);
  });
});

describe('PlatformAccountPanel workspace switching guards and error banner', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeStore() {
    const toasts: string[] = [];
    const store = { pushToast: vi.fn((msg: string) => { toasts.push(msg); }) } as unknown as OsmatProductStore;
    return { store, toasts };
  }

  it('surfaces inline error banner with retry instead of false Workspace switched toast when refreshAccount throws 502', async () => {
    stubBrowserWindow('/');

    let switchPosts = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/sessions')) return Promise.resolve(jsonResponse({ sessions: [] }));
      if (url.endsWith('/v1/team/workspace') && init?.method === 'POST') {
        switchPosts += 1;
        return Promise.resolve(jsonResponse({ switched: true, workspaces: makeAccount('ws-b').workspaces }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    let refreshAttempts = 0;
    const refreshAccount = vi.fn(async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) throw new PlatformAccountError(502, 'http_502');
      return makeAccount('ws-b');
    });
    const onWorkspaceSwitched = vi.fn();
    const { store, toasts } = makeStore();

    const gatewayCtx: PlatformGatewayContextValue = {
      enabled: true,
      account: makeAccount('ws-a'),
      setAccount: vi.fn(),
      refreshAccount,
      signOut: vi.fn(async () => {}),
      notifyAuthExpired: vi.fn(),
    };

    const harness = createHookHarness([[PlatformGatewayContext, gatewayCtx]]);
    const initialTree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    await flushMicrotasks();

    const switchButtons = findElements(initialTree, (el) => el.type === 'button' && textContent(el) === '切换');
    expect(switchButtons).toHaveLength(2);

    (switchButtons[0]!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(switchPosts).toBe(1);
    expect(refreshAttempts).toBe(1);
    expect(onWorkspaceSwitched).not.toHaveBeenCalled();
    expect(toasts.some((t) => t.includes('Workspace switched') || t.includes('已切换工作区'))).toBe(false);
    expect(toasts.length).toBeGreaterThan(0);

    const errorTree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    const banners = findElements(errorTree, (el) => el.type === PlatformInlineErrorBanner);
    expect(banners).toHaveLength(1);

    (banners[0]!.props.onRetry as () => void)();
    await flushMicrotasks();

    expect(switchPosts).toBe(1);
    expect(refreshAttempts).toBe(2);
    expect(onWorkspaceSwitched).toHaveBeenCalledTimes(1);
    expect(toasts.some((t) => t.includes('已切换工作区'))).toBe(true);

    const recoveredTree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    expect(findElements(recoveredTree, (el) => el.type === PlatformInlineErrorBanner)).toHaveLength(0);

    unmountHarness(harness);
  });

  it('stops without Workspace switched toast or callback when refreshAccount returns null (401)', async () => {
    stubBrowserWindow('/');

    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/sessions')) return Promise.resolve(jsonResponse({ sessions: [] }));
      if (url.endsWith('/v1/team/workspace')) {
        return Promise.resolve(jsonResponse({ switched: true, workspaces: makeAccount('ws-b').workspaces }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    const onWorkspaceSwitched = vi.fn();
    const { store, toasts } = makeStore();
    const gatewayCtx: PlatformGatewayContextValue = {
      enabled: true,
      account: makeAccount('ws-a'),
      setAccount: vi.fn(),
      refreshAccount: vi.fn(async () => null),
      signOut: vi.fn(async () => {}),
      notifyAuthExpired: vi.fn(),
    };

    const harness = createHookHarness([[PlatformGatewayContext, gatewayCtx]]);
    const tree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    await flushMicrotasks();

    const switchButtons = findElements(tree, (el) => el.type === 'button' && textContent(el) === '切换');
    (switchButtons[0]!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(onWorkspaceSwitched).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);

    unmountHarness(harness);
  });

  it('disables all workspace Switch buttons while a workspace switch is in flight and ignores concurrent clicks', async () => {
    stubBrowserWindow('/');

    let resolveSwitch!: (res: Response) => void;
    let switchPosts = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/sessions')) return Promise.resolve(jsonResponse({ sessions: [] }));
      if (url.endsWith('/v1/team/workspace') && init?.method === 'POST') {
        switchPosts += 1;
        return new Promise<Response>((resolve) => { resolveSwitch = resolve; });
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    const onWorkspaceSwitched = vi.fn();
    const { store } = makeStore();
    const gatewayCtx: PlatformGatewayContextValue = {
      enabled: true,
      account: makeAccount('ws-a'),
      setAccount: vi.fn(),
      refreshAccount: vi.fn(async () => makeAccount('ws-b')),
      signOut: vi.fn(async () => {}),
      notifyAuthExpired: vi.fn(),
    };

    const harness = createHookHarness([[PlatformGatewayContext, gatewayCtx]]);
    const tree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    await flushMicrotasks();

    const initialButtons = findElements(tree, (el) => el.type === 'button' && textContent(el) === '切换');
    expect(initialButtons).toHaveLength(2);
    expect(initialButtons.every((b) => b.props.disabled === false)).toBe(true);

    (initialButtons[0]!.props.onClick as () => void)();

    const busyTree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    const busyButtons = findElements(busyTree, (el) => el.type === 'button' && textContent(el) === '切换');
    expect(busyButtons).toHaveLength(2);
    expect(busyButtons.every((b) => b.props.disabled === true)).toBe(true);

    (busyButtons[1]!.props.onClick as () => void)();
    expect(switchPosts).toBe(1);

    resolveSwitch(jsonResponse({ switched: true, workspaces: makeAccount('ws-b').workspaces }));
    await flushMicrotasks();

    const settledTree = renderWithHarness(PlatformAccountPanel, { store, onWorkspaceSwitched }, harness);
    const settledButtons = findElements(settledTree, (el) => el.type === 'button' && textContent(el) === '切换');
    expect(settledButtons.every((b) => b.props.disabled === false)).toBe(true);
    expect(onWorkspaceSwitched).toHaveBeenCalledTimes(1);

    unmountHarness(harness);
  });
});
