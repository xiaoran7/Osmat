/**
 * Regression tests for Bootstrap SWR memory redaction, connected-mode `osmat.v2.memory`
 * storage guards, and `localMemoryStore` singleton reset on gateway switch / tenant clear.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeclarativeMemoryState } from '@osmat/protocol';
import {
  BOOTSTRAP_SWR_KEY,
  clearBootstrapSwrSnapshot,
  readBootstrapSwrSnapshot,
  resolveBootstrapSwrScopeKey,
  setBootstrapSwrTenantScope,
  writeBootstrapSwrSnapshot,
} from '../src/state/bootstrapSwrCache';
import { LS_PRODUCT_KEYS, type ProductBootstrapPayload } from '../src/state/productAndroidBridge';
import {
  DEFAULT_BUILTIN_AGENTS,
  DEFAULT_HOST_CAPABILITIES,
  DEFAULT_PRODUCT_SETTINGS,
  fetchProductBootstrap,
  mutateProductMemory,
  setStoredGatewayBaseUrl,
} from '../src/state/productApiClient';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import {
  EMPTY_DECLARATIVE_MEMORY,
  getStandaloneMemoryStore,
  mutateStandaloneMemory,
  normalizeProductSettings,
  resetStandaloneMemoryStore,
  sanitizeSettingsForStorage,
} from '../src/state/productSseClient';
import { resetStateForGatewaySwitch, type GatewaySwitchResetDeps } from '../src/state/productGatewaySwitch';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';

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

function stubBrowserWindow(origin = 'http://127.0.0.1:4390') {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const url = new URL(origin);
  vi.stubGlobal('window', {
    localStorage,
    sessionStorage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  return { localStorage, sessionStorage };
}

function makePayload(memory: DeclarativeMemoryState): ProductBootstrapPayload {
  return {
    serverVersion: '2.11.1',
    connectionMode: 'server-hub',
    connectionLabel: '本机服务已就绪',
    hubOrigin: 'http://127.0.0.1:4390',
    androidOrigin: null,
    sessions: [],
    memory,
    skills: [],
    checkpoints: [],
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: DEFAULT_HOST_CAPABILITIES,
    models: [],
    magpieConnected: false,
    androidStatus: null,
    agents: DEFAULT_BUILTIN_AGENTS,
    workspaces: [],
  };
}

function makeGatewaySwitchDeps(): GatewaySwitchResetDeps {
  const noop = () => {};
  return {
    runEpochRef: { current: 0 },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    setLastRunAborted: noop,
    streamingRunRef: { current: null },
    setStreamingRun: noop,
    liveEntriesRef: { current: [] },
    activeRunSettledRef: { current: null },
    queuedBySessionRef: { current: {} },
    setQueuedBySession: noop,
    clearAllApprovals: noop,
    submittingApprovalIdsRef: { current: new Set() },
    approvalSnapshotRef: { current: { issued: 0, settled: new Map() } },
    selectSessionAbortRef: { current: null },
    selectSessionSeqRef: { current: 0 },
    promptCompileSeqRef: { current: 0 },
    setActiveSessionId: noop,
    sessionsRef: { current: [] },
    setSessions: noop,
    setSessionsUnavailable: noop,
    settingsRef: { current: DEFAULT_PRODUCT_SETTINGS },
    setSettings: noop,
    setWorkspaces: noop,
    setSelectedWorkspacePathState: noop,
    workspaceExplicitlyClearedRef: { current: false },
    setHistory: noop,
    setCheckpoints: noop,
    setMemory: noop,
    setSkills: noop,
    setModels: noop,
    composerRef: { current: { agentId: 'osmat', modelId: DEFAULT_PRODUCT_SETTINGS.defaultModelId, effort: '', models: [] } },
    imagesByScopeRef: { current: {} },
    setImagesByScope: noop,
    quotesByScopeRef: { current: {} },
    setQuotesByScope: noop,
    bootstrappedOnceRef: { current: true },
    setSelectedAgentIdState: noop,
    setSelectedModelIdState: noop,
    setEffortLevelState: noop,
    setHarnessModeState: noop,
    setStrengthProfileState: noop,
    setExecutionPlaneState: noop,
    setOsmatHome: noop,
    setCompiledPrompt: noop,
    setServerVersion: noop,
    setHostCapabilities: noop,
    setMagpieConnected: noop,
    setAgents: noop,
    setAndroidStatus: noop,
    hydratedSessionLruRef: { current: [] },
    deletedSessionIdsRef: { current: new Set() },
    setGatewayBaseUrl: noop,
  };
}

afterEach(() => {
  resetStandaloneMemoryStore();
  resetActiveConnectionInfo();
  setBootstrapSwrTenantScope('');
  clearBootstrapSwrSnapshot();
  setStoredGatewayBaseUrl('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Bootstrap SWR memory redaction', () => {
  it('omits plaintext memoryEntries and userEntries on write while keeping counts, limits, and updatedAt', () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    const sensitiveMemory: DeclarativeMemoryState = {
      memoryEntries: ['Private architecture decision', 'Internal deployment note'],
      userEntries: ['User timezone Asia/Shanghai', 'Prefers concise Chinese replies'],
      memoryChars: 53,
      memoryLimit: 2200,
      userChars: 58,
      userLimit: 1375,
      updatedAt: '2026-12-25T10:00:00Z',
    };

    writeBootstrapSwrSnapshot(makePayload(sensitiveMemory), sanitizeSettingsForStorage);

    const raw = localStorage.getItem(BOOTSTRAP_SWR_KEY);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain('Private architecture decision');
    expect(raw).not.toContain('User timezone Asia/Shanghai');

    const parsed = JSON.parse(raw!) as { memory: DeclarativeMemoryState };
    expect(parsed.memory).toEqual({
      memoryEntries: [],
      userEntries: [],
      memoryChars: 53,
      memoryLimit: 2200,
      userChars: 58,
      userLimit: 1375,
      updatedAt: '2026-12-25T10:00:00Z',
    });

    const hydrated = readBootstrapSwrSnapshot({
      normalizeSettings: normalizeProductSettings,
      defaultCaps: DEFAULT_HOST_CAPABILITIES,
      defaultAgents: DEFAULT_BUILTIN_AGENTS,
    });
    expect(hydrated?.memory).toEqual(parsed.memory);
  });

  it('strips legacy plaintext memoryEntries and userEntries when reading older cached snapshots', () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    localStorage.setItem(
      BOOTSTRAP_SWR_KEY,
      JSON.stringify({
        cachedAt: Date.now(),
        scopeKey: resolveBootstrapSwrScopeKey(),
        serverVersion: '2.10.0',
        connectionMode: 'server-hub',
        connectionLabel: '本机服务已就绪',
        sessions: [],
        memory: {
          memoryEntries: ['Legacy cached memory secret'],
          userEntries: ['Legacy cached user secret'],
          memoryChars: 27,
          memoryLimit: 2400,
          userChars: 25,
          userLimit: 1500,
          updatedAt: '2026-12-20T08:00:00Z',
        },
        settings: {},
      }),
    );

    const hydrated = readBootstrapSwrSnapshot({
      normalizeSettings: normalizeProductSettings,
      defaultCaps: DEFAULT_HOST_CAPABILITIES,
      defaultAgents: DEFAULT_BUILTIN_AGENTS,
    });

    expect(hydrated?.memory).toEqual({
      memoryEntries: [],
      userEntries: [],
      memoryChars: 27,
      memoryLimit: 2400,
      userChars: 25,
      userLimit: 1500,
      updatedAt: '2026-12-20T08:00:00Z',
    });
  });
});

describe('Standalone memory store reset on tenant clear and gateway switch', () => {
  it('clearPlatformTenantCaches resets localMemoryStore and removes osmat.v2.memory', async () => {
    const { localStorage } = stubBrowserWindow('https://platform.example.com');
    await mutateStandaloneMemory(
      { action: 'add', target: 'MEMORY.md', content: 'Tenant A confidential memory' },
      'browser-local',
    );
    await mutateStandaloneMemory(
      { action: 'add', target: 'USER.md', content: 'Tenant A private profile' },
      'browser-local',
    );
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toContain('Tenant A confidential memory');
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toHaveLength(1);

    clearPlatformTenantCaches();

    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
    const afterState = (await getStandaloneMemoryStore()).getState();
    expect(afterState.memoryEntries).toEqual([]);
    expect(afterState.userEntries).toEqual([]);
  });

  it('resetStateForGatewaySwitch resets localMemoryStore and removes osmat.v2.memory', async () => {
    const { localStorage } = stubBrowserWindow('http://127.0.0.1:4390');
    await getStandaloneMemoryStore({
      memoryRaw: 'Gateway A private memory',
      userRaw: 'Gateway A private user note',
    });
    localStorage.setItem(
      LS_PRODUCT_KEYS.memory,
      JSON.stringify({ memoryRaw: 'Gateway A private memory', userRaw: 'Gateway A private user note' }),
    );
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toHaveLength(1);

    resetStateForGatewaySwitch(makeGatewaySwitchDeps(), 'https://gateway-b.example.com');

    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
    const afterState = (await getStandaloneMemoryStore()).getState();
    expect(afterState.memoryEntries).toEqual([]);
    expect(afterState.userEntries).toEqual([]);
  });
});

describe('Connected-mode memory persistence and bootstrap hygiene', () => {
  it('android-standalone mutateProductMemory posts to /v1/memory without writing plaintext to osmat.v2.memory', async () => {
    const { localStorage } = stubBrowserWindow('http://127.0.0.1:4391');
    localStorage.setItem(
      LS_PRODUCT_KEYS.memory,
      JSON.stringify({ memoryRaw: 'stale legacy memory', userRaw: 'stale legacy user' }),
    );
    setActiveConnectionInfo({
      mode: 'android-standalone',
      hubOrigin: 'http://127.0.0.1:4391',
      androidOrigin: 'http://127.0.0.1:4391',
    });
    await getStandaloneMemoryStore({ memoryRaw: 'Initial phone memory', userRaw: '' });

    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      posted.push({
        url: String(input),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return Response.json({ ok: true });
    });

    const memRes = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Android SecureConfigStore secret',
    });
    const userRes = await mutateProductMemory({
      action: 'add',
      target: 'USER.md',
      content: 'Android user preference',
    });

    expect(memRes.ok).toBe(true);
    expect(userRes.ok).toBe(true);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
    expect(posted).toHaveLength(2);
    expect(posted[0]?.url).toBe('http://127.0.0.1:4391/v1/memory');
    expect(String(posted[0]?.body.memoryMd)).toContain('Android SecureConfigStore secret');
    expect(posted[1]?.url).toBe('http://127.0.0.1:4391/v1/memory');
    expect(String(posted[1]?.body.userMd)).toContain('Android user preference');
  });

  it('server-hub bootstrap uses EMPTY_DECLARATIVE_MEMORY when memory is omitted and clears stale osmat.v2.memory', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    setStoredGatewayBaseUrl('https://hub.example.com');
    localStorage.setItem(
      LS_PRODUCT_KEYS.memory,
      JSON.stringify({ memoryRaw: 'Stale local memory', userRaw: 'Stale local user' }),
    );
    await getStandaloneMemoryStore({ memoryRaw: 'Stale singleton memory', userRaw: '' });

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://hub.example.com/v1/product/bootstrap')) {
        return Response.json({
          ok: true,
          version: '2.11.1',
          sessions: [],
          models: [],
          settings: {},
          workspaces: [],
          skills: [],
          checkpoints: [],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    });

    const payload = await fetchProductBootstrap();
    expect(payload.connectionMode).toBe('server-hub');
    expect(payload.memory).toEqual(EMPTY_DECLARATIVE_MEMORY);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
  });

  it('android-standalone bootstrap clears stale osmat.v2.memory and redacts SWR cache while hydrating in-memory state', async () => {
    const { localStorage } = stubBrowserWindow('http://127.0.0.1:4391');
    localStorage.setItem(
      LS_PRODUCT_KEYS.memory,
      JSON.stringify({ memoryRaw: 'Stale old build memory', userRaw: 'Stale old build user' }),
    );

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/android/status')) {
        return Response.json({ ok: true, version: '2.11.1', config: {} });
      }
      if (url.includes('/v1/sessions')) {
        return Response.json({ ok: true, sessions: [] });
      }
      if (url.endsWith('/v1/memory')) {
        return Response.json({
          ok: true,
          memoryMd: 'Native Android Secret Memory',
          userMd: 'Native Android User Note',
        });
      }
      if (url.endsWith('/v1/skills')) {
        return Response.json({ ok: true, skills: [] });
      }
      return Response.json({ ok: false }, { status: 404 });
    });

    const payload = await fetchProductBootstrap();
    expect(payload.connectionMode).toBe('android-standalone');
    expect(payload.memory.memoryEntries).toEqual(['Native Android Secret Memory']);
    expect(payload.memory.userEntries).toEqual(['Native Android User Note']);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();

    const rawSwr = localStorage.getItem(BOOTSTRAP_SWR_KEY);
    expect(rawSwr).not.toBeNull();
    expect(rawSwr).not.toContain('Native Android Secret Memory');
    expect(rawSwr).not.toContain('Native Android User Note');
    const parsedSwr = JSON.parse(rawSwr!) as { memory: DeclarativeMemoryState };
    expect(parsedSwr.memory.memoryEntries).toEqual([]);
    expect(parsedSwr.memory.userEntries).toEqual([]);
    expect(parsedSwr.memory.memoryChars).toBe('Native Android Secret Memory'.length);
    expect(parsedSwr.memory.userChars).toBe('Native Android User Note'.length);
  });

  it('browser-local offline preview retains osmat.v2.memory persistence while server-hub never writes plaintext', async () => {
    const { localStorage } = stubBrowserWindow('http://127.0.0.1:5173');
    setActiveConnectionInfo({ mode: 'browser-local', hubOrigin: '', androidOrigin: null });

    const offlineRes = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Offline preview note',
    });
    expect(offlineRes.ok).toBe(true);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toContain('Offline preview note');

    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'https://hub.example.com', androidOrigin: null });
    vi.stubGlobal('fetch', async () => Response.json({ ok: false }, { status: 500 }));
    await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Server hub secret fallback',
    });
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
  });
});
