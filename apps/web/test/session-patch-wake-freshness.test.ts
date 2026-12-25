/**
 * Regression tests for confirmed PATCH `updatedAt` merging, out-of-order PATCH sequence guards,
 * and zero-blank wake freshness merges (`session-patch-wake-freshness.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatEntry, PersistentChatSession } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

interface HookHarness {
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        };
      }
      return [h.states[idx], h.setters[idx]];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value as T;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import * as api from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/productBranchSwitcher';
import { applyConfirmedSessionPatch, createSessionPatchSequence } from '../src/state/sessionPatchMerge';
import { useProductSessionActions } from '../src/state/useProductSessionActions';
import { useProductStore } from '../src/state/useProductStore';
import {
  mergeBootstrapSessionsPreservingEntries,
  registerWakeFreshnessListeners,
  shouldReloadActiveSessionOnWake,
  useProductStoreAux,
} from '../src/state/useProductStoreAux';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createHarness(): HookHarness {
  return { states: [], setters: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0 };
}

function renderStore(h: HookHarness, initialLocalSessionId?: string): OsmatProductStore {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    const store = useProductStore(initialLocalSessionId ? { initialLocalSessionId } : undefined);
    for (const eff of h.effects) {
      if (!eff.cleanup) {
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
      }
    }
    return store;
  } finally {
    harnessBox.current = null;
  }
}

function makeEntry(id: string, parentId: string | null, role: 'user' | 'assistant', content: string): PersistentChatEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-25T00:00:10Z',
    kind: role,
    harnessMode: 'auto',
    content,
  };
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  const e1 = makeEntry('e1', null, 'user', 'hello');
  return {
    sessionId: 'sess_1',
    title: 'Original Title',
    pinned: false,
    archived: false,
    workspacePath: '/ws/a',
    workspaceLabel: 'ws-a',
    agentId: 'osmat',
    strengthProfile: 'auto',
    modelId: 'm1',
    effort: '',
    harnessMode: 'auto',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    entries: [e1],
    activeLeafId: 'e1',
    todos: [],
    ...overrides,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

function buildSessionActionsParams(
  sessionsRef: { current: PersistentChatSession[] },
  setSessions: (upd: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => void,
): Parameters<typeof useProductSessionActions>[0] {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/ws/a',
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    selectedModelId: 'm1',
    effortLevel: '',
    harnessMode: 'auto',
    executionPlane: 'cloud-hub',
    sessionsRef,
    activeSessionIdRef: { current: 'sess_1' },
    pendingRestoreSessionIdRef: { current: null },
    selectSessionSeqRef: { current: 0 },
    gatewayScopeSeqRef: { current: 0 },
    deletedSessionIdsRef: { current: new Set<string>() },
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    queuedBySessionRef: { current: {} },
    streamingRunRef: { current: null },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    sendPromptRef: { current: async () => false },
    setSessions,
    setActiveSessionId: vi.fn(),
    setPendingRestoreSessionId: vi.fn(),
    setActivePageState: vi.fn(),
    setDrawerOpen: vi.fn(),
    setQuotesByScope: vi.fn(),
    setImagesByScope: vi.fn(),
    setQueuedBySession: vi.fn(),
    clearSessionApproval: vi.fn(),
    setLastRunAborted: vi.fn(),
    setStreamingRun: vi.fn(),
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pushToast: vi.fn(),
  };
}

function installWakeWindowStub(): Map<string, Set<(ev?: Event) => void>> {
  const winListeners = new Map<string, Set<(ev?: Event) => void>>();
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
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
  return winListeners;
}

describe('sessionPatchMerge helper & all six web session PATCH callers', () => {
  it('merges confirmed updatedAt with freshness fencing and opt-in syncTodos while preserving hydrated entries', () => {
    const existingTodo = { id: 't_cur', title: 'Current todo', status: 'in_progress' as const };
    const syncedTodo = { id: 't1', title: 'Synced todo', status: 'pending' as const };
    const oldTodo = { id: 't_old', title: 'Stale todo', status: 'pending' as const };
    const hydrated = makeSession({ updatedAt: '2026-12-25T00:02:00Z', todos: [existingTodo] });

    // Default (syncTodos omitted): advances updatedAt when fresh, preserves existing todos & entries
    const newerReply: PersistentChatSession = {
      ...hydrated,
      updatedAt: '2026-12-25T00:05:00Z',
      entries: [],
      todos: [syncedTodo],
    };
    const mergedDefault = applyConfirmedSessionPatch([hydrated], 'sess_1', newerReply, { fields: { title: 'Renamed' } });
    expect(mergedDefault[0]?.title).toBe('Renamed');
    expect(mergedDefault[0]?.updatedAt).toBe('2026-12-25T00:05:00Z');
    expect(mergedDefault[0]?.entries).toBe(hydrated.entries);
    expect(mergedDefault[0]?.todos).toEqual([existingTodo]);

    // Opt-in syncTodos: copies todos when response is not older than current updatedAt
    const mergedBranch = applyConfirmedSessionPatch([hydrated], 'sess_1', newerReply, {
      fields: { activeLeafId: 'e1' },
      syncTodos: true,
    });
    expect(mergedBranch[0]?.updatedAt).toBe('2026-12-25T00:05:00Z');
    expect(mergedBranch[0]?.todos).toEqual([syncedTodo]);
    expect(mergedBranch[0]?.entries).toBe(hydrated.entries);

    // Delayed/stale PATCH (00:01 / old todo) against current (00:02 / current todo): must not regress updatedAt or todos
    const staleReply: PersistentChatSession = {
      ...hydrated,
      updatedAt: '2026-12-25T00:01:00Z',
      entries: [],
      todos: [oldTodo],
    };
    const prevList = [hydrated];
    expect(applyConfirmedSessionPatch(prevList, 'sess_1', staleReply)).toBe(prevList);
    const staleBranch = applyConfirmedSessionPatch(prevList, 'sess_1', staleReply, {
      fields: { activeLeafId: 'leaf_b' },
      syncTodos: true,
    });
    expect(staleBranch[0]?.activeLeafId).toBe('leaf_b');
    expect(staleBranch[0]?.updatedAt).toBe('2026-12-25T00:02:00Z');
    expect(staleBranch[0]?.todos).toEqual([existingTodo]);
    expect(staleBranch[0]?.entries).toBe(hydrated.entries);

    // Millisecond precision ISO comparison: 00:02:00.500Z > 00:02:00Z (avoid lexicographical 'Z' > '.' bug)
    const subSecond = applyConfirmedSessionPatch(prevList, 'sess_1', {
      ...hydrated,
      updatedAt: '2026-12-25T00:02:00.500Z',
      entries: [],
    });
    expect(subSecond[0]?.updatedAt).toBe('2026-12-25T00:02:00.500Z');

    const seq = createSessionPatchSequence();
    const t1 = seq.next('sess_1');
    const t2 = seq.next('sess_1');
    expect(seq.isCurrent('sess_1', t1)).toBe(false);
    expect(seq.isCurrent('sess_1', t2)).toBe(true);
  });

  it('does not regress updatedAt or todos when delayed renameSession/togglePinSession settles after a newer server snapshot', async () => {
    const e1 = makeEntry('e1', null, 'user', 'hi');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'reply');
    const oldTodo = { id: 't_old', title: 'Old step', status: 'pending' as const };
    const newTodo = { id: 't_new', title: 'New progress', status: 'completed' as const };
    const newerTodo = { id: 't_newer', title: 'Latest progress', status: 'in_progress' as const };

    let sessions = [
      makeSession({
        updatedAt: '2026-12-25T00:00:30Z',
        entries: [e1],
        activeLeafId: 'e1',
        todos: [oldTodo],
      }),
    ];
    const sessionsRef = { current: sessions };
    const setSessions = (upd: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof upd === 'function' ? upd(sessions) : upd;
      sessionsRef.current = sessions;
    };

    let actions!: ReturnType<typeof useProductSessionActions>;
    function ActionsProbe() {
      actions = useProductSessionActions(buildSessionActionsParams(sessionsRef, setSessions));
      return null;
    }
    renderToStaticMarkup(createElement(ActionsProbe));

    const renamePatch = Promise.withResolvers<PersistentChatSession | null>();
    const pinPatch = Promise.withResolvers<PersistentChatSession | null>();
    const freshPinPatch = Promise.withResolvers<PersistentChatSession | null>();
    vi.spyOn(api, 'updateProductSession')
      .mockReturnValueOnce(renamePatch.promise)
      .mockReturnValueOnce(pinPatch.promise)
      .mockReturnValueOnce(freshPinPatch.promise);

    // 1. renameSession in-flight while a newer server snapshot (00:02 / newTodo / e2) arrives
    const renameDone = actions.renameSession('sess_1', 'Renamed');
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === 'sess_1'
          ? { ...s, updatedAt: '2026-12-25T00:02:00Z', entries: [e1, e2], activeLeafId: 'e2', todos: [newTodo] }
          : s,
      ),
    );
    renamePatch.resolve({
      ...sessions[0]!,
      title: 'Renamed',
      updatedAt: '2026-12-25T00:01:00Z',
      todos: [oldTodo],
      entries: [],
    });
    await renameDone;
    expect(sessions[0]?.title).toBe('Renamed');
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:02:00Z');
    expect(sessions[0]?.todos).toEqual([newTodo]);
    expect(sessions[0]?.entries).toEqual([e1, e2]);
    // Subsequent wake with server summary at 00:02 must not falsely trigger history reload
    expect(
      shouldReloadActiveSessionOnWake(
        sessions[0],
        { ...sessions[0]!, updatedAt: '2026-12-25T00:02:00Z', activeLeafId: 'e2', entries: [] },
        sessions[0],
      ),
    ).toBe(false);

    // 2. togglePinSession in-flight while a newer server snapshot (00:04 / newerTodo) arrives
    const pinDone = actions.togglePinSession('sess_1');
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === 'sess_1'
          ? { ...s, updatedAt: '2026-12-25T00:04:00Z', todos: [newerTodo] }
          : s,
      ),
    );
    pinPatch.resolve({
      ...sessions[0]!,
      pinned: true,
      updatedAt: '2026-12-25T00:03:00Z',
      todos: [oldTodo],
      entries: [],
    });
    await pinDone;
    expect(sessions[0]?.pinned).toBe(true);
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:04:00Z');
    expect(sessions[0]?.todos).toEqual([newerTodo]);
    expect(sessions[0]?.entries).toEqual([e1, e2]);

    // 3. Even when togglePinSession returns a newer updatedAt (00:05), it does not overwrite todos
    const freshPinDone = actions.togglePinSession('sess_1');
    freshPinPatch.resolve({
      ...sessions[0]!,
      pinned: false,
      updatedAt: '2026-12-25T00:05:00Z',
      todos: [oldTodo],
      entries: [],
    });
    await freshPinDone;
    expect(sessions[0]?.pinned).toBe(false);
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:05:00Z');
    expect(sessions[0]?.todos).toEqual([newerTodo]);
  });

  it('updates updatedAt in createBranchSwitcher, renameSession, togglePinSession, and archiveSession without wiping entries', async () => {
    const e1 = makeEntry('e1', null, 'user', 'hi');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'reply');
    let sessions = [makeSession({ entries: [e1, e2], activeLeafId: 'e1' })];
    const sessionsRef = { current: sessions };
    const setSessions = (upd: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof upd === 'function' ? upd(sessions) : upd;
      sessionsRef.current = sessions;
    };

    const updateSpy = vi.spyOn(api, 'updateProductSession');

    // 1. createBranchSwitcher
    updateSpy.mockResolvedValueOnce({
      ...sessions[0]!,
      activeLeafId: 'e2',
      updatedAt: '2026-12-25T00:01:00Z',
      entries: [],
    });
    const switchLeaf = createBranchSwitcher(setSessions, vi.fn());
    await switchLeaf('sess_1', 'e2');
    expect(sessions[0]?.activeLeafId).toBe('e2');
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:01:00Z');
    expect(sessions[0]?.entries).toEqual([e1, e2]);

    // 2, 3, 4. renameSession, togglePinSession, archiveSession
    let actions!: ReturnType<typeof useProductSessionActions>;
    function ActionsProbe() {
      actions = useProductSessionActions(buildSessionActionsParams(sessionsRef, setSessions));
      return null;
    }
    renderToStaticMarkup(createElement(ActionsProbe));

    updateSpy.mockResolvedValueOnce({ ...sessions[0]!, title: 'Renamed', updatedAt: '2026-12-25T00:02:00Z', entries: [] });
    await actions.renameSession('sess_1', 'Renamed');
    expect(sessions[0]?.title).toBe('Renamed');
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:02:00Z');
    expect(sessions[0]?.entries).toEqual([e1, e2]);

    updateSpy.mockResolvedValueOnce({ ...sessions[0]!, pinned: true, updatedAt: '2026-12-25T00:03:00Z', entries: [] });
    await actions.togglePinSession('sess_1');
    expect(sessions[0]?.pinned).toBe(true);
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:03:00Z');
    expect(sessions[0]?.entries).toEqual([e1, e2]);

    updateSpy.mockResolvedValueOnce({ ...sessions[0]!, archived: true, updatedAt: '2026-12-25T00:04:00Z', entries: [] });
    await actions.archiveSession('sess_1', true, true);
    expect(sessions[0]?.archived).toBe(true);
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:04:00Z');
    expect(sessions[0]?.entries).toEqual([e1, e2]);
  });

  it('guards out-of-order PATCH responses in selectWorkspacePath (both select and clear)', async () => {
    let sessions = [makeSession()];
    const activeSessionIdRef = { current: 'sess_1' };
    const setSessions = (upd: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof upd === 'function' ? upd(sessions) : upd;
    };

    let selectWorkspacePath!: ReturnType<typeof useProductStoreAux>['selectWorkspacePath'];
    function AuxProbe() {
      selectWorkspacePath = useProductStoreAux({
        connectionMode: 'server-hub',
        selectedWorkspacePath: '/ws/a',
        setSelectedWorkspacePathState: vi.fn(),
        setSessions,
        activeSessionIdRef,
        setHostCapabilities: vi.fn(),
        addQuote: vi.fn(),
        pushToast: vi.fn(),
      }).selectWorkspacePath;
      return null;
    }
    renderToStaticMarkup(createElement(AuxProbe));

    vi.spyOn(api, 'selectProductWorkspace').mockResolvedValue({
      ok: true,
      workspace: { id: 'ws_b', label: 'ws-b', path: '/ws/b', exists: true },
    });
    const firstPatch = Promise.withResolvers<PersistentChatSession | null>();
    const secondPatch = Promise.withResolvers<PersistentChatSession | null>();
    vi.spyOn(api, 'updateProductSession')
      .mockReturnValueOnce(firstPatch.promise)
      .mockReturnValueOnce(secondPatch.promise);

    // Edit 1: select /ws/b (older PATCH)
    await selectWorkspacePath('/ws/b');
    // Edit 2: clear workspace (newer PATCH)
    await selectWorkspacePath('');

    // Newer PATCH resolves first
    secondPatch.resolve({
      ...sessions[0]!,
      workspacePath: '',
      workspaceLabel: '',
      updatedAt: '2026-12-25T00:08:00Z',
      entries: [],
    });
    await flush();
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:08:00Z');
    expect(sessions[0]?.workspacePath).toBe('');
    expect(sessions[0]?.entries).toHaveLength(1);

    // Older PATCH resolves out of order -> must be ignored
    firstPatch.resolve({
      ...sessions[0]!,
      workspacePath: '/ws/b',
      workspaceLabel: 'ws-b',
      updatedAt: '2026-12-25T00:07:00Z',
      entries: [],
    });
    await flush();
    expect(sessions[0]?.updatedAt).toBe('2026-12-25T00:08:00Z');
    expect(sessions[0]?.workspacePath).toBe('');
    expect(sessions[0]?.entries).toHaveLength(1);
  });

  it('updates updatedAt and ignores out-of-order PATCH responses in syncActiveSessionConfig', async () => {
    vi.stubGlobal('window', {
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
      location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', pathname: '/', search: '', hash: '' },
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const initial = makeSession();
    const firstPatch = Promise.withResolvers<PersistentChatSession | null>();
    const secondPatch = Promise.withResolvers<PersistentChatSession | null>();
    vi.spyOn(api, 'updateProductSession')
      .mockReturnValueOnce(firstPatch.promise)
      .mockReturnValueOnce(secondPatch.promise);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({
          ok: true,
          version: '2.10.9',
          sessions: [initial],
          models: [{ id: 'm1', label: 'M1', provider: 'test' }, { id: 'm2', label: 'M2', provider: 'test' }],
          settings: { defaultModelId: 'm1', startInstruction: '' },
          workspaces: [],
          memory: { memoryRaw: '', userRaw: '', memoryEntries: [], userEntries: [], memoryChars: 0, userChars: 0, memoryLimit: 2200, userLimit: 1375 },
          skills: [],
          agents: [],
          checkpoints: [],
          hostCapabilities: { platform: 'linux', workspaceRoot: '/ws/a' },
        });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.sessionId).toBe('sess_1');

    // Fire two rapid config patches: model change then effort change
    store.setSelectedModelId('m2');
    store = renderStore(h, 'sess_1');
    store.setEffortLevel('high');
    store = renderStore(h, 'sess_1');

    // Second (newer) PATCH settles first
    secondPatch.resolve({ ...initial, modelId: 'm2', effort: 'high', updatedAt: '2026-12-25T00:10:00Z', entries: [] });
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.updatedAt).toBe('2026-12-25T00:10:00Z');
    expect(store.activeSession?.entries).toEqual(initial.entries);

    // First (stale) PATCH settles out of order -> must not regress updatedAt
    firstPatch.resolve({ ...initial, modelId: 'm2', updatedAt: '2026-12-25T00:09:00Z', entries: [] });
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.updatedAt).toBe('2026-12-25T00:10:00Z');
    expect(store.activeSession?.effort).toBe('high');
    expect(store.activeSession?.entries).toEqual(initial.entries);

    for (const eff of h.effects) eff.cleanup?.();
  });
});

describe('Wake freshness summary merge keeps active entries visible until loadHistory settles', () => {
  it('skips redundant loadHistory after a local PATCH synced updatedAt, and keeps active entries visible on genuine remote changes even if loadHistory fails', async () => {
    const winListeners = installWakeWindowStub();

    const e1 = makeEntry('e1', null, 'user', 'first turn');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'remote second turn');
    const localAfterPatch = makeSession({
      sessionId: 'sess_1',
      title: 'Renamed Locally',
      updatedAt: '2026-12-25T00:05:00Z',
      activeLeafId: 'e1',
      entries: [e1],
    });
    const inactiveOther = makeSession({
      sessionId: 'sess_other',
      updatedAt: '2026-12-25T00:01:00Z',
      activeLeafId: 'e1',
      entries: [e1],
    });

    // Direct merge unit check: active session keeps entries even on updatedAt/activeLeafId bump,
    // while inactive session invalidates stale entries and deletedSessionIds are still excluded.
    const deletedSession = makeSession({
      sessionId: 'sess_deleted',
      updatedAt: '2026-12-25T00:01:00Z',
      entries: [],
    });
    const merged = mergeBootstrapSessionsPreservingEntries(
      [localAfterPatch, inactiveOther],
      [
        { ...localAfterPatch, updatedAt: '2026-12-25T00:09:00Z', activeLeafId: 'e2', entries: [] },
        { ...inactiveOther, updatedAt: '2026-12-25T00:09:00Z', activeLeafId: 'e2', entries: [] },
        deletedSession,
      ],
      { preserveEntriesSessionId: 'sess_1', deletedSessionIds: new Set(['sess_deleted']) },
    );
    expect(merged.map((s) => s.sessionId)).toEqual(['sess_1', 'sess_other']);
    expect(merged[0]?.entries).toEqual([e1]);
    expect(merged[0]?.updatedAt).toBe('2026-12-25T00:09:00Z');
    expect(merged[1]?.entries).toEqual([]);

    // shouldReloadActiveSessionOnWake still detects remote change from beforeActive vs incomingActive
    expect(
      shouldReloadActiveSessionOnWake(
        localAfterPatch,
        { ...localAfterPatch, updatedAt: '2026-12-25T00:09:00Z', activeLeafId: 'e2', entries: [] },
        merged[0],
      ),
    ).toBe(true);

    // End-to-end wake listener check
    let serverSummary = { ...localAfterPatch, entries: [] as PersistentChatEntry[] };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({ ok: true, sessions: [serverSummary] });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    await api.fetchProductBootstrap();

    const sessionsRef = { current: [localAfterPatch] };
    const loadHistory = vi.fn(async () => null); // simulates transient fetch failure on first remote wake
    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      sessionsRef,
      activeSessionIdRef: { current: 'sess_1' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      reattachActiveSessionRun: async () => false,
      loadHistory,
    });

    // Wake 1: server updatedAt matches local PATCH -> zero flash, zero loadHistory
    for (const fn of winListeners.get('focus') ?? []) fn({ type: 'focus' } as Event);
    await flush();
    expect(sessionsRef.current[0]?.entries).toEqual([e1]);
    expect(loadHistory).not.toHaveBeenCalled();

    // Wake 2: genuine remote turn arrives, but loadHistory fails transiently -> entries stay visible
    serverSummary = { ...localAfterPatch, updatedAt: '2026-12-25T00:12:00Z', activeLeafId: 'e2', entries: [] };
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(sessionsRef.current[0]?.updatedAt).toBe('2026-12-25T00:12:00Z');
    expect(sessionsRef.current[0]?.entries).toEqual([e1]);

    // Wake 3: loadHistory succeeds -> entries are replaced with full remote transcript
    loadHistory.mockImplementationOnce(async () => {
      sessionsRef.current = [{ ...serverSummary, entries: [e1, e2] }];
      return sessionsRef.current[0]!;
    });
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(loadHistory).toHaveBeenCalledTimes(2);
    expect(sessionsRef.current[0]?.entries).toEqual([e1, e2]);

    dispose();
  });

  it('retries loadHistory on subsequent wakes when a same-leaf entry update fails its first load', async () => {
    const e1Old = makeEntry('e1', null, 'assistant', 'partial text');
    const e1Updated = makeEntry('e1', null, 'assistant', 'finalized upserted text');
    const initial = makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [e1Old] });
    const summaryBumped = makeSession({ updatedAt: '2026-12-25T00:02:00Z', activeLeafId: 'e1', entries: [] });

    // Pure helper synthesis: same leaf, updatedAt 00:01 -> 00:02, first loadHistory fails
    const afterWake1 = mergeBootstrapSessionsPreservingEntries([initial], [summaryBumped], { preserveEntriesSessionId: 'sess_1' });
    expect(afterWake1[0]?.updatedAt).toBe('2026-12-25T00:02:00Z');
    expect(afterWake1[0]?.entries).toEqual([e1Old]);
    expect(shouldReloadActiveSessionOnWake(initial, summaryBumped, afterWake1[0])).toBe(true);
    // Caller's original initial.entries must not be tainted
    expect(shouldReloadActiveSessionOnWake(initial, { ...initial, entries: [] }, initial)).toBe(false);

    // Second wake with identical summary (00:02, same leaf e1) must still request reload
    const afterWake2 = mergeBootstrapSessionsPreservingEntries(afterWake1, [summaryBumped], { preserveEntriesSessionId: 'sess_1' });
    expect(afterWake2).toBe(afterWake1);
    expect(shouldReloadActiveSessionOnWake(afterWake1[0], summaryBumped, afterWake2[0])).toBe(true);
    expect(shouldReloadActiveSessionOnWake(afterWake1[0], undefined, afterWake2[0])).toBe(true);
    // A local metadata PATCH while stale must not clear the pending reload marker
    const afterLocalPatch = applyConfirmedSessionPatch(afterWake2, 'sess_1', {
      ...summaryBumped, title: 'Renamed', updatedAt: '2026-12-25T00:03:00Z',
    }, { fields: { title: 'Renamed' } });
    expect(shouldReloadActiveSessionOnWake(afterLocalPatch[0], { ...afterLocalPatch[0]!, entries: [] }, afterLocalPatch[0])).toBe(true);
    // Dropping preserveEntriesSessionId (inactive/bootstrap) invalidates stale entries to []
    expect(mergeBootstrapSessionsPreservingEntries(afterWake2, [summaryBumped])[0]?.entries).toEqual([]);

    // End-to-end wake listener: same leaf, 00:01 -> 00:02, fail once then succeed
    const winListeners = installWakeWindowStub();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) return Response.json({ ok: true, sessions: [summaryBumped] });
      return Response.json({ ok: false }, { status: 404 });
    }));
    await api.fetchProductBootstrap();

    const sessionsRef = { current: [initial] };
    const loadHistory = vi.fn(async () => null);
    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      sessionsRef,
      activeSessionIdRef: { current: 'sess_1' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => { sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater; },
      reattachActiveSessionRun: async () => false,
      loadHistory,
    });

    // Wake 1: loadHistory fails -> old entry stays visible
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(sessionsRef.current[0]?.entries).toEqual([e1Old]);

    // Wake 2: same leaf & same 00:02 summary -> MUST retry loadHistory and apply updated entry
    loadHistory.mockImplementationOnce(async () => {
      sessionsRef.current = [{ ...summaryBumped, entries: [e1Updated] }];
      return sessionsRef.current[0]!;
    });
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(loadHistory).toHaveBeenCalledTimes(2);
    expect(sessionsRef.current[0]?.entries).toEqual([e1Updated]);

    // Wake 3: now hydrated with fresh entries -> must not reload again
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(loadHistory).toHaveBeenCalledTimes(2);
    dispose();
  });
});
