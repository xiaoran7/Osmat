/**
 * Behavioral regression tests for Web Gateway Tenant Cache Isolation (`platform-tenant-isolation.test.ts`).
 * Verifies that `clearPlatformTenantCaches` and `PlatformGatewayShell` account transitions wipe browser
 * storage plus all four module-level in-memory stores (`agenthubInsightsCache`, `agentHubPreload`,
 * `questionDraftStore`, `archivedSessionsStore`) while preserving UI theme/locale preferences and never
 * wiping active session drafts/caches on StrictMode or ErrorBoundary remounts of `useAgentHubEndpoint`.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccountView } from '../src/lib/platformGateway';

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

function flushEffects(h: HookHarness, queue: PendingEffect[]): void {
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

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingPassiveEffects.length = 0;
}

const { mockGatewayContext } = vi.hoisted(() => ({
  mockGatewayContext: {
    current: {
      enabled: false,
      account: null as PlatformAccountView | null,
      setAccount: () => {},
      refreshAccount: async () => null as PlatformAccountView | null,
      signOut: async () => {},
      notifyAuthExpired: () => {},
    },
  },
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (
    target: 'layout' | 'passive',
    create: () => void | (() => void),
    deps?: unknown[],
  ) => {
    if (!activeHarness) return;
    const idx = activeHarness.cursor++;
    const list = target === 'layout' ? activeHarness.pendingLayoutEffects : activeHarness.pendingPassiveEffects;
    list.push({ index: idx, create, deps });
  };
  return {
    ...actual,
    useContext: (ctx: unknown) => {
      if (activeHarness) return mockGatewayContext.current;
      return actual.useContext(ctx as React.Context<unknown>);
    },
    useState: <T,>(initial: T | (() => T)) => {
      if (!activeHarness) return actual.useState(initial);
      const h = activeHarness;
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      if (!activeHarness) return actual.useRef(initial);
      const idx = activeHarness.cursor++;
      if (!activeHarness.refs[idx]) activeHarness.refs[idx] = { current: initial };
      return activeHarness.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      if (!activeHarness) return actual.useMemo(factory, deps);
      const idx = activeHarness.cursor++;
      const prev = activeHarness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        activeHarness.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      if (!activeHarness) return actual.useCallback(fn, deps ?? []);
      const idx = activeHarness.cursor++;
      const prev = activeHarness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        activeHarness.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('passive', create, deps);
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('layout', create, deps);
    },
  };
});

import {
  clearAgentHubInsightsCache,
  fetchCachedRemotePlugins,
  fetchCachedRunnerCapabilities,
  fetchCachedRunnerUsage,
  fetchCachedUsageSummary,
  getCachedRemotePlugins,
  getCachedRunnerCapabilities,
  getCachedRunnerUsage,
  getCachedUsageSummary,
} from '../src/lib/agenthubInsightsCache';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  getComposerText,
  getStreamingDeltaSnapshot,
  lastTurnUsageBySession,
  lastUsageBySession,
  recordSessionRunUsage,
  resetEphemeralTenantStores,
  setComposerTextValue,
  setStreamingDeltaSnapshot,
  subscribeComposerText,
  subscribeStreamingDelta,
} from '../src/state/ephemeralStores';
import { resetStateForGatewaySwitch, type GatewaySwitchResetDeps } from '../src/state/productGatewaySwitch';
import {
  invalidateSessionDraftMirror,
  readSessionDraft,
  resetSessionDraftCacheForTest,
  syncComposerDraftScope,
  useDraftPersistence,
} from '../src/utils/experienceContinuity';
import {
  PlatformGatewayShell,
  performPlatformSignOut,
  recheckPlatformAuthSession,
  resolvePlatformTenantScope,
} from '../src/components/PlatformGatewayShell';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  getRemotePreloadCacheEpoch,
  setActiveRemoteCacheKey,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import {
  getActiveArchiveScope,
  getArchiveSyncCapability,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
} from '../src/state/archivedSessionsStore';
import {
  clearAllQuestionDrafts,
  getOrCreateQuestionCmdId,
  getQuestionCommandMeta,
  getQuestionDraft,
  setQuestionDraft,
} from '../src/state/questionDraftStore';
import { useAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function makeAccount(userId: string, email: string, workspaceOwnerId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email,
      display_name: userId,
      status: 'active',
      created_at: '2026-12-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 5,
      history_days: 30,
      remote_tasks: true,
      team_members: 3,
    },
    workspace: {
      workspace_owner_id: workspaceOwnerId,
      name: `${userId} Workspace`,
      role: 'owner',
      current: true,
    },
  };
}

function makeFakeWindow(localStorage: Storage, sessionStorage: Storage) {
  return {
    localStorage,
    sessionStorage,
    location: { origin: 'https://osmat.example.test', pathname: '/', search: '', hash: '' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
  };
}

function makeGatewaySwitchDeps(): GatewaySwitchResetDeps {
  const noop = () => {};
  const refs: Record<string, { current: unknown }> = {
    composerRef: { current: { models: [] } },
    deletedSessionIdsRef: { current: new Set<string>() },
  };
  return new Proxy({} as GatewaySwitchResetDeps, {
    get(_target, prop: string) {
      if (prop.endsWith('Ref')) {
        return (refs[prop] ??= { current: prop.includes('Seq') || prop.includes('Epoch') ? 0 : null });
      }
      return noop;
    },
  });
}

async function seedUserATenantState(localStorage: Storage, sessionStorage: Storage): Promise<void> {
  // 1. Browser storage (tenant keys + non-tenant UI prefs)
  localStorage.setItem('osmat.v25.agenthub-snapshot-cache', '{"runners":[{"id":"runner-user-a"}]}');
  localStorage.setItem('osmat.v25.stage-state', '{"stage":"remote","lastRemoteTarget":{"runnerId":"runner-user-a","hubSessionId":"sess-a-1"}}');
  localStorage.setItem('osmat.v25.session-drafts', '{"remote:runner-user-a:sess-a-1":"user-a-secret"}');
  localStorage.setItem('osmat.v26.remote-launch-agent', '{"runner-user-a":"codex"}');
  localStorage.setItem('osmat.composer.["target"]', '{"runnerId":"runner-user-a"}');
  localStorage.setItem('osmat.draft-sync:/runners/runner-user-a/sessions/sess-a-1/queue', '{"revision":2}');
  sessionStorage.setItem('osmat.v25.scroll-positions', '{"remote:runner-user-a:sess-a-1":320}');

  localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh","showReasoning":true}');
  localStorage.setItem('osmat.v26.ui-prefs', '{"locale":"zh"}');
  localStorage.setItem('osmat-theme', 'dark');
  localStorage.setItem('osmat-sidebar-width', '300');
  localStorage.setItem('osmat-right-sidebar-width', '340');
  localStorage.setItem('osmat-sidebar-collapsed', 'false');
  localStorage.setItem('osmat-right-sidebar-open', 'true');
  localStorage.setItem('osmat.composer.["workspace"]', '/local/repo');

  // 2. agenthubInsightsCache (all four sub-caches)
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/usage/summary')) {
      return new Response(JSON.stringify({
        period: '7d',
        totals: { totalTokens: 42000, inputTokens: 20000, outputTokens: 22000, cachedTokens: 0, turns: 7, errors: 0, totalCostUsd: 1.5 },
        byRunner: [{ runnerId: 'runner-user-a', totalTokens: 42000 }],
        byDay: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/usage')) {
      return new Response(JSON.stringify({
        runnerId: 'runner-user-a',
        period: '7d',
        totals: { totalTokens: 42000, inputTokens: 20000, outputTokens: 22000, cachedTokens: 0, turns: 7, errors: 0, totalCostUsd: 1.5 },
        byDay: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/capabilities')) {
      return new Response(JSON.stringify({
        runnerId: 'runner-user-a',
        agents: [{ id: 'codex', available: true }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/plugins')) {
      return new Response(JSON.stringify({
        plugins: [{ id: 'plugin-user-a', name: 'Secret Plugin A' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  await fetchCachedUsageSummary('7d', true);
  await fetchCachedRunnerUsage('runner-user-a', '7d', true);
  await fetchCachedRunnerCapabilities('runner-user-a', true);
  await fetchCachedRemotePlugins('runner-user-a', true);

  // 3. agentHubPreload
  setActiveRemoteCacheKey('runner-user-a::sess-a-1');
  setCachedRemoteSessionEvents('runner-user-a', 'sess-a-1', [
    {
      cursor: 11,
      runner_id: 'runner-user-a',
      payload: { type: 'event', event: { kind: 'item/completed', text: 'User A private transcript' } },
    },
  ], 11);

  // 4. questionDraftStore
  const attemptKey = JSON.stringify(['runner-user-a', 'sess-a-1', 'q-user-a']);
  setQuestionDraft(attemptKey, { picked: ['Approve A'], custom: 'Secret answer A', preferCustom: true });
  getOrCreateQuestionCmdId(attemptKey, 'Secret answer A', () => 'cmd-user-a-1');

  // 5. archivedSessionsStore
  await syncRemoteArchives(
    { scope: 'ws-user-a', revision: 4, keys: ['h:runner-user-a:sess-a-1'] },
    [{ id: 'runner-user-a' }],
    async (scope) => ({ scope, revision: 5, keys: ['h:runner-user-a:sess-a-1'] }),
    undefined,
    'https://osmat.example.test',
  );

  // 6. ephemeralStores (composer text, session usage maps, live streaming delta)
  setComposerTextValue('user-a-unsent-composer-text');
  recordSessionRunUsage('sess-a-1', {
    turnsExecuted: 1,
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01 },
    lastTurnUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01 },
  });
  setStreamingDeltaSnapshot({
    runId: 'run-a-1',
    sessionId: 'sess-a-1',
    thinkingText: 'User A thinking',
    assistantText: 'User A reply',
  });
}

function expectZeroUserAData(localStorage: Storage, sessionStorage: Storage): void {
  // Browser storage tenant keys wiped
  expect(localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
  expect(localStorage.getItem('osmat.v25.stage-state')).toBeNull();
  expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
  expect(localStorage.getItem('osmat.v26.remote-launch-agent')).toBeNull();
  expect(localStorage.getItem('osmat.composer.["target"]')).toBeNull();
  expect(localStorage.getItem('osmat.draft-sync:/runners/runner-user-a/sessions/sess-a-1/queue')).toBeNull();
  expect(localStorage.getItem('osmat.archivedRemoteSessions.v1')).toBeNull();
  expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.scope')).toBeNull();
  expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.ws-user-a')).toBeNull();
  expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBeNull();

  // UI preferences preserved
  expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh","showReasoning":true}');
  expect(localStorage.getItem('osmat.v26.ui-prefs')).toBe('{"locale":"zh"}');
  expect(localStorage.getItem('osmat-theme')).toBe('dark');
  expect(localStorage.getItem('osmat-sidebar-width')).toBe('300');
  expect(localStorage.getItem('osmat-right-sidebar-width')).toBe('340');
  expect(localStorage.getItem('osmat-sidebar-collapsed')).toBe('false');
  expect(localStorage.getItem('osmat-right-sidebar-open')).toBe('true');
  expect(localStorage.getItem('osmat.composer.["workspace"]')).toBe('/local/repo');

  // All four in-memory stores wiped
  expect(getCachedUsageSummary('7d')).toBeNull();
  expect(getCachedRunnerUsage('runner-user-a', '7d')).toBeNull();
  expect(getCachedRunnerCapabilities('runner-user-a')).toBeNull();
  expect(getCachedRemotePlugins('runner-user-a')).toBeNull();

  expect(getCachedRemoteSessionEvents('runner-user-a', 'sess-a-1')).toBeNull();

  const attemptKey = JSON.stringify(['runner-user-a', 'sess-a-1', 'q-user-a']);
  expect(getQuestionDraft(attemptKey)).toBeUndefined();
  expect(getQuestionCommandMeta(attemptKey)).toBeUndefined();

  expect(getActiveArchiveScope()).toBe('osmat.archivedRemoteSessions.v1');
  expect(getArchiveSyncCapability().localOnly).toBe(true);
  expect(readArchivedRemoteSessionKeys().size).toBe(0);

  expect(getComposerText()).toBe('');
  expect(lastUsageBySession.size).toBe(0);
  expect(lastTurnUsageBySession.size).toBe(0);
  expect(getStreamingDeltaSnapshot()).toBeNull();
}

describe('Platform gateway tenant cache isolation', () => {
  let localStorage: Storage;
  let sessionStorage: Storage;

  beforeEach(() => {
    localStorage = createMemoryStorage();
    sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', makeFakeWindow(localStorage, sessionStorage));
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: {} as Record<string, string> },
      querySelector: vi.fn(() => null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
    clearAgentHubInsightsCache();
    clearCachedRemoteSessionEvents();
    clearAllQuestionDrafts();
    resetArchivedRemoteSessionCacheForTests();
    resetEphemeralTenantStores();
    resetSessionDraftCacheForTest();
  });

  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
    clearAgentHubInsightsCache();
    clearCachedRemoteSessionEvents();
    clearAllQuestionDrafts();
    resetArchivedRemoteSessionCacheForTests();
    resetEphemeralTenantStores();
    resetSessionDraftCacheForTest();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('wipes browser storage and all four in-memory stores while preserving UI preferences', async () => {
    await seedUserATenantState(localStorage, sessionStorage);

    // Pre-check: all four in-memory stores are populated for User A
    expect(getCachedUsageSummary('7d')).not.toBeNull();
    expect(getCachedRunnerUsage('runner-user-a', '7d')).not.toBeNull();
    expect(getCachedRunnerCapabilities('runner-user-a')).not.toBeNull();
    expect(getCachedRemotePlugins('runner-user-a')).not.toBeNull();
    expect(getCachedRemoteSessionEvents('runner-user-a', 'sess-a-1')).not.toBeNull();
    const attemptKey = JSON.stringify(['runner-user-a', 'sess-a-1', 'q-user-a']);
    expect(getQuestionDraft(attemptKey)?.custom).toBe('Secret answer A');
    expect(getQuestionCommandMeta(attemptKey)?.clientCmdId).toBe('cmd-user-a-1');
    expect(readArchivedRemoteSessionKeys().has('h:runner-user-a:sess-a-1')).toBe(true);

    const epochBefore = getRemotePreloadCacheEpoch();
    clearPlatformTenantCaches();

    expect(getRemotePreloadCacheEpoch()).toBeGreaterThan(epochBefore);
    expectZeroUserAData(localStorage, sessionStorage);
  });

  it('clears legacy-scope in-memory archived session cache on clearPlatformTenantCaches', () => {
    writeArchivedRemoteSessionKeys(new Set(['h:runner-legacy:sess-1']));
    expect(readArchivedRemoteSessionKeys().has('h:runner-legacy:sess-1')).toBe(true);

    clearPlatformTenantCaches();

    expect(localStorage.getItem('osmat.archivedRemoteSessions.v1')).toBeNull();
    expect(readArchivedRemoteSessionKeys().size).toBe(0);
  });

  it('prevents in-flight insights fetch from committing User A data after clearPlatformTenantCaches', async () => {
    let resolveFetch!: (res: Response) => void;
    const inflightFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    vi.stubGlobal('fetch', vi.fn(() => inflightFetch));

    const pending = fetchCachedUsageSummary('7d', true);
    clearPlatformTenantCaches();

    resolveFetch(new Response(JSON.stringify({
      period: '7d',
      totals: { totalTokens: 99999, inputTokens: 1, outputTokens: 1, cachedTokens: 0, turns: 1, errors: 0, totalCostUsd: 9 },
      byRunner: [{ runnerId: 'runner-user-a', totalTokens: 99999 }],
      byDay: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await pending;
    expect(getCachedUsageSummary('7d')).toBeNull();
  });

  it('same-tab User A -> sign-out -> User B sign-in sees zero User A data', async () => {
    await seedUserATenantState(localStorage, sessionStorage);

    // User A signs out via performPlatformSignOut()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/auth/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/usage/summary')) {
        return new Response(JSON.stringify({
          period: '7d',
          totals: { totalTokens: 120, inputTokens: 60, outputTokens: 60, cachedTokens: 0, turns: 1, errors: 0, totalCostUsd: 0.01 },
          byRunner: [{ runnerId: 'runner-user-b', totalTokens: 120 }],
          byDay: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    await performPlatformSignOut();
    expectZeroUserAData(localStorage, sessionStorage);

    // User B signs in within the same tab and loads only User B data
    const userBScope = resolvePlatformTenantScope(makeAccount('user-b', 'b@example.test', 'ws-user-b'));
    expect(userBScope).toBe('user-b:ws-user-b');
    const summaryB = await fetchCachedUsageSummary('7d', false);
    expect(summaryB.ok).toBe(true);
    expect(summaryB.data?.totals.totalTokens).toBe(120);
    expect(getCachedRemoteSessionEvents('runner-user-a', 'sess-a-1')).toBeNull();
    expect(readArchivedRemoteSessionKeys().has('h:runner-user-a:sess-a-1')).toBe(false);
  });

  it('same-tab session expiry (recheckPlatformAuthSession) wipes all User A caches before User B login', async () => {
    await seedUserATenantState(localStorage, sessionStorage);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })));

    const expired = await recheckPlatformAuthSession();
    expect(expired).toBe(true);
    expectZeroUserAData(localStorage, sessionStorage);
  });

  it('preserves active tenant caches and drafts when useAgentHubEndpoint unmounts/remounts (StrictMode or ErrorBoundary retry)', async () => {
    await seedUserATenantState(localStorage, sessionStorage);
    mockGatewayContext.current = {
      enabled: true,
      account: makeAccount('user-a', 'a@example.test', 'ws-user-a'),
      setAccount: () => {},
      refreshAccount: async () => null,
      signOut: async () => {},
      notifyAuthExpired: () => {},
    };

    const gatewayHarness = createHookHarness();
    activeHarness = gatewayHarness;
    useAgentHubEndpoint({ gatewayBaseUrl: 'https://osmat.example.test', agentHubBaseUrl: 'https://osmat.example.test', hasAgentHubAuth: true });
    flushEffects(gatewayHarness, gatewayHarness.pendingLayoutEffects);
    flushEffects(gatewayHarness, gatewayHarness.pendingPassiveEffects);
    activeHarness = null;

    // Simulate React StrictMode mount->unmount->remount or OsmatErrorBoundary retry remount
    unmountHarness(gatewayHarness);

    expect(localStorage.getItem('osmat.v25.session-drafts')).toBe('{"remote:runner-user-a:sess-a-1":"user-a-secret"}');
    expect(localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBe('{"runners":[{"id":"runner-user-a"}]}');
    expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBe('{"remote:runner-user-a:sess-a-1":320}');
    expect(getCachedUsageSummary('7d')).not.toBeNull();
    expect(getCachedRunnerUsage('runner-user-a', '7d')).not.toBeNull();
    expect(getCachedRunnerCapabilities('runner-user-a')).not.toBeNull();
    expect(getCachedRemotePlugins('runner-user-a')).not.toBeNull();
    expect(getCachedRemoteSessionEvents('runner-user-a', 'sess-a-1')).not.toBeNull();
    expect(getQuestionDraft(JSON.stringify(['runner-user-a', 'sess-a-1', 'q-user-a']))?.custom).toBe('Secret answer A');
    expect(readArchivedRemoteSessionKeys().has('h:runner-user-a:sess-a-1')).toBe(true);
  });

  it('PlatformGatewayShell preserves caches across StrictMode mount and clears post-unmount write-backs on account non-null to null transition', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    await seedUserATenantState(localStorage, sessionStorage);

    const userA = makeAccount('user-a', 'a@example.test', 'ws-user-a');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/auth/me')) {
        return new Response(JSON.stringify(userA), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/v1/auth/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const shellHarness = createHookHarness();
    const renderShell = () => {
      shellHarness.cursor = 0;
      activeHarness = shellHarness;
      const el = PlatformGatewayShell({ children: null });
      flushEffects(shellHarness, shellHarness.pendingLayoutEffects);
      flushEffects(shellHarness, shellHarness.pendingPassiveEffects);
      activeHarness = null;
      return el as { props?: { value?: { signOut?: () => Promise<void> } } };
    };

    // 1. Initial boot mount (and StrictMode-like double effect pass while account is undefined)
    renderShell();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 2. Render after /v1/auth/me resolves with User A (account: undefined -> userA)
    const authedEl = renderShell();
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBe('{"remote:runner-user-a:sess-a-1":"user-a-secret"}');
    expect(getCachedUsageSummary('7d')).not.toBeNull();
    expect(getCachedRemoteSessionEvents('runner-user-a', 'sess-a-1')).not.toBeNull();

    // 3. User A signs out; simulate a child unmount cleanup writing back stale data before PlatformGatewayShell effect runs
    const signOut = authedEl.props?.value?.signOut;
    expect(typeof signOut).toBe('function');
    await signOut!();

    // Simulate child unmount write-back occurring between setAccount(null) and PlatformGatewayShell's post-unmount effect
    localStorage.setItem('osmat.v25.session-drafts', '{"remote:runner-user-a:sess-a-1":"unmount-writeback"}');
    setQuestionDraft(
      JSON.stringify(['runner-user-a', 'sess-a-1', 'q-user-a']),
      { picked: [], custom: 'Unmount writeback', preferCustom: true },
    );
    setCachedRemoteSessionEvents('runner-user-a', 'sess-a-1', [
      { cursor: 99, runner_id: 'runner-user-a', payload: { type: 'event' } },
    ], 99);

    // 4. Re-render PlatformGatewayShell with account === null (non-null -> null transition edge)
    renderShell();
    expectZeroUserAData(localStorage, sessionStorage);

    unmountHarness(shellHarness);
  });

  const renderComposer = (h: HookHarness, scopeKey: string, latest: { current: string }, enabled = true) => {
    h.cursor = 0;
    activeHarness = h;
    latest.current = getComposerText();
    syncComposerDraftScope(scopeKey, latest.current, (next) => {
      latest.current = next;
      setComposerTextValue(next);
    });
    useDraftPersistence(scopeKey, getComposerText(), latest, enabled);
    flushEffects(h, h.pendingLayoutEffects);
    flushEffects(h, h.pendingPassiveEffects);
    activeHarness = null;
  };

  it('Welcome -> Welcome tenant switch clears composer state, notifies listeners, and never persists Tenant A text', () => {
    vi.useFakeTimers();
    const composerListener = vi.fn();
    const streamingListener = vi.fn();
    const unsubComposer = subscribeComposerText(composerListener);
    const unsubStreaming = subscribeStreamingDelta(streamingListener);

    const harnessA = createHookHarness();
    const latestA = { current: '' };
    renderComposer(harnessA, 'local:welcome', latestA);
    setComposerTextValue('tenant-a-welcome-secret');
    renderComposer(harnessA, 'local:welcome', latestA);
    vi.advanceTimersByTime(60);

    setStreamingDeltaSnapshot({ runId: 'r1', sessionId: 's1', thinkingText: 't', assistantText: 'a' });
    composerListener.mockClear();
    streamingListener.mockClear();

    clearPlatformTenantCaches();
    expect(composerListener).toHaveBeenCalledTimes(1);
    expect(streamingListener).toHaveBeenCalledTimes(1);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    unmountHarness(harnessA);

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();

    setComposerTextValue('tenant-b-draft');
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(readSessionDraft('local:welcome')).toBe('tenant-b-draft');
    unmountHarness(harnessB);
    unsubComposer();
    unsubStreaming();
  });

  it('Session A -> Welcome tenant switch resets lastActiveDraftScopeKey and cancels pending invalidation debounce', () => {
    vi.useFakeTimers();

    const harnessA = createHookHarness();
    const latestA = { current: '' };
    renderComposer(harnessA, 'local:sess_A', latestA);
    setComposerTextValue('tenant-a-session-secret');
    renderComposer(harnessA, 'local:sess_A', latestA);
    vi.advanceTimersByTime(200);
    expect(readSessionDraft('local:sess_A')).toBe('tenant-a-session-secret');

    clearPlatformTenantCaches();
    unmountHarness(harnessA);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    expect(readSessionDraft('local:sess_A')).toBe('');
    unmountHarness(harnessB);

    // Defensive check: mounted useDraftPersistence seeing draftInvalidationEpoch bump cancels pending timer
    const staleHarness = createHookHarness();
    const staleLatest = { current: 'pre-invalidation-text' };
    const renderDraftOnly = (text: string, enabled = true) => {
      staleHarness.cursor = 0;
      activeHarness = staleHarness;
      useDraftPersistence('local:sess_A', text, staleLatest, enabled);
      flushEffects(staleHarness, staleHarness.pendingLayoutEffects);
      flushEffects(staleHarness, staleHarness.pendingPassiveEffects);
      activeHarness = null;
    };
    renderDraftOnly('pre-invalidation-text', true);
    vi.advanceTimersByTime(60);
    invalidateSessionDraftMirror();
    renderDraftOnly('pre-invalidation-text', true);
    vi.advanceTimersByTime(200);
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    unmountHarness(staleHarness);
  });

  it('resetStateForGatewaySwitch clears ephemeral stores and draft scope without resurrecting Session A draft', () => {
    vi.useFakeTimers();
    syncComposerDraftScope('local:sess_A', '', setComposerTextValue);
    setComposerTextValue('gateway-a-secret');
    recordSessionRunUsage('sess_A', {
      turnsExecuted: 1,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.001 },
      lastTurnUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.001 },
    });
    setStreamingDeltaSnapshot({ runId: 'run-gw-a', sessionId: 'sess_A', thinkingText: '', assistantText: 'hi' });

    resetStateForGatewaySwitch(makeGatewaySwitchDeps(), 'https://gateway-b.example.test');
    expect(getComposerText()).toBe('');
    expect(lastUsageBySession.size).toBe(0);
    expect(lastTurnUsageBySession.size).toBe(0);
    expect(getStreamingDeltaSnapshot()).toBeNull();

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);

    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    expect(readSessionDraft('local:sess_A')).toBe('');
    unmountHarness(harnessB);
  });
});
