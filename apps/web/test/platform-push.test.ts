/**
 * Behavioral Regression Tests for Gateway Web Push (`platform-push.test.ts`).
 * Covers platformFetch routing (12s AbortSignal + 401 auth-expiry dispatch),
 * local subscription rollback on save failure, inspect error status, and
 * sign-out / auth-expiry browser push cleanup.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disablePlatformWebPush,
  enablePlatformWebPush,
  inspectPlatformWebPush,
} from '../src/lib/platformPush';
import { PLATFORM_AUTH_EXPIRED_EVENT } from '../src/lib/platformGateway';
import {
  performPlatformSignOut,
  recheckPlatformAuthSession,
} from '../src/components/PlatformGatewayShell';
import {
  PlatformNotificationsPanel,
  formatPlatformWebPushLabel,
} from '../src/components/PlatformDevicesAndAuditPanels';
import { I18nProvider } from '../src/i18n/messages';
import type { OsmatProductStore, OsmatUiPreferences } from '../src/types/product';

interface FakePushSubscription {
  endpoint: string;
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: ReturnType<typeof vi.fn>;
}

function setupWebPushEnvironment(options?: {
  initialSub?: FakePushSubscription | null;
  permission?: NotificationPermission;
  requestPermissionResult?: NotificationPermission;
  onUnsubscribe?: () => void;
}) {
  let activeSub: FakePushSubscription | null = options?.initialSub ?? null;
  const expiredEvents: Event[] = [];
  const windowTarget = new EventTarget();
  windowTarget.addEventListener(PLATFORM_AUTH_EXPIRED_EVENT, (ev) => {
    expiredEvents.push(ev);
  });

  const makeSub = (endpoint: string): FakePushSubscription => {
    const sub: FakePushSubscription = {
      endpoint,
      toJSON: () => ({
        endpoint,
        keys: { p256dh: 'p256dh-test-key', auth: 'auth-test-key' },
      }),
      unsubscribe: vi.fn(async () => {
        options?.onUnsubscribe?.();
        if (activeSub === sub) activeSub = null;
        return true;
      }),
    };
    return sub;
  };

  const subscribe = vi.fn(async () => {
    activeSub = makeSub('https://push.example/sub/new-1');
    return activeSub;
  });

  const getSubscription = vi.fn(async () => activeSub);
  const registration = {
    pushManager: {
      getSubscription,
      subscribe,
    },
  };

  const getRegistration = vi.fn(async () => registration);
  const register = vi.fn(async () => registration);

  vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
  vi.stubGlobal('window', Object.assign(windowTarget, {
    PushManager: function PushManager() {},
    Notification: {
      permission: options?.permission ?? 'granted',
      requestPermission: vi.fn(async () => options?.requestPermissionResult ?? 'granted'),
    },
  }));
  vi.stubGlobal('Notification', (globalThis.window as unknown as { Notification: unknown }).Notification);
  vi.stubGlobal('navigator', {
    serviceWorker: {
      getRegistration,
      register,
      ready: Promise.resolve(registration),
    },
  });

  return {
    expiredEvents,
    getActiveSub: () => activeSub,
    setActiveSub: (sub: FakePushSubscription | null) => { activeSub = sub; },
    makeSub,
    subscribe,
    getSubscription,
    getRegistration,
    register,
  };
}

describe('platformPush gateway integration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rolls back newly created PushSubscription when POST /v1/push/subscriptions returns 500', async () => {
    const env = setupWebPushEnvironment();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(enablePlatformWebPush()).rejects.toThrow('push_save_500');
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
    expect(await inspectPlatformWebPush()).toBe('unsubscribed');
  });

  it('rolls back newly created PushSubscription when POST /v1/push/subscriptions throws', async () => {
    const env = setupWebPushEnvironment();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        throw new TypeError('network down');
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(enablePlatformWebPush()).rejects.toThrow('network down');
    expect(env.getActiveSub()).toBeNull();
    expect(await inspectPlatformWebPush()).toBe('unsubscribed');
  });

  it('does not unsubscribe a pre-existing PushSubscription when POST /v1/push/subscriptions fails', async () => {
    const env = setupWebPushEnvironment();
    const existing = env.makeSub('https://push.example/sub/existing');
    env.setActiveSub(existing);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/v1/push/subscriptions' && init?.method === 'POST') {
        return new Response(null, { status: 503 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await expect(enablePlatformWebPush()).rejects.toThrow('push_save_503');
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(env.getActiveSub()).toBe(existing);
  });

  it('attaches AbortSignal from platformFetch and dispatches auth-expired on HTTP 401 across push endpoints', async () => {
    const env = setupWebPushEnvironment();
    const seenSignals: Array<{ url: string; method: string; hasSignal: boolean }> = [];

    // 1. GET /v1/push/key -> 401
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seenSignals.push({ url, method: init?.method ?? 'GET', hasSignal: init?.signal instanceof AbortSignal });
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }));
    expect(await inspectPlatformWebPush()).toBe('error');
    expect(env.expiredEvents).toHaveLength(1);

    // 2. POST /v1/push/subscriptions -> 401 (with rollback)
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seenSignals.push({ url, method: init?.method ?? 'GET', hasSignal: init?.signal instanceof AbortSignal });
      if (url === '/v1/push/key') {
        return new Response(JSON.stringify({ public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }));
    await expect(enablePlatformWebPush()).rejects.toThrow('push_save_401');
    expect(env.expiredEvents).toHaveLength(2);
    expect(env.getActiveSub()).toBeNull();

    // 3. DELETE /v1/push/subscriptions -> 401
    const active = env.makeSub('https://push.example/sub/del-1');
    env.setActiveSub(active);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seenSignals.push({ url, method: init?.method ?? 'GET', hasSignal: init?.signal instanceof AbortSignal });
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }));
    expect(await disablePlatformWebPush()).toBe('unsubscribed');
    expect(env.expiredEvents).toHaveLength(3);
    expect(active.unsubscribe).toHaveBeenCalledTimes(1);

    expect(seenSignals.length).toBeGreaterThanOrEqual(4);
    expect(seenSignals.every((s) => s.hasSignal)).toBe(true);
  });

  it('returns error from inspectPlatformWebPush on 500, 401, network failure, or SW error, and disabled on 404', async () => {
    const env = setupWebPushEnvironment();

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    expect(await inspectPlatformWebPush()).toBe('disabled');
    expect(env.expiredEvents).toHaveLength(0);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
    expect(await inspectPlatformWebPush()).toBe('error');

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await inspectPlatformWebPush()).toBe('error');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    env.getRegistration.mockRejectedValueOnce(new Error('sw_corrupt'));
    expect(await inspectPlatformWebPush()).toBe('error');
  });

  it('unsubscribes Web Push before logoutPlatformAccount in signOut and does not block on push failure', async () => {
    const order: string[] = [];
    const env = setupWebPushEnvironment({
      onUnsubscribe: () => { order.push('sub.unsubscribe'); },
    });
    const active = env.makeSub('https://push.example/sub/signout-1');
    env.setActiveSub(active);

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      order.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/v1/push/subscriptions' && init?.method === 'DELETE') {
        return new Response(null, { status: 500 });
      }
      if (url === '/v1/auth/logout' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await performPlatformSignOut();
    expect(order).toEqual([
      'DELETE /v1/push/subscriptions',
      'sub.unsubscribe',
      'POST /v1/auth/logout',
    ]);
    expect(env.getActiveSub()).toBeNull();
  });

  it('unsubscribes locally without DELETE /v1/push/subscriptions when auth expiry confirms logged out', async () => {
    const calls: string[] = [];
    const env = setupWebPushEnvironment();
    const active = env.makeSub('https://push.example/sub/expired-1');
    env.setActiveSub(active);

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/v1/auth/me') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const expired = await recheckPlatformAuthSession();
    expect(expired).toBe(true);
    expect(calls).toEqual(['GET /v1/auth/me']);
    expect(active.unsubscribe).toHaveBeenCalledTimes(1);
    expect(env.getActiveSub()).toBeNull();
  });

  it('keeps local browser push subscription intact when auth expiry recheck confirms session is still valid', async () => {
    const env = setupWebPushEnvironment();
    const active = env.makeSub('https://push.example/sub/still-valid');
    env.setActiveSub(active);

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/v1/auth/me') {
        return new Response(JSON.stringify({
          user: { user_id: 'u1', email: 'a@example.com', display_name: 'A', status: 'active', created_at: '2026-01-01T00:00:00Z' },
          subscription: { plan: 'pro', status: 'active' },
          entitlements: { max_devices: 5, max_concurrent_tasks: 5, history_days: 30, remote_tasks: true, team_members: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const expired = await recheckPlatformAuthSession();
    expect(expired).toBe(false);
    expect(active.unsubscribe).not.toHaveBeenCalled();
    expect(env.getActiveSub()).toBe(active);
  });

  it('formats concise localized zh/en labels for error status and renders PlatformNotificationsPanel', () => {
    expect(formatPlatformWebPushLabel('error', false)).toContain('状态检查失败');
    expect(formatPlatformWebPushLabel('error', true)).toContain('Status check failed');
    expect(formatPlatformWebPushLabel('disabled', true)).toBe('Not enabled on server');

    const fakeStore = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const fakePrefs = {
      notifications: { inAppBanner: true, notifyApprovals: true, notifyReplies: true },
    } as OsmatUiPreferences;
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(PlatformNotificationsPanel, {
          store: fakeStore,
          prefs: fakePrefs,
          updateUiPrefs: () => {},
        }),
      ),
    );
    expect(html).toContain('开启 Web Push 推送');
  });
});
