/**
 * Regression suite for tail-first active-branch session pagination (`productSessionPagination.ts`),
 * sequential `loadOlderHistory` deduplication & live-tail preservation, branch switching hydration,
 * search jump hydration outside the loaded tail window, and timeline load-earlier controls.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/productBranchSwitcher';
import { settlePostRunSession } from '../src/state/productRunReconciliation';
import {
  DEFAULT_SESSION_PAGE_LIMIT,
  fetchProductSessionPage,
  fetchRunSnapshot,
  prependOlderSessionEntries,
  useProductSessionPagination,
} from '../src/state/productSessionPagination';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { ActiveStreamingRun } from '../src/types/product';
import { saveScrollPosition } from '../src/utils/experienceContinuity';
import { makeLinearEntries, makeSession } from './sessionTailFixtures';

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
    const loadingOlder = render().loadOlderHistory('sess-huge');
    render().markSessionHistoryComplete('background-session', 12);
    const okOlder = await loadingOlder;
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

    setSessions([snapshot!]);
    saveScrollPosition('local:sess-huge', 1200, 0, { id: 'huge-50', offset: 10 });
    try {
      allEntries[1200] = { ...liveEntry, content: 'refreshed answer' };
      const resumed = await render().loadHistory('sess-huge');
      expect(resumed?.entries).toHaveLength(1201);
      expect(resumed?.entries[49]?.id).toBe('huge-50');
      expect(resumed?.entries.at(-1)?.content).toBe('refreshed answer');
      expect(render().paginationBySession['sess-huge']).toMatchObject({ loadedOffset: 0, hasMoreOlder: false });
      const unchanged = await render().loadHistory('sess-huge');
      expect(unchanged?.entries).toBe(resumed?.entries);
      allEntries[1200] = { ...allEntries[1200]!, toolInput: { path: 'example' } };
      const changed = await render().loadHistory('sess-huge');
      expect(changed?.entries.at(-1)?.toolInput).toEqual({ path: 'example' });
      expect((await render().loadHistory('sess-huge'))?.entries).toBe(changed?.entries);

      allEntries.push({ ...liveEntry, id: 'next-leaf', parentId: liveEntry.id });
      const advanced = await render().loadHistory('sess-huge');
      expect(advanced?.entries).toHaveLength(1202);
      expect(advanced?.activeLeafId).toBe('next-leaf');

      allEntries[1201] = { ...liveEntry, id: 'sibling-leaf', parentId: liveEntry.id };
      const switched = await render().loadHistory('sess-huge');
      expect(switched?.entries).toHaveLength(DEFAULT_SESSION_PAGE_LIMIT);
      expect(switched?.activeLeafId).toBe('sibling-leaf');
      expect(render().paginationBySession['sess-huge']).toMatchObject({ loadedOffset: 1102, hasMoreOlder: true });
    } finally {
      saveScrollPosition('local:sess-huge', null);
    }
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

  it('resets pagination state after settlePostRunSession syncs full 252-entry history on a tail-100 session and keeps e-000..e-251 order', async () => {
    await connectServerHub();
    const makePaddedEntries = (count: number): SessionTreeEntry[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `e-${String(idx).padStart(3, '0')}`,
        parentId: idx === 0 ? null : `e-${String(idx - 1).padStart(3, '0')}`,
        timestamp: new Date(Date.UTC(2026, 11, 27, 0, 0, idx)).toISOString(),
        kind: idx % 2 === 0 ? 'user' : 'assistant',
        harnessMode: 'pi-sovereign',
        content: `entry ${idx}`,
      }));

    const preRunEntries = makePaddedEntries(250);
    const postRunEntries = makePaddedEntries(252);
    const requestedUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      requestedUrls.push(`${url.pathname}${url.search}`);
      const isTail = url.searchParams.get('tail') === '1';
      if (isTail && requestedUrls.length === 1) {
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const start = Math.max(0, preRunEntries.length - limit);
        return Response.json({
          ok: true,
          session: makeSession('sess-post-run', preRunEntries.slice(start), preRunEntries.at(-1)!.id),
          totalEntries: preRunEntries.length,
          offset: start,
          limit,
          hasMore: start > 0,
        });
      }
      if (url.searchParams.has('offset')) {
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        return Response.json({
          ok: true,
          session: makeSession('sess-post-run', postRunEntries.slice(offset, offset + limit), postRunEntries.at(-1)!.id),
          totalEntries: postRunEntries.length,
          offset,
          limit,
          hasMore: offset > 0,
        });
      }
      return Response.json({
        ok: true,
        session: makeSession('sess-post-run', postRunEntries, postRunEntries.at(-1)!.id),
      });
    }));

    let sessions: PersistentChatSession[] = [makeSession('sess-post-run', [], preRunEntries.at(-1)!.id)];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const activeSessionIdRef = { current: 'sess-post-run' };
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

    await render().loadHistory('sess-post-run');
    expect(sessions[0]!.entries).toHaveLength(100);
    expect(render().paginationBySession['sess-post-run']).toMatchObject({
      totalEntries: 250,
      loadedOffset: 150,
      hasMoreOlder: true,
      loadingOlder: false,
    });

    const runEpochRef = { current: 1 };
    const userEntry = postRunEntries[250]!;
    await settlePostRunSession({
      connectionMode: 'server-hub',
      sessionId: 'sess-post-run',
      myEpoch: 1,
      runEpochRef,
      deletedSessionIdsRef,
      liveEntries: postRunEntries.slice(250),
      accTodos: undefined,
      autoTitle: 'Session sess-post-run',
      mutatedStateTools: false,
      sawRunError: false,
      userEntry,
      adoptedUserEntryId: userEntry.id,
      preRunEntryIds: new Set(preRunEntries.map((e) => e.id)),
      runAgentId: 'osmat',
      setSessions,
      markSessionHistoryComplete: render().markSessionHistoryComplete,
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => ({})),
    });

    expect(render().paginationBySession['sess-post-run']).toEqual({
      totalEntries: 252,
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
    });
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(postRunEntries.map((e) => e.id));

    const fetchCountBeforeOlder = requestedUrls.length;
    expect(await render().loadOlderHistory('sess-post-run')).toBe(false);
    expect(requestedUrls).toHaveLength(fetchCountBeforeOlder);
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(postRunEntries.map((e) => e.id));
  });

  it('defensively prevents prependOlderSessionEntries and loadOlderHistory from hoisting duplicate middle slices', async () => {
    await connectServerHub();
    const all252: SessionTreeEntry[] = Array.from({ length: 252 }, (_, idx) => ({
      id: `e-${String(idx).padStart(3, '0')}`,
      parentId: idx === 0 ? null : `e-${String(idx - 1).padStart(3, '0')}`,
      timestamp: new Date(Date.UTC(2026, 11, 27, 0, 0, idx)).toISOString(),
      kind: idx % 2 === 0 ? 'user' : 'assistant',
      harnessMode: 'pi-sovereign',
      content: `entry ${idx}`,
    }));

    const guarded = prependOlderSessionEntries(all252.slice(50, 150), all252);
    expect(guarded.map((e) => e.id)).toEqual(all252.map((e) => e.id));

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      if (url.searchParams.get('tail') === '1') {
        return Response.json({
          ok: true,
          session: makeSession('sess-stale', all252.slice(150, 250), all252[249]!.id),
          totalEntries: 250,
          offset: 150,
          limit: 100,
          hasMore: true,
        });
      }
      return Response.json({
        ok: true,
        session: makeSession('sess-stale', all252.slice(50, 150), all252.at(-1)!.id),
        totalEntries: 252,
        offset: 50,
        limit: 100,
        hasMore: true,
      });
    }));

    let sessions: PersistentChatSession[] = [makeSession('sess-stale', [], all252[249]!.id)];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const { render } = mountPaginationHook({
      sessionsRef,
      setSessions,
      activeSessionIdRef: { current: 'sess-stale' },
      selectSessionSeqRef: { current: 0 },
      gatewayScopeSeqRef: { current: 0 },
      deletedSessionIdsRef: { current: new Set<string>() },
      streamingRunRef: { current: null },
      getLiveEntries: () => [],
      setHistory: vi.fn(),
    });

    await render().loadHistory('sess-stale');
    // Simulate stale pagination state where full 252 entries replaced session without resetting pagination.
    setSessions([makeSession('sess-stale', all252, all252.at(-1)!.id)]);

    expect(await render().loadOlderHistory('sess-stale')).toBe(false);
    expect(sessions[0]!.entries.map((e) => e.id)).toEqual(all252.map((e) => e.id));
    expect(render().paginationBySession['sess-stale']).toMatchObject({
      totalEntries: 252,
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
    });
  });
});
