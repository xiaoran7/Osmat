/**
 * Behavioral Regression Tests for Cold-Boot 401 Cleanup, Push Owner Binding,
 * and VAPID Key Rotation (`platform-push-owner-vapid.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_PUSH_OWNER_STORAGE_KEY,
  disablePlatformWebPush,
  enablePlatformWebPush,
  inspectPlatformWebPush,
} from '../src/lib/platformPush';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { fetchPlatformAccount, switchPlatformWorkspace } from '../src/lib/platformGateway';
import { applyFetchedPlatformAccount } from '../src/components/PlatformGatewayShell';

const VAPID_KEY_V1 = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg';
const VAPID_KEY_V2 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE12345678';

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

interface MockPushSubscription {
  endpoint: string;
  options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | null };
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function setupGatewayPushEnv(options?: {
  initialSub?: MockPushSubscription | null;
}) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  let activeSub: MockPushSubscription | null = options?.initialSub ?? null;
  let subscribeCounter = 0;

  const makeSub = (endpoint: string, keyBytes: Uint8Array<ArrayBuffer> | null): MockPushSubscription => {
    const sub: MockPushSubscription = {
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

  const subscribe = vi.fn(async (opts?: { applicationServerKey?: BufferSource }) => {
    subscribeCounter += 1;
    const rawKey = opts?.applicationServerKey;
    let keyBytes: Uint8Array<ArrayBuffer> | null = null;
    if (rawKey instanceof ArrayBuffer) {
      keyBytes = new Uint8Array(rawKey.slice(0));
    } else if (rawKey && ArrayBuffer.isView(rawKey)) {
      const copy = new Uint8Array(new ArrayBuffer(rawKey.byteLength));
      copy.set(new Uint8Array(rawKey.buffer, rawKey.byteOffset, rawKey.byteLength));
      keyBytes = copy;
    }
    activeSub = makeSub(`https://push.example/sub/rotated-${subscribeCounter}`, keyBytes);
    return activeSub;
  });

  const registration = {
    pushManager: {
      getSubscription: vi.fn(async () => activeSub),
      subscribe,
    },
  };

  vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
  const windowTarget = new EventTarget();
  const notificationMock = {
    permission: 'granted' as NotificationPermission,
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('window', Object.assign(windowTarget, {
    localStorage,
    sessionStorage,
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
    makeSub,
    subscribe,
    getActiveSub: () => activeSub,
    setActiveSub: (sub: MockPushSubscription | null) => { activeSub = sub; },
  };
}

describe('cold-boot 401 cleanup, push owner binding, and VAPID key verification', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears tenant caches and unsubscribes local browser push without DELETE /v1/push/subscriptions on cold-boot 401', async () => {
    const env = setupGatewayPushEnv();
    const userASub = env.makeSub('https://push.example/sub/user-a', decodeBase64Url(VAPID_KEY_V1));
    env.setActiveSub(userASub);
    env.localStorage.setItem('osmat.v25.agenthub-snapshot-cache', '{"runners":[{"id":"r-a"}]}');
    env.localStorage.setItem('osmat.v25.stage-state', '{"stage":"remote"}');
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: userASub.endpoint }),
    );
    env.localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh"}');
    env.localStorage.setItem('osmat-theme', 'dark');

    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/v1/auth/me') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const account = applyFetchedPlatformAccount(await fetchPlatformAccount());
    // Allow fire-and-forget disablePlatformWebPush microtasks to settle
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(account).toBeNull();
    expect(calls).toEqual(['GET /v1/auth/me']);
    expect(userASub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(env.localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
    expect(env.localStorage.getItem('osmat.v25.stage-state')).toBeNull();
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    // Non-tenant UI preferences must remain intact
    expect(env.localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh"}');
    expect(env.localStorage.getItem('osmat-theme')).toBe('dark');
  });

  it('preserves tenant caches and browser push subscription on cold-boot 200 or transient 500', async () => {
    const env = setupGatewayPushEnv();
    const userASub = env.makeSub('https://push.example/sub/user-a', decodeBase64Url(VAPID_KEY_V1));
    env.setActiveSub(userASub);
    env.localStorage.setItem('osmat.v25.stage-state', '{"stage":"remote"}');
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: userASub.endpoint }),
    );

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/v1/auth/me') {
        return new Response(JSON.stringify({ error: 'gateway_unreachable' }), { status: 500 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));
    await expect(fetchPlatformAccount().then(applyFetchedPlatformAccount)).rejects.toThrow('platform request failed: 500');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(userASub.unsubscribe).not.toHaveBeenCalled();
    expect(env.localStorage.getItem('osmat.v25.stage-state')).toBe('{"stage":"remote"}');
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).not.toBeNull();

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/v1/auth/me') {
        return new Response(JSON.stringify({
          user: { user_id: 'user-a', email: 'a@example.com', display_name: 'A', status: 'active', created_at: '2026-01-01T00:00:00Z' },
          subscription: { plan: 'pro', status: 'active' },
          entitlements: { max_devices: 5, max_concurrent_tasks: 5, history_days: 30, remote_tasks: true, team_members: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const account = applyFetchedPlatformAccount(await fetchPlatformAccount());
    expect(account?.user.user_id).toBe('user-a');
    expect(userASub.unsubscribe).not.toHaveBeenCalled();
    expect(env.localStorage.getItem('osmat.v25.stage-state')).toBe('{"stage":"remote"}');
  });

  it('binds push subscription owner to user_id and reports unsubscribed for another account or cleared owner', async () => {
    const env = setupGatewayPushEnv();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY_V1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    expect(await enablePlatformWebPush('user-a')).toBe('subscribed');
    const stored = JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null') as {
      userId: string;
      endpoint: string;
    } | null;
    expect(stored).toEqual({
      userId: 'user-a',
      endpoint: env.getActiveSub()?.endpoint,
    });

    // Owner sees subscribed; another user sees unsubscribed
    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');
    expect(await inspectPlatformWebPush('user-b')).toBe('unsubscribed');

    // Clearing tenant caches preserves user-scoped push owner metadata across same-user workspace switches
    clearPlatformTenantCaches();
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual(stored);
    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');
    expect(await inspectPlatformWebPush('user-b')).toBe('unsubscribed');

    // Missing owner metadata must still report unsubscribed even if browser sub remains
    env.localStorage.removeItem(PLATFORM_PUSH_OWNER_STORAGE_KEY);
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');

    // Re-enabling as user-b claims ownership; disablePlatformWebPush clears owner key
    expect(await enablePlatformWebPush('user-b')).toBe('subscribed');
    expect(await inspectPlatformWebPush('user-b')).toBe('subscribed');
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(await disablePlatformWebPush()).toBe('unsubscribed');
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
  });

  it('preserves Web Push owner and disable path across a same-user workspace switch', async () => {
    const env = setupGatewayPushEnv();
    const calls: string[] = [];
    const deletedEndpoints: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY_V1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/v1/team/workspace' && method === 'POST') {
        return new Response(JSON.stringify({
          switched: true,
          workspaces: [{ workspace_owner_id: 'ws-2', name: 'Workspace 2', role: 'member', current: true }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === '/v1/push/subscriptions' && method === 'DELETE') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { endpoint?: string };
        if (body.endpoint) deletedEndpoints.push(body.endpoint);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }));

    expect(await enablePlatformWebPush('user-a')).toBe('subscribed');
    const activeSub = env.getActiveSub();
    expect(activeSub).not.toBeNull();
    env.localStorage.setItem('osmat.v25.agenthub-snapshot-cache', '{"runners":[{"id":"r-ws1"}]}');
    env.localStorage.setItem('osmat.v25.stage-state', '{"stage":"remote"}');

    const workspaces = await switchPlatformWorkspace('ws-2');
    clearPlatformTenantCaches();

    expect(workspaces).toEqual([{ workspace_owner_id: 'ws-2', name: 'Workspace 2', role: 'member', current: true }]);
    expect(env.localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
    expect(env.localStorage.getItem('osmat.v25.stage-state')).toBeNull();
    expect(JSON.parse(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY) ?? 'null')).toEqual({
      userId: 'user-a',
      endpoint: activeSub?.endpoint,
    });
    expect(activeSub?.unsubscribe).not.toHaveBeenCalled();
    expect(deletedEndpoints).toEqual([]);
    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');

    expect(await disablePlatformWebPush()).toBe('unsubscribed');
    expect(activeSub?.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(deletedEndpoints).toEqual([activeSub?.endpoint]);
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
    expect(calls).toContain('POST /v1/team/workspace');
    expect(calls).toContain('DELETE /v1/push/subscriptions');
  });

  it('reports unsubscribed on VAPID key mismatch or null applicationServerKey and re-subscribes on enable', async () => {
    const env = setupGatewayPushEnv();
    const staleSub = env.makeSub('https://push.example/sub/stale-v1', decodeBase64Url(VAPID_KEY_V1));
    env.setActiveSub(staleSub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: staleSub.endpoint }),
    );

    const postedEndpoints: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY_V2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { endpoint: string };
        postedEndpoints.push(body.endpoint);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    // Stale VAPID key must report unsubscribed even when owner matches
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');

    // Enabling must unsubscribe stale sub, subscribe with V2 key, save, and update owner
    expect(await enablePlatformWebPush('user-a')).toBe('subscribed');
    expect(staleSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    const subscribeArgs = env.subscribe.mock.calls[0]?.[0] as { applicationServerKey: Uint8Array };
    expect(Array.from(subscribeArgs.applicationServerKey)).toEqual(Array.from(decodeBase64Url(VAPID_KEY_V2)));
    const newSub = env.getActiveSub();
    expect(newSub).not.toBeNull();
    expect(newSub).not.toBe(staleSub);
    expect(postedEndpoints).toEqual([newSub?.endpoint]);
    expect(await inspectPlatformWebPush('user-a')).toBe('subscribed');

    // Null applicationServerKey on an explicit PushSubscriptionOptions also reports unsubscribed
    const nullKeySub = env.makeSub('https://push.example/sub/null-key', null);
    env.setActiveSub(nullKeySub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: nullKeySub.endpoint }),
    );
    expect(await inspectPlatformWebPush('user-a')).toBe('unsubscribed');
  });

  it('rolls back newly re-subscribed PushSubscription if POST /v1/push/subscriptions fails after VAPID rotation', async () => {
    const env = setupGatewayPushEnv();
    const staleSub = env.makeSub('https://push.example/sub/stale-v1', decodeBase64Url(VAPID_KEY_V1));
    env.setActiveSub(staleSub);
    env.localStorage.setItem(
      PLATFORM_PUSH_OWNER_STORAGE_KEY,
      JSON.stringify({ userId: 'user-a', endpoint: staleSub.endpoint }),
    );

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: VAPID_KEY_V2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'save_failed' }), { status: 500 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await expect(enablePlatformWebPush('user-a')).rejects.toThrow('push_save_500');
    expect(staleSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(env.localStorage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY)).toBeNull();
  });
});
