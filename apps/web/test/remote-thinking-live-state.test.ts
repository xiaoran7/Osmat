/**
 * Osmat — Regression tests for gating remote AgentHub thinking live shimmer on active turn state.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore, MergedRemoteTranscriptItem } from '../src/state/useAgentHubStore';
import type { OsmatChatUiPrefs } from '../src/state/uiPreferences';

function makeMainStageHub(activeItems: MergedRemoteTranscriptItem[]): AgentHubGlobalStore {
  return {
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    hasPendingOptimisticPrompt: false,
    runners: [{ id: 'r1', deviceName: 'demo-pc', online: true }],
    sessions: [],
    activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true },
    activeItems,
    activePlanSteps: [],
    queue: { items: [], attachments: [], setAttachments: () => {} },
    activePendingApprovals: [],
    activePendingQuestions: [],
    resolvingIds: new Set<string>(),
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt: async () => true,
    sendSessionCommand: async () => true,
    resolveApproval: async () => 'confirmed',
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
  } as unknown as AgentHubGlobalStore;
}

function makeSession(executionState: string): RemoteSessionInfo {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    title: 'Remote Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState,
    controlConnected: true,
    hostGeneration: 'g1',
    online: true,
  };
}

const SHOW_REASONING_PREFS: OsmatChatUiPrefs = {
  showReasoning: true,
  showToolActivity: true,
  mergeAdjacentTools: true,
  showTimestamps: false,
  suggestedReplies: false,
};

describe('remote AgentHub thinking live state gating', () => {
  it('renders static Thought process / 思考过程 without shimmer for unclosed thinking when turn is idle', () => {
    const entries = [
      { type: 'thinking' as const, id: 'th-idle', text: 'Interrupted thought', unclosed: true },
    ];

    const zhDefaultHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, { entries, isEn: false }),
    );
    expect(zhDefaultHtml).toContain('思考过程');
    expect(zhDefaultHtml).toContain('cds-thinking-title');
    expect(zhDefaultHtml).not.toContain('remote-text-shimmer');
    expect(zhDefaultHtml).not.toContain('正在思考');

    const enIdleHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, { entries, isEn: true, isTurnActive: false }),
    );
    expect(enIdleHtml).toContain('Thought process');
    expect(enIdleHtml).toContain('cds-thinking-title');
    expect(enIdleHtml).not.toContain('remote-text-shimmer');
  });

  it('renders remote-text-shimmer for unclosed thinking when turn is active', () => {
    const entries = [
      { type: 'thinking' as const, id: 'th-live', text: 'Streaming thought', unclosed: true },
    ];

    const zhLiveHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, { entries, isEn: false, isTurnActive: true }),
    );
    expect(zhLiveHtml).toContain('remote-text-shimmer');
    expect(zhLiveHtml).toContain('正在思考');

    const enLiveHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, { entries, isEn: true, isTurnActive: true }),
    );
    expect(enLiveHtml).toContain('remote-text-shimmer');
    expect(enLiveHtml).toContain('Thinking');
  });

  it('emits live unclosed activity entry for non-leading <thinking> only on final assistant item when streaming', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'completed' },
      { id: 'a1', kind: 'assistant', text: 'Prefix\n<thinking>Streaming non-leading thought' },
    ];

    const streamingBlocks = buildTurnRenderBlocks(items, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: true,
    });
    const activity = streamingBlocks.find((b) => b.kind === 'activity');
    expect(activity?.kind).toBe('activity');
    if (activity?.kind === 'activity') {
      const thinking = activity.entries.find((e) => e.type === 'thinking');
      expect(thinking).toEqual({
        type: 'thinking',
        id: 'th:a1',
        text: 'Streaming non-leading thought',
        unclosed: true,
      });
    }

    const settledBlocks = buildTurnRenderBlocks(items, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: false,
    });
    const settledActivity = settledBlocks.find((b) => b.kind === 'activity');
    expect(settledActivity?.kind).toBe('activity');
    if (settledActivity?.kind === 'activity') {
      const thinking = settledActivity.entries.find((e) => e.type === 'thinking');
      expect(thinking?.type === 'thinking' && thinking.unclosed).toBe(false);
    }

    // Earlier assistant items in the same streaming turn must stay non-live.
    const multiItems: MergedRemoteTranscriptItem[] = [
      { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'completed' },
      { id: 'a1', kind: 'assistant', text: 'Step 1\n<thinking>Earlier unclosed thought' },
      { id: 'a2', kind: 'assistant', text: 'Step 2 final answer' },
    ];
    const multiBlocks = buildTurnRenderBlocks(multiItems, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: true,
    });
    const multiActivity = multiBlocks.find((b) => b.kind === 'activity');
    expect(multiActivity?.kind).toBe('activity');
    if (multiActivity?.kind === 'activity') {
      const thinking = multiActivity.entries.find((e) => e.type === 'thinking');
      expect(thinking?.type === 'thinking' && thinking.unclosed).toBe(false);
    }
  });

  it('drops thinking shimmer in AgentHubMainStage when executionState transitions from running to idle or waiting', () => {
    const activeItems: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Investigate the bug' },
      { id: 'a1', kind: 'assistant', text: '<thinking>Checking remote logs...' },
    ];
    const hub = makeMainStageHub(activeItems);

    const renderStage = (executionState: string, locale: 'zh' | 'en' = 'zh') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(AgentHubMainStage, {
            agentHub: hub,
            session: makeSession(executionState),
            isMobile: false,
            chatPrefs: SHOW_REASONING_PREFS,
          }),
        ),
      );

    const runningHtml = renderStage('running', 'zh');
    expect(runningHtml).toContain('remote-text-shimmer');
    expect(runningHtml).toContain('正在思考');

    const idleHtml = renderStage('idle', 'zh');
    expect(idleHtml).toContain('思考过程');
    expect(idleHtml).toContain('cds-thinking-title');
    expect(idleHtml).not.toContain('remote-text-shimmer');

    const waitingHtml = renderStage('awaiting_permission', 'en');
    expect(waitingHtml).toContain('Thought process');
    expect(waitingHtml).toContain('cds-thinking-title');
    expect(waitingHtml).not.toContain('remote-text-shimmer');

    // End-to-end: non-leading unclosed <thinking> after a tool streams live on tail turn,
    // settles when idle, and never shimmers on earlier turns.
    const multiTurnItems: MergedRemoteTranscriptItem[] = [
      { id: 'u0', kind: 'user', text: 'Earlier turn' },
      { id: 'a0', kind: 'assistant', text: '<thinking>Interrupted earlier thought' },
      { id: 'u1', kind: 'user', text: 'Current turn' },
      { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'completed' },
      { id: 'a1', kind: 'assistant', text: 'Working...\n<thinking>Tail non-leading thought' },
    ];
    const multiHub = makeMainStageHub(multiTurnItems);
    const renderMulti = (executionState: string) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(AgentHubMainStage, {
            agentHub: multiHub,
            session: makeSession(executionState),
            isMobile: false,
            chatPrefs: SHOW_REASONING_PREFS,
          }),
        ),
      );

    const multiRunning = renderMulti('running');
    expect(multiRunning).toContain('思考过程');
    expect(multiRunning).not.toContain('正在思考'); // tail thought is collapsed inside tool group until expanded
    const multiIdle = renderMulti('idle');
    expect(multiIdle).not.toContain('remote-text-shimmer');
  });

  it('keeps non-tail unclosed thinking entries static within an active streaming turn', () => {
    // 1) [unclosed thinking, tool] in the same activity_group -> thinking is followed by a tool, so unclosed normalizes to false.
    const thinkingThenTool: MergedRemoteTranscriptItem[] = [
      { id: 'a1', kind: 'assistant', text: '<thinking>Plan before tool' },
      { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'running' },
    ];
    const blocksAfterTool = buildTurnRenderBlocks(thinkingThenTool, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: true,
    });
    const actAfterTool = blocksAfterTool.find((b) => b.kind === 'activity');
    expect(actAfterTool?.kind).toBe('activity');
    if (actAfterTool?.kind === 'activity') {
      const thinking = actAfterTool.entries.find((e) => e.type === 'thinking');
      expect(thinking?.type === 'thinking' && thinking.unclosed).toBe(false);
    }

    // 2) [unclosed thinking A, assistant reply, unclosed thinking B] -> only tail thinking B stays unclosed: true.
    const multiPhaseTurn: MergedRemoteTranscriptItem[] = [
      { id: 'a1', kind: 'assistant', text: '<thinking>Earlier thought A' },
      { id: 'a2', kind: 'assistant', text: 'Intermediate reply' },
      { id: 'a3', kind: 'assistant', text: '<thinking>Tail thought B' },
    ];
    const multiPhaseBlocks = buildTurnRenderBlocks(multiPhaseTurn, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: true,
    });
    const activityBlocks = multiPhaseBlocks.filter((b) => b.kind === 'activity');
    expect(activityBlocks).toHaveLength(2);
    expect(activityBlocks[0]?.entries[0]?.type === 'thinking' && activityBlocks[0].entries[0].unclosed).toBe(false);
    expect(activityBlocks[1]?.entries[0]?.type === 'thinking' && activityBlocks[1].entries[0].unclosed).toBe(true);

    // 3) [unclosed thinking A, system notice, unclosed thinking B] -> pre-system thinking A stays false, tail B stays true.
    const systemSplitTurn: MergedRemoteTranscriptItem[] = [
      { id: 'a1', kind: 'assistant', text: '<thinking>Before system' },
      { id: 's1', kind: 'system', text: 'Notice', status: 'completed' },
      { id: 'a2', kind: 'assistant', text: '<thinking>After system tail' },
    ];
    const systemSplitBlocks = buildTurnRenderBlocks(systemSplitTurn, {
      mergeAdjacentTools: true,
      showReasoning: true,
      showToolActivity: true,
      isStreaming: true,
    });
    const sysActivities = systemSplitBlocks.filter((b) => b.kind === 'activity');
    expect(sysActivities).toHaveLength(2);
    expect(sysActivities[0]?.entries[0]?.type === 'thinking' && sysActivities[0].entries[0].unclosed).toBe(false);
    expect(sysActivities[1]?.entries[0]?.type === 'thinking' && sysActivities[1].entries[0].unclosed).toBe(true);

    // 4) AgentHubActivityGroup directly given [unclosed thinking, tool] with isTurnActive=true must not shimmer.
    const directGroupHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [
          { type: 'thinking', id: 'th-1', text: 'Pre-tool thought', unclosed: true },
          { type: 'tool', item: { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'running' } },
        ],
        isEn: false,
        defaultExpanded: true,
        isTurnActive: true,
      }),
    );
    expect(directGroupHtml).toContain('思考过程');
    expect(directGroupHtml).not.toContain('remote-text-shimmer');
    expect(directGroupHtml).not.toContain('正在思考');

    // 5) AgentHubMainStage active running turn: earlier unclosed thinking stays static while only tail thinking shimmers.
    const activeMultiPhaseItems: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Run multi-step task' },
      { id: 'a1', kind: 'assistant', text: '<thinking>Earlier step thought' },
      { id: 'a2', kind: 'assistant', text: 'Intermediate update' },
      { id: 'a3', kind: 'assistant', text: '<thinking>Current tail thought' },
    ];
    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: makeMainStageHub(activeMultiPhaseItems),
          session: makeSession('running'),
          isMobile: false,
          chatPrefs: SHOW_REASONING_PREFS,
        }),
      ),
    );
    expect(
      stageHtml.match(/class="cds-thinking-toggle"[^>]*><span class="cds-thinking-title">思考过程<\/span>/g)?.length ?? 0,
    ).toBe(1);
    expect(
      stageHtml.match(/class="cds-thinking-toggle"[^>]*><span class="remote-text-shimmer">正在思考<\/span>/g)?.length ?? 0,
    ).toBe(1);

    // 6) Active running turn where unclosed thinking is followed by a system notice and reply -> zero thinking shimmers.
    const settledBeforeReplyItems: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Run task' },
      { id: 'a1', kind: 'assistant', text: '<thinking>Earlier thought' },
      { id: 's1', kind: 'system', text: 'System notice', status: 'completed' },
      { id: 'a2', kind: 'assistant', text: 'Final answer in progress' },
    ];
    const noShimmerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: makeMainStageHub(settledBeforeReplyItems),
          session: makeSession('running'),
          isMobile: false,
          chatPrefs: SHOW_REASONING_PREFS,
        }),
      ),
    );
    expect(
      noShimmerHtml.match(/class="cds-thinking-toggle"[^>]*><span class="cds-thinking-title">思考过程<\/span>/g)?.length ?? 0,
    ).toBe(1);
    expect(
      noShimmerHtml.match(/class="cds-thinking-toggle"[^>]*><span class="remote-text-shimmer">正在思考<\/span>/g)?.length ?? 0,
    ).toBe(0);
  });
});
