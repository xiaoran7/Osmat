/**
 * Unit & Contract Tests for Bootstrap SWR Scoping, Gateway Switch Isolation,
 * and Platform Tenant Cache Cleanup (`bootstrap-cache-isolation.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  BOOTSTRAP_SWR_KEY,
  LS_PRODUCT_KEYS,
  clearBootstrapSwrSnapshot,
  resolveBootstrapSwrScopeKey,
  setBootstrapSwrTenantScope,
} from '../src/state/productAndroidBridge';
import {
  GATEWAY_BASE_STORAGE_KEY,
  createProductSession,
  deleteProductSession,
  fetchProductBootstrap,
  fetchProductSession,
  getActiveConnectionInfo,
  readCachedProductBootstrap,
  resolveAndroidNativeUrl,
  setStoredGatewayBaseUrl,
  updateProductSession,
} from '../src/state/productApiClient';
import { performPlatformSignOut } from '../src/components/PlatformGatewayShell';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { mergeBootstrapSessionsPreservingEntries } from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';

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

function makeSession(sessionId: string, title: string, entries: SessionTreeEntry[] = []): PersistentChatSession {
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5',
    harnessMode: 'auto',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-23T00:00:00Z',
    updatedAt: '2026-12-23T00:00:00Z',
    entries,
    todos: [],
  };
}

function makeEntry(id: string, content: string): SessionTreeEntry {
  return {
    id,
    parentId: null,
    timestamp: '2026-12-23T00:00:00Z',
    kind: 'user',
    harnessMode: 'pi-sovereign',
    content,
  };
}

function makeBootstrapJson(label: string, sessions: PersistentChatSession[], workspacePath: string, memoryText: string) {
  return Response.json({
    ok: true,
    version: '2.10.7',
    sessions,
    models: [{ id: `model-${label}`, label: `Model ${label}`, provider: label }],
    settings: { defaultModelId: `model-${label}`, startInstruction: `prompt-${label}` },
    workspaces: [{ id: `ws-${label}`, path: workspacePath, label, exists: true }],
    memory: {
      memoryEntries: [memoryText],
      userEntries: [],
      memoryChars: memoryText.length,
      memoryLimit: 2200,
      userChars: 0,
      userLimit: 1375,
      updatedAt: '2026-12-23T00:00:00Z',
    },
    skills: [],
    checkpoints: [],
  });
}

function stubBrowserWindow(origin = 'http://127.0.0.1:4390') {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const url = new URL(origin);
  const win = {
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
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
  };
  vi.stubGlobal('window', win);
  return { win, localStorage, sessionStorage };
}

afterEach(() => {
  setBootstrapSwrTenantScope('');
  clearBootstrapSwrSnapshot();
  setStoredGatewayBaseUrl('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Bootstrap SWR scoping and cross-gateway rejection', () => {
  it('hydrates same-gateway snapshots with normalized trailing slashes and rejects mismatched gateway, origin, tenant, or unscoped snapshots', async () => {
    const { win, localStorage } = stubBrowserWindow('https://app-a.example.com');
    setStoredGatewayBaseUrl('  https://gateway-a.example.com///  ');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return makeBootstrapJson('A', [makeSession('sess_a', 'Gateway A Session')], '/repo-a', 'Gateway A Secret');
      }
      return Response.json({ ok: false }, { status: 404 });
    });

    const bootA = await fetchProductBootstrap();
    expect(bootA.sessions.map((s) => s.sessionId)).toEqual(['sess_a']);

    const rawSwr = localStorage.getItem(BOOTSTRAP_SWR_KEY);
    expect(rawSwr).not.toBeNull();
    const parsedSwr = JSON.parse(rawSwr!) as { scopeKey?: string };
    expect(parsedSwr.scopeKey).toBe(resolveBootstrapSwrScopeKey());
    expect(parsedSwr.scopeKey).toBe('["https://gateway-a.example.com","https://app-a.example.com",""]');

    // Warm reload on same gateway (with different trailing slash formatting) still hydrates
    localStorage.setItem(GATEWAY_BASE_STORAGE_KEY, 'https://gateway-a.example.com/');
    const cachedSame = readCachedProductBootstrap();
    expect(cachedSame?.sessions.map((s) => s.sessionId)).toEqual(['sess_a']);
    expect(cachedSame?.settings.startInstruction).toBe('prompt-A');
    expect(cachedSame?.workspaces[0]?.path).toBe('/repo-a');
    expect(cachedSame?.memory.memoryEntries).toEqual([]);
    expect(cachedSame?.memory.memoryChars).toBe('Gateway A Secret'.length);
    expect(rawSwr).not.toContain('Gateway A Secret');

    // Switching gatewayBaseUrl to Gateway B immediately rejects Gateway A's snapshot
    setStoredGatewayBaseUrl('https://gateway-b.example.com');
    expect(readCachedProductBootstrap()).toBeNull();

    // Restoring Gateway A but changing window.location.origin rejects snapshot
    setStoredGatewayBaseUrl('https://gateway-a.example.com');
    win.location.origin = 'https://app-b.example.com';
    expect(readCachedProductBootstrap()).toBeNull();

    // Restoring origin but changing active platform tenant scope rejects snapshot
    win.location.origin = 'https://app-a.example.com';
    expect(readCachedProductBootstrap()?.sessions.map((s) => s.sessionId)).toEqual(['sess_a']);
    setBootstrapSwrTenantScope('user-2:ws-beta');
    expect(readCachedProductBootstrap()).toBeNull();

    // Legacy unscoped snapshot (missing scopeKey) is rejected
    setBootstrapSwrTenantScope('');
    const legacy = JSON.parse(rawSwr!) as Record<string, unknown>;
    delete legacy.scopeKey;
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify(legacy));
    expect(readCachedProductBootstrap()).toBeNull();
  });

  it('clearBootstrapSwrSnapshot removes storage key and resets dedupe cache for subsequent identical writes', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    setStoredGatewayBaseUrl('https://gateway-a.example.com');
    vi.stubGlobal('fetch', async () =>
      makeBootstrapJson('A', [makeSession('sess_1', 'One')], '/repo-a', 'Mem A'),
    );

    await fetchProductBootstrap();
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).not.toBeNull();

    clearBootstrapSwrSnapshot();
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).toBeNull();
    expect(readCachedProductBootstrap()).toBeNull();

    // Re-fetching identical payload writes back cleanly instead of being suppressed by stale dedupe state
    await fetchProductBootstrap();
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).not.toBeNull();
    expect(readCachedProductBootstrap()?.sessions.map((s) => s.sessionId)).toEqual(['sess_1']);
  });

  it('clears stale bootstrapInFlight on setStoredGatewayBaseUrl and drops late Gateway A SWR writes', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    setStoredGatewayBaseUrl('https://gateway-a.example.com');

    const deferredA = Promise.withResolvers<Response>();
    const seenUrls: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return deferredA.promise;
      }
      if (url.startsWith('https://gateway-b.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_b', 'Gateway B')], '/repo-b', 'Mem B'));
      }
      return Promise.resolve(Response.json({ ok: false }, { status: 404 }));
    });

    const pendingA = fetchProductBootstrap();
    setStoredGatewayBaseUrl('https://gateway-b.example.com');
    const bootB = await fetchProductBootstrap();

    expect(bootB.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    expect(seenUrls.some((u) => u.startsWith('https://gateway-b.example.com/v1/product/bootstrap'))).toBe(true);

    // Late resolution of Gateway A must not overwrite Gateway B's activeConn, settings cache, or SWR snapshot
    deferredA.resolve(makeBootstrapJson('A', [makeSession('sess_a', 'Gateway A')], '/repo-a', 'Mem A'));
    await pendingA;
    expect(getActiveConnectionInfo()).toMatchObject({ mode: 'server-hub', hubOrigin: 'https://gateway-b.example.com' });
    expect(localStorage.getItem(LS_PRODUCT_KEYS.settings)).toContain('prompt-B');
    expect(localStorage.getItem(LS_PRODUCT_KEYS.settings)).not.toContain('prompt-A');
    expect(readCachedProductBootstrap()?.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).toContain('sess_b');
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).not.toContain('sess_a');
  });

  it('isolates A logout -> B login -> A late bootstrap with colliding sessionId without polluting memory or caches', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    setStoredGatewayBaseUrl('https://gateway-shared.example.com');
    setBootstrapSwrTenantScope('user-a:ws-a');

    const deferredA = Promise.withResolvers<Response>();
    let bootstrapCallCount = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-shared.example.com/v1/product/bootstrap')) {
        bootstrapCallCount += 1;
        if (bootstrapCallCount === 1) return deferredA.promise;
        return Promise.resolve(
          makeBootstrapJson('B', [makeSession('sess_shared', 'Tenant B Session')], '/repo-b', 'Tenant B Memory'),
        );
      }
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    // User A starts bootstrap (remains in flight)
    const pendingA = fetchProductBootstrap();

    // User A signs out and clears tenant scope + caches
    await performPlatformSignOut();

    // User B signs in and completes bootstrap with the SAME sessionId
    setBootstrapSwrTenantScope('user-b:ws-b');
    const bootB = await fetchProductBootstrap();
    expect(bootstrapCallCount).toBe(2);
    expect(bootB.sessions[0]?.sessionId).toBe('sess_shared');
    expect(bootB.sessions[0]?.title).toBe('Tenant B Session');

    // User A's stale bootstrap finally resolves LAST with the same sessionId
    deferredA.resolve(
      makeBootstrapJson('A', [makeSession('sess_shared', 'Tenant A Secret Session')], '/repo-a', 'Tenant A Secret'),
    );
    await pendingA;

    // Memory (activeConn) and caches (LS_PRODUCT_KEYS.settings + BOOTSTRAP_SWR_KEY) must remain exclusively B's
    expect(getActiveConnectionInfo()).toMatchObject({ mode: 'server-hub', hubOrigin: 'https://gateway-shared.example.com' });
    expect(localStorage.getItem(LS_PRODUCT_KEYS.settings)).toContain('prompt-B');
    expect(localStorage.getItem(LS_PRODUCT_KEYS.settings)).not.toContain('prompt-A');
    const cachedB = readCachedProductBootstrap();
    expect(cachedB?.sessions[0]?.sessionId).toBe('sess_shared');
    expect(cachedB?.sessions[0]?.title).toBe('Tenant B Session');
    expect(cachedB?.settings.startInstruction).toBe('prompt-B');
    expect(cachedB?.memory.memoryEntries).toEqual([]);
    expect(cachedB?.memory.memoryChars).toBe('Tenant B Memory'.length);
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).not.toContain('Tenant B Memory');
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).not.toContain('Tenant A Secret');
  });
});

describe('saveGatewayBaseUrl state reset and colliding sessionId isolation', () => {
  it('aborts in-flight history load, clears SWR and session state, and prevents colliding sessionId entry bleed', async () => {
    const { localStorage } = stubBrowserWindow('http://127.0.0.1:4390');
    setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let historySignal: AbortSignal | undefined;
    const deferredHistory = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(
          makeBootstrapJson('A', [makeSession('sess_shared', 'Gateway A Title')], '/repo-a', 'Gateway A Memory'),
        );
      }
      if (url.startsWith('https://gateway-a.example.com/v1/sessions/sess_shared')) {
        historySignal = init?.signal ?? undefined;
        return deferredHistory.promise;
      }
      if (url.startsWith('https://gateway-b.example.com/v1/product/bootstrap')) {
        return Promise.resolve(
          makeBootstrapJson('B', [makeSession('sess_shared', 'Gateway B Title', [])], '/repo-b', 'Gateway B Memory'),
        );
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    // Seed Gateway A SWR so mount hydrates Gateway A
    await fetchProductBootstrap();
    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).toContain('Gateway A Title');

    // Stateful minimal React hook runner to observe real setState transitions across saveGatewayBaseUrl
    vi.resetModules();
    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(initial: T | (() => T)) => {
          const i = stateIdx++;
          if (!(i in stateSlots)) {
            stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
          }
          const setter = (next: T | ((prev: T) => T)) => {
            stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
          };
          return [stateSlots[i] as T, setter] as const;
        },
        useRef: <T,>(initial: T) => {
          const i = refIdx++;
          if (!(i in refSlots)) refSlots[i] = { current: initial };
          return refSlots[i] as { current: T };
        },
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useEffect: () => {},
        useLayoutEffect: () => {},
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const renderStore = (): OsmatProductStore => {
        stateIdx = 0;
        refIdx = 0;
        return useProductStore();
      };

      // Initial render hydrates Gateway A session from SWR, then live bootstrap connects to Gateway A
      let store = renderStore();
      expect(store.sessions[0]?.sessionId).toBe('sess_shared');
      expect(store.sessions[0]?.title).toBe('Gateway A Title');
      await store.refreshBootstrap();
      store = renderStore();

      // Simulate hydrated entries from Gateway A on colliding sessionId
      const gatewayAEntries = [makeEntry('entry_a1', 'Secret message from Gateway A')];
      const sessionsStateIdx = stateSlots.findIndex(
        (v) => Array.isArray(v) && v.length === 1 && (v[0] as PersistentChatSession)?.sessionId === 'sess_shared',
      );
      expect(sessionsStateIdx).toBeGreaterThanOrEqual(0);
      stateSlots[sessionsStateIdx] = [makeSession('sess_shared', 'Gateway A Title', gatewayAEntries)];
      store = renderStore();
      expect(store.sessions[0]?.entries).toEqual(gatewayAEntries);

      // Verify baseline hazard: without clearing prev sessions, mergeBootstrapSessionsPreservingEntries would carry over entries
      const wouldBleed = mergeBootstrapSessionsPreservingEntries(store.sessions, [makeSession('sess_shared', 'Gateway B Title', [])]);
      expect(wouldBleed[0]?.entries).toEqual(gatewayAEntries);

      // Select session to start an in-flight history load on Gateway A
      store.selectSession('sess_shared');
      store = renderStore();
      expect(store.activeSessionId).toBe('sess_shared');
      expect(historySignal).toBeDefined();
      expect(historySignal?.aborted).toBe(false);

      // Switch to Gateway B
      await store.saveGatewayBaseUrl('https://gateway-b.example.com');
      store = renderStore();

      // In-flight Gateway A history load must be aborted
      expect(historySignal?.aborted).toBe(true);
      // Active session reset, sessions replaced with Gateway B's summary, zero Gateway A entries carried over
      expect(store.activeSessionId).toBe('');
      expect(store.sessionHistory).toBeUndefined();
      expect(store.gatewayBaseUrl).toBe('https://gateway-b.example.com');
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0]?.sessionId).toBe('sess_shared');
      expect(store.sessions[0]?.title).toBe('Gateway B Title');
      expect(store.sessions[0]?.entries).toEqual([]);
      expect(store.settings.startInstruction).toBe('prompt-B');
      expect(store.workspaces[0]?.path).toBe('/repo-b');
      expect(store.memory.memoryEntries).toEqual(['Gateway B Memory']);

      // Resolving the aborted Gateway A history request late must not repopulate entries
      deferredHistory.resolve(Response.json({ session: makeSession('sess_shared', 'Gateway A Title', gatewayAEntries) }));
      await Promise.resolve();
      store = renderStore();
      expect(store.sessions[0]?.entries).toEqual([]);
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
    }
  });

  it('guards useProductStore against late A bootstrap resolution and stale bootstrap failure after switch', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    setStoredGatewayBaseUrl('https://gateway-shared.example.com');
    setBootstrapSwrTenantScope('user-a:ws-a');

    const deferredA = Promise.withResolvers<Response>();
    const deferredFail = Promise.withResolvers<never>();
    let callNum = 0;

    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-shared.example.com/v1/product/bootstrap')) {
        callNum += 1;
        if (callNum === 1) return deferredA.promise;
        return Promise.resolve(
          makeBootstrapJson('B', [makeSession('sess_shared', 'Tenant B Store Session')], '/repo-b', 'Tenant B Memory'),
        );
      }
      if (url.startsWith('https://gateway-fail.example.com/v1/product/bootstrap')) {
        return deferredFail.promise;
      }
      if (url.startsWith('https://gateway-ok.example.com/v1/product/bootstrap')) {
        return Promise.resolve(
          makeBootstrapJson('OK', [makeSession('sess_ok', 'Gateway OK')], '/repo-ok', 'Mem OK'),
        );
      }
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    vi.resetModules();
    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(initial: T | (() => T)) => {
          const i = stateIdx++;
          if (!(i in stateSlots)) {
            stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
          }
          const setter = (next: T | ((prev: T) => T)) => {
            stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
          };
          return [stateSlots[i] as T, setter] as const;
        },
        useRef: <T,>(initial: T) => {
          const i = refIdx++;
          if (!(i in refSlots)) refSlots[i] = { current: initial };
          return refSlots[i] as { current: T };
        },
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useEffect: () => {},
        useLayoutEffect: () => {},
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const { performPlatformSignOut: signOutMod } = await import('../src/components/PlatformGatewayShell');
      const { setBootstrapSwrTenantScope: setScopeMod } = await import('../src/state/productAndroidBridge');
      const renderStore = (): OsmatProductStore => {
        stateIdx = 0;
        refIdx = 0;
        return useProductStore();
      };

      // 1) A starts bootstrap, A signs out, B signs in with colliding sessionId, A resolves LAST
      let store = renderStore();
      const pendingA = store.refreshBootstrap();
      await signOutMod();
      setScopeMod('user-b:ws-b');
      await store.refreshBootstrap();
      store = renderStore();
      expect(store.sessions[0]?.sessionId).toBe('sess_shared');
      expect(store.sessions[0]?.title).toBe('Tenant B Store Session');

      deferredA.resolve(
        makeBootstrapJson('A', [makeSession('sess_shared', 'Tenant A Leaked Title')], '/repo-a', 'Tenant A Memory'),
      );
      await pendingA;
      store = renderStore();
      expect(store.sessions[0]?.sessionId).toBe('sess_shared');
      expect(store.sessions[0]?.title).toBe('Tenant B Store Session');
      expect(store.settings.startInstruction).toBe('prompt-B');

      // 2) Stale bootstrap throws AFTER newer gateway switch succeeds -> must NOT fall back to browser-local
      const failingSwitch = store.saveGatewayBaseUrl('https://gateway-fail.example.com');
      await store.saveGatewayBaseUrl('https://gateway-ok.example.com');
      store = renderStore();
      expect(store.connectionMode).toBe('server-hub');
      expect(store.sessions[0]?.sessionId).toBe('sess_ok');

      deferredFail.reject(new Error('stale network failure'));
      await failingSwitch;
      store = renderStore();
      expect(store.connectionMode).toBe('server-hub');
      expect(store.sessions[0]?.sessionId).toBe('sess_ok');
      expect(store.toasts.some((t) => t.message.includes('初始化连接失败'))).toBe(false);
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});

describe('clearPlatformTenantCaches product storage cleanup', () => {
  it('removes osmat.v25.bootstrap-swr and all six LS_PRODUCT_KEYS while keeping non-tenant UI preferences intact', () => {
    const { localStorage } = stubBrowserWindow('https://platform.example.com');

    // Seed bootstrap SWR + all six LS_PRODUCT_KEYS
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify({
      scopeKey: resolveBootstrapSwrScopeKey(),
      cachedAt: Date.now(),
      sessions: [makeSession('sess_tenant_a', 'Tenant A')],
      settings: {},
    }));
    localStorage.setItem(LS_PRODUCT_KEYS.settings, '{"defaultModelId":"secret-model"}');
    localStorage.setItem(LS_PRODUCT_KEYS.sessions, '[{"sessionId":"sess_tenant_a"}]');
    localStorage.setItem(LS_PRODUCT_KEYS.memory, '{"memoryEntries":["tenant-a-secret"]}');
    localStorage.setItem(LS_PRODUCT_KEYS.skills, '[{"id":"skill-a"}]');
    localStorage.setItem(LS_PRODUCT_KEYS.checkpoints, '[{"checkpointId":"cp-a"}]');
    localStorage.setItem(LS_PRODUCT_KEYS.androidOverlay, '{"sess_tenant_a":{"title":"Secret"}}');

    // Seed non-tenant UI preferences
    localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh","showReasoning":true}');
    localStorage.setItem('osmat.v26.ui-prefs', '{"locale":"zh"}');
    localStorage.setItem('osmat-theme', 'dark');
    localStorage.setItem('osmat-sidebar-width', '300');
    localStorage.setItem('osmat-right-sidebar-width', '340');
    localStorage.setItem('osmat-sidebar-collapsed', 'false');
    localStorage.setItem('osmat-right-sidebar-open', 'true');

    clearPlatformTenantCaches();

    expect(localStorage.getItem(BOOTSTRAP_SWR_KEY)).toBeNull();
    expect(readCachedProductBootstrap()).toBeNull();
    for (const key of Object.values(LS_PRODUCT_KEYS)) {
      expect(localStorage.getItem(key)).toBeNull();
    }

    // Non-tenant UI preferences must remain intact
    expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh","showReasoning":true}');
    expect(localStorage.getItem('osmat.v26.ui-prefs')).toBe('{"locale":"zh"}');
    expect(localStorage.getItem('osmat-theme')).toBe('dark');
    expect(localStorage.getItem('osmat-sidebar-width')).toBe('300');
    expect(localStorage.getItem('osmat-right-sidebar-width')).toBe('340');
    expect(localStorage.getItem('osmat-sidebar-collapsed')).toBe('false');
    expect(localStorage.getItem('osmat-right-sidebar-open')).toBe('true');
  });
});

describe('Cold-start activeConn priming from bootstrap SWR cache', () => {
  it('primes server-hub and android-standalone activeConn immediately, routes CRUD remotely, and never falls back to LS_PRODUCT_KEYS.sessions on failure', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    const warmHubOrigin = 'https://hub-warm.example.com';
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify({
      cachedAt: Date.now(),
      scopeKey: resolveBootstrapSwrScopeKey(),
      serverVersion: '2.10.9',
      connectionMode: 'server-hub',
      connectionLabel: '远程服务已连接',
      hubOrigin: warmHubOrigin,
      androidOrigin: null,
      sessions: [makeSession('sess_warm', 'Warm Cached Session')],
      settings: {},
    }));

    const cachedHub = readCachedProductBootstrap();
    expect(cachedHub?.connectionMode).toBe('server-hub');
    expect(getActiveConnectionInfo()).toEqual({
      mode: 'server-hub',
      hubOrigin: warmHubOrigin,
      androidOrigin: null,
    });

    const requests: Array<{ url: string; method: string }> = [];
    let failRemote = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      requests.push({ url, method });
      if (failRemote) return Response.json({ ok: false, error: 'starting' }, { status: 503 });
      if (method === 'GET' && url === `${warmHubOrigin}/v1/sessions/sess_warm`) {
        return Response.json({ ok: true, session: makeSession('sess_warm', 'Warm Cached Session', [makeEntry('e1', 'hello')]) });
      }
      if (method === 'POST' && url === `${warmHubOrigin}/v1/sessions`) {
        return Response.json({ ok: true, session: makeSession('sess_new', 'Created Remote') });
      }
      if (method === 'PATCH' && url === `${warmHubOrigin}/v1/sessions/sess_warm`) {
        return Response.json({ ok: true, session: makeSession('sess_warm', 'Renamed Remote') });
      }
      if (method === 'DELETE' && url === `${warmHubOrigin}/v1/sessions/sess_warm`) {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));

    expect((await fetchProductSession('sess_warm'))?.entries).toHaveLength(1);
    expect((await createProductSession({ sessionId: 'sess_new', title: 'Created Remote' }))?.title).toBe('Created Remote');
    expect((await updateProductSession('sess_warm', { title: 'Renamed Remote' }))?.title).toBe('Renamed Remote');
    expect(await deleteProductSession('sess_warm')).toBe(true);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${warmHubOrigin}/v1/sessions/sess_warm`,
      `POST ${warmHubOrigin}/v1/sessions`,
      `PATCH ${warmHubOrigin}/v1/sessions/sess_warm`,
      `DELETE ${warmHubOrigin}/v1/sessions/sess_warm`,
    ]);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();

    // Fail-fast: remote 503 must never silently write to LS_PRODUCT_KEYS.sessions
    failRemote = true;
    expect(await fetchProductSession('sess_warm')).toBeNull();
    expect(await createProductSession({ sessionId: 'sess_fail', title: 'Should Not Write Local' })).toBeNull();
    expect(await updateProductSession('sess_warm', { title: 'No Local Write' })).toBeNull();
    expect(await deleteProductSession('sess_warm')).toBe(false);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();

    // Warm android-standalone SWR snapshot primes both hubOrigin and androidOrigin
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify({
      cachedAt: Date.now(),
      scopeKey: resolveBootstrapSwrScopeKey(),
      serverVersion: '2.10.9',
      connectionMode: 'android-standalone',
      connectionLabel: '手机本地运行中',
      hubOrigin: 'http://127.0.0.1:4391',
      androidOrigin: 'http://127.0.0.1:4391',
      sessions: [makeSession('sess_android', 'Android Warm')],
      settings: {},
    }));
    expect(readCachedProductBootstrap()?.connectionMode).toBe('android-standalone');
    expect(getActiveConnectionInfo()).toEqual({
      mode: 'android-standalone',
      hubOrigin: 'http://127.0.0.1:4391',
      androidOrigin: 'http://127.0.0.1:4391',
    });
    expect(resolveAndroidNativeUrl('/v1/android/status')).toBe('http://127.0.0.1:4391/v1/android/status');
  });

  it('loads legacy SWR snapshots lacking hubOrigin/androidOrigin safely and resets activeConn on gateway switch or downgrade', async () => {
    const { localStorage } = stubBrowserWindow('https://app.example.com');
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify({
      cachedAt: Date.now(),
      scopeKey: resolveBootstrapSwrScopeKey(),
      serverVersion: '2.10.5',
      connectionMode: 'server-hub',
      connectionLabel: '本机服务已就绪',
      sessions: [makeSession('sess_legacy', 'Legacy Snapshot')],
      settings: {},
    }));

    const legacy = readCachedProductBootstrap();
    expect(legacy?.connectionMode).toBe('server-hub');
    expect(legacy?.hubOrigin).toBeUndefined();
    expect(legacy?.androidOrigin).toBeUndefined();
    expect(getActiveConnectionInfo()).toEqual({ mode: 'server-hub', hubOrigin: '', androidOrigin: null });

    const seenUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === '/v1/sessions/sess_legacy') {
        return Response.json({ ok: true, session: makeSession('sess_legacy', 'Legacy Snapshot', [makeEntry('l1', 'ok')]) });
      }
      return Response.json({ ok: false }, { status: 503 });
    }));

    expect((await fetchProductSession('sess_legacy'))?.entries).toHaveLength(1);
    expect(seenUrls).toEqual(['/v1/sessions/sess_legacy']);

    // Switching gateway scope resets activeConn to browser-local immediately
    setStoredGatewayBaseUrl('https://new-gateway.example.com');
    expect(getActiveConnectionInfo()).toEqual({ mode: 'browser-local', hubOrigin: '', androidOrigin: null });

    // Re-prime from warm SWR, then verify live bootstrap downgrade resets activeConn to browser-local
    localStorage.setItem(BOOTSTRAP_SWR_KEY, JSON.stringify({
      cachedAt: Date.now(),
      scopeKey: resolveBootstrapSwrScopeKey(),
      connectionMode: 'server-hub',
      hubOrigin: 'https://new-gateway.example.com',
      androidOrigin: null,
      sessions: [makeSession('sess_down', 'Down')],
      settings: {},
    }));
    expect(readCachedProductBootstrap()?.connectionMode).toBe('server-hub');
    expect(getActiveConnectionInfo().mode).toBe('server-hub');

    const downgraded = await fetchProductBootstrap();
    expect(downgraded.connectionMode).toBe('browser-local');
    expect(getActiveConnectionInfo()).toEqual({ mode: 'browser-local', hubOrigin: '', androidOrigin: null });
  });
});
