/**
 * Regression tests for in-place canonical snapshot reconciliation on HTTP 410 `replay_gap`.
 * Covers settling completed/failed tools, preserving still-running tools until later `tool_end`,
 * preventing duplicate `accText` concatenation, consecutive `replay_gap` resyncs, and epoch/abort guards.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStreamingDeltaSnapshot, setStreamingDeltaSnapshot } from '../src/state/ephemeralStores';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { resyncSessionSnapshotOnReplayGap } from '../src/state/productRunDisconnectReconciler';
import { getSessionActiveBranchEntries } from '../src/state/productSessionTree';
import { runAttachActiveRunLoop } from '../src/state/productSseReplayRecovery';
import type { NormalizedRunStreamEvent } from '../src/state/productSseClient';
import type { ActiveStreamingRun } from '../src/types/product';

const fetchProductSessionMock = vi.fn<
  (sessionId: string, signal?: AbortSignal) => Promise<PersistentChatSession | null>
>();

vi.mock('../src/state/productApiClient', () => ({
  fetchProductSession: (sessionId: string, signal?: AbortSignal) => fetchProductSessionMock(sessionId, signal),
  sortSessionsList: (sessions: PersistentChatSession[]) => sessions,
}));

function makeSession(
  sessionId: string,
  entries: SessionTreeEntry[] = [],
  todos: PersistentChatSession['todos'] = [],
  activeLeafId?: string | null,
): PersistentChatSession {
  return {
    sessionId,
    title: 'Replay Gap Test',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    entries,
    todos,
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
  };
}

function makeHarness(sessionId: string, runId: string) {
  let sessions: PersistentChatSession[] = [makeSession(sessionId)];
  const sessionsRef = { current: sessions };
  const setSessions = vi.fn((next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
    sessions = typeof next === 'function' ? next(sessions) : next;
    sessionsRef.current = sessions;
  });

  let streamingRun: ActiveStreamingRun | null = {
    runId,
    sessionId,
    startedAtMs: Date.now(),
    thinkingText: '',
    assistantText: '',
    activeTools: [],
    todos: [],
  };
  const streamingRunRef = { current: streamingRun };
  const setStreamingRun = vi.fn((next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
    streamingRun = typeof next === 'function' ? next(streamingRun) : next;
    streamingRunRef.current = streamingRun;
  });

  const runEpochRef = { current: 1 };
  const deletedSessionIdsRef = { current: new Set<string>() };
  const liveEntriesRef = { current: [] as SessionTreeEntry[] };

  const processor = createRunStreamEventProcessor(
    {
      runEpochRef,
      deletedSessionIdsRef,
      sessionsRef,
      streamingRunRef,
      liveEntriesRef,
      manualAbortedRef: { current: false },
      setSessions,
      setStreamingRun,
      setLastRunAborted: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setPendingApprovals: vi.fn(),
      pushToast: vi.fn(),
    },
    {
      sid: sessionId,
      myEpoch: 1,
      initialRunId: runId,
      initialMode: 'pi-sovereign',
      initialModel: 'anthropic/claude-opus-4-6',
      initialEntries: [],
    },
  );

  return {
    processor,
    getSessions: () => sessions,
    sessionsRef,
    setSessions,
    streamingRunRef,
    setStreamingRun,
    runEpochRef,
    deletedSessionIdsRef,
    liveEntriesRef,
  };
}

describe('HTTP 410 replay_gap canonical snapshot reconciliation', () => {
  const cancelAnimationFrameMock = vi.fn();
  let nextRafId = 1;
  const requestAnimationFrameMock = vi.fn(() => nextRafId++);
  const origWindow = (globalThis as Record<string, unknown>).window;

  beforeEach(() => {
    nextRafId = 1;
    cancelAnimationFrameMock.mockReset();
    requestAnimationFrameMock.mockClear();
    fetchProductSessionMock.mockReset();
    setStreamingDeltaSnapshot(null);
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: requestAnimationFrameMock,
      cancelAnimationFrame: cancelAnimationFrameMock,
    };
  });

  afterEach(() => {
    setStreamingDeltaSnapshot(null);
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  });

  it('settles completed tools and clears stale accText/accThinking on HTTP 410 replay_gap', async () => {
    const sid = 'sess-gap-1';
    const runId = 'run-gap-1';
    const h = makeHarness(sid, runId);
    const longOutput = `${'ok-'.repeat(50)}TAIL`;

    const canonicalAfterGap = makeSession(
      sid,
      [
        {
          id: `${runId}_user`,
          parentId: null,
          timestamp: '2026-12-25T00:00:00.000Z',
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: 'Run tests and lint',
        },
        {
          id: 'tc_1',
          parentId: `${runId}_user`,
          timestamp: '2026-12-25T00:00:01.000Z',
          kind: 'tool_call',
          harnessMode: 'pi-sovereign',
          toolCallId: 'tc_1',
          toolName: 'exec_shell',
          toolInput: { command: 'npm test' },
          toolStatus: 'completed',
        },
        {
          id: 'tc_1_res',
          parentId: 'tc_1',
          timestamp: '2026-12-25T00:00:02.000Z',
          kind: 'tool_result',
          harnessMode: 'pi-sovereign',
          toolCallId: 'tc_1',
          toolName: 'exec_shell',
          toolStatus: 'completed',
          isError: false,
          content: longOutput,
        },
        {
          id: `${runId}_assistant_t1`,
          parentId: 'tc_1_res',
          timestamp: '2026-12-25T00:00:03.000Z',
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          modelId: 'anthropic/claude-opus-4-6',
          content: 'Tests passed. Starting lint.',
        },
      ],
      [{ id: 'todo-1', title: 'Run lint', status: 'in_progress' }],
    );
    fetchProductSessionMock.mockResolvedValueOnce(canonicalAfterGap);

    const ac = new AbortController();
    let fetchCount = 0;

    const reachedTerminal = await runAttachActiveRunLoop<NormalizedRunStreamEvent>({
      eventsUrl: `/v1/runs/${runId}/events?after=0`,
      sessionId: sid,
      modelId: 'anthropic/claude-opus-4-6',
      signal: ac.signal,
      defaultIdleTimeoutMs: 5000,
      buildRequestInit: () => ({}),
      fetchWithTimeout: async () => {
        fetchCount += 1;
        if (fetchCount === 1) return new Response('', { status: 200 });
        if (fetchCount === 2) {
          return new Response(
            JSON.stringify({
              error: 'replay_gap',
              resyncRequired: true,
              runId,
              latestSeq: 20,
              oldestRetainedSeq: 12,
            }),
            { status: 410, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('', { status: 200 });
      },
      onReplayGap: () => resyncSessionSnapshotOnReplayGap({
        connectionMode: 'server-hub',
        sessionId: sid,
        myEpoch: 1,
        runEpochRef: h.runEpochRef,
        deletedSessionIdsRef: h.deletedSessionIdsRef,
        signal: ac.signal,
        setSessions: h.setSessions,
        cancelPendingDelta: h.processor.cancelPendingDelta,
        reconcileSnapshot: h.processor.reconcileCanonicalSnapshot,
      }),
      consumeSse: async (_res, _sid, _model, emit, _idle, onEventId) => {
        if (fetchCount === 1) {
          emit({
            type: 'tool_start',
            runId,
            sessionId: sid,
            turn: 1,
            toolCallId: 'tc_1',
            toolName: 'exec_shell',
            input: { command: 'npm test' },
          });
          onEventId?.(1);
          emit({
            type: 'tool_output_delta',
            runId,
            sessionId: sid,
            turn: 1,
            toolCallId: 'tc_1',
            toolName: 'exec_shell',
            delta: 'running suite...\n',
          });
          onEventId?.(2);
          emit({
            type: 'thinking_delta',
            runId,
            sessionId: sid,
            turn: 1,
            delta: 'Checking test output...',
          });
          emit({
            type: 'text_delta',
            runId,
            sessionId: sid,
            turn: 1,
            delta: 'Tests passed. ',
          });
          onEventId?.(3);
          return;
        }
        // Post-replay_gap stream resumes from seq 20
        emit({
          type: 'text_delta',
          runId,
          sessionId: sid,
          turn: 2,
          delta: 'Lint finished!',
        });
        onEventId?.(21);
        emit({
          type: 'run_done',
          runId,
          sessionId: sid,
          turnsExecuted: 2,
          resolvedModel: 'anthropic/claude-opus-4-6',
          finalText: 'Lint finished!',
          usage: { inputTokens: 10, outputTokens: 5 },
        });
        onEventId?.(22);
      },
      onEvent: (ev) => h.processor.handleEvent(ev),
    });

    expect(reachedTerminal).toBe(true);
    expect(fetchProductSessionMock).toHaveBeenCalledTimes(1);

    const stuckRunningTools = (h.streamingRunRef.current?.activeTools ?? []).filter((t) => t.status === 'running');
    expect(stuckRunningTools).toHaveLength(0);
    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({
        id: 'tc_1',
        status: 'completed',
        summary: longOutput.slice(0, 120),
      }),
    ]);
    expect(h.streamingRunRef.current?.todos).toEqual([{ id: 'todo-1', title: 'Run lint', status: 'in_progress' }]);

    h.processor.finalizeTail();
    const entries = h.getSessions()[0]!.entries;
    const lastAssistant = entries.filter((e) => e.kind === 'assistant').at(-1);
    expect(lastAssistant?.content).toBe('Lint finished!');
    expect(lastAssistant?.parentId).toBe(`${runId}_assistant_t1`);
    expect(lastAssistant?.thinking).toBeUndefined();
  });

  it('keeps still-running tools active across replay_gap and settles them on later tool_end', () => {
    const sid = 'sess-gap-running';
    const runId = 'run-gap-running';
    const h = makeHarness(sid, runId);

    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_done',
      toolName: 'read_file',
      input: { path: 'a.ts' },
    });
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_failed',
      toolName: 'edit_file',
      input: { path: 'b.ts' },
    });
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_running',
      toolName: 'exec_shell',
      input: { command: 'npm run build' },
    });
    h.processor.handleEvent({
      type: 'tool_output_delta',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_running',
      toolName: 'exec_shell',
      delta: 'compiling...\n',
    });

    const canonical = makeSession(sid, [
      {
        id: 'tc_done',
        parentId: null,
        timestamp: '2026-12-25T00:00:01.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_done',
        toolName: 'read_file',
        toolStatus: 'completed',
      },
      {
        id: 'tc_done_res',
        parentId: 'tc_done',
        timestamp: '2026-12-25T00:00:02.000Z',
        kind: 'tool_result',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_done',
        toolName: 'read_file',
        isError: false,
        content: 'file contents ok',
      },
      {
        id: 'tc_failed',
        parentId: 'tc_done_res',
        timestamp: '2026-12-25T00:00:03.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_failed',
        toolName: 'edit_file',
        toolStatus: 'failed',
      },
      {
        id: 'tc_running',
        parentId: 'tc_failed',
        timestamp: '2026-12-25T00:00:04.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_running',
        toolName: 'exec_shell',
        toolStatus: 'running',
      },
    ]);

    h.processor.cancelPendingDelta();
    expect(h.liveEntriesRef.current).toEqual([]);
    h.processor.reconcileCanonicalSnapshot(canonical);

    expect(h.liveEntriesRef.current).toBe(h.processor.getState().liveEntries);
    expect(h.liveEntriesRef.current).toHaveLength(0);
    expect(getStreamingDeltaSnapshot()).toEqual({
      runId,
      sessionId: sid,
      thinkingText: '',
      assistantText: '',
    });
    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed', summary: 'file contents ok' }),
      expect.objectContaining({ id: 'tc_failed', status: 'failed' }),
      expect.objectContaining({ id: 'tc_running', status: 'running' }),
    ]);

    h.processor.handleEvent({
      type: 'tool_end',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_running',
      toolName: 'exec_shell',
      status: 'completed',
      isError: false,
      outputPreview: 'build succeeded',
      durationMs: 420,
    });

    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed', summary: 'file contents ok' }),
      expect.objectContaining({ id: 'tc_failed', status: 'failed' }),
      expect.objectContaining({ id: 'tc_running', status: 'completed', summary: 'build succeeded' }),
    ]);
    expect(h.processor.getState().liveEntries.at(-1)).toMatchObject({
      id: 'tc_running_res',
      parentId: 'tc_running',
      toolStatus: 'completed',
    });
  });

  it('handles consecutive replay_gap resyncs without duplicate entries or assistant segment ID collisions', () => {
    const sid = 'sess-gap-consec';
    const runId = 'run-consec';
    const h = makeHarness(sid, runId);

    const canonical1 = makeSession(sid, [
      {
        id: `${runId}_assistant_t1`,
        parentId: null,
        timestamp: '2026-12-25T00:00:01.000Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Step 1',
      },
      {
        id: `${runId}_assistant_t2`,
        parentId: `${runId}_assistant_t1`,
        timestamp: '2026-12-25T00:00:02.000Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Step 2',
      },
    ]);

    h.processor.cancelPendingDelta();
    h.processor.reconcileCanonicalSnapshot(canonical1);

    h.processor.handleEvent({ type: 'text_delta', runId, sessionId: sid, turn: 3, delta: 'Step 3' });
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 3,
      toolCallId: 'tc_2',
      toolName: 'exec_shell',
      input: { command: 'echo hi' },
    });

    const afterFirstGapEntries = h.processor.getState().liveEntries;
    expect(afterFirstGapEntries.map((e) => ({ id: e.id, parentId: e.parentId }))).toEqual([
      { id: `${runId}_assistant_t3`, parentId: `${runId}_assistant_t2` },
      { id: 'tc_2', parentId: `${runId}_assistant_t3` },
    ]);

    const canonical2 = makeSession(sid, [
      ...canonical1.entries,
      {
        id: `${runId}_assistant_t3`,
        parentId: `${runId}_assistant_t2`,
        timestamp: '2026-12-25T00:00:03.000Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Step 3',
      },
      {
        id: 'tc_2',
        parentId: `${runId}_assistant_t3`,
        timestamp: '2026-12-25T00:00:04.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_2',
        toolName: 'exec_shell',
        toolStatus: 'completed',
      },
      {
        id: 'tc_2_res',
        parentId: 'tc_2',
        timestamp: '2026-12-25T00:00:05.000Z',
        kind: 'tool_result',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_2',
        toolName: 'exec_shell',
        toolStatus: 'completed',
        isError: false,
        content: 'hi',
      },
      {
        id: `${runId}_assistant_t4`,
        parentId: 'tc_2_res',
        timestamp: '2026-12-25T00:00:06.000Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Step 4',
      },
    ]);

    h.processor.cancelPendingDelta();
    h.processor.reconcileCanonicalSnapshot(canonical2);

    expect(h.streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_2', status: 'completed', summary: 'hi' }),
    ]);

    // Re-emitting an already-known tool_call id must not duplicate in liveEntries
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 5,
      toolCallId: 'tc_2',
      toolName: 'exec_shell',
      input: { command: 'echo hi' },
    });
    h.processor.handleEvent({ type: 'text_delta', runId, sessionId: sid, turn: 5, delta: 'Step 5' });
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 5,
      toolCallId: 'tc_3',
      toolName: 'read_file',
      input: { path: 'README.md' },
    });

    const finalEntries = h.processor.getState().liveEntries;
    expect(finalEntries.map((e) => ({ id: e.id, parentId: e.parentId }))).toEqual([
      { id: `${runId}_assistant_t5`, parentId: `${runId}_assistant_t4` },
      { id: 'tc_3', parentId: `${runId}_assistant_t5` },
    ]);
  });

  it('anchors post-gap tool_result, assistant segments, and tool_call to canonical.activeLeafId when branched tree tail is another branch', async () => {
    const sid = 'sess-gap-branched';
    const runId = 'run-branched';
    const h = makeHarness(sid, runId);

    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_active',
      toolName: 'exec_shell',
      input: { command: 'npm test' },
    });

    // Full session tree returned by fetchProductSession:
    // Branch A (active): u1 -> run-branched_assistant_t1 -> tc_active (activeLeafId)
    // Branch B (sibling appended later in entries[]): u1 -> branch_b_user -> branch_b_assistant (entries.at(-1))
    const canonicalBranched = makeSession(
      sid,
      [
        {
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-25T00:00:00.000Z',
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: 'Branch root',
        },
        {
          id: `${runId}_assistant_t1`,
          parentId: 'u1',
          timestamp: '2026-12-25T00:00:01.000Z',
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: 'Working on active branch',
        },
        {
          id: 'tc_active',
          parentId: `${runId}_assistant_t1`,
          timestamp: '2026-12-25T00:00:02.000Z',
          kind: 'tool_call',
          harnessMode: 'pi-sovereign',
          toolCallId: 'tc_active',
          toolName: 'exec_shell',
          toolStatus: 'running',
        },
        {
          id: 'branch_b_user',
          parentId: 'u1',
          timestamp: '2026-12-25T00:00:03.000Z',
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: 'Alternate branch prompt',
        },
        {
          id: 'branch_b_assistant',
          parentId: 'branch_b_user',
          timestamp: '2026-12-25T00:00:04.000Z',
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: 'Alternate branch reply',
        },
      ],
      [],
      'tc_active',
    );
    expect(canonicalBranched.entries.at(-1)?.id).toBe('branch_b_assistant');
    expect(canonicalBranched.activeLeafId).toBe('tc_active');

    fetchProductSessionMock.mockResolvedValueOnce(canonicalBranched);
    await resyncSessionSnapshotOnReplayGap({
      connectionMode: 'server-hub',
      sessionId: sid,
      myEpoch: 1,
      runEpochRef: h.runEpochRef,
      deletedSessionIdsRef: h.deletedSessionIdsRef,
      signal: new AbortController().signal,
      setSessions: h.setSessions,
      cancelPendingDelta: h.processor.cancelPendingDelta,
      reconcileSnapshot: h.processor.reconcileCanonicalSnapshot,
    });

    // Post-gap events must attach to activeLeafId ('tc_active') and preserve segment seq (t2), never 'branch_b_assistant'
    h.processor.handleEvent({
      type: 'tool_end',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_active',
      toolName: 'exec_shell',
      status: 'completed',
      isError: false,
      outputPreview: 'all green',
      durationMs: 120,
    });
    h.processor.handleEvent({ type: 'text_delta', runId, sessionId: sid, turn: 2, delta: 'Next step' });
    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 2,
      toolCallId: 'tc_next',
      toolName: 'read_file',
      input: { path: 'src/index.ts' },
    });
    h.processor.handleEvent({
      type: 'tool_end',
      runId,
      sessionId: sid,
      turn: 2,
      toolCallId: 'tc_next',
      toolName: 'read_file',
      status: 'completed',
      isError: false,
      outputPreview: 'export {}',
      durationMs: 15,
    });
    h.processor.handleEvent({ type: 'text_delta', runId, sessionId: sid, turn: 3, delta: 'Done on active branch' });
    h.processor.handleEvent({
      type: 'run_done',
      runId,
      sessionId: sid,
      turnsExecuted: 3,
      resolvedModel: 'anthropic/claude-opus-4-6',
      finalText: 'Done on active branch',
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    h.processor.finalizeTail();

    const session = h.getSessions()[0]!;
    const live = h.processor.getState().liveEntries;
    expect(live.map((e) => ({ id: e.id, parentId: e.parentId }))).toEqual([
      { id: 'tc_active_res', parentId: 'tc_active' },
      { id: `${runId}_assistant_t2`, parentId: 'tc_active_res' },
      { id: 'tc_next', parentId: `${runId}_assistant_t2` },
      { id: 'tc_next_res', parentId: 'tc_next' },
      { id: `${runId}_assistant`, parentId: 'tc_next_res' },
    ]);

    const activeBranchIds = getSessionActiveBranchEntries(session.entries, session.activeLeafId).map((e) => e.id);
    expect(activeBranchIds).toEqual([
      'u1',
      `${runId}_assistant_t1`,
      'tc_active',
      'tc_active_res',
      `${runId}_assistant_t2`,
      'tc_next',
      'tc_next_res',
      `${runId}_assistant`,
    ]);
    expect(activeBranchIds).not.toContain('branch_b_user');
    expect(activeBranchIds).not.toContain('branch_b_assistant');
  });

  it('ignores reconciliation when epoch is stale, session is deleted, or fetch returns null', async () => {
    const sid = 'sess-gap-guard';
    const runId = 'run-gap-guard';
    const h = makeHarness(sid, runId);

    h.processor.handleEvent({
      type: 'tool_start',
      runId,
      sessionId: sid,
      turn: 1,
      toolCallId: 'tc_guard',
      toolName: 'exec_shell',
      input: { command: 'sleep 1' },
    });

    const canonical = makeSession(sid, [
      {
        id: 'tc_guard_res',
        parentId: null,
        timestamp: '2026-12-25T00:00:01.000Z',
        kind: 'tool_result',
        harnessMode: 'pi-sovereign',
        toolCallId: 'tc_guard',
        toolName: 'exec_shell',
        toolStatus: 'completed',
        isError: false,
        content: 'done',
      },
    ]);

    // Stale epoch blocks direct reconciliation
    h.runEpochRef.current = 2;
    h.processor.reconcileCanonicalSnapshot(canonical);
    expect(h.streamingRunRef.current?.activeTools[0]?.status).toBe('running');

    // Deleted session blocks direct reconciliation
    h.runEpochRef.current = 1;
    h.deletedSessionIdsRef.current.add(sid);
    h.processor.reconcileCanonicalSnapshot(canonical);
    expect(h.streamingRunRef.current?.activeTools[0]?.status).toBe('running');

    // Null canonical from fetchProductSession does not invoke reconcileSnapshot
    h.deletedSessionIdsRef.current.clear();
    fetchProductSessionMock.mockResolvedValueOnce(null);
    const reconcileSpy = vi.fn();
    const cancelSpy = vi.fn();
    await resyncSessionSnapshotOnReplayGap({
      connectionMode: 'server-hub',
      sessionId: sid,
      myEpoch: 1,
      runEpochRef: h.runEpochRef,
      deletedSessionIdsRef: h.deletedSessionIdsRef,
      signal: new AbortController().signal,
      setSessions: h.setSessions,
      cancelPendingDelta: cancelSpy,
      reconcileSnapshot: reconcileSpy,
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).not.toHaveBeenCalled();
  });
});
