/**
 * Regression tests for stamping `approvalSnapshotRef.settled` on SSE `approval_resolved`
 * and local `abortRun` so in-flight active-run polls never resurrect cleared approvals
 * into permanent zombie banners.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import {
  listNativeApprovals,
  pollActiveRunsApprovals,
  reconcileActiveRunsApprovals,
  selectPrimaryNativeApproval,
  type ApprovalSnapshotTracker,
  type NativeApprovalMap,
} from '../src/state/nativeApprovalStore';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { DEFAULT_PRODUCT_SETTINGS, type ActiveRunDescriptor } from '../src/state/productSseClient';
import type { ActiveStreamingRun, PendingRuntimeApproval } from '../src/types/product';

const encoder = new TextEncoder();

function installMockWindow(port = '4390') {
  const bag = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    localStorage: storage,
    location: { origin: `http://127.0.0.1:${port}`, hostname: '127.0.0.1', port, protocol: 'http:', pathname: '/', search: '', hash: '' },
    history: { state: null, replaceState: vi.fn() },
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
}

function makeSession(sessionId: string): PersistentChatSession {
  return {
    sessionId,
    title: 'Approval Fence Session',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: '/ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    activeLeafId: 'u1',
    entries: [
      { id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-26T00:00:00Z', harnessMode: 'pi-sovereign', content: 'run task' },
    ],
    todos: [],
  };
}

function makeControllableSse(runId: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Osmat-Run-Id': runId },
  });
  return {
    response,
    push(event: Record<string, unknown>) {
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      try { controller.close(); } catch { /* already closed */ }
    },
  };
}

function makeActiveRunDescriptor(
  runId: string,
  sessionId: string,
  approval?: { approvalId?: string; toolCallId: string; toolName?: string },
): ActiveRunDescriptor {
  return {
    runId,
    sessionId,
    startedAt: '2026-12-26T00:00:00Z',
    finished: false,
    lastEventId: 1,
    ...(approval
      ? {
          pendingApproval: {
            ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
            toolCallId: approval.toolCallId,
            toolName: approval.toolName ?? 'exec_shell',
            code: 'HIGH_RISK',
            reason: `Confirm ${approval.approvalId ?? approval.toolCallId}`,
            risk: 'high',
          },
        }
      : {}),
  };
}

function createProductRunHarness(sessionId: string) {
  let sessionsState: PersistentChatSession[] = [makeSession(sessionId)];
  let approvalMap: NativeApprovalMap = {};
  const pendingApprovalsList: PendingRuntimeApproval[] = [];
  let streamingRunState: ActiveStreamingRun | null = null;
  const sessionsRef = { current: sessionsState };
  const streamingRunRef = { current: streamingRunState as ActiveStreamingRun | null };
  const approvalSnapshotRef = { current: { issued: 0, settled: new Map<string, number>() } as ApprovalSnapshotTracker };
  const runEpochRef = { current: 1 };
  const deletedSessionIdsRef = { current: new Set<string>() };

  const setPendingApprovals: ProductRunActionsDeps['setPendingApprovals'] = (updater) => {
    approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
    pendingApprovalsList.splice(0, pendingApprovalsList.length, ...listNativeApprovals(approvalMap));
  };

  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
    models: [],
    selectedWorkspacePath: '/ws',
    selectedAgentId: 'osmat',
    strengthProfile: 'strong-pi',
    selectedModelId: 'gpt-5.4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    effortLevel: 'medium',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    pendingApprovals: pendingApprovalsList,
    setPendingApprovals,
    approvalSnapshotRef,
    setActivePageState: vi.fn(),
    setSessions: (updater) => {
      sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
      sessionsRef.current = sessionsState;
    },
    setStreamingRun: (updater) => {
      streamingRunState = typeof updater === 'function' ? updater(streamingRunState) : updater;
    },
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
    activeSessionIdRef: { current: sessionId },
    sessionsRef,
    streamingRunRef,
    queuedBySessionRef: { current: {} },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef,
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef,
    sendPromptRef: { current: vi.fn(async () => true) },
  };

  let actions!: ReturnType<typeof useProductRunActions>;
  function Harness() {
    actions = useProductRunActions(deps);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  return {
    actions,
    deps,
    approvalSnapshotRef,
    setPendingApprovals,
    getApprovals: () => listNativeApprovals(approvalMap),
    poll: (fetchActiveRuns: () => Promise<ActiveRunDescriptor[]>) =>
      pollActiveRunsApprovals({
        connectionMode: 'server-hub',
        runEpochRef,
        streamingRunRef,
        deletedSessionIdsRef,
        approvalSnapshotRef,
        setPendingApprovals,
        fetchActiveRuns,
        getHubBaseUrl: () => 'http://127.0.0.1:4390',
      }),
  };
}

function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (performance.now() - started > timeoutMs) return reject(new Error('Timed out waiting for condition'));
      setTimeout(tick, 0);
    };
    tick();
  });
}

function p95(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('approval snapshot fence on SSE resolution and run abort', () => {
  it('blocks stale in-flight poll resurrections and permanent zombies after cross-device SSE approval_resolved (N=20)', async () => {
    installMockWindow();
    let resurrections = 0;
    let zombiesAfterFollowUp = 0;
    const requestToVisibleMs: number[] = [];
    const confirmToClearMs: number[] = [];

    for (let i = 0; i < 20; i += 1) {
      const sid = `sess-sse-${i}`;
      const apprId = `apr-sse-${i}`;
      const toolCallId = `tc-sse-${i}`;
      let streamRunId = `run-sse-${i}`;
      let sse!: ReturnType<typeof makeControllableSse>;
      let streamStarted!: () => void;
      const streamReady = new Promise<void>((r) => { streamStarted = r; });

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        if (url.includes('/v1/runs/stream')) {
          const body = init?.body ? JSON.parse(String(init.body)) as { runId?: string } : {};
          streamRunId = body.runId ?? streamRunId;
          sse = makeControllableSse(streamRunId);
          streamStarted();
          return sse.response;
        }
        if (url.includes(`/v1/sessions/${sid}`)) return Response.json({ ok: true, session: makeSession(sid) });
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

      const h = createProductRunHarness(sid);
      const sendPromise = h.actions.sendPrompt('run command', sid);
      await streamReady;

      const tNeed = performance.now();
      sse.push({
        type: 'approval_needed',
        runId: streamRunId,
        sessionId: sid,
        approvalId: apprId,
        toolCallId,
        toolName: 'exec_shell',
        code: 'HIGH_RISK',
        reason: 'Confirm shell command',
        risk: 'high',
      });
      await waitForCondition(() => h.getApprovals().length === 1);
      requestToVisibleMs.push(performance.now() - tNeed);

      // Start an in-flight 4s active-runs poll before mobile resolves the approval.
      let resolveStalePoll!: (runs: ActiveRunDescriptor[]) => void;
      const stalePollPromise = h.poll(
        () => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveStalePoll = resolve; }),
      );

      // Mobile resolves the approval -> desktop receives SSE approval_resolved.
      const tResolve = performance.now();
      sse.push({
        type: 'approval_resolved',
        runId: streamRunId,
        sessionId: sid,
        approvalId: apprId,
        toolCallId,
        toolName: 'exec_shell',
        approved: true,
      });
      await waitForCondition(() => h.getApprovals().length === 0);
      confirmToClearMs.push(performance.now() - tResolve);

      // Stale in-flight poll finishes with the old pendingApproval.
      resolveStalePoll([makeActiveRunDescriptor(streamRunId, sid, { approvalId: apprId, toolCallId })]);
      expect(await stalePollPromise).toBe(true);
      if (h.getApprovals().length > 0) resurrections += 1;

      // Follow-up empty poll while session is still streaming.
      expect(await h.poll(async () => [makeActiveRunDescriptor(streamRunId, sid)])).toBe(true);
      if (h.getApprovals().length > 0) zombiesAfterFollowUp += 1;

      sse.push({ type: 'run_done', runId: streamRunId, sessionId: sid, finalText: 'done', turnsExecuted: 1 });
      sse.close();
      expect(await sendPromise).toBe(true);
    }

    expect(resurrections).toBe(0);
    expect(zombiesAfterFollowUp).toBe(0);
    expect(p95(requestToVisibleMs)).toBeLessThan(100);
    expect(p95(confirmToClearMs)).toBeLessThan(100);
  });

  it('blocks stale in-flight poll resurrections and zombies after local abortRun (N=20)', async () => {
    installMockWindow();
    let resurrections = 0;
    let zombiesAfterFollowUp = 0;
    const confirmToClearMs: number[] = [];

    for (let i = 0; i < 20; i += 1) {
      const sid = `sess-abort-${i}`;
      const apprId = `apr-abort-${i}`;
      const toolCallId = `tc-abort-${i}`;
      let streamRunId = `run-abort-${i}`;
      let sse!: ReturnType<typeof makeControllableSse>;
      let streamStarted!: () => void;
      const streamReady = new Promise<void>((r) => { streamStarted = r; });

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        if (url.includes('/v1/runs/stream')) {
          const body = init?.body ? JSON.parse(String(init.body)) as { runId?: string } : {};
          streamRunId = body.runId ?? streamRunId;
          sse = makeControllableSse(streamRunId);
          streamStarted();
          return sse.response;
        }
        if (url.includes('/abort')) {
          sse.close();
          return Response.json({ ok: true });
        }
        if (url.includes(`/v1/sessions/${sid}`)) return Response.json({ ok: true, session: makeSession(sid) });
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

      const h = createProductRunHarness(sid);
      const sendPromise = h.actions.sendPrompt('run command', sid);
      await streamReady;

      sse.push({
        type: 'approval_needed',
        runId: streamRunId,
        sessionId: sid,
        approvalId: apprId,
        toolCallId,
        toolName: 'exec_shell',
        code: 'HIGH_RISK',
        reason: 'Confirm shell command',
        risk: 'high',
      });
      await waitForCondition(() => h.getApprovals().length === 1);

      // Start an in-flight active-runs poll before user clicks Stop.
      let resolveStalePoll!: (runs: ActiveRunDescriptor[]) => void;
      const stalePollPromise = h.poll(
        () => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveStalePoll = resolve; }),
      );

      // User clicks Stop -> abortRun clears pending approvals and stamps the settled fence.
      const tAbort = performance.now();
      const abortPromise = h.actions.abortRun();
      expect(h.getApprovals()).toEqual([]);
      confirmToClearMs.push(performance.now() - tAbort);

      // Stale in-flight poll returns while/after aborting: must NOT resurrect the card.
      resolveStalePoll([makeActiveRunDescriptor(streamRunId, sid, { approvalId: apprId, toolCallId })]);
      expect(await stalePollPromise).toBe(true);
      if (h.getApprovals().length > 0) resurrections += 1;

      await abortPromise;
      await sendPromise;

      // Follow-up empty poll confirms no zombie remains.
      expect(await h.poll(async () => [])).toBe(true);
      if (h.getApprovals().length > 0) zombiesAfterFollowUp += 1;
    }

    expect(resurrections).toBe(0);
    expect(zombiesAfterFollowUp).toBe(0);
    expect(p95(confirmToClearMs)).toBeLessThan(100);
  });

  it('preserves streaming-session protection, allows subsequent approvals in the same run, and handles toolCallId alias resolution', async () => {
    installMockWindow();
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    let map: NativeApprovalMap = {};
    const setPendingApprovals = (updater: NativeApprovalMap | ((prev: NativeApprovalMap) => NativeApprovalMap)) => {
      map = typeof updater === 'function' ? updater(map) : updater;
    };

    const processor = createRunStreamEventProcessor(
      {
        runEpochRef: { current: 1 },
        deletedSessionIdsRef: { current: new Set() },
        sessionsRef: { current: [makeSession('sess-guard')] },
        streamingRunRef: {
          current: {
            runId: 'run-guard',
            sessionId: 'sess-guard',
            startedAtMs: Date.now(),
            thinkingText: '',
            assistantText: '',
            activeTools: [],
            todos: [],
          },
        },
        liveEntriesRef: { current: [] },
        manualAbortedRef: { current: false },
        setStreamingRun: vi.fn(),
        setSessions: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setPendingApprovals,
        approvalSnapshotRef: { current: tracker },
        setLastRunAborted: vi.fn(),
        pushToast: vi.fn(),
      },
      {
        sid: 'sess-guard',
        initialRunId: 'run-guard',
        myEpoch: 1,
        initialModel: 'gpt-5.4',
        initialMode: 'pi-sovereign',
        initialEntries: [],
      },
    );

    // 1. Streamed approval_needed is preserved when an older in-flight poll returns empty pendingApproval
    //    or when /v1/runs/active omits the streaming run during startup.
    const inFlightPollSeq = ++tracker.issued;
    processor.handleEvent({
      type: 'approval_needed',
      runId: 'run-guard',
      sessionId: 'sess-guard',
      approvalId: 'apr-1',
      toolCallId: 'tc-1',
      toolName: 'exec_shell',
      code: 'HIGH_RISK',
      reason: 'First tool',
      risk: 'high',
    });
    map = reconcileActiveRunsApprovals(map, [makeActiveRunDescriptor('run-guard', 'sess-guard')], {
      snapshotId: inFlightPollSeq,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess-guard',
    });
    expect(listNativeApprovals(map).map((a) => a.id)).toEqual(['apr-1']);

    const omittedRunPollSeq = ++tracker.issued;
    map = reconcileActiveRunsApprovals(map, [], {
      snapshotId: omittedRunPollSeq,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess-guard',
    });
    expect(listNativeApprovals(map).map((a) => a.id)).toEqual(['apr-1']);

    // 2. Stale poll started before resolution carries both apr-1 (resolved) and apr-2 (still pending).
    const stalePollSeq = ++tracker.issued;
    processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run-guard',
      sessionId: 'sess-guard',
      approvalId: 'apr-1',
      toolCallId: 'tc-1',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(listNativeApprovals(map)).toEqual([]);

    // Reconcile stale poll: apr-1 must stay blocked while apr-2 (different key) is still allowed.
    map = reconcileActiveRunsApprovals(
      map,
      [
        makeActiveRunDescriptor('run-guard', 'sess-guard', { approvalId: 'apr-1', toolCallId: 'tc-1' }),
        makeActiveRunDescriptor('run-guard-2', 'sess-guard', { approvalId: 'apr-2', toolCallId: 'tc-2' }),
      ],
      {
        snapshotId: stalePollSeq,
        tracker,
        deletedSessionIds: new Set(),
        streamingSessionId: 'sess-guard',
      },
    );
    expect(listNativeApprovals(map).map((a) => a.id)).toEqual(['apr-2']);

    // 3. ToolCallId-only approval_resolved fences an approval whose id equals toolCallId.
    processor.handleEvent({
      type: 'approval_needed',
      runId: 'run-guard',
      sessionId: 'sess-guard',
      toolCallId: 'tc-only',
      toolName: 'file_write',
      code: 'WRITE',
      reason: 'Write file',
      risk: 'medium',
    });
    const staleAliasSeq = ++tracker.issued;
    processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run-guard',
      sessionId: 'sess-guard',
      toolCallId: 'tc-only',
      toolName: 'file_write',
      approved: false,
    });
    map = reconcileActiveRunsApprovals(
      map,
      [makeActiveRunDescriptor('run-guard', 'sess-guard', { toolCallId: 'tc-only' })],
      {
        snapshotId: staleAliasSeq,
        tracker,
        deletedSessionIds: new Set(),
        streamingSessionId: 'sess-guard',
      },
    );
    expect(listNativeApprovals(map).map((a) => a.id)).toEqual(['apr-2']);
  });

  it('fences session-scoped abortRun when no local streamingRunRef is attached and allows newer polls afterwards', async () => {
    installMockWindow();
    const sid = 'sess-detached-abort';
    const h = createProductRunHarness(sid);

    // Hydrate approval from a poll while detached (streamingRunRef is null).
    expect(
      await h.poll(async () => [
        makeActiveRunDescriptor('run-detached-1', sid, { approvalId: 'apr-det-1', toolCallId: 'tc-det-1' }),
      ]),
    ).toBe(true);
    expect(h.getApprovals().map((a) => a.id)).toEqual(['apr-det-1']);

    // Start an in-flight poll before abortRun.
    let resolveStalePoll!: (runs: ActiveRunDescriptor[]) => void;
    const stalePoll = h.poll(
      () => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveStalePoll = resolve; }),
    );

    await h.actions.abortRun();
    expect(h.getApprovals()).toEqual([]);

    // Stale poll returns -> fenced by sessionId + approval key.
    resolveStalePoll([
      makeActiveRunDescriptor('run-detached-1', sid, { approvalId: 'apr-det-1', toolCallId: 'tc-det-1' }),
    ]);
    expect(await stalePoll).toBe(true);
    expect(h.getApprovals()).toEqual([]);

    // A brand-new poll started AFTER abortRun can surface a new run's approval.
    expect(
      await h.poll(async () => [
        makeActiveRunDescriptor('run-detached-2', sid, { approvalId: 'apr-det-2', toolCallId: 'tc-det-2' }),
      ]),
    ).toBe(true);
    expect(h.getApprovals().map((a) => a.id)).toEqual(['apr-det-2']);
  });

  it('prunes missed-SSE, superseded, and finished streaming approvals while fencing pre-arrival polls (N=20)', async () => {
    installMockWindow();
    let prematurePrunes = 0;
    let stuckAfterClear = 0;
    let staleBlockers = 0;
    let stuckAfterFinished = 0;
    const pollToClearMs: number[] = [];

    for (let i = 0; i < 20; i += 1) {
      const sid = `sess-prune-${i}`;
      let streamRunId = `run-prune-${i}`;
      let sse!: ReturnType<typeof makeControllableSse>;
      let streamStarted!: () => void;
      const streamReady = new Promise<void>((r) => { streamStarted = r; });

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        if (url.includes('/v1/runs/stream')) {
          const body = init?.body ? JSON.parse(String(init.body)) as { runId?: string } : {};
          streamRunId = body.runId ?? streamRunId;
          sse = makeControllableSse(streamRunId);
          streamStarted();
          return sse.response;
        }
        if (url.includes(`/v1/sessions/${sid}`)) return Response.json({ ok: true, session: makeSession(sid) });
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

      const h = createProductRunHarness(sid);
      const sendPromise = h.actions.sendPrompt('run command', sid);
      await streamReady;

      // Start an in-flight poll BEFORE approval_needed arrives.
      let resolveOldPoll!: (runs: ActiveRunDescriptor[]) => void;
      const oldPoll = h.poll(() => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveOldPoll = resolve; }));

      sse.push({
        type: 'approval_needed',
        runId: streamRunId,
        sessionId: sid,
        approvalId: `apr-1-${i}`,
        toolCallId: `tc-1-${i}`,
        toolName: 'exec_shell',
        code: 'HIGH_RISK',
        reason: 'Confirm first',
        risk: 'high',
      });
      await waitForCondition(() => h.getApprovals().length === 1);

      // Older in-flight poll returns empty pendingApproval: must NOT prune apr-1.
      resolveOldPoll([makeActiveRunDescriptor(streamRunId, sid)]);
      expect(await oldPoll).toBe(true);
      if (h.getApprovals().map((a) => a.id).join(',') !== `apr-1-${i}`) prematurePrunes += 1;

      // Cross-device approval resolves apr-1, SSE misses approval_resolved -> newer poll clears apr-1.
      const tClear = performance.now();
      expect(await h.poll(async () => [makeActiveRunDescriptor(streamRunId, sid)])).toBe(true);
      pollToClearMs.push(performance.now() - tClear);
      if (h.getApprovals().length !== 0) stuckAfterClear += 1;

      // Re-emit apr-1b, then server advances to apr-2 on the same run -> apr-1b pruned & apr-2 becomes primary.
      sse.push({
        type: 'approval_needed',
        runId: streamRunId,
        sessionId: sid,
        approvalId: `apr-1b-${i}`,
        toolCallId: `tc-1b-${i}`,
        toolName: 'exec_shell',
        code: 'HIGH_RISK',
        reason: 'Confirm 1b',
        risk: 'high',
      });
      await waitForCondition(() => h.getApprovals().some((a) => a.id === `apr-1b-${i}`));
      expect(
        await h.poll(async () => [
          makeActiveRunDescriptor(streamRunId, sid, { approvalId: `apr-2-${i}`, toolCallId: `tc-2-${i}` }),
        ]),
      ).toBe(true);
      const afterSecond = h.getApprovals();
      if (afterSecond.length !== 1 || selectPrimaryNativeApproval(afterSecond, sid)?.id !== `apr-2-${i}`) {
        staleBlockers += 1;
      }

      // Server marks run finished: true while SSE stays open -> stale apr-2 is pruned.
      expect(
        await h.poll(async () => [{ ...makeActiveRunDescriptor(streamRunId, sid), finished: true }]),
      ).toBe(true);
      if (h.getApprovals().length !== 0) stuckAfterFinished += 1;

      sse.push({ type: 'run_done', runId: streamRunId, sessionId: sid, finalText: 'done', turnsExecuted: 1 });
      sse.close();
      expect(await sendPromise).toBe(true);
    }

    expect(prematurePrunes).toBe(0);
    expect(stuckAfterClear).toBe(0);
    expect(staleBlockers).toBe(0);
    expect(stuckAfterFinished).toBe(0);
    expect(p95(pollToClearMs)).toBeLessThan(100);
  });
});
