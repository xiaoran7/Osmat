/**
 * Regression tests for preventing deleted-session resurrection across
 * bootstrap merges, wake summary refreshes, and failed-delete rollback.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  mergeBootstrapSessionsPreservingEntries,
  registerWakeFreshnessListeners,
} from '../src/state/useProductStoreAux';
import {
  clearBootstrapSwrSnapshot,
  setBootstrapSwrTenantScope,
} from '../src/state/productAndroidBridge';
import {
  fetchProductBootstrap,
  setStoredGatewayBaseUrl,
} from '../src/state/productApiClient';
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

function makeEntry(id: string, content: string): SessionTreeEntry {
  return {
    id,
    parentId: null,
    timestamp: '2026-12-25T00:00:00Z',
    kind: 'user',
    harnessMode: 'pi-sovereign',
    content,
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
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    activeLeafId: entries.at(-1)?.id ?? null,
    entries,
    todos: [],
  };
}

function makeBootstrapResponse(sessions: PersistentChatSession[]) {
  return Response.json({
    ok: true,
    version: '2.10.9',
    sessions,
    models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
    settings: { defaultModelId: 'gpt-5' },
    workspaces: [{ id: 'ws-1', path: '/repo', label: 'ws', exists: true }],
    memory: {
      memoryEntries: [],
      userEntries: [],
      memoryChars: 0,
      memoryLimit: 2200,
      userChars: 0,
      userLimit: 1375,
      updatedAt: '2026-12-25T00:00:00Z',
    },
    skills: [],
    checkpoints: [],
  });
}

afterEach(() => {
  setBootstrapSwrTenantScope('');
  clearBootstrapSwrSnapshot();
  setStoredGatewayBaseUrl('');
  vi.unstubAllGlobals();
  vi.doUnmock('react');
  vi.restoreAllMocks();
});

describe('Deleted session resurrection guards', () => {
  it('excludes deletedSessionIds during mergeBootstrapSessionsPreservingEntries while preserving unchanged active entries', () => {
    const e1 = makeEntry('e1', 'hello');
    const s2Cached = makeSession('s2', 'Keep Me', [e1]);
    const prev = [s2Cached];
    const incoming = [
      makeSession('s1', 'Deleted Chat', []),
      { ...makeSession('s2', 'Keep Me', []), activeLeafId: 'e1' },
    ];

    const deleted = new Set(['s1']);
    const merged = mergeBootstrapSessionsPreservingEntries(prev, incoming, { deletedSessionIds: deleted });
    expect(merged).toBe(prev);
    expect(merged.map((s) => s.sessionId)).toEqual(['s2']);
    expect(merged[0]?.entries).toBe(s2Cached.entries);

    // When prev is empty (last session was deleted optimistically), deleted IDs are still filtered out
    expect(mergeBootstrapSessionsPreservingEntries([], [makeSession('s1', 'Deleted Chat', [])], { deletedSessionIds: deleted })).toEqual([]);

    // Once removed from deletedSessionIds (e.g. after rollback), incoming session is included again
    deleted.delete('s1');
    const restored = mergeBootstrapSessionsPreservingEntries(prev, incoming, { deletedSessionIds: deleted });
    expect(restored.map((s) => s.sessionId)).toEqual(['s1', 's2']);
    expect(restored[1]?.entries).toBe(s2Cached.entries);
  });

  it('excludes deletedSessionIdsRef entries when wake summary refresh resolves', async () => {
    const winListeners = new Map<string, Set<(ev?: Event) => void>>();
    const localStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', pathname: '/', search: '', hash: '' },
      addEventListener: (type: string, fn: (ev?: Event) => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: Event) => void) => {
        winListeners.get(type)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const e2 = makeEntry('e2', 'active');
    const s2 = makeSession('s2', 'Active', [e2]);
    const sessionsRef = { current: [s2] };
    const deletedSessionIdsRef = { current: new Set(['s1']) };

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return makeBootstrapResponse([s2]);
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({
          ok: true,
          sessions: [
            makeSession('s1', 'Stale Deleted', []),
            { ...makeSession('s2', 'Active', []), activeLeafId: 'e2' },
          ],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    await fetchProductBootstrap();

    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      sessionsRef,
      activeSessionIdRef: { current: 's2' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef,
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      reattachActiveSessionRun: vi.fn(async () => false),
      loadHistory: vi.fn(async () => {}),
    });

    try {
      for (const fn of winListeners.get('focus') ?? []) fn({ type: 'focus' } as Event);
      await new Promise((r) => setTimeout(r, 15));
      expect(sessionsRef.current.map((s) => s.sessionId)).toEqual(['s2']);
      expect(sessionsRef.current[0]?.entries).toEqual([e2]);
    } finally {
      dispose();
    }
  });

  it('prevents in-flight refreshBootstrap from resurrecting a deleted session and restores it after failed DELETE rollback', async () => {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      location: {
        origin: 'http://127.0.0.1:4390',
        hostname: '127.0.0.1',
        protocol: 'http:',
        port: '4390',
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
    });

    const s1 = makeSession('s1', 'To Delete', []);
    const s2 = makeSession('s2', 'Rollback Me', []);
    let bootstrapCalls = 0;
    const inflightBootstrap = Promise.withResolvers<Response>();
    const inflightDeleteS1 = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/v1/product/bootstrap')) {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) return Promise.resolve(makeBootstrapResponse([s1, s2]));
        if (bootstrapCalls === 2) return inflightBootstrap.promise;
        return Promise.resolve(makeBootstrapResponse([s2]));
      }
      if (method === 'DELETE' && url.includes('/v1/sessions/s1')) {
        return inflightDeleteS1.promise;
      }
      if (method === 'DELETE' && url.includes('/v1/sessions/s2')) {
        return Promise.resolve(Response.json({ ok: false, error: 'disk_busy' }, { status: 500 }));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    }));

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

    const { useProductStore } = await import('../src/state/useProductStore');
    const renderStore = (): OsmatProductStore => {
      stateIdx = 0;
      refIdx = 0;
      return useProductStore();
    };

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s1', 's2']);

    // Start bootstrap #2 (returns stale [s1, s2]) while deleting s1 optimistically
    const pendingRefresh = store.refreshBootstrap();
    const pendingDelete = store.deleteSession('s1');
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s2']);

    // Stale bootstrap resolves before DELETE finishes — s1 must NOT reappear
    inflightBootstrap.resolve(makeBootstrapResponse([s1, s2]));
    await pendingRefresh;
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s2']);

    inflightDeleteS1.resolve(Response.json({ ok: true, deleted: true }));
    await pendingDelete;
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s2']);

    // Deleting s2 fails -> rolls back locally and removes s2 from deletedSessionIdsRef
    await store.deleteSession('s2');
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s2']);

    // Subsequent bootstrap refresh still includes s2 normally
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['s2']);
  });
});
