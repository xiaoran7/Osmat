/**
 * Canonical behavioral regression suite for AgentHub UI, Session Tree, Diff Rollups,
 * Local/Remote Timeline Grouping, Live Progress & Attachment Validation.
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { MAX_REMOTE_ATTACHMENT_BYTES, validateRemoteAttachmentSize } from '../src/components/AgentHubComposer';
import { AgentHubMainStage, buildTurnRenderBlocks } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { AgentHubToolCard, extractToolDiffStats, formatCleanToolHeader } from '../src/components/AgentHubToolCard';
import { AgentHubTurnDiffRollup } from '../src/components/AgentHubTurnDiffRollup';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { buildTimelineBlocks, formatEntryTime } from '../src/components/TimelineToolGroupCard';
import { codexDisplayItem } from '../src/lib/codexTranscript';
import { I18nProvider } from '../src/i18n/messages';
import {
  foldRemoteEvents,
  groupConversationItems,
  type ConversationActivityEntry,
  type ConversationItem,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { mergeOptimisticTranscript } from '../src/state/agentHubFsm';
import {
  buildAgentHubSidebarModel,
  deriveAgentHubSessionStatus,
  enrichSessionsWithRunners,
  sanitizeSessionTitle,
} from '../src/lib/agenthubSessionTree';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore, MergedRemoteTranscriptItem } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

const SAMPLE_UNIFIED_DIFF = [
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
].join('\n');

function createMinimalStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activePage: 'chat',
    sidebarCollapsed: false,
    sidebarWidth: 268,
    drawerOpen: false,
    sessions: [
      {
        sessionId: 'local-sess-1',
        title: '本地对话测试',
        createdAt: '2026-12-08T10:00:00Z',
        updatedAt: '2026-12-08T10:00:00Z',
        pinned: false,
        workspacePath: 'D:/DemoSpace/Osmat/osmat',
        messageCount: 2,
      },
    ],
    activeSessionId: 'local-sess-1',
    sessionSearchQuery: '',
    setSessionSearchQuery: () => {},
    sessionFilter: 'all',
    setSessionFilter: () => {},
    models: [{ id: 'gpt', displayName: 'GPT', provider: 'openai' }],
    pendingApproval: null,
    activeSession: null,
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    settings: {
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
    },
    hostCapabilities: { platform: 'win32', workspaceRoot: 'D:/DemoSpace/Osmat/osmat' },
    connectionMode: 'local',
    selectSession: async () => {},
    createSession: async () => null,
    renameSession: async () => {},
    deleteSession: async () => {},
    togglePinSession: async () => {},
    addQuote: () => {},
    branchFromEntry: async () => {},
    sendPrompt: async () => {},
    setFindInChatOpen: () => {},
    setFindInChatQuery: () => {},
    pushToast: () => {},
    setSettingsOpen: () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('AgentHub UI, Session Tree, Diff Rollups & Timeline Grouping', () => {
  it('hydrates AgentHub sessions with sanitized titles, strips raw "unknown", and activates live shimmer', () => {
    expect(sanitizeSessionTitle('<command-name>/plan</command-name>\n# 优化 Windows 客户端排版')).toBe(
      '优化 Windows 客户端排版',
    );

    const runners: RemoteRunnerInfo[] = [
      {
        id: 'runner-1',
        deviceName: 'demo-pc',
        online: true,
        supportedAgents: ['codex', 'claude', 'antigravity'],
        workspaceLabels: {},
        candidates: [
          {
            providerSessionId: 'prov-abc',
            provider: 'antigravity',
            title: '修复 AgentHub 渲染与侧边栏重构',
            workspacePath: 'D:/DemoSpace/Osmat/osmat',
            model: 'claude-opus-4-6',
            totalTokens: 128500,
            lastActivityAtMs: 1730000000000,
            desktopActive: true,
          },
        ],
      },
    ];
    const boundSessions: RemoteSessionInfo[] = [
      {
        runnerId: 'runner-1',
        hubSessionId: 'hub-cf1041',
        providerSessionId: 'prov-abc',
        title: 'D: Demospace · cf1041',
        agent: 'antigravity',
        workspacePath: 'D:/DemoSpace',
        executionState: 'unknown',
        controlConnected: false,
        online: true,
        pendingApprovals: 0,
        pendingQuestions: 0,
      },
    ];

    const hydrated = enrichSessionsWithRunners(boundSessions, runners);
    expect(hydrated[0]?.title).toBe('修复 AgentHub 渲染与侧边栏重构');
    expect(hydrated[0]?.model).toBe('claude-opus-4-6');
    expect(hydrated[0]?.desktopActive).toBe(true);

    const status = deriveAgentHubSessionStatus({
      executionState: 'unknown',
      online: true,
      controlConnected: false,
      desktopActive: true,
      pendingCount: 0,
      isEn: false,
    });
    expect(status.badgeKind).toBe('shimmer');
    expect(status.badgeLabel).toBe('桌面端运行中');

    const model = buildAgentHubSidebarModel({
      runners,
      sessions: hydrated,
      pendingCountForSession: () => 0,
      selectedRunnerId: 'runner-1',
      selectedAgentId: 'all',
      searchQuery: '',
      isEn: false,
    });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]?.title).toBe('修复 AgentHub 渲染与侧边栏重构');

    const stubHub = {
      configured: true,
      loading: false,
      runners,
      onlineRunners: runners,
      sessions: hydrated,
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      bindDiscoveredSession: async () => null,
      launchWorkspaceSession: async () => null,
    } as unknown as AgentHubGlobalStore;

    const panelHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: createMinimalStore(),
          agentHub: stubHub,
          onOpenRemoteSession: () => {},
          onOpenAgentHubHome: () => {},
        }),
      ),
    );
    expect(panelHtml).toContain('修复 AgentHub 渲染与侧边栏重构');
    expect(panelHtml).toContain('is-running-shimmer');
    expect(panelHtml).toContain('class="turn-progress-indicator" role="img" aria-label="桌面端运行中"');
    expect(panelHtml).not.toContain('>桌面端运行中<');
    expect(panelHtml).not.toContain('remote-session-state-dot');
    expect(panelHtml).not.toContain('unknown');
    expect(panelHtml).not.toContain('D: Demospace · cf1041');
  });

  it('keeps expanded tool details readable and avoids empty actions for redacted fields', () => {
    const render = (description: string) => renderToStaticMarkup(createElement(AgentHubToolCard, {
      item: { id: 'tool', kind: 'tool', title: 'read_file', text: '', command: '[local_path_redacted]', description },
      compact: true, defaultOpen: true,
    }));
    expect(render('[local_path_redacted]')).not.toContain('ah-tool-body');
    const details = render('src/notes/list.ts');
    expect(details).toContain('>list.ts</span>');
    expect(details).toContain('>src/notes/list.ts</p>');
    expect(details).not.toContain('[local_path_redacted]');
    expect(details).toContain('复制详情');
  });

  it('groups adjacent tools and shows local and workstation sessions in one list', () => {
    const msgHtml = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: {
          id: 'm1',
          kind: 'assistant',
          text: '<thinking>Checking layout rules and CSS tokens.</thinking>\n已完成布局重构。',
          ts: 1,
        },
        agent: 'antigravity',
        runnerLabel: 'demo-pc',
      }),
    );
    expect(msgHtml).toContain('ah-thinking-accordion');
    expect(msgHtml).toContain('已完成布局重构');
    expect(msgHtml).not.toContain('&lt;thinking&gt;');
    expect(msgHtml).not.toContain('<thinking>');

    const cleaned = formatCleanToolHeader({
      id: 't1',
      kind: 'tool',
      title: 'read_file: render_tech_doc.mjs',
      text: '{ "EndLine": 690, "Path": "[local_path_redacted]", "StartLine": 1 }',
      status: 'completed',
      ts: 2,
    });
    expect(cleaned.detail).not.toContain('[local_path_redacted]');
    expect(cleaned.label).toContain('read_file');

    const grouped = groupConversationItems([
      { id: 't1', kind: 'tool', title: 'read_file: a.ts', text: 'ok', status: 'completed', ts: 1 },
      { id: 't2', kind: 'tool', title: 'read_file: b.ts', text: 'ok', status: 'completed', ts: 2 },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.type).toBe('activity_group');
    if (grouped[0]?.type === 'activity_group') {
      const actHtml = renderToStaticMarkup(
        createElement(AgentHubActivityGroup, { entries: grouped[0].entries, isEn: false }),
      );
      expect(actHtml).toContain('ah-activity-unified');
      expect(actHtml).toContain('读取 2 个文件');
      expect(actHtml).toContain('aria-expanded="false"');
    }

    const stubHub = {
      configured: true,
      loading: false,
      runners: [{ id: 'r1', deviceName: 'demo-pc', online: true }],
      onlineRunners: [{ id: 'r1', deviceName: 'demo-pc', online: true }],
      sessions: [
        {
          runnerId: 'r1',
          hubSessionId: 's1',
          title: '远端工作站会话',
          agent: 'codex',
          workspacePath: 'D:/DemoSpace',
          executionState: 'idle',
          controlConnected: false,
          online: true,
          pendingApprovals: 0,
          pendingQuestions: 0,
        },
      ],
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
    } as unknown as AgentHubGlobalStore;

    const store = createMinimalStore();
    const chatSidebar = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteSidebar, {
          store,
          agentHub: stubHub,
          onOpenRemoteSession: () => {},
          onOpenSettings: () => {},
          inTauriHost: false,
        }),
      ),
    );
    expect(chatSidebar).toContain('本地对话测试');
    expect(chatSidebar).toContain('远端工作站会话');
    expect(chatSidebar).not.toContain('is-sidebar-switcher');
    expect(chatSidebar.match(/class="ah-sb-search-box"/g)).toHaveLength(1);
  });

  it('shows the Codex prompt and missing image count without exposing clipboard paths', () => {
    const text = [
      '# Files mentioned by the user:', '## first.png: C:/Temp/first.png', 'Image attachment: true',
      '## second.png: C:/Temp/second.png', 'Image attachment: true', '## My request:', '比较两张图',
      '<image name=[Image #1] path="C:/Temp/first.png">', '</image>',
      '<image name=[Image #2] path="C:/Temp/second.png">', '</image>',
    ].join('\r\n');
    const item = codexDisplayItem({ id: 'photos', kind: 'user', text, images: [{ media_type: 'image/png', data: 'AQ==' }] });
    expect(item.text).toBe('比较两张图');
    const html = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { ...item, kind: 'user' }, agent: 'codex', runnerLabel: 'PC', missingImageCount: item.missingImageCount,
    }));
    expect(html).toContain('1 张图片暂无预览');
    expect(html).toContain('放大预览');
    expect(html).not.toContain('Temp');
    const manual = { id: 'manual', kind: 'user' as const, text: '请解释 <image name="a">' };
    expect(codexDisplayItem(manual)).toBe(manual);
  });

  it('strips inline Codex citation footers without erasing code examples or later replies', () => {
    const footer = '<oai-mem-citation>\n<citation_entries>note</citation_entries>\n<rollout_ids></rollout_ids>\n</oai-mem-citation>';
    const message = (text: string) => codexDisplayItem({ id: 'msg', kind: 'assistant', text }).text;
    expect(message(`已完成。${footer}`)).toBe('已完成。');
    expect(message(`示例\n\`\`\`xml\n${footer}`)).toBe(`示例\n\`\`\`xml\n${footer}`);
    expect(message(`${footer}\n后续内容`)).toBe(`${footer}\n后续内容`);
  });

  it('extracts diffs from output/text without duplicating raw <pre> and merges activity + diff into ONE unified bar', () => {
    const outputDiffItem: ConversationItem = {
      id: 'tool-out-1',
      kind: 'tool',
      title: 'edit_file: src/app.ts',
      command: 'apply_patch src/app.ts',
      output: SAMPLE_UNIFIED_DIFF,
      status: 'failed',
    };
    const extractedOut = extractToolDiffStats(outputDiffItem);
    expect(extractedOut?.source).toBe('output');
    expect(extractedOut?.stats.added).toBe(2);
    expect(extractedOut?.stats.removed).toBe(1);
    expect(extractedOut?.stats.filePath).toBe('src/app.ts');

    const textDiffItem: ConversationItem = {
      id: 'tool-txt-2',
      kind: 'tool',
      title: 'patch_file: src/util.ts',
      text: SAMPLE_UNIFIED_DIFF.replaceAll('src/app.ts', 'src/util.ts'),
      status: 'completed',
    };
    const extractedTxt = extractToolDiffStats(textDiffItem);
    expect(extractedTxt?.source).toBe('text');
    expect(extractedTxt?.stats.filePath).toBe('src/util.ts');

    const cardHtml = renderToStaticMarkup(createElement(AgentHubToolCard, { item: outputDiffItem, defaultOpen: true }));
    expect(cardHtml).toContain('ah-diff-viewer');
    expect(cardHtml).toContain('+2');
    expect(cardHtml).toContain('-1');
    expect(cardHtml).toContain('apply_patch src/app.ts');
    expect(cardHtml).not.toContain('ah-output-pre');

    const entries: ConversationActivityEntry[] = [
      { type: 'tool', item: outputDiffItem },
      { type: 'tool', item: textDiffItem },
    ];
    const rollupHtml = renderToStaticMarkup(createElement(AgentHubTurnDiffRollup, { entries }));
    expect(rollupHtml).toContain('修改了 2 个文件');
    expect(rollupHtml).toContain('+4');
    expect(rollupHtml).toContain('-2');

    const groupHtml = renderToStaticMarkup(createElement(AgentHubActivityGroup, { entries: [entries[0]!], defaultExpanded: true }));
    expect(groupHtml).toContain('ah-activity-unified');
    expect(groupHtml).toContain('文件变更 (1)');
    expect(groupHtml).toContain('+2');
    expect(groupHtml).toContain('-1');
    // Unified single bar: must NOT stack a separate `.ah-diff-rollup` card below the activity pill
    expect(groupHtml).not.toContain('ah-diff-rollup');
  });

  it('preserves the mounted group when a second live tool joins the first', () => {
    const first = { id: 'tool-a', kind: 'tool', title: 'bash', text: '', status: 'running' } as const;
    const single = buildTurnRenderBlocks([first])[0];
    const pair = buildTurnRenderBlocks([first, { ...first, id: 'tool-b' }])[0];
    expect(single?.kind).toBe('activity');
    expect(pair?.kind).toBe('activity');
    if (single?.kind === 'activity' && pair?.kind === 'activity') expect(single.key).toBe(pair.key);
  });

  it('merges/unmerges adjacent tools in both Local & AgentHub timelines and respects showReasoning/showToolActivity', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Check repo' },
      { id: 't1', kind: 'tool', title: 'read_file', command: 'package.json', text: '', status: 'completed' },
      { id: 'a-ws', kind: 'assistant', text: '   ' },
      { id: 't2', kind: 'tool', title: 'run_command', command: 'npm test', text: '', status: 'completed' },
      { id: 'a1', kind: 'assistant', text: '<thinking>Checking details</thinking>\nAll tests pass.' },
    ];
    const mergedRemote = buildTurnRenderBlocks(items, { mergeAdjacentTools: true });
    const activityBlocks = mergedRemote.filter((b) => b.kind === 'activity');
    expect(activityBlocks).toHaveLength(1);
    expect(activityBlocks[0]!.entries.filter((e) => e.type === 'tool')).toHaveLength(2);

    const unmergedRemote = buildTurnRenderBlocks(
      [
        { id: 'u1', kind: 'user', text: 'Run checks' },
        { id: 't1', kind: 'tool', title: 'read_file', command: 'a.ts', text: '', status: 'completed' },
        {
          id: 't2',
          kind: 'tool',
          title: 'edit_file',
          command: 'a.ts',
          output: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new',
          text: '',
          status: 'completed',
        },
        { id: 't3', kind: 'tool', title: 'run_command', command: 'npm test', text: '', status: 'completed' },
      ],
      { mergeAdjacentTools: false },
    );
    const unmergedActivities = unmergedRemote.filter((b) => b.kind === 'activity');
    expect(unmergedActivities).toHaveLength(3);
    expect(unmergedActivities.every((b) => b.entries.length === 1)).toBe(true);

    const mergedLocal = buildTimelineBlocks(
      [
        { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'hi' },
        { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed' },
        { id: 'sd1', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'system_delta', harnessMode: 'auto', content: '' },
        { id: 'tc2', parentId: 'sd1', timestamp: '2026-12-09T00:00:03Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'edit_file', toolStatus: 'completed' },
      ],
      false,
      true,
    );
    const mergedLocalGroups = mergedLocal.filter((b) => b.kind === 'tool_group');
    expect(mergedLocalGroups).toHaveLength(1);
    expect(mergedLocalGroups[0]!.items).toHaveLength(2);

    const unmergedLocal = buildTimelineBlocks(
      [
        { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'hi' },
        { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed' },
        { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
        { id: 'tc2', parentId: 'tr1', timestamp: '2026-12-09T00:00:03Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'edit_file', toolStatus: 'completed' },
      ],
      false,
      false,
    );
    const unmergedLocalGroups = unmergedLocal.filter((b) => b.kind === 'tool_group');
    expect(unmergedLocalGroups).toHaveLength(2);
    expect(unmergedLocalGroups[0]!.items[0]!.toolName).toBe('read_file');
    expect(unmergedLocalGroups[1]!.items[0]!.toolName).toBe('edit_file');

    const hiddenMsg = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { id: 'a1', kind: 'assistant', text: '<thinking>Secret chain</thinking>\nVisible final answer.' },
        agent: 'codex',
        runnerLabel: 'demo-pc',
        showReasoning: false,
      }),
    );
    expect(hiddenMsg).not.toContain('Secret chain');
    expect(hiddenMsg).toContain('Visible final answer.');

    const hiddenGroup = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [
          { type: 'thinking', id: 'th-1', text: 'Internal thought', unclosed: false },
          { type: 'tool', item: { id: 't1', kind: 'tool', title: 'read_file', text: '', status: 'completed' } },
          { type: 'tool', item: { id: 't2', kind: 'tool', title: 'run_command', text: '', status: 'failed' } },
        ],
        showReasoning: false,
        showToolActivity: false,
      }),
    );
    expect(hiddenGroup).toBe('');
  });

  it('strictly hides tools when showToolActivity is off, suppresses duplicate bg shimmer, avoids offline Stop lock, and bounds attachment size', () => {
    const bgShimmerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [
            {
              id: 'bg-1',
              kind: 'tool',
              title: 'Bash',
              description: 'Running build and ADB-install updated Dovet Android APK',
              command: './gradlew installDebug',
              status: 'running',
              background: true,
            },
          ],
          isTurnExecuting: true,
          isStreamingAssistant: false,
        }),
      ),
    );
    expect(bgShimmerHtml).toContain('后台 · ');
    expect(bgShimmerHtml).not.toContain('remote-turn-shimmer-row');

    const timelineStore = createMinimalStore({
      activeSession: {
        sessionId: 's-local',
        title: 'Local',
        modelId: 'gpt',
        todos: [],
        entries: [
          { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'run' },
          { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed' },
          { id: 'tc2', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'exec_shell', toolStatus: 'failed', content: 'boom' },
        ],
      } as unknown as OsmatProductStore['activeSession'],
    });
    const timelineHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: timelineStore,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showToolActivity: false },
        }),
      ),
    );
    expect(timelineHtml).not.toContain('exec_shell');
    expect(timelineHtml).not.toContain('read_file');

    const offlineHub = {
      configured: true,
      browserOnline: true,
      streamState: 'connected',
      controlPhase: 'controlled',
      cmdBusy: false,
      loadingHistory: false,
      hasPendingOptimisticPrompt: false,
      activeRunner: { id: 'r1', deviceName: 'demo-pc', online: false },
      activeItems: [
        { id: 'u1', kind: 'user', text: 'run' },
        { id: 'bg1', kind: 'tool', title: 'Bash', command: 'npm run build', text: '', status: 'running', background: true },
      ],
      activePlanSteps: [],
      activePendingApprovals: [],
      queue: { items: [], attachments: [], setAttachments: () => {} },
      activePendingQuestions: [],
      resolvingIds: new Set<string>(),
      refreshActiveHistory: async () => {},
      sendOptimisticPrompt: async () => true,
      sendSessionCommand: async () => true,
      resolveApproval: async () => true,
      answerQuestion: async () => true,
      retryOptimisticPrompt: async () => true,
      dismissOptimisticPrompt: () => {},
    } as unknown as AgentHubGlobalStore;

    const offlineStageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: offlineHub,
          session: {
            runnerId: 'r1',
            hubSessionId: 's1',
            title: 'Offline Runner',
            agent: 'codex',
            workspacePath: 'D:/DemoSpace',
            executionState: 'running',
            controlConnected: true,
            hostGeneration: 'g1',
            online: false,
          },
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showToolActivity: false },
        }),
      ),
    );
    expect(offlineStageHtml).not.toContain('remote-interrupt-btn');
    expect(offlineStageHtml).not.toContain('npm run build');

    expect(validateRemoteAttachmentSize(0)).toBe('empty');
    expect(validateRemoteAttachmentSize(-1)).toBe('empty');
    expect(validateRemoteAttachmentSize(MAX_REMOTE_ATTACHMENT_BYTES)).toBe('ok');
    expect(validateRemoteAttachmentSize(MAX_REMOTE_ATTACHMENT_BYTES + 1)).toBe('too_large');
  });

  it('propagates real optional timestamps and honors chatPrefs.showTimestamps in AgentHubMainStage and AgentHubMessageCard', () => {
    const isoTs = '2026-12-22T09:15:00.000Z';
    const expectedLabel = formatEntryTime(isoTs);
    expect(expectedLabel).not.toBe('');

    const folded = foldRemoteEvents(
      [{
        cursor: 1,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'history/snapshot',
            binding: { hub_session_id: 's1' },
            raw: {
              params: {
                items: [
                  { id: 'u1', kind: 'message', role: 'user', text: 'Check logs', timestamp: isoTs },
                  { id: 'a1', kind: 'message', role: 'assistant', text: 'Logs look clean.', timestamp: isoTs },
                  { id: 'a2', kind: 'message', role: 'assistant', text: 'No timestamp here.' },
                ],
              },
            },
          },
        },
      }],
      's1',
    );
    expect(folded.items.find((it) => it.id.endsWith('u1'))?.timestamp).toBe(isoTs);
    expect(folded.items.find((it) => it.id.endsWith('a1'))?.timestamp).toBe(isoTs);
    expect(folded.items.find((it) => it.id.endsWith('a2'))?.timestamp).toBeUndefined();

    const optimisticTs = 1766395000000;
    const merged = mergeOptimisticTranscript([], [{
      id: 'opt-1', runnerId: 'r1', hubSessionId: 's1', text: 'Queued prompt', createdAt: optimisticTs, status: 'sending',
    }], 'r1', 's1');
    expect(merged[0]?.timestamp).toBe(optimisticTs);

    const hub = {
      configured: true, browserOnline: true, streamState: 'connected', controlPhase: 'controlled',
      cmdBusy: false, loadingHistory: false, hasPendingOptimisticPrompt: false,
      activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true },
      activeItems: [
        { id: 'u1', kind: 'user', text: 'Hello', timestamp: isoTs },
        { id: 'a1', kind: 'assistant', text: 'Timestamped reply.', timestamp: isoTs },
        { id: 'u2', kind: 'user', text: 'No time' },
        { id: 'a2', kind: 'assistant', text: 'Untimestamped reply.' },
      ],
      activePlanSteps: [], activePendingApprovals: [], activePendingQuestions: [],
      queue: { items: [], attachments: [], setAttachments: () => {} },
      resolvingIds: new Set<string>(), pendingCountForSession: () => 0,
      runners: [{ id: 'r1', deviceName: 'demo-pc', online: true }], sessions: [],
      refreshActiveHistory: async () => {}, sendOptimisticPrompt: async () => true, sendSessionCommand: async () => true,
      resolveApproval: async () => true, answerQuestion: async () => true, retryOptimisticPrompt: async () => true, dismissOptimisticPrompt: () => {},
    } as unknown as AgentHubGlobalStore;
    const session: RemoteSessionInfo = {
      runnerId: 'r1', hubSessionId: 's1', title: 'Timestamp Test', agent: 'codex',
      workspacePath: 'D:/DemoSpace', executionState: 'idle', controlConnected: true, hostGeneration: 'g1', online: true,
    };
    const renderStage = (showTimestamps: boolean) => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, { agentHub: hub, session, isMobile: false, chatPrefs: { ...DEFAULT_UI_PREFS.chat, showTimestamps } })),
    );
    const stageOn = renderStage(true);
    expect(stageOn).toContain(`<span class="tabular">${expectedLabel}</span>`);
    expect(stageOn.match(new RegExp(`<span class="tabular">${expectedLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</span>`, 'g'))).toHaveLength(1);
    expect(renderStage(false)).not.toContain(`<span class="tabular">${expectedLabel}</span>`);

    const cardWithTs = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'a1', kind: 'assistant', text: 'Done' }, agent: 'codex', runnerLabel: 'demo-pc', timestampLabel: expectedLabel,
    }));
    const cardWithoutTs = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'a1', kind: 'assistant', text: 'Done' }, agent: 'codex', runnerLabel: 'demo-pc',
    }));
    expect(cardWithTs).toContain(`<span class="tabular">${expectedLabel}</span>`);
    expect(cardWithoutTs).not.toContain('<span class="tabular">');
  });

  it('uses copyTextUniversal fallback and cleans up the 1500ms reset timer on unmount in AgentHubMessageCard', async () => {
    vi.useFakeTimers();
    const cleanups: Array<() => void> = [];
    const stateSetters: Array<ReturnType<typeof vi.fn>> = [];
    const stateValues: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const bridgeCopy = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    vi.stubGlobal('window', {
      OsmatAndroidBridge: { copyToClipboard: bridgeCopy },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('insecure context')) } });
    vi.stubGlobal('document', {
      createElement: () => ({ style: {}, select() {}, value: '' }),
      body: { appendChild() {}, removeChild() {} },
      execCommand: () => false,
    });
    vi.resetModules();
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      let sIdx = 0;
      let rIdx = 0;
      return {
        ...actual,
        memo: <T,>(c: T) => c,
        useState: (init: unknown) => {
          const i = sIdx++;
          if (!(i in stateValues)) stateValues[i] = typeof init === 'function' ? (init as () => unknown)() : init;
          const setter = vi.fn((next: unknown) => {
            stateValues[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[i]) : next;
          });
          stateSetters[i] = setter;
          return [stateValues[i], setter];
        },
        useRef: (init: unknown) => (refs[rIdx++] ??= { current: init }),
        useMemo: <T,>(fn: () => T) => fn(),
        useEffect: (fn: () => void | (() => void)) => { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
      };
    });
    try {
      const { AgentHubMessageCard: HookedCard } = await import('../src/components/AgentHubMessageCard');
      const findCopyBtn = (node: unknown): ReactElement<{ onClick?: () => void; className?: string }> | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) { for (const child of node) { const hit = findCopyBtn(child); if (hit) return hit; } return null; }
        const el = node as ReactElement<{ className?: string; children?: unknown; onClick?: () => void }>;
        return typeof el.props?.className === 'string' && el.props.className.includes('ah-msg-copy-btn') && el.props.onClick
          ? el : findCopyBtn(el.props?.children);
      };
      const copyBtn = findCopyBtn((HookedCard as unknown as (p: Parameters<typeof AgentHubMessageCard>[0]) => ReactElement)({
        item: { id: 'a1', kind: 'assistant', text: 'Copy me' }, agent: 'codex', runnerLabel: 'demo-pc', showFooterActions: true,
      }));
      expect(copyBtn).not.toBeNull();
      // 1. When copyTextUniversal returns false, copied stays false and no timer is scheduled
      copyBtn!.props.onClick!();
      await vi.advanceTimersByTimeAsync(0);
      expect(stateValues[0]).toBe(false);
      // 2. When Android WebView bridge fallback succeeds, copied becomes true
      copyBtn!.props.onClick!();
      await vi.advanceTimersByTimeAsync(0);
      expect(bridgeCopy).toHaveBeenCalledWith('回复', 'Copy me');
      expect(stateValues[0]).toBe(true);
      // 3. Rapid click clears previous timeout before scheduling next
      const clearsBeforeRapid = clearTimeoutSpy.mock.calls.length;
      copyBtn!.props.onClick!();
      await vi.advanceTimersByTimeAsync(0);
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(clearsBeforeRapid);
      // 4. Unmount clears pending timer and prevents stale setCopied(false)
      expect(cleanups.length).toBeGreaterThan(0);
      const callsBeforeUnmount = stateSetters[0]!.mock.calls.length;
      cleanups.forEach((fn) => fn());
      await vi.advanceTimersByTimeAsync(2000);
      expect(stateSetters[0]!.mock.calls.length).toBe(callsBeforeUnmount);
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      clearTimeoutSpy.mockRestore();
    }
  });
});
