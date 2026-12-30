/**
 * Regression tests for runnerless AgentHub deep-link warm-resume snapshot refresh
 * and multi-runner ambiguity rejection (`android-runnerless-deeplink.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
  registerAgentHubFcmToken: vi.fn(async () => ({ ok: true })),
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
    mode: 'android-standalone',
    hubOrigin: 'http://127.0.0.1:4391',
    androidOrigin: 'http://127.0.0.1:4391',
  }),
  resolveHubApiUrl: (path: string) => `http://127.0.0.1:4391${path}`,
  withAndroidLoopbackAuth: (_url: string, init?: RequestInit) => init ?? {},
}));

import {
  resolveRemoteDeepLinkTarget,
  resolveRunnerlessRemoteSession,
} from '../src/lib/remoteDeepLink';
import {
  DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS,
  resetAndroidPushSyncCacheForTest,
  useAndroidPushAndDeepLink,
} from '../src/state/androidPushSync';

type HookParams = Parameters<typeof useAndroidPushAndDeepLink>[0];

const ACCOUNT_A_SCOPE = {
  agentHubBaseUrl: 'https://hub-a.example.com',
  hasAgentHubAuth: true,
  agentHubTokenMasked: 'tok_***aaaa',
};

const ACCOUNT_B_SCOPE = {
  agentHubBaseUrl: 'https://hub-b.example.com',
  hasAgentHubAuth: true,
  agentHubTokenMasked: 'tok_***bbbb',
};

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createAndroidWindow(initialPendingDeepLink: string | null = null) {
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
          hasToken: true,
          token: 'fcm-token-1',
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
    agentHubAccountScope: ACCOUNT_A_SCOPE,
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
  await Promise.resolve();
}

afterEach(() => {
  resetHookState();
  resetAndroidPushSyncCacheForTest();
  harness.registerAgentHubFcmToken.mockReset();
  harness.registerAgentHubFcmToken.mockResolvedValue({ ok: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('resolveRemoteDeepLinkTarget runnerless ambiguity guard', () => {
  it('rejects colliding hubSessionId across distinct runners and accepts unique runner matches', () => {
    const colliding = [
      { runnerId: 'runner-a', hubSessionId: 'hub-shared' },
      { runnerId: 'runner-b', hubSessionId: 'hub-shared' },
    ];
    expect(resolveRunnerlessRemoteSession('hub-shared', colliding)).toEqual({ status: 'ambiguous' });
    expect(resolveRemoteDeepLinkTarget({ runnerId: '', sessionId: 'hub-shared' }, colliding)).toBeNull();
    // Explicit runnerId still resolves deterministically
    expect(resolveRemoteDeepLinkTarget({ runnerId: 'runner-b', sessionId: 'hub-shared' }, colliding)).toEqual({
      runnerId: 'runner-b',
      hubSessionId: 'hub-shared',
    });

    // Duplicate entries for the same runner or blank runnerIds still resolve uniquely
    const deduped = [
      { runnerId: '', hubSessionId: 'hub-only' },
      { runnerId: 'runner-a', hubSessionId: 'hub-only' },
      { runnerId: 'runner-a', hubSessionId: 'hub-only' },
    ];
    expect(resolveRunnerlessRemoteSession('hub-only', deduped)).toEqual({
      status: 'unique',
      session: { runnerId: 'runner-a', hubSessionId: 'hub-only' },
    });
    expect(resolveRemoteDeepLinkTarget({ runnerId: '', sessionId: 'hub-only' }, deduped)).toEqual({
      runnerId: 'runner-a',
      hubSessionId: 'hub-only',
    });
    expect(resolveRemoteDeepLinkTarget({ runnerId: '', sessionId: 'hub-missing' }, deduped)).toBeNull();
  });
});

describe('useAndroidPushAndDeepLink warm-resume refresh and ambiguity rejection', () => {
  it('refreshes snapshot once on warm-resume miss and opens newly discovered unique session immediately without 8s stall', async () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const refreshDeferred = createDeferred<void>();
    const onRefreshSnapshot = vi.fn(() => refreshDeferred.promise);
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'runner-a', hubSessionId: 'hub-existing' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-brand-new' });
    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Refresh completes and populates the newly created session
    refreshDeferred.resolve();
    await flushMicrotasks();
    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [
        { runnerId: 'runner-a', hubSessionId: 'hub-existing' },
        { runnerId: 'runner-a', hubSessionId: 'hub-brand-new' },
      ],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    expect(onOpenRemoteSession).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner-a', 'hub-brand-new');
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Advancing past the 8s timeout must not trigger a stale lobby fallback
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('settles immediately to onOpenAgentHubLobby after warm-resume refresh misses without waiting 8s', async () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const refreshDeferred = createDeferred<void>();
    const onRefreshSnapshot = vi.fn(() => refreshDeferred.promise);
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'runner-a', hubSessionId: 'hub-existing' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-deleted' });
    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    refreshDeferred.resolve();
    await flushMicrotasks();
    vi.advanceTimersByTime(0);

    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Advancing past 8s must not double-fire lobby fallback
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
  });

  it('ignores stale warm-resume refresh completion when accountScopeKey changes mid-flight', async () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const refreshDeferred = createDeferred<void>();
    const onRefreshSnapshot = vi.fn(() => refreshDeferred.promise);
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      agentHubHydrated: true,
      agentHubSessions: [],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-race' });
    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);

    // Account switches to Account B while refresh is still in flight
    renderHook({
      agentHubAccountScope: ACCOUNT_B_SCOPE,
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'runner-b', hubSessionId: 'hub-race' }],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    refreshDeferred.resolve();
    await flushMicrotasks();
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);

    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('does not reuse the previous account refresh when the new account also has a miss', async () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const previous = createDeferred<void>();
    const current = createDeferred<void>();
    const first = renderHook({ onRefreshSnapshot: () => previous.promise });
    win.dispatch('osmat-open-session', { sessionKey: 'ah::earlier' });
    const onRefreshSnapshot = vi.fn(() => current.promise);
    const second = renderHook({ agentHubAccountScope: ACCOUNT_B_SCOPE, onRefreshSnapshot });
    win.dispatch('osmat-open-session', { sessionKey: 'ah::later' });
    expect(onRefreshSnapshot).toHaveBeenCalledOnce();
    previous.resolve();
    await flushMicrotasks();
    vi.advanceTimersByTime(1);
    expect(second.onOpenAgentHubLobby).not.toHaveBeenCalled();
    current.resolve();
    await flushMicrotasks();
    vi.advanceTimersByTime(1);
    expect(first.onOpenAgentHubLobby).not.toHaveBeenCalled();
    expect(second.onOpenAgentHubLobby).toHaveBeenCalledOnce();
  });

  it('does not infer a unique runner from a partial cache before hydration', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::same');
    const cached = [{ runnerId: 'first', hubSessionId: 'same' }];
    const params = renderHook({ agentHubHydrated: false, agentHubSessions: cached });
    expect(params.onOpenRemoteSession).not.toHaveBeenCalled();
    renderHook({ ...params, agentHubHydrated: true, agentHubSessions: [...cached, { runnerId: 'second', hubSessionId: 'same' }] });
    expect(params.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(params.onOpenAgentHubLobby).toHaveBeenCalledOnce();
  });

  it('deduplicates concurrent warm-resume taps into a single-flight refresh and settles only the latest tap', async () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const refreshDeferred = createDeferred<void>();
    const onRefreshSnapshot = vi.fn(() => refreshDeferred.promise);
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-first' });
    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-second' });
    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);

    refreshDeferred.resolve();
    await flushMicrotasks();
    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [
        { runnerId: 'runner-a', hubSessionId: 'hub-first' },
        { runnerId: 'runner-b', hubSessionId: 'hub-second' },
      ],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    vi.advanceTimersByTime(0);

    expect(onOpenRemoteSession).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner-b', 'hub-second');
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('falls back immediately to lobby on colliding runners in hydrated immediate path without refreshing or opening either runner', () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const onRefreshSnapshot = vi.fn();
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [
        { runnerId: 'runner-a', hubSessionId: 'hub-dup' },
        { runnerId: 'runner-b', hubSessionId: 'hub-dup' },
      ],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-dup' });
    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('falls back to lobby on colliding runners in deferred cold-start and post-refresh paths without opening either runner', async () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-dup');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    // Cold start: not yet hydrated
    renderHook({
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Hydration settles with two colliding runners
    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [
        { runnerId: 'runner-a', hubSessionId: 'hub-dup' },
        { runnerId: 'runner-b', hubSessionId: 'hub-dup' },
      ],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Reset and verify warm-resume refresh returning colliding runners also falls back to lobby
    resetHookState();
    const win = createAndroidWindow(null);
    const refreshDeferred = createDeferred<void>();
    const onRefreshSnapshot = vi.fn(() => refreshDeferred.promise);
    onOpenRemoteSession.mockClear();
    onOpenAgentHubLobby.mockClear();

    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-dup' });
    expect(onRefreshSnapshot).toHaveBeenCalledTimes(1);

    refreshDeferred.resolve();
    await flushMicrotasks();
    renderHook({
      agentHubHydrated: true,
      agentHubSessions: [
        { runnerId: 'runner-a', hubSessionId: 'hub-dup' },
        { runnerId: 'runner-b', hubSessionId: 'hub-dup' },
      ],
      onRefreshSnapshot,
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    vi.advanceTimersByTime(0);

    expect(onOpenAgentHubLobby).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });
});
