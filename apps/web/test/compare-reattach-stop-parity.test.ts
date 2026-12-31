/**
 * Osmat Web — Compare-Group Reattachment, Polling/Wake Guards & Stop Parity Tests.
 * Covers:
 * (a) >4s parallel comparison in `server-hub` mode completes without bumping `runEpochRef`
 *     or freezing `activeCompareRun` when 4s background polling fires.
 * (b) `focus`, `online`, `visibilitychange`, and `osmat:power-resumed` events during a live
 *     comparison do not invoke `reattachActiveSessionRun` or overwrite live state.
 * (c) Cold reload mid-comparison restores `activeCompareRun` with all active targets sorted by
 *     `targetIndex`, true `modelId`s, and replayed/live output, refreshing the session and
 *     clearing `activeCompareRun` only after all targets settle (and not firing `dequeueAndSendNext`).
 * (d) Stop on a reloaded comparison calls `POST /v1/runs/compare/:compareGroupId/abort`, while
 *     per-card Stop (`abortCompareTarget`) aborts only that single target run.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import type { ActiveCompareRun, ActiveStreamingRun, QueuedFollowUpItem } from '../src/types/product';
import type { ActiveRunDescriptor, NormalizedRunStreamEvent } from '../src/state/productSseClient';

const hookState = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateIdx: 0,
  refIdx: 0,
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: <T,>(initial: T | (() => T)) => {
    const idx = hookState.stateIdx++;
    if (!(idx in hookState.states)) {
      hookState.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setter = (next: T | ((prev: T) => T)) => {
      const prev = hookState.states[idx] as T;
      hookState.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    };
    return [hookState.states[idx] as T, setter] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = hookState.refIdx++;
    if (!(idx in hookState.refs)) {
      hookState.refs[idx] = { current: initial };
    }
    return hookState.refs[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useMemo: <T,>(fn: () => T) => fn(),
  useEffect: () => {},
}));

import {
  handoffActiveRunsSnapshot,
  type NativeApprovalMap,
} from '../src/state/nativeApprovalStore';
import { registerWakeFreshnessListeners, OSMAT_POWER_RESUMED_EVENT } from '../src/state/useProductStoreAux';
import { useCompareRunActions, type CompareRunActionsDeps } from '../src/state/compareRunActions';
import {
  reattachCompareGroupRuns,
  selectActiveCompareGroupRuns,
} from '../src/state/compareRunReattach';
import { useProductRunActions } from '../src/state/productRunActions';
import { DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';

const SAMPLE_MODELS: ModelDescriptor[] = [
  { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic' },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google' },
];

function makeSession(sessionId: string, compareGroupId?: string): PersistentChatSession {
  return {
    sessionId,
    title: 'Compare Session',
    createdAt: '2026-12-30T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
    workspaceLabel: 'Osmat',
    workspacePath: '/tmp/ws',
    agentId: 'osmat',
    strengthProfile: 'auto',
    modelId: 'claude-sonnet-4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'desktop-hub',
    entries: compareGroupId
      ? [{
          id: `${compareGroupId}_user`,
          parentId: null,
          compareGroupId,
          timestamp: '2026-12-30T00:00:00Z',
          kind: 'user',
          title: 'User Prompt',
          content: 'Compare two models on Raft',
          harnessMode: 'pi-sovereign',
          modelId: 'claude-sonnet-4',
        }]
      : [],
    todos: [],
  };
}

function resetHooks() {
  hookState.states.length = 0;
  hookState.refs.length = 0;
  hookState.stateIdx = 0;
  hookState.refIdx = 0;
}

function makeControlledSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) { controller = ctrl; },
  });
  return {
    stream,
    push(event: Record<string, unknown>, id?: number) {
      const prefix = id ? `id: ${id}\n` : '';
      controller.enqueue(encoder.encode(`${prefix}data: ${JSON.stringify(event)}\n\n`));
    },
    close() { controller.close(); },
  };
}

describe('compare-group reattachment, polling/wake guards, and Stop parity', () => {
  beforeEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('(a) >4s parallel comparison in server-hub mode completes without bumping runEpochRef or freezing activeCompareRun', async () => {
    vi.useFakeTimers();
    const session = makeSession('sess_cmp_1');
    const sessionsRef = { current: [session] };
    const activeSessionIdRef = { current: session.sessionId };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const startingRunRef = { current: false };
    const runEpochRef = { current: 1 };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const sse = makeControlledSseStream();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/compare')) {
        return new Response(sse.stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.includes(`/v1/sessions/${session.sessionId}`)) {
        return new Response(JSON.stringify({ session }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', port: '4390', pathname: '/', protocol: 'http:', origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/' },
    });
    vi.stubGlobal('document', { hidden: false });

    const deps: CompareRunActionsDeps = {
      connectionMode: 'server-hub',
      models: SAMPLE_MODELS,
      selectedWorkspacePath: '/tmp/ws',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'claude-sonnet-4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'desktop-hub',
      effortLevel: '',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      setActiveSessionId: vi.fn(),
      pushToast: vi.fn(),
      activeSessionIdRef,
      sessionsRef,
      streamingRunRef,
      startingRunRef,
      runEpochRef,
      deletedSessionIdsRef,
    };

    const compare = useCompareRunActions(deps);
    const sendPromise = compare.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], {
      overrideText: 'Explain Paxos vs Raft',
      targetSessionId: session.sessionId,
    });

    await vi.advanceTimersByTimeAsync(10);
    sse.push({
      type: 'compare_start',
      sessionId: session.sessionId,
      compareGroupId: 'cmp_long_1',
      userEntryId: 'cmp_long_1_user',
      targets: [
        { runId: 'run_t0', modelId: 'claude-sonnet-4', targetIndex: 0 },
        { runId: 'run_t1', modelId: 'gpt-4o', targetIndex: 1 },
      ],
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(compare.activeCompareRunRef.current?.compareGroupId).toBe('cmp_long_1');
    expect(startingRunRef.current).toBe(false);

    // Simulate >4s background polling firing with both compare runs active.
    const reattachWithSnapshot = vi.fn(async () => true);
    const pollRuns: ActiveRunDescriptor[] = [
      {
        runId: 'run_t0',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_long_1',
        modelId: 'claude-sonnet-4',
        targetIndex: 0,
        userEntryId: 'cmp_long_1_user',
        startedAt: '2026-12-30T00:00:00Z',
        finished: false,
        lastSeq: 1,
      },
      {
        runId: 'run_t1',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_long_1',
        modelId: 'gpt-4o',
        targetIndex: 1,
        userEntryId: 'cmp_long_1_user',
        startedAt: '2026-12-30T00:00:00Z',
        finished: false,
        lastSeq: 1,
      },
    ];
    await vi.advanceTimersByTimeAsync(4_500);
    const handedOff = handoffActiveRunsSnapshot(pollRuns, {
      connectionMode: 'server-hub',
      activeSessionIdRef,
      streamingRunRef,
      activeCompareRunRef: compare.activeCompareRunRef,
      startingRunRef,
      deletedSessionIdsRef,
      reattachWithSnapshot,
    });
    expect(handedOff).toBe(false);
    expect(reattachWithSnapshot).not.toHaveBeenCalled();
    expect(runEpochRef.current).toBe(1);

    // Finish both targets cleanly.
    sse.push({ type: 'text_delta', runId: 'run_t0', delta: 'Claude reply' });
    sse.push({ type: 'text_delta', runId: 'run_t1', delta: 'GPT reply' });
    sse.push({ type: 'compare_target_done', runId: 'run_t0', modelId: 'claude-sonnet-4', ok: true, aborted: false });
    sse.push({ type: 'compare_target_done', runId: 'run_t1', modelId: 'gpt-4o', ok: true, aborted: false });
    sse.push({ type: 'compare_done', sessionId: session.sessionId, compareGroupId: 'cmp_long_1' });
    sse.close();

    expect(await sendPromise).toBe(true);
    expect(runEpochRef.current).toBe(1);
    expect(compare.activeCompareRunRef.current).toBeNull();
  });

  it('(b) focus, online, visibilitychange, and power-resumed events during live comparison do not reattach or overwrite live state', async () => {
    const listeners = new Map<string, Set<(ev?: Event) => void>>();
    const docListeners = new Map<string, Set<(ev?: Event) => void>>();
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', port: '4390', pathname: '/', protocol: 'http:', origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/' },
      addEventListener: (type: string, cb: (ev?: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: (ev?: Event) => void) => {
        listeners.get(type)?.delete(cb);
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (type: string, cb: (ev?: Event) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: (ev?: Event) => void) => {
        docListeners.get(type)?.delete(cb);
      },
    });
    vi.stubGlobal('navigator', { onLine: true });

    const session = makeSession('sess_wake_1', 'cmp_wake_1');
    const updatedFromServer: PersistentChatSession = {
      ...session,
      updatedAt: '2026-12-30T00:05:00Z',
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ sessions: [updatedFromServer] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    const sessionsRef = { current: [session] };
    const activeSessionIdRef = { current: session.sessionId };
    const streamingRunRef = { current: null };
    const activeCompareRunRef: { current: ActiveCompareRun | null } = {
      current: {
        compareGroupId: 'cmp_wake_1',
        sessionId: session.sessionId,
        userEntryId: 'cmp_wake_1_user',
        prompt: 'Compare two models',
        startedAtMs: 1_000,
        targets: [],
      },
    };
    const startingRunRef = { current: false };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const reattachActiveSessionRun = vi.fn(async () => true);
    const loadHistory = vi.fn(async () => {});
    const setSessions = vi.fn((updater: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
    });

    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      bootstrapped: true,
      skipPeriodicReattach: true,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
      activeCompareRunRef,
      startingRunRef,
      deletedSessionIdsRef,
      setSessions,
      reattachActiveSessionRun,
      loadHistory,
    });

    for (const evType of ['focus', 'online', OSMAT_POWER_RESUMED_EVENT]) {
      for (const cb of listeners.get(evType) ?? []) cb({ type: evType } as Event);
    }
    for (const cb of docListeners.get('visibilitychange') ?? []) cb({ type: 'visibilitychange' } as Event);
    await new Promise((r) => setTimeout(r, 20));

    expect(reattachActiveSessionRun).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(sessionsRef.current[0]).toBe(session);
    dispose();
  });

  it('(c) cold reload mid-comparison restores activeCompareRun sorted by targetIndex with true modelIds, streams all targets, and avoids premature dequeue/clear', async () => {
    const session = makeSession('sess_reload_1', 'cmp_reload_1');
    const canonicalAfterCompare: PersistentChatSession = {
      ...session,
      updatedAt: '2026-12-30T00:01:00Z',
    };
    const sessionsRef = { current: [session] };
    const activeSessionIdRef = { current: session.sessionId };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const startingRunRef = { current: false };
    const runEpochRef = { current: 1 };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const queuedItem: QueuedFollowUpItem = {
      id: 'q_1',
      sessionId: session.sessionId,
      text: 'Follow up after compare',
      createdAt: '2026-12-30T00:00:05Z',
    };
    const queuedBySessionRef = { current: { [session.sessionId]: [queuedItem] } as Record<string, QueuedFollowUpItem[]> };
    const sendPromptSpy = vi.fn(async () => true);

    const activeCompareRunRef: { current: ActiveCompareRun | null } = { current: null };
    const compareStreamAbortsRef = { current: new Set<AbortController>() };
    const modelsRef = { current: SAMPLE_MODELS };
    const updateActiveCompareRun = (next: ActiveCompareRun | null | ((prev: ActiveCompareRun | null) => ActiveCompareRun | null)) => {
      activeCompareRunRef.current = typeof next === 'function' ? next(activeCompareRunRef.current) : next;
    };

    const emitters = new Map<string, { emit: (ev: NormalizedRunStreamEvent) => void; resolve: () => void }>();
    const attachedUrls: string[] = [];
    const fetchSessionSpy = vi.fn(async () => canonicalAfterCompare);

    const reattachCompareGroup = vi.fn((params: {
      sessionId: string;
      baseUrl: string;
      runs: readonly ActiveRunDescriptor[];
      myEpoch: number;
    }) => reattachCompareGroupRuns(params, {
      runEpochRef,
      deletedSessionIdsRef,
      sessionsRef,
      modelsRef,
      fallbackModelId: 'claude-sonnet-4',
      compareStreamAbortsRef,
      updateActiveCompareRun,
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      attachStream: async (streamParams) => {
        attachedUrls.push(streamParams.eventsUrl);
        return new Promise<boolean>((resolve) => {
          const match = /\/v1\/runs\/([^/]+)\/events/.exec(streamParams.eventsUrl);
          const runId = match ? decodeURIComponent(match[1]!) : '';
          emitters.set(runId, {
            emit: streamParams.onEvent,
            resolve: () => resolve(true),
          });
        });
      },
      fetchSession: fetchSessionSpy,
    }));

    const runActions = useProductRunActions({
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: DEFAULT_HOST_CAPABILITIES,
      models: SAMPLE_MODELS,
      selectedWorkspacePath: '/tmp/ws',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'claude-sonnet-4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'desktop-hub',
      effortLevel: '',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      pendingApproval: null,
      pendingApprovals: [],
      setPendingApprovals: vi.fn() as unknown as React.Dispatch<React.SetStateAction<NativeApprovalMap>>,
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      pushToast: vi.fn(),
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef,
      sessionsRef,
      streamingRunRef,
      activeCompareRunRef,
      reattachCompareGroup,
      queuedBySessionRef,
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef,
      runEpochRef,
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef,
      sendPromptRef: { current: sendPromptSpy },
    });

    // Deliberately pass runs out of order (targetIndex 1 before 0).
    const prefetchedRuns: ActiveRunDescriptor[] = [
      {
        runId: 'run_m1',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_reload_1',
        modelId: 'gpt-4o',
        targetIndex: 1,
        userEntryId: 'cmp_reload_1_user',
        startedAt: '2026-12-30T00:00:01Z',
        finished: false,
        lastSeq: 3,
      },
      {
        runId: 'run_m0',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_reload_1',
        modelId: 'claude-sonnet-4',
        targetIndex: 0,
        userEntryId: 'cmp_reload_1_user',
        startedAt: '2026-12-30T00:00:00Z',
        finished: false,
        lastSeq: 2,
      },
    ];

    const reattachPromise = runActions.reattachActiveSessionRun(session.sessionId, {
      prefetchedRuns,
      approvalsAlreadyReconciled: true,
    });

    await Promise.resolve();
    expect(reattachCompareGroup).toHaveBeenCalledTimes(1);
    expect(activeCompareRunRef.current).not.toBeNull();
    expect(activeCompareRunRef.current?.compareGroupId).toBe('cmp_reload_1');
    expect(activeCompareRunRef.current?.prompt).toBe('Compare two models on Raft');
    expect(activeCompareRunRef.current?.targets.map((t) => ({
      runId: t.runId,
      modelId: t.modelId,
      targetIndex: t.targetIndex,
    }))).toEqual([
      { runId: 'run_m0', modelId: 'claude-sonnet-4', targetIndex: 0 },
      { runId: 'run_m1', modelId: 'gpt-4o', targetIndex: 1 },
    ]);
    expect(attachedUrls).toHaveLength(2);
    expect(attachedUrls[0]).toContain('/v1/runs/run_m0/events?after=0');
    expect(attachedUrls[1]).toContain('/v1/runs/run_m1/events?after=0');

    // Stream deltas and finish target 0 while target 1 is still active.
    emitters.get('run_m0')!.emit({ type: 'text_delta', runId: 'run_m0', sessionId: session.sessionId, turn: 1, delta: 'Claude answer' });
    emitters.get('run_m1')!.emit({ type: 'text_delta', runId: 'run_m1', sessionId: session.sessionId, turn: 1, delta: 'GPT partial' });
    emitters.get('run_m0')!.emit({
      type: 'run_done',
      runId: 'run_m0',
      sessionId: session.sessionId,
      turnsExecuted: 1,
      resolvedModel: 'claude-sonnet-4',
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });
    emitters.get('run_m0')!.resolve();
    await new Promise((r) => setTimeout(r, 10));

    // Target 0 is completed, target 1 is still streaming -> activeCompareRun stays active, no premature dequeue or snapshot clear!
    expect(activeCompareRunRef.current).not.toBeNull();
    expect(activeCompareRunRef.current?.targets[0]?.status).toBe('completed');
    expect(activeCompareRunRef.current?.targets[0]?.assistantText).toBe('Claude answer');
    expect(activeCompareRunRef.current?.targets[1]?.status).toBe('streaming');
    expect(activeCompareRunRef.current?.targets[1]?.assistantText).toBe('GPT partial');
    expect(fetchSessionSpy).not.toHaveBeenCalled();
    expect(sendPromptSpy).not.toHaveBeenCalled();

    // Now finish target 1 -> group settles, refreshes canonical session, and clears activeCompareRun.
    emitters.get('run_m1')!.emit({ type: 'text_delta', runId: 'run_m1', sessionId: session.sessionId, turn: 1, delta: ' + tail' });
    emitters.get('run_m1')!.emit({
      type: 'run_done',
      runId: 'run_m1',
      sessionId: session.sessionId,
      turnsExecuted: 1,
      resolvedModel: 'gpt-4o',
      usage: { inputTokens: 12, outputTokens: 24, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });
    emitters.get('run_m1')!.resolve();

    expect(await reattachPromise).toBe(true);
    expect(fetchSessionSpy).toHaveBeenCalledWith(session.sessionId);
    expect(sessionsRef.current[0]?.updatedAt).toBe('2026-12-30T00:01:00Z');
    expect(activeCompareRunRef.current).toBeNull();
    expect(sendPromptSpy).not.toHaveBeenCalled();
  });

  it('(d) Stop on a reloaded comparison calls group abort, while per-card Stop aborts only that single target', async () => {
    const session = makeSession('sess_stop_1', 'cmp_stop_1');
    const sessionsRef = { current: [session] };
    const activeSessionIdRef = { current: session.sessionId };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const startingRunRef = { current: false };
    const runEpochRef = { current: 1 };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const postedUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') postedUrls.push(url);
      if (url.includes(`/v1/sessions/${session.sessionId}`)) {
        return new Response(JSON.stringify({ session }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/events')) {
        // Keep SSE stream open until signal aborts.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const compare = useCompareRunActions({
      connectionMode: 'server-hub',
      models: SAMPLE_MODELS,
      selectedWorkspacePath: '/tmp/ws',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'claude-sonnet-4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'desktop-hub',
      effortLevel: '',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: vi.fn(),
      setActiveSessionId: vi.fn(),
      pushToast: vi.fn(),
      activeSessionIdRef,
      sessionsRef,
      streamingRunRef,
      startingRunRef,
      runEpochRef,
      deletedSessionIdsRef,
    });

    const runs: ActiveRunDescriptor[] = [
      {
        runId: 'run_s0',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_stop_1',
        modelId: 'claude-sonnet-4',
        targetIndex: 0,
        userEntryId: 'cmp_stop_1_user',
        startedAt: '2026-12-30T00:00:00Z',
        finished: false,
        lastSeq: 1,
      },
      {
        runId: 'run_s1',
        sessionId: session.sessionId,
        compareGroupId: 'cmp_stop_1',
        modelId: 'gpt-4o',
        targetIndex: 1,
        userEntryId: 'cmp_stop_1_user',
        startedAt: '2026-12-30T00:00:01Z',
        finished: false,
        lastSeq: 1,
      },
    ];

    const reattachPromise = compare.reattachCompareGroup({
      sessionId: session.sessionId,
      baseUrl: 'http://127.0.0.1:4390',
      runs,
      myEpoch: runEpochRef.current,
    });

    await Promise.resolve();
    // Matches OsmatRemoteComposer.tsx:L215 `isCurrentSessionCompareRunning` check.
    expect(compare.activeCompareRunRef.current?.sessionId).toBe(session.sessionId);

    // 1) Per-card Stop aborts only run_s0 and leaves run_s1 streaming.
    await compare.abortCompareTarget('run_s0');
    expect(postedUrls.some((u) => u.endsWith('/v1/runs/run_s0/abort'))).toBe(true);
    expect(compare.activeCompareRunRef.current?.targets[0]?.status).toBe('aborted');
    expect(compare.activeCompareRunRef.current?.targets[1]?.status).toBe('streaming');

    // 2) Top-level Stop calls POST /v1/runs/compare/:compareGroupId/abort and aborts the reattached group.
    await compare.abortCompareGroup();
    expect(postedUrls.some((u) => u.endsWith('/v1/runs/compare/cmp_stop_1/abort'))).toBe(true);

    expect(await reattachPromise).toBe(true);
    expect(compare.activeCompareRunRef.current).toBeNull();
  });

  it('(e) selectActiveCompareGroupRuns ignores non-compare single runs so single-run recovery stays untouched', () => {
    const singleRuns: ActiveRunDescriptor[] = [
      {
        runId: 'run_single_1',
        sessionId: 'sess_single',
        startedAt: '2026-12-30T00:00:00Z',
        finished: false,
        lastSeq: 2,
      },
    ];
    expect(selectActiveCompareGroupRuns(singleRuns, 'sess_single')).toEqual([]);
  });
});
