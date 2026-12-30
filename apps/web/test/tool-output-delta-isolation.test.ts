/**
 * Regression tests for client-side `tool_output_delta` ephemeral store isolation (`ephemeralStores.ts`,
 * `productRunStreamProcessor.ts`, `productRunActions.ts`, `TimelineMessageActions.tsx`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersistentChatSession, ProductHostCapabilities } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { buildLiveToolSnapshots } from '../src/components/TimelineMessageActions';
import {
  getStreamingDeltaSnapshot,
  setStreamingDeltaSnapshot,
  subscribeStreamingDelta,
  type StreamingDeltaSnapshot,
} from '../src/state/ephemeralStores';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import type { NormalizedRunStreamEvent } from '../src/state/productSseClient';
import type { ActiveStreamingRun, ProductSettingsState } from '../src/types/product';

const streamProductRunMock = vi.fn();

vi.mock('../src/state/productSseClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productSseClient')>();
  return {
    ...actual,
    streamProductRun: (...args: unknown[]) => streamProductRunMock(...args),
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    fetchProductSession: vi.fn(async () => null),
    persistLocalSessionTurn: vi.fn(() => null),
  };
});

function createTestDeps(sessionId: string) {
  const session: PersistentChatSession = {
    sessionId,
    title: 'Shell Stream Session',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    entries: [],
    todos: [],
  };

  let streamingRun: ActiveStreamingRun | null = null;
  const setStreamingRun = vi.fn((next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
    streamingRun = typeof next === 'function' ? next(streamingRun) : next;
  });
  const streamingRunRef = { current: null as ActiveStreamingRun | null };
  const sessionsRef = { current: [session] };
  const activeSessionIdRef = { current: sessionId };
  const queuedBySessionRef = { current: {} };
  const runAbortRef = { current: null as AbortController | null };
  const manualAbortedRef = { current: false };
  const startingRunRef = { current: false };
  const runEpochRef = { current: 0 };
  const activeRunSettledRef = { current: null as Promise<void> | null };
  const deletedSessionIdsRef = { current: new Set<string>() };
  const sendPromptRef = { current: vi.fn(async () => true) };

  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: {} as ProductSettingsState,
    hostCapabilities: {} as ProductHostCapabilities,
    models: [],
    selectedWorkspacePath: '/tmp/ws',
    selectedAgentId: 'osmat',
    strengthProfile: 'strong-pi',
    selectedModelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    effortLevel: 'medium',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    setPendingApprovals: vi.fn(),
    setActivePageState: vi.fn(),
    setSessions: vi.fn(),
    setStreamingRun,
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
    queuedBySessionRef,
    runAbortRef,
    manualAbortedRef,
    startingRunRef,
    runEpochRef,
    activeRunSettledRef,
    deletedSessionIdsRef,
    sendPromptRef,
  };

  let captured!: ReturnType<typeof useProductRunActions>;
  function HookHarness() {
    captured = useProductRunActions(deps);
    return null;
  }
  renderToStaticMarkup(createElement(HookHarness));

  return {
    actions: captured,
    setStreamingRun,
    streamingRunRef,
    getStreamingRun: () => streamingRun,
  };
}

describe('tool_output_delta ephemeral store isolation', () => {
  const prevWin = (globalThis as Record<string, unknown>).window;

  afterEach(() => {
    setStreamingDeltaSnapshot(null);
    streamProductRunMock.mockReset();
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  });

  it('skips identical toolSummaries snapshots via shallow equality and notifies on changes', () => {
    const snapshots: Array<StreamingDeltaSnapshot | null> = [];
    const unsub = subscribeStreamingDelta(() => snapshots.push(getStreamingDeltaSnapshot()));
    try {
      setStreamingDeltaSnapshot({ runId: 'r1', sessionId: 's1', thinkingText: '', assistantText: '' });
      setStreamingDeltaSnapshot({ runId: 'r1', sessionId: 's1', thinkingText: '', assistantText: '', toolSummaries: {} });
      expect(snapshots).toHaveLength(1); // undefined and {} are shallow-equal

      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: '',
        assistantText: '',
        toolSummaries: { tc_1: 'Compiling module 1' },
      });
      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: '',
        assistantText: '',
        toolSummaries: { tc_1: 'Compiling module 1' },
      });
      expect(snapshots).toHaveLength(2); // identical map content skipped

      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: '',
        assistantText: '',
        toolSummaries: { tc_1: 'Compiling module 2' },
      });
      expect(snapshots).toHaveLength(3);
      expect(snapshots[2]?.toolSummaries).toEqual({ tc_1: 'Compiling module 2' });
    } finally {
      unsub();
    }
  });

  it('handles 100 rapid tool_output_delta events with 0 setStreamingRun calls and at most 1 ephemeral update per frame', async () => {
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
    };
    const flushOneAnimationFrame = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(performance.now());
    };

    const { actions, setStreamingRun, getStreamingRun } = createTestDeps('sess_shell_1');
    const deltaHits: Array<StreamingDeltaSnapshot | null> = [];
    const unsub = subscribeStreamingDelta(() => deltaHits.push(getStreamingDeltaSnapshot()));

    const longPreview = `Final summary: ${'Z'.repeat(160)}`;

    streamProductRunMock.mockImplementationOnce(async ({ onEvent }: { onEvent: (ev: NormalizedRunStreamEvent) => void }) => {
      onEvent({
        type: 'run_start',
        runId: 'run_shell_1',
        sessionId: 'sess_shell_1',
        resolvedMode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
      } as NormalizedRunStreamEvent);
      // Verify effectiveRunId switch updated ephemeral delta snapshot immediately on run_start
      expect(getStreamingDeltaSnapshot()?.runId).toBe('run_shell_1');

      onEvent({
        type: 'tool_start',
        sessionId: 'sess_shell_1',
        turn: 1,
        toolCallId: 'tc_shell',
        toolName: 'exec_shell',
        input: { command: 'npm test' },
      });
      onEvent({
        type: 'tool_start',
        sessionId: 'sess_shell_1',
        turn: 1,
        toolCallId: 'tc_other',
        toolName: 'exec_shell',
        input: { command: 'npm run build' },
      });

      setStreamingRun.mockClear();
      deltaHits.length = 0;

      // Fire 100 rapid tool_output_delta chunks within a single animation frame
      for (let i = 1; i <= 100; i += 1) {
        onEvent({
          type: 'tool_output_delta',
          sessionId: 'sess_shell_1',
          turn: 1,
          toolCallId: 'tc_shell',
          toolName: 'exec_shell',
          stream: 'stdout',
          delta: `step ${i - 1}\nstep ${i}\n`,
        });
      }
      onEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_shell_1',
        turn: 1,
        toolCallId: 'tc_other',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'building bundle...\n',
      });

      // Zero top-level store updates and zero notifications before the animation frame ticks
      expect(setStreamingRun).toHaveBeenCalledTimes(0);
      expect(deltaHits).toHaveLength(0);

      // Tick one animation frame -> exactly 1 ephemeral store notification with latest lines
      flushOneAnimationFrame();
      expect(setStreamingRun).toHaveBeenCalledTimes(0);
      expect(deltaHits).toHaveLength(1);
      expect(getStreamingDeltaSnapshot()?.toolSummaries).toEqual({
        tc_shell: 'step 100',
        tc_other: 'building bundle...',
      });
      // Original activeTools entry in streamingRun was NOT mutated
      const runningTool = getStreamingRun()?.activeTools.find((t) => t.id === 'tc_shell');
      expect(runningTool?.summary).toBe('npm test');

      // tool_end removes tc_shell from ephemeral toolSummaries while keeping tc_other,
      // and writes outputPreview.slice(0, 120) to activeTools
      onEvent({
        type: 'tool_end',
        sessionId: 'sess_shell_1',
        turn: 1,
        toolCallId: 'tc_shell',
        toolName: 'exec_shell',
        status: 'completed',
        isError: false,
        outputPreview: longPreview,
        durationMs: 42,
      });

      expect(getStreamingDeltaSnapshot()?.toolSummaries).toEqual({
        tc_other: 'building bundle...',
      });
      const finishedTool = getStreamingRun()?.activeTools.find((t) => t.id === 'tc_shell');
      expect(finishedTool?.status).toBe('completed');
      expect(finishedTool?.summary).toBe(longPreview.slice(0, 120));

      // run_done clears remaining ephemeral toolSummaries
      onEvent({
        type: 'run_done',
        sessionId: 'sess_shell_1',
        turnsExecuted: 1,
        resolvedModel: 'anthropic/claude-opus-4-6',
        finalText: 'All tests passed.',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      } as NormalizedRunStreamEvent);
      expect(getStreamingDeltaSnapshot()?.toolSummaries).toBeUndefined();
    });

    try {
      await actions.sendPrompt('run tests', 'sess_shell_1');
      // After run settles, snapshot is cleared to null
      expect(getStreamingDeltaSnapshot()).toBeNull();
    } finally {
      unsub();
    }
  });

  it('keeps live output separate from the running command and shows outputPreview after tool_end', () => {
    const runningTools: ActiveStreamingRun['activeTools'] = [
      { id: 'tc_1', name: 'exec_shell', status: 'running', summary: 'npm test' },
    ];
    const liveItems = buildLiveToolSnapshots(runningTools, true, { tc_1: 'PASS apps/server/test/coalescing.test.ts' });
    expect(liveItems[0]?.command).toBe('npm test');
    expect(liveItems[0]?.output).toBe('PASS apps/server/test/coalescing.test.ts');
    // Original activeTools array is untouched
    expect(runningTools[0]?.summary).toBe('npm test');

    const liveHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(LiveTurnProgress, {
          items: liveItems,
          activeTurnKey: 'run_1',
          startedAtMs: Date.now(),
          isTurnExecuting: true,
        }),
      }),
    );
    expect(liveHtml).toContain('remote-live-progress');
    expect(liveHtml).toContain('data-activity="test"');
    expect(liveHtml).toContain('Running tests');

    const finalPreview = `Done: ${'Y'.repeat(150)}`.slice(0, 120);
    const completedTools: ActiveStreamingRun['activeTools'] = [
      { id: 'tc_1', name: 'exec_shell', status: 'completed', summary: finalPreview },
    ];
    // Even if a stale entry existed in toolSummaries, completed tools always use their final outputPreview
    const completedItems = buildLiveToolSnapshots(completedTools, true, { tc_1: 'stale live line' });
    expect(completedItems[0]?.command).toBe(finalPreview);
    expect(completedItems[0]?.output).toBeUndefined();
  });

  it('resets ephemeral toolSummaries on run_error', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
    };
    const flushOneAnimationFrame = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(performance.now());
    };

    const { actions } = createTestDeps('sess_err_1');
    streamProductRunMock.mockImplementationOnce(async ({ onEvent }: { onEvent: (ev: NormalizedRunStreamEvent) => void }) => {
      onEvent({
        type: 'run_start',
        runId: 'run_err_1',
        sessionId: 'sess_err_1',
        resolvedMode: 'pi-sovereign',
        modelId: 'anthropic/claude-opus-4-6',
      } as NormalizedRunStreamEvent);
      onEvent({
        type: 'tool_start',
        sessionId: 'sess_err_1',
        turn: 1,
        toolCallId: 'tc_err',
        toolName: 'exec_shell',
        input: { command: 'false' },
      });
      onEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_err_1',
        turn: 1,
        toolCallId: 'tc_err',
        toolName: 'exec_shell',
        stream: 'stderr',
        delta: 'fatal error line\n',
      });
      flushOneAnimationFrame();
      expect(getStreamingDeltaSnapshot()?.toolSummaries).toEqual({ tc_err: 'fatal error line' });

      onEvent({
        type: 'run_error',
        sessionId: 'sess_err_1',
        turn: 1,
        message: 'command failed',
      });
      expect(getStreamingDeltaSnapshot()?.toolSummaries).toBeUndefined();
    });

    await actions.sendPrompt('run failing cmd', 'sess_err_1');
    expect(getStreamingDeltaSnapshot()).toBeNull();
  });
});
