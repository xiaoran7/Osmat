import { afterEach, expect, it, vi } from 'vitest';
import { estimateTextTokens, type PersistentChatSession, type SessionTreeEntry, type SkillDocument } from '@osmat/protocol';
import { appendLiveEntry, getSessionActiveBranchEntries, mergeStreamingSessionHistory } from '../src/state/productSessionTree';
import { createBranchSwitcher, resolveBootstrapLocalSession } from '../src/state/useProductStoreAux';
import {
  branchProductSession, createProductSession, fetchCheckpointDiffs, fetchProductBootstrap,
  fetchProductSession, loadSkillForEdit, patchProductSkill, resetAndroidLoopbackTokenCacheForTest,
} from '../src/state/productApiClient';
import { LS_PRODUCT_KEYS } from '../src/state/productAndroidBridge';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import type { OsmatProductStore } from '../src/types/product';

afterEach(() => vi.unstubAllGlobals());

function entry(id: string, parentId: string | null, kind: SessionTreeEntry['kind'] = 'assistant'): SessionTreeEntry {
  return { id, parentId, kind, timestamp: '2026-12-21T00:00:00Z', harnessMode: 'pi-sovereign' };
}
function session(entries: SessionTreeEntry[], activeLeafId?: string | null) {
  return { sessionId: 's', entries, activeLeafId } as PersistentChatSession;
}
const tree = [entry('root', null, 'user'), entry('a', 'root'), entry('b', 'root')];
const branch = (s: PersistentChatSession) => getSessionActiveBranchEntries(s.entries, s.activeLeafId).map(e => e.id);

it('distinguishes an explicitly cleared branch from an unspecified latest leaf', () => {
  const cleared = session(tree, null);
  expect(branch(cleared)).toEqual([]);
  expect(branch(session(tree))).toEqual(['root', 'b']);
  expect(appendLiveEntry(cleared, entry('new', null)).entries.at(-1)?.parentId).toBeNull();
});

it('links a replay to the selected branch before or after hydration and keeps the tool call fallback', () => {
  const fresh = session(tree, 'a');
  const call = entry('call', null, 'tool_call');
  const result = entry('result', 'call', 'tool_result');
  const hydrated = appendLiveEntry(fresh, call);
  expect(branch(hydrated)).toEqual(['root', 'a', 'call']);
  const cold = appendLiveEntry(appendLiveEntry(session([]), call), result);
  expect(branch(mergeStreamingSessionHistory(fresh, cold, [call, result]))).toEqual(['root', 'a', 'call', 'result']);
  const orphan = { ...result, parentId: null, toolCallId: 'call' };
  const firstResult = appendLiveEntry(session([]), orphan);
  expect(firstResult.entries[0]?.parentId).toBe('call');
  const persistedCall = { ...call, id: 'persisted-call', parentId: 'a', toolCallId: 'call' };
  const loaded = session([...tree, persistedCall], persistedCall.id);
  expect(branch(appendLiveEntry(loaded, orphan))).toEqual(['root', 'a', 'persisted-call', 'result']);
  expect(branch(mergeStreamingSessionHistory(loaded, firstResult, [orphan]))).toEqual(['root', 'a', 'persisted-call', 'result']);
  expect(branch(mergeStreamingSessionHistory(hydrated, firstResult, [result]))).toEqual(['root', 'a', 'call', 'result']);
});

it('keeps newer server progress when another local branch or a replayed ancestor is present', () => {
  const live = entry('live', 'a');
  const fresh = session([...tree, live, entry('new', 'live')], 'new');
  const old = entry('local', 'b');
  expect(branch(mergeStreamingSessionHistory(fresh, session([...tree, live, old], 'local'), [live])))
    .toEqual(['root', 'a', 'live', 'new']);
  expect(branch(mergeStreamingSessionHistory(fresh, session([...tree, old], 'local'), [old])))
    .toEqual(['root', 'a', 'live', 'new']);
});

async function connect() {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }));
  expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');
}

it('loads all branches and serializes rapid selections, keeping the last confirmed leaf after PATCH failure', async () => {
  await connect();
  let sessions = [session(tree, 'a')];
  const toast = vi.fn();
  const switchLeaf = createBranchSwitcher(change => {
    sessions = typeof change === 'function' ? change(sessions) : change;
  }, toast);
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ session: sessions[0] }))
    .mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ session: session(tree, 'a') }))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  expect((await fetchProductSession('s'))?.entries).toEqual(tree);
  expect(fetch.mock.calls[0]![0]).toMatch(/\/sessions\/s$/);
  const toB = switchLeaf('s', 'b');
  const toA = switchLeaf('s', 'a');
  expect(fetch).toHaveBeenCalledTimes(2);
  first.resolve(Response.json({ session: session(tree, 'b') }));
  await Promise.all([toB, toA]);
  expect(sessions[0]?.activeLeafId).toBe('a');
  await switchLeaf('s', 'b');
  expect(sessions[0]?.activeLeafId).toBe('a');
  expect(toast).toHaveBeenCalledOnce();
});

it('discards delayed skill A when switching to B, rejects missing bodies and reports failed saves', async () => {
  await connect();
  const a = { id: 'a', content: '' } as SkillDocument;
  const b = { ...a, id: 'b' };
  const late = Promise.withResolvers<Response>();
  const request = new AbortController();
  const current = new AbortController().signal;
  const fetch = vi.fn().mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json({ skills: [{ ...b, content: 'body B' }] }))
    .mockResolvedValueOnce(Response.json({ skills: [b] }))
    .mockResolvedValue(Response.json({ ok: false }, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const pending = loadSkillForEdit(a, request.signal);
  request.abort();
  expect(await loadSkillForEdit(b, current)).toMatchObject({ id: 'b', content: 'body B' });
  late.resolve(Response.json({ skills: [{ ...a, content: 'body A' }] }));
  expect(await pending).toBeNull();
  expect(await loadSkillForEdit(b, current)).toBeNull();
  expect(await loadSkillForEdit(b, current)).toBeNull();
  expect(await patchProductSkill('b', { content: 'edited' })).toMatchObject({ ok: false });
});

it('keeps context estimates and fetches only the requested session’s diffs after a failure', async () => {
  await connect();
  const content = '步骤 step'.repeat(100);
  const usage = (skill: Partial<SkillDocument>) => computeContextUsageBreakdown({
    models: [], skills: [{ enabled: true, autoLoad: true, ...skill }],
  } as unknown as OsmatProductStore, '');
  expect(usage({ content: '', contentTokenEstimate: estimateTextTokens(content) })).toEqual(usage({ content }));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ checkpoints: [
      { checkpointId: '1', sessionId: 'a b', diffPatch: '+ok' },
      { checkpointId: '2', sessionId: 'other', diffPatch: '+other' },
    ] }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  expect(await fetchCheckpointDiffs('a b', signal)).toBeNull();
  expect(await fetchCheckpointDiffs('a b', signal)).toEqual(new Map([['1', '+ok']]));
  expect(fetch.mock.calls[1]![0]).toMatch(/checkpoints\?sessionId=a%20b$/);
});

function chatSession(sessionId: string, overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId,
    title: `Chat ${sessionId}`,
    createdAt: '2026-12-23T00:00:00Z',
    updatedAt: '2026-12-23T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    executionPlane: 'server-hub',
    entries: [],
    todos: [],
    ...overrides,
  };
}

it('resolves bootstrap local session with ?session= priority, archived/deleted guards, and deferred retries', () => {
  const s1 = chatSession('sess-1');
  const s2 = chatSession('sess-2');
  const archived = chatSession('sess-archived', { archived: true });

  expect(resolveBootstrapLocalSession({
    sessions: [s1, s2],
    querySessionId: 'sess-1',
    pendingSessionId: 'sess-2',
    connectionMode: 'server-hub',
  })).toEqual({ session: s1, source: 'query', keepPending: false });

  expect(resolveBootstrapLocalSession({
    sessions: [s1, s2],
    pendingSessionId: 'sess-2',
    connectionMode: 'server-hub',
  })).toEqual({ session: s2, source: 'persisted', keepPending: false });

  expect(resolveBootstrapLocalSession({
    sessions: [s1, archived],
    pendingSessionId: 'sess-archived',
    connectionMode: 'server-hub',
  })).toEqual({ session: null, source: null, keepPending: false });

  expect(resolveBootstrapLocalSession({
    sessions: [s1, s2],
    pendingSessionId: 'sess-2',
    deletedSessionIds: new Set(['sess-2']),
    connectionMode: 'server-hub',
  })).toEqual({ session: null, source: null, keepPending: false });

  expect(resolveBootstrapLocalSession({
    sessions: [],
    pendingSessionId: 'sess-2',
    connectionMode: 'android-standalone',
    sessionsUnavailable: true,
  })).toEqual({ session: null, source: null, keepPending: true });

  expect(resolveBootstrapLocalSession({
    sessions: [],
    pendingSessionId: 'sess-2',
    connectionMode: 'browser-local',
  })).toEqual({ session: null, source: null, keepPending: true });

  expect(resolveBootstrapLocalSession({
    sessions: [s1],
    pendingSessionId: 'sess-missing',
    connectionMode: 'server-hub',
  })).toEqual({ session: null, source: null, keepPending: false });
});

it('restores pending local session across browser-local retry, loads history, and clears on New Chat and gateway switch', async () => {
  vi.resetModules();
  const storageMap = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
  vi.stubGlobal('localStorage', mockStorage);
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:4390', href: 'http://localhost:4390/', search: '', pathname: '/' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 0,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });

  const targetSession = chatSession('sess-idle-1');
  const hydratedSession = chatSession('sess-idle-1', { entries: [entry('m1', null, 'user')] });
  let phase: 'offline' | 'hub-ready' | 'gateway-b' = 'offline';
  const fetchedHistoryIds: string[] = [];

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/v1/product/bootstrap')) {
      if (phase === 'offline') return Response.json({ ok: false }, { status: 503 });
      const sessions = phase === 'hub-ready' ? [targetSession] : [chatSession('sess-other-gw')];
      return Response.json({ ok: true, sessions, memory: {}, skills: [], settings: {}, models: [], agents: [], workspaces: [] });
    }
    if (url.includes('/v1/sessions/sess-idle-1')) {
      fetchedHistoryIds.push('sess-idle-1');
      return Response.json({ ok: true, session: hydratedSession });
    }
    if (url.includes('/v1/runs/active')) return Response.json({ ok: true, runs: [] });
    return Response.json({ ok: true });
  }));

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
        if (!(i in stateSlots)) stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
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
      return useProductStore({ initialLocalSessionId: 'sess-idle-1' });
    };

    // Cold-start mount preserves pending local session ID before bootstrap resolves
    let store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');

    // Initial browser-local fallback (while hub wakes) keeps pending restore ID
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.connectionMode).toBe('browser-local');
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');

    // Subsequent live hub bootstrap restores the idle local session and loads history
    phase = 'hub-ready';
    await store.refreshBootstrap();
    await Promise.resolve();
    store = renderStore();
    expect(store.activeSessionId).toBe('sess-idle-1');
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');
    expect(fetchedHistoryIds).toEqual(['sess-idle-1']);

    // Explicit New Chat clears persistedLocalSessionId to null
    store.openWelcome();
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBeNull();

    // Archiving the active session clears persistedLocalSessionId to null
    store.selectSession('sess-idle-1');
    store = renderStore();
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');
    await store.archiveSession('sess-idle-1', true);
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBeNull();

    // Deleting the active session clears persistedLocalSessionId to null
    store.selectSession('sess-idle-1');
    store = renderStore();
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');
    await store.deleteSession('sess-idle-1');
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBeNull();

    // Switching gateway clears active and persisted local session ID
    store.selectSession('sess-idle-1');
    store = renderStore();
    expect(store.persistedLocalSessionId).toBe('sess-idle-1');
    phase = 'gateway-b';
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.persistedLocalSessionId).toBeNull();
  } finally {
    vi.doUnmock('react');
    vi.resetModules();
  }
});

it('fails fast with null on remote createProductSession and android branchProductSession errors without writing localStorage', async () => {
  const storageMap = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
  vi.stubGlobal('localStorage', mockStorage);
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
  });

  // 1. server-hub: HTTP 500 and network failure on createProductSession return null and leave LS_PRODUCT_KEYS.sessions empty
  await connect();
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'db_error' }, { status: 500 }))
    .mockRejectedValueOnce(new Error('network down')));
  expect(await createProductSession({ sessionId: 's_hub_500', title: 'Hub 500' })).toBeNull();
  expect(await createProductSession({ sessionId: 's_hub_net', title: 'Hub Net' })).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();

  // 2. android-standalone: HTTP 500 and network failure on createProductSession and branchProductSession return null
  resetAndroidLoopbackTokenCacheForTest();
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4391', hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    OsmatAndroidBridge: { getLoopbackToken: () => 'tok_fail_fast' },
  });
  let failKind: 'http500' | 'network' = 'http500';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/v1/android/status')) {
      return Response.json({ ok: true, version: '2.11.1', config: { defaultModel: 'm1' } });
    }
    if (url.endsWith('/v1/sessions') && method === 'GET') return Response.json({ ok: true, sessions: [] });
    if (url.endsWith('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
    if (url.endsWith('/v1/models/probe')) return Response.json({ ok: true, models: [] });
    if (method === 'POST' && (url.endsWith('/v1/sessions') || url.endsWith('/branch'))) {
      if (failKind === 'network') throw new Error('android loopback unreachable');
      return Response.json({ ok: false, error: 'sqlite_busy' }, { status: 500 });
    }
    return Response.json({ ok: false }, { status: 404 });
  }));
  expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');

  const source = chatSession('s_android_src', { entries: [entry('e1', null, 'user'), entry('e2', 'e1', 'assistant')] });
  expect(await createProductSession({ sessionId: 's_and_500', title: 'Android 500' })).toBeNull();
  expect(await branchProductSession('s_android_src', 'e2', source)).toBeNull();
  failKind = 'network';
  expect(await createProductSession({ sessionId: 's_and_net', title: 'Android Net' })).toBeNull();
  expect(await branchProductSession('s_android_src', 'e2', source)).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.androidOverlay)).toBeNull();

  // 3. browser-local: creating and branching continue writing to LS_PRODUCT_KEYS.sessions
  resetAndroidLoopbackTokenCacheForTest();
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  expect((await fetchProductBootstrap()).connectionMode).toBe('browser-local');
  const localCreated = await createProductSession({ sessionId: 's_local_1', title: 'Local 1' });
  expect(localCreated?.sessionId).toBe('s_local_1');
  const localBranched = await branchProductSession('s_android_src', 'e2', source);
  expect(localBranched?.parentSessionId).toBe('s_android_src');
  expect(localBranched?.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
  expect(JSON.parse(mockStorage.getItem(LS_PRODUCT_KEYS.sessions) ?? '[]').length).toBe(2);
});
