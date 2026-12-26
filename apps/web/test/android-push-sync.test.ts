import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
  registerAgentHubFcmToken: vi.fn(async () => ({ ok: true })),
  connectionMode: 'android-standalone' as 'browser-local' | 'server-hub' | 'android-standalone' | 'platform-gateway',
  hubOrigin: 'http://127.0.0.1:4391',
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
  buildAgentHubFcmAccountScope,
  DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS,
  parseAndroidDeepLinkSessionKey,
  resetAndroidPushSyncCacheForTest,
  syncAndroidAgentHubFcmIfEnabled,
  syncAndroidFcmToHub,
  useAndroidPushAndDeepLink,
} from '../src/state/androidPushSync';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { resolveLocalNotificationPrefs, syncAndroidWork } from '../src/state/useAppNotifications';
import { reportDesktopActivitySignal } from '../src/state/useDesktopActivityReporter';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import * as productConfigActions from '../src/state/productConfigActions';

type HookParams = Parameters<typeof useAndroidPushAndDeepLink>[0];

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function createAndroidWindow(initialPendingDeepLink: string | null = null, fcmToken = 'fcm-token-1') {
  const listeners = new Map<string, Set<(evt: Event) => void>>();
  let pending = initialPendingDeepLink;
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
    OsmatAndroidBridge: {
      consumePendingDeepLinkSession: () => {
        const value = pending;
        pending = null;
        return value ?? '';
      },
      getFcmStatusJson: () =>
        JSON.stringify({
          configured: true,
          available: true,
          hasToken: Boolean(fcmToken),
          token: fcmToken,
          deviceName: 'Pixel-Test',
        }),
      refreshFcmToken: vi.fn(() => true),
    },
  };
  vi.stubGlobal('window', win);
  return win;
}

function renderHook(overrides: Partial<HookParams> = {}): HookParams {
  const params: HookParams = {
    connectionMode: 'android-standalone',
    agentHubConfigured: true,
    agentHubFcmEnabled: false,
    agentHubAccountScope: {
      agentHubBaseUrl: 'https://hub-a.example.com',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***aaaa',
    },
    agentHubHydrated: false,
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

afterEach(() => {
  resetHookState();
  resetAndroidPushSyncCacheForTest();
  harness.registerAgentHubFcmToken.mockReset();
  harness.registerAgentHubFcmToken.mockResolvedValue({ ok: true });
  harness.connectionMode = 'android-standalone';
  harness.hubOrigin = 'http://127.0.0.1:4391';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('androidPushSync deep-link parser', () => {
  it('parses AgentHub runner + hub session deep-link keys', () => {
    expect(parseAndroidDeepLinkSessionKey('ah:pc-win-1::hub-99')).toEqual({
      kind: 'agenthub',
      runnerId: 'pc-win-1',
      hubSessionId: 'hub-99',
    });
  });

  it('parses AgentHub hub-session-only keys without runner id', () => {
    expect(parseAndroidDeepLinkSessionKey('ah::hub-42')).toEqual({
      kind: 'agenthub',
      runnerId: '',
      hubSessionId: 'hub-42',
    });
  });

  it('parses Osmat native local session ids', () => {
    expect(parseAndroidDeepLinkSessionKey('sess_abc_123')).toEqual({
      kind: 'local',
      sessionId: 'sess_abc_123',
    });
  });

  it('rejects blank and malformed AgentHub keys', () => {
    expect(parseAndroidDeepLinkSessionKey('')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('   ')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey(null)).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:missing-separator')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:pc-1::   ')).toBeNull();
  });
});

describe('androidPushSync cold-start deep-link retention', () => {
  it('retains cold-start ah::<hubSessionId> until agentHubSessions populates and opens target session', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-42');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();
    const onCloseSettings = vi.fn();

    renderHook({ agentHubSessions: [], agentHubHydrated: false, onOpenRemoteSession, onOpenAgentHubLobby, onCloseSettings });
    expect(onCloseSettings).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    renderHook({
      agentHubSessions: [{ runnerId: 'pc-win-1', hubSessionId: 'hub-42' }],
      agentHubHydrated: true,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
      onCloseSettings,
    });
    expect(onOpenRemoteSession).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-win-1', 'hub-42');
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Advancing past timeout must not trigger a stale lobby fallback
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('falls back to AgentHub lobby when bounded timeout expires without a matching session', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-missing');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({ agentHubSessions: [], agentHubHydrated: false, onOpenRemoteSession, onOpenAgentHubLobby });
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS - 1);
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('falls back to AgentHub lobby once hydration settles with no matching session', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-deleted');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({ agentHubSessions: [], agentHubHydrated: false, onOpenRemoteSession, onOpenAgentHubLobby });
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    renderHook({
      agentHubSessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-other' }],
      agentHubHydrated: true,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('cancels stale pending deep-link when a newer osmat-open-session event arrives', () => {
    vi.useFakeTimers();
    const win = createAndroidWindow('ah::hub-old');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();
    const onOpenLocalSession = vi.fn();

    renderHook({ agentHubSessions: [], onOpenRemoteSession, onOpenAgentHubLobby, onOpenLocalSession });
    win.dispatch('osmat-open-session', { sessionKey: 'sess_local_9' });
    expect(onOpenLocalSession).toHaveBeenCalledWith('sess_local_9');

    // Hydrating the old session later must not hijack navigation
    renderHook({
      agentHubSessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-old' }],
      agentHubHydrated: true,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
      onOpenLocalSession,
    });
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('cancels stale pending deep-link when user manually selects another session without falsely cancelling on settings close', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-wait');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    // Cold-start while settings was open (floatingSessionKey='' but activeSessionKey='sess_1')
    renderHook({
      floatingSessionKey: '',
      activeSessionKey: 'sess_1',
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    // Settings closes -> floatingSessionKey becomes 'sess_1', activeSessionKey unchanged
    renderHook({
      floatingSessionKey: 'sess_1',
      activeSessionKey: 'sess_1',
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    // User manually selects another session -> activeSessionKey changes to 'sess_2'
    renderHook({
      floatingSessionKey: 'sess_2',
      activeSessionKey: 'sess_2',
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    renderHook({
      floatingSessionKey: 'sess_2',
      activeSessionKey: 'sess_2',
      agentHubSessions: [{ runnerId: 'pc-1', hubSessionId: 'hub-wait' }],
      agentHubHydrated: true,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('routes warm ah:<runnerId>::<hubSessionId> deep-links immediately', () => {
    const win = createAndroidWindow(null);
    const onOpenRemoteSession = vi.fn();
    renderHook({ agentHubSessions: [], onOpenRemoteSession });

    win.dispatch('osmat-open-session', { sessionKey: 'ah:pc-2::hub-77' });
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-2', 'hub-77');
  });

  it('decouples activeSessionKey from blanked floatingSessionKey and stays safe on older APKs', () => {
    const win = createAndroidWindow(null);
    const setActive = vi.fn();
    const setFloating = vi.fn();
    Object.assign(win.OsmatAndroidBridge, { setActiveSessionKey: setActive, setFloatingSessionKey: setFloating });
    renderHook({ activeSessionKey: 'sess_1', floatingSessionKey: 'sess_1' });
    renderHook({ activeSessionKey: 'sess_1', floatingSessionKey: '' });
    expect(setActive).toHaveBeenCalledWith('sess_1');
    expect(setActive).not.toHaveBeenCalledWith('');
    expect(setFloating).toHaveBeenLastCalledWith('');
    resetHookState();
    const legacyFloating = vi.fn();
    Object.assign(createAndroidWindow(null).OsmatAndroidBridge, { setFloatingSessionKey: legacyFloating });
    expect(() => renderHook({ activeSessionKey: 'sess_1', floatingSessionKey: '' })).not.toThrow();
    expect(legacyFloating).toHaveBeenCalledWith('');
  });
});

describe('androidPushSync account-scoped FCM sync', () => {
  it('normalizes trailing slashes and differentiates gateway URL and account identity', () => {
    const a1 = buildAgentHubFcmAccountScope({
      agentHubBaseUrl: 'https://hub-a.example.com/',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***1111',
    });
    const a2 = buildAgentHubFcmAccountScope({
      agentHubBaseUrl: 'https://hub-a.example.com///',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***1111',
    });
    const bSameGateway = buildAgentHubFcmAccountScope({
      agentHubBaseUrl: 'https://hub-a.example.com',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***2222',
    });
    const cOtherGateway = buildAgentHubFcmAccountScope({
      agentHubBaseUrl: 'https://hub-b.example.com',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'tok_***1111',
    });
    expect(a1).toBe(a2);
    expect(a1).not.toBe(bSameGateway);
    expect(a1).not.toBe(cOtherGateway);
  });

  it('triggers new registerAgentHubFcmToken on account switch and gateway switch while agentHubFcmEnabled stays true', async () => {
    const win = createAndroidWindow(null, 'fcm-device-tok');

    // Initial registration on Account A @ Gateway A
    renderHook({
      agentHubFcmEnabled: true,
      agentHubAccountScope: {
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubTokenMasked: 'tok_***aaaa',
      },
    });
    await Promise.resolve();
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    // Same account with trailing slash -> deduplicated (no extra call)
    renderHook({
      agentHubFcmEnabled: true,
      agentHubAccountScope: {
        agentHubBaseUrl: 'https://hub-a.example.com/',
        hasAgentHubAuth: true,
        agentHubTokenMasked: 'tok_***aaaa',
      },
    });
    await Promise.resolve();
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    // Account switch on same gateway -> re-registers
    renderHook({
      agentHubFcmEnabled: true,
      agentHubAccountScope: {
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubTokenMasked: 'tok_***bbbb',
      },
    });
    await Promise.resolve();
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);

    // Gateway switch -> re-registers
    renderHook({
      agentHubFcmEnabled: true,
      agentHubAccountScope: {
        agentHubBaseUrl: 'https://hub-b.example.com',
        hasAgentHubAuth: true,
        agentHubTokenMasked: 'tok_***bbbb',
      },
    });
    await Promise.resolve();
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(3);

    // Token rotation via osmat-fcm-token-ready still re-registers
    win.OsmatAndroidBridge.getFcmStatusJson = () =>
      JSON.stringify({ configured: true, available: true, hasToken: true, token: 'fcm-device-tok-2', deviceName: 'Pixel-Test' });
    win.dispatch('osmat-fcm-token-ready');
    await Promise.resolve();
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(4);
  });

  it('deduplicates direct syncAndroidAgentHubFcmIfEnabled calls per account scope and re-registers on scope change', async () => {
    createAndroidWindow(null, 'fcm-direct-tok');
    const scopeA = { agentHubBaseUrl: 'https://hub-a.example.com', hasAgentHubAuth: true, agentHubTokenMasked: 'tok_1' };
    const scopeB = { agentHubBaseUrl: 'https://hub-a.example.com', hasAgentHubAuth: true, agentHubTokenMasked: 'tok_2' };

    expect(await syncAndroidAgentHubFcmIfEnabled(true, true, false, scopeA)).toBe(true);
    expect(await syncAndroidAgentHubFcmIfEnabled(true, true, false, scopeA)).toBe(true);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(1);

    expect(await syncAndroidAgentHubFcmIfEnabled(true, true, false, scopeB)).toBe(true);
    expect(harness.registerAgentHubFcmToken).toHaveBeenCalledTimes(2);
  });

  it('forwards sessionId, approvalId, and type metadata to FCM and suppresses duplicate web FCM on server-hub (S2)', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    // 1. Direct dispatch forwards sessionId, approvalId, and type metadata to sendFcmPushNotification
    await dispatchOsmatNotification(
      '等待确认：exec_shell',
      '需要确认高风险命令',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: true, ntfyEnabled: false },
      false,
      undefined,
      false,
      { type: 'approval', sessionId: 'sess_42', approvalId: 'appr_99' },
    );
    expect(fcmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: '等待确认：exec_shell',
      body: '需要确认高风险命令',
      type: 'approval',
      sessionId: 'sess_42',
      approvalId: 'appr_99',
      suppressWhenPcActive: true,
    }));

    // 2. On server-hub, local reply/approval notifications suppress duplicate web FCM while preserving ntfy
    fcmSpy.mockClear();
    const serverOwnedPrefs = resolveLocalNotificationPrefs('server-hub', {
      ...DEFAULT_UI_PREFS.notifications,
      fcmEnabled: true,
      ntfyEnabled: true,
      ntfyServer: 'https://ntfy.example.test',
      ntfyTopic: 'osmat-s2',
    });
    expect(serverOwnedPrefs.fcmEnabled).toBe(false);
    expect(serverOwnedPrefs.ntfyEnabled).toBe(true);

    const out = await dispatchOsmatNotification(
      'Osmat · 本地会话',
      '智能体已完成本轮任务回复。',
      serverOwnedPrefs,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_42' },
    );
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(out.ntfySent).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports desktop UI activity for non-Android clients and skips Android clients', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' });
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/' },
      localStorage: { getItem: () => null },
    });

    const sentDesktop = await reportDesktopActivitySignal({
      active: true,
      clientId: 'linux-1',
      focused: true,
      visible: true,
    });
    expect(sentDesktop).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body).toMatchObject({ active: true, clientId: 'linux-1', platform: 'desktop-web', focused: true, visible: true });

    // Android client must never emit desktop activity signals
    fetchSpy.mockClear();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: { requestNotificationPermission: () => true },
      location: { origin: 'http://127.0.0.1:4391', href: 'http://127.0.0.1:4391/' },
    });
    const sentAndroid = await reportDesktopActivitySignal({
      active: true,
      clientId: 'android-1',
      focused: true,
      visible: true,
    });
    expect(sentAndroid).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards trimmed meta.sessionId to Android bridge postAlertNotification for local and AgentHub alerts', async () => {
    const postAlertNotification = vi.fn(() => true);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
      },
    });
    const prefs = { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: false, ntfyEnabled: false };

    const localRes = await dispatchOsmatNotification(
      'Osmat · 本地会话',
      '智能体已完成本轮任务回复。',
      prefs,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: '  sess_local_42  ' },
    );
    expect(localRes.localShown).toBe(true);
    expect(postAlertNotification).toHaveBeenNthCalledWith(
      1,
      'Osmat · 本地会话',
      '智能体已完成本轮任务回复。',
      'sess_local_42',
    );

    const remoteRes = await dispatchOsmatNotification(
      '需要确认 · exec_shell',
      '请确认远程命令',
      prefs,
      false,
      undefined,
      false,
      { type: 'approval', sessionId: 'ah:pc-win-1::hub-99', approvalId: 'appr_1' },
    );
    expect(remoteRes.localShown).toBe(true);
    expect(postAlertNotification).toHaveBeenNthCalledWith(
      2,
      '需要确认 · exec_shell',
      '请确认远程命令',
      'ah:pc-win-1::hub-99',
    );

    const blankRes = await dispatchOsmatNotification(
      'Osmat',
      '无会话提醒',
      prefs,
      false,
      undefined,
      false,
      { type: 'alert', sessionId: '   ' },
    );
    expect(blankRes.localShown).toBe(true);
    expect(postAlertNotification).toHaveBeenNthCalledWith(3, 'Osmat', '无会话提醒');
  });

  it('falls back to two-argument postAlertNotification when legacy Android bridge rejects three arguments', async () => {
    const calls: unknown[][] = [];
    const postAlertNotification = vi.fn((...args: unknown[]) => {
      calls.push(args);
      if (args.length === 3) throw new Error('wrong number of arguments');
      return true;
    });
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
      },
    });

    const res = await dispatchOsmatNotification(
      'Osmat · 旧版 APK',
      '兼容两参桥接',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: false, ntfyEnabled: false },
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_legacy_7' },
    );
    expect(res.localShown).toBe(true);
    expect(calls).toEqual([
      ['Osmat · 旧版 APK', '兼容两参桥接', 'sess_legacy_7'],
      ['Osmat · 旧版 APK', '兼容两参桥接'],
    ]);
  });
});

describe('syncAndroidFcmToHub concurrency and origin-switch fencing', () => {
  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('reuses in-flight promise for identical syncKey when force is false', async () => {
    harness.connectionMode = 'server-hub';
    harness.hubOrigin = 'http://hub-a.local:4391';
    createAndroidWindow(null, 'fcm-hub-tok-1');
    const first = createDeferred<{ ok: boolean; count: number }>();
    const regSpy = vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockReturnValueOnce(first.promise);

    const p1 = syncAndroidFcmToHub(false);
    const p2 = syncAndroidFcmToHub(false);
    expect(regSpy).toHaveBeenCalledTimes(1);

    first.resolve({ ok: true, count: 1 });
    expect(await Promise.all([p1, p2])).toEqual([true, true]);

    // Steady-state cached key skips redundant registration
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(1);
    regSpy.mockRestore();
  });

  it('triggers a fresh registration on mid-flight hubOrigin switch and ignores stale completion', async () => {
    harness.connectionMode = 'server-hub';
    harness.hubOrigin = 'http://hub-a.local:4391';
    createAndroidWindow(null, 'fcm-hub-tok-1');
    const hubADeferred = createDeferred<{ ok: boolean; count: number }>();
    const hubBDeferred = createDeferred<{ ok: boolean; count: number }>();
    const regSpy = vi
      .spyOn(productConfigActions, 'registerFcmDeviceToken')
      .mockReturnValueOnce(hubADeferred.promise)
      .mockReturnValueOnce(hubBDeferred.promise)
      .mockResolvedValueOnce({ ok: true, count: 1 });

    const pA = syncAndroidFcmToHub(false);
    expect(regSpy).toHaveBeenCalledTimes(1);

    // Switch hubOrigin while hub-a registration is still in flight
    harness.hubOrigin = 'http://hub-b.local:4391';
    const pB = syncAndroidFcmToHub(false);
    expect(regSpy).toHaveBeenCalledTimes(2);

    // Newer hub-b finishes first, then stale hub-a resolves later
    hubBDeferred.resolve({ ok: true, count: 1 });
    expect(await pB).toBe(true);
    hubADeferred.resolve({ ok: true, count: 1 });
    expect(await pA).toBe(true);

    // hub-b remains cached (stale hub-a completion did not overwrite lastAutoSyncedHubKey)
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(2);

    // Returning to hub-a must register again rather than trusting stale completion
    harness.hubOrigin = 'http://hub-a.local:4391';
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(3);
    regSpy.mockRestore();
  });

  it('bypasses in-flight promise when force=true and ignores stale earlier completion', async () => {
    harness.connectionMode = 'server-hub';
    harness.hubOrigin = 'http://hub-a.local:4391';
    createAndroidWindow(null, 'fcm-hub-tok-1');
    const first = createDeferred<{ ok: boolean; count: number }>();
    const forced = createDeferred<{ ok: boolean; count: number }>();
    const regSpy = vi
      .spyOn(productConfigActions, 'registerFcmDeviceToken')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(forced.promise)
      .mockResolvedValueOnce({ ok: true, count: 1 });

    const p1 = syncAndroidFcmToHub(false);
    const p2 = syncAndroidFcmToHub(true);
    expect(regSpy).toHaveBeenCalledTimes(2);

    // Newer forced call fails; stale first call succeeds afterwards and must not mark key as synced
    forced.resolve({ ok: false, count: 0 });
    expect(await p2).toBe(false);
    first.resolve({ ok: true, count: 1 });
    expect(await p1).toBe(true);

    // Subsequent call must still register because the latest sequence did not succeed
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(3);
    regSpy.mockRestore();
  });
});

describe('syncAndroidWork concurrent single-turn approvals', () => {
  const baseSession = {
    runnerId: 'pc-1',
    hubSessionId: 'hub-1',
    title: 'Parallel Tools',
    agent: 'codex',
    workspacePath: '.',
    online: true,
    controlConnected: true,
    executionState: 'awaiting_permission',
    currentTurnId: 'turn-1',
    hostGeneration: 'gen-1',
  };
  const baseStore = {
    configured: true,
    fromCache: false,
    sessions: [baseSession],
    activeSession: baseSession,
    activeItems: [],
    activePlanSteps: [],
    runners: [{
      id: 'pc-1', deviceName: 'Studio', online: true, hostGeneration: 'gen-1',
      workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
    }],
  };

  it('advances to the next actionable approval when an earlier same-turn approval is submitting', () => {
    const updates: Array<Record<string, unknown>> = [];
    const tracked = new Map();
    const ap1 = {
      runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1',
      approvalId: 'ap-1', toolName: 'bash', description: 'First', commandPreview: 'npm test',
      decision: { status: 'pending' as const },
    };
    const ap2 = {
      runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1',
      approvalId: 'ap-2', toolName: 'edit_file', description: 'Second', path: 'src/app.ts',
    };
    const wrongTurn = { ...ap2, approvalId: 'ap-wrong-turn', turnId: 'turn-2' };

    syncAndroidWork(
      { ...baseStore, allPendingApprovals: [wrongTurn, ap1, ap2] as never },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      state: 'waiting',
      approval: { id: 'ap-2', turnId: 'turn-1', generation: 'gen-1', tool: 'edit_file', target: 'src/app.ts' },
    });

    // When all matching approvals are submitting, approval clears while state stays waiting
    const ap2Pending = { ...ap2, decision: { status: 'pending' as const } };
    syncAndroidWork(
      { ...baseStore, allPendingApprovals: [ap1, ap2Pending] as never },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
    );
    expect(updates).toHaveLength(2);
    expect(updates[1].state).toBe('waiting');
    expect(updates[1].approval).toBeUndefined();
  });

  it('propagates exact questionId for single waiting_input question and omits when multiple exist', () => {
    const updates: Array<Record<string, unknown>> = [];
    const tracked = new Map();
    const qSession = { ...baseSession, executionState: 'awaiting_input' };
    const qStore = { ...baseStore, sessions: [qSession], activeSession: qSession };
    const qA = { runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1', questionId: 'q-A', prompt: 'A?' };
    const qB = { ...qA, questionId: 'q-B', prompt: 'B?' };

    syncAndroidWork({ ...qStore, allPendingQuestions: [qA] as never }, tracked, p => updates.push(JSON.parse(p)));
    syncAndroidWork({ ...qStore, allPendingQuestions: [qB] as never }, tracked, p => updates.push(JSON.parse(p)));
    syncAndroidWork({ ...qStore, allPendingQuestions: [qA, qB] as never }, tracked, p => updates.push(JSON.parse(p)));
    expect(updates.map(u => [u.state, u.questionId])).toEqual([
      ['waiting_input', 'q-A'],
      ['waiting_input', 'q-B'],
      ['waiting_input', undefined],
    ]);
  });
});