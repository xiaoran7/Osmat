/**
 * Behavioral Tests for Service Worker `renotify: true`, `pushsubscriptionchange`
 * Background Rotation Sync/Rollback, and Client Push Owner Update
 * (`sw-push-rotation-renotify.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOwnedPushWorker } from './helpers/ownedPushWorker';
import {
  OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
  PLATFORM_PUSH_OWNER_STORAGE_KEY,
  PLATFORM_PUSH_ROTATION_HANDOFF_CACHE,
  PLATFORM_PUSH_ROTATION_HANDOFF_KEY,
  attachPlatformWebPushSubscriptionSync,
  disablePlatformWebPush,
  inspectPlatformWebPush,
} from '../src/lib/platformPush';

const VAPID_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg';

function decodeBase64Url(base64Url: string): Uint8Array {
  const padded = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

interface FakeSwSubscription {
  endpoint: string;
  options?: { userVisibleOnly?: boolean; applicationServerKey?: ArrayBuffer | Uint8Array | null };
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeSwSub(
  endpoint: string,
  applicationServerKey?: ArrayBuffer | Uint8Array | null,
): FakeSwSubscription {
  return {
    endpoint,
    options: applicationServerKey !== undefined ? { userVisibleOnly: true, applicationServerKey } : undefined,
    toJSON: () => ({
      endpoint,
      keys: { p256dh: `p256dh-${endpoint}`, auth: `auth-${endpoint}` },
    }),
    unsubscribe: vi.fn(async () => true),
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
    readJson: (cacheName = PLATFORM_PUSH_ROTATION_HANDOFF_CACHE, key = PLATFORM_PUSH_ROTATION_HANDOFF_KEY) => {
      const raw = buckets.get(cacheName)?.get(key);
      return raw ? JSON.parse(raw) : null;
    },
  };
}

function loadServiceWorker(options?: {
  origin?: string;
  fetchImpl?: ReturnType<typeof vi.fn>;
  subscribeImpl?: ReturnType<typeof vi.fn>;
  caches?: CacheStorage;
}) {
  const swPath = resolve(process.cwd(), 'apps/web/public/sw.js');
  const source = readFileSync(swPath, 'utf8');
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const showNotification = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => [] as Array<Record<string, unknown>>);
  const openWindow = vi.fn(async () => null);
  const subscribe = options?.subscribeImpl ?? vi.fn(async () => makeSwSub('https://push.example/sub/new'));
  const fetchMock = options?.fetchImpl ?? vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  const selfObj = {
    location: { origin: options?.origin ?? 'https://gateway.osmat.example' },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll, openWindow },
    registration: {
      showNotification,
      pushManager: { subscribe },
    },
    ...(options?.caches ? { caches: options.caches } : {}),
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
    ...(options?.caches ? { caches: options.caches, Response } : {}),
  });

  return { listeners, showNotification, matchAll, openWindow, subscribe, fetchMock };
}

async function dispatchPush(
  sw: ReturnType<typeof loadOwnedPushWorker>,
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

async function dispatchPushSubscriptionChange(
  sw: ReturnType<typeof loadServiceWorker>,
  eventPayload: Record<string, unknown>,
) {
  const handler = sw.listeners.get('pushsubscriptionchange')?.[0];
  expect(handler).toBeDefined();
  let pending: Promise<unknown> | undefined;
  handler!({
    ...eventPayload,
    waitUntil: (promise: Promise<unknown>) => {
      pending = promise;
    },
  });
  await pending;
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

describe('sw.js push renotify and pushsubscriptionchange rotation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('passes renotify: true on sequential push alerts while preserving tag resolution and zero fetch handler', async () => {
    const sw = loadOwnedPushWorker();
    expect(sw.listeners.has('fetch')).toBe(false);

    await dispatchPush(sw, {
      session_id: 'sess-42',
      status: 'WAITING_PERMISSION',
      body: 'Approve bash command',
    });
    await dispatchPush(sw, {
      session_id: 'sess-42',
      status: 'WAITING_INPUT',
      body: 'Need follow-up input',
    });
    await dispatchPush(sw, {
      title: 'Fallback tag alert',
    });

    expect(sw.showNotification).toHaveBeenCalledTimes(3);
    expect(sw.showNotification.mock.calls[0][1]).toMatchObject({
      tag: 'sess-42',
      renotify: true,
    });
    expect(sw.showNotification.mock.calls[1][1]).toMatchObject({
      tag: 'sess-42',
      renotify: true,
    });
    expect(sw.showNotification.mock.calls[2][1]).toMatchObject({
      tag: 'osmat-platform-alert',
      renotify: true,
    });
  });

  it('syncs event.newSubscription via POST, deletes oldEndpoint, and notifies only same-origin window clients', async () => {
    const fetchCalls: Array<{ url: string; method: string; credentials?: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({
        url,
        method: init?.method ?? 'GET',
        credentials: init?.credentials,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const sw = loadServiceWorker({ fetchImpl: fetchMock });
    const sameOriginPostMessage = vi.fn();
    const crossOriginPostMessage = vi.fn();
    sw.matchAll.mockResolvedValueOnce([
      { url: 'https://gateway.osmat.example/?session=s1', postMessage: sameOriginPostMessage },
      { url: 'https://evil.example/', postMessage: crossOriginPostMessage },
    ]);

    const oldSub = makeSwSub('https://push.example/sub/old-1');
    const newSub = makeSwSub('https://push.example/sub/new-1');

    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: oldSub,
      newSubscription: newSub,
    });

    expect(sw.subscribe).not.toHaveBeenCalled();
    expect(fetchCalls).toEqual([
      {
        url: '/v1/push/subscriptions',
        method: 'POST',
        credentials: 'same-origin',
        body: {
          endpoint: 'https://push.example/sub/new-1',
          keys: {
            p256dh: 'p256dh-https://push.example/sub/new-1',
            auth: 'auth-https://push.example/sub/new-1',
          },
        },
      },
      {
        url: '/v1/push/subscriptions',
        method: 'DELETE',
        credentials: 'same-origin',
        body: { endpoint: 'https://push.example/sub/old-1' },
      },
    ]);
    expect(newSub.unsubscribe).not.toHaveBeenCalled();
    expect(sameOriginPostMessage).toHaveBeenCalledWith({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/new-1',
      oldEndpoint: 'https://push.example/sub/old-1',
    });
    expect(crossOriginPostMessage).not.toHaveBeenCalled();
  });

  it('re-subscribes using oldSubscription.options.applicationServerKey when event.newSubscription is absent', async () => {
    const keyBytes = decodeBase64Url(VAPID_KEY);
    const createdSub = makeSwSub('https://push.example/sub/recreated-1', keyBytes);
    const subscribeImpl = vi.fn(async () => createdSub);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sw = loadServiceWorker({ fetchImpl: fetchMock, subscribeImpl });

    const clientPostMessage = vi.fn();
    sw.matchAll.mockResolvedValueOnce([
      { url: 'https://gateway.osmat.example/', postMessage: clientPostMessage },
    ]);

    const oldSub = makeSwSub('https://push.example/sub/expired-1', keyBytes.buffer.slice(0));
    await dispatchPushSubscriptionChange(sw, { oldSubscription: oldSub });

    expect(subscribeImpl).toHaveBeenCalledTimes(1);
    const subscribeArgs = subscribeImpl.mock.calls[0][0] as {
      userVisibleOnly: boolean;
      applicationServerKey: ArrayBuffer;
    };
    expect(subscribeArgs.userVisibleOnly).toBe(true);
    expect(Array.from(new Uint8Array(subscribeArgs.applicationServerKey))).toEqual(Array.from(keyBytes));
    // Did not need to fetch /v1/push/key
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/v1/push/subscriptions',
      '/v1/push/subscriptions',
    ]);
    expect(clientPostMessage).toHaveBeenCalledWith({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/recreated-1',
      oldEndpoint: 'https://push.example/sub/expired-1',
    });
  });

  it('fetches /v1/push/key when both newSubscription and old applicationServerKey are missing', async () => {
    const createdSub = makeSwSub('https://push.example/sub/fetched-key-1');
    const subscribeImpl = vi.fn(async () => createdSub);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        expect(init?.credentials).toBe('same-origin');
        return new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const sw = loadServiceWorker({ fetchImpl: fetchMock, subscribeImpl });
    const clientPostMessage = vi.fn();
    sw.matchAll.mockResolvedValueOnce([
      { url: 'https://gateway.osmat.example/', postMessage: clientPostMessage },
    ]);

    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: makeSwSub('https://push.example/sub/old-nokey', null),
    });

    expect(subscribeImpl).toHaveBeenCalledTimes(1);
    const subscribeArgs = subscribeImpl.mock.calls[0][0] as {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array;
    };
    expect(subscribeArgs.userVisibleOnly).toBe(true);
    expect(Array.from(subscribeArgs.applicationServerKey)).toEqual(Array.from(decodeBase64Url(VAPID_KEY)));
    expect(clientPostMessage).toHaveBeenCalledWith({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/fetched-key-1',
      oldEndpoint: 'https://push.example/sub/old-nokey',
    });
  });

  it('aborts cleanly without subscribing when /v1/push/key returns 404 or empty public_key', async () => {
    for (const keyResponse of [
      new Response(null, { status: 404 }),
      new Response(JSON.stringify({ public_key: '   ' }), { status: 200 }),
    ]) {
      const subscribeImpl = vi.fn();
      const fetchMock = vi.fn(async () => keyResponse);
      const sw = loadServiceWorker({ fetchImpl: fetchMock, subscribeImpl });

      await dispatchPushSubscriptionChange(sw, { oldSubscription: null });

      expect(subscribeImpl).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sw.matchAll).not.toHaveBeenCalled();
    }
  });

  it('rolls back replacement subscription and skips DELETE and client postMessage on 401, non-OK, or network error', async () => {
    const failureCases: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 401 }),
      async () => new Response('server error', { status: 500 }),
      async () => {
        throw new TypeError('network down');
      },
    ];

    for (const postBehavior of failureCases) {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return postBehavior();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const sw = loadServiceWorker({ fetchImpl: fetchMock });
      const clientPostMessage = vi.fn();
      sw.matchAll.mockResolvedValueOnce([
        { url: 'https://gateway.osmat.example/', postMessage: clientPostMessage },
      ]);

      const oldSub = makeSwSub('https://push.example/sub/old-keep');
      const newSub = makeSwSub('https://push.example/sub/new-rollback');

      await dispatchPushSubscriptionChange(sw, {
        oldSubscription: oldSub,
        newSubscription: newSub,
      });

      expect(newSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1); // Only POST; no DELETE
      expect(clientPostMessage).not.toHaveBeenCalled();
    }
  });

  it('skips DELETE when oldEndpoint is missing or unchanged, and still notifies clients if DELETE fails', async () => {
    // 1. Missing oldSubscription -> no DELETE
    const fetchNoOld = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sw1 = loadServiceWorker({ fetchImpl: fetchNoOld });
    const postMsg1 = vi.fn();
    sw1.matchAll.mockResolvedValueOnce([{ url: 'https://gateway.osmat.example/', postMessage: postMsg1 }]);

    await dispatchPushSubscriptionChange(sw1, {
      newSubscription: makeSwSub('https://push.example/sub/only-new'),
    });

    expect(fetchNoOld).toHaveBeenCalledTimes(1);
    expect(postMsg1).toHaveBeenCalledWith({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/only-new',
      oldEndpoint: '',
    });

    // 2. Best-effort DELETE network failure does not block client postMessage
    const fetchDeleteFails = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new Error('delete network glitch');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const sw2 = loadServiceWorker({ fetchImpl: fetchDeleteFails });
    const postMsg2 = vi.fn();
    sw2.matchAll.mockResolvedValueOnce([{ url: 'https://gateway.osmat.example/', postMessage: postMsg2 }]);

    await dispatchPushSubscriptionChange(sw2, {
      oldSubscription: makeSwSub('https://push.example/sub/old-2'),
      newSubscription: makeSwSub('https://push.example/sub/new-2'),
    });

    expect(fetchDeleteFails).toHaveBeenCalledTimes(2);
    expect(postMsg2).toHaveBeenCalledWith({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/new-2',
      oldEndpoint: 'https://push.example/sub/old-2',
    });
  });
});

describe('attachPlatformWebPushSubscriptionSync client owner synchronization', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupClientSyncEnv() {
    const localStorage = createMemoryStorage();
    const swListeners = new Set<(event: MessageEvent) => void>();
    const serviceWorker = {
      addEventListener: vi.fn((type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') swListeners.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') swListeners.delete(fn);
      }),
    };
    const notificationMock = {
      permission: 'granted' as NotificationPermission,
      requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
    };
    vi.stubGlobal('window', {
      localStorage,
      PushManager: function PushManager() {},
      Notification: notificationMock,
    });
    vi.stubGlobal('Notification', notificationMock);
    vi.stubGlobal('navigator', { serviceWorker });

    const emitMessage = (data: unknown) => {
      for (const fn of swListeners) {
        fn({ data } as MessageEvent);
      }
    };

    return { localStorage, serviceWorker, swListeners, emitMessage };
  }

  it('updates PLATFORM_PUSH_OWNER_STORAGE_KEY when userId and oldEndpoint match (or oldEndpoint is omitted)', async () => {
    const env = setupClientSyncEnv();
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: 'https://push.example/sub/v1' }),
    );

    const detach = attachPlatformWebPushSubscriptionSync('user-a');
    expect(env.swListeners.size).toBe(1);

    // Rotation with matching oldEndpoint
    env.emitMessage({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/v2',
      oldEndpoint: 'https://push.example/sub/v1',
    });
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: 'https://push.example/sub/v2',
    });

    // Rotation with omitted oldEndpoint still updates when userId matches
    env.emitMessage({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/v3',
      oldEndpoint: '',
    });
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: 'https://push.example/sub/v3',
    });

    // inspectPlatformWebPush sees 'subscribed' with the rotated endpoint
    const keyBytes = decodeBase64Url(VAPID_KEY);
    const rotatedSub = makeSwSub('https://push.example/sub/v3', keyBytes.buffer.slice(0));
    vi.stubGlobal('navigator', {
      serviceWorker: {
        ...env.serviceWorker,
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: vi.fn(async () => rotatedSub) },
        })),
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 })));
    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');

    detach();
    expect(env.swListeners.size).toBe(0);
  });

  it('refuses cross-account claim, unowned claim, and mismatched oldEndpoint updates', () => {
    const env = setupClientSyncEnv();
    const detach = attachPlatformWebPushSubscriptionSync('user-a');

    // 1. No stored owner -> must not claim
    env.emitMessage({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/new',
      oldEndpoint: 'https://push.example/sub/old',
    });
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();

    // 2. Stored owner belongs to user-b -> user-a must not overwrite
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-b', endpoint: 'https://push.example/sub/old' }),
    );
    env.emitMessage({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/new',
      oldEndpoint: 'https://push.example/sub/old',
    });
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-b',
      endpoint: 'https://push.example/sub/old',
    });

    // 3. Stored owner belongs to user-a, but oldEndpoint mismatches -> must not overwrite
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: 'https://push.example/sub/current' }),
    );
    env.emitMessage({
      type: OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
      endpoint: 'https://push.example/sub/new',
      oldEndpoint: 'https://push.example/sub/different-old',
    });
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: 'https://push.example/sub/current',
    });

    detach();
  });

  it('persists zero-tab rotation handoff, reconciles on inspectPlatformWebPush, and clears handoff', async () => {
    const { cacheStorage, readJson } = createMemoryCacheStorage();
    const sw = loadServiceWorker({ caches: cacheStorage });
    expect(sw.listeners.has('fetch')).toBe(false);
    sw.matchAll.mockResolvedValueOnce([]);

    const keyBytes = decodeBase64Url(VAPID_KEY);
    const ep1 = 'https://push.example/sub/ep1';
    const ep2 = 'https://push.example/sub/ep2';
    const rotatedSub = makeSwSub(ep2, keyBytes.buffer.slice(0));

    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: makeSwSub(ep1, keyBytes.buffer.slice(0)),
      newSubscription: rotatedSub,
    });

    expect(readJson()).toMatchObject({ oldEndpoint: ep1, endpoint: ep2 });

    const env = setupClientSyncEnv();
    env.localStorage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId: 'user-a', endpoint: ep1 }));
    vi.stubGlobal('caches', cacheStorage);
    vi.stubGlobal('navigator', {
      serviceWorker: {
        ...env.serviceWorker,
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: vi.fn(async () => rotatedSub) },
        })),
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 })));

    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: ep2,
    });
    expect(readJson()).toBeNull();
  });

  it('collapses chained zero-tab rotations (ep1 -> ep2 -> ep3), reconciles on sync attach, and disables ep3 in one click', async () => {
    const { cacheStorage, readJson } = createMemoryCacheStorage();
    const sw = loadServiceWorker({ caches: cacheStorage });
    const keyBytes = decodeBase64Url(VAPID_KEY);
    const ep1 = 'https://push.example/sub/ep1';
    const ep2 = 'https://push.example/sub/ep2';
    const ep3 = 'https://push.example/sub/ep3';
    const sub3 = makeSwSub(ep3, keyBytes.buffer.slice(0));

    sw.matchAll.mockResolvedValue([]);
    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: makeSwSub(ep1, keyBytes.buffer.slice(0)),
      newSubscription: makeSwSub(ep2, keyBytes.buffer.slice(0)),
    });
    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: makeSwSub(ep2, keyBytes.buffer.slice(0)),
      newSubscription: sub3,
    });

    expect(readJson()).toMatchObject({ oldEndpoint: ep1, endpoint: ep3 });

    const env = setupClientSyncEnv();
    env.localStorage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId: 'user-a', endpoint: ep1 }));
    vi.stubGlobal('caches', cacheStorage);
    let activeSub: FakeSwSubscription | null = sub3;
    sub3.unsubscribe.mockImplementation(async () => {
      activeSub = null;
      return true;
    });
    const navWithReg = {
      serviceWorker: {
        ...env.serviceWorker,
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: vi.fn(async () => activeSub) },
        })),
      },
    };
    vi.stubGlobal('navigator', navWithReg);

    const detach = attachPlatformWebPushSubscriptionSync('user-a', navWithReg as unknown as Partial<Pick<Navigator, 'serviceWorker'>>);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: ep3,
    });
    expect(readJson()).toBeNull();

    const deletedEndpoints: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body ?? '{}')) as { endpoint?: string };
        if (body.endpoint) deletedEndpoints.push(body.endpoint);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');
    expect(await disablePlatformWebPush()).toBe('unsubscribed');
    expect(deletedEndpoints).toEqual([ep3]);
    expect(sub3.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    detach();
  });

  it('enforces cross-account isolation, rejects mismatched or unowned handoff, clears stale handoff, and skips handoff on POST failure', async () => {
    const { cacheStorage, readJson } = createMemoryCacheStorage();
    const keyBytes = decodeBase64Url(VAPID_KEY);
    const ep1 = 'https://push.example/sub/ep1';
    const ep2 = 'https://push.example/sub/ep2';
    const sub2 = makeSwSub(ep2, keyBytes.buffer.slice(0));

    // 1. Failed POST must not persist handoff
    const failSw = loadServiceWorker({
      caches: cacheStorage,
      fetchImpl: vi.fn(async () => new Response(null, { status: 500 })),
    });
    await dispatchPushSubscriptionChange(failSw, {
      oldSubscription: makeSwSub(ep1),
      newSubscription: makeSwSub(ep2),
    });
    expect(readJson()).toBeNull();

    // 2. Successful zero-tab rotation persists handoff
    const sw = loadServiceWorker({ caches: cacheStorage });
    sw.matchAll.mockResolvedValueOnce([]);
    await dispatchPushSubscriptionChange(sw, {
      oldSubscription: makeSwSub(ep1, keyBytes.buffer.slice(0)),
      newSubscription: sub2,
    });
    expect(readJson()).toMatchObject({ oldEndpoint: ep1, endpoint: ep2 });

    const env = setupClientSyncEnv();
    vi.stubGlobal('caches', cacheStorage);
    let activeSub: FakeSwSubscription = sub2;
    vi.stubGlobal('navigator', {
      serviceWorker: {
        ...env.serviceWorker,
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: vi.fn(async () => activeSub) },
        })),
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ public_key: VAPID_KEY }), { status: 200 })));

    // No owner -> user-a cannot claim
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();

    // Owner is user-b -> user-a cannot claim
    env.localStorage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId: 'user-b', endpoint: ep1 }));
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-b',
      endpoint: ep1,
    });

    // Owner is user-a with mismatched oldEndpoint -> cannot claim
    env.localStorage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId: 'user-a', endpoint: 'https://push.example/sub/other' }));
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: 'https://push.example/sub/other',
    });

    // Stale handoff against a different active browser subscription is cleared
    activeSub = makeSwSub('https://push.example/sub/ep-other-active', keyBytes.buffer.slice(0));
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(readJson()).toBeNull();
  });
});
