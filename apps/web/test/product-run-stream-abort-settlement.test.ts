import type { PersistentChatSession } from '@osmat/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import type { ActiveStreamingRun } from '../src/types/product';

/**
 * Regression tests for settling running `activeTools` on `run_error` (aborted & non-aborted)
 * in `createRunStreamEventProcessor`.
 * Author: Tanner
 */

function makeProcessorHarness(sessionId = 'sess-ui-abort') {
  const session: PersistentChatSession = {
    sessionId,
    title: 'UI Abort Settlement',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    entries: [],
    todos: [],
  };

  let streamingRun: ActiveStreamingRun | null = {
    runId: 'run-1',
    sessionId,
    thinkingText: '',
    assistantText: '',
    activeTools: [],
    todos: [],
    startedAt: Date.now(),
  };

  const streamingRunRef = { current: streamingRun };
  const setStreamingRun = vi.fn((next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
    streamingRun = typeof next === 'function' ? next(streamingRun) : next;
  });
  const setLastRunAborted = vi.fn();
  const manualAbortedRef = { current: false };

  const processor = createRunStreamEventProcessor(
    {
      runEpochRef: { current: 1 },
      deletedSessionIdsRef: { current: new Set<string>() },
      sessionsRef: { current: [session] },
      streamingRunRef,
      liveEntriesRef: { current: [] },
      manualAbortedRef,
      setStreamingRun,
      setSessions: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setPendingApprovals: vi.fn(),
      setLastRunAborted,
      pushToast: vi.fn(),
    },
    {
      sid: sessionId,
      myEpoch: 1,
      initialRunId: 'run-1',
      initialMode: 'pi-sovereign',
      initialModel: 'anthropic/claude-opus-4-6',
      initialEntries: [],
    },
  );

  return { processor, streamingRunRef, setStreamingRun, setLastRunAborted, manualAbortedRef };
}

describe('createProductRunStreamProcessor run_error tool settlement', () => {
  it('settles remaining running activeTools to failed on aborted run_error without altering finished tools', () => {
    const { processor, streamingRunRef, setLastRunAborted, manualAbortedRef } = makeProcessorHarness('sess-aborted');

    processor.handleEvent({
      type: 'run_start',
      runId: 'run-1',
      sessionId: 'sess-aborted',
      modelId: 'anthropic/claude-opus-4-6',
      resolvedMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      timestamp: '2026-12-25T00:00:00.000Z',
    });
    processor.handleEvent({
      type: 'tool_start',
      sessionId: 'sess-aborted',
      turn: 1,
      toolCallId: 'tc_done',
      toolName: 'read_file',
      input: { path: 'README.md' },
    });
    processor.handleEvent({
      type: 'tool_end',
      sessionId: 'sess-aborted',
      turn: 1,
      toolCallId: 'tc_done',
      toolName: 'read_file',
      status: 'completed',
      isError: false,
      outputPreview: 'ok',
      durationMs: 3,
    });
    processor.handleEvent({
      type: 'tool_start',
      sessionId: 'sess-aborted',
      turn: 1,
      toolCallId: 'tc_running',
      toolName: 'exec_shell',
      input: { command: 'sleep 10' },
    });

    expect(streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed' }),
      expect.objectContaining({ id: 'tc_running', status: 'running' }),
    ]);

    processor.handleEvent({
      type: 'run_error',
      sessionId: 'sess-aborted',
      turn: 1,
      message: '已停止当前生成',
      aborted: true,
    });

    expect(manualAbortedRef.current).toBe(true);
    expect(setLastRunAborted).toHaveBeenCalledWith(true);
    expect(streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_done', status: 'completed' }),
      expect.objectContaining({ id: 'tc_running', status: 'failed' }),
    ]);
  });

  it('settles remaining running activeTools to failed on non-aborted run_error (e.g. session supersede)', () => {
    const { processor, streamingRunRef } = makeProcessorHarness('sess-superseded');

    processor.handleEvent({
      type: 'tool_start',
      sessionId: 'sess-superseded',
      turn: 1,
      toolCallId: 'tc_superseded',
      toolName: 'delegate_subagent',
      input: { task: 'inspect' },
    });
    processor.handleEvent({
      type: 'run_error',
      sessionId: 'sess-superseded',
      turn: 1,
      message: 'Run terminated because a newer run started.',
    });

    expect(streamingRunRef.current?.activeTools).toEqual([
      expect.objectContaining({ id: 'tc_superseded', status: 'failed' }),
    ]);
  });
});
