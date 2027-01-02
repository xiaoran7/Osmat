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
import { reconcileReplyAnchor } from '../src/state/productRunReconciliation';
import { readHistoryStart, readMessageAnchor, readScrollPosition, resetScrollPositionMemory, saveScrollPosition } from '../src/utils/experienceContinuity';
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

function invokeResync(
  h: ReturnType<typeof createHarness>,
  signal: AbortSignal,
  extra: Partial<Parameters<typeof resyncSessionSnapshotOnReplayGap>[0]> = {},
) {
  return resyncSessionSnapshotOnReplayGap({
    connectionMode: 'server-hub',
    sessionId: 'sess-gap',
    myEpoch: 1,
    runEpochRef: h.runEpochRef,
    deletedSessionIdsRef: h.deletedSessionIdsRef,
    signal,
    setSessions: h.setSessions,
    pausePendingDelta: h.processor.pausePendingDelta,
    resyncFromSnapshot: h.processor.resyncFromSnapshot,
    ...extra,
  });
}

afterEach(() => {
  resetScrollPositionMemory();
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
        await invokeResync(h, ctrl.signal);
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
    const scope = 'local:sess-gap';
    const anchor = { id: 'run-gap', offset: -1200, blockIndex: 28, blockOffset: -4 };
    saveScrollPosition(scope, 4500, 19, anchor);
    h.processor.finalizeTail();
    const afterTail = h.getSessions().find((s) => s.sessionId === 'sess-gap')!;
    const finalAssistant = afterTail.entries.find((e) => e.id === 'run-gap_assistant');
    expect(finalAssistant?.parentId).toBe('tc_2');
    expect(finalAssistant?.content).toBe('fresh answer');
    expect(finalAssistant?.thinking).toBe('fresh thinking');
    const { liveEntries } = h.processor.getState();
    expect(readMessageAnchor(scope)).toEqual({ ...anchor, id: 'run-gap_assistant' });
    reconcileReplyAnchor(liveEntries, canonicalSession);
    expect(readMessageAnchor(scope)?.id).toBe('run-gap_assistant');
    const persisted = makeEntry('saved', 'tc_2', 'assistant', 'fresh answer');
    reconcileReplyAnchor(liveEntries, makeSession({ activeLeafId: 'saved', entries: [persisted] }));
    expect(readMessageAnchor(scope)).toEqual({ ...anchor, id: 'saved' });
    expect(readScrollPosition(scope)).toBe(4500);
    expect(readHistoryStart(scope)).toBe(19);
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

  it('fails closed on raw HTTP 304 null snapshot response without detaching liveEntriesRef', async () => {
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

    await expect(invokeResync(h, new AbortController().signal))
      .rejects.toThrow('canonical session snapshot unavailable');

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

      await invokeResync(h, ctrl.signal);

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

  it('resumes assistantSegmentSeq from canonical snapshot across consecutive replay_gap resyncs without dropping flushed segments', () => {
    installRafHarness();
    const h = createHarness(makeSession({ entries: [] }));

    const canonical1 = makeSession({
      activeLeafId: 'run-gap_assistant_t2',
      entries: [
        makeEntry('run-gap_assistant_t1', null, 'assistant', 'Step 1'),
        makeEntry('run-gap_assistant_t2', 'run-gap_assistant_t1', 'assistant', 'Step 2'),
      ],
    });
    h.processor.resyncFromSnapshot(canonical1);

    h.processor.handleEvent({ type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 3, delta: 'Step 3' });
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 3,
      toolCallId: 'tc_2', toolName: 'exec_shell', input: { command: 'echo hi' },
    });

    expect(h.liveEntriesRef.current.map((e) => ({ id: e.id, parentId: e.parentId, content: e.content }))).toEqual([
      { id: 'run-gap_assistant_t3', parentId: 'run-gap_assistant_t2', content: 'Step 3' },
      { id: 'tc_2', parentId: 'run-gap_assistant_t3', content: undefined },
    ]);

    const canonical2 = makeSession({
      activeLeafId: 'run-gap_assistant_t4',
      entries: [
        ...canonical1.entries,
        makeEntry('run-gap_assistant_t3', 'run-gap_assistant_t2', 'assistant', 'Step 3'),
        makeEntry('tc_2', 'run-gap_assistant_t3', 'tool_call', '', { toolCallId: 'tc_2', toolName: 'exec_shell', toolStatus: 'completed' }),
        makeEntry('tc_2_res', 'tc_2', 'tool_result', 'hi', { toolCallId: 'tc_2', toolName: 'exec_shell', toolStatus: 'completed', isError: false }),
        makeEntry('run-gap_assistant_t4', 'tc_2_res', 'assistant', 'Step 4'),
      ],
    });
    h.processor.resyncFromSnapshot(canonical2);
    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_2', status: 'completed', summary: 'hi' }),
    ]);

    h.processor.handleEvent({ type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 5, delta: 'Step 5' });
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 5,
      toolCallId: 'tc_3', toolName: 'read_file', input: { path: 'README.md' },
    });

    expect(h.liveEntriesRef.current.map((e) => ({ id: e.id, parentId: e.parentId }))).toEqual([
      { id: 'run-gap_assistant_t5', parentId: 'run-gap_assistant_t4' },
      { id: 'tc_3', parentId: 'run-gap_assistant_t5' },
    ]);
  });

  it('preserves activeLeafId anchor on branched sessions where activeLeafId differs from canonical.entries.at(-1)', () => {
    installRafHarness();
    const h = createHarness(makeSession({ entries: [] }));

    const branchedCanonical = makeSession({
      activeLeafId: 'run-gap_assistant_t1',
      entries: [
        makeEntry('u1', null, 'user', 'branch A prompt'),
        makeEntry('run-gap_assistant_t1', 'u1', 'assistant', 'branch A step 1'),
        makeEntry('u2_other', 'u1', 'user', 'branch B prompt'),
        makeEntry('a2_other', 'u2_other', 'assistant', 'branch B reply (tail of array)'),
      ],
    });
    h.processor.resyncFromSnapshot(branchedCanonical);

    h.processor.handleEvent({ type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 2, delta: 'branch A step 2' });
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 2,
      toolCallId: 'tc_branch_a', toolName: 'read_file', input: { path: 'src/index.ts' },
    });

    expect(h.liveEntriesRef.current.map((e) => ({ id: e.id, parentId: e.parentId }))).toEqual([
      { id: 'run-gap_assistant_t2', parentId: 'run-gap_assistant_t1' },
      { id: 'tc_branch_a', parentId: 'run-gap_assistant_t2' },
    ]);
  });

  it('keeps still-running tools active across replay_gap, reconciles failed tool_call and todos, and settles on later tool_end', () => {
    installRafHarness();
    const h = createHarness(makeSession({ entries: [] }));
    const longOutput = `${'ok-'.repeat(50)}TAIL`;

    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_done', toolName: 'read_file', input: { path: 'a.ts' },
    });
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_failed', toolName: 'edit_file', input: { path: 'b.ts' },
    });
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_running', toolName: 'exec_shell', input: { command: 'npm run build' },
    });
    h.processor.handleEvent({
      type: 'tool_output_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_running', delta: 'compiling...\n',
    });

    const canonical = makeSession({
      activeLeafId: 'tc_running',
      todos: [{ id: 'todo-1', title: 'Run lint', status: 'in_progress' }],
      entries: [
        makeEntry('tc_done', null, 'tool_call', '', { toolCallId: 'tc_done', toolName: 'read_file', toolStatus: 'completed' }),
        makeEntry('tc_done_res', 'tc_done', 'tool_result', longOutput, { toolCallId: 'tc_done', toolName: 'read_file', isError: false }),
        makeEntry('tc_failed', 'tc_done_res', 'tool_call', '', { toolCallId: 'tc_failed', toolName: 'edit_file', toolStatus: 'failed' }),
        makeEntry('tc_running', 'tc_failed', 'tool_call', '', { toolCallId: 'tc_running', toolName: 'exec_shell', toolStatus: 'running' }),
      ],
    });

    h.processor.pausePendingDelta();
    h.processor.resyncFromSnapshot(canonical);

    expect(getStreamingDeltaSnapshot()).toEqual({
      runId: 'run-gap',
      sessionId: 'sess-gap',
      thinkingText: '',
      assistantText: '',
    });
    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed', summary: longOutput.slice(0, 120) }),
      expect.objectContaining({ id: 'tc_failed', status: 'failed' }),
      expect.objectContaining({ id: 'tc_running', status: 'running' }),
    ]);
    expect(h.streamingRunRef.current?.todos).toEqual([{ id: 'todo-1', title: 'Run lint', status: 'in_progress' }]);
    expect(h.processor.getState().accTodos).toEqual([{ id: 'todo-1', title: 'Run lint', status: 'in_progress' }]);

    h.processor.handleEvent({
      type: 'tool_end', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_running', toolName: 'exec_shell', status: 'completed',
      isError: false, outputPreview: 'build succeeded', durationMs: 420,
    });

    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed', summary: longOutput.slice(0, 120) }),
      expect.objectContaining({ id: 'tc_failed', status: 'failed' }),
      expect.objectContaining({ id: 'tc_running', status: 'completed', summary: 'build succeeded' }),
    ]);
    expect(h.liveEntriesRef.current.at(-1)).toMatchObject({
      id: 'tc_running_res',
      parentId: 'tc_running',
      toolStatus: 'completed',
    });
  });

  it('ignores direct resyncFromSnapshot calls when epoch is stale or session is deleted', () => {
    installRafHarness();
    const h = createHarness(makeSession({ entries: [] }));
    h.processor.handleEvent({
      type: 'tool_start', runId: 'run-gap', sessionId: 'sess-gap', turn: 1,
      toolCallId: 'tc_guard', toolName: 'exec_shell', input: { command: 'sleep 1' },
    });
    const canonical = makeSession({
      activeLeafId: 'tc_guard_res',
      entries: [
        makeEntry('tc_guard_res', null, 'tool_result', 'done', {
          toolCallId: 'tc_guard', toolName: 'exec_shell', toolStatus: 'completed', isError: false,
        }),
      ],
    });

    h.runEpochRef.current = 2;
    h.processor.resyncFromSnapshot(canonical);
    expect(h.streamingRunRef.current?.activeTools[0]?.status).toBe('running');

    h.runEpochRef.current = 1;
    h.deletedSessionIdsRef.current.add('sess-gap');
    h.processor.resyncFromSnapshot(canonical);
    expect(h.streamingRunRef.current?.activeTools[0]?.status).toBe('running');
  });

  it('fails closed on null or empty snapshot during HTTP 410 replay_gap without advancing cursor or corrupting deltas', async () => {
    for (const mode of ['null', 'empty'] as const) {
      installRafHarness();
      setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });

      const userEntry = makeEntry('u1', null, 'user', 'diagnose');
      const h = createHarness(makeSession({ activeLeafId: 'u1', entries: [userEntry] }), [userEntry]);
      let streamCalls = 0;
      const seenSeqs: number[] = [];

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/v1/sessions/sess-gap')) {
          return mode === 'null'
            ? Response.json({ ok: false, error: 'upstream_down' }, { status: 500 })
            : Response.json({ ok: true, session: makeSession({ entries: [] }) }, { status: 200 });
        }
        streamCalls += 1;
        if (streamCalls === 1) {
          return makeSseResponse([
            sseFrame(1, 'text_delta', {
              type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 1, delta: 'stale pre-gap ',
            }),
          ]);
        }
        if (streamCalls === 2) {
          return Response.json(
            { ok: false, error: 'replay_gap', resyncRequired: true, runId: 'run-gap', latestSeq: 500 },
            { status: 410 },
          );
        }
        return makeSseResponse([
          sseFrame(501, 'text_delta', {
            type: 'text_delta', runId: 'run-gap', sessionId: 'sess-gap', turn: 2, delta: 'post-gap splice',
          }),
        ]);
      }));

      const ctrl = new AbortController();
      const attached = await attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-gap/events?after=0',
        sessionId: 'sess-gap',
        modelId: 'gpt-5.4',
        signal: ctrl.signal,
        onEventId: (seq) => seenSeqs.push(seq),
        onReplayGap: () => invokeResync(h, ctrl.signal, {
          baseUrl: 'http://127.0.0.1:4390',
          runIds: ['run-gap'],
        }),
        onEvent: (ev) => h.processor.handleEvent(ev),
      });

      expect(attached).toBe(false);
      expect(streamCalls).toBe(2);
      expect(seenSeqs).toEqual([1]);
      expect(h.setSessions).not.toHaveBeenCalled();
      expect(h.streamingRunRef.current?.assistantText).toBe('');
    }
  });

  it('reconciles pending approvals (upsert, fence, clear, and non-fatal probe failure) after valid replay_gap resync', async () => {
    installRafHarness();
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });
    const canonical = makeSession({
      activeLeafId: 'e1',
      entries: [makeEntry('e1', null, 'user', 'run command')],
    });
    const pendingApproval = {
      approvalId: 'apr-1',
      toolCallId: 'tc-1',
      toolName: 'exec_shell',
      reason: 'Need confirmation',
      risk: 'high',
      code: 'SHELL_EXEC',
    };

    const runCase = async (activeResponder: (snapshotRef: { current: { issued: number; settled: Map<string, number> } }) => Response) => {
      const h = createHarness(makeSession({ entries: [] }));
      const approvalSnapshotRef = { current: { issued: 0, settled: new Map<string, number>() } };
      const upsertApproval = vi.fn();
      const clearRunApproval = vi.fn();
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/v1/sessions/sess-gap')) return Response.json({ ok: true, session: canonical }, { status: 200 });
        return activeResponder(approvalSnapshotRef);
      }));
      await invokeResync(h, new AbortController().signal, {
        baseUrl: 'http://127.0.0.1:4390',
        runIds: ['run-gap'],
        approvalSnapshotRef,
        upsertApproval,
        clearRunApproval,
      });
      return { h, upsertApproval, clearRunApproval };
    };

    const upserted = await runCase(() =>
      Response.json({ ok: true, runs: [{ runId: 'run-gap', sessionId: 'sess-gap', finished: false, pendingApproval }] }),
    );
    expect(upserted.upsertApproval).toHaveBeenCalledWith(expect.objectContaining({
      id: 'apr-1', approvalId: 'apr-1', runId: 'run-gap', sessionId: 'sess-gap', toolName: 'exec_shell',
    }));
    expect(upserted.clearRunApproval).not.toHaveBeenCalled();

    const fenced = await runCase((ref) => {
      ref.current.settled.set('sess-gap', ref.current.issued + 1);
      return Response.json({ ok: true, runs: [{ runId: 'run-gap', sessionId: 'sess-gap', finished: false, pendingApproval }] });
    });
    expect(fenced.upsertApproval).not.toHaveBeenCalled();
    expect(fenced.clearRunApproval).not.toHaveBeenCalled();

    const cleared = await runCase(() =>
      Response.json({ ok: true, runs: [{ runId: 'run-gap', sessionId: 'sess-gap', finished: false }] }),
    );
    expect(cleared.upsertApproval).not.toHaveBeenCalled();
    expect(cleared.clearRunApproval).toHaveBeenCalledWith(['run-gap', 'run-gap'], 'sess-gap');

    const probeError = await runCase(() => Response.json({ ok: false }, { status: 503 }));
    expect(probeError.h.setSessions).toHaveBeenCalledTimes(1);
    expect(probeError.upsertApproval).not.toHaveBeenCalled();
    expect(probeError.clearRunApproval).not.toHaveBeenCalled();
  });
});
