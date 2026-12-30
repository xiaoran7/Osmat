/**
 * Behavioral regression tests for preserving endpointKey and writeCache identity
 * across the first unhydrated account hydration (`agenthub-first-hydration-stability.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';

interface HookHarness {
  cursor: number;
  slots: unknown[];
  pendingLayoutEffects: Array<{ idx: number; deps?: readonly unknown[]; fn: () => void | (() => void) }>;
  pendingEffects: Array<{ idx: number; deps?: readonly unknown[]; fn: () => void | (() => void) }>;
  effectCleanups: Map<number, (() => void) | undefined>;
  effectDeps: Map<number, readonly unknown[] | undefined>;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    slots: [],
    pendingLayoutEffects: [],
    pendingEffects: [],
    effectCleanups: new Map(),
    effectDeps: new Map(),
  };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushEffects(h: HookHarness, queue: HookHarness['pendingEffects']): void {
  while (queue.length > 0) {
    const item = queue.shift()!;
    const prevDeps = h.effectDeps.get(item.idx);
    if (h.effectDeps.has(item.idx) && !depsChanged(prevDeps, item.deps)) continue;
    h.effectCleanups.get(item.idx)?.();
    h.effectDeps.set(item.idx, item.deps);
    const cleanup = item.fn();
    h.effectCleanups.set(item.idx, typeof cleanup === 'function' ? cleanup : undefined);
  }
}

function unmountHarness(h: HookHarness): void {
  for (const cleanup of h.effectCleanups.values()) cleanup?.();
  h.effectCleanups.clear();
  h.effectDeps.clear();
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
    key(index: number) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

function installBrowserEnv(origin = 'http://127.0.0.1:4390') {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const url = new URL(origin);
  const win = {
    localStorage: local,
    sessionStorage: session,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    navigator: { onLine: true },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { hidden: false, addEventListener: () => {}, removeEventListener: () => {} });
  return { win, local, session };
}

function installReactMock(harnessRef: { current: HookHarness }) {
  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        if (!(idx in h.slots)) {
          h.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          h.slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.slots[idx] as T) : next;
        };
        return [h.slots[idx] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        if (!(idx in h.slots)) h.slots[idx] = { current: initial };
        return h.slots[idx] as { current: T };
      },
      useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        const prev = h.slots[idx] as { value: T; deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = fn();
          h.slots[idx] = { value, deps };
          return value;
        }
        return prev.value;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        const prev = h.slots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          h.slots[idx] = { fn, deps };
          return fn;
        }
        return prev.fn;
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        h.pendingLayoutEffects.push({ idx, deps, fn });
      },
      useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        h.pendingEffects.push({ idx, deps, fn });
      },
      useSyncExternalStore: <T,>(_sub: (onStoreChange: () => void) => () => void, getSnapshot: () => T) => getSnapshot(),
    };
  });
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    name: id,
    online: true,
    hostGeneration: `gen-${id}`,
    lastSeenAt: Date.now(),
    workspaces: [],
    candidates: [],
  };
}

function makeSession(runnerId: string, hubSessionId: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    providerSessionId: `prov-${hubSessionId}`,
    agent: 'codex',
    title: `Session ${hubSessionId}`,
    workspacePath: '/repo',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    updatedAt: new Date().toISOString(),
  };
}

function makeSnapshot(runnerId: string, hubSessionId: string): RemoteSessionsSnapshot {
  return {
    configured: true,
    cursor: 10,
    runners: [makeRunner(runnerId)],
    sessions: [makeSession(runnerId, hubSessionId)],
  };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.doUnmock('../src/lib/platformGateway');
  vi.doUnmock('../src/lib/agenthubRemoteClient');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('First account hydration stability', () => {
  it('preserves activeTarget, writeCache identity, 1.0x /v3/remote/sessions and 1.0x SSE subscribes across N=5 cold boots', async () => {
    const TRIALS = 5;
    let activeTargetSurvivals = 0;
    let totalSnapshotCalls = 0;
    let totalSseSubscribes = 0;
    let totalSseTeardowns = 0;
    let writeCacheIdentityMatches = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      installBrowserEnv('http://127.0.0.1:4390');
      vi.resetModules();

      const storeH = createHookHarness();
      const epH = createHookHarness();
      const harnessRef = { current: storeH };
      installReactMock(harnessRef);

      vi.doMock('../src/lib/platformGateway', async () => {
        const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
        return {
          ...actual,
          isPlatformGatewayBuild: () => false,
          usePlatformGateway: () => ({ enabled: false, account: null }),
        };
      });

      let snapshotCalls = 0;
      let sseSubscribes = 0;
      let sseTeardowns = 0;

      vi.doMock('../src/lib/agenthubRemoteClient', async () => {
        const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
        return {
          ...actual,
          fetchRemoteSessionsSnapshot: vi.fn(() => {
            snapshotCalls += 1;
            return Promise.resolve(makeSnapshot(`runner-${trial}`, `sess-${trial}`));
          }),
          fetchRemoteSessionHistory: vi.fn(() => Promise.resolve({ events: [], commands: [], hasMore: false })),
          subscribeRemoteStream: vi.fn(() => {
            sseSubscribes += 1;
            return () => {
              sseTeardowns += 1;
            };
          }),
          resetRemoteStreamAuthBlocks: vi.fn(),
          reviveRemoteStreams: vi.fn(),
        };
      });

      const apiMod = await import('../src/state/productApiClient');
      const epMod = await import('../src/state/useAgentHubEndpoint');
      const storeMod = await import('../src/state/useAgentHubStore');

      const gatewayUrl = 'https://gateway-cold.example.test';
      apiMod.setStoredGatewayBaseUrl(gatewayUrl);
      const unhydrated = { gatewayBaseUrl: gatewayUrl };
      const hydrated = {
        gatewayBaseUrl: gatewayUrl,
        agentHubBaseUrl: 'https://hub-cold.example.test',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: `fp-cold-${trial}`,
      };
      const target = { runnerId: `runner-${trial}`, hubSessionId: `sess-${trial}` };

      const renderEp = (settings: typeof unhydrated | typeof hydrated) => {
        harnessRef.current = epH;
        epH.cursor = 0;
        const res = epMod.useAgentHubEndpoint(settings);
        flushEffects(epH, epH.pendingLayoutEffects);
        flushEffects(epH, epH.pendingEffects);
        return res;
      };
      const renderStore = (settings: typeof unhydrated | typeof hydrated) => {
        harnessRef.current = storeH;
        storeH.cursor = 0;
        const res = storeMod.useAgentHubStore({ ...settings, initialTarget: target, onToast: vi.fn() });
        flushEffects(storeH, storeH.pendingLayoutEffects);
        flushEffects(storeH, storeH.pendingEffects);
        return res;
      };

      // Step 1: Cold boot mount (no cache, account === undefined)
      const ep0 = renderEp(unhydrated);
      const s0 = renderStore(unhydrated);
      await Promise.resolve();
      await Promise.resolve();
      // Re-render after initial snapshot sets configured=true so SSE subscribes
      const s0Configured = renderStore(unhydrated);
      expect(s0.endpointKey).toBe('0');
      expect(s0Configured.configured).toBe(true);
      expect(sseSubscribes).toBe(1);
      expect(sseTeardowns).toBe(0);

      // Step 2: Bootstrap hydrates account from undefined -> concrete hash
      const ep1 = renderEp(hydrated);
      const s1 = renderStore(hydrated);
      const s1Settled = renderStore(hydrated);

      if (ep0.writeCache === ep1.writeCache) writeCacheIdentityMatches += 1;
      expect(ep1.endpointKey).toBe('0');
      expect(ep1.draftScope.account).toBeTruthy();
      expect(s1.endpointKey).toBe('0');
      if (s1Settled.activeTarget?.hubSessionId === target.hubSessionId) {
        activeTargetSurvivals += 1;
      }

      totalSnapshotCalls += snapshotCalls;
      totalSseSubscribes += sseSubscribes;
      totalSseTeardowns += sseTeardowns;

      unmountHarness(epH);
      unmountHarness(storeH);
    }

    expect(activeTargetSurvivals).toBe(TRIALS);
    expect(writeCacheIdentityMatches).toBe(TRIALS);
    expect(totalSnapshotCalls).toBe(TRIALS);
    expect(totalSseSubscribes).toBe(TRIALS);
    expect(totalSseTeardowns).toBe(0);
  });

  it('triggers exactly 1 reset on gateway switch A -> B with 0 double-resets when Gateway B hydrates (N=5 trials)', async () => {
    const TRIALS = 5;
    let doubleResetCount = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      installBrowserEnv('http://127.0.0.1:4390');
      vi.resetModules();

      const epH = createHookHarness();
      const harnessRef = { current: epH };
      installReactMock(harnessRef);

      vi.doMock('../src/lib/platformGateway', async () => {
        const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
        return {
          ...actual,
          isPlatformGatewayBuild: () => false,
          usePlatformGateway: () => ({ enabled: false, account: null }),
        };
      });

      const apiMod = await import('../src/state/productApiClient');
      const epMod = await import('../src/state/useAgentHubEndpoint');
      const fsmMod = await import('../src/state/agentHubFsm');

      const onEndpointChange = vi.fn();
      const renderEp = (settings: Parameters<typeof epMod.useAgentHubEndpoint>[0]) => {
        harnessRef.current = epH;
        epH.cursor = 0;
        const res = epMod.useAgentHubEndpoint(settings, onEndpointChange);
        flushEffects(epH, epH.pendingLayoutEffects);
        flushEffects(epH, epH.pendingEffects);
        return res;
      };

      // Hydrated on Gateway A
      const gwA = 'https://gateway-a.example.test';
      const gwB = 'https://gateway-b.example.test';
      apiMod.setStoredGatewayBaseUrl(gwA);
      const epA = renderEp({
        gatewayBaseUrl: gwA,
        agentHubBaseUrl: 'https://hub-a.example.test',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-a',
      });
      expect(epA.endpointKey).toBe('0');
      expect(onEndpointChange).toHaveBeenCalledTimes(0);

      // Switch to Gateway B -> settings reset to DEFAULT_PRODUCT_SETTINGS (account === undefined)
      apiMod.setStoredGatewayBaseUrl(gwB);
      const epBUnhydrated = renderEp({ gatewayBaseUrl: gwB });
      expect(epBUnhydrated.endpointKey).toBe('1');
      expect(onEndpointChange).toHaveBeenCalledTimes(1);

      // Stale Gateway A writeCache closure must still be fenced after hub switch
      epA.writeCache({
        cachedAt: Date.now(),
        configured: true,
        cursor: 99,
        runners: [makeRunner('stale-runner-a')],
        sessions: [],
      });
      expect(fsmMod.readCachedAgentHubSnapshot()).toBeNull();

      // Gateway B bootstrap hydrates account -> must NOT trigger a second reset
      const epBHydrated = renderEp({
        gatewayBaseUrl: gwB,
        agentHubBaseUrl: 'https://hub-b.example.test',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-b',
      });
      expect(epBHydrated.writeCache).toBe(epBUnhydrated.writeCache);
      if (epBHydrated.endpointKey !== '1' || onEndpointChange.mock.calls.length !== 1) {
        doubleResetCount += 1;
      }

      // writeCache from Gateway B writes the newly hydrated account identity into cache
      epBHydrated.writeCache({
        cachedAt: Date.now(),
        configured: true,
        cursor: 12,
        runners: [makeRunner('runner-b')],
        sessions: [],
      });
      const cached = fsmMod.readCachedAgentHubSnapshot();
      expect(cached?.endpoint?.account).toBe(epBHydrated.draftScope.account);

      unmountHarness(epH);
    }

    expect(doubleResetCount).toBe(0);
  });

  it('still resets on warm-cache account mismatch, post-hydration account switch, and logout', async () => {
    installBrowserEnv('http://127.0.0.1:4390');
    vi.resetModules();

    const epH = createHookHarness();
    const harnessRef = { current: epH };
    installReactMock(harnessRef);

    vi.doMock('../src/lib/platformGateway', async () => {
      const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
      return {
        ...actual,
        isPlatformGatewayBuild: () => false,
        usePlatformGateway: () => ({ enabled: false, account: null }),
      };
    });

    const apiMod = await import('../src/state/productApiClient');
    const epMod = await import('../src/state/useAgentHubEndpoint');
    const fsmMod = await import('../src/state/agentHubFsm');

    const gatewayUrl = 'https://gateway-warm.example.test';
    apiMod.setStoredGatewayBaseUrl(gatewayUrl);
    const settingsA = {
      gatewayBaseUrl: gatewayUrl,
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-account-a',
    };
    const settingsB = {
      gatewayBaseUrl: gatewayUrl,
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-account-b',
    };
    const settingsC = {
      gatewayBaseUrl: gatewayUrl,
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-account-c',
    };

    // Seed warm cache belonging to Account A
    fsmMod.writeCachedAgentHubSnapshot({
      endpoint: epMod.computeAgentHubEndpoint(settingsA),
      cachedAt: Date.now(),
      configured: true,
      cursor: 5,
      runners: [makeRunner('runner-a')],
      sessions: [makeSession('runner-a', 'sess-a')],
    });

    const onEndpointChange = vi.fn();
    const renderEp = (settings: Parameters<typeof epMod.useAgentHubEndpoint>[0]) => {
      harnessRef.current = epH;
      epH.cursor = 0;
      const res = epMod.useAgentHubEndpoint(settings, onEndpointChange);
      flushEffects(epH, epH.pendingLayoutEffects);
      flushEffects(epH, epH.pendingEffects);
      return res;
    };

    // Mount unhydrated with Account A warm cache
    const r0 = renderEp({ gatewayBaseUrl: gatewayUrl });
    expect(r0.endpointKey).toBe('0');
    expect(r0.initial.cache).not.toBeNull();
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Hydrate with Account B (warm-cache mismatch) -> MUST reset
    const r1 = renderEp(settingsB);
    expect(r1.endpointKey).toBe('1');
    expect(onEndpointChange).toHaveBeenCalledTimes(1);

    // Post-hydration switch Account B -> Account C -> MUST reset
    const r2 = renderEp(settingsC);
    expect(r2.endpointKey).toBe('2');
    expect(onEndpointChange).toHaveBeenCalledTimes(2);

    // Post-hydration logout Account C -> undefined -> MUST reset
    const r3 = renderEp({ gatewayBaseUrl: gatewayUrl });
    expect(r3.endpointKey).toBe('3');
    expect(onEndpointChange).toHaveBeenCalledTimes(3);

    unmountHarness(epH);
  });
});
