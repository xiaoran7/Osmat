import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
  registerAgentHubFcmToken: vi.fn(async () => ({ ok: true })),
  connectionMode: 'server-hub' as 'browser-local' | 'server-hub' | 'android-standalone' | 'platform-gateway',
  hubOrigin: 'http://hub.local:4391',
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
  useLayoutEffect: (fn: () => void) => fn(),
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

vi.mock('../src/lib/agenthubRemoteClient', () => ({
  registerAgentHubFcmToken: harness.registerAgentHubFcmToken,
}));

vi.mock('../src/state/productApiClient', () => ({
  getActiveConnectionInfo: () => ({
    mode: harness.connectionMode,
    hubOrigin: harness.hubOrigin,
    androidOrigin: harness.hubOrigin,
  }),
  resolveHubApiUrl: (path: string) => `${harness.hubOrigin}${path}`,
  withAndroidLoopbackAuth: (_url: string, init?: RequestInit) => init ?? {},
}));

import {
  resetAndroidPushSyncCacheForTest,
  useAndroidPushAndDeepLink,
} from '../src/state/androidPushSync';
import * as productConfigActions from '../src/state/productConfigActions';

type HookParams = Parameters<typeof useAndroidPushAndDeepLink>[0];

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function createAndroidWindow(initialPermState: 'granted' | 'prompt' | 'blocked' = 'granted', initialToken = 'fcm-tok-1') {
  const listeners = new Map<string, Set<(evt: Event) => void>>();
  let permState = initialPermState;
  let token = initialToken;

  const win = {
    addEventListener: (type: string, cb: (evt: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (evt: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatch: (type: string, detail?: Record<string, unknown>) => {
      const evt = { type, detail } as unknown as Event;
      for (const cb of [...(listeners.get(type) ?? [])]) cb(evt);
    },
    setPermState: (next: 'granted' | 'prompt' | 'blocked') => {
      permState = next;
    },
    setToken: (next: string) => {
      token = next;
    },
    OsmatAndroidBridge: {
      getNotificationPermissionState: () => permState,
      consumePendingDeepLinkSession: () => '',
      getFcmStatusJson: () =>
        JSON.stringify({
          configured: true,
          available: true,
          hasToken: Boolean(token),
          token,
          deviceName: 'Pixel-Resume-Test',
          appVersion: '2.11.1',
        }),
      refreshFcmToken: vi.fn(() => true),
    },
  };
  vi.stubGlobal('window', win);
  return win;
}

function renderHook(overrides: Partial<HookParams> = {}): HookParams {
  const params: HookParams = {
    connectionMode: 'server-hub',
    agentHubConfigured: true,
    agentHubFcmEnabled: true,
    agentHubAccountScope: {
      agentHubBaseUrl: 'https://hub-a.example.com',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***aaaa',
    },
    agentHubHydrated: true,
    floatingSessionKey: '',
    activeSessionKey: '',
    agentHubSessions: [],
    onOpenRemoteSession: vi.fn(),
    onOpenAgentHubLobby: vi.fn(),
    onOpenLocalSession: vi.fn(),
    onCloseSettings: vi.fn(),
    ...overrides,
  };
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAndroidPushAndDeepLink(params);
  return params;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  resetHookState();
  resetAndroidPushSyncCacheForTest();
  harness.connectionMode = 'server-hub';
  harness.hubOrigin = 'http://hub.local:4391';
  harness.registerAgentHubFcmToken.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useAndroidPushAndDeepLink resume notification permission transition gating', () => {
  it('sends 0 extra server-hub or AgentHub POSTs across 10 repeated already-granted events', async () => {
    const win = createAndroidWindow('granted', 'fcm-steady-tok');
    const hubRegSpy = vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValue({ ok: true, count: 1 });

    renderHook();
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(1);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 10; i++) {
      win.dispatch('osmat-notif-permission-change', { state: 'granted' });
    }
    await flushMicrotasks();

    expect(hubRegSpy).toHaveBeenCalledTimes(1);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);
  });

  it('still re-registers when FCM token rotates during steady-state granted permission', async () => {
    const win = createAndroidWindow('granted', 'fcm-tok-v1');
    const hubRegSpy = vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValue({ ok: true, count: 1 });

    renderHook();
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(1);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    win.setToken('fcm-tok-v2');
    win.dispatch('osmat-fcm-token-ready');
    await flushMicrotasks();

    expect(hubRegSpy).toHaveBeenCalledTimes(2);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);

    // Subsequent repeated granted events with the rotated token still produce 0 extra POSTs
    win.dispatch('osmat-notif-permission-change', { state: 'granted' });
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(2);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);
  });

  it('forces sync on prompt -> granted and blocked -> granted transitions even when keys are cached', async () => {
    const win = createAndroidWindow('prompt', 'fcm-transition-tok');
    const hubRegSpy = vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValue({ ok: true, count: 1 });

    renderHook();
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(1);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    // prompt -> granted must force sync
    win.setPermState('granted');
    win.dispatch('osmat-notif-permission-change', { state: 'granted' });
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(2);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);

    // granted -> granted repeats must not force sync
    win.dispatch('osmat-notif-permission-change', { state: 'granted' });
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(2);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);

    // granted -> blocked records revocation without triggering sync
    win.setPermState('blocked');
    win.dispatch('osmat-notif-permission-change', { state: 'blocked' });
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(2);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);

    // blocked -> granted (e.g. re-enabled in System Settings) must force sync
    win.setPermState('granted');
    win.dispatch('osmat-notif-permission-change', { state: 'granted' });
    await flushMicrotasks();
    expect(hubRegSpy).toHaveBeenCalledTimes(3);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(3);
  });
});
