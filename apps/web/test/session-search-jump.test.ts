import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

interface JumpHookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
}

const jumpHarnessBox = vi.hoisted(() => ({ current: null as JumpHookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = jumpHarnessBox.current;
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
      const h = jumpHarnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = jumpHarnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
  };
});

import { fetchProductBootstrap } from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/productBranchSwitcher';
import {
  mergeLoadedSessionIntoList,
  resolveLeafIdContainingEntry,
} from '../src/state/productSessionTree';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { ActiveStreamingRun } from '../src/types/product';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeBranchedSession(sessionId: string): PersistentChatSession {
  const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant'): SessionTreeEntry => ({
    id,
    parentId,
    timestamp: '2026-12-23T10:00:00.000Z',
    kind,
    harnessMode: 'pi-sovereign',
    content: `content-${id}`,
  });
  // Tree: u1 -> a1_a -> a2_a (inactive branch A)
  //          \-> a1_b -> a2_b (inactive branch B)
  //          \-> a1_c -> a2_c (active branch C)
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: '2026-12-23T10:00:00.000Z',
    updatedAt: '2026-12-23T10:01:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: 'a2_c',
    entries: [
      mk('u1', null, 'user'),
      mk('a1_a', 'u1', 'assistant'),
      mk('a2_a', 'a1_a', 'assistant'),
      mk('a1_b', 'u1', 'assistant'),
      mk('a2_b', 'a1_b', 'assistant'),
      mk('a1_c', 'u1', 'assistant'),
      mk('a2_c', 'a1_c', 'assistant'),
    ],
    todos: [],
  };
}

function mountSearchJumpHook(deps: Parameters<typeof useSessionSearchJump>[0]) {
  const harness: JumpHookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
  jumpHarnessBox.current = harness;
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    return useSessionSearchJump(deps);
  };
  return { render };
}

describe('useSessionSearchJump monotonic sequence guard', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    jumpHarnessBox.current = null;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('discards an aborted first jump when a second same-session jump supersedes it', async () => {
    const cachedSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [cachedSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const load1 = createDeferred<PersistentChatSession | null>();
    const load2 = createDeferred<PersistentChatSession | null>();
    const loadHistory = vi.fn<(_sid: string) => Promise<PersistentChatSession | null>>()
      .mockReturnValueOnce(load1.promise)
      .mockReturnValueOnce(load2.promise);
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'branch-a');
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_b', 'branch-b');

    // First loadHistory is aborted by the second jump and resolves to null
    load1.resolve(null);
    await firstJump;

    // Stale first jump must NOT fall back to cached sessionsRef, switch branch, or set target
    expect(switchSessionBranchLeaf).not.toHaveBeenCalled();
    expect(render().searchJumpTarget).toBeNull();

    // Second jump resolves normally
    load2.resolve(cachedSession);
    await secondJump;

    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_b');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_b',
      query: 'branch-b',
    });
  });

  it('waits for an in-flight branch switch and re-confirms the newer target branch when activeLeafId changes', async () => {
    let currentSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [currentSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const switch1 = createDeferred<void>();
    const switch2Started = createDeferred<void>();
    const switch2 = createDeferred<void>();
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockImplementationOnce(async (_sid, leafId) => {
        await switch1.promise;
        currentSession = { ...currentSession, activeLeafId: leafId };
        sessionsRef.current = [currentSession];
      })
      .mockImplementationOnce(async (_sid, leafId) => {
        switch2Started.resolve(undefined);
        await switch2.promise;
        currentSession = { ...currentSession, activeLeafId: leafId };
        sessionsRef.current = [currentSession];
      });
    const loadHistory = vi.fn(async () => currentSession);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // Initial active branch is C (a2_c). First jump targets branch A (a1_a -> a2_a) and stays in flight.
    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'first');
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_a');

    // Second jump targets branch C (a1_c) while first branch switch is still in flight.
    // loadHistory still sees activeLeafId=a2_c, so without coordination it would skip switching.
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_c', 'second');
    await Promise.resolve();
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(render().searchJumpTarget).toBeNull();

    // First branch switch finishes and mutates activeLeafId to a2_a.
    switch1.resolve(undefined);
    await firstJump;
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_a');

    // Second jump detects the branch moved to a2_a and switches back to a2_c.
    await switch2Started.promise;
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(2);
    expect(switchSessionBranchLeaf).toHaveBeenNthCalledWith(2, 'sess-1', 'a2_c');

    switch2.resolve(undefined);
    await secondJump;

    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');
    expect(resolveLeafIdContainingEntry(
      sessionsRef.current[0]!.entries,
      'a1_c',
      sessionsRef.current[0]!.activeLeafId,
    ).onActiveBranch).toBe(true);
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_c',
      query: 'second',
    });
  });

  it('still restores target branch C when React-batched sessionsRef has not flushed the in-flight switch to A yet', async () => {
    let currentSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [currentSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const switch1 = createDeferred<void>();
    const switch2Started = createDeferred<void>();
    const switch2 = createDeferred<void>();
    const pendingCommits: Array<() => void> = [];
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockImplementationOnce(async (_sid, leafId) => {
        await switch1.promise;
        // Simulate React state batching: switch1 resolves before sessionsRef reflects a2_a.
        pendingCommits.push(() => {
          currentSession = { ...currentSession, activeLeafId: leafId };
          sessionsRef.current = [currentSession];
        });
      })
      .mockImplementationOnce(async (_sid, leafId) => {
        switch2Started.resolve(undefined);
        await switch2.promise;
        pendingCommits.push(() => {
          currentSession = { ...currentSession, activeLeafId: leafId };
          sessionsRef.current = [currentSession];
        });
      });
    const loadHistory = vi.fn(async () => currentSession);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'first');
    await Promise.resolve();
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_c', 'batched');
    await Promise.resolve();

    switch1.resolve(undefined);
    await firstJump;
    await switch2Started.promise;

    // Even with stale sessionsRef (still a2_c), secondJump re-confirms a2_c after waited switch to a2_a.
    expect(switchSessionBranchLeaf).toHaveBeenNthCalledWith(2, 'sess-1', 'a2_c');
    switch2.resolve(undefined);
    await secondJump;

    // Flush batched React commits in order: a2_a then a2_c.
    for (const commit of pendingCommits) commit();
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_c',
      query: 'batched',
    });
  });

  it('re-confirms target branch C when an in-flight switch to A settles and cleans up pending before stale history GET resolves under React batching', async () => {
    // Establish server-hub mode so real createBranchSwitcher issues PATCH /v1/sessions/:id.
    globalThis.fetch = vi.fn(async () =>
      Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }),
    ) as typeof fetch;
    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('server-hub');

    const initialSession = makeBranchedSession('sess-1');
    let serverSession: PersistentChatSession = { ...initialSession };
    let renderedSessions: PersistentChatSession[] = [initialSession];
    const sessionsRef = { current: renderedSessions };
    const activeSessionIdRef = { current: 'sess-1' };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    // Simulate React state batching: setSessions enqueues updaters without flushing sessionsRef immediately.
    const queuedSetSessions: Array<React.SetStateAction<PersistentChatSession[]>> = [];
    const setSessions: React.Dispatch<React.SetStateAction<PersistentChatSession[]>> = (action) => {
      queuedSetSessions.push(action);
    };
    const flushReactCommits = () => {
      while (queuedSetSessions.length > 0) {
        const next = queuedSetSessions.shift()!;
        renderedSessions = typeof next === 'function' ? next(renderedSessions) : next;
      }
      sessionsRef.current = renderedSessions;
    };

    const patchLog: string[] = [];
    const patchADeferred = createDeferred<Response>();
    const patchCStarted = createDeferred<void>();
    const patchCDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions/sess-1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { activeLeafId: string };
        patchLog.push(body.activeLeafId);
        if (body.activeLeafId === 'a2_a') return patchADeferred.promise;
        if (body.activeLeafId === 'a2_c') {
          patchCStarted.resolve(undefined);
          return patchCDeferred.promise;
        }
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const switchSessionBranchLeaf = createBranchSwitcher(setSessions, vi.fn(), { activeSessionIdRef });

    // Simulate real loadHistory using mergeLoadedSessionIntoList and batched setSessions.
    const load1Deferred = createDeferred<PersistentChatSession>();
    const load2Deferred = createDeferred<PersistentChatSession>();
    let loadCount = 0;
    const loadHistory = vi.fn(async (sid: string): Promise<PersistentChatSession | null> => {
      loadCount += 1;
      const before = sessionsRef.current.find((s) => s.sessionId === sid);
      const fresh = await (loadCount === 1 ? load1Deferred.promise : load2Deferred.promise);
      const resolved = mergeLoadedSessionIntoList(sessionsRef.current, fresh, before, null).resolved;
      setSessions((previous) => mergeLoadedSessionIntoList(previous, fresh, before, null).sessions);
      return resolved;
    });
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // 1. Initial branch is C (a2_c). Jump 1 targets A (a1_a -> PATCH a2_a in flight).
    const jump1 = render().jumpToSessionEntry('sess-1', 'a1_a', 'to-a');
    load1Deferred.resolve({ ...initialSession });
    await Promise.resolve();
    await Promise.resolve();
    expect(patchLog).toEqual(['a2_a']);

    // 2. Jump 2 targets C (a1_c) and starts awaiting history GET (whose snapshot will still be C).
    const jump2 = render().jumpToSessionEntry('sess-1', 'a1_c', 'back-to-c');

    // 3. Jump 1's PATCH to A completes completely BEFORE Jump 2's history GET resolves.
    //    React state update to A is queued (sessionsRef still holds C), and Jump 1's cleanup deletes pending.
    serverSession = { ...serverSession, activeLeafId: 'a2_a', updatedAt: '2026-12-23T10:02:00.000Z' };
    patchADeferred.resolve(Response.json({ session: serverSession }));
    await jump1;
    // Drain cleanup microtask so pendingBranchSwitchRef entry for sess-1 is already removed.
    await Promise.resolve();
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');

    // 4. Now Jump 2's stale history GET returns snapshot C (activeLeafId = a2_c).
    //    Without recording the in-flight switch before loadHistory, Jump 2 would see no pending entry,
    //    skip switching, and highlight a1_c while mergeLoadedSessionIntoList later preserves a2_a.
    load2Deferred.resolve({ ...initialSession, activeLeafId: 'a2_c' });
    await patchCStarted.promise;
    expect(patchLog).toEqual(['a2_a', 'a2_c']);

    // 5. Server confirms switch back to C, then React flushes all batched setSessions commits in order.
    serverSession = { ...serverSession, activeLeafId: 'a2_c', updatedAt: '2026-12-23T10:03:00.000Z' };
    patchCDeferred.resolve(Response.json({ session: serverSession }));
    await jump2;
    flushReactCommits();

    expect(serverSession.activeLeafId).toBe('a2_c');
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');
    expect(resolveLeafIdContainingEntry(
      sessionsRef.current[0]!.entries,
      'a1_c',
      sessionsRef.current[0]!.activeLeafId,
    ).onActiveBranch).toBe(true);
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_c',
      query: 'back-to-c',
    });
  });

  it('keeps searchJumpTarget null when switching back to target branch C fails with HTTP 503 under React batching', async () => {
    // Establish server-hub mode so real createBranchSwitcher issues PATCH /v1/sessions/:id.
    globalThis.fetch = vi.fn(async () =>
      Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }),
    ) as typeof fetch;
    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('server-hub');

    const initialSession = makeBranchedSession('sess-1');
    let serverSession: PersistentChatSession = { ...initialSession };
    let renderedSessions: PersistentChatSession[] = [initialSession];
    const sessionsRef = { current: renderedSessions };
    const activeSessionIdRef = { current: 'sess-1' };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const queuedSetSessions: Array<React.SetStateAction<PersistentChatSession[]>> = [];
    const setSessions: React.Dispatch<React.SetStateAction<PersistentChatSession[]>> = (action) => {
      queuedSetSessions.push(action);
    };
    const flushReactCommits = () => {
      while (queuedSetSessions.length > 0) {
        const next = queuedSetSessions.shift()!;
        renderedSessions = typeof next === 'function' ? next(renderedSessions) : next;
      }
      sessionsRef.current = renderedSessions;
    };

    const patchLog: string[] = [];
    const toasts: string[] = [];
    const patchADeferred = createDeferred<Response>();
    const patchCStarted = createDeferred<void>();
    const patchCDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions/sess-1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { activeLeafId: string };
        patchLog.push(body.activeLeafId);
        if (body.activeLeafId === 'a2_a') return patchADeferred.promise;
        if (body.activeLeafId === 'a2_c') {
          patchCStarted.resolve(undefined);
          return patchCDeferred.promise;
        }
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const switchSessionBranchLeaf = createBranchSwitcher(setSessions, (msg) => toasts.push(msg), { activeSessionIdRef });

    const load1Deferred = createDeferred<PersistentChatSession>();
    const load2Deferred = createDeferred<PersistentChatSession>();
    let loadCount = 0;
    const loadHistory = vi.fn(async (sid: string): Promise<PersistentChatSession | null> => {
      loadCount += 1;
      const before = sessionsRef.current.find((s) => s.sessionId === sid);
      const fresh = await (loadCount === 1 ? load1Deferred.promise : load2Deferred.promise);
      const resolved = mergeLoadedSessionIntoList(sessionsRef.current, fresh, before, null).resolved;
      setSessions((previous) => mergeLoadedSessionIntoList(previous, fresh, before, null).sessions);
      return resolved;
    });
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // 1. Initial branch is C (a2_c). Jump 1 targets A (a1_a -> PATCH a2_a in flight).
    const jump1 = render().jumpToSessionEntry('sess-1', 'a1_a', 'to-a');
    load1Deferred.resolve({ ...initialSession });
    await Promise.resolve();
    await Promise.resolve();
    expect(patchLog).toEqual(['a2_a']);

    // 2. Jump 2 targets C (a1_c) and starts awaiting history GET (snapshot still C).
    const jump2 = render().jumpToSessionEntry('sess-1', 'a1_c', 'back-to-c-503');

    // 3. Jump 1's PATCH to A succeeds before Jump 2's history GET resolves.
    serverSession = { ...serverSession, activeLeafId: 'a2_a', updatedAt: '2026-12-23T10:02:00.000Z' };
    patchADeferred.resolve(Response.json({ session: serverSession }));
    await jump1;
    await Promise.resolve();

    // 4. Jump 2's stale history GET returns C, so Jump 2 issues PATCH back to C.
    load2Deferred.resolve({ ...initialSession, activeLeafId: 'a2_c' });
    await patchCStarted.promise;
    expect(patchLog).toEqual(['a2_a', 'a2_c']);

    // 5. PATCH back to C fails with HTTP 503.
    patchCDeferred.resolve(new Response(JSON.stringify({ ok: false, error: 'unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    }));
    await jump2;
    flushReactCommits();

    // Active branch remains A; searchJumpTarget must stay null instead of highlighting invisible a1_c.
    expect(serverSession.activeLeafId).toBe('a2_a');
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_a');
    expect(resolveLeafIdContainingEntry(
      sessionsRef.current[0]!.entries,
      'a1_c',
      sessionsRef.current[0]!.activeLeafId,
    ).onActiveBranch).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(render().searchJumpTarget).toBeNull();
  });

  it('invalidates in-flight jumps when clearSearchJumpTarget runs during loadHistory or branch switch', async () => {
    const session = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [session] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const load1 = createDeferred<PersistentChatSession | null>();
    const switch2 = createDeferred<void>();
    const loadHistory = vi.fn<(_sid: string) => Promise<PersistentChatSession | null>>()
      .mockReturnValueOnce(load1.promise)
      .mockResolvedValueOnce(session);
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockReturnValueOnce(switch2.promise);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // Case 1: leave session (clearSearchJumpTarget) and return to same session before loadHistory resolves
    const jump1 = render().jumpToSessionEntry('sess-1', 'a1_a', 'stale');
    render().clearSearchJumpTarget();
    activeSessionIdRef.current = 'sess-2';
    activeSessionIdRef.current = 'sess-1';
    load1.resolve(session);
    await jump1;

    expect(switchSessionBranchLeaf).not.toHaveBeenCalled();
    expect(render().searchJumpTarget).toBeNull();

    // Case 2: clearSearchJumpTarget called while switchSessionBranchLeaf is pending
    const jump2 = render().jumpToSessionEntry('sess-1', 'a1_b', 'mid-branch');
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_b');
    render().clearSearchJumpTarget();
    switch2.resolve(undefined);
    await jump2;

    expect(render().searchJumpTarget).toBeNull();
  });

  it('still falls back to cached sessionsRef when a single current jump loadHistory returns null', async () => {
    const cachedSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: '' };
    const sessionsRef = { current: [cachedSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const loadHistory = vi.fn(async () => null);
    const switchSessionBranchLeaf = vi.fn(async () => undefined);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    await render().jumpToSessionEntry('sess-1', 'a1_a', 'offline-hit');

    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_a');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_a',
      query: 'offline-hit',
    });
  });
});
