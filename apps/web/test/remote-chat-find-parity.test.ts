/**
 * Behavioral regression tests for Remote & Mobile In-Chat Find Parity (`remote-chat-find-parity.test.ts`).
 * Verifies unified `hasActiveChat` shortcut gating, Command Palette actions, desktop/mobile header triggers,
 * shared `TimelineFindBar`, remote turn filtering/window expansion, and `<mark>` highlighting in `AgentHubMainStage`.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { KeyboardShortcutsModal } from '../src/components/KeyboardShortcutsModal';
import { FencedCodeBlock, highlightFind } from '../src/components/MarkdownCodeAndBlocks';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { filterShortcutGroups } from '../src/constants/keyboardShortcuts';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { buildRemoteTimelineFindIndex } from '../src/lib/remoteChatFind';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { resolveGlobalShortcutAction } from '../src/utils/globalShortcutGuard';
import {
  countCaseInsensitiveOccurrences,
  resolveMatchAnchorMessageId,
  stepFindMatchIndex,
} from '../src/utils/timelineFindIndex';

function makeRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-sess-1',
    providerSessionId: 'prov-1',
    title: 'Remote Build Investigation',
    agent: 'codex',
    workspacePath: '/repo/osmat',
    online: true,
    controlConnected: true,
    executionState: 'idle',
    lastActivityAtMs: Date.now(),
    ...overrides,
  } as RemoteSessionInfo;
}

function makeProductStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    activeSessionId: null,
    sessions: [],
    checkpoints: [],
    sessionHistory: 'ready',
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    commandPaletteOpen: false,
    checkpointsModalOpen: false,
    settingsOpen: false,
    drawerOpen: false,
    sidebarCollapsed: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'overview',
    skills: [],
    models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai' }],
    settings: {
      upstreamBaseUrl: '',
      defaultModelId: 'gpt-5',
      defaultHarnessMode: 'plan',
      defaultReasoningEffort: 'medium',
      workspacePath: '/repo/osmat',
    },
    hostCapabilities: { platform: 'windows', workspaceRoot: '/repo/osmat', adbDevicesCount: 0 },
    connectionMode: 'hub-local',
    pendingApproval: null,
    pendingApprovals: [],
    setFindInChatOpen: vi.fn(),
    setFindInChatQuery: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    setSettingsOpen: vi.fn(),
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    selectSession: vi.fn(),
    setActivePage: vi.fn(),
    exportSessionMarkdown: vi.fn(),
    refreshBootstrap: vi.fn(),
    setStrengthProfile: vi.fn(),
    toggleSkill: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeAgentHubStore(
  session: RemoteSessionInfo | null,
  activeItems: MergedRemoteTranscriptItem[] = [],
): AgentHubGlobalStore {
  return {
    configured: true,
    loading: false,
    fromCache: false,
    lastSyncedAt: Date.now(),
    browserOnline: true,
    streamState: 'connected',
    runners: session
      ? [{ id: session.runnerId, deviceName: 'Workstation-A', online: true, localDirect: false }]
      : [],
    sessions: session ? [session] : [],
    activeSession: session,
    activeTarget: session ? { runnerId: session.runnerId, hubSessionId: session.hubSessionId } : null,
    activeRunner: session
      ? { id: session.runnerId, deviceName: 'Workstation-A', online: true, localDirect: false }
      : null,
    activeItems,
    activePendingApprovals: [],
    activePendingQuestions: [],
    allPendingApprovals: [],
    allPendingQuestions: [],
    activePlanSteps: [],
    activeNativeCommands: [],
    activeContext: null,
    loadingHistory: false,
    historyFailed: false,
    historyError: '',
    cmdBusy: false,
    controlPhase: 'idle',
    resolvingIds: new Set<string>(),
    queue: { items: [] },
    hasPendingOptimisticPrompt: false,
    launchingKey: null,
    pendingCountForSession: () => 0,
    draftScope: 'default',
    endpointKey: 'ep-1',
    refreshSnapshot: vi.fn(),
    refreshActiveHistory: vi.fn(),
    sendOptimisticPrompt: vi.fn(),
    retryOptimisticPrompt: vi.fn(),
    dismissOptimisticPrompt: vi.fn(),
    answerQuestion: vi.fn(),
    clearRemoteTarget: vi.fn(),
  } as unknown as AgentHubGlobalStore;
}

describe('Remote and mobile in-chat find parity', () => {
  it('allows Ctrl/Cmd+F and lists chat-find in shortcuts modal when hasActiveChat is true', () => {
    const baseCtx = {
      settingsOpen: false,
      commandPaletteOpen: false,
      checkpointsModalOpen: false,
      shortcutsModalOpen: false,
      dovetEnabled: true,
      hasActiveChat: true,
    };
    expect(
      resolveGlobalShortcutAction(
        { key: 'f', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        baseCtx,
        null,
      ),
    ).toBe('toggle-find-in-chat');
    expect(
      resolveGlobalShortcutAction(
        { key: 'f', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
        baseCtx,
        null,
      ),
    ).toBe('toggle-find-in-chat');
    expect(
      resolveGlobalShortcutAction(
        { key: 'f', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        { ...baseCtx, hasActiveChat: false },
        null,
      ),
    ).toBeNull();

    const remoteIds = filterShortcutGroups('', { hasActiveChat: true })
      .flatMap((g) => g.entries)
      .map((e) => e.id);
    expect(remoteIds).toContain('chat-find');

    const modalHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(KeyboardShortcutsModal, {
          open: true,
          onClose: () => {},
          platform: 'other',
          hasActiveChat: true,
        }),
      ),
    );
    expect(modalHtml).toContain('Find in current conversation');
  });

  it('shows act-find in CommandPaletteModal for remote sessions while keeping act-export local-only', () => {
    const store = makeProductStore({ commandPaletteOpen: true });
    const remoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store,
          localChatId: undefined,
          hasActiveChat: true,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(remoteHtml).toContain('Find in current conversation');
    expect(remoteHtml).not.toContain('Export');

    const localHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store,
          localChatId: 'local-1',
          hasActiveChat: true,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(localHtml).toContain('Find in current conversation');
    expect(localHtml).toContain('Export');

    const welcomeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store,
          localChatId: undefined,
          hasActiveChat: false,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(welcomeHtml).not.toContain('Find in current conversation');
    expect(welcomeHtml).not.toContain('Export');
  });

  it('renders desktop Find pill for remote sessions and compact mobile Find button for native and remote chats', () => {
    const remoteSession = makeRemoteSession();
    const remoteAgentHub = makeAgentHubStore(remoteSession);
    const baseHeaderProps = {
      primaryStage: 'local' as const,
      onSwitchStage: () => {},
      onOpenRemoteSession: () => {},
      inTauriHost: false,
      themeMode: 'light' as const,
      onToggleQuickTheme: () => {},
    };

    const desktopRemoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore({ findInChatOpen: true }),
          agentHub: remoteAgentHub,
          isMobile: false,
        }),
      ),
    );
    expect(desktopRemoteHtml).toContain('class="header-action-pill active"');
    expect(desktopRemoteHtml).toContain('aria-label="Find"');
    expect(desktopRemoteHtml).toContain('aria-pressed="true"');
    expect(desktopRemoteHtml).not.toContain('Export Markdown');

    const mobileRemoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore({ findInChatOpen: true }),
          agentHub: remoteAgentHub,
          isMobile: true,
        }),
      ),
    );
    const mobileGlassIdx = mobileRemoteHtml.indexOf('class="header-glass-group"');
    expect(mobileGlassIdx).toBeGreaterThan(-1);
    const mobileGlassSegment = mobileRemoteHtml.slice(mobileGlassIdx);
    expect(mobileGlassSegment).toContain('class="remote-icon-btn active"');
    expect(mobileGlassSegment).toContain('aria-label="Find"');
    expect(mobileGlassSegment).toContain('aria-pressed="true"');

    const mobileNativeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore({
            activeSession: {
              sessionId: 'local-1',
              title: 'Native Chat',
              modelId: 'gpt-5',
              entries: [],
              todos: [],
            } as unknown as OsmatProductStore['activeSession'],
            findInChatOpen: false,
          }),
          isMobile: true,
        }),
      ),
    );
    expect(mobileNativeHtml).toContain('aria-label="Find"');
    expect(mobileNativeHtml).toContain('aria-pressed="false"');

    const mobileWelcomeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore({ activeSession: null }),
          isMobile: true,
        }),
      ),
    );
    expect(mobileWelcomeHtml).not.toContain('aria-label="Find"');
  });

  it('indexes remote turns non-destructively respecting showReasoning and showToolActivity preferences', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Check build error and error logs' },
      {
        id: 't1',
        kind: 'tool',
        title: 'run_command',
        command: 'npm run build',
        output: 'TS2345 type mismatch',
        text: '',
        status: 'failed',
      },
      {
        id: 'a1',
        kind: 'assistant',
        text: '<thinking>secret-chain-thought</thinking>Fixed the compile issue.',
      },
    ];
    const blocksWithAll = buildTurnRenderBlocks(items, { showReasoning: true, showToolActivity: true });
    const turns = [{ key: 'turn-0', turnIndex: 0, items, blocks: blocksWithAll }];

    const multiUser = buildRemoteTimelineFindIndex(turns, 'error', { showReasoning: true, showToolActivity: true });
    expect(multiUser.totalCount).toBe(2);
    expect(multiUser.matches[0]).toMatchObject({ entryId: 'u1', blockIndex: 0, localOccurrenceIndex: 0 });
    expect(multiUser.matches[1]).toMatchObject({ entryId: 'u1', blockIndex: 0, localOccurrenceIndex: 1 });
    expect(stepFindMatchIndex(0, multiUser.totalCount, 1)).toBe(1);
    expect(stepFindMatchIndex(0, multiUser.totalCount, -1)).toBe(1);

    expect(
      buildRemoteTimelineFindIndex(turns, 'secret-chain-thought', { showReasoning: false, showToolActivity: true })
        .totalCount,
    ).toBe(0);
    const thinkingIndex = buildRemoteTimelineFindIndex(turns, 'secret-chain-thought', {
      showReasoning: true,
      showToolActivity: true,
    });
    expect(thinkingIndex.totalCount).toBe(1);
    expect(thinkingIndex.matches[0]?.inThinking).toBe(true);

    expect(
      buildRemoteTimelineFindIndex(turns, 'TS2345', { showReasoning: true, showToolActivity: false }).totalCount,
    ).toBe(0);
    const toolIndex = buildRemoteTimelineFindIndex(turns, 'TS2345', { showReasoning: true, showToolActivity: true });
    expect(toolIndex.totalCount).toBe(1);
    expect(toolIndex.matches[0]).toMatchObject({ blockKind: 'tool_group', toolItemId: 't1', inThinking: false });
    expect(resolveMatchAnchorMessageId(toolIndex.matches[0]!)).toBe('tool:t1');
  });

  it('highlights matches in AgentHubMessageCard and reveals collapsed thinking/activity via revealToken', () => {
    const userHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMessageCard, {
          item: { id: 'u-1', kind: 'user', text: 'Investigate gateway timeout now' },
          agent: 'codex',
          runnerLabel: 'PC',
          isEn: true,
          findQuery: 'timeout',
        }),
      ),
    );
    expect(userHtml).toContain('<mark class="chat-find-mark">timeout</mark>');

    const assistantHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMessageCard, {
          item: {
            id: 'a-1',
            kind: 'assistant',
            text: '<thinking>Inspecting retry budget for timeout</thinking>Resolved the **timeout** root cause.',
          },
          agent: 'codex',
          runnerLabel: 'PC',
          isEn: true,
          showReasoning: true,
          findQuery: 'timeout',
          thinkingRevealToken: 1,
        }),
      ),
    );
    const markMatches = assistantHtml.match(/<mark class="chat-find-mark">timeout<\/mark>/g) ?? [];
    expect(markMatches.length).toBeGreaterThanOrEqual(2);

    const activityHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubActivityGroup, {
          blockId: 'act-1',
          entries: [
            {
              type: 'tool',
              item: {
                id: 't-reveal',
                kind: 'tool',
                title: 'run_command',
                command: 'npm run verify',
                output: 'found needle-in-tool',
                text: '',
                status: 'completed',
              },
            },
          ],
          isEn: true,
          findQuery: 'needle-in-tool',
          revealTarget: { token: 1, toolItemId: 't-reveal', inThinking: false },
        }),
      ),
    );
    expect(activityHtml).toContain('data-find-block-id="act-1"');
    expect(activityHtml).toContain('data-message-id="tool:t-reveal"');
    expect(activityHtml).toContain('<mark class="chat-find-mark">needle-in-tool</mark>');
  });

  it('reuses #742 non-destructive TimelineFindBar in AgentHubMainStage with stepping controls, counts, and intact turns', () => {
    const session = makeRemoteSession();
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u-0', kind: 'user', text: 'Locate needle-token in turn zero' },
      { id: 'a-0', kind: 'assistant', text: 'Confirmed `needle-token` in early logs.' },
      { id: 'u-1', kind: 'user', text: 'Regular follow-up prompt' },
      { id: 'a-1', kind: 'assistant', text: 'Regular follow-up reply' },
    ];
    const agentHub = makeAgentHubStore(session, items);

    const matchedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session,
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
          findInChatOpen: true,
          findInChatQuery: 'needle-token',
        }),
      ),
    );
    expect(matchedHtml).toContain('class="timeline-find-bar-slot"');
    expect(matchedHtml).toContain('class="timeline-find-bar"');
    expect(matchedHtml).toContain('role="search"');
    expect(matchedHtml).toContain('aria-label="Previous match"');
    expect(matchedHtml).toContain('aria-label="Next match"');
    expect(matchedHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">1 / 2</span>');
    expect(matchedHtml).toContain(
      '<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">2 matches for &quot;needle-token&quot;</div>',
    );
    expect(matchedHtml).toContain('<mark class="chat-find-mark">needle-token</mark>');
    // Non-destructive find keeps non-matching turns intact in the timeline.
    expect(matchedHtml).toContain('Regular follow-up reply');

    const emptyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session,
          isMobile: true,
          chatPrefs: DEFAULT_UI_PREFS.chat,
          findInChatOpen: true,
          findInChatQuery: 'no-such-phrase-xyz',
        }),
      ),
    );
    expect(emptyHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">0 / 0</span>');
    expect(emptyHtml).toContain('No matches for &quot;no-such-phrase-xyz&quot;');
    expect(emptyHtml).toContain('Regular follow-up reply');
    expect(emptyHtml).not.toContain('ah-idle-empty-hint');
  });

  it('keeps all turns intact and preserves real running tail turn when finding matches in historical turns', () => {
    const runningSession = makeRemoteSession({
      executionState: 'running',
      currentTurnId: 'turn-b',
    });
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u-a', kind: 'user', text: 'Investigate legacy needle-token failure', turnId: 'turn-a' },
      { id: 'a-a', kind: 'assistant', text: 'Completed root cause for needle-token.', turnId: 'turn-a' },
      { id: 'u-b', kind: 'user', text: 'Deploy production cluster now', turnId: 'turn-b' },
      {
        id: 't-b',
        kind: 'tool',
        title: 'run_command',
        command: 'npm run deploy',
        text: '',
        status: 'running',
        turnId: 'turn-b',
      },
    ];
    const agentHub = makeAgentHubStore(runningSession, items);

    const historicalMatchHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session: runningSession,
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
          findInChatOpen: true,
          findInChatQuery: 'needle-token',
        }),
      ),
    );
    // Non-destructive find retains both historical turn A and running tail turn B.
    const turnAIdx = historicalMatchHtml.indexOf('data-turn-index="0"');
    const turnBIdx = historicalMatchHtml.indexOf('data-turn-index="1"');
    expect(turnAIdx).toBeGreaterThan(-1);
    expect(turnBIdx).toBeGreaterThan(turnAIdx);
    expect(historicalMatchHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">1 / 2</span>');
    expect(historicalMatchHtml).toContain('<mark class="chat-find-mark">needle-token</mark>');
    // Completed historical turn A must NOT be styled as in-progress/streaming and must keep footer actions.
    const turnASlice = historicalMatchHtml.slice(turnAIdx, turnBIdx);
    expect(turnASlice).not.toContain('ah-msg-row is-assistant is-progress');
    expect(turnASlice).not.toContain('remote-live-progress');
    expect(turnASlice).toContain('class="message-footer"');
    // True session running status stays on real tail turn B.
    const turnBSlice = historicalMatchHtml.slice(turnBIdx);
    expect(turnBSlice).toContain('class="remote-live-progress"');

    // When nothing matches during an active run, all turns and true live status remain intact.
    const emptyWhileRunningHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session: runningSession,
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
          findInChatOpen: true,
          findInChatQuery: 'no-match-while-running',
        }),
      ),
    );
    expect(emptyWhileRunningHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">0 / 0</span>');
    expect(emptyWhileRunningHtml).toContain('No matches for &quot;no-match-while-running&quot;');
    expect(emptyWhileRunningHtml).toContain('data-turn-index="0"');
    expect(emptyWhileRunningHtml).toContain('data-turn-index="1"');
    expect(emptyWhileRunningHtml).toContain('class="remote-live-progress"');
  });

  it('preserves anchorId on standalone thinking and tool activity groups after find expansion', () => {
    const standaloneHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        anchorId: 'act:remote-1',
        blockId: 'act:remote-1',
        entries: [{ type: 'thinking', text: 'Deep NEEDLE analysis', unclosed: false }],
        isEn: true,
        showReasoning: true,
        findQuery: 'NEEDLE',
        revealTarget: { token: 1, inThinking: true },
      }),
    );
    expect(standaloneHtml).toContain('data-find-block-id="act:remote-1"');
    expect(standaloneHtml).toContain('data-message-id="thinking:act:remote-1"');
    expect(standaloneHtml).toContain('aria-expanded="true"');
    expect(standaloneHtml).toContain('<mark class="chat-find-mark">NEEDLE</mark>');

    const withToolHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        anchorId: 'act:remote-2',
        blockId: 'act:remote-2',
        entries: [
          { type: 'thinking', text: 'Prep thought', unclosed: false },
          {
            type: 'tool',
            item: {
              id: 'rt-1',
              kind: 'tool',
              title: 'run_command',
              command: 'grep NEEDLE src/app.ts',
              text: '',
              status: 'completed',
            },
          },
        ],
        isEn: true,
        showReasoning: true,
        showToolActivity: true,
        findQuery: 'NEEDLE',
        revealTarget: { token: 2, toolItemId: 'rt-1', inThinking: false },
      }),
    );
    expect(withToolHtml).toContain('data-find-block-id="act:remote-2"');
    expect(withToolHtml).toContain('data-message-id="activity:rt-1"');
    expect(withToolHtml).toContain('data-message-id="tool:rt-1"');
    expect(withToolHtml).not.toContain('data-message-id="thinking:act:remote-2"');
    expect(withToolHtml).toContain('<mark class="chat-find-mark">NEEDLE</mark>');

    // End-to-end through AgentHubMainStage with a standalone thinking activity block.
    const session = makeRemoteSession({ executionState: 'idle' });
    const stageHub = makeAgentHubStore(session, [
      { id: 'u-think', kind: 'user', text: 'Explain the issue' },
      { id: 'a-think', kind: 'assistant', text: '<thinking>Standalone NEEDLE reasoning</thinking>\n\nFinal answer.' },
    ]);
    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: stageHub,
          session,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showReasoning: true },
          findInChatOpen: true,
          findInChatQuery: 'NEEDLE',
        }),
      ),
    );
    expect(stageHtml).toContain('data-find-block-id="g:a-think"');
    expect(stageHtml).toContain('data-message-id="thinking:g:a-think"');
    expect(stageHtml).toContain('aria-expanded="true"');
    expect(stageHtml).toContain('<mark class="chat-find-mark">NEEDLE</mark>');
  });

  it('keeps streaming tail assistant block incremental while finding and after exiting find', () => {
    const runningSession = makeRemoteSession({
      executionState: 'running',
      currentTurnId: 'turn-stream',
    });
    const openFenceReply = [
      'Streaming patch with needle-token:',
      '',
      '```ts',
      ...Array.from({ length: 42 }, (_, idx) => `const stream_row_${idx} = ${idx};`),
    ].join('\n');
    const agentHub = {
      ...makeAgentHubStore(runningSession, [
        { id: 'u-stream', kind: 'user', text: 'Stream patch', turnId: 'turn-stream' },
        { id: 'a-stream', kind: 'assistant', text: openFenceReply, turnId: 'turn-stream' },
      ]),
      activePlanSteps: [{ step: 'Apply incremental patch', status: 'in_progress' }],
    } as unknown as AgentHubGlobalStore;

    const findingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session: runningSession,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showReasoning: true, suggestedReplies: true },
          findInChatOpen: true,
          findInChatQuery: 'needle-token',
        }),
      ),
    );
    expect(findingHtml).toContain('<mark class="chat-find-mark">needle-token</mark>');
    expect(findingHtml).toContain('remote-md-content is-streaming');
    expect(findingHtml).toContain('· streaming…');

    const exitedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session: runningSession,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showReasoning: true, suggestedReplies: true },
          findInChatOpen: false,
          findInChatQuery: '',
        }),
      ),
    );
    expect(exitedHtml).not.toContain('<mark class="chat-find-mark">');
    expect(exitedHtml).toContain('remote-md-content is-streaming');
    expect(exitedHtml).toContain('· streaming…');
    expect(exitedHtml).not.toContain('>Expand<');
    expect(exitedHtml).not.toContain('timeline-followup-row');
  });

  it('keeps count and highlightFind marks 1:1 on Unicode case-folding edge cases (U+0130, U+212A)', () => {
    const countRenderedMarks = (text: string, query: string) =>
      (renderToStaticMarkup(createElement('span', null, highlightFind(text, query, 'u'))).match(/class="chat-find-mark"/g) ?? []).length;

    const cases: Array<[string, string, number]> = [
      ['\u0130stanbul', 'i', 0],
      ['\u0130stanbul', '\u0130', 1],
      ['\u0130stanbul and istanbul', 'i', 1],
      ['\u212Aelvin', 'k', 0],
      ['\u212Aelvin', '\u212A', 1],
    ];
    for (const [text, query, expected] of cases) {
      expect(countCaseInsensitiveOccurrences(text, query)).toBe(expected);
      expect(countRenderedMarks(text, query)).toBe(expected);
    }

    const session = makeRemoteSession({ executionState: 'idle' });
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u-uni', kind: 'user', text: '\u0130stanbul', turnId: 'turn-uni' },
    ];
    const blocks = buildTurnRenderBlocks(items, 'codex', true, false, false, false);
    expect(buildRemoteTimelineFindIndex([{ blocks }], 'i').totalCount).toBe(0);
    expect(buildRemoteTimelineFindIndex([{ blocks }], '\u0130').totalCount).toBe(1);

    const stageHub = makeAgentHubStore(session, items);
    const renderStage = (query: string) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(AgentHubMainStage, {
            agentHub: stageHub,
            session,
            isMobile: false,
            chatPrefs: DEFAULT_UI_PREFS.chat,
            findInChatOpen: true,
            findInChatQuery: query,
          }),
        ),
      );

    const missHtml = renderStage('i');
    expect(missHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">0 / 0</span>');
    expect(missHtml).not.toContain('class="chat-find-mark"');
    expect(missHtml).toContain('\u0130stanbul');

    const hitHtml = renderStage('\u0130');
    expect(hitHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">1 / 1</span>');
    expect((hitHtml.match(/<mark class="chat-find-mark">\u0130<\/mark>/g) ?? []).length).toBe(1);

    // FencedCodeBlock uses the same matcher so non-matching Unicode text keeps syntax highlighting.
    const codeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(FencedCodeBlock, {
          lang: 'ts',
          code: 'const s = "\u0130stanbul";',
          isStreaming: false,
          findQuery: 'i',
        }),
      ),
    );
    expect(codeHtml).toContain('md-tok-keyword');
    expect(codeHtml).not.toContain('chat-find-mark');
  });
});
