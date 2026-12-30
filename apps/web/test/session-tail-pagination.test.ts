/**
 * Regression suite for tail-first active-branch session pagination (`productSessionPagination.ts`),
 * sequential `loadOlderHistory` deduplication & live-tail preservation, branch switching hydration,
 * search jump hydration outside the loaded tail window, and timeline load-earlier controls.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/productBranchSwitcher';
import {
  DEFAULT_SESSION_PAGE_LIMIT,
  fetchProductSessionPage,
  fetchRunSnapshot,
  mergeSiblingBranchDescriptors,
  prependOlderSessionEntries,
  useProductSessionPagination,
  type SessionPaginationState,
} from '../src/state/productSessionPagination';
import { buildSiblingBranchIndex } from '../src/state/productSessionTree';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
}

const hookBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = hookBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = hookBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = hookBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
  };
});

function makeLinearEntries(count: number, prefix = 'e'): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx + 1}`,
    parentId: idx === 0 ? null : `${prefix}-${idx}`,
    timestamp: new Date(Date.UTC(2026, 11, 27, 0, 0, idx)).toISOString(),
    kind: idx % 2 === 0 ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    content: `${prefix} turn ${idx + 1}: ${'payload-segment '.repeat(8)}`,
  }));
}

function makeSession(sessionId: string, entries: SessionTreeEntry[], activeLeafId?: string | null): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T01:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
    entries,
    todos: [],
  };
}

async function connectServerHub() {
  vi.stubGlobal('fetch', async () => Response.json({
    ok: true,
    sessions: [],
    memory: {},
    skills: [],
    settings: {},
  }));
  const boot = await fetchProductBootstrap();
  expect(boot.connectionMode).toBe('server-hub');
}

function mountPaginationHook(deps: Parameters<typeof useProductSessionPagination>[0]) {
  const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
  hookBox.current = harness;
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    return useProductSessionPagination(deps);
  };
  return { render };
}

function mountSearchJumpHook(deps: Parameters<typeof useSessionSearchJump>[0]) {
  const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
  hookBox.current = harness;
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    return useSessionSearchJump(deps);
  };
  return { render };
}

describe('tail-first session pagination client and store hydration', () => {
  afterEach(() => {
    hookBox.current = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hydrates only the newest tail page of a 1,200-entry session and loads older pages sequentially without duplicates', async () => {
    await connectServerHub();
    const allEntries = makeLinearEntries(1200, 'huge');
    const fullPayloadBytes = Buffer.byteLength(
      JSON.stringify({ ok: true, session: makeSession('sess-huge', allEntries) }),
      'utf8',
    );
    const requestedUrls: string[] = [];
    let firstTailPayloadBytes = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      requestedUrls.push(`${url.pathname}${url.search}`);
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
      const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
      const isTail = url.searchParams.get('tail') === '1';
      const start = isTail ? Math.max(0, allEntries.length - offset - limit) : offset;
      const end = isTail ? Math.max(0, allEntries.length - offset) : Math.min(allEntries.length, offset + limit);
      const slice = allEntries.slice(start, end);
      const body = {
        ok: true,
        session: makeSession('sess-huge', slice, allEntries.at(-1)!.id),
        totalEntries: allEntries.length,
        offset: start,
        limit,
        hasMore: isTail ? start > 0 : end < allEntries.length,
      };
      if (isTail && firstTailPayloadBytes === 0) {
        firstTailPayloadBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
      }
      return Response.json(body);
    }));

    let sessions: PersistentChatSession[] = [makeSession('sess-huge', [], allEntries.at(-1)!.id)];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const activeSessionIdRef = { current: 'sess-huge' };
    const selectSessionSeqRef = { current: 0 };
    const gatewayScopeSeqRef = { current: 0 };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };
    const setHistory = vi.fn();

    const { render } = mountPaginationHook({
      sessionsRef,
      setSessions,
      activeSessionIdRef,
      selectSessionSeqRef,
      gatewayScopeSeqRef,
      deletedSessionIdsRef,
      streamingRunRef,
      getLiveEntries: () => [],
      setHistory,
    });

    // 1. Initial loadHistory fetches only the newest tail page of the active branch.
    const [hydrated, reselected] = await Promise.all([render().loadHistory('sess-huge'), render().loadHistory('sess-huge')]);
    expect(hydrated).not.toBeNull();
    expect(reselected).toBe(hydrated);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toBe(`/v1/sessions/sess-huge?branch=active&tail=1&limit=${DEFAULT_SESSION_PAGE_LIMIT}`);
    expect(sessions[0]!.entries).toHaveLength(100);
    expect(sessions[0]!.entries[0]!.id).toBe('huge-1101');
    expect(sessions[0]!.entries.at(-1)!.id).toBe('huge-1200');
    expect(firstTailPayloadBytes).toBeLessThan(fullPayloadBytes * 0.15);

    const p1 = render().paginationBySession['sess-huge'];
    expect(p1).toMatchObject({
      totalEntries: 1200,
      loadedOffset: 1100,
      hasMoreOlder: true,
      loadingOlder: false,
    });

    // Simulate a live entry appended at the tail while user scrolls up to load older history.
    const liveEntry: SessionTreeEntry = {
      id: 'huge-live-1201',
      parentId: 'huge-1200',
      timestamp: '2026-12-27T02:00:00.000Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'streaming reply',
    };
    setSessions((prev) => prev.map((s) => ({ ...s, entries: [...s.entries, liveEntry] })));

    // 2. Load older page #1 (offset=1000, limit=100).
    const okOlder = await render().loadOlderHistory('sess-huge');
    expect(okOlder).toBe(true);
    expect(requestedUrls[1]).toBe('/v1/sessions/sess-huge?branch=active&limit=100&offset=1000');
    expect(sessions[0]!.entries).toHaveLength(201);
    expect(sessions[0]!.entries[0]!.id).toBe('huge-1001');
    expect(sessions[0]!.entries[199]!.id).toBe('huge-1200');
    expect(sessions[0]!.entries[200]!.id).toBe('huge-live-1201');
    expect(new Set(sessions[0]!.entries.map((e) => e.id)).size).toBe(201);

    // 3. Continue loading remaining older pages until hasMoreOlder becomes false.
    let guard = 0;
    while (render().paginationBySession['sess-huge']?.hasMoreOlder && guard < 20) {
      expect(await render().loadOlderHistory('sess-huge')).toBe(true);
      guard += 1;
    }
    expect(guard).toBe(10);
    expect(render().paginationBySession['sess-huge']).toMatchObject({
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
    });
    expect(sessions[0]!.entries).toHaveLength(1201);
    expect(sessions[0]!.entries[0]!.id).toBe('huge-1');
    expect(sessions[0]!.entries.at(-1)!.id).toBe('huge-live-1201');
    expect(new Set(sessions[0]!.entries.map((e) => e.id)).size).toBe(1201);

    // Further loadOlderHistory is a no-op once exhausted.
    expect(await render().loadOlderHistory('sess-huge')).toBe(false);

    allEntries.push({ ...liveEntry, content: 'final answer' });
    const runEpochRef = { current: 7 };
    const params = { sessionId: 'sess-huge', myEpoch: 7, runEpochRef, deletedSessionIdsRef, captureRunPage: render().captureRunPage };
    const snapshot = await fetchRunSnapshot(params);
    expect(requestedUrls.at(-1)).toBe('/v1/sessions/sess-huge?branch=active&tail=1&limit=100');
    expect(snapshot?.entries).toHaveLength(1201);
    expect(snapshot?.entries[0]?.id).toBe('huge-1');
    expect(snapshot?.entries.at(-1)?.content).toBe('final answer');
    const settled = render().paginationBySession['sess-huge'];
    expect(settled).toMatchObject({ totalEntries: 1201, loadedOffset: 0, hasMoreOlder: false });
    const stale = fetchRunSnapshot(params);
    selectSessionSeqRef.current++;
    expect(await stale).toBeNull();
    const next = fetchRunSnapshot(params);
    runEpochRef.current++;
    expect(await next).toBeNull();
    expect(render().paginationBySession['sess-huge']).toBe(settled);
  });

  it('deduplicates overlapping entries in prependOlderSessionEntries and preserves order', () => {
    const older = makeLinearEntries(4, 'm').slice(0, 3);
    const current = makeLinearEntries(5, 'm').slice(2);
    const merged = prependOlderSessionEntries(older, current);
    expect(merged.map((e) => e.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
  });

  it('hydrates the target branch when switchSessionBranchLeaf switches to an unloaded sibling leaf', async () => {
    await connectServerHub();
    const branchA: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'hi' },
      { id: 'leafA', parentId: 'u1', timestamp: '2026-12-27T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A' },
    ];
    const branchB: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'hi' },
      { id: 'leafB', parentId: 'u1', timestamp: '2026-12-27T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B' },
    ];

    let sessions: PersistentChatSession[] = [makeSession('s-branch', branchA, 'leafA')];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const activeSessionIdRef = { current: 's-branch' };

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        return Response.json({ ok: true, session: makeSession('s-branch', [], 'leafB') });
      }
      return Response.json({ ok: true, session: makeSession('s-branch', branchB, 'leafB') });
    }));

    const hydrateBranch = vi.fn(async (sid: string) => {
      const page = await fetchProductSessionPage(sid, { branch: 'active', tail: true, limit: 100 });
      if (page) setSessions((prev) => prev.map((s) => (s.sessionId === sid ? page.session : s)));
      return page?.session ?? null;
    });

    const switchLeaf = createBranchSwitcher(setSessions, vi.fn(), {
      activeSessionIdRef,
      sessionsRef,
      hydrateBranch,
    });

    const ok = await switchLeaf('s-branch', 'leafB');
    expect(ok).toBe(true);
    expect(hydrateBranch).toHaveBeenCalledWith('s-branch', 'leafB');
    expect(sessions[0]!.activeLeafId).toBe('leafB');
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(['u1', 'leafB']);
  });

  it('populates unloaded sibling branch entries via createBranchSwitcher -> async setSessions -> loadHistory without empty-timeline flash or stale discard', async () => {
    await connectServerHub();
    const branchA: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'hi' },
      { id: 'leafA', parentId: 'u1', timestamp: '2026-12-27T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A' },
    ];
    const branchB: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'hi' },
      { id: 'leafB', parentId: 'u1', timestamp: '2026-12-27T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B' },
    ];

    let sessions: PersistentChatSession[] = [
      { ...makeSession('s-race', branchA, 'leafA'), updatedAt: '2026-12-27T01:00:00.000Z' },
    ];
    const sessionsRef = { current: sessions };
    const observedSnapshots: Array<{ activeLeafId: string | null | undefined; entryIds: string[] }> = [];
    const pendingUpdaters: Array<(prev: PersistentChatSession[]) => PersistentChatSession[]> = [];
    const flushSessions = () => {
      while (pendingUpdaters.length > 0) {
        const updater = pendingUpdaters.shift()!;
        sessions = updater(sessions);
        sessionsRef.current = sessions;
        const cur = sessions[0];
        if (cur) {
          observedSnapshots.push({ activeLeafId: cur.activeLeafId, entryIds: cur.entries.map((e) => e.id) });
        }
      }
    };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      pendingUpdaters.push(typeof next === 'function' ? next : () => next);
    };

    const activeSessionIdRef = { current: 's-race' };
    const selectSessionSeqRef = { current: 0 };
    const gatewayScopeSeqRef = { current: 0 };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };
    const setHistory = vi.fn();

    const pages: Array<(res: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        return Response.json({
          ok: true,
          session: {
            ...makeSession('s-race', [], 'leafB'),
            updatedAt: '2026-12-27T01:05:00.000Z',
            todos: [{ id: 'todo-b', title: 'Branch B todo', status: 'pending' }],
          },
        });
      }
      return new Promise<Response>(resolve => pages.push(resolve));
    }));

    const { render } = mountPaginationHook({
      sessionsRef,
      setSessions,
      activeSessionIdRef,
      selectSessionSeqRef,
      gatewayScopeSeqRef,
      deletedSessionIdsRef,
      streamingRunRef,
      getLiveEntries: () => [],
      setHistory,
    });

    const refreshCompiledPrompt = vi.fn();
    const switchLeaf = createBranchSwitcher(setSessions, vi.fn(), {
      activeSessionIdRef,
      sessionsRef,
      hydrateBranch: render().loadHistory,
      refreshCompiledPrompt,
    });

    const previous = render().loadHistory('s-race');
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    const switchPromise = switchLeaf('s-race', 'leafB');
    await vi.waitFor(() => expect(pages).toHaveLength(2));

    // Simulate React flushing any queued setSessions while GET /v1/sessions/:id is still in flight.
    flushSessions();
    // Timeline must not flash into a mismatched { activeLeafId: 'leafB', entries: [u1, leafA] } state.
    expect(sessions[0]!.activeLeafId).toBe('leafA');
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(['u1', 'leafA']);

    // Resolve the paginated GET for the newly active branch B.
    pages[1]!(Response.json({
      ok: true,
      session: {
        ...makeSession('s-race', branchB, 'leafB'),
        updatedAt: '2026-12-27T01:05:00.000Z',
        todos: [{ id: 'todo-b', title: 'Branch B todo', status: 'pending' }],
      },
      totalEntries: 2,
      offset: 0,
      limit: 100,
      hasMore: false,
    }));

    const ok = await switchPromise;
    pages[0]!(Response.json({ ok: true, session: makeSession('s-race', branchA, 'leafA') }));
    expect(await previous).toBeNull();
    flushSessions();

    expect(ok).toBe(true);
    expect(refreshCompiledPrompt).toHaveBeenCalledWith(false, 'leafB');
    expect(sessions[0]!.activeLeafId).toBe('leafB');
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(['u1', 'leafB']);
    expect(sessions[0]!.todos).toEqual([{ id: 'todo-b', title: 'Branch B todo', status: 'pending' }]);
    // Verify no intermediate snapshot ever had activeLeafId === 'leafB' without 'leafB' in entries.
    expect(
      observedSnapshots.some((snap) => snap.activeLeafId === 'leafB' && !snap.entryIds.includes('leafB')),
    ).toBe(false);
  });

  it('hydrates full session in useSessionSearchJump when target entry is outside the loaded tail window', async () => {
    const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant'): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-27T00:00:00Z',
      kind,
      harnessMode: 'pi-sovereign',
      content: `msg-${id}`,
    });
    const fullEntries = [
      mk('u1', null, 'user'),
      mk('a1_old', 'u1', 'assistant'),
      mk('a1_active', 'u1', 'assistant'),
      mk('u2', 'a1_active', 'user'),
      mk('a2_active', 'u2', 'assistant'),
    ];
    const tailOnlySession = makeSession('sess-jump', [mk('u2', 'a1_active', 'user'), mk('a2_active', 'u2', 'assistant')], 'a2_active');
    const fullSession = makeSession('sess-jump', fullEntries, 'a2_active');

    const activeSessionIdRef = { current: 'sess-jump' };
    const sessionsRef = { current: [tailOnlySession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const loadHistory = vi.fn(async () => tailOnlySession);
    const loadFullHistory = vi.fn(async () => {
      sessionsRef.current = [fullSession];
      return fullSession;
    });
    const switchSessionBranchLeaf = vi.fn(async () => true);

    const { render } = mountSearchJumpHook({
      applySessionSelection: (sid) => { activeSessionIdRef.current = sid; },
      loadHistory,
      loadFullHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    await render().jumpToSessionEntry('sess-jump', 'a1_old', 'old-hit');
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(loadFullHistory).toHaveBeenCalledWith('sess-jump');
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-jump', 'a1_old');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-jump',
      entryId: 'a1_old',
      query: 'old-hit',
    });
  });

  it('merges server sibling-fork descriptors and renders the timeline load-earlier button when hasMoreOlder is true', () => {
    const activeEntries = makeLinearEntries(4, 't');
    const serverSiblings = {
      't-2': {
        index: 1,
        total: 2,
        prevLeafId: 'alt-leaf',
        nextLeafId: null,
        siblings: [
          { entryId: 'alt-2', leafId: 'alt-leaf' },
          { entryId: 't-2', leafId: 't-4' },
        ],
      },
    };
    const localIndex = buildSiblingBranchIndex(activeEntries);
    expect(localIndex.size).toBe(0);
    const merged = mergeSiblingBranchDescriptors(localIndex, serverSiblings, activeEntries);
    expect(merged.get('t-2')).toEqual(serverSiblings['t-2']);

    const pagination: SessionPaginationState = {
      totalEntries: 240,
      loadedOffset: 140,
      hasMoreOlder: true,
      loadingOlder: false,
      siblingBranches: serverSiblings,
    };
    const session = makeSession('sess-ui', activeEntries, 't-4');
    const store = {
      activeSession: session,
      activeSessionId: session.sessionId,
      activeSessionPagination: pagination,
      loadOlderHistory: vi.fn(async () => true),
      models: [],
      streamingRun: null,
      findInChatOpen: false,
      findInChatQuery: '',
      setFindInChatOpen: vi.fn(),
      addQuote: vi.fn(),
      sendPrompt: vi.fn(async () => true),
      selectSession: vi.fn(),
      switchSessionBranchLeaf: vi.fn(async () => true),
      branchFromEntry: vi.fn(async () => undefined),
      connectionMode: 'server-hub',
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(OsmatRemoteTimeline, { store, isMobile: false }),
      ),
    );
    expect(html).toContain('加载更早消息');
    expect(html).toContain('2/2');

    const loadingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(OsmatRemoteTimeline, {
          store: { ...store, activeSessionPagination: { ...pagination, loadingOlder: true } },
          isMobile: false,
        }),
      ),
    );
    expect(loadingHtml).toContain('正在加载更早消息…');

    const errorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(OsmatRemoteTimeline, {
          store: { ...store, activeSessionPagination: { ...pagination, olderHistoryError: 'load_failed' } },
          isMobile: false,
        }),
      ),
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('重试加载更早消息');
  });

  it('keeps rendered entries intact and surfaces clearable olderHistoryError on non-destructive loadFullHistory and loadOlderHistory HTTP 500', async () => {
    await connectServerHub();
    const allEntries = makeLinearEntries(140, 'err');
    let failMode: 'none' | 'older' | 'full' = 'none';
    let resolveDeferredFull: ((res: Response) => void) | null = null;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      const isTail = url.searchParams.get('tail') === '1';
      const hasOffset = url.searchParams.has('offset');
      if (isTail) {
        return Response.json({
          ok: true,
          session: makeSession('sess-err', allEntries.slice(40), allEntries.at(-1)!.id),
          totalEntries: 140,
          offset: 40,
          limit: 100,
          hasMore: true,
        });
      }
      if (hasOffset) {
        if (failMode === 'older') return new Response('Internal Error', { status: 500 });
        return Response.json({
          ok: true,
          session: makeSession('sess-err', allEntries.slice(0, 40), allEntries.at(-1)!.id),
          totalEntries: 140,
          offset: 0,
          limit: 40,
          hasMore: false,
        });
      }
      if (failMode === 'full') return new Response('Internal Error', { status: 500 });
      return await new Promise<Response>((resolve) => {
        resolveDeferredFull = resolve;
      });
    }));

    let sessions: PersistentChatSession[] = [makeSession('sess-err', [], allEntries.at(-1)!.id)];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const setHistory = vi.fn();

    const { render } = mountPaginationHook({
      sessionsRef,
      setSessions,
      activeSessionIdRef: { current: 'sess-err' },
      selectSessionSeqRef: { current: 0 },
      gatewayScopeSeqRef: { current: 0 },
      deletedSessionIdsRef: { current: new Set<string>() },
      streamingRunRef: { current: null },
      getLiveEntries: () => [],
      setHistory,
    });

    await render().loadHistory('sess-err');
    expect(sessions[0]!.entries).toHaveLength(100);
    setHistory.mockClear();

    // 1. loadOlderHistory HTTP 500 clears loadingOlder and sets olderHistoryError without losing entries.
    failMode = 'older';
    expect(await render().loadOlderHistory('sess-err')).toBe(false);
    expect(sessions[0]!.entries).toHaveLength(100);
    expect(render().paginationBySession['sess-err']).toMatchObject({
      loadedOffset: 40,
      hasMoreOlder: true,
      loadingOlder: false,
      olderHistoryError: 'load_failed',
    });

    // 2. loadFullHistory HTTP 500 is non-destructive (never sets full-screen loading/failed).
    failMode = 'full';
    expect(await render().loadFullHistory('sess-err')).toBeNull();
    expect(setHistory).not.toHaveBeenCalled();
    expect(sessions[0]!.entries).toHaveLength(100);
    expect(render().paginationBySession['sess-err']).toMatchObject({
      loadedOffset: 40,
      hasMoreOlder: true,
      loadingOlder: false,
      olderHistoryError: 'load_failed',
    });

    // 3. Retry loadFullHistory sets loadingOlder=true while in-flight, then commits all 140 entries and clears error.
    failMode = 'none';
    const fullPromise = render().loadFullHistory('sess-err');
    expect(setHistory).not.toHaveBeenCalled();
    expect(render().paginationBySession['sess-err']).toMatchObject({
      loadingOlder: true,
      olderHistoryError: null,
    });
    expect(resolveDeferredFull).not.toBeNull();
    resolveDeferredFull!(Response.json({ ok: true, session: makeSession('sess-err', allEntries, allEntries.at(-1)!.id) }));

    const fullLoaded = await fullPromise;
    expect(fullLoaded?.entries).toHaveLength(140);
    expect(sessions[0]!.entries).toHaveLength(140);
    expect(render().paginationBySession['sess-err']).toMatchObject({
      totalEntries: 140,
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
      olderHistoryError: null,
    });
  });
});
