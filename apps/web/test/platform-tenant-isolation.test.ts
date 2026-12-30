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
import {
  getPendingPreferenceCount,
  getRemoteComposerSyncStatus,
  rememberRemoteSession,
  resetRemotePreferenceStateForTest,
  setRemotePreferenceScope,
  syncPendingChoices,
  syncSessionChoice,
} from '../src/state/remoteSessionPreferences';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  buildDraftStorageKey,
  createSharedDraftSync,
  getDraftEndpointCapability,
  resetDraftEndpointCapabilities,
} from '../src/state/useSharedDraft';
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
  };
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
}

describe('Platform gateway tenant cache isolation', () => {
  let localStorage: Storage;
  let sessionStorage: Storage;

  beforeEach(() => {
    localStorage = createMemoryStorage();
    sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', makeFakeWindow(localStorage, sessionStorage));
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
    clearAgentHubInsightsCache();
    clearCachedRemoteSessionEvents();
    clearAllQuestionDrafts();
    resetArchivedRemoteSessionCacheForTests();
    resetRemotePreferenceStateForTest();
    resetDraftEndpointCapabilities();
  });

  afterEach(() => {
    activeHarness = null;
    clearAgentHubInsightsCache();
    clearCachedRemoteSessionEvents();
    clearAllQuestionDrafts();
    resetArchivedRemoteSessionCacheForTests();
    resetRemotePreferenceStateForTest();
    resetDraftEndpointCapabilities();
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

  it('ignores stale in-flight composer sync 404 after clearPlatformTenantCaches() and isolates in-flight locks across generations', async () => {
    const endpoint = 'https://inflight-reset.example.test';
    const scopeA = { endpoint, account: 'acct-alice', explicitAccount: true };
    const session = { runnerId: 'pc', hubSessionId: 'hub-inflight', composer: null };
    const choice = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };

    let resolveOld!: (res: Response) => void;
    let resolveNew!: (res: Response) => void;
    const oldFetchPromise = new Promise<Response>((resolve) => { resolveOld = resolve; });
    const newFetchPromise = new Promise<Response>((resolve) => { resolveNew = resolve; });
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldFetchPromise)
      .mockReturnValueOnce(newFetchPromise);
    vi.stubGlobal('fetch', fetchMock);

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-inflight', choice, { effort: 'high' });
    const onOldFailure = vi.fn();
    const oldSync = syncSessionChoice(session, onOldFailure, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Tenant cache reset runs while the previous generation's composer sync is still in-flight.
    clearPlatformTenantCaches();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');

    // Re-login to the same logical scope and start a new sync before the old request settles.
    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-inflight', choice, { effort: 'high' });
    const newSync = syncSessionChoice(session, undefined, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Late 404 from the previous generation must not mark unsupported, invoke onFailure, or release the new in-flight lock.
    resolveOld(Response.json({ error: 'route_not_found' }, { status: 404 }));
    await oldSync;
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');
    expect(onOldFailure).not.toHaveBeenCalled();

    // New generation's in-flight lock must still deduplicate concurrent calls until newSync finishes.
    await syncSessionChoice(session, undefined, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveNew(Response.json({
      composer: { revision: 2, model: 'o3', effort: 'high', permissionMode: 'auto' },
    }));
    await newSync;
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('supported');
  });

  it('ignores stale in-flight draft sync 404 after clearPlatformTenantCaches()', async () => {
    const endpoint = 'https://inflight-draft-reset.example.test';
    const scopeA = { endpoint, account: 'acct-alice', explicitAccount: true };
    const path = '/sessions/pc/hub-draft-inflight/queue';
    let rejectOld!: (err: unknown) => void;
    const oldRequest = new Promise<{ revision: number; text: string }>((_resolve, reject) => {
      rejectOld = reject;
    });
    const noop = () => {};
    const eng = createSharedDraftSync({
      path,
      storageKey: buildDraftStorageKey(path, scopeA),
      endpoint,
      getText: () => 'draft text',
      setText: noop,
      onConflict: noop,
      onStatus: noop,
      requestFn: () => oldRequest,
    });
    const reconcilePromise = eng.reconcile();
    clearPlatformTenantCaches();
    rejectOld(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }));
    await reconcilePromise;
    expect(getDraftEndpointCapability(endpoint)).toBe('unknown');
    eng.stop();
  });

  it('blocks pre-dispatch composer preference HTTP POSTs and preserves old pending entries on stale scope completion', async () => {
    const scopeA = { endpoint: 'https://gw-a.example.test', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw-b.example.test', account: 'acct-b', explicitAccount: true };
    const choiceA = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };
    const sessionA = {
      runnerId: 'pc',
      hubSessionId: 'hub-stale-dispatch',
      composer: { revision: 1, model: 'o3', effort: 'low', permissionMode: 'auto' as const },
    } as RemoteSessionInfo;
    const legacySessionA = {
      runnerId: 'pc',
      hubSessionId: 'hub-stale-dispatch',
      composer: undefined,
    } as RemoteSessionInfo;

    const fetchMock = vi.fn(async () => Response.json({
      composer: { revision: 2, model: 'o3', effort: 'high', permissionMode: 'auto' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    // 1. Queue pending composer preference under Account A, then switch active scope to Account B.
    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-stale-dispatch', choiceA, { effort: 'high' });
    expect(getPendingPreferenceCount(scopeA)).toBe(1);

    setRemotePreferenceScope(scopeB);

    // 2. Stale snapshot completion for Account A must neither dispatch HTTP POSTs nor mutate capability/pending state.
    const onFailure = vi.fn();
    syncPendingChoices([sessionA], scopeA);
    syncPendingChoices([legacySessionA], scopeA);
    await syncSessionChoice(sessionA, onFailure, scopeA);
    await syncSessionChoice(legacySessionA, onFailure, scopeA);
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(onFailure).not.toHaveBeenCalled();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');
    expect(getRemoteComposerSyncStatus(scopeB)).toBe('unknown');
    expect(getPendingPreferenceCount(scopeA)).toBe(1);

    // 3. Switching back to Account A flushes the preserved pending preference cleanly.
    setRemotePreferenceScope(scopeA);
    syncPendingChoices([sessionA], scopeA);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(getPendingPreferenceCount(scopeA)).toBe(0));
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('supported');
  });
});
