/**
 * Regression tests for snapshot-first disconnect reconciliation across `inspectCanonicalSnapshotRunCompletion`,
 * `reconcileDetachedRunDisconnect`, `sendPrompt`, and `reattachActiveSessionRun`.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getActiveStoreMessages } from '../src/i18n/storeToastMessages';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { inspectCanonicalSnapshotRunCompletion } from '../src/state/productRunSnapshotCompletion';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { ActiveStreamingRun, LastRunOutcome, QueuedFollowUpItem } from '../src/types/product';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => {
      let value = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setValue = (next: T | ((prev: T) => T)) => {
        value = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      };
      return [value, setValue] as const;
    },
  };
});

const encoder = new TextEncoder();

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function makeEntry(overrides: Partial<SessionTreeEntry> & Pick<SessionTreeEntry, 'id' | 'kind'>): SessionTreeEntry {
  return {
    parentId: null,
    timestamp: '2026-12-28T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    content: '',
    ...overrides,
  };
}

function makeSession(
  sessionId: string,
  entries: SessionTreeEntry[],
  activeLeafId?: string | null,
): PersistentChatSession {
  return {
    sessionId,
    title: 'Snapshot Reconcile Chat',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    entries,
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
    todos: [],
  };
}

function installMockWindow(port = '4390') {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    location: {
      origin: `http://127.0.0.1:${port}`,
      hostname: '127.0.0.1',
      port,
      protocol: 'http:',
      pathname: '/',
      search: '',
      hash: '',
    },
    localStorage: storage,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  });
}

function createRunActionsHarness(initialSession: PersistentChatSession, queuedText?: string) {
  let sessions: PersistentChatSession[] = [initialSession];
  let streamingRun: ActiveStreamingRun | null = null;
  let lastRunAborted = false;
  let lastRunOutcome: LastRunOutcome | undefined;
  let queuedBySession: Record<string, QueuedFollowUpItem[]> = queuedText
    ? {
        [initialSession.sessionId]: [
          { id: 'q-next', sessionId: initialSession.sessionId, text: queuedText, createdAt: 1 },
        ],
      }
    : {};

  const sessionsRef = { current: sessions };
  const streamingRunRef = { current: streamingRun };
  const queuedBySessionRef = { current: queuedBySession };
  const runAbortRef = { current: null as AbortController | null };
  const manualAbortedRef = { current: false };
  const pushToast = vi.fn();
  const sendPromptSpy = vi.fn(async () => true);

  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
    models: [],
    selectedWorkspacePath: '/ws',
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    selectedModelId: 'gpt-5.4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    effortLevel: '',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    pendingApprovals: [],
    setPendingApprovals: vi.fn(),
    setActivePageState: vi.fn(),
    setSessions: (next) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    },
    setStreamingRun: (next) => {
      streamingRun = typeof next === 'function' ? next(streamingRun) : next;
      streamingRunRef.current = streamingRun;
    },
    setLastRunAborted: (next) => {
      lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next;
    },
    setLastRunOutcome: (next) => {
      lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next;
    },
    setQueuedBySession: (next) => {
      queuedBySession = typeof next === 'function' ? next(queuedBySession) : next;
      queuedBySessionRef.current = queuedBySession;
    },
    setCheckpoints: vi.fn(),
    setCompiledPrompt: vi.fn(),
    setActiveSessionId: vi.fn(),
    enqueuePrompt: vi.fn(),
    removeQueuedPrompt: vi.fn((id: string) => {
      const list = queuedBySession[initialSession.sessionId] ?? [];
      const filtered = list.filter((item) => item.id !== id);
      queuedBySession = filtered.length > 0 ? { ...queuedBySession, [initialSession.sessionId]: filtered } : {};
      queuedBySessionRef.current = queuedBySession;
    }),
    pushToast,
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef: { current: initialSession.sessionId },
    promptCompileSeqRef: { current: 0 },
    sessionsRef,
    streamingRunRef,
    queuedBySessionRef,
    runAbortRef,
    manualAbortedRef,
    startingRunRef: { current: false },
    runEpochRef: { current: 0 },
    gatewayScopeSeqRef: { current: 0 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set() },
    sendPromptRef: { current: sendPromptSpy },
  };

  const actions = useProductRunActions(deps);
  return {
    actions,
    pushToast,
    sendPromptSpy,
    getSessions: () => sessions,
    getLastRunOutcome: () => lastRunOutcome,
    getLastRunAborted: () => lastRunAborted,
    getQueued: () => queuedBySession[initialSession.sessionId] ?? [],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('inspectCanonicalSnapshotRunCompletion pure structural classifier', () => {
  it('does not substitute a later turn or a matching sibling for the adopted user', () => {
    const sent = makeEntry({ id: 'sent', kind: 'user', parentId: null, content: 'first' });
    const next = makeEntry({ id: 'next', kind: 'user', parentId: sent.id, content: 'second' });
    const answer = makeEntry({ id: 'answer', kind: 'assistant', parentId: next.id, content: 'second reply' });
    const canonical = makeSession('s1', [sent, next, answer], answer.id);
    const context = { preRunEntryIds: new Set<string>(), userEntry: sent, adoptedUserEntryId: sent.id };
    expect(inspectCanonicalSnapshotRunCompletion(canonical, context).status).toBe('incomplete');
    const sibling = makeSession('s1', [{ ...sent, id: 'sibling' }, { ...answer, parentId: 'sibling' }], answer.id);
    expect(inspectCanonicalSnapshotRunCompletion(sibling, context).status).toBe('incomplete');
    expect(inspectCanonicalSnapshotRunCompletion(canonical, { ...context, userEntry: next, adoptedUserEntryId: next.id }).status)
      .toBe('completed');
  });

  it('classifies a new non-error assistant leaf anchored to the persisted user entry as completed', () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', content: 'prev' });
    const a0 = makeEntry({ id: 'a0', parentId: 'u0', kind: 'assistant', content: 'prev reply' });
    const u1Client = makeEntry({ id: 'run_1_user', parentId: 'a0', kind: 'user', content: 'new prompt' });
    const u1Server = makeEntry({ id: 'srv-u1', parentId: 'a0', kind: 'user', content: 'new prompt' });
    const a1Server = makeEntry({ id: 'srv-a1', parentId: 'srv-u1', kind: 'assistant', content: 'done' });

    const canonical = makeSession('s1', [u0, a0, u1Server, a1Server], 'srv-a1');
    const res = inspectCanonicalSnapshotRunCompletion(canonical, {
      preRunEntryIds: new Set(['u0', 'a0']),
      preRunActiveLeafId: 'a0',
      userEntry: u1Client,
      adoptedUserEntryId: 'srv-u1',
    });
    expect(res).toEqual({ status: 'completed', assistantEntry: a1Server });
  });

  it('supports older gateways without adoptedUserEntryId via structural user-entry matching', () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', content: 'prev' });
    const a0 = makeEntry({ id: 'a0', parentId: 'u0', kind: 'assistant', content: 'prev reply' });
    const u1Client = makeEntry({ id: 'run_1_user', parentId: 'a0', kind: 'user', content: 'legacy prompt' });
    const u1Server = makeEntry({ id: 'legacy-u1', parentId: 'a0', kind: 'user', content: 'legacy prompt' });
    const a1Server = makeEntry({ id: 'legacy-a1', parentId: 'legacy-u1', kind: 'assistant', content: 'legacy ok' });

    const canonical = makeSession('s1', [u0, a0, u1Server, a1Server], 'legacy-a1');
    const res = inspectCanonicalSnapshotRunCompletion(canonical, {
      preRunEntryIds: new Set(['u0', 'a0']),
      preRunActiveLeafId: 'a0',
      userEntry: u1Client,
    });
    expect(res.status).toBe('completed');
    expect(res.assistantEntry?.id).toBe('legacy-a1');
  });

  it('classifies a server-persisted assistant entry with isError=true as error', () => {
    const u1Client = makeEntry({ id: 'run_1_user', parentId: null, kind: 'user', content: 'fail me' });
    const u1Server = makeEntry({ id: 'srv-u1', parentId: null, kind: 'user', content: 'fail me' });
    const aErr = makeEntry({ id: 'srv-err', parentId: 'srv-u1', kind: 'assistant', content: 'upstream 500', isError: true });

    const canonical = makeSession('s1', [u1Server, aErr], 'srv-err');
    const res = inspectCanonicalSnapshotRunCompletion(canonical, {
      preRunEntryIds: new Set(),
      preRunActiveLeafId: null,
      userEntry: u1Client,
      adoptedUserEntryId: 'srv-u1',
    });
    expect(res).toEqual({ status: 'error', assistantEntry: aErr });
  });

  it('returns incomplete when active leaf is still pre-run, a tool entry, toolCalls-pending assistant, or on another branch', () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', content: 'prev' });
    const a0 = makeEntry({ id: 'a0', parentId: 'u0', kind: 'assistant', content: 'prev reply' });
    const u1Client = makeEntry({ id: 'run_1_user', parentId: 'a0', kind: 'user', content: 'next' });
    const ctx = { preRunEntryIds: new Set(['u0', 'a0']), preRunActiveLeafId: 'a0', userEntry: u1Client };

    // No new entries at all
    expect(inspectCanonicalSnapshotRunCompletion(makeSession('s1', [u0, a0], 'a0'), ctx).status).toBe('incomplete');

    // Only user + tool_result persisted so far
    const u1Srv = makeEntry({ id: 'srv-u1', parentId: 'a0', kind: 'user', content: 'next' });
    const tc1 = makeEntry({ id: 'srv-tc1', parentId: 'srv-u1', kind: 'tool_call', toolName: 'read_file' });
    expect(inspectCanonicalSnapshotRunCompletion(makeSession('s1', [u0, a0, u1Srv, tc1], 'srv-tc1'), ctx).status).toBe('incomplete');

    // Intermediate assistant turn with pending toolCalls
    const aTool = makeEntry({
      id: 'srv-a-tool',
      parentId: 'srv-u1',
      kind: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc1', name: 'read_file', arguments: {} }],
    });
    expect(inspectCanonicalSnapshotRunCompletion(makeSession('s1', [u0, a0, u1Srv, aTool], 'srv-a-tool'), ctx).status).toBe('incomplete');

    // Unrelated sibling branch assistant entry
    const siblingU = makeEntry({ id: 'sib-u', parentId: 'a0', kind: 'user', content: 'other prompt' });
    const siblingA = makeEntry({ id: 'sib-a', parentId: 'sib-u', kind: 'assistant', content: 'other reply' });
    expect(inspectCanonicalSnapshotRunCompletion(makeSession('s1', [u0, a0, siblingU, siblingA], 'sib-a'), ctx).status).toBe('incomplete');

    // Null snapshot
    expect(inspectCanonicalSnapshotRunCompletion(null, ctx).status).toBe('incomplete');
  });
});

describe('sendPrompt snapshot-first disconnect reconciliation', () => {
  it('settles as completed with zero error toasts, single snapshot fetch, and unpaused queue after 404 reconnect when snapshot has non-error reply', async () => {
    installMockWindow('4390');
    const sid = 'sess-snap-ok';
    const initial = makeSession(sid, [
      makeEntry({ id: 'u0', kind: 'user', content: 'hi' }),
      makeEntry({ id: 'a0', parentId: 'u0', kind: 'assistant', content: 'hello' }),
    ], 'a0');

    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse(
          ['id: 1\nevent: run_start\ndata: {"type":"run_start","runId":"srv-run-1","sessionId":"sess-snap-ok","userEntryId":"srv-u1","modelId":"gpt-5.4","resolvedMode":"pi-sovereign","executionPlane":"cloud-hub","timestamp":"2026-12-28T00:00:01Z"}\n\n'],
          { 'x-osmat-run-id': 'srv-run-1', 'x-osmat-session-id': sid },
        );
      }
      if (url.includes('/v1/runs/srv-run-1/events')) {
        return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
      }
      if (url.includes('/v1/runs/active')) {
        return Response.json({ ok: true, runs: [] });
      }
      if (url.includes(`/v1/sessions/${sid}`)) {
        sessionFetches += 1;
        return Response.json({
          ok: true,
          session: makeSession(sid, [
            ...initial.entries,
            makeEntry({ id: 'srv-u1', parentId: 'a0', kind: 'user', content: 'first prompt' }),
            makeEntry({ id: 'srv-a1', parentId: 'srv-u1', kind: 'assistant', content: 'Persisted final reply' }),
          ], 'srv-a1'),
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    const h = createRunActionsHarness(initial, 'queued follow-up');
    await h.actions.sendPrompt('first prompt', sid);

    expect(h.getLastRunOutcome()).toBe('completed');
    expect(h.pushToast).not.toHaveBeenCalled();
    expect(sessionFetches).toBe(1);
    expect(h.getSessions()[0]?.activeLeafId).toBe('srv-a1');
    expect(h.getSessions()[0]?.entries.some((e) => e.content === 'Persisted final reply')).toBe(true);
    expect(h.sendPromptSpy).toHaveBeenCalledWith('queued follow-up', sid, {
      images: undefined,
      documents: undefined,
      queuedId: 'q-next',
    });
  });

  it('settles as error and pauses queued prompts when snapshot contains an error assistant entry (isError=true)', async () => {
    installMockWindow('4390');
    const sid = 'sess-snap-err-entry';
    const initial = makeSession(sid, [], null);

    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse(
          ['id: 1\nevent: run_start\ndata: {"type":"run_start","runId":"srv-run-err","sessionId":"sess-snap-err-entry","userEntryId":"srv-u1","modelId":"gpt-5.4","resolvedMode":"pi-sovereign","executionPlane":"cloud-hub","timestamp":"2026-12-28T00:00:01Z"}\n\n'],
          { 'x-osmat-run-id': 'srv-run-err', 'x-osmat-session-id': sid },
        );
      }
      if (url.includes('/v1/runs/srv-run-err/events')) {
        return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
      }
      if (url.includes('/v1/runs/active')) {
        return Response.json({ ok: true, runs: [] });
      }
      if (url.includes(`/v1/sessions/${sid}`)) {
        sessionFetches += 1;
        return Response.json({
          ok: true,
          session: makeSession(sid, [
            makeEntry({ id: 'srv-u1', parentId: null, kind: 'user', content: 'run error prompt' }),
            makeEntry({ id: 'srv-a-err', parentId: 'srv-u1', kind: 'assistant', content: 'Upstream failed', isError: true }),
          ], 'srv-a-err'),
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    const h = createRunActionsHarness(initial, 'should stay paused');
    await h.actions.sendPrompt('run error prompt', sid);

    expect(h.getLastRunOutcome()).toBe('error');
    expect(sessionFetches).toBe(1);
    expect(h.sendPromptSpy).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-next', paused: true })]);
  });

  it('settles as error and pauses queue when snapshot has no new assistant reply or fails to fetch', async () => {
    for (const mode of ['no-reply', 'fetch-fail'] as const) {
      installMockWindow('4390');
      const sid = `sess-snap-${mode}`;
      const initial = makeSession(sid, [
        makeEntry({ id: 'u0', kind: 'user', content: 'old' }),
        makeEntry({ id: 'a0', parentId: 'u0', kind: 'assistant', content: 'old reply' }),
      ], 'a0');

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        }
        if (url.includes('/v1/runs/stream')) {
          // Clean EOF before run_start and without x-osmat-run-id header
          return makeSseResponse([]);
        }
        if (url.includes('/v1/runs/active')) {
          return Response.json({ ok: true, runs: [] });
        }
        if (url.includes(`/v1/sessions/${sid}`)) {
          if (mode === 'fetch-fail') {
            return Response.json({ ok: false, error: 'unavailable' }, { status: 500 });
          }
          return Response.json({ ok: true, session: initial });
        }
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

      const h = createRunActionsHarness(initial, 'paused follow-up');
      await h.actions.sendPrompt('dropped prompt', sid);

      expect(h.getLastRunOutcome()).toBe('error');
      expect(h.pushToast).toHaveBeenCalledWith(
        getActiveStoreMessages().toastConnectionInterrupted('SSE stream ended before completion'),
      );
      expect(h.sendPromptSpy).not.toHaveBeenCalled();
      expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-next', paused: true })]);
    }
  });
});

describe('reattachActiveSessionRun snapshot-first disconnect reconciliation', () => {
  it('reuses the fetched snapshot, sets outcome=completed on non-error reply, and sets outcome=error + pauses queue on persisted error or incomplete snapshot', async () => {
    for (const variant of ['completed', 'error-entry', 'incomplete'] as const) {
      installMockWindow('4390');
      const sid = `sess-reattach-${variant}`;
      const initial = makeSession(sid, [
        makeEntry({ id: 'u1', kind: 'user', content: 'running task' }),
      ], 'u1');

      let activeCalls = 0;
      let sessionFetches = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        }
        if (url.includes('/v1/runs/active')) {
          activeCalls += 1;
          if (activeCalls === 1) {
            return Response.json({
              ok: true,
              runs: [{ runId: 'run-re-1', sessionId: sid, startedAt: '2026-12-28T00:00:00Z', finished: false, lastSeq: 1 }],
            });
          }
          return Response.json({ ok: true, runs: [] });
        }
        if (url.includes('/v1/runs/run-re-1/events')) {
          return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
        }
        if (url.includes(`/v1/sessions/${sid}`)) {
          sessionFetches += 1;
          if (variant === 'completed') {
            return Response.json({
              ok: true,
              session: makeSession(sid, [
                ...initial.entries,
                makeEntry({ id: 'a-done', parentId: 'u1', kind: 'assistant', content: 'Finished cleanly' }),
              ], 'a-done'),
            });
          }
          if (variant === 'error-entry') {
            return Response.json({
              ok: true,
              session: makeSession(sid, [
                ...initial.entries,
                makeEntry({ id: 'a-err', parentId: 'u1', kind: 'assistant', content: 'Model error', isError: true }),
              ], 'a-err'),
            });
          }
          return Response.json({ ok: true, session: initial });
        }
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

      const h = createRunActionsHarness(initial, 'queued after reattach');
      expect(await h.actions.reattachActiveSessionRun(sid)).toBe(true);

      expect(sessionFetches).toBe(1);
      if (variant === 'completed') {
        expect(h.getLastRunOutcome()).toBe('completed');
        expect(h.pushToast).not.toHaveBeenCalled();
        expect(h.sendPromptSpy).toHaveBeenCalledWith('queued after reattach', sid, {
          images: undefined,
          documents: undefined,
          queuedId: 'q-next',
        });
      } else {
        expect(h.getLastRunOutcome()).toBe('error');
        expect(h.sendPromptSpy).not.toHaveBeenCalled();
        expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-next', paused: true })]);
      }
    }
  });
});
