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
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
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
}));

import {
  buildAgentHubFcmAccountScope,
  DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS,
  parseAndroidDeepLinkSessionKey,
  resetAndroidPushSyncCacheForTest,
  syncAndroidAgentHubFcmIfEnabled,
  useAndroidPushAndDeepLink,
} from '../src/state/androidPushSync';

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
});

