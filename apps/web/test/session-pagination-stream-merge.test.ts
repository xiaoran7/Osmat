/**
 * Regression test for active-streaming tail-page pagination sync in `productSessionPagination.ts`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { useProductSessionPagination } from '../src/state/productSessionPagination';
import type { ActiveStreamingRun } from '../src/types/product';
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

describe('session pagination sync during active streaming', () => {
  afterEach(() => {
    hookBox.current = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('populates paginationBySession during active stream merges while skipping updates after a non-streaming local branch switch', async () => {
    await connectServerHub();
    const tailEntries = makeLinearEntries(100, 'stream');
    const liveEntries: SessionTreeEntry[] = [
      { id: 'live-1', parentId: 'stream-100', timestamp: '2026-12-27T02:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'next' },
      { id: 'live-2', parentId: 'live-1', timestamp: '2026-12-27T02:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'working' },
    ];
    let sessions: PersistentChatSession[] = [makeSession('s-live', liveEntries, 'live-2')];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const activeSessionIdRef = { current: 's-live' };
    const streamingRunRef = {
      current: {
        runId: 'run-1',
        sessionId: 's-live',
        startedAtMs: Date.now(),
        thinkingText: '',
        assistantText: '',
        activeTools: [],
        todos: [],
      } as ActiveStreamingRun | null,
    };

    let resolveBranchFetch: ((res: Response) => void) | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      if (url.pathname === '/v1/sessions/s-live') {
        return Response.json({
          ok: true,
          session: makeSession('s-live', tailEntries, 'stream-100'),
          totalEntries: 250,
          offset: 150,
          limit: 100,
          hasMore: true,
        });
      }
      return new Promise<Response>((resolve) => { resolveBranchFetch = resolve; });
    }));

    const { render } = mountPaginationHook({
      sessionsRef,
      setSessions,
      activeSessionIdRef,
      selectSessionSeqRef: { current: 0 },
      gatewayScopeSeqRef: { current: 0 },
      deletedSessionIdsRef: { current: new Set<string>() },
      streamingRunRef,
      getLiveEntries: () => liveEntries,
      setHistory: vi.fn(),
    });

    const resolved = await render().loadHistory('s-live');
    expect(resolved?.activeLeafId).toBe('live-2');
    expect(sessions[0]!.entries).toHaveLength(102);
    expect(render().paginationBySession['s-live']).toEqual({
      totalEntries: 252,
      loadedOffset: 150,
      hasMoreOlder: true,
      loadingOlder: false,
    });

    // Non-streaming local branch switch mid-fetch must still skip updating pagination.
    streamingRunRef.current = null;
    const branchA = makeLinearEntries(2, 'brA');
    const branchB = makeLinearEntries(2, 'brB');
    setSessions([makeSession('s-switch', branchA, 'brA-2')]);
    activeSessionIdRef.current = 's-switch';

    const pendingLoad = render().loadHistory('s-switch');
    await vi.waitFor(() => expect(resolveBranchFetch).not.toBeNull());
    setSessions([makeSession('s-switch', branchB, 'brB-2')]);
    resolveBranchFetch!(Response.json({
      ok: true,
      session: makeSession('s-switch', branchA, 'brA-2'),
      totalEntries: 120,
      offset: 20,
      limit: 100,
      hasMore: true,
    }));
    const switchedResolved = await pendingLoad;
    expect(switchedResolved?.activeLeafId).toBe('brB-2');
    expect(render().paginationBySession['s-switch']).toBeUndefined();
  });
});
