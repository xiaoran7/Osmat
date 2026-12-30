/**
 * Regression Tests for Cross-Account Web Push Teardown, Service Worker Owner Guard,
 * and Tenant Storage / SessionReadProvider Reset (`platform-push-isolation-sw-guard.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => ({
  states: [] as unknown[],
  stateIdx: 0,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  memos: [] as Array<{ deps?: unknown[]; value: unknown }>,
  memoIdx: 0,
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
    Provider: ({ value, children }: { value?: unknown; children?: unknown }) => ({ value, children }),
  }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useMemo: <T>(fn: () => T, deps?: unknown[]): T => {
    const idx = hookHarness.memoIdx++;
    const prev = hookHarness.memos[idx];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      const value = fn();
      hookHarness.memos[idx] = { deps, value };
      return value;
    }
    return prev.value as T;
  },
  useState: (init: unknown) => {
    const idx = hookHarness.stateIdx++;
    if (!(idx in hookHarness.states)) {
      hookHarness.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
    }
    const setState = (next: unknown) => {
      const prev = hookHarness.states[idx];
      const val = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, val)) {
        hookHarness.states[idx] = val;
        hookHarness.rerender();
      }
    };
    return [hookHarness.states[idx], setState];
  },
  useRef: (init: unknown) => {
    const idx = hookHarness.refIdx++;
    if (!hookHarness.refs[idx]) hookHarness.refs[idx] = { current: init };
    return hookHarness.refs[idx];
  },
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookHarness.effIdx++;
    const prev = hookHarness.effects[idx];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      prev?.cleanup?.();
      const cleanup = fn();
      hookHarness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  },
}));

import {
  PLATFORM_PUSH_OWNER_CACHE_KEY,
  PLATFORM_PUSH_OWNER_STORAGE_KEY,
  PLATFORM_PUSH_ROTATION_HANDOFF_CACHE,
  PLATFORM_PUSH_ROTATION_HANDOFF_KEY,
  disablePlatformWebPush,
  enablePlatformWebPush,
  inspectPlatformWebPush,
  teardownForeignPlatformWebPush,
} from '../src/lib/platformPush';
import {
  applyFetchedPlatformAccount,
  usePlatformTenantScope,
} from '../src/lib/platformAccountScope';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import type { PlatformAccountView } from '../src/lib/platformGateway';
import { SessionReadProvider } from '../src/state/sessionReadState';
import type { OsmatProductStore } from '../src/types/product';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const VAPID_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg';

function resetHookHarness() {
  for (const eff of hookHarness.effects) eff.cleanup?.();
  hookHarness.effects.length = 0;
  hookHarness.states.length = 0;
  hookHarness.refs.length = 0;
  hookHarness.memos.length = 0;
  hookHarness.stateIdx = 0;
  hookHarness.refIdx = 0;
  hookHarness.memoIdx = 0;
  hookHarness.effIdx = 0;
  hookHarness.rerender = () => {};
}

function beginRender() {
  hookHarness.stateIdx = 0;
  hookHarness.refIdx = 0;
  hookHarness.memoIdx = 0;
  hookHarness.effIdx = 0;
}

function decodeBase64Url(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? (map.get(key) ?? null) : null; },
    key(index: number) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

function createMemoryCacheStorage() {
  const buckets = new Map<string, Map<string, string>>();
  const open = vi.fn(async (name: string) => {
    let entries = buckets.get(name);
    if (!entries) {
      entries = new Map<string, string>();
      buckets.set(name, entries);
    }
    return {
      match: vi.fn(async (key: string) => {
        const raw = entries!.get(key);
        return raw === undefined ? undefined : new Response(raw, { headers: { 'content-type': 'application/json' } });
      }),
      put: vi.fn(async (key: string, res: Response) => {
        entries!.set(key, await res.text());
      }),
      delete: vi.fn(async (key: string) => entries!.delete(key)),
    };
  });
  return {
    cacheStorage: { open } as unknown as CacheStorage,
    readEntry: (key: string, cacheName = PLATFORM_PUSH_ROTATION_HANDOFF_CACHE) => {
      const raw = buckets.get(cacheName)?.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    writeEntry: (key: string, value: unknown, cacheName = PLATFORM_PUSH_ROTATION_HANDOFF_CACHE) => {
      let entries = buckets.get(cacheName);
      if (!entries) {
        entries = new Map<string, string>();
        buckets.set(cacheName, entries);
      }
      entries.set(key, JSON.stringify(value));
    },
  };
}

interface MockSub {
  endpoint: string;
  options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | null };
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeAccount(userId: string, workspaceOwnerId = `ws-${userId}`): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: userId,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 5,
      history_days: 30,
      remote_tasks: true,
      team_members: 1,
    },
    workspace: {
      workspace_owner_id: workspaceOwnerId,
      name: workspaceOwnerId,
      role: 'owner',
      current: true,
    },
  } as PlatformAccountView;
}

function setupBrowserPushEnv() {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const caches = createMemoryCacheStorage();
  let activeSub: MockSub | null = null;
  let counter = 0;

  const makeSub = (endpoint: string, keyBytes: Uint8Array<ArrayBuffer> | null = decodeBase64Url(VAPID_KEY)): MockSub => {
    const sub: MockSub = {
      endpoint,
      options: {
        userVisibleOnly: true,
        applicationServerKey: keyBytes ? keyBytes.buffer.slice(0) : null,
      },
      toJSON: () => ({
        endpoint,
        keys: { p256dh: `p256dh-${endpoint}`, auth: `auth-${endpoint}` },
      }),
      unsubscribe: vi.fn(async () => {
        if (activeSub === sub) activeSub = null;
        return true;
      }),
    };
    return sub;
  };

  const subscribe = vi.fn(async () => {
    counter += 1;
    activeSub = makeSub(`https://push.example/sub/fresh-${counter}`);
    return activeSub;
  });

  const registration = {
    pushManager: {
      getSubscription: vi.fn(async () => activeSub),
      subscribe,
    },
  };

  vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
  const notificationMock = {
    permission: 'granted' as NotificationPermission,
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('caches', caches.cacheStorage);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    localStorage,
    sessionStorage,
    caches: caches.cacheStorage,
    PushManager: function PushManager() {},
    Notification: notificationMock,
  }));
  vi.stubGlobal('Notification', notificationMock);
  vi.stubGlobal('navigator', {
    serviceWorker: {
      getRegistration: vi.fn(async () => registration),
      register: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
    },
  });

  return {
    localStorage,
    sessionStorage,
    caches,
    makeSub,
    subscribe,
    getActiveSub: () => activeSub,
    setActiveSub: (sub: MockSub | null) => { activeSub = sub; },
  };
}

function loadSwWithGuard(options: {
  caches?: CacheStorage;
  activeSub?: MockSub | null;
  fetchImpl?: ReturnType<typeof vi.fn>;
}) {
  const swPath = resolve(process.cwd(), 'apps/web/public/sw.js');
  const source = readFileSync(swPath, 'utf8');
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const showNotification = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => [] as Array<Record<string, unknown>>);
  let activeSub = options.activeSub ?? null;
  const getSubscription = vi.fn(async () => activeSub);
  const fetchMock = options.fetchImpl ?? vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  const selfObj = {
    location: { origin: 'https://gateway.osmat.example' },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll, openWindow: vi.fn(async () => null) },
    registration: {
      showNotification,
      pushManager: {
        getSubscription,
        subscribe: vi.fn(async () => activeSub),
      },
    },
    ...(options.caches ? { caches: options.caches } : {}),
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  vm.runInNewContext(source, {
    self: selfObj,
    URL,
    URLSearchParams,
    Uint8Array,
    atob,
    fetch: fetchMock,
    ...(options.caches ? { caches: options.caches, Response } : {}),
  });

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const handler = listeners.get(type)?.[0];
    expect(handler).toBeDefined();
    let pending: Promise<unknown> | undefined;
    handler!({
      ...event,
      waitUntil: (promise: Promise<unknown>) => {
        pending = promise;
      },
    });
    await pending;
  };

  return {
    showNotification,
    getSubscription,
    setActiveSub: (sub: MockSub | null) => { activeSub = sub; },
    dispatchPush: (payload: Record<string, unknown>) =>
      dispatch('push', { data: { json: () => payload } }),
    dispatchSubscriptionChange: (ev: Record<string, unknown>) =>
      dispatch('pushsubscriptionchange', ev),
  };
}

describe('cross-account push teardown, SW owner guard, and tenant cache cleanup', () => {
  afterEach(() => {
    resetHookHarness();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('tears down foreign push subscription on direct account switch without DELETE /v1/push/subscriptions', async () => {
    const env = setupBrowserPushEnv();
    const userASub = env.makeSub('https://push.example/sub/user-a');
    env.setActiveSub(userASub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: userASub.endpoint }),
    );
    env.caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: userASub.endpoint });
    env.caches.writeEntry(PLATFORM_PUSH_ROTATION_HANDOFF_KEY, {
      oldEndpoint: 'https://push.example/sub/old',
      endpoint: userASub.endpoint,
      rotatedAt: Date.now(),
    });

    const fetchMock = vi.fn(async () => {
      throw new Error('must not issue DELETE /v1/push/subscriptions under new account cookie');
    });
    vi.stubGlobal('fetch', fetchMock);

    applyFetchedPlatformAccount(makeAccount('user-b'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(userASub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    expect(env.caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toBeNull();
    expect(env.caches.readEntry(PLATFORM_PUSH_ROTATION_HANDOFF_KEY)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves Web Push on same-user workspace switch in usePlatformTenantScope and tears down on user_id switch', async () => {
    const env = setupBrowserPushEnv();
    const userASub = env.makeSub('https://push.example/sub/user-a');
    env.setActiveSub(userASub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: userASub.endpoint }),
    );
    env.caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: userASub.endpoint });
    env.localStorage.setItem('osmat:session-read:abc123', '[["s1",{"at":1,"unread":true,"running":false}]]');
    env.localStorage.setItem('osmat.v25.scroll-positions', '{"s1":120}');
    env.localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh"}');

    const fetchMock = vi.fn(async () => {
      throw new Error('must not issue server DELETE during tenant scope switch');
    });
    vi.stubGlobal('fetch', fetchMock);

    beginRender();
    const { applyAccountScope } = usePlatformTenantScope();
    applyAccountScope(makeAccount('user-a', 'ws-1'));

    // Same-user workspace switch: clears tenant storage, preserves User A's Web Push
    applyAccountScope(makeAccount('user-a', 'ws-2'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(env.localStorage.getItem('osmat:session-read:abc123')).toBeNull();
    expect(env.localStorage.getItem('osmat.v25.scroll-positions')).toBeNull();
    expect(env.localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh"}');
    expect(userASub.unsubscribe).not.toHaveBeenCalled();
    expect(env.getActiveSub()).toBe(userASub);
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: userASub.endpoint,
    });

    // Different user_id switch: tears down User A's Web Push locally
    applyAccountScope(makeAccount('user-b', 'ws-b'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(userASub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    expect(env.caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mints a fresh PushSubscription endpoint in enablePlatformWebPush instead of reusing another user endpoint', async () => {
    const env = setupBrowserPushEnv();
    const userASub = env.makeSub('https://push.example/sub/user-a');
    env.setActiveSub(userASub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: userASub.endpoint }),
    );
    env.caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: userASub.endpoint });

    const postedEndpoints: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { endpoint: string };
        postedEndpoints.push(body.endpoint);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    // inspectPlatformWebPush remains read-only
    expect(await inspectPlatformWebPush('user-b')).toBe('unsubscribed');
    expect(userASub.unsubscribe).not.toHaveBeenCalled();

    // Enabling as user-b must unsubscribe user-a's subscription and mint a fresh endpoint
    expect(await enablePlatformWebPush('user-b')).toBe('subscribed');
    expect(userASub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    const userBSub = env.getActiveSub();
    expect(userBSub).not.toBeNull();
    expect(userBSub?.endpoint).not.toBe(userASub.endpoint);
    expect(postedEndpoints).toEqual([userBSub?.endpoint]);
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-b',
      endpoint: userBSub?.endpoint,
    });
    expect(env.caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toEqual({
      userId: 'user-b',
      endpoint: userBSub?.endpoint,
    });

    // Also mints fresh endpoint if stored owner endpoint mismatches active browser subscription
    const staleEndpointSub = env.makeSub('https://push.example/sub/orphaned');
    env.setActiveSub(staleEndpointSub);
    expect(await enablePlatformWebPush('user-b')).toBe('subscribed');
    expect(staleEndpointSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(2);
    expect(env.getActiveSub()?.endpoint).not.toBe(staleEndpointSub.endpoint);
  });

  it('always unsubscribes and clears owner storage and SW cache in disablePlatformWebPush even if DELETE fails', async () => {
    const env = setupBrowserPushEnv();
    const sub = env.makeSub('https://push.example/sub/user-a');
    env.setActiveSub(sub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: sub.endpoint }),
    );
    env.caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: sub.endpoint });

    vi.stubGlobal('fetch', vi.fn(() => {
      throw new Error('sync network failure');
    }));

    expect(await disablePlatformWebPush()).toBe('unsubscribed');
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    expect(env.caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toBeNull();
  });

  it('mirrors existing same-user owner to SW cache without unsubscribing in teardownForeignPlatformWebPush', async () => {
    const env = setupBrowserPushEnv();
    const sub = env.makeSub('https://push.example/sub/user-a');
    env.setActiveSub(sub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: sub.endpoint }),
    );

    expect(await teardownForeignPlatformWebPush('user-a')).toBe(false);
    expect(sub.unsubscribe).not.toHaveBeenCalled();
    expect(env.caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toEqual({
      userId: 'user-a',
      endpoint: sub.endpoint,
    });
  });

  it('suppresses push bodies when Cache Storage is unavailable', async () => {
    const endpoint = 'https://push.example/sub/a';
    const worker = loadSwWithGuard({
      activeSub: {
        endpoint,
        options: { userVisibleOnly: true, applicationServerKey: null },
        toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
        unsubscribe: vi.fn(async () => true),
      },
    });
    await worker.dispatchPush({ user_id: 'user-a', body: 'Private update' });
    expect(worker.showNotification).not.toHaveBeenCalled();
  });

  it('requires a live subscription even for legacy pushes with a cached owner', async () => {
    const caches = createMemoryCacheStorage();
    const owner = { userId: 'user-a', endpoint: 'https://push.example/sub/a' };
    caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, owner);
    const worker = loadSwWithGuard({ caches: caches.cacheStorage, activeSub: null });
    await worker.dispatchPush({ body: 'Private update' });
    expect(worker.showNotification).not.toHaveBeenCalled();
    expect(caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toEqual(owner);
  });

  it('guards incoming push notifications in sw.js by active owner and self-cleans stale subscriptions', async () => {
    const caches = createMemoryCacheStorage();
    const subA = {
      endpoint: 'https://push.example/sub/user-a',
      options: { userVisibleOnly: true, applicationServerKey: null },
      toJSON: () => ({ endpoint: 'https://push.example/sub/user-a', keys: { p256dh: 'p', auth: 'a' } }),
      unsubscribe: vi.fn(async () => true),
    };
    const sw = loadSwWithGuard({ caches: caches.cacheStorage, activeSub: subA });

    // 1. No active owner in cache -> suppresses notification and unsubscribes stale subscription
    await sw.dispatchPush({ title: 'User A secret', session_id: 's-a' });
    expect(sw.showNotification).not.toHaveBeenCalled();
    expect(subA.unsubscribe).toHaveBeenCalledTimes(1);

    // 2. Active owner matches endpoint, legacy payload omits user_id -> displays notification
    caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: subA.endpoint });
    await sw.dispatchPush({ title: 'Legacy alert', session_id: 's-a' });
    expect(sw.showNotification).toHaveBeenCalledTimes(1);

    // 3. Payload user_id matches active owner -> displays notification
    await sw.dispatchPush({ user_id: 'user-a', title: 'Owned alert', session_id: 's-a' });
    expect(sw.showNotification).toHaveBeenCalledTimes(2);

    // 4. Payload user_id mismatches active owner -> suppresses notification and self-cleans
    caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-b', endpoint: subA.endpoint });
    await sw.dispatchPush({ user_id: 'user-a', title: 'Leaked alert', session_id: 's-a' });
    expect(sw.showNotification).toHaveBeenCalledTimes(2);
    expect(subA.unsubscribe).toHaveBeenCalledTimes(2);
    expect(caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toBeNull();

    // 5. Endpoint mismatch between active subscription and owner cache -> suppresses and unsubscribes
    caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-b', endpoint: 'https://push.example/sub/user-b' });
    await sw.dispatchPush({ title: 'Mismatched endpoint alert', session_id: 's-b' });
    expect(sw.showNotification).toHaveBeenCalledTimes(2);
    expect(subA.unsubscribe).toHaveBeenCalledTimes(3);
    expect(caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toBeNull();

    // 6. Resilient when Cache Storage throws and unsubscribe rejects
    const failingSub = {
      ...subA,
      unsubscribe: vi.fn(async () => { throw new Error('unsubscribe failed'); }),
    };
    const brokenCaches = {
      open: vi.fn(async () => { throw new Error('cache storage blocked'); }),
    } as unknown as CacheStorage;
    const resilientSw = loadSwWithGuard({ caches: brokenCaches, activeSub: failingSub });
    await expect(resilientSw.dispatchPush({ title: 'Should not crash' })).resolves.toBeUndefined();
    expect(resilientSw.showNotification).not.toHaveBeenCalled();
  });

  it('keeps SW owner cache synced across background pushsubscriptionchange rotations', async () => {
    const caches = createMemoryCacheStorage();
    const oldSub = {
      endpoint: 'https://push.example/sub/v1',
      options: { userVisibleOnly: true, applicationServerKey: null },
      toJSON: () => ({ endpoint: 'https://push.example/sub/v1', keys: { p256dh: 'p1', auth: 'a1' } }),
      unsubscribe: vi.fn(async () => true),
    };
    const newSub = {
      endpoint: 'https://push.example/sub/v2',
      options: { userVisibleOnly: true, applicationServerKey: null },
      toJSON: () => ({ endpoint: 'https://push.example/sub/v2', keys: { p256dh: 'p2', auth: 'a2' } }),
      unsubscribe: vi.fn(async () => true),
    };
    caches.writeEntry(PLATFORM_PUSH_OWNER_CACHE_KEY, { userId: 'user-a', endpoint: oldSub.endpoint });
    const sw = loadSwWithGuard({ caches: caches.cacheStorage, activeSub: newSub });

    await sw.dispatchSubscriptionChange({ oldSubscription: oldSub, newSubscription: newSub });
    expect(caches.readEntry(PLATFORM_PUSH_OWNER_CACHE_KEY)).toEqual({
      userId: 'user-a',
      endpoint: newSub.endpoint,
    });

    await sw.dispatchPush({ title: 'Post-rotation legacy push', session_id: 's-1' });
    expect(sw.showNotification).toHaveBeenCalledTimes(1);
  });

  it('clears osmat:session-read:* and localStorage scroll positions while resetting mounted SessionReadProvider state', () => {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('window', { localStorage, sessionStorage });

    localStorage.setItem('osmat.v25.scroll-positions', '{"remote-a":420}');
    sessionStorage.setItem('osmat.v25.scroll-positions', '{"remote-a":420}');
    localStorage.setItem('osmat:session-read:legacy-hash', '[["ah:r1::s1",{"at":10,"unread":true,"running":false}]]');
    localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh"}');
    localStorage.setItem('osmat-theme', 'dark');

    const store = {
      gatewayBaseUrl: 'https://gateway.osmat.example',
      drawerOpen: false,
      settingsOpen: false,
      commandPaletteOpen: false,
      sessionHistory: null,
      sessions: [
        {
          sessionId: 'sess-user-a',
          archived: false,
          activeLeafId: 'leaf-1',
          entries: [{ id: 'leaf-1', kind: 'assistant' }],
        },
      ],
    } as unknown as OsmatProductStore;
    const hub = {
      draftScope: { endpoint: 'https://gateway.osmat.example', account: 'user-a' },
      activeSession: null,
      activeTarget: null,
      historyVerified: true,
      loadingHistory: false,
      historyFailed: false,
      fromCache: false,
      sessions: [],
    } as unknown as AgentHubGlobalStore;

    const renderProvider = (nextStore: OsmatProductStore, nextHub: AgentHubGlobalStore) => {
      beginRender();
      return SessionReadProvider({ store: nextStore, hub: nextHub, activeKey: '', children: null });
    };

    renderProvider(store, hub);
    const persistedKeysBefore = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '')
      .filter((k) => k.startsWith('osmat:session-read:'));
    expect(persistedKeysBefore.length).toBeGreaterThanOrEqual(2);

    clearPlatformTenantCaches();

    expect(localStorage.getItem('osmat.v25.scroll-positions')).toBeNull();
    expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBeNull();
    for (let i = 0; i < localStorage.length; i += 1) {
      expect(localStorage.key(i)?.startsWith('osmat:session-read:')).toBe(false);
    }
    expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh"}');
    expect(localStorage.getItem('osmat-theme')).toBe('dark');

    // Re-render mounted provider with empty post-switch sessions: stale User A markers must not be re-persisted
    renderProvider(
      { ...store, sessions: [] } as unknown as OsmatProductStore,
      { ...hub, sessions: [] } as unknown as AgentHubGlobalStore,
    );
    for (let i = 0; i < localStorage.length; i += 1) {
      expect(localStorage.key(i)?.startsWith('osmat:session-read:')).toBe(false);
    }
  });
});
