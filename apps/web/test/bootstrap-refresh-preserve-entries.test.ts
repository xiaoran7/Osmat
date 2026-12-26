/**
 * Behavioral regression tests for `refreshBootstrap` stale-entry preservation,
 * active streaming protection, transient `loadHistory` retry, and unchanged bootstrap responses
 * (`bootstrap-refresh-preserve-entries.test.ts`).
 * Author: Tanner
 */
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

import {
  mergeBootstrapSessionsPreservingEntries,
  shouldReloadActiveSessionAfterBootstrap,
} from '../src/state/sessionPatchMerge';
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

function makeBootstrapBody(sessions: PersistentChatSession[]) {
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
  };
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
});
