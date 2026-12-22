/**
 * Canonical behavioral regression suite for AgentHub UI, Session Tree, Diff Rollups,
 * Local/Remote Timeline Grouping, Live Progress & Attachment Validation.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { MAX_REMOTE_ATTACHMENT_BYTES, validateRemoteAttachmentSize } from '../src/components/AgentHubComposer';
import { AgentHubMainStage, buildTurnRenderBlocks } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { AgentHubToolCard, extractToolDiffStats, formatCleanToolHeader } from '../src/components/AgentHubToolCard';
import { AgentHubTurnDiffRollup } from '../src/components/AgentHubTurnDiffRollup';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { highlightCodeTokens } from '../src/components/MarkdownExtras';
import { MarkdownView, stepStreamingMarkdownCache } from '../src/components/MarkdownView';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { buildTimelineBlocks } from '../src/components/TimelineToolGroupCard';
import { codexDisplayItem } from '../src/lib/codexTranscript';
import { I18nProvider } from '../src/i18n/messages';
import {
  groupConversationItems,
  type ConversationActivityEntry,
  type ConversationItem,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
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

  it('clears streaming badge and enables long-code collapse when unclosed fenced code stops streaming', () => {
    const codeLines = Array.from({ length: 40 }, (_, i) => `const item_${i + 1} = "中文行_${i + 1}";`);
    const rawCode = codeLines.join('\n');
    const unclosedMd = `前导说明段落。\r\n\r\n\`\`\`ts\n${rawCode}`;

    // Simulate incremental token-by-token streaming cache updates
    let cache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let pos = 16; pos <= unclosedMd.length; pos += 37) {
      const step = stepStreamingMarkdownCache(cache, unclosedMd.slice(0, pos));
      cache = step.nextCache;
    }
    const finalStep = stepStreamingMarkdownCache(cache, unclosedMd);
    expect(finalStep.blocks).toHaveLength(2);

    const renderMd = (content: string, isStreaming: boolean, locale: 'zh' | 'en' = 'zh') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(MarkdownView, { content, isStreaming }),
        ),
      );

    // While actively streaming: show streaming badge, suppress long-code expand toggle
    const streamingZh = renderMd(unclosedMd, true, 'zh');
    expect(streamingZh).toContain('40 行 · 生成中…');
    expect(streamingZh).not.toContain('aria-expanded=');
    const streamingEn = renderMd(unclosedMd, true, 'en');
    expect(streamingEn).toContain('40 lines · streaming…');

    // Once streaming stops (isStreaming: true -> false): badge clears, expand toggle appears, code verbatim
    const stoppedZh = renderMd(unclosedMd, false, 'zh');
    expect(stoppedZh).toContain('40 行');
    expect(stoppedZh).not.toContain('生成中…');
    expect(stoppedZh).toContain('aria-expanded="false"');
    expect(stoppedZh).toContain('>展开<');
    const stoppedEn = renderMd(unclosedMd, false, 'en');
    expect(stoppedEn).toContain('40 lines');
    expect(stoppedEn).not.toContain('streaming…');
    expect(stoppedEn).toContain('>Expand<');

    // Verify rendered <code> text preserves raw code verbatim
    const codeMatch = /<code>([\s\S]*?)<\/code>/.exec(stoppedZh);
    expect(codeMatch).not.toBeNull();
    const strippedCode = codeMatch![1]!
      .replace(/<[^>]+>/g, '')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    expect(strippedCode).toBe(rawCode);

    // Nested <details> also threads isStreaming into inner unclosed code blocks
    const detailsMd = `<details open>\n<summary>详情</summary>\n\n\`\`\`ts\n${rawCode}\n</details>`;
    expect(renderMd(detailsMd, true, 'zh')).toContain('生成中…');
    const stoppedDetails = renderMd(detailsMd, false, 'zh');
    expect(stoppedDetails).not.toContain('生成中…');
    expect(stoppedDetails).toContain('>展开<');

    // Edge cases: empty unclosed fence & nested 4-backtick fence
    const emptyUnclosed = '```ts';
    expect(renderMd(emptyUnclosed, true, 'zh')).toContain('1 行 · 生成中…');
    const emptyStopped = renderMd(emptyUnclosed, false, 'zh');
    expect(emptyStopped).toContain('1 行');
    expect(emptyStopped).not.toContain('生成中…');
    expect(emptyStopped).not.toContain('aria-expanded=');

    const nestedFourBacktick = '````md\n```ts\nconst x = 1;\n```\n';
    const nestedStopped = renderMd(nestedFourBacktick, false, 'zh');
    expect(nestedStopped).not.toContain('生成中…');
    expect(nestedStopped).toContain('const x = 1;');

    // CJK + mixed linebreaks, long GFM table, and cross-chunk math
    const tableRows = Array.from({ length: 12 }, (_, i) => `| 项目 ${i + 1} | ${i * 10} ms | 正常 |`).join('\r\n');
    const mixedDoc = `第一段：中文与 English 混排。\r\n\r\n| 名称 | 耗时 | 状态 |\r\n| --- | ---: | :-: |\r\n${tableRows}\r\n\r\n\\[\nE = mc^2\n\\]`;
    let mixedCache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let pos = 10; pos <= mixedDoc.length; pos += 19) {
      mixedCache = stepStreamingMarkdownCache(mixedCache, mixedDoc.slice(0, pos)).nextCache;
    }
    const mixedFinal = stepStreamingMarkdownCache(mixedCache, mixedDoc);
    expect(mixedFinal.blocks.length).toBeGreaterThanOrEqual(3);
    const mixedHtml = renderMd(mixedDoc, false, 'zh');
    expect(mixedHtml).toContain('remote-md-table');
    expect(mixedHtml).toContain('项目 12');
    expect(mixedHtml).toContain('md-math-block-wrap');
  });

  it('highlights JSON keys vs string values, TypeScript strings, comments, and enforces 24k cap', () => {
    const jsonCode = '{\n  "key": "value",\n  "escaped \\"quote\\" key" \t\r\n : "other:val"\n}';
    const jsonHtml = renderToStaticMarkup(createElement('code', null, highlightCodeTokens(jsonCode, 'json')));
    expect(jsonHtml).toContain('<span class="md-tok-attr">&quot;key&quot;</span>');
    expect(jsonHtml).toContain('<span class="md-tok-string">&quot;value&quot;</span>');
    expect(jsonHtml).toContain('<span class="md-tok-attr">&quot;escaped \\&quot;quote\\&quot; key&quot;</span>');
    expect(jsonHtml).toContain('<span class="md-tok-string">&quot;other:val&quot;</span>');

    const tsCode = 'const obj = { "notAttr": "val" }; // note';
    const tsHtml = renderToStaticMarkup(createElement('code', null, highlightCodeTokens(tsCode, 'ts')));
    expect(tsHtml).toContain('<span class="md-tok-string">&quot;notAttr&quot;</span>');
    expect(tsHtml).not.toContain('md-tok-attr');
    expect(tsHtml).toContain('<span class="md-tok-comment">// note</span>');

    // Repeated calls across language variants reuse cached regexes with clean lastIndex reset
    const pyHtml = renderToStaticMarkup(createElement('code', null, highlightCodeTokens('# py comment\nreturn 1', 'py')));
    expect(pyHtml).toContain('<span class="md-tok-comment"># py comment</span>');
    const sqlHtml = renderToStaticMarkup(createElement('code', null, highlightCodeTokens('-- sql comment\nSELECT 1', 'sql')));
    expect(sqlHtml).toContain('<span class="md-tok-comment">-- sql comment</span>');
    expect(sqlHtml).toContain('<span class="md-tok-keyword">SELECT</span>');

    // Exceeding 24,000-character cap returns null cleanly
    expect(highlightCodeTokens('a'.repeat(24_001), 'ts')).toBeNull();
  });
});
