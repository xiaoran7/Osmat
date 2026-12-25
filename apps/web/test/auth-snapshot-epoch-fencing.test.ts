/**
 * Regression tests for aborting & connection-epoch fencing of remote session snapshots
 * across account/workspace switches (`useAgentHubStore` + `useAgentHubEndpoint`):
 * - In-flight Account A `/v3/remote/sessions` response settling in the layout-to-passive
 *   commit window is aborted synchronously in `useLayoutEffect` and fenced by `connectionEpochRef`
 * - Zero Account A runners/sessions in Account B state, zero cross-scope `syncRemoteArchives`
 *   or `syncPendingChoices` writes, and zero Account A cache entries under Account B's hash
 * - Stale `configured: false` response from Account A cannot reset Account B's connection
 * - Captured `writeCache` closure stamps its own `{ hub, account }` identity, never Account B's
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

function cleanupHarness(h: HookHarness) {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingPassiveEffects.length = 0;
}

const {
  mockFetchRemoteSessionsSnapshot,
  mockFetchRemoteRunnerHello,
  mockSubscribeRemoteStream,
  mockSyncRemoteArchives,
  mockDisconnectArchiveSync,
  mockSyncPendingChoices,
  mockSetRemotePreferenceScope,
  mockPreloadRemoteUsageSummary,
  mockGatewayState,
} = vi.hoisted(() => ({
  mockFetchRemoteSessionsSnapshot: vi.fn(),
  mockFetchRemoteRunnerHello: vi.fn(async () => null),
  mockSubscribeRemoteStream: vi.fn(() => () => {}),
  mockSyncRemoteArchives: vi.fn(async () => {}),
  mockDisconnectArchiveSync: vi.fn(),
  mockSyncPendingChoices: vi.fn(),
  mockSetRemotePreferenceScope: vi.fn(),
  mockPreloadRemoteUsageSummary: vi.fn(),
  mockGatewayState: {
    enabled: true,
    account: {
      user: { user_id: 'user-A' },
      workspace: { workspace_owner_id: 'ws-A' },
    },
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
    useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot);
      return getSnapshot();
    },
  };
});

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => mockGatewayState,
    isPlatformGatewayBuild: () => true,
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    fetchRemoteSessionsSnapshot: (...args: unknown[]) => mockFetchRemoteSessionsSnapshot(...args),
    fetchRemoteRunnerHello: (...args: unknown[]) => mockFetchRemoteRunnerHello(...args),
    subscribeRemoteStream: (...args: unknown[]) => mockSubscribeRemoteStream(...args),
  };
});

vi.mock('../src/lib/agenthubInsightsCache', () => ({
  clearAgentHubInsightsCache: vi.fn(),
  preloadRemoteUsageSummary: (...args: unknown[]) => mockPreloadRemoteUsageSummary(...args),
}));

vi.mock('../src/state/archivedSessionsStore', () => ({
  syncRemoteArchives: (...args: unknown[]) => mockSyncRemoteArchives(...args),
  disconnectArchiveSync: () => mockDisconnectArchiveSync(),
}));

vi.mock('../src/state/remoteSessionPreferences', () => ({
  resetRemoteComposerCapabilities: vi.fn(),
  setRemotePreferenceScope: (...args: unknown[]) => mockSetRemotePreferenceScope(...args),
  syncPendingChoices: (...args: unknown[]) => mockSyncPendingChoices(...args),
}));

vi.mock('../src/utils/experienceContinuity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/experienceContinuity')>();
  return {
    ...actual,
    useNetworkStatus: () => ({ online: true, lastChangedAt: 0 }),
  };
});

import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';
import { readCachedAgentHubSnapshot } from '../src/state/agentHubFsm';
import { computeAgentHubEndpoint, useAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    name: `PC-${id}`,
    online: true,
    hostGeneration: `gen-${id}`,
    hasFullDiscovery: true,
    models: [],
    workspaces: [],
    candidates: [],
    availableAgents: [],
  };
}

function makeSession(runnerId: string, hubSessionId: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    providerSessionId: `prov-${hubSessionId}`,
    agent: 'codex',
    title: `Session ${hubSessionId}`,
    cwd: '/workspace',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    updatedAtMs: 1_700_000_000_000,
  } as RemoteSessionInfo;
}

describe('Snapshot abort and connection-epoch fencing across account switches', () => {
  const storage = new Map<string, string>();
  let harness: HookHarness;

  beforeEach(() => {
    storage.clear();
    const localStorageMock = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => { storage.clear(); },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorageMock });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: localStorageMock,
        location: { origin: 'https://osmat.example.org', href: 'https://osmat.example.org/' },
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    harness = createHookHarness();
    activeHarness = harness;
    mockFetchRemoteSessionsSnapshot.mockReset();
    mockFetchRemoteRunnerHello.mockReset();
    mockSubscribeRemoteStream.mockReset().mockReturnValue(() => {});
    mockSyncRemoteArchives.mockReset();
    mockDisconnectArchiveSync.mockReset();
    mockSyncPendingChoices.mockReset();
    mockSetRemotePreferenceScope.mockReset();
    mockPreloadRemoteUsageSummary.mockReset();
    mockGatewayState.enabled = true;
    mockGatewayState.account = {
      user: { user_id: 'user-A' },
      workspace: { workspace_owner_id: 'ws-A' },
    };
  });

  afterEach(() => {
    cleanupHarness(harness);
    activeHarness = null;
  });

  it('aborts and epoch-fences an in-flight Account A snapshot settling between layout and passive effects on switch to Account B', async () => {
    const settingsA = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'aaaa1111bbbb2222',
      onToast: vi.fn(),
    };
    const settingsB = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'cccc3333dddd4444',
      onToast: vi.fn(),
    };
    const endpointB = computeAgentHubEndpoint(settingsB, {
      enabled: true,
      userId: 'user-B',
      workspaceOwnerId: 'ws-B',
    });

    const snapADeferred = deferred<RemoteSessionsSnapshot>();
    const snapBDeferred = deferred<RemoteSessionsSnapshot>();
    const signals: AbortSignal[] = [];

    mockFetchRemoteSessionsSnapshot
      .mockImplementationOnce((_base: unknown, _local: unknown, signal: AbortSignal) => {
        signals.push(signal);
        return snapADeferred.promise;
      })
      .mockImplementationOnce((_base: unknown, _local: unknown, signal: AbortSignal) => {
        signals.push(signal);
        return snapBDeferred.promise;
      });

    const renderStore = (params: typeof settingsA) => {
      harness.cursor = 0;
      return useAgentHubStore(params);
    };

    // 1. Mount Account A and flush layout + passive effects so Account A's snapshot is in flight
    renderStore(settingsA);
    flushQueue(harness, harness.pendingLayoutEffects);
    flushQueue(harness, harness.pendingPassiveEffects);
    expect(mockFetchRemoteSessionsSnapshot).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // 2. Switch to Account B: commit render + layout effects ONLY (before passive useEffect runs)
    mockGatewayState.account = {
      user: { user_id: 'user-B' },
      workspace: { workspace_owner_id: 'ws-B' },
    };
    renderStore(settingsB);
    flushQueue(harness, harness.pendingLayoutEffects);

    // Account A's snapshot request MUST be aborted synchronously during layout commit
    expect(signals[0]?.aborted).toBe(true);

    // 3. Account A's in-flight /v3/remote/sessions response resolves in the layout-to-passive window
    snapADeferred.resolve({
      configured: true,
      cursor: 42,
      runners: [makeRunner('runner-A')],
      sessions: [makeSession('runner-A', 'sess-A')],
      archives: { 'runner-A::sess-A': { archived: true, updatedAt: 100, seq: 1 } },
    });
    await Promise.resolve();
    await Promise.resolve();

    // Zero Account A state, zero cross-scope archive/preference sync, zero Account A cache under Account B
    let storeB = renderStore(settingsB);
    expect(storeB.runners.map((r) => r.id)).toEqual([]);
    expect(storeB.sessions.map((s) => s.hubSessionId)).toEqual([]);
    expect(mockSyncRemoteArchives).not.toHaveBeenCalled();
    expect(mockSyncPendingChoices).not.toHaveBeenCalled();
    const cacheMidSwitch = readCachedAgentHubSnapshot();
    expect(cacheMidSwitch?.runners?.map((r) => r.id) ?? []).not.toContain('runner-A');
    expect(cacheMidSwitch?.sessions?.map((s) => s.hubSessionId) ?? []).not.toContain('sess-A');

    // 4. Passive effects flush: resetConnection runs once and Account B fetches its own snapshot
    flushQueue(harness, harness.pendingPassiveEffects);
    expect(mockDisconnectArchiveSync).toHaveBeenCalledTimes(1);
    expect(mockFetchRemoteSessionsSnapshot).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    // 5. Account B's snapshot resolves cleanly and persists under Account B's endpoint hash
    snapBDeferred.resolve({
      configured: true,
      cursor: 7,
      runners: [makeRunner('runner-B')],
      sessions: [makeSession('runner-B', 'sess-B')],
    });
    await Promise.resolve();
    await Promise.resolve();

    storeB = renderStore(settingsB);
    expect(storeB.runners.map((r) => r.id)).toEqual(['runner-B']);
    expect(storeB.sessions.map((s) => s.hubSessionId)).toEqual(['sess-B']);
    expect(mockSyncPendingChoices).toHaveBeenCalledTimes(1);
    expect(mockSyncPendingChoices.mock.calls[0]?.[1]?.account).toBe(endpointB.account);

    const cacheAfterB = readCachedAgentHubSnapshot();
    expect(cacheAfterB?.endpoint).toEqual(endpointB);
    expect(cacheAfterB?.runners.map((r) => r.id)).toEqual(['runner-B']);
    expect(cacheAfterB?.sessions.map((s) => s.hubSessionId)).toEqual(['sess-B']);
  });

  it('ignores a stale configured:false response from Account A so it cannot reset Account B', async () => {
    const settingsA = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'aaaa1111bbbb2222',
      onToast: vi.fn(),
    };
    const settingsB = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'cccc3333dddd4444',
      onToast: vi.fn(),
    };

    const snapADeferred = deferred<RemoteSessionsSnapshot>();
    const snapBDeferred = deferred<RemoteSessionsSnapshot>();

    mockFetchRemoteSessionsSnapshot
      .mockReturnValueOnce(snapADeferred.promise)
      .mockReturnValueOnce(snapBDeferred.promise);

    const renderStore = (params: typeof settingsA) => {
      harness.cursor = 0;
      return useAgentHubStore(params);
    };

    renderStore(settingsA);
    flushQueue(harness, harness.pendingLayoutEffects);
    flushQueue(harness, harness.pendingPassiveEffects);

    // Switch to Account B and complete both layout and passive effects
    mockGatewayState.account = {
      user: { user_id: 'user-B' },
      workspace: { workspace_owner_id: 'ws-B' },
    };
    renderStore(settingsB);
    flushQueue(harness, harness.pendingLayoutEffects);
    flushQueue(harness, harness.pendingPassiveEffects);

    snapBDeferred.resolve({
      configured: true,
      cursor: 10,
      runners: [makeRunner('runner-B')],
      sessions: [makeSession('runner-B', 'sess-B')],
    });
    await Promise.resolve();
    await Promise.resolve();

    // Now Account A's stale unconfigured response settles
    snapADeferred.resolve({ configured: false, cursor: 0, runners: [], sessions: [] });
    await Promise.resolve();
    await Promise.resolve();

    const storeB = renderStore(settingsB);
    expect(storeB.configured).toBe(true);
    expect(storeB.runners.map((r) => r.id)).toEqual(['runner-B']);
    expect(storeB.sessions.map((s) => s.hubSessionId)).toEqual(['sess-B']);
  });

  it('binds writeCache to its captured { hub, account } identity rather than mutable previous.current', () => {
    const settingsA = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'aaaa1111bbbb2222',
    };
    const settingsB = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'cccc3333dddd4444',
    };

    const endpointA = computeAgentHubEndpoint(settingsA, {
      enabled: true,
      userId: 'user-A',
      workspaceOwnerId: 'ws-A',
    });
    const endpointB = computeAgentHubEndpoint(settingsB, {
      enabled: true,
      userId: 'user-B',
      workspaceOwnerId: 'ws-B',
    });
    expect(endpointA.account).not.toBe(endpointB.account);

    const renderEndpoint = (settings: typeof settingsA) => {
      harness.cursor = 0;
      return useAgentHubEndpoint(settings);
    };

    const resA = renderEndpoint(settingsA);
    flushQueue(harness, harness.pendingLayoutEffects);

    // Switch to Account B and commit layout effect (updates previous.current to Account B)
    mockGatewayState.account = {
      user: { user_id: 'user-B' },
      workspace: { workspace_owner_id: 'ws-B' },
    };
    const resB = renderEndpoint(settingsB);
    flushQueue(harness, harness.pendingLayoutEffects);
    expect(resB.writeCache).not.toBe(resA.writeCache);

    // Calling the captured Account A writeCache MUST stamp Account A's endpoint, never Account B's
    resA.writeCache({
      cachedAt: Date.now(),
      configured: true,
      cursor: 1,
      runners: [makeRunner('runner-A')],
      sessions: [makeSession('runner-A', 'sess-A')],
    });

    const cached = readCachedAgentHubSnapshot();
    expect(cached?.endpoint).toEqual(endpointA);
    expect(cached?.endpoint?.account).not.toBe(endpointB.account);
  });

  it('clears loading to false when a current snapshot returns configured:false', async () => {
    const settings = {
      gatewayBaseUrl: 'https://osmat.example.org',
      agentHubBaseUrl: '',
      hasAgentHubAuth: false,
      onToast: vi.fn(),
    };
    const snapDeferred = deferred<RemoteSessionsSnapshot>();
    mockFetchRemoteSessionsSnapshot.mockReturnValueOnce(snapDeferred.promise);

    const renderStore = () => {
      harness.cursor = 0;
      return useAgentHubStore(settings);
    };

    renderStore();
    flushQueue(harness, harness.pendingLayoutEffects);
    flushQueue(harness, harness.pendingPassiveEffects);
    expect(renderStore().loading).toBe(true);

    snapDeferred.resolve({ configured: false, cursor: 0, runners: [], sessions: [] });
    await Promise.resolve();
    await Promise.resolve();

    const after = renderStore();
    expect(after.configured).toBe(false);
    expect(after.loading).toBe(false);
  });
});
