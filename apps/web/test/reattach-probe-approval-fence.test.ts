import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { listNativeApprovals, type NativeApprovalMap } from '../src/state/nativeApprovalStore';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import type {
  ActiveStreamingRun,
  ConnectionRuntimeMode,
  PendingRuntimeApproval,
} from '../src/types/product';

const encoder = new TextEncoder();

function makeSseResponse(frames: string[], runId: string): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < frames.length) {
        controller.enqueue(encoder.encode(frames[idx++]!));
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Osmat-Run-Id': runId },
  });
}

function installMockWindow(port: string) {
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
    title: 'Active Task',
    createdAt: '2026-12-23T00:00:00Z',
    updatedAt: '2026-12-23T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    activeLeafId: 'u1',
    entries: [
      { id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-23T00:00:00Z', harnessMode: 'pi-sovereign', content: 'start task' },
    ],
    todos: [],
  };
}

function createHarness(connectionMode: ConnectionRuntimeMode, sessionId: string) {
  let sessionsState: PersistentChatSession[] = [makeSession(sessionId)];
  let approvalMap: NativeApprovalMap = {};
  const pendingApprovalsList: PendingRuntimeApproval[] = [];
  let streamingRunState: ActiveStreamingRun | null = null;
  const sessionsRef = { current: sessionsState };
  const streamingRunRef = { current: streamingRunState as ActiveStreamingRun | null };
  const pushToast = vi.fn();

  const deps: ProductRunActionsDeps = {
    connectionMode,
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: connectionMode === 'android-standalone' ? 'android' : 'browser', workspaceRoot: '/ws' },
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
    setPendingApprovals: (updater) => {
      approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
      pendingApprovalsList.splice(0, pendingApprovalsList.length, ...listNativeApprovals(approvalMap));
    },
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
    pushToast,
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef: { current: sessionId },
    sessionsRef,
    streamingRunRef,
    queuedBySessionRef: { current: {} },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set<string>() },
    sendPromptRef: { current: vi.fn(async () => true) },
  };

  let sendPrompt!: (overrideText?: string, targetSessionId?: string) => Promise<boolean>;
  let reattach!: (sid: string) => Promise<boolean>;
  let resolvePendingApproval!: (approved: boolean, allowInSession?: boolean, targetApprovalId?: string) => Promise<void>;
  function Harness() {
    const actions = useProductRunActions(deps);
    sendPrompt = actions.sendPrompt;
    reattach = actions.reattachActiveSessionRun;
    resolvePendingApproval = actions.resolvePendingApproval;
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  return {
    sendPrompt,
    reattach,
    resolvePendingApproval,
    deps,
    pushToast,
    getPendingApproval: (): PendingRuntimeApproval | null => listNativeApprovals(approvalMap)[0] ?? null,
    getStreamingRun: () => streamingRunState,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reattachActiveSessionRun disconnect probe approval snapshot fence', () => {
  it.each([true, false])('does not resurrect approval resolved locally (approved=%s) while disconnect confirmation probe is in flight', async (approved) => {
    installMockWindow('4390');
    let activeCalls = 0;
    let releaseFinallyProbe!: (res: Response) => void;
    let resolveFinallyProbeStarted!: () => void;
    const finallyProbeStarted = new Promise<void>((r) => { resolveFinallyProbeStarted = r; });
    const runDescriptor = (pendingApproval: Record<string, unknown> | null) => Response.json({
      ok: true,
      runs: [{
        runId: 'run-fence-1',
        sessionId: 'sess-fence-1',
        startedAt: '2026-12-23T00:00:10Z',
        finished: false,
        lastSeq: activeCalls,
        pendingApproval,
      }],
    });
    const appr1 = { approvalId: 'appr-fence-1', toolCallId: 'tc-f1', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' };
    const appr2 = { approvalId: 'appr-fence-2', toolCallId: 'tc-f2', toolName: 'edit_file', code: 'write', reason: 'Edit file', risk: 'medium' };

    let seenAppr2: PendingRuntimeApproval | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/approvals/')) return Response.json({ ok: true });
      if (url.includes('/v1/runs/run-fence-1/events')) return makeSseResponse([], 'run-fence-1');
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        if (activeCalls === 1) return runDescriptor(appr1);
        if (activeCalls === 2) {
          resolveFinallyProbeStarted();
          return new Promise<Response>((resolve) => { releaseFinallyProbe = resolve; });
        }
        if (activeCalls === 3) return runDescriptor(appr2);
        seenAppr2 = h.getPendingApproval();
        return runDescriptor(null);
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-fence-1');
    const reattachPromise = h.reattach('sess-fence-1');
    await vi.runAllTimersAsync();
    await finallyProbeStarted;
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-fence-1', runId: 'run-fence-1' });

    // User resolves the approval while the disconnect confirmation probe is still in flight.
    await h.resolvePendingApproval(approved, false, 'appr-fence-1');
    expect(h.getPendingApproval()).toBeNull();

    // Stale confirmation probe returns with appr-fence-1: must NOT resurrect the resolved approval,
    // while still releasing streamingRunRef and surfacing the disconnect toast.
    releaseFinallyProbe(runDescriptor(appr1));
    expect(await reattachPromise).toBe(true);
    expect(h.getPendingApproval()).toBeNull();
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.getStreamingRun()).toBeNull();
    expect(h.pushToast).toHaveBeenCalledTimes(1);

    // Subsequent reattach obtains a newer snapshotId and displays appr-fence-2, then unstale null clears it.
    const nextPromise = h.reattach('sess-fence-1');
    await vi.runAllTimersAsync();
    expect(await nextPromise).toBe(true);
    expect(activeCalls).toBe(4);
    expect(seenAppr2).toMatchObject({ approvalId: 'appr-fence-2', runId: 'run-fence-1' });
    expect(h.getPendingApproval()).toBeNull();
  });

  it('fences stale disconnect confirmation probe after sendPrompt non-terminal disconnect', async () => {
    installMockWindow('4390');
    let releaseProbe!: (res: Response) => void;
    let resolveProbeStarted!: () => void;
    const probeStarted = new Promise<void>((r) => { resolveProbeStarted = r; });
    const appr = { approvalId: 'appr-send-1', toolCallId: 'tc-s1', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' };
    let streamRunId = 'run-send-1';

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/approvals/')) return Response.json({ ok: true });
      if (url.includes('/v1/runs/stream')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { runId?: string } : {};
        streamRunId = body.runId ?? streamRunId;
        const approvalFrame = `event: message\ndata: ${JSON.stringify({
          type: 'approval_needed',
          runId: streamRunId,
          sessionId: 'sess-send-1',
          approvalId: appr.approvalId,
          toolCallId: appr.toolCallId,
          toolName: appr.toolName,
          code: appr.code,
          reason: appr.reason,
          risk: appr.risk,
        })}\n\n`;
        return makeSseResponse([approvalFrame], streamRunId);
      }
      if (url.includes('/v1/runs/active')) {
        resolveProbeStarted();
        return new Promise<Response>((resolve) => { releaseProbe = resolve; });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    const h = createHarness('server-hub', 'sess-send-1');
    const sendPromise = h.sendPrompt('run shell', 'sess-send-1');
    await probeStarted;
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-send-1', runId: streamRunId });

    await h.resolvePendingApproval(true, false, 'appr-send-1');
    expect(h.getPendingApproval()).toBeNull();

    releaseProbe(Response.json({
      ok: true,
      runs: [{
        runId: streamRunId,
        sessionId: 'sess-send-1',
        startedAt: '2026-12-23T00:00:10Z',
        finished: false,
        lastSeq: 1,
        pendingApproval: appr,
      }],
    }));
    expect(await sendPromise).toBe(true);
    expect(h.getPendingApproval()).toBeNull();
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.getStreamingRun()).toBeNull();
    expect(h.pushToast).toHaveBeenCalledTimes(1);
  });
});
