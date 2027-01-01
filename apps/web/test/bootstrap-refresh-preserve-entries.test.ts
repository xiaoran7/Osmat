/**
 * Behavioral regression tests for `refreshBootstrap` stale-entry preservation,
 * active streaming protection, transient `loadHistory` retry, and unchanged bootstrap responses
 * (`bootstrap-refresh-preserve-entries.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatEntry, PersistentChatSession, SkillDocument } from '@osmat/protocol';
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

import {
  mergeBootstrapSessionsPreservingEntries,
  shouldReloadActiveSessionAfterBootstrap,
} from '../src/state/sessionPatchMerge';
import { setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import { shouldApplyBootstrapSkills } from '../src/state/useProductStoreAux';
import { useProductStore } from '../src/state/useProductStore';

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
    title: 'Session 1',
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

function installBrowserStubs(): void {
  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('window', {
    localStorage: localStorageStub,
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', pathname: '/', search: '', hash: '' },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  });
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

function makeBootstrapBody(sessions: PersistentChatSession[], overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    version: '2.11.2',
    sessions,
    settings: { defaultModelId: 'm1', defaultHarnessMode: 'auto', defaultExecutionPlane: 'cloud-hub' },
    models: [{ id: 'm1', name: 'M1', provider: 'test', contextWindow: 128000, maxOutputTokens: 8192, modalities: { input: ['text'], output: ['text'] } }],
    workspaces: [{ id: 'ws-a', path: '/ws/a', label: 'ws-a', exists: true }],
    memory: { memoryRaw: '', userRaw: '', memoryEntries: [], userEntries: [], memoryChars: 0, userChars: 0, memoryLimit: 2200, userLimit: 1375 },
    skills: [],
    agents: [],
    checkpoints: [],
    hostCapabilities: { platform: 'linux', workspaceRoot: '/ws/a' },
    ...overrides,
  };
}

function makeSkill(id: string, source: 'builtin' | 'global' | 'project', summary = id): SkillDocument {
  return { id, name: id, category: 'general', summary, content: `# ${id}`, enabled: true, autoLoad: false, source, updatedAt: '2026-12-25T00:00:00Z' };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

describe('sessionPatchMerge bootstrap reconciliation helpers', () => {
  it('protects streaming sessions from summary overwrite and retains in-flight sessions missing from incoming', () => {
    const e1 = makeEntry('e1', null, 'user', 'live prompt');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'streaming token...');
    const streaming = makeSession({
      sessionId: 'sess_stream',
      updatedAt: '2026-12-25T00:05:00Z',
      activeLeafId: 'e2',
      entries: [e1, e2],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      updatedAt: '2026-12-25T00:01:00Z',
      activeLeafId: 'e1',
      entries: [e1],
    });
    const inactive = makeSession({
      sessionId: 'sess_bg',
      updatedAt: '2026-12-25T00:01:00Z',
      activeLeafId: 'e1',
      entries: [e1],
    });

    // Streaming session present in incoming with lagged/empty summary: kept verbatim
    const mergedInList = mergeBootstrapSessionsPreservingEntries(
      [streaming, active, inactive],
      [
        { ...streaming, updatedAt: '2026-12-25T00:06:00Z', activeLeafId: 'e1', entries: [] },
        { ...active, updatedAt: '2026-12-25T00:06:00Z', activeLeafId: 'e2', entries: [] },
        { ...inactive, updatedAt: '2026-12-25T00:06:00Z', activeLeafId: 'e2', entries: [] },
      ],
      { preserveEntriesSessionId: 'sess_active', streamingSessionId: 'sess_stream' },
    );
    expect(mergedInList.find((s) => s.sessionId === 'sess_stream')).toBe(streaming);
    expect(mergedInList.find((s) => s.sessionId === 'sess_active')?.entries).toEqual([e1]);
    expect(mergedInList.find((s) => s.sessionId === 'sess_bg')?.entries).toEqual([]);

    // Active session can still reload when a different background session is streaming
    expect(shouldReloadActiveSessionAfterBootstrap({
      activeSessionId: 'sess_active',
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_stream',
      startingRun: false,
      historyFailed: false,
      beforeActive: active,
      incomingActive: { ...active, updatedAt: '2026-12-25T00:06:00Z', activeLeafId: 'e2', entries: [] },
      currentActive: mergedInList.find((s) => s.sessionId === 'sess_active'),
    })).toBe(true);

    // Streaming session missing from incoming (newly created live run) is retained unless deleted
    const mergedMissing = mergeBootstrapSessionsPreservingEntries(
      [streaming, active],
      [{ ...active, entries: [] }],
      { preserveEntriesSessionId: 'sess_active', streamingSessionId: 'sess_stream' },
    );
    expect(mergedMissing.map((s) => s.sessionId)).toContain('sess_stream');
    expect(mergedMissing.find((s) => s.sessionId === 'sess_stream')).toBe(streaming);

    // Reload is blocked when streaming or starting for the active session, deleted, or unavailable
    expect(shouldReloadActiveSessionAfterBootstrap({
      activeSessionId: 'sess_stream',
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_stream',
      startingRun: false,
      historyFailed: true,
      beforeActive: streaming,
      incomingActive: { ...streaming, updatedAt: '2026-12-25T00:07:00Z', entries: [] },
      currentActive: streaming,
    })).toBe(false);
    expect(shouldReloadActiveSessionAfterBootstrap({
      activeSessionId: 'sess_active',
      deletedSessionIds: new Set(),
      streamingSessionId: null,
      startingRun: true,
      historyFailed: true,
      beforeActive: active,
      incomingActive: { ...active, updatedAt: '2026-12-25T00:07:00Z', entries: [] },
      currentActive: active,
    })).toBe(false);
    expect(shouldReloadActiveSessionAfterBootstrap({
      activeSessionId: 'sess_active',
      sessionsUnavailable: true,
      deletedSessionIds: new Set(),
      beforeActive: active,
      incomingActive: undefined,
      currentActive: active,
    })).toBe(false);
  });

  it('preserves in-flight created or branched sessions, prunes server-deleted ones, and guards against older bootstrap metadata', () => {
    const e1 = makeEntry('e1', null, 'user', 'existing turn');
    const existing = makeSession({
      sessionId: 'sess_existing',
      title: 'Server Confirmed Title',
      pinned: true,
      updatedAt: '2026-12-25T00:05:00Z',
      entries: [e1],
    });
    const serverDeleted = makeSession({
      sessionId: 'sess_deleted_remote',
      title: 'Deleted On Server',
      updatedAt: '2026-12-25T00:02:00Z',
      entries: [e1],
    });
    const createdInFlight = makeSession({
      sessionId: 'sess_created',
      title: 'New Chat',
      updatedAt: '2026-12-25T00:06:00Z',
      entries: [],
      activeLeafId: null,
    });
    const branchedInFlight = makeSession({
      sessionId: 'sess_branched',
      title: 'Branched Chat',
      updatedAt: '2026-12-25T00:07:00Z',
      entries: [e1],
    });
    const locallyDeletedInFlight = makeSession({
      sessionId: 'sess_local_del',
      title: 'Created Then Deleted',
      updatedAt: '2026-12-25T00:08:00Z',
      entries: [],
      activeLeafId: null,
    });

    const knownBefore = new Set(['sess_existing', 'sess_deleted_remote']);
    const prev = [locallyDeletedInFlight, branchedInFlight, createdInFlight, existing, serverDeleted];

    // Stale bootstrap payload: older updatedAt for sess_existing, misses in-flight & server-deleted sessions
    const staleIncoming = [
      makeSession({
        sessionId: 'sess_existing',
        title: 'Stale Old Title',
        pinned: false,
        updatedAt: '2026-12-25T00:01:00Z',
        entries: [],
      }),
    ];
    const merged = mergeBootstrapSessionsPreservingEntries(prev, staleIncoming, {
      knownSessionIdsBeforeFetch: knownBefore,
      deletedSessionIds: new Set(['sess_local_del']),
    });
    expect(merged.map((s) => s.sessionId)).toEqual(['sess_existing', 'sess_branched', 'sess_created']);
    // Strictly older incoming metadata must not roll back existing session or wipe its entries
    expect(merged.find((s) => s.sessionId === 'sess_existing')).toBe(existing);
    expect(merged.find((s) => s.sessionId === 'sess_branched')).toBe(branchedInFlight);
    expect(merged.find((s) => s.sessionId === 'sess_created')).toBe(createdInFlight);

    // Cold-boot case: knownSessionIdsBeforeFetch is empty -> in-flight created session is preserved
    const coldMerged = mergeBootstrapSessionsPreservingEntries(
      [createdInFlight],
      [makeSession({ sessionId: 'sess_existing', updatedAt: '2026-12-25T00:05:00Z', entries: [] })],
      { knownSessionIdsBeforeFetch: new Set() },
    );
    expect(coldMerged.map((s) => s.sessionId)).toEqual(['sess_created', 'sess_existing']);

    // Strictly older incoming on identical list preserves array reference
    const singlePrev = [existing];
    expect(mergeBootstrapSessionsPreservingEntries(singlePrev, staleIncoming)).toBe(singlePrev);

    // Equal server timestamp allows metadata updates
    const equalIncoming = [
      makeSession({
        sessionId: 'sess_existing',
        title: 'Equal Timestamp Update',
        pinned: true,
        updatedAt: '2026-12-25T00:05:00Z',
        entries: [],
      }),
    ];
    const equalMerged = mergeBootstrapSessionsPreservingEntries(singlePrev, equalIncoming);
    expect(equalMerged[0]?.title).toBe('Equal Timestamp Update');
    expect(equalMerged[0]?.entries).toEqual([e1]);

    // Newer server timestamp allows metadata updates
    const newerIncoming = [
      makeSession({
        sessionId: 'sess_existing',
        title: 'Newer Server Title',
        pinned: false,
        updatedAt: '2026-12-25T00:09:00Z',
        entries: [],
      }),
    ];
    const newerMerged = mergeBootstrapSessionsPreservingEntries(singlePrev, newerIncoming);
    expect(newerMerged[0]?.title).toBe('Newer Server Title');
    expect(newerMerged[0]?.pinned).toBe(false);
    expect(newerMerged[0]?.updatedAt).toBe('2026-12-25T00:09:00Z');
  });
});

describe('useProductStore refreshBootstrap preserves active entries and reloads on drift', () => {
  it('keeps active entries visible without blank flash on drifted updatedAt/activeLeafId and reloads history', async () => {
    installBrowserStubs();
    const e1 = makeEntry('e1', null, 'user', 'turn 1');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'remote turn 2');
    let summary = makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [] });
    let sessionFetchCount = 0;
    let deferredReload: { resolve: (res: Response) => void } | null = null;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json(makeBootstrapBody([summary]));
      }
      if (url.includes('/v1/sessions/sess_1')) {
        sessionFetchCount += 1;
        if (sessionFetchCount === 1) {
          return Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [e1] }) });
        }
        return await new Promise<Response>((resolve) => {
          deferredReload = { resolve };
        });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.entries).toEqual([e1]);
    expect(sessionFetchCount).toBe(1);

    // Server summary drifts (updatedAt + activeLeafId bumped, entries: [])
    summary = makeSession({ updatedAt: '2026-12-25T00:05:00Z', activeLeafId: 'e2', entries: [] });
    await store.refreshBootstrap();
    store = renderStore(h, 'sess_1');

    // Before loadHistory resolves, active entries must remain visible (no blank flash)
    expect(store.activeSession?.updatedAt).toBe('2026-12-25T00:05:00Z');
    expect(store.activeSession?.activeLeafId).toBe('e2');
    expect(store.activeSession?.entries).toEqual([e1]);
    expect(sessionFetchCount).toBe(2);

    // Once loadHistory resolves, full updated transcript replaces stale entries
    deferredReload!.resolve(
      Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:05:00Z', activeLeafId: 'e2', entries: [e1, e2] }) }),
    );
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.entries).toEqual([e1, e2]);

    for (const eff of h.effects) eff.cleanup?.();
  });

  it('retains stale-marked entries on transient loadHistory failure and retries on next refreshBootstrap', async () => {
    installBrowserStubs();
    const e1Old = makeEntry('e1', null, 'assistant', 'partial text');
    const e1Updated = makeEntry('e1', null, 'assistant', 'finalized text');
    let summary = makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [] });
    let sessionFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json(makeBootstrapBody([summary]));
      }
      if (url.includes('/v1/sessions/sess_1')) {
        sessionFetchCount += 1;
        if (sessionFetchCount === 1) {
          return Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [e1Old] }) });
        }
        if (sessionFetchCount === 2) {
          return Response.json({ ok: false, error: 'temporary outage' }, { status: 503 });
        }
        return Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:02:00Z', activeLeafId: 'e1', entries: [e1Updated] }) });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.entries).toEqual([e1Old]);
    expect(sessionFetchCount).toBe(1);

    // Refresh 1: same-leaf updatedAt drift, loadHistory fails transiently -> old entries stay visible
    summary = makeSession({ updatedAt: '2026-12-25T00:02:00Z', activeLeafId: 'e1', entries: [] });
    await store.refreshBootstrap();
    await flush();
    store = renderStore(h, 'sess_1');
    expect(sessionFetchCount).toBe(2);
    expect(store.sessionHistory).toBe('failed');
    expect(store.activeSession?.entries).toEqual([e1Old]);

    // Refresh 2: identical drifted summary -> retries loadHistory and hydrates updated entry
    await store.refreshBootstrap();
    await flush();
    store = renderStore(h, 'sess_1');
    expect(sessionFetchCount).toBe(3);
    expect(store.sessionHistory).toBeUndefined();
    expect(store.activeSession?.entries).toEqual([e1Updated]);

    // Refresh 3: now hydrated and unchanged -> no redundant loadHistory
    await store.refreshBootstrap();
    await flush();
    store = renderStore(h, 'sess_1');
    expect(sessionFetchCount).toBe(3);
    expect(store.activeSession?.entries).toEqual([e1Updated]);

    for (const eff of h.effects) eff.cleanup?.();
  });

  it('skips loadHistory and preserves session reference on unchanged ETag/304-equivalent bootstrap responses', async () => {
    installBrowserStubs();
    const e1 = makeEntry('e1', null, 'user', 'unchanged turn');
    const summary = makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [] });
    let sessionFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify(makeBootstrapBody([summary])), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"boot-v1"' },
        });
      }
      if (url.includes('/v1/sessions/sess_1')) {
        sessionFetchCount += 1;
        return Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [e1] }) });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    const hydratedSessionsRef = store.sessions;
    expect(store.activeSession?.entries).toEqual([e1]);
    expect(sessionFetchCount).toBe(1);

    await store.refreshBootstrap();
    await flush();
    store = renderStore(h, 'sess_1');
    expect(sessionFetchCount).toBe(1);
    expect(store.sessions).toBe(hydratedSessionsRef);
    expect(store.activeSession?.entries).toEqual([e1]);

    for (const eff of h.effects) eff.cleanup?.();
  });

  it('protects active streaming session entries and defers loadHistory during concurrent refreshBootstrap', async () => {
    installBrowserStubs();
    const e1 = makeEntry('e1', null, 'user', 'initial turn');
    let summary = makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [] });
    let sessionFetchCount = 0;
    let closeStream: (() => void) | null = null;
    const encoder = new TextEncoder();

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json(makeBootstrapBody([summary]));
      }
      if (url.includes('/v1/sessions/sess_1')) {
        sessionFetchCount += 1;
        return Response.json({ ok: true, session: makeSession({ updatedAt: '2026-12-25T00:01:00Z', activeLeafId: 'e1', entries: [e1] }) });
      }
      if (url.includes('/v1/runs/stream')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: run_started\ndata: {"runId":"run_live_1","sessionId":"sess_1"}\n\n'));
            controller.enqueue(encoder.encode('event: text_delta\ndata: {"delta":"streaming live reply"}\n\n'));
            closeStream = () => {
              try {
                controller.enqueue(encoder.encode('event: run_finished\ndata: {"runId":"run_live_1"}\n\n'));
                controller.close();
              } catch { /* already closed */ }
            };
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.entries).toEqual([e1]);
    expect(sessionFetchCount).toBe(1);

    // Start an active streaming run on sess_1
    const sendPromise = store.sendPrompt('follow-up while streaming', 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.streamingRun?.sessionId).toBe('sess_1');
    const liveEntriesBeforeBootstrap = store.activeSession?.entries ?? [];
    expect(liveEntriesBeforeBootstrap.length).toBeGreaterThanOrEqual(2);

    // Concurrent refreshBootstrap completes with drifted server summary -> must not overwrite live entries or call loadHistory
    summary = makeSession({ updatedAt: '2026-12-25T00:09:00Z', activeLeafId: 'e1', entries: [] });
    await store.refreshBootstrap();
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.activeSession?.entries).toEqual(liveEntriesBeforeBootstrap);
    expect(sessionFetchCount).toBe(1);

    // Cleanly finish the stream
    closeStream?.();
    await sendPromise;
    await flush();
    for (const eff of h.effects) eff.cleanup?.();
  });

  it('preserves a session created via createNewSession while refreshBootstrap is in flight while pruning server-deleted sessions', async () => {
    installBrowserStubs();
    const s1 = makeSession({ sessionId: 'sess_1', title: 'Kept', updatedAt: '2026-12-25T00:01:00Z', entries: [] });
    const s2 = makeSession({ sessionId: 'sess_2', title: 'Server Deleted', updatedAt: '2026-12-25T00:02:00Z', entries: [] });
    const sNew = makeSession({
      sessionId: 'sess_new',
      title: 'In-Flight Created',
      updatedAt: '2026-12-25T00:05:00Z',
      entries: [],
      activeLeafId: null,
    });
    let bootCount = 0;
    let deferredBoot: { resolve: (res: Response) => void } | null = null;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        bootCount += 1;
        if (bootCount === 1) {
          return Response.json(makeBootstrapBody([s2, s1]));
        }
        return await new Promise<Response>((resolve) => {
          deferredBoot = { resolve };
        });
      }
      if (url.endsWith('/v1/sessions') && init?.method === 'POST') {
        return Response.json({ ok: true, session: sNew });
      }
      if (url.includes('/v1/sessions/sess_1')) {
        return Response.json({ ok: true, session: makeSession({ sessionId: 'sess_1', title: 'Kept', updatedAt: '2026-12-25T00:01:00Z' }) });
      }
      if (url.includes('/v1/sessions/sess_new')) {
        return Response.json({ ok: true, session: sNew });
      }
      return Response.json({ ok: true, runs: [] });
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess_1');
    await flush();
    store = renderStore(h, 'sess_1');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_2', 'sess_1']);

    // Start refreshBootstrap (captures beforeSessionIds = {sess_2, sess_1})
    const refreshPromise = store.refreshBootstrap();
    await flush();
    expect(deferredBoot).not.toBeNull();

    // Create a new session while bootstrap is still in flight
    await store.createNewSession();
    store = renderStore(h, 'sess_1');
    expect(store.activeSessionId).toBe('sess_new');
    expect(store.sessions.map((s) => s.sessionId)).toContain('sess_new');

    // Bootstrap resolves with only sess_1 (sess_2 deleted on server, sess_new not yet in snapshot)
    deferredBoot!.resolve(Response.json(makeBootstrapBody([s1])));
    await refreshPromise;
    await flush();
    store = renderStore(h, 'sess_1');

    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_new', 'sess_1']);
    expect(store.activeSession?.sessionId).toBe('sess_new');

    for (const eff of h.effects) eff.cleanup?.();
  });
});

describe('useProductStore refreshBootstrap preserves active workspace skills', () => {
  it('evaluates shouldApplyBootstrapSkills across hydrated workspace, cold boot, empty workspace, and mode switches', () => {
    const base = { startSkillsSeq: 2, currentSkillsSeq: 2, startConnectionMode: 'server-hub' as const, bootConnectionMode: 'server-hub' as const, selectedWorkspacePath: '/ws/a', hydratedWorkspacePath: '/ws/a' };
    expect(shouldApplyBootstrapSkills(base)).toBe(false);
    expect(shouldApplyBootstrapSkills({ ...base, hydratedWorkspacePath: null })).toBe(true);
    expect(shouldApplyBootstrapSkills({ ...base, hydratedWorkspacePath: '/ws/other' })).toBe(true);
    expect(shouldApplyBootstrapSkills({ ...base, selectedWorkspacePath: '   ' })).toBe(true);
    expect(shouldApplyBootstrapSkills({ ...base, bootConnectionMode: 'android-standalone' })).toBe(true);
    expect(shouldApplyBootstrapSkills({ ...base, bootConnectionMode: 'browser-local' })).toBe(true);
    expect(shouldApplyBootstrapSkills({ ...base, hydratedWorkspacePath: null, currentSkillsSeq: 3 })).toBe(false);
  });

  it('applies boot.skills on cold boot, preserves project skills during refreshBootstrap and /v1/skills 500, refreshes on recovery, and applies on mode switch', async () => {
    installBrowserStubs();
    const globalShared = makeSkill('shared-skill', 'global', 'global');
    const projectShared = makeSkill('shared-skill', 'project', 'project override');
    const projectOnly = makeSkill('proj-a-only', 'project', 'project only');
    const projectAdded = makeSkill('proj-a-extra', 'project', 'added later');
    let skillsReq = 0;
    let serverUp = true;
    let deferredSkills: { resolve: (res: Response) => void } | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return serverUp ? Response.json(makeBootstrapBody([], { skills: [globalShared] })) : Response.json({ ok: false }, { status: 503 });
      }
      if (url.includes('/v1/skills')) {
        skillsReq += 1;
        if (skillsReq === 1 || skillsReq === 2) return await new Promise<Response>((resolve) => { deferredSkills = { resolve }; });
        return Response.json({ ok: true, skills: [projectShared, projectOnly, projectAdded] });
      }
      return Response.json({ ok: true, runs: [] });
    }));
    const h = createHarness();
    let store = renderStore(h);
    await flush();
    store = renderStore(h);
    expect(store.skills).toEqual([globalShared]);
    expect(skillsReq).toBe(1);
    deferredSkills!.resolve(Response.json({ ok: true, skills: [projectShared, projectOnly] }));
    deferredSkills = null;
    await flush();
    store = renderStore(h);
    expect(store.skills.map((s) => `${s.id}:${s.source}`)).toEqual(['shared-skill:project', 'proj-a-only:project']);
    await store.refreshBootstrap();
    store = renderStore(h);
    expect(store.skills.map((s) => `${s.id}:${s.source}`)).toEqual(['shared-skill:project', 'proj-a-only:project']);
    expect(skillsReq).toBe(2);
    deferredSkills!.resolve(Response.json({ ok: false, error: 'boom' }, { status: 500 }));
    await flush();
    store = renderStore(h);
    expect(store.skills.map((s) => `${s.id}:${s.source}`)).toEqual(['shared-skill:project', 'proj-a-only:project']);
    await store.refreshBootstrap();
    store = renderStore(h);
    await flush();
    store = renderStore(h);
    expect(store.skills.map((s) => `${s.id}:${s.source}`)).toEqual(['shared-skill:project', 'proj-a-only:project', 'proj-a-extra:project']);
    serverUp = false;
    await store.refreshBootstrap();
    store = renderStore(h);
    expect(store.connectionMode).toBe('browser-local');
    expect(store.skills.some((s) => s.id === 'proj-a-only')).toBe(false);
    for (const eff of h.effects) eff.cleanup?.();
  });

  it('still applies boot.skills when selectedWorkspacePath is empty or transitioning to android-standalone', async () => {
    installBrowserStubs();
    setStoredGatewayBaseUrl('http://127.0.0.1:4391');
    let bootSkills = [makeSkill('global-v1', 'global')];
    let serverUp = true;
    const androidSkill = makeSkill('android-skill', 'global');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return serverUp
          ? Response.json(makeBootstrapBody([], { skills: bootSkills, workspaces: [], hostCapabilities: { platform: 'linux', workspaceRoot: '' } }))
          : Response.json({ ok: false }, { status: 503 });
      }
      if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.11.7', config: {} });
      if (url.includes('/v1/skills')) return serverUp ? Response.json({ ok: false }, { status: 500 }) : Response.json({ ok: true, skills: [androidSkill] });
      if (url.includes('/v1/sessions')) return Response.json({ ok: true, sessions: [] });
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      return Response.json({ ok: true, runs: [] });
    }));
    const h = createHarness();
    let store = renderStore(h);
    await flush();
    store = renderStore(h);
    expect(store.selectedWorkspacePath).toBe('');
    expect(store.skills.map((s) => s.id)).toEqual(['global-v1']);
    bootSkills = [makeSkill('global-v2', 'global')];
    await store.refreshBootstrap();
    store = renderStore(h);
    expect(store.skills.map((s) => s.id)).toEqual(['global-v2']);
    serverUp = false;
    await store.refreshBootstrap();
    store = renderStore(h);
    expect(store.connectionMode).toBe('android-standalone');
    expect(store.skills.map((s) => s.id)).toEqual(['android-skill']);
    setStoredGatewayBaseUrl('');
    for (const eff of h.effects) eff.cleanup?.();
  });
});
