/**
 * Behavioral regression tests for synchronous platform-gateway cold-start defaults
 * in `useProductStore` and downstream endpoint/deep-link stability (`gateway-cold-start-defaults.test.ts`).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = {
  deps?: unknown[];
  cleanup?: (() => void) | void;
};

type PendingEffect = {
  index: number;
  create: () => void | (() => void);
  deps?: unknown[];
};

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<EffectEntry | undefined>;
  pendingLayoutEffects: PendingEffect[];
  pendingPassiveEffects: PendingEffect[];
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingLayoutEffects: [],
    pendingPassiveEffects: [],
  };
}

function flushQueue(h: HookHarness, queue: PendingEffect[]) {
  const items = queue.splice(0, queue.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      const cleanup = item.create();
      h.effects[item.index] = { deps: item.deps, cleanup };
    }
  }
}

function renderHook<T>(h: HookHarness, fn: () => T): T {
  h.cursor = 0;
  h.pendingLayoutEffects = [];
  h.pendingPassiveEffects = [];
  activeHarness = h;
  let value: T;
  try {
    value = fn();
  } finally {
    activeHarness = null;
  }
  flushQueue(h, h.pendingLayoutEffects);
  flushQueue(h, h.pendingPassiveEffects);
  return value;
}

function cleanupHarness(h: HookHarness) {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingPassiveEffects.length = 0;
}

const { mockGatewayBuild, mockGatewayState } = vi.hoisted(() => ({
  mockGatewayBuild: { value: true },
  mockGatewayState: {
    enabled: true,
    account: {
      user: { user_id: 'user-alpha' },
      workspace: { workspace_owner_id: 'ws-alpha' },
    } as { user: { user_id: string }; workspace?: { workspace_owner_id: string } } | null,
  },
}));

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
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingLayoutEffects.push({ index: idx, create, deps });
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingPassiveEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    isPlatformGatewayBuild: () => mockGatewayBuild.value,
    usePlatformGateway: () => ({
      enabled: mockGatewayState.enabled,
      account: mockGatewayState.account,
      setAccount: vi.fn(),
      refreshAccount: vi.fn(async () => null),
      signOut: vi.fn(async () => {}),
      notifyAuthExpired: vi.fn(),
    }),
  };
});

import { DEFAULT_PRODUCT_SETTINGS, fetchProductBootstrap } from '../src/state/productApiClient';
import { LS_PRODUCT_KEYS } from '../src/state/productAndroidBridge';
import { usePromptSnippets } from '../src/state/promptSnippetsStore';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { resolveInitialProductBootDefaults, useProductStore } from '../src/state/useProductStore';
import {
  changedEndpoint,
  computeAgentHubAccountIdentity,
  computeAgentHubEndpoint,
  useAgentHubEndpoint,
} from '../src/state/useAgentHubEndpoint';
import { useWebPushDeepLink } from '../src/state/useWebPushDeepLink';
import type { RemoteSessionRef } from '../src/lib/remoteDeepLink';

function installFakeWindow(origin: string, search = '') {
  const storage = new Map<string, string>();
  const loc = {
    origin,
    protocol: new URL(origin).protocol,
    hostname: new URL(origin).hostname,
    pathname: '/',
    search,
    hash: '',
    href: `${origin}/${search}`,
  };
  const history = {
    replaceState: vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
      if (typeof url === 'string') {
        const parsed = new URL(url, origin);
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.hash = parsed.hash;
        loc.href = parsed.href;
      }
    }),
  };
  const fakeWindow = {
    location: loc,
    history,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    matchMedia: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }),
  };
  const fakeLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', fakeWindow);
  Object.assign(fakeWindow, { localStorage: fakeLocalStorage });
  vi.stubGlobal('localStorage', fakeLocalStorage);
  vi.stubGlobal('navigator', { onLine: true });
  return { loc, history, storage };
}

describe('gateway cold-start synchronous defaults', () => {
  const harnesses: HookHarness[] = [];

  beforeEach(() => {
    mockGatewayBuild.value = true;
    mockGatewayState.enabled = true;
    mockGatewayState.account = {
      user: { user_id: 'user-alpha' },
      workspace: { workspace_owner_id: 'ws-alpha' },
    };
  });

  afterEach(() => {
    while (harnesses.length) cleanupHarness(harnesses.pop()!);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores local folders and snippets without inheriting server credentials, then clears on sign-out', async () => {
    const { storage } = installFakeWindow('https://gateway.example.invalid');
    storage.set(LS_PRODUCT_KEYS.settings, JSON.stringify({
      upstreamApiKey: 'test-only',
      sessionGroups: [{ id: 'group1', name: 'Work' }],
      promptSnippets: [{ id: 'snippet1', title: 'Review', body: 'Review the draft' }],
    }));
    const boot = await fetchProductBootstrap();
    expect(boot.settings.sessionGroups?.map(group => group.name)).toEqual(['Work']);
    expect(boot.settings.upstreamApiKey).toBe('');
    const harness = createHookHarness();
    harnesses.push(harness);
    expect(renderHook(harness, usePromptSnippets).map(snippet => snippet.title)).toEqual(['Review']);
    clearPlatformTenantCaches();
    expect(renderHook(harness, usePromptSnippets)).toEqual([]);
    expect((await fetchProductBootstrap()).settings.sessionGroups).toEqual([]);
  });

  it('synchronously initializes gateway defaults in useProductStore before bootstrap resolves', async () => {
    const origin = 'https://gateway.example.invalid';
    installFakeWindow(origin);

    const defaults = resolveInitialProductBootDefaults();
    expect(defaults).toEqual({
      connectionMode: 'platform-gateway',
      connectionLabel: '云端网关已连接',
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        agentHubBaseUrl: origin,
        hasAgentHubAuth: true,
      },
    });

    const h = createHookHarness();
    harnesses.push(h);
    const store = renderHook(h, () => useProductStore());

    // Synchronously available on initial render before async refreshBootstrap resolves
    expect(store.connectionMode).toBe('platform-gateway');
    expect(store.connectionLabel).toBe('云端网关已连接');
    expect(store.settings.agentHubBaseUrl).toBe(origin);
    expect(store.settings.hasAgentHubAuth).toBe(true);

    // Must match fetchProductBootstrap() settings shape so account identity hash is identical
    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe(store.connectionMode);
    expect(boot.connectionLabel).toBe(store.connectionLabel);
    expect(boot.settings).toEqual(store.settings);

    const tenant = { enabled: true, userId: 'user-alpha', workspaceOwnerId: 'ws-alpha' };
    expect(computeAgentHubAccountIdentity(store.settings, tenant)).toBe(
      computeAgentHubAccountIdentity(boot.settings, tenant),
    );
  });

  it('keeps endpointKey stable across gateway bootstrap without triggering resetConnection', async () => {
    const origin = 'https://gateway.example.invalid';
    installFakeWindow(origin);

    const initialSettings = resolveInitialProductBootDefaults().settings;
    const boot = await fetchProductBootstrap();
    const onEndpointChange = vi.fn();

    const h = createHookHarness();
    harnesses.push(h);

    const first = renderHook(h, () => useAgentHubEndpoint(initialSettings, onEndpointChange));
    expect(first.endpointKey).toBe('0');
    expect(onEndpointChange).not.toHaveBeenCalled();

    const afterBoot = renderHook(h, () => useAgentHubEndpoint(boot.settings, onEndpointChange));
    expect(afterBoot.endpointKey).toBe('0');
    expect(onEndpointChange).not.toHaveBeenCalled();

    const tenant = { enabled: true, userId: 'user-alpha', workspaceOwnerId: 'ws-alpha' };
    expect(
      changedEndpoint(
        computeAgentHubEndpoint(initialSettings, tenant),
        computeAgentHubEndpoint(boot.settings, tenant),
      ),
    ).toBe(false);
  });

  it('preserves cold-start ?runner=...&session=... deep links across gateway bootstrap', async () => {
    const origin = 'https://gateway.example.invalid';
    const { loc } = installFakeWindow(origin, '?runner=runner-alpha-1&session=sess-alpha-1');

    const initialSettings = resolveInitialProductBootDefaults().settings;
    const boot = await fetchProductBootstrap();

    let activeTarget: RemoteSessionRef | null = null;
    const resetConnection = vi.fn(() => {
      activeTarget = null;
    });

    const endpointHarness = createHookHarness();
    const deepLinkHarness = createHookHarness();
    harnesses.push(endpointHarness, deepLinkHarness);

    const sessions: RemoteSessionRef[] = [
      { runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-1' },
    ];

    const renderDeepLink = (synced: boolean) =>
      renderHook(deepLinkHarness, () =>
        useWebPushDeepLink({
          connectionMode: 'platform-gateway',
          primaryStage: 'local',
          activeTarget,
          configured: true,
          fromCache: false,
          lastSyncedAt: synced ? Date.now() : null,
          sessions,
          onOpenRemoteSession: (runnerId, hubSessionId) => {
            activeTarget = { runnerId, hubSessionId };
          },
          onClearRemoteTarget: () => {
            activeTarget = null;
          },
          onCloseSettings: () => {},
        }),
      );

    // 1. Mount before bootstrap completes
    const ep1 = renderHook(endpointHarness, () => useAgentHubEndpoint(initialSettings, resetConnection));
    renderDeepLink(false);
    expect(ep1.endpointKey).toBe('0');

    // 2. Remote snapshot arrives and resolves the deep link
    renderDeepLink(true);
    expect(activeTarget).toEqual({ runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-1' });
    renderDeepLink(true);
    expect(loc.search).toBe('?runner=runner-alpha-1&session=sess-alpha-1');

    // 3. Product bootstrap completes — must NOT increment endpointKey, resetConnection, or wipe query params
    const ep2 = renderHook(endpointHarness, () => useAgentHubEndpoint(boot.settings, resetConnection));
    expect(ep2.endpointKey).toBe('0');
    expect(resetConnection).not.toHaveBeenCalled();

    renderDeepLink(true);
    expect(activeTarget).toEqual({ runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-1' });
    expect(loc.search).toBe('?runner=runner-alpha-1&session=sess-alpha-1');
  });

  it('still triggers endpointKey increment and resetConnection on workspace switch, user switch, and sign-out', () => {
    const origin = 'https://gateway.example.invalid';
    installFakeWindow(origin);

    const settings = resolveInitialProductBootDefaults().settings;
    const onEndpointChange = vi.fn();
    const h = createHookHarness();
    harnesses.push(h);

    const r0 = renderHook(h, () => useAgentHubEndpoint(settings, onEndpointChange));
    expect(r0.endpointKey).toBe('0');
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Switch workspaceOwnerId
    mockGatewayState.account = {
      user: { user_id: 'user-alpha' },
      workspace: { workspace_owner_id: 'ws-beta' },
    };
    const r1 = renderHook(h, () => useAgentHubEndpoint(settings, onEndpointChange));
    expect(r1.endpointKey).toBe('1');
    expect(onEndpointChange).toHaveBeenCalledTimes(1);

    // Switch userId
    mockGatewayState.account = {
      user: { user_id: 'user-gamma' },
      workspace: { workspace_owner_id: 'ws-beta' },
    };
    const r2 = renderHook(h, () => useAgentHubEndpoint(settings, onEndpointChange));
    expect(r2.endpointKey).toBe('2');
    expect(onEndpointChange).toHaveBeenCalledTimes(2);

    // Sign out
    mockGatewayState.account = null;
    const r3 = renderHook(h, () => useAgentHubEndpoint(settings, onEndpointChange));
    expect(r3.endpointKey).toBe('3');
    expect(onEndpointChange).toHaveBeenCalledTimes(3);
  });

  it('preserves browser-local defaults and keeps endpointKey stable across initial undefined -> hash hydration in non-gateway builds', () => {
    mockGatewayBuild.value = false;
    mockGatewayState.enabled = false;
    mockGatewayState.account = null;
    installFakeWindow('http://127.0.0.1:4390');

    const defaults = resolveInitialProductBootDefaults();
    expect(defaults).toEqual({
      connectionMode: 'browser-local',
      connectionLabel: '正在连接服务…',
      settings: DEFAULT_PRODUCT_SETTINGS,
    });

    const storeHarness = createHookHarness();
    harnesses.push(storeHarness);
    const store = renderHook(storeHarness, () => useProductStore());
    expect(store.connectionMode).toBe('browser-local');
    expect(store.connectionLabel).toBe('正在连接服务…');
    expect(store.settings.agentHubBaseUrl).toBeUndefined();
    expect(store.settings.hasAgentHubAuth).toBeUndefined();

    // Non-gateway initial undefined -> configured account hash hydration keeps endpointKey stable while hydrating draftScope
    const onEndpointChange = vi.fn();
    const epHarness = createHookHarness();
    harnesses.push(epHarness);

    const beforeHydration = renderHook(epHarness, () => useAgentHubEndpoint(store.settings, onEndpointChange));
    expect(beforeHydration.endpointKey).toBe('0');
    expect(computeAgentHubAccountIdentity(store.settings, { enabled: false })).toBeUndefined();

    const afterHydration = renderHook(epHarness, () =>
      useAgentHubEndpoint(
        { ...store.settings, agentHubBaseUrl: 'https://hub.example.invalid', hasAgentHubAuth: true },
        onEndpointChange,
      ),
    );
    expect(afterHydration.endpointKey).toBe('0');
    expect(afterHydration.draftScope.account).toBeTruthy();
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Post-hydration logout still triggers endpointKey increment and reset
    const afterLogout = renderHook(epHarness, () => useAgentHubEndpoint(store.settings, onEndpointChange));
    expect(afterLogout.endpointKey).toBe('1');
    expect(onEndpointChange).toHaveBeenCalledTimes(1);
  });
});
