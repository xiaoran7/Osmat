/**
 * Regression tests for mid-run HTTP 410 `replay_gap` recovery via `pausePendingDelta` + `resyncFromSnapshot`.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStreamingDeltaSnapshot, setStreamingDeltaSnapshot } from '../src/state/ephemeralStores';
import { setActiveConnectionInfo, resetActiveConnectionInfo } from '../src/state/productBootstrapConn';
import {
  reconcileDetachedRunDisconnect,
  resyncSessionSnapshotOnReplayGap,
} from '../src/state/productRunDisconnectReconciler';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { mergeLoadedSessionIntoList } from '../src/state/productSessionTree';
import { attachActiveProductRunStream } from '../src/state/productSseClient';
import type { ActiveStreamingRun } from '../src/types/product';

const encoder = new TextEncoder();

function sseFrame(id: number, event: string, data: Record<string, unknown>): Uint8Array {
  return encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function makeSseResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'] = 'assistant',
  content = '',
  extra: Partial<SessionTreeEntry> = {},
): SessionTreeEntry {
  return {
    id,
    parentId,
    kind,
    timestamp: '2026-12-25T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    content,
    ...extra,
  };
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-gap',
    title: 'Replay Gap Session',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function installRafHarness() {
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    pending.delete(id);
  });
  vi.stubGlobal('window', {
    requestAnimationFrame,
    cancelAnimationFrame,
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', pathname: '/', search: '', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  return { pending, requestAnimationFrame, cancelAnimationFrame };
}

function createHarness(initialSession: PersistentChatSession, initialEntries: SessionTreeEntry[] = []) {
  let sessions: PersistentChatSession[] = [initialSession];
  const sessionsRef = { current: sessions };
  const setSessions = vi.fn(
    (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    },
  );
  let streamingRun: ActiveStreamingRun | null = {
    runId: 'run-gap',
    sessionId: initialSession.sessionId,
    startedAtMs: Date.now(),
    thinkingText: '',
    assistantText: '',
    activeTools: [],
    todos: [],
  };
  const streamingRunRef = { current: streamingRun };
  const setStreamingRun = vi.fn(
    (next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
      streamingRun = typeof next === 'function' ? next(streamingRun) : next;
      streamingRunRef.current = streamingRun;
    },
  );
  const liveEntriesRef = { current: [] as SessionTreeEntry[] };
  const runEpochRef = { current: 1 };
  const manualAbortedRef = { current: false };
  const deletedSessionIdsRef = { current: new Set<string>() };

  const processor = createRunStreamEventProcessor(
    {
      liveEntriesRef,
      sessionsRef,
      streamingRunRef,
      runEpochRef,
      manualAbortedRef,
      deletedSessionIdsRef,
      setSessions,
      setStreamingRun,
      setLastRunAborted: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setPendingApprovals: vi.fn(),
      pushToast: vi.fn(),
    },
    {
      sid: initialSession.sessionId,
      initialRunId: 'run-gap',
      myEpoch: 1,
      initialModel: 'gpt-5.4',
      initialMode: 'pi-sovereign',
      initialEntries,
    },
  );

  return {
    processor,
    getSessions: () => sessions,
    sessionsRef,
    setSessions,
    streamingRunRef,
    setStreamingRun,
    liveEntriesRef,
    runEpochRef,
    manualAbortedRef,
    deletedSessionIdsRef,
  };
}

afterEach(() => {
  setStreamingDeltaSnapshot(null);
  resetActiveConnectionInfo();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('replay_gap mid-run resyncFromSnapshot recovery', () => {
  it('clears pre-gap deltas, reconciles activeTools, deduplicates canonical entries, anchors parentId, and preserves liveEntriesRef for concurrent loadHistory', async () => {
    const raf = installRafHarness();
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });

    const userEntry = makeEntry('u1', null, 'user', 'run diagnostics');
    const preSession = makeSession({ activeLeafId: 'u1', entries: [userEntry] });
    const h = createHarness(preSession, [userEntry]);

    const canonicalEntries: SessionTreeEntry[] = [
      userEntry,
      makeEntry('tc_1', 'u1', 'tool_call', '', { toolCallId: 'tc_1', toolName: 'exec_shell', toolStatus: 'running' }),
      makeEntry('tc_1_res', 'tc_1', 'tool_result', 'diagnostics ok', {
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        toolStatus: 'completed',
        isError: false,
      }),
      makeEntry('asst_gap', 'tc_1_res', 'assistant', 'Gap summary committed on server.'),
    ];
    const canonicalSession = makeSession({
      activeLeafId: 'asst_gap',
      updatedAt: '2026-12-25T00:01:00.000Z',
      entries: canonicalEntries,
    });

    let streamCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/sessions/sess-gap')) {
        return Response.json(
          { ok: true, session: canonicalSession },
          { status: 200, headers: { ETag: '"rev-42"' } },
        );
      }
      streamCalls += 1;
      if (streamCalls === 1) {
        // Pre-gap stream: partial thinking/text + running tool + tool_output_delta, then non-terminal EOF
        return makeSseResponse([
          sseFrame(1, 'tool_start', {
            type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
            toolCallId: 'tc_1', toolName: 'exec_shell', input: { command: 'diag' },
          }),
          sseFrame(2, 'tool_output_delta', {
            type: 'tool_output_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
            toolCallId: 'tc_1', delta: 'stale tool output line',
          }),
          sseFrame(3, 'thinking_delta', {
            type: 'thinking_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
            delta: 'stale pre-gap thinking ',
          }),
          sseFrame(4, 'text_delta', {
            type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
            delta: 'stale pre-gap text ',
          }),
        ]);
      }
      if (streamCalls === 2) {
        // Reconnect hits HTTP 410 replay_gap
        return Response.json(
          { ok: false, error: 'replay_gap', resyncRequired: true, runId: 'run-gap', latestSeq: 500 },
          { status: 410 },
        );
      }
      // Post-gap resumed stream:
      // 1) Duplicate canonical tool_call (tc_1) must be deduped by rebuilt knownEntryIds
      // 2) New tool_start (tc_2) must anchor parentId to canonical.activeLeafId ('asst_gap')
      // 3) Post-gap thinking_delta / text_delta / tool_output_delta must not splice onto pre-gap buffers
      return makeSseResponse([
        sseFrame(501, 'tool_start', {
          type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
          toolCallId: 'tc_1', toolName: 'exec_shell', input: { command: 'diag' },
        }),
        sseFrame(502, 'tool_start', {
          type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
          toolCallId: 'tc_2', toolName: 'read_file', input: { path: 'README.md' },
        }),
        sseFrame(503, 'tool_output_delta', {
          type: 'tool_output_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
          toolCallId: 'tc_2', delta: 'fresh tool line',
        }),
        sseFrame(504, 'thinking_delta', {
          type: 'thinking_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
          delta: 'fresh thinking',
        }),
        sseFrame(505, 'text_delta', {
          type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
          delta: 'fresh answer',
        }),
        sseFrame(506, 'run_done', {
          type: 'run_done', runId: 'run-gap', sessionId: 'sess-gap',
          turnsExecuted: 2, resolvedModel: 'gpt-5.4', finalText: 'fresh answer',
        }),
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctrl = new AbortController();
    let resyncedMidRun = false;
    const attached = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-gap/events?after=0',
      sessionId: 'sess-gap',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onReplayGap: async () => {
        // Before resync: a rAF was scheduled for pre-gap deltas
        expect(raf.pending.size).toBeGreaterThan(0);
        await resyncSessionSnapshotOnReplayGap({
          connectionMode: 'server-hub',
          sessionId: 'sess-gap',
          myEpoch: 1,
          runEpochRef: h.runEpochRef,
          deletedSessionIdsRef: h.deletedSessionIdsRef,
          signal: ctrl.signal,
          setSessions: h.setSessions,
          pausePendingDelta: h.processor.pausePendingDelta,
          resyncFromSnapshot: h.processor.resyncFromSnapshot,
        });
        resyncedMidRun = true;
        // Pending rAF cancelled, delta buffers cleared, activeTools reconciled, liveEntriesRef still attached
        expect(raf.pending.size).toBe(0);
        expect(h.streamingRunRef.current?.thinkingText).toBe('');
        expect(h.streamingRunRef.current?.assistantText).toBe('');
        expect(getStreamingDeltaSnapshot()).toEqual({
          runId: 'run-gap',
          sessionId: 'sess-gap',
          thinkingText: '',
          assistantText: '',
        });
        expect(h.streamingRunRef.current?.activeTools).toEqual([
          expect.objectContaining({ id: 'tc_1', status: 'completed', summary: 'diagnostics ok' }),
        ]);
        expect(h.liveEntriesRef.current).toBe(h.processor.getState().liveEntries);
        expect(h.liveEntriesRef.current).toHaveLength(0);
      },
      onEvent: (ev) => h.processor.handleEvent(ev),
    });

    expect(attached).toBe(true);
    expect(resyncedMidRun).toBe(true);

    // Post-gap deltas must never splice pre-gap buffers
    expect(h.streamingRunRef.current?.thinkingText).toBe('fresh thinking');
    expect(h.streamingRunRef.current?.assistantText).toBe('fresh answer');
    expect(getStreamingDeltaSnapshot()?.thinkingText).toBe('fresh thinking');
    expect(getStreamingDeltaSnapshot()?.assistantText).toBe('fresh answer');
    expect(getStreamingDeltaSnapshot()?.toolSummaries).toBeUndefined();

    // Post-gap liveEntriesRef.current stays attached and contains only post-gap non-duplicate entries
    expect(h.liveEntriesRef.current).toBe(h.processor.getState().liveEntries);
    expect(h.liveEntriesRef.current.map((e) => e.id)).toEqual(['tc_2']);
    expect(h.liveEntriesRef.current[0]?.parentId).toBe('asst_gap');

    // Duplicate tc_1 was NOT added twice to session entries
    const currentSession = h.getSessions().find((s) => s.sessionId === 'sess-gap')!;
    expect(currentSession.entries.filter((e) => e.id === 'tc_1')).toHaveLength(1);

    // Simulate concurrent loadHistory() (useProductStore.ts:L279-L280) while stream is still active:
    // server returns canonical snapshot without tc_2 yet, and loadHistory merges with liveEntriesRef.current
    const merged = mergeLoadedSessionIntoList(
      h.getSessions(),
      canonicalSession,
      preSession,
      h.liveEntriesRef.current,
    ).resolved;
    expect(merged.entries.map((e) => e.id)).toEqual(['u1', 'tc_1', 'tc_1_res', 'asst_gap', 'tc_2']);
    expect(merged.activeLeafId).toBe('tc_2');

    // Finalize tail produces assistant entry anchored to tc_2 without pre-gap text
    h.processor.finalizeTail();
    const afterTail = h.getSessions().find((s) => s.sessionId === 'sess-gap')!;
    const finalAssistant = afterTail.entries.find((e) => e.id === 'run-gap_assistant');
    expect(finalAssistant?.parentId).toBe('tc_2');
    expect(finalAssistant?.content).toBe('fresh answer');
    expect(finalAssistant?.thinking).toBe('fresh thinking');
  });

  it('anchors post-gap parentId to the last canonical entry ID when canonical.activeLeafId is omitted', () => {
    installRafHarness();
    const baseSession = makeSession({ entries: [] });
    const h = createHarness(baseSession);

    const e1 = makeEntry('e1', null, 'user', 'hi');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'partial server turn');
    h.processor.resyncFromSnapshot(makeSession({ activeLeafId: undefined, entries: [e1, e2] }));

    h.processor.handleEvent({
      type: 'tool_start',
      runId: 'run-gap',
      sessionId: 'sess-gap',
      turn: 2,
      toolCallId: 'tc_after',
      toolName: 'read_file',
      input: { path: 'a.ts' },
    });

    expect(h.liveEntriesRef.current).toHaveLength(1);
    expect(h.liveEntriesRef.current[0]).toMatchObject({ id: 'tc_after', parentId: 'e2' });
  });

  it('handles raw HTTP 304 snapshot response without detaching liveEntriesRef or throwing', async () => {
    const raf = installRafHarness();
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });

    const userEntry = makeEntry('u1', null, 'user', 'hello');
    const initialSession = makeSession({ activeLeafId: 'u1', entries: [userEntry] });
    const h = createHarness(initialSession, [userEntry]);

    h.processor.handleEvent({
      type: 'text_delta',
      runId: 'run-gap',
      sessionId: 'sess-gap',
      turn: 1,
      delta: 'buffered',
    });
    expect(raf.pending.size).toBe(1);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 304, headers: { ETag: '"rev-1"' } })));

    await resyncSessionSnapshotOnReplayGap({
      connectionMode: 'server-hub',
      sessionId: 'sess-gap',
      myEpoch: 1,
      runEpochRef: h.runEpochRef,
      deletedSessionIdsRef: h.deletedSessionIdsRef,
      signal: new AbortController().signal,
      setSessions: h.setSessions,
      pausePendingDelta: h.processor.pausePendingDelta,
      resyncFromSnapshot: h.processor.resyncFromSnapshot,
    });

    // Pending rAF was paused, liveEntriesRef remained attached, and setSessions was not clobbered
    expect(raf.pending.size).toBe(0);
    expect(h.liveEntriesRef.current).toBe(h.processor.getState().liveEntries);
    expect(h.setSessions).not.toHaveBeenCalled();
  });

  it('preserves epoch, deleted-session, and abort guards across awaited fetchProductSession', async () => {
    installRafHarness();
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });

    const canonical = makeSession({
      activeLeafId: 'e2',
      entries: [makeEntry('e1', null, 'user', 'q'), makeEntry('e2', 'e1', 'assistant', 'a')],
    });

    for (const reason of ['epoch', 'deleted', 'aborted'] as const) {
      const h = createHarness(makeSession({ entries: [] }));
      const ctrl = new AbortController();
      const resyncSpy = vi.spyOn(h.processor, 'resyncFromSnapshot');
      vi.stubGlobal('fetch', vi.fn(async () => {
        if (reason === 'epoch') h.runEpochRef.current += 1;
        if (reason === 'deleted') h.deletedSessionIdsRef.current.add('sess-gap');
        if (reason === 'aborted') ctrl.abort();
        return Response.json({ ok: true, session: canonical }, { status: 200 });
      }));

      await resyncSessionSnapshotOnReplayGap({
        connectionMode: 'server-hub',
        sessionId: 'sess-gap',
        myEpoch: 1,
        runEpochRef: h.runEpochRef,
        deletedSessionIdsRef: h.deletedSessionIdsRef,
        signal: ctrl.signal,
        setSessions: h.setSessions,
        pausePendingDelta: h.processor.pausePendingDelta,
        resyncFromSnapshot: h.processor.resyncFromSnapshot,
      });

      expect(resyncSpy).not.toHaveBeenCalled();
      expect(h.setSessions).not.toHaveBeenCalled();
    }
  });

  it('keeps reconcileDetachedRunDisconnect terminal teardown calling cancelPendingDelta and detaching liveEntriesRef', async () => {
    const raf = installRafHarness();
    const userEntry = makeEntry('u1', null, 'user', 'hello');
    const h = createHarness(makeSession({ activeLeafId: 'u1', entries: [userEntry] }), [userEntry]);
    const cancelSpy = vi.spyOn(h.processor, 'cancelPendingDelta');

    h.processor.handleEvent({
      type: 'text_delta',
      runId: 'run-gap',
      sessionId: 'sess-gap',
      turn: 1,
      delta: 'in-flight',
    });
    expect(raf.pending.size).toBe(1);
    expect(h.liveEntriesRef.current).toBe(h.processor.getState().liveEntries);

    // Server reports run is still active in background -> keepActiveState = true
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: true,
      runs: [{ runId: 'run-gap', sessionId: 'sess-gap', finished: false, startedAt: '2026-12-25T00:00:00.000Z' }],
    })));

    const result = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4390',
      sessionId: 'sess-gap',
      runIds: ['run-gap'],
      myEpoch: 1,
      runEpochRef: h.runEpochRef,
      manualAbortedRef: h.manualAbortedRef,
      deletedSessionIdsRef: h.deletedSessionIdsRef,
      signal: new AbortController().signal,
      sawTerminal: false,
      processor: h.processor,
      streamingRunRef: h.streamingRunRef,
      runAbortRef: { current: new AbortController() },
      setStreamingRun: h.setStreamingRun,
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast: vi.fn(),
    });

    expect(result.keepActiveState).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(raf.pending.size).toBe(0);
    expect(h.liveEntriesRef.current).toEqual([]);
    expect(h.liveEntriesRef.current).not.toBe(h.processor.getState().liveEntries);
  });
});
