/**
 * Behavioral regression tests for Remote & Mobile In-Chat Find Parity (`remote-chat-find-parity.test.ts`).
 * Verifies unified `hasActiveChat` shortcut gating, Command Palette actions, desktop/mobile header triggers,
 * shared `TimelineFindBar`, remote turn filtering/window expansion, and `<mark>` highlighting in `AgentHubMainStage`.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { KeyboardShortcutsModal } from '../src/components/KeyboardShortcutsModal';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { TimelineFindBar } from '../src/components/TimelineFindBar';
import { filterShortcutGroups } from '../src/constants/keyboardShortcuts';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { filterRemoteTurnsByFindQuery } from '../src/lib/remoteChatFind';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { resolveGlobalShortcutAction } from '../src/utils/globalShortcutGuard';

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

  it('filters remote turns respecting showReasoning and showToolActivity preferences', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Check build error' },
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

    expect(
      filterRemoteTurnsByFindQuery(turns, 'secret-chain-thought', { showReasoning: false, showToolActivity: true })
        .matchCount,
    ).toBe(0);
    expect(
      filterRemoteTurnsByFindQuery(turns, 'secret-chain-thought', { showReasoning: true, showToolActivity: true })
        .matchCount,
    ).toBe(1);
    expect(
      filterRemoteTurnsByFindQuery(turns, 'TS2345', { showReasoning: true, showToolActivity: false }).matchCount,
    ).toBe(0);
    expect(
      filterRemoteTurnsByFindQuery(turns, 'TS2345', { showReasoning: true, showToolActivity: true }).matchCount,
    ).toBe(1);
  });

  it('highlights matches in AgentHubMessageCard for user text, assistant Markdown, and visible thinking', () => {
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
        }),
      ),
    );
    const markMatches = assistantHtml.match(/<mark class="chat-find-mark">timeout<\/mark>/g) ?? [];
    expect(markMatches.length).toBeGreaterThanOrEqual(2);
  });

  it('mounts TimelineFindBar in AgentHubMainStage, expands earlier turns, highlights matches, and handles empty matches', () => {
    const session = makeRemoteSession();
    const items: MergedRemoteTranscriptItem[] = [];
    for (let i = 0; i < 30; i += 1) {
      items.push({
        id: `u-${i}`,
        kind: 'user',
        text: i === 0 ? 'Locate ancient needle-token in turn zero' : `Regular prompt ${i}`,
      });
      items.push({
        id: `a-${i}`,
        kind: 'assistant',
        text: i === 0 ? 'Confirmed `needle-token` in early logs.' : `Regular reply ${i}`,
      });
    }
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
    expect(matchedHtml).toContain('class="timeline-find-bar"');
    expect(matchedHtml).toContain('role="search"');
    expect(matchedHtml).toContain('<span class="pill tabular" aria-hidden="true">2</span>');
    expect(matchedHtml).toContain(
      '<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">2 matches for &quot;needle-token&quot;</div>',
    );
    expect(matchedHtml).toContain('<mark class="chat-find-mark">needle-token</mark>');
    expect(matchedHtml).not.toContain('earlier turns');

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
    expect(emptyHtml).toContain('class="remote-notice"');
    expect(emptyHtml).toContain('No matches for &quot;no-such-phrase-xyz&quot;');
    expect(emptyHtml).not.toContain('ah-idle-empty-hint');

    const customSlotHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(TimelineFindBar, {
          open: true,
          query: 'alpha',
          matchCount: 3,
          countLabel: '1 / 3',
          navigationSlot: createElement('span', { className: 'find-nav-slot' }, 'nav'),
          onQueryChange: () => {},
          onClose: () => {},
        }),
      ),
    );
    expect(customSlotHtml).toContain('<span class="pill tabular" aria-hidden="true">1 / 3</span>');
    expect(customSlotHtml).toContain('class="find-nav-slot"');
  });

  it('does not treat a matched historical turn as active or streaming while a newer remote turn is running', () => {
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
    expect(historicalMatchHtml).toContain('data-turn-index="0"');
    expect(historicalMatchHtml).not.toContain('data-turn-index="1"');
    expect(historicalMatchHtml).toContain('<mark class="chat-find-mark">needle-token</mark>');
    // Completed historical turn A must NOT be styled as in-progress/streaming and must keep footer actions.
    expect(historicalMatchHtml).not.toContain('ah-msg-row is-assistant is-progress');
    expect(historicalMatchHtml).toContain('class="message-footer"');
    // True session running status must still render outside historical turn A's turn group.
    const progressIdx = historicalMatchHtml.indexOf('class="remote-live-progress"');
    const footerIdx = historicalMatchHtml.indexOf('class="message-footer"');
    expect(progressIdx).toBeGreaterThan(footerIdx);
    expect(historicalMatchHtml.slice(0, progressIdx)).not.toContain('remote-live-progress');

    // When the search matches the actual running tail turn B, turn B keeps active/live status.
    const activeMatchHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub,
          session: runningSession,
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
          findInChatOpen: true,
          findInChatQuery: 'Deploy production',
        }),
      ),
    );
    expect(activeMatchHtml).not.toContain('data-turn-index="0"');
    expect(activeMatchHtml).toContain('data-turn-index="1"');
    expect(activeMatchHtml).toContain('class="remote-live-progress"');

    // When nothing matches during an active run, true live status is still shown alongside the no-match notice.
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
    expect(emptyWhileRunningHtml).toContain('No matches for &quot;no-match-while-running&quot;');
    expect(emptyWhileRunningHtml).toContain('class="remote-live-progress"');
  });
});
