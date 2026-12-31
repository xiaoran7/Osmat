/**
 * Regression tests for per-session serialization & generation fencing in `assignSessionGroup`
 * (`useProductSessionActions.ts`):
 * - Serializes concurrent moves on the same session so PATCHes reach the server in strict user order
 * - Failure of earlier move A while B is queued does NOT roll back UI to X or push spurious toast
 * - Failure of later move B after A succeeded rolls back UI to confirmed A (not stale X)
 * - Moving X -> A -> X while A is in flight is not short-circuited and persists X after A settles
 * - Gateway scope switch isolates trackers and skips queued stale PATCHes
 * - Moves on different sessions still execute in parallel
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

interface RefHarness {
  refs: Array<{ current: unknown }>;
  refIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as RefHarness | null }));
const updateProductSessionMock = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(init: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    updateProductSession: (...args: unknown[]) => updateProductSessionMock(...args),
  };
});

import { useProductSessionActions } from '../src/state/useProductSessionActions';
import { mergeBootstrapSessionsPreservingEntries } from '../src/state/sessionPatchMerge';

function makeSession(id: string, groupId?: string): PersistentChatSession {
  return {
    sessionId: id,
    title: 'Session ' + id,
    pinned: false,
    archived: false,
    ...(groupId ? { groupId } : {}),
    workspaceLabel: 'ws',
    modelId: 'm1',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    entries: [],
    todos: [],
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupActions(initial: PersistentChatSession[]) {
  const h: RefHarness = { refs: [], refIdx: 0 };
  harnessBox.current = h;
  const sessionsRef = { current: initial };
  const gatewayScopeSeqRef = { current: 1 };
  const toasts: string[] = [];
  const setSessions = (updater: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
    sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
  };
  const actions = useProductSessionActions({
    connectionMode: 'direct',
    selectedWorkspacePath: '/repo',
    selectedAgentId: 'osmat',
    strengthProfile: 'balanced',
    selectedModelId: 'm1',
    effortLevel: 'medium',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    sessionsRef,
    activeSessionIdRef: { current: '' },
    pendingRestoreSessionIdRef: { current: null },
    selectSessionSeqRef: { current: 0 },
    gatewayScopeSeqRef,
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
    setActiveSessionId: () => {},
    setPendingRestoreSessionId: () => {},
    setActivePageState: () => {},
    setDrawerOpen: () => {},
    setQuotesByScope: () => {},
    setImagesByScope: () => {},
    setQueuedBySession: () => {},
    clearSessionApproval: () => {},
    setLastRunAborted: () => {},
    setStreamingRun: () => {},
    clearQuotes: () => {},
    clearImageAttachments: () => {},
    pushToast: (msg) => { toasts.push(msg); },
  });
  return { actions, sessionsRef, gatewayScopeSeqRef, toasts };
}

afterEach(() => {
  harnessBox.current = null;
  updateProductSessionMock.mockReset();
});

describe('assignSessionGroup per-session serialization & generation guard', () => {
  it.each(['new', null])('reapplies the confirmed group %s after a stale bootstrap during the move', async (target) => {
    const req = deferred<PersistentChatSession | null>();
    updateProductSessionMock.mockReturnValueOnce(req.promise);
    const { actions, sessionsRef } = setupActions([makeSession('s1', 'old')]);
    const move = actions.assignSessionGroup('s1', target);
    sessionsRef.current = mergeBootstrapSessionsPreservingEntries(sessionsRef.current, [makeSession('s1', 'old')]);
    req.resolve({ ...makeSession('s1', target ?? undefined), updatedAt: '2026-12-26T00:00:04Z' });
    expect(await move).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe(target ?? undefined);
  });

  it('keeps a newer server group when a delayed move response arrives', async () => {
    const req = deferred<PersistentChatSession | null>();
    updateProductSessionMock.mockReturnValueOnce(req.promise);
    const { actions, sessionsRef } = setupActions([makeSession('s1', 'old')]);
    const move = actions.assignSessionGroup('s1', 'new');
    sessionsRef.current = [{ ...makeSession('s1', 'latest'), updatedAt: '2026-12-26T00:00:05Z' }];
    req.resolve({ ...makeSession('s1', 'new'), updatedAt: '2026-12-26T00:00:04Z' });
    expect(await move).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('latest');
  });

  it('serializes X -> A (fails) -> B (succeeds) without rolling UI back to X or emitting failure toast', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);

    const { actions, sessionsRef, toasts } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    expect(sessionsRef.current[0]?.groupId).toBe('A');

    const pB = actions.assignSessionGroup('s1', 'B');
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // B must wait for A to settle before dispatching PATCH B
    await Promise.resolve();
    expect(updateProductSessionMock).toHaveBeenCalledTimes(1);
    expect(updateProductSessionMock).toHaveBeenNthCalledWith(1, 's1', { groupId: 'A' });

    // A fails — superseded by B, so UI stays at B and no failure toast is pushed
    reqA.reject(new Error('network timeout'));
    expect(await pA).toBe(false);
    expect(sessionsRef.current[0]?.groupId).toBe('B');
    expect(toasts).toEqual([]);

    // Now B dispatches and succeeds
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);
    expect(updateProductSessionMock).toHaveBeenNthCalledWith(2, 's1', { groupId: 'B' });
    reqB.resolve(makeSession('s1', 'B'));
    expect(await pB).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');
    expect(toasts).toEqual([]);
  });

  it('rolls back to confirmed A (not stale X) when A succeeds before queued move to B fails', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);

    const { actions, sessionsRef, toasts } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    const pB = actions.assignSessionGroup('s1', 'B');
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // A succeeds first; UI stays at optimistic B while B runs
    reqA.resolve(makeSession('s1', 'A'));
    expect(await pA).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // B fails — UI must roll back to confirmed server state A, not stale X
    reqB.resolve(null);
    expect(await pB).toBe(false);
    expect(sessionsRef.current[0]?.groupId).toBe('A');
    expect(toasts).toHaveLength(1);
  });

  it('guarantees server execution order for X -> A -> B and prevents A from overwriting B', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    const dispatched: Array<string | null> = [];
    updateProductSessionMock.mockImplementation((_id: string, patch: { groupId: string | null }) => {
      dispatched.push(patch.groupId);
      return dispatched.length === 1 ? reqA.promise : reqB.promise;
    });

    const { actions, sessionsRef } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    const pB = actions.assignSessionGroup('s1', 'B');
    await Promise.resolve();
    expect(dispatched).toEqual(['A']);

    reqA.resolve(makeSession('s1', 'A'));
    expect(await pA).toBe(true);
    expect(dispatched).toEqual(['A', 'B']);
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    reqB.resolve(makeSession('s1', 'B'));
    expect(await pB).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');
  });

  it('does not short-circuit moving back to X while X -> A is still in flight', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqBackX = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqBackX.promise);

    const { actions, sessionsRef } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    expect(sessionsRef.current[0]?.groupId).toBe('A');

    const pBackX = actions.assignSessionGroup('s1', 'X');
    expect(sessionsRef.current[0]?.groupId).toBe('X');

    reqA.resolve(makeSession('s1', 'A'));
    expect(await pA).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('X');

    reqBackX.resolve(makeSession('s1', 'X'));
    expect(await pBackX).toBe(true);
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);
    expect(sessionsRef.current[0]?.groupId).toBe('X');
  });

  it('isolates in-flight moves across gateway scope switches and skips stale queued requests', async () => {
    const reqScope1A = deferred<PersistentChatSession | null>();
    const reqScope2C = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqScope1A.promise)
      .mockImplementationOnce(() => reqScope2C.promise);

    const { actions, sessionsRef, gatewayScopeSeqRef } = setupActions([makeSession('s1', 'X')]);

    const p1A = actions.assignSessionGroup('s1', 'A');
    const p1B = actions.assignSessionGroup('s1', 'B');

    // Switch gateway scope before scope 1 finishes
    gatewayScopeSeqRef.current = 2;
    sessionsRef.current = [makeSession('s1', 'Y')];

    // Scope 2 move must dispatch immediately without waiting for scope 1
    const p2C = actions.assignSessionGroup('s1', 'C');
    await Promise.resolve();
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);
    expect(updateProductSessionMock).toHaveBeenNthCalledWith(2, 's1', { groupId: 'C' });

    reqScope2C.resolve(makeSession('s1', 'C'));
    expect(await p2C).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('C');

    // Scope 1 settles late — must NOT dispatch p1B or touch scope 2 UI
    reqScope1A.resolve(makeSession('s1', 'A'));
    expect(await p1A).toBe(false);
    expect(await p1B).toBe(false);
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);
    expect(sessionsRef.current[0]?.groupId).toBe('C');
  });

  it('allows concurrent moves on different sessions to run in parallel', async () => {
    const req1 = deferred<PersistentChatSession | null>();
    const req2 = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => req1.promise)
      .mockImplementationOnce(() => req2.promise);

    const { actions } = setupActions([makeSession('s1'), makeSession('s2')]);

    const p1 = actions.assignSessionGroup('s1', 'A');
    const p2 = actions.assignSessionGroup('s2', 'A');
    await Promise.resolve();
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);

    req2.resolve(makeSession('s2', 'A'));
    req1.resolve(makeSession('s1', 'A'));
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
  });
});
