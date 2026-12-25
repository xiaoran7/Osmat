import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listNativeApprovals, type NativeApprovalMap } from '../src/state/nativeApprovalStore';
import type { PersistentChatSession } from '@osmat/protocol';
import { getStreamingDeltaSnapshot } from '../src/state/ephemeralStores';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { LS_PRODUCT_KEYS } from '../src/state/productAndroidBridge';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import type {
  ActiveStreamingRun,
  ConnectionRuntimeMode,
  PendingRuntimeApproval,
  QueuedFollowUpItem,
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
  return storage;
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

function createHarness(connectionMode: ConnectionRuntimeMode, sessionId: string, queuedText?: string) {
  let sessionsState: PersistentChatSession[] = [makeSession(sessionId)];
  let approvalMap: NativeApprovalMap = {};
  let streamingRunState: ActiveStreamingRun | null = null;
  const queuedItem: QueuedFollowUpItem | null = queuedText
    ? { id: 'q-1', sessionId, text: queuedText, createdAt: '2026-12-23T00:01:00Z' }
    : null;
  const queuedBySessionRef = {
    current: queuedItem ? { [sessionId]: [queuedItem] } : {} as Record<string, QueuedFollowUpItem[]>,
  };
  const sessionsRef = { current: sessionsState };
  const streamingRunRef = { current: streamingRunState as ActiveStreamingRun | null };
  const sendPromptMock = vi.fn(async () => true);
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
    pendingApprovals: [],
    setPendingApprovals: (updater) => {
      approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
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
    queuedBySessionRef,
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set<string>() },
    sendPromptRef: { current: sendPromptMock },
  };

  let reattach!: (sid: string) => Promise<boolean>;
  let sendPrompt!: ProductRunActionsDeps['sendPromptRef']['current'];
  function Harness() {
    const actions = useProductRunActions(deps);
    reattach = actions.reattachActiveSessionRun;
    sendPrompt = actions.sendPrompt;
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  return {
    reattach,
    sendPrompt,
    deps,
    pushToast,
    sendPromptMock,
    getSessions: () => sessionsState,
    getPendingApproval: (): PendingRuntimeApproval | null => listNativeApprovals(approvalMap)[0] ?? null,
    getStreamingRun: () => streamingRunState,
    getQueued: () => queuedBySessionRef.current[sessionId] ?? [],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reattachActiveSessionRun server-confirmed terminal contract', () => {
  it('preserves active run state, refreshes pendingApproval, and pauses queued prompts on non-terminal EOF in server-hub mode', async () => {
    installMockWindow('4390');
    let activeCalls = 0;
    let eventsCalls = 0;
    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        return Response.json({
          ok: true,
          runs: [{
            runId: 'run-live-1',
            sessionId: 'sess-hub-1',
            startedAt: '2026-12-23T00:00:10Z',
            finished: false,
            lastSeq: activeCalls === 1 ? 1 : 2,
            pendingApproval: activeCalls === 1
              ? { approvalId: 'appr-1', toolCallId: 'tc-1', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' }
              : { approvalId: 'appr-2', toolCallId: 'tc-2', toolName: 'edit_file', code: 'write', reason: 'Edit file', risk: 'medium' },
          }],
        });
      }
      if (url.includes('/v1/runs/run-live-1/events')) {
        eventsCalls += 1;
        return makeSseResponse(
          eventsCalls === 1
            ? ['id: 1\nevent: text_delta\ndata: {"runId":"run-live-1","sessionId":"sess-hub-1","turn":1,"delta":"partial output"}\n\n']
            : [],
          'run-live-1',
        );
      }
      if (url.includes('/v1/sessions/sess-hub-1')) {
        sessionFetches += 1;
        return Response.json({ ok: true, session: makeSession('sess-hub-1') });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-hub-1', 'follow up question');
    const promise = h.reattach('sess-hub-1');
    await vi.runAllTimersAsync();
    expect(await promise).toBe(true);

    expect(activeCalls).toBe(2);
    expect(eventsCalls).toBe(3);
    expect(sessionFetches).toBe(0);
    // Partial assistant output was NOT finalized into session entries
    expect(h.getSessions()[0]?.entries.map((e) => e.id)).toEqual(['u1']);
    // pendingApproval was refreshed from server active run, NOT cleared
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-2', toolName: 'edit_file', runId: 'run-live-1' });
    // streamingRunRef released so wake freshness listeners can reattach later
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.getStreamingRun()).toBeNull();
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    // Queued follow-up prompt paused and NOT sent
    expect(h.sendPromptMock).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-1', paused: true })]);
  });

  it('preserves pendingApproval and pauses queue when confirmation probe fails in android-standalone mode', async () => {
    installMockWindow('4391');
    let activeCalls = 0;
    let eventsCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.10.7', config: {} });
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
      if (url.includes('/v1/sessions')) return Response.json({ ok: true, sessions: [] });
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        if (activeCalls === 1) {
          return Response.json({
            ok: true,
            runs: [{
              runId: 'run-and-1',
              sessionId: 'sess-and-1',
              startedAt: '2026-12-23T00:00:10Z',
              finished: false,
              lastSeq: 1,
              pendingApproval: { approvalId: 'appr-and-1', toolCallId: 'tc-a1', toolName: 'termux_exec', code: 'shell', reason: 'Run script', risk: 'high' },
            }],
          });
        }
        return Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
      }
      if (url.includes('/v1/runs/run-and-1/events')) {
        eventsCalls += 1;
        return makeSseResponse(
          eventsCalls === 1
            ? ['id: 1\nevent: text_delta\ndata: {"runId":"run-and-1","sessionId":"sess-and-1","turn":1,"delta":"halfway"}\n\n']
            : [],
          'run-and-1',
        );
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');

    vi.useFakeTimers();
    const h = createHarness('android-standalone', 'sess-and-1', 'next mobile prompt');
    const promise = h.reattach('sess-and-1');
    await vi.runAllTimersAsync();
    expect(await promise).toBe(true);

    expect(activeCalls).toBe(2);
    expect(h.getSessions()[0]?.entries.map((e) => e.id)).toEqual(['u1']);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-and-1', toolName: 'termux_exec' });
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.pushToast).toHaveBeenCalledTimes(1);
    expect(h.sendPromptMock).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-1', paused: true })]);
  });

  it('hydrates canonical session, clears approval, and settles queue when server confirms run finished during disconnect', async () => {
    for (const mode of ['server-hub', 'android-standalone'] as const) {
      const storage = installMockWindow(mode === 'android-standalone' ? '4391' : '4390');
      const sid = mode === 'android-standalone' ? 'sess-done-and' : 'sess-done-hub';
      const runId = `run-done-${mode}`;
      let activeCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (mode === 'server-hub' && url.includes('/v1/product/bootstrap')) {
          return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
        }
        if (mode === 'android-standalone') {
          if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.10.7', config: {} });
          if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
          if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
          if (url.endsWith('/v1/sessions') || url.includes('/v1/sessions?')) return Response.json({ ok: true, sessions: [] });
        }
        if (url.includes('/v1/runs/active')) {
          activeCalls += 1;
          if (activeCalls === 1) {
            return Response.json({
              ok: true,
              runs: [{
                runId,
                sessionId: sid,
                startedAt: '2026-12-23T00:00:10Z',
                finished: false,
                lastSeq: 1,
                pendingApproval: { approvalId: 'appr-done', toolCallId: 'tc-d1', toolName: 'exec_shell', code: 'shell', reason: 'Run', risk: 'medium' },
              }],
            });
          }
          // Server confirms run is no longer active
          return Response.json({ ok: true, runs: [] });
        }
        if (url.includes(`/v1/runs/${encodeURIComponent(runId)}/events`)) {
          return makeSseResponse([], runId);
        }
        if (url.includes(`/v1/sessions/${sid}`)) {
          if (mode === 'android-standalone') {
            return Response.json({
              ok: true,
              session: {
                id: sid,
                title: 'Active Task',
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_060_000,
                activeLeafId: 'a-final',
                entries: [
                  { id: 'u1', parentId: null, kind: 'user', content: 'start task', timestampMs: 1_700_000_000_000 },
                  { id: 'a-final', parentId: 'u1', kind: 'assistant', content: 'Completed on server', timestampMs: 1_700_000_060_000 },
                ],
              },
            });
          }
          return Response.json({
            ok: true,
            session: {
              ...makeSession(sid),
              activeLeafId: 'a-final',
              entries: [
                ...makeSession(sid).entries,
                { id: 'a-final', parentId: 'u1', kind: 'assistant', timestamp: '2026-12-23T00:01:00Z', harnessMode: 'pi-sovereign', content: 'Completed on server' },
              ],
            },
          });
        }
        return Response.json({ ok: false }, { status: 404 });
      }));
      expect((await fetchProductBootstrap()).connectionMode).toBe(mode);

      vi.useFakeTimers();
      const h = createHarness(mode, sid, 'queued after completion');
      const promise = h.reattach(sid);
      await vi.runAllTimersAsync();
      expect(await promise).toBe(true);
      vi.useRealTimers();

      expect(activeCalls).toBe(2);
      expect(h.getPendingApproval()).toBeNull();
      expect(h.getSessions()[0]?.entries.some((e) => e.content === 'Completed on server')).toBe(true);
      expect(h.sendPromptMock).toHaveBeenCalledWith('queued after completion', sid, { images: undefined, queuedId: 'q-1' });
      if (mode === 'android-standalone') {
        expect(storage.getItem(LS_PRODUCT_KEYS.androidOverlay)).toContain(sid);
      }
    }
  });

  it('clears stale pendingApproval when another client resolved it before confirmation probe succeeds', async () => {
    installMockWindow('4390');
    let activeCalls = 0;
    let eventsCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        return Response.json({
          ok: true,
          runs: [{
            runId: 'run-dual-1',
            sessionId: 'sess-dual-1',
            startedAt: '2026-12-23T00:00:10Z',
            finished: false,
            lastSeq: activeCalls === 1 ? 1 : 3,
            // First attach sees pendingApproval; another client resolves it while local SSE is disconnected.
            pendingApproval: activeCalls === 1
              ? { approvalId: 'appr-dual-1', toolCallId: 'tc-d1', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' }
              : null,
          }],
        });
      }
      if (url.includes('/v1/runs/run-dual-1/events')) {
        eventsCalls += 1;
        return makeSseResponse(
          eventsCalls === 1
            ? ['id: 1\nevent: text_delta\ndata: {"runId":"run-dual-1","sessionId":"sess-dual-1","turn":1,"delta":"working"}\n\n']
            : [],
          'run-dual-1',
        );
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-dual-1', 'queued next');
    const promise = h.reattach('sess-dual-1');
    await vi.runAllTimersAsync();
    expect(await promise).toBe(true);

    expect(activeCalls).toBe(2);
    // Run is still active so partial output is not finalized and queue stays paused
    expect(h.getSessions()[0]?.entries.map((e) => e.id)).toEqual(['u1']);
    expect(h.sendPromptMock).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-1', paused: true })]);
    // Server explicitly returned pendingApproval=null for the same active run, so stale card is cleared
    expect(h.getPendingApproval()).toBeNull();
  });

  it('clears stale pendingApproval on next reattach init after a prior probeFailed when another client resolved it', async () => {
    installMockWindow('4390');
    let activeCalls = 0;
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
            runs: [{
              runId: 'run-dual-2',
              sessionId: 'sess-dual-2',
              startedAt: '2026-12-23T00:00:10Z',
              finished: false,
              lastSeq: 1,
              pendingApproval: { approvalId: 'appr-dual-2', toolCallId: 'tc-d2', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' },
            }],
          });
        }
        if (activeCalls === 2) {
          // First disconnect confirmation probe fails -> approval conservatively preserved
          return Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
        }
        if (activeCalls === 3) {
          // Second reattach init: server confirms run is still active with pendingApproval=null
          return Response.json({
            ok: true,
            runs: [{
              runId: 'run-dual-2',
              sessionId: 'sess-dual-2',
              startedAt: '2026-12-23T00:00:10Z',
              finished: false,
              lastSeq: 4,
              pendingApproval: null,
            }],
          });
        }
        // Even if the second disconnect confirmation probe fails again, the stale card was already cleared on reattach init
        return Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
      }
      if (url.includes('/v1/runs/run-dual-2/events')) {
        return makeSseResponse([], 'run-dual-2');
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-dual-2');

    // First reattach: probe fails -> stale approval conservatively kept
    const p1 = h.reattach('sess-dual-2');
    await vi.runAllTimersAsync();
    expect(await p1).toBe(true);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-dual-2', runId: 'run-dual-2' });

    // Second reattach: init sees pendingApproval=null -> stale approval cleared immediately
    const p2 = h.reattach('sess-dual-2');
    await vi.runAllTimersAsync();
    expect(await p2).toBe(true);
    expect(activeCalls).toBe(4);
    expect(h.getPendingApproval()).toBeNull();
  });

  it('clears stale pendingApproval on next reattach when server confirms no active run remains, while preserving on 503', async () => {
    installMockWindow('4390');
    let activeCalls = 0;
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
            runs: [{
              runId: 'run-dual-3',
              sessionId: 'sess-dual-3',
              startedAt: '2026-12-23T00:00:10Z',
              finished: false,
              lastSeq: 1,
              pendingApproval: { approvalId: 'appr-dual-3', toolCallId: 'tc-d3', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' },
            }],
          });
        }
        if (activeCalls === 2 || activeCalls === 3) {
          return Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
        }
        return Response.json({ ok: true, runs: [] });
      }
      if (url.includes('/v1/runs/run-dual-3/events')) {
        return makeSseResponse([], 'run-dual-3');
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-dual-3');

    // First reattach: disconnect confirmation probe fails -> approval conservatively kept
    const p1 = h.reattach('sess-dual-3');
    await vi.runAllTimersAsync();
    expect(await p1).toBe(true);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-dual-3', runId: 'run-dual-3' });

    // Second reattach: initial active-run probe fails (503) -> approval still preserved
    expect(await h.reattach('sess-dual-3')).toBe(false);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-dual-3', runId: 'run-dual-3' });

    // Third reattach: server confirms runs=[] -> stale approval cleared
    expect(await h.reattach('sess-dual-3')).toBe(false);
    expect(activeCalls).toBe(4);
    expect(h.getPendingApproval()).toBeNull();
  });

  it('cancels pending rAF and prevents stale streamingDeltaSnapshot resurrection on non-terminal disconnect', async () => {
    installMockWindow('4390');
    let nextRafId = 10;
    const queuedRafs = new Map<number, FrameRequestCallback>();
    const capturedCallbacks: FrameRequestCallback[] = [];
    const cancelledRafIds: number[] = [];
    const win = window as unknown as {
      requestAnimationFrame: (cb: FrameRequestCallback) => number;
      cancelAnimationFrame: (id: number) => void;
    };
    win.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      capturedCallbacks.push(cb);
      queuedRafs.set(id, cb);
      return id;
    };
    win.cancelAnimationFrame = (id: number) => {
      cancelledRafIds.push(id);
      queuedRafs.delete(id);
    };

    let activeCalls = 0;
    let eventsCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        return Response.json({
          ok: true,
          runs: [{
            runId: 'run-raf-1',
            sessionId: 'sess-raf-1',
            startedAt: '2026-12-23T00:00:10Z',
            finished: false,
            lastSeq: activeCalls === 1 ? 1 : 2,
            pendingApproval: { approvalId: 'appr-raf-1', toolCallId: 'tc-r1', toolName: 'exec_shell', code: 'shell', reason: 'Run command', risk: 'high' },
          }],
        });
      }
      if (url.includes('/v1/runs/run-raf-1/events')) {
        eventsCalls += 1;
        return makeSseResponse(
          eventsCalls === 1
            ? ['id: 1\nevent: text_delta\ndata: {"runId":"run-raf-1","sessionId":"sess-raf-1","turn":1,"delta":"stale partial output"}\n\n']
            : [],
          'run-raf-1',
        );
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-raf-1', 'queued after raf');
    const promise = h.reattach('sess-raf-1');
    await vi.runAllTimersAsync();
    expect(await promise).toBe(true);

    // Pending rAF scheduled by text_delta must be cancelled on non-terminal exit
    expect(capturedCallbacks.length).toBeGreaterThan(0);
    expect(cancelledRafIds).toEqual([10]);
    expect(queuedRafs.size).toBe(0);
    expect(getStreamingDeltaSnapshot()).toBeNull();

    // Even if a stale rAF callback fires asynchronously after disconnect, snapshot stays null
    for (const cb of capturedCallbacks) cb(16);
    expect(getStreamingDeltaSnapshot()).toBeNull();

    // Existing keepActiveState contracts remain intact
    expect(h.getSessions()[0]?.entries.map((e) => e.id)).toEqual(['u1']);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-raf-1', runId: 'run-raf-1' });
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.sendPromptMock).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-1', paused: true })]);
  });

  it('leaves browser-local mode unaffected', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const h = createHarness('browser-local', 'sess-local');
    expect(await h.reattach('sess-local')).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sendPrompt skips error-entry injection and preserves pendingApproval when detached run is still active', async () => {
    installMockWindow('4390');
    let activeCalls = 0;
    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse([
          'id: 1\nevent: run_start\ndata: {"type":"run_start","runId":"run-sp-1","sessionId":"sess-sp-1","modelId":"gpt-5.4"}\n\n',
          'id: 2\nevent: approval_required\ndata: {"type":"approval_required","runId":"run-sp-1","sessionId":"sess-sp-1","approvalId":"appr-sp-1","toolCallId":"tc-sp-1","toolName":"exec_shell","code":"shell","reason":"Run cmd","risk":"high"}\n\n',
        ], 'run-sp-1');
      }
      if (url.includes('/v1/runs/run-sp-1/events')) return makeSseResponse([], 'run-sp-1');
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        return Response.json({
          ok: true,
          runs: [{
            runId: 'run-sp-1', sessionId: 'sess-sp-1', startedAt: '2026-12-23T00:00:10Z', finished: false, lastSeq: 2,
            pendingApproval: { approvalId: 'appr-sp-1', toolCallId: 'tc-sp-1', toolName: 'exec_shell', code: 'shell', reason: 'Run cmd', risk: 'high' },
          }],
        });
      }
      if (url.includes('/v1/sessions/sess-sp-1')) { sessionFetches += 1; return Response.json({ ok: true, session: makeSession('sess-sp-1') }); }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.useFakeTimers();
    const h = createHarness('server-hub', 'sess-sp-1', 'queued next');
    const promise = h.sendPrompt('run shell tool', 'sess-sp-1');
    await vi.runAllTimersAsync();
    expect(await promise).toBe(true);

    expect(activeCalls).toBe(1);
    expect(sessionFetches).toBe(0);
    expect(h.getSessions()[0]?.entries.filter((e) => e.kind === 'assistant')).toEqual([]);
    expect(h.getPendingApproval()).toMatchObject({ approvalId: 'appr-sp-1', runId: 'run-sp-1', toolName: 'exec_shell' });
    expect(h.deps.streamingRunRef.current).toBeNull();
    expect(h.pushToast).toHaveBeenCalledWith(expect.stringContaining('后台运行'));
    expect(h.sendPromptMock).not.toHaveBeenCalled();
    expect(h.getQueued()).toEqual([expect.objectContaining({ id: 'q-1', paused: true })]);
  });

  it('sendPrompt finalizes, clears stale approval, and hydrates canonical session when server confirms run ended', async () => {
    installMockWindow('4390');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse([
          'id: 1\nevent: approval_required\ndata: {"type":"approval_required","runId":"run-sp-2","sessionId":"sess-sp-2","approvalId":"appr-stale","toolCallId":"tc-2","toolName":"exec_shell","code":"shell","reason":"Run","risk":"high"}\n\n',
        ], 'run-sp-2');
      }
      if (url.includes('/v1/runs/run-sp-2/events')) return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
      if (url.includes('/v1/runs/active')) return Response.json({ ok: true, runs: [] });
      if (url.includes('/v1/sessions/sess-sp-2')) {
        return Response.json({
          ok: true,
          session: {
            ...makeSession('sess-sp-2'),
            activeLeafId: 'a-done',
            entries: [
              ...makeSession('sess-sp-2').entries,
              { id: 'a-done', parentId: 'u1', kind: 'assistant', timestamp: '2026-12-23T00:01:00Z', harnessMode: 'pi-sovereign', content: 'Canonical answer' },
            ],
          },
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    const h = createHarness('server-hub', 'sess-sp-2');
    expect(await h.sendPrompt('finish prompt', 'sess-sp-2')).toBe(true);
    expect(h.getPendingApproval()).toBeNull();
    expect(h.getSessions()[0]?.entries.some((e) => e.content === 'Canonical answer')).toBe(true);
  });

  it('reattachActiveSessionRun resyncs canonical session on Android HTTP 410 replay_gap and resumes from latestSeq', async () => {
    installMockWindow('4391');
    const seenEventUrls: string[] = [];
    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.10.9', config: {} });
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
      if (url.endsWith('/v1/sessions') || url.includes('/v1/sessions?')) return Response.json({ ok: true, sessions: [] });
      if (url.includes('/v1/runs/active')) {
        return Response.json({
          ok: true,
          runs: [{ runId: 'run-410', sessionId: 'sess-410', startedAt: '2026-12-23T00:00:10Z', finished: false, lastSeq: 1200 }],
        });
      }
      if (url.includes('/v1/runs/run-410/events')) {
        seenEventUrls.push(url);
        if (seenEventUrls.length === 1) {
          return Response.json({
            ok: false, error: 'replay_gap', resyncRequired: true, runId: 'run-410',
            afterSeq: 0, oldestRetainedSeq: 177, latestSeq: 1200,
          }, { status: 410 });
        }
        return makeSseResponse([
          'id: 1201\nevent: text_delta\ndata: {"type":"text_delta","runId":"run-410","sessionId":"sess-410","turn":2,"delta":"live tail"}\n\n',
          'id: 1202\nevent: run_done\ndata: {"type":"run_done","runId":"run-410","sessionId":"sess-410","turnsExecuted":2,"resolvedModel":"gpt-5.4"}\n\n',
        ], 'run-410');
      }
      if (url.includes('/v1/sessions/sess-410')) {
        sessionFetches += 1;
        return Response.json({
          ok: true,
          session: {
            id: 'sess-410', title: 'Long Android Run', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_060_000,
            activeLeafId: sessionFetches === 1 ? 'a-snap' : 'a-final',
            entries: [
              { id: 'u1', parentId: null, kind: 'user', content: 'start task', timestampMs: 1_700_000_000_000 },
              { id: sessionFetches === 1 ? 'a-snap' : 'a-final', parentId: 'u1', kind: 'assistant', content: sessionFetches === 1 ? 'Resynced snapshot' : 'Final live tail', timestampMs: 1_700_000_060_000 },
            ],
          },
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');

    const h = createHarness('android-standalone', 'sess-410');
    expect(await h.reattach('sess-410')).toBe(true);
    expect(seenEventUrls).toEqual(['/v1/runs/run-410/events?after=0', '/v1/runs/run-410/events?after=1200']);
    expect(sessionFetches).toBe(2);
    expect(h.getSessions()[0]?.entries.some((e) => e.content === 'Final live tail')).toBe(true);
  });
});
