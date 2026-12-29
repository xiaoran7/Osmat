/**
 * Regression tests for:
 * 1. Live SSE-to-cold-reload `ComposerContextRing` parity across `fold_outputs` and full compaction (`firstKeptEntryId`).
 * 2. `server-hub` post-`run_error` reconciliation without phantom duplicate branches (both canonical `userEntryId` and older-gateway structural fallback).
 * 3. Clearing stale provider usage on `branchParentId` (including `null`) and `truncateBeforeEntryId` reruns.
 * Author: Tanner
 */
import type {
  CompactionPayload,
  ContextEditPayload,
  PersistentChatSession,
  SessionTreeEntry,
} from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import {
  clearSessionRunUsage,
  getSessionRunUsage,
  recordSessionRunUsage,
} from '../src/state/ephemeralStores';
import { useProductRunActions } from '../src/state/productRunActions';
import { reconcileServerHubPostRunSession } from '../src/state/productRunReconciliation';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import {
  DEFAULT_PRODUCT_SETTINGS,
  normalizeIncomingFrame,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { ActiveStreamingRun, ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

function makeStore(session: PersistentChatSession): OsmatProductStore {
  return {
    activeSession: session,
    streamingRun: null,
    quotes: [],
    models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', contextWindow: 200_000 }],
    selectedModelId: 'anthropic/claude-opus-4-6',
    skills: [],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
    compiledPrompt: {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 1200, stablePrefixHash: 'h1',
      cachePrefixPreserved: true, compiledAt: '2026-12-25T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    },
    settings: { startInstruction: '', defaultModelId: 'anthropic/claude-opus-4-6' },
    clearQuotes: () => {},
    removeQuote: () => {},
  } as unknown as OsmatProductStore;
}

function makeSession(sessionId: string, entries: SessionTreeEntry[], activeLeafId?: string | null): PersistentChatSession {
  return {
    sessionId,
    title: 'Reconciliation Test',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    entries,
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
    todos: [],
  };
}

function makeStreamHarness(session: PersistentChatSession, optimisticUser: SessionTreeEntry) {
  let sessions: PersistentChatSession[] = [{ ...session, entries: [...session.entries, optimisticUser], activeLeafId: optimisticUser.id }];
  let streamingRun: ActiveStreamingRun | null = {
    runId: 'run_client_1',
    sessionId: session.sessionId,
    startedAtMs: Date.now(),
    thinkingText: '',
    assistantText: '',
    submittedEntryId: optimisticUser.id,
    activeTools: [],
    todos: [],
  };
  const sessionsRef = { current: sessions };
  const streamingRunRef = { current: streamingRun };
  const setSessions = vi.fn((u: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
    sessions = typeof u === 'function' ? u(sessions) : u;
    sessionsRef.current = sessions;
  });
  const setStreamingRun = vi.fn((u: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
    streamingRun = typeof u === 'function' ? u(streamingRun) : u;
    streamingRunRef.current = streamingRun;
  });

  const processor = createRunStreamEventProcessor(
    {
      runEpochRef: { current: 1 },
      deletedSessionIdsRef: { current: new Set<string>() },
      sessionsRef,
      streamingRunRef,
      liveEntriesRef: { current: [] },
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
      sid: session.sessionId,
      initialRunId: 'run_client_1',
      myEpoch: 1,
      initialModel: 'anthropic/claude-opus-4-6',
      initialMode: 'pi-sovereign',
      initialEntries: [optimisticUser],
    },
  );

  const feedFrame = (eventName: string, raw: Record<string, unknown>) => {
    const emitted: NormalizedRunStreamEvent[] = [];
    normalizeIncomingFrame(eventName, raw, session.sessionId, 'anthropic/claude-opus-4-6', (ev) => emitted.push(ev));
    for (const ev of emitted) processor.handleEvent(ev);
  };

  return { processor, feedFrame, getSession: () => sessions[0]!, getStreamingRun: () => streamingRunRef.current };
}

describe('SSE canonical entry ID propagation, error reconciliation & branch usage clearing', () => {
  const touchedSessions = new Set<string>();
  const track = (sid: string) => {
    touchedSessions.add(sid);
    return sid;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const sid of touchedSessions) clearSessionRunUsage(sid);
    touchedSessions.clear();
  });

  it('maintains identical ComposerContextRing breakdown across live SSE fold_outputs and cold reload', () => {
    const sid = 'sess-c1-fold';
    const optimisticUser: SessionTreeEntry = {
      id: 'run_client_1_user',
      parentId: null,
      timestamp: '2026-12-25T00:00:00.000Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Read the big log and fold old outputs.',
    };
    const harness = makeStreamHarness(makeSession(sid, [], null), optimisticUser);

    harness.feedFrame('run_start', {
      type: 'run_start',
      runId: 'run_srv_1',
      sessionId: sid,
      userEntryId: 'sess-c1-r1-e01',
      modelId: 'anthropic/claude-opus-4-6',
      resolvedMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      timestamp: '2026-12-25T00:00:00.000Z',
    });

    // Optimistic user entry is re-keyed to canonical ID in session & streamingRun
    expect(harness.getSession().entries.map((e) => e.id)).toEqual(['sess-c1-r1-e01']);
    expect(harness.getSession().activeLeafId).toBe('sess-c1-r1-e01');
    expect(harness.getStreamingRun()?.submittedEntryId).toBe('sess-c1-r1-e01');
    expect(harness.processor.getState().adoptedUserEntryId).toBe('sess-c1-r1-e01');

    harness.feedFrame('tool_start', {
      type: 'tool_start',
      sessionId: sid,
      turn: 1,
      entryId: 'sess-c1-r1-e04',
      toolCallId: 'call_big_1',
      toolName: 'read_file',
      input: { path: 'logs/big.txt' },
    });
    harness.feedFrame('tool_end', {
      type: 'tool_end',
      sessionId: sid,
      turn: 1,
      entryId: 'sess-c1-r1-e05',
      tokenEstimate: 8000,
      toolCallId: 'call_big_1',
      toolName: 'read_file',
      status: 'completed',
      isError: false,
      outputPreview: 'X'.repeat(600),
      durationMs: 12,
    });

    const foldedSummary = '[Folded by context_checkpoint: large log output]';
    const foldEdit: ContextEditPayload = {
      targetEntryId: 'sess-c1-r1-e05',
      action: 'fold',
      foldedSummary,
      savedTokens: 7900,
    };
    const foldCompaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Inspect logs',
      constraints: [],
      done: [],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: ['logs/big.txt'],
      modifiedFiles: [],
      tokensBefore: 9300,
      tokensAfter: 1400,
      firstKeptEntryId: 'sess-c1-r1-e01',
      foldOnly: true,
    };
    harness.feedFrame('compaction_done', {
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'threshold',
      tokensBefore: 9300,
      tokensAfter: 1400,
      summary: 'Folded large tool output',
      compaction: foldCompaction,
      edits: [foldEdit],
    });

    const liveSession = harness.getSession();
    const coldReloadEntries: SessionTreeEntry[] = [
      { id: 'sess-c1-r1-e01', parentId: null, timestamp: '2026-12-25T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: optimisticUser.content },
      { id: 'sess-c1-r1-e04', parentId: 'sess-c1-r1-e01', timestamp: '2026-12-25T00:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'call_big_1', toolName: 'read_file', toolInput: { path: 'logs/big.txt' } },
      { id: 'sess-c1-r1-e05', parentId: 'sess-c1-r1-e04', timestamp: '2026-12-25T00:00:02.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'call_big_1', toolName: 'read_file', content: 'X'.repeat(32_000), tokenEstimate: 8000 },
      { id: 'sess-c1-r1-e06', parentId: 'sess-c1-r1-e05', timestamp: '2026-12-25T00:00:03.000Z', kind: 'context_edit', harnessMode: 'pi-sovereign', contextEdit: foldEdit, tokenEstimate: 0 },
      { id: 'sess-c1-r1-e07', parentId: 'sess-c1-r1-e06', timestamp: '2026-12-25T00:00:04.000Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Folded large tool output', compaction: foldCompaction },
    ];
    const coldSession = makeSession(sid, coldReloadEntries);

    const liveSummary = computeContextUsageBreakdown(makeStore(liveSession), '');
    const coldSummary = computeContextUsageBreakdown(makeStore(coldSession), '');

    expect(liveSummary.usedTokens).toBe(coldSummary.usedTokens);
    expect(liveSummary.segments.find((s) => s.id === 'tools')?.tokens).toBe(coldSummary.segments.find((s) => s.id === 'tools')?.tokens);
    expect(liveSummary.segments.find((s) => s.id === 'messages')?.tokens).toBe(coldSummary.segments.find((s) => s.id === 'messages')?.tokens);
  });

  it('maintains identical ComposerContextRing breakdown across live SSE full compaction (firstKeptEntryId) and cold reload', () => {
    const sid = 'sess-c1-full';
    const optimisticUser: SessionTreeEntry = {
      id: 'run_client_1_user',
      parentId: null,
      timestamp: '2026-12-25T00:00:00.000Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Analyze huge file.',
    };
    const harness = makeStreamHarness(makeSession(sid, [], null), optimisticUser);

    harness.feedFrame('run_start', {
      type: 'run_start',
      runId: 'run_srv_2',
      sessionId: sid,
      userEntryId: 'sess-c1-r2-e01',
      modelId: 'anthropic/claude-opus-4-6',
      resolvedMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      timestamp: '2026-12-25T00:00:00.000Z',
    });
    harness.feedFrame('tool_start', {
      type: 'tool_start',
      sessionId: sid,
      turn: 1,
      entryId: 'sess-c1-r2-e04',
      toolCallId: 'call_kept_1',
      toolName: 'read_file',
      input: { path: 'src/big.ts' },
    });
    harness.feedFrame('tool_end', {
      type: 'tool_end',
      sessionId: sid,
      turn: 1,
      entryId: 'sess-c1-r2-e05',
      tokenEstimate: 8000,
      toolCallId: 'call_kept_1',
      toolName: 'read_file',
      status: 'completed',
      isError: false,
      outputPreview: 'Y'.repeat(600),
      durationMs: 18,
    });

    const fullCompaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Analyze huge file',
      constraints: [],
      done: ['Read src/big.ts'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: ['src/big.ts'],
      modifiedFiles: [],
      tokensBefore: 18_000,
      tokensAfter: 10_500,
      firstKeptEntryId: 'sess-c1-r2-e05',
    };
    harness.feedFrame('compaction_done', {
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'threshold',
      tokensBefore: 18_000,
      tokensAfter: 10_500,
      summary: 'Compacted earlier turns, keeping sess-c1-r2-e05',
      compaction: fullCompaction,
    });

    const liveSession = harness.getSession();
    const coldSession = makeSession(sid, [
      { id: 'sess-c1-r2-e01', parentId: null, timestamp: '2026-12-25T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: optimisticUser.content },
      { id: 'sess-c1-r2-e04', parentId: 'sess-c1-r2-e01', timestamp: '2026-12-25T00:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'call_kept_1', toolName: 'read_file', toolInput: { path: 'src/big.ts' } },
      { id: 'sess-c1-r2-e05', parentId: 'sess-c1-r2-e04', timestamp: '2026-12-25T00:00:02.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'call_kept_1', toolName: 'read_file', content: 'Y'.repeat(32_000), tokenEstimate: 8000 },
      { id: 'sess-c1-r2-e06', parentId: 'sess-c1-r2-e05', timestamp: '2026-12-25T00:00:03.000Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Compacted earlier turns, keeping sess-c1-r2-e05', compaction: fullCompaction },
    ]);

    const liveSummary = computeContextUsageBreakdown(makeStore(liveSession), '');
    const coldSummary = computeContextUsageBreakdown(makeStore(coldSession), '');

    expect(liveSummary.segments.find((s) => s.id === 'tools')?.tokens).toBe(8000);
    expect(coldSummary.segments.find((s) => s.id === 'tools')?.tokens).toBe(8000);
    expect(liveSummary.segments.find((s) => s.id === 'messages')?.tokens).toBe(coldSummary.segments.find((s) => s.id === 'messages')?.tokens);
    expect(liveSummary.usedTokens).toBe(coldSummary.usedTokens);
  });

  it('reconciles server-hub run_error without phantom duplicate branches (canonical ID, older-gateway fallback, and pre-persistence failure)', () => {
    const sid = 'sess-c2-err';
    const userEntry: SessionTreeEntry = {
      id: 'run_client_err_user',
      parentId: null,
      timestamp: '2026-12-25T00:00:00.000Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Read huge log and summarize',
    };
    const canonicalEntries: SessionTreeEntry[] = [
      { id: 'sess-c2-r1-e01', parentId: null, timestamp: '2026-12-25T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Read huge log and summarize', tokenEstimate: 10 },
      { id: 'sess-c2-r1-e04', parentId: 'sess-c2-r1-e01', timestamp: '2026-12-25T00:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolInput: { path: 'big.log' }, tokenEstimate: 20 },
      { id: 'sess-c2-r1-e05', parentId: 'sess-c2-r1-e04', timestamp: '2026-12-25T00:00:02.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', content: 'Z'.repeat(28_000), tokenEstimate: 7200 },
      { id: 'sess-c2-r1-e06', parentId: 'sess-c2-r1-e05', timestamp: '2026-12-25T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'HTTP 500 upstream error', isError: true, tokenEstimate: 49 },
    ];
    const canonical = makeSession(sid, canonicalEntries, 'sess-c2-r1-e06');
    const liveEntries: SessionTreeEntry[] = [
      userEntry,
      { id: 'run_client_err_assistant', parentId: userEntry.id, timestamp: '2026-12-25T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'HTTP 500 upstream error', isError: true },
    ];

    // 1. Modern gateway with adoptedUserEntryId
    const reconciledModern = reconcileServerHubPostRunSession({
      canonical,
      liveEntries,
      sawRunError: true,
      userEntry,
      adoptedUserEntryId: 'sess-c2-r1-e01',
      preRunEntryIds: new Set(),
    });
    expect(reconciledModern.entries.filter((e) => e.kind === 'user')).toHaveLength(1);
    expect(reconciledModern.activeLeafId).toBe('sess-c2-r1-e06');
    const tail = { ...canonical, entries: canonical.entries.slice(-2) };
    expect(reconcileServerHubPostRunSession({
      canonical: tail, liveEntries, sawRunError: true, userEntry,
      adoptedUserEntryId: 'sess-c2-r1-e01', preRunEntryIds: new Set(),
    })).toBe(tail);
    const modernRing = computeContextUsageBreakdown(makeStore(reconciledModern), '');
    const canonicalRing = computeContextUsageBreakdown(makeStore(canonical), '');
    expect(modernRing.usedTokens).toBe(canonicalRing.usedTokens);

    // 2. Older gateway omitting run_start.userEntryId -> structural fallback matches
    const reconciledLegacy = reconcileServerHubPostRunSession({
      canonical,
      liveEntries,
      sawRunError: true,
      userEntry,
      adoptedUserEntryId: undefined,
      preRunEntryIds: new Set(),
    });
    expect(reconciledLegacy.entries.filter((e) => e.kind === 'user')).toHaveLength(1);
    expect(reconciledLegacy.activeLeafId).toBe('sess-c2-r1-e06');

    // 3. Failure BEFORE server persisted the user entry -> preserves liveEntries so user sees prompt + error
    const emptyCanonical = makeSession(sid, [], null);
    const reconciledPrePersist = reconcileServerHubPostRunSession({
      canonical: emptyCanonical,
      liveEntries,
      sawRunError: true,
      userEntry,
      adoptedUserEntryId: undefined,
      preRunEntryIds: new Set(),
    });
    expect(reconciledPrePersist.entries.map((e) => e.id)).toEqual(['run_client_err_user', 'run_client_err_assistant']);
    expect(reconciledPrePersist.activeLeafId).toBe('run_client_err_assistant');
  });

  it('clears stale provider usage immediately on regenerateFromEntry, editUserEntryAndRerun, and retryLastTurn for both branchParentId and truncateBeforeEntryId', async () => {
    const runScenario = async (mode: ConnectionRuntimeMode, action: 'regenerate' | 'edit' | 'retry') => {
      const sid = track(`sess-c3-${mode}-${action}`);
      const u1: SessionTreeEntry = { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1' };
      const a1: SessionTreeEntry = { id: 'a1', parentId: 'u1', timestamp: '2026-12-25T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' };
      let sessions: PersistentChatSession[] = [makeSession(sid, [u1, a1], 'a1')];
      const sessionsRef = { current: sessions };
      const streamingRunRef = { current: null as ActiveStreamingRun | null };
      const sendPromptRef: { current: (text?: string, targetSid?: string, opts?: Record<string, unknown>) => Promise<boolean> } = {
        current: async () => false,
      };

      recordSessionRunUsage(sid, {
        turnsExecuted: 3,
        usage: { inputTokens: 200_000, outputTokens: 12_000, cacheReadTokens: 120_000, cacheWriteTokens: 0 },
        lastTurnUsage: { inputTokens: 28_000, outputTokens: 1_200, totalInputTokens: 140_000, cacheReadTokens: 112_000, cacheWriteTokens: 0 },
      });
      expect(getSessionRunUsage(sid)).toBeDefined();

      // Stub fetch so server-hub /v1/runs/stream returns an error frame immediately after we check usage
      let usageSeenAtFetch: ReturnType<typeof getSessionRunUsage> = undefined;
      vi.stubGlobal('fetch', vi.fn(async () => {
        usageSeenAtFetch = getSessionRunUsage(sid);
        return new Response(
          `event: run_error\ndata: ${JSON.stringify({ type: 'run_error', sessionId: sid, turn: 0, message: 'stop' })}\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }));

      let actions!: ReturnType<typeof useProductRunActions>;
      renderToStaticMarkup(createElement(function Harness() {
        actions = useProductRunActions({
          connectionMode: mode,
          settings: DEFAULT_PRODUCT_SETTINGS,
          hostCapabilities: { platform: 'browser', workspaceRoot: '' },
          models: [],
          selectedWorkspacePath: '',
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
          pendingApprovals: [],
          setPendingApprovals: vi.fn(),
          setActivePageState: vi.fn(),
          setSessions: (u) => {
            sessions = typeof u === 'function' ? u(sessions) : u;
            sessionsRef.current = sessions;
          },
          setStreamingRun: (u) => {
            streamingRunRef.current = typeof u === 'function' ? u(streamingRunRef.current) : u;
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
          activeSessionIdRef: { current: sid },
          sessionsRef,
          streamingRunRef,
          startingRunRef: { current: false },
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set<string>() },
          sendPromptRef: sendPromptRef as never,
        });
        sendPromptRef.current = actions.sendPrompt as never;
        return null;
      }));

      const ok =
        action === 'regenerate'
          ? await actions.regenerateFromEntry('a1')
          : action === 'edit'
            ? await actions.editUserEntryAndRerun('u1', 'Edited Turn 1')
            : await actions.retryLastTurn();

      expect(ok).toBe(true);
      expect(getSessionRunUsage(sid)).toBeUndefined();
      if (mode === 'server-hub') {
        expect(usageSeenAtFetch).toBeUndefined();
      }
    };

    await runScenario('server-hub', 'regenerate');
    await runScenario('server-hub', 'edit');
    await runScenario('server-hub', 'retry');
    await runScenario('browser-local', 'regenerate');
    await runScenario('browser-local', 'edit');
    await runScenario('browser-local', 'retry');
  });
});
