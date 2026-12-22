/**
 * Osmat v2.6.9 — Regression Suite for Minimalist Chat, Rendering State,
 * Merged Thinking/Tools + Strict Hide Toggles, Enhanced Markdown, and IME-Safe Workspace Sheet.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubMainStage, buildTurnRenderBlocks } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { computeWorkspacePopoverLayout } from '../src/components/ComposerModelPopover';
import {
  MarkdownView,
  renderInlineMarkdown,
  splitMarkdownBlocks,
  stepStreamingMarkdownCache,
} from '../src/components/MarkdownView';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { buildTimelineBlocks, ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore, MergedRemoteTranscriptItem } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function createMinimalLocalStore(entries: SessionTreeEntry[]): OsmatProductStore {
  return {
    activeSession: {
      sessionId: 's-v269',
      title: 'bro你好',
      modelId: 'gpt-6.2',
      todos: [],
      entries,
    },
    models: [{ id: 'gpt-6.2', displayName: 'GPT-6.2 Sol', provider: 'openai' }],
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    lastRunAborted: false,
    addQuote: () => {},
    branchFromEntry: async () => {},
    pushToast: () => {},
    sendPrompt: async () => {},
    setFindInChatOpen: () => {},
    setFindInChatQuery: () => {},
  } as unknown as OsmatProductStore;
}

describe('Osmat v2.6.9 UX, Markdown, Thinking Merge & IME Workspace Sheet regressions', () => {
  it('renders minimalist chat timeline with actions outside user bubble and hides verbose harness tag', () => {
    const store = createMinimalLocalStore([
      { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'bro你好' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-10T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: '你好 bro! 今天想搞点什么？' },
    ]);
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, { store, isMobile: true, chatPrefs: DEFAULT_UI_PREFS.chat }),
      ),
    );
    // User bubble contains ONLY the user message; action row sits outside in `.remote-user-row`
    const userBubbleMatch = /<article class="remote-message user">([\s\S]*?)<\/article>/.exec(html);
    expect(userBubbleMatch).not.toBeNull();
    expect(userBubbleMatch![1]).toContain('bro你好');
    expect(userBubbleMatch![1]).not.toContain('msg-action-row');
    expect(userBubbleMatch![1]).not.toContain('引用到输入');
    expect(userBubbleMatch![1]).not.toContain('从此处分支');
    // Assistant omits verbose `Pi 极简直连` turn tag and keeps secondary actions behind overflow button
    expect(html).not.toContain('Pi 极简直连');
    expect(html).not.toContain('引用到输入');
    expect(html).toContain('aria-label="更多消息操作"');
    expect(html).toMatch(/你好 bro![\s\S]*<footer[\s\S]*用时 2s/);
    const remote = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'remote', kind: 'assistant', text: 'Result' }, agent: 'codex', runnerLabel: 'PC', durationMs: 2000, showFooterActions: true,
    }));
    expect(remote).toMatch(/Result[\s\S]*<footer[\s\S]*用时 2s/);
  });

  it('breaks paths between directories while retaining the exact searchable text', () => {
    const path = 'src/features/notes/sync/NoteListViewModel.ts';
    const render = (query: string) => renderToStaticMarkup(createElement('p', null, renderInlineMarkdown(`\`${path}\``, query, 'file')));
    expect(render('')).toMatch(/sync\/<wbr\/?>NoteListViewModel\.ts/);
    expect(render('').replace(/<[^>]+>/g, '')).toBe(path);
    expect(render('notes/sync')).toContain('>notes/sync</mark>');
  });

  it('counts distinct reads separately from repeated calls and keeps failed states visible', () => {
    const group = (paths: string[], failed = false) => renderToStaticMarkup(createElement(AgentHubActivityGroup, {
      entries: paths.map((command, index) => ({
        type: 'tool' as const,
        item: { id: String(index), kind: 'tool' as const, title: 'read_file', command, text: '', status: failed ? 'failed' as const : 'completed' as const },
      })),
      defaultExpanded: true,
    }));
    expect(group(['src/a.ts', 'src/b.ts'])).toContain('读取 2 个文件');
    expect(group(['src/a.ts', 'src/b.ts'])).toContain('>b.ts</span>');
    expect(group(['src/a.ts', 'src/a.ts'])).toContain('读取文件 × 2');
    expect(group(['src/a.ts', 'src/b.ts'], true)).toContain('2 项未成功');
  });

  it('replaces "已连接远端工作站实时流" with clean rendering state and compact mobile AgentHub composer labels', () => {
    const emptyRunningHub = {
      configured: true,
      browserOnline: true,
      streamState: 'connected',
      controlPhase: 'idle',
      cmdBusy: false,
      loadingHistory: true,
      hasPendingOptimisticPrompt: false,
      activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true },
      activeItems: [],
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

    const session = {
      runnerId: 'r1',
      hubSessionId: 's-empty',
      title: '修改项目通知弹窗',
      agent: 'antigravity',
      workspacePath: 'D:/DemoSpace',
      executionState: 'running',
      controlConnected: false,
      hostGeneration: 'g1',
      online: true,
    };

    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: emptyRunningHub,
          session,
          isMobile: true,
          chatPrefs: DEFAULT_UI_PREFS.chat,
        }),
      ),
    );
    expect(stageHtml).not.toContain('已连接远端工作站实时流');
    expect(stageHtml).toContain('ah-rendering-stage');
    expect(stageHtml).toContain('正在加载会话');
    expect(stageHtml).not.toContain('ah-idle-empty-hint');
    expect(stageHtml).not.toContain('ah-skeleton-line');
    const renderHistory = (props: Partial<AgentHubGlobalStore>, executionState = 'idle') => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(AgentHubMainStage, {
        agentHub: { ...emptyRunningHub, ...props }, session: { ...session, agent: 'codex', executionState },
        isMobile: true, chatPrefs: DEFAULT_UI_PREFS.chat,
      })),
    );
    const hidden = renderHistory({ activeItems: [{ kind: 'assistant', id: 'blank', text: '  ' }] });
    expect(hidden).toContain('osmat-text-shimmer');
    expect(hidden).not.toContain('ah-timeline-list');
    const sent = renderHistory({ hasPendingOptimisticPrompt: true, loadingHistory: false,
      activeItems: [{ kind: 'user', id: 'user', text: '下一步', optimisticStatus: 'sent' }] });
    expect(sent).toContain('remote-text-shimmer');
    expect(sent).not.toContain('ah-opt-status-row');
    expect(sent).not.toContain('等待工作站回执');
    const loaded = renderHistory({ activeItems: [{ kind: 'assistant', id: 'answer', text: '已就绪' }] });
    expect(loaded).toContain('已就绪');
    expect(loaded).not.toContain('ah-rendering-stage');
    const active = renderHistory({ loadingHistory: false, activeItems: [
      { id: 'prompt', kind: 'user', text: '核对布局' },
      { id: 'read', kind: 'tool', title: 'read_file', status: 'completed', text: '' },
      { id: 'update', kind: 'assistant', phase: 'commentary', text: '正在核对' },
      { id: 'edit', kind: 'tool', title: 'edit_file', status: 'running', text: '' },
    ] }, 'running');
    expect(active).toContain('核对布局');
    expect(active).toContain('正在核对');
    expect(active.match(/ah-activity-unified-main/g)).toHaveLength(2);
    expect(active.match(/remote-turn-shimmer-row/g)).toHaveLength(1);
    expect(active).not.toContain('message-footer');
    const feedback = [
      { id: 'request', kind: 'user' as const, text: '请检查' },
      { id: 'note', kind: 'assistant' as const, phase: 'commentary' as const, text: '我先查一下。' },
    ];
    const mid = renderHistory({ activeItems: feedback }, 'running');
    expect(mid).toContain('turn-progress-indicator');
    expect(mid).not.toContain('message-footer');
    const answer = { id: 'answer', kind: 'assistant' as const, phase: 'final_answer' as const, text: '检查完成。', durationMs: 3100 };
    const writing = renderHistory({ activeItems: [...feedback, answer] }, 'running');
    expect(writing).toContain('正在回复');
    expect(writing).not.toContain('message-footer');
    const completed = renderHistory({ activeItems: [...feedback, answer] });
    expect(completed.match(/message-footer/g)).toHaveLength(1);
    expect(completed).toContain('用时 3s');
    expect(completed).not.toContain('turn-progress-indicator');
    const steered = renderHistory({ activeItems: [
      { kind: 'user', id: 'initial', turnId: 'one', text: '看下图' },
      { kind: 'assistant', id: 'interim', turnId: 'one', text: '正在看第一张' },
      { kind: 'user', id: 'follow-up', turnId: 'one', text: '再看这张' },
      { ...answer, turnId: 'one' },
    ] });
    expect(steered.match(/message-footer/g)).toHaveLength(1);
    const waiting = renderHistory({ activeItems: feedback }, 'awaiting_permission');
    expect(waiting).toContain('等待你确认');
    expect(waiting).not.toContain('message-footer');
    const withDraft = renderToStaticMarkup(createElement(AgentHubComposer, {
      session, isEn: false, isMobile: true, isRemoteRunning: true, canSteer: true, cmdBusy: false,
      promptDraft: '再检查一项', queuedPrompt: '下一轮', browserOnline: true, attachments: [],
    }));
    expect(DEFAULT_UI_PREFS.chat.runningSend).toBe('queue');
    expect(withDraft).toContain('composer-mic');
    expect(withDraft).toContain('aria-label="加入队列"');
    expect(withDraft).toContain('立即发送');
    expect(withDraft).not.toContain('remote-interrupt-btn');
    expect(withDraft).not.toContain('composer-queue-action');
    expect(active).not.toContain('ah-context-strip');
    expect(active).not.toContain('>同步<');
    const failed = renderHistory({ loadingHistory: false, historyFailed: true });
    expect(failed).toContain('重新加载');
    expect(failed).not.toContain('ah-idle-empty-hint');

    const composerHtml = renderToStaticMarkup(
      createElement(AgentHubComposer, {
        session,
        runnerLabel: 'demo-pc',
        isMobile: true,
        isEn: false,
        isControlled: false,
        isRemoteRunning: true,
        cmdBusy: false,
        browserOnline: true,
        promptDraft: '',
        queuedPrompt: '',
        onPromptDraftChange: () => {},
        onSubmitPrompt: async () => {},
        onToggleControl: () => {},
        onInterrupt: () => {},
        onFlushQueuedNow: () => {},
        onEditQueued: () => {},
        onCancelQueued: () => {},
      }),
    );
    const buttons = composerHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    expect(buttons.find(button => button.includes('title="跳过审批"'))).toContain('>跳过审批<');
    expect(buttons.some(button => button.includes('上下文占用'))).toBe(true);
    expect(composerHtml).toMatch(/remote-composer-input-wrapper[\s\S]*<\/textarea>[\s\S]*ctx-ring-btn[\s\S]*remote-composer-toolbar/);
    expect(composerHtml).toContain('工作站暂未返回用量');
    expect(composerHtml).not.toContain('ctx-ring-fill');
    const known = renderHistory({ activeContext: { used: 42, window: 2000, source: 'reported' } });
    expect(known).toContain('上下文占用 · 42 / 2.0k · 2.1%');
    expect(known).toContain('ctx-ring-fill');
    const partial = renderHistory({ activeContext: { used: 42, window: 0, source: 'usage_only' } });
    expect(partial).toContain('aria-label="上下文占用 · 42"');
    expect(partial).not.toContain('ctx-ring-fill');
    const model = buttons.filter(button => button.includes('aria-label="选择模型 · 思考强度"'));
    expect(model).toHaveLength(1);
    expect(model[0]).toContain('composer-model-label');
    expect(composerHtml).not.toContain('aria-label="思考强度"');
  });

  it('merges multiple thinking segments and tool calls in both AgentHub and Local timelines without auto-exploding on failure', () => {
    const remoteItems: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Inspect and fix' },
      { id: 't1', kind: 'tool', title: 'read_file', command: 'a.ts', text: '', status: 'completed' },
      { id: 'a-th1', kind: 'assistant', text: '<thinking>First thought</thinking>' },
      { id: 't2', kind: 'tool', title: 'run_command', command: 'npm test', text: '', status: 'failed' },
      { id: 'a-final', kind: 'assistant', text: '<thinking>Second thought</thinking>\nDone fixing!' },
    ];
    const blocks = buildTurnRenderBlocks(remoteItems, { mergeAdjacentTools: true });
    const activityBlocks = blocks.filter((b) => b.kind === 'activity');
    expect(activityBlocks).toHaveLength(1);
    const mergedEntries = activityBlocks[0]!.entries;
    expect(mergedEntries.filter((e) => e.type === 'thinking')).toHaveLength(2);
    expect(mergedEntries.filter((e) => e.type === 'tool')).toHaveLength(2);

    const groupHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: mergedEntries,
        showReasoning: true,
        showToolActivity: true,
      }),
    );
    expect(groupHtml).toContain('aria-expanded="false"');
    expect(groupHtml).toContain('读取文件 · 运行命令');
    expect(groupHtml).not.toContain('pill-danger');

    // When expanded, merges 2 thinking segments into ONE accordion
    const expandedGroupHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: mergedEntries,
        showReasoning: true,
        showToolActivity: true,
        defaultExpanded: true,
      }),
    );
    expect(expandedGroupHtml).toContain('思考过程（合并 2 段）');
    expect(expandedGroupHtml.match(/ah-thinking-accordion/g)).toHaveLength(1);

    // Local timeline merges intermediate thinking-only + tools + final assistant thinking into ONE unified group
    const localEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Fix' },
      { id: 'th1', parentId: 'u1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'auto', content: '', thinking: 'Step 1 analysis' },
      { id: 'tc1', parentId: 'th1', timestamp: '2026-12-10T00:00:02Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed' },
      { id: 'th2', parentId: 'tc1', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'auto', content: '', thinking: 'Step 2 plan' },
      { id: 'tc2', parentId: 'th2', timestamp: '2026-12-10T00:00:04Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'edit_file', toolStatus: 'completed' },
      { id: 'a1', parentId: 'tc2', timestamp: '2026-12-10T00:00:05Z', kind: 'assistant', harnessMode: 'auto', content: 'All set.', thinking: 'Step 3 verify' },
    ];
    const localBlocks = buildTimelineBlocks(localEntries, false, true);
    const localGroups = localBlocks.filter((b) => b.kind === 'tool_group');
    expect(localGroups).toHaveLength(1);
    expect(localGroups[0]!.items).toHaveLength(2);
    expect(localGroups[0]!.thinkingSegments).toEqual(['Step 1 analysis', 'Step 2 plan', 'Step 3 verify']);

    const localGroupHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ToolGroupCard, {
          items: localGroups[0]!.items,
          thinkingSegments: localGroups[0]!.thinkingSegments,
          showReasoning: true,
          showToolActivity: true,
          defaultExpanded: true,
          onQuote: () => {},
        }),
      ),
    );
    expect(localGroupHtml).toContain('思考过程（合并 3 段）');
    expect(localGroupHtml).toContain('读取文件 · 编辑文件');

    // Turning BOTH switches off hides everything cleanly
    const hiddenLocal = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ToolGroupCard, {
          items: localGroups[0]!.items,
          thinkingSegments: localGroups[0]!.thinkingSegments,
          showReasoning: false,
          showToolActivity: false,
          onQuote: () => {},
        }),
      ),
    );
    expect(hiddenLocal).toBe('');
  });

  it('optimizes Markdown rendering across zero-blank-line blocks, GFM tables, nested lists, inline syntax, details & syntax highlighting with streaming parity', () => {
    const complexMd = [
      'Intro paragraph without blank line',
      '- Parent item',
      '  1) Nested step one',
      '  2) Nested step two',
      '> [!TIP]',
      '> - Bullet inside alert',
      'Summary before table',
      '| Expr | Result |',
      '| - | :-: |',
      '| `a | b` | ==ok==<br/>`done` |',
      '<details>',
      '<summary>More details</summary>',
      'Inside **bold `a * b`**, ***both***, _em_, foo_bar_baz, \\*lit\\*, <kbd>Ctrl</kbd>, <https://example.com>',
      '</details>',
      '',
      '```ts',
      'const count = 42; // comment',
      'export function run(): string { return "ok"; }',
      '```',
      '',
      '![Safe diagram](https://example.com/a.png) ![Unsafe](javascript:alert(1))',
    ].join('\n');

    const finalBlocks = splitMarkdownBlocks(complexMd);
    // Streaming cache must match full split at every cut point
    let cache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let cut = 1; cut <= complexMd.length; cut += 7) {
      const partial = complexMd.slice(0, cut);
      const stepped = stepStreamingMarkdownCache(cache, partial);
      cache = stepped.nextCache;
      expect(stepped.blocks).toEqual(splitMarkdownBlocks(partial));
    }
    expect(stepStreamingMarkdownCache(cache, complexMd).blocks).toEqual(finalBlocks);

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MarkdownView, { content: complexMd }),
      ),
    );
    expect(html).toContain('<ul class="md-list">');
    expect(html).toContain('<ol class="md-list md-list-nested">');
    expect(html).toContain('md-alert-tip');
    expect(html).toContain('role="region"');
    expect(html).toContain('a | b');
    expect(html).toContain('<mark class="md-mark">ok</mark>');
    expect(html).toContain('<br/>');
    expect(html).toContain('<details class="md-details">');
    expect(html).toContain('<strong>bold <code class="md-inline-code">a * b</code></strong>');
    expect(html).toContain('<strong><em>both</em></strong>');
    expect(html).toContain('<em>em</em>');
    expect(html).toContain('foo_bar_baz');
    expect(html).toContain('*lit*');
    expect(html).toContain('<kbd class="md-kbd">Ctrl</kbd>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('md-tok-keyword');
    expect(html).toContain('md-tok-comment');
    expect(html).toContain('src="https://example.com/a.png"');
    expect(html).not.toContain('javascript:alert(1)');

    // Multi-backtick inline code strips outer space around inner backtick
    const tickHtml = renderToStaticMarkup(createElement('span', null, renderInlineMarkdown('Use `` `code` `` here', '', 'tk')));
    expect(tickHtml).toContain('<code class="md-inline-code">`code`</code>');
  });

  it('anchors mobile workspace picker as IME-safe bottom sheet without header overlap and defaults notifyReplies ON', () => {
    // Mobile with Android adjustResize IME open (vpH=430, winH=430, safeTop=28)
    const imeResize = computeWorkspacePopoverLayout({
      vpW: 360,
      vpH: 430,
      vpOffsetTop: 0,
      windowInnerH: 430,
      safeTop: 28,
      safeBottom: 0,
      isMobile: true,
      triggerRect: { left: 20, top: 210, bottom: 236, width: 140 },
      cardRect: { left: 10, top: 240, bottom: 360, width: 340 },
      desiredDesktopWidth: 336,
    });
    expect(imeResize).not.toBeNull();
    expect(imeResize!.isMobileSheet).toBe(true);
    const bottomPx = Number.parseInt(String(imeResize!.style.bottom), 10);
    const maxH = Number.parseInt(String(imeResize!.style.maxHeight), 10);
    expect(bottomPx).toBe(8);
    // Sheet top edge MUST remain strictly below header + status bar (28 + 56 = 84px)
    expect(430 - bottomPx - maxH).toBeGreaterThanOrEqual(84);

    // Mobile with visualViewport keyboard shrink (vpH=430 while windowInnerH=800)
    const imeVv = computeWorkspacePopoverLayout({
      vpW: 360,
      vpH: 430,
      vpOffsetTop: 0,
      windowInnerH: 800,
      safeTop: 28,
      safeBottom: 0,
      isMobile: true,
      triggerRect: { left: 20, top: 210, bottom: 236, width: 140 },
      cardRect: { left: 10, top: 240, bottom: 360, width: 340 },
      desiredDesktopWidth: 336,
    });
    expect(imeVv!.isMobileSheet).toBe(true);
    expect(Number.parseInt(String(imeVv!.style.bottom), 10)).toBe(800 - 430 + 8);

    // Desktop flips downward when trigger is near top of window
    const desktopTightTop = computeWorkspacePopoverLayout({
      vpW: 1280,
      vpH: 720,
      windowInnerH: 720,
      isMobile: false,
      triggerRect: { left: 100, top: 120, bottom: 148, width: 140 },
      cardRect: { left: 80, top: 150, bottom: 260, width: 640 },
      desiredDesktopWidth: 336,
    });
    expect(desktopTightTop!.isMobileSheet).toBe(false);
    expect(desktopTightTop!.style.bottom).toBe('auto');
    expect(Number.parseInt(String(desktopTightTop!.style.top), 10)).toBeGreaterThanOrEqual(158);

    // Reply notifications default ON for WeChat-style heads-up alerts
    expect(DEFAULT_UI_PREFS.notifications.notifyReplies).toBe(true);
  });

  it('contains both sidebar resizer separators inside their <aside> landmarks with localized aria-labels', () => {
    const sidebarStore = {
      drawerOpen: false,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      rightSidebarOpen: true,
      rightSidebarTab: 'overview',
      rightSidebarWidth: 356,
      connectionMode: 'direct-local',
      magpieConnected: true,
      pendingApproval: null,
      activeSession: null,
      sessions: [],
      sessionSearchQuery: '',
      sessionFilter: 'active',
      streamingRun: null,
      checkpoints: [],
      selectedWorkspacePath: '',
      skills: [],
      memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
      hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
      setSessionSearchQuery: () => {},
      setSessionFilter: () => {},
      setSidebarWidth: () => {},
      toggleSidebarCollapsed: () => {},
      setDrawerOpen: () => {},
      setCommandPaletteOpen: () => {},
      setSettingsOpen: () => {},
      setRightSidebarOpen: () => {},
      setRightSidebarTab: () => {},
      setRightSidebarWidth: () => {},
      openWelcome: () => {},
      selectSession: () => {},
      refreshBootstrap: async () => {},
    } as unknown as OsmatProductStore;

    const sidebarHub = {
      configured: false,
      streamState: 'idle',
      runners: [],
      onlineRunners: [],
      sessions: [],
      activeTarget: null,
      pendingApprovals: [],
      pendingCountForSession: () => 0,
      clearRemoteTarget: () => {},
      refreshSnapshot: async () => {},
    } as unknown as AgentHubGlobalStore;

    for (const [locale, expectedLeftLabel, expectedRightLabel] of [
      ['en', 'Resize sidebar', 'Resize context sidebar'],
      ['zh', '调整侧栏宽度', '调整右侧栏宽度'],
    ] as const) {
      const leftHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(OsmatRemoteSidebar, { store: sidebarStore, agentHub: sidebarHub, isMobile: false }),
        ),
      );
      const leftAside = /<aside\b[^>]*id="osmat-remote-sidebar"[^>]*>([\s\S]*?)<\/aside>/.exec(leftHtml);
      expect(leftAside).not.toBeNull();
      expect(leftAside![1]).toContain('role="separator"');
      expect(leftAside![1]).toContain('remote-sidebar-resizer');
      expect(leftAside![1]).toContain(`aria-label="${expectedLeftLabel}"`);
      expect(leftHtml.replace(leftAside![0], '')).not.toContain('role="separator"');

      const rightHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(OsmatContextSidebar, { store: sidebarStore, isMobile: false, isOverlay: false }),
        ),
      );
      const rightAside = /<aside\b[^>]*id="osmat-context-sidebar"[^>]*>([\s\S]*?)<\/aside>/.exec(rightHtml);
      expect(rightAside).not.toBeNull();
      expect(rightAside![1]).toContain('role="separator"');
      expect(rightAside![1]).toContain('context-sidebar-resizer');
      expect(rightAside![1]).toContain(`aria-label="${expectedRightLabel}"`);
      expect(rightHtml.replace(rightAside![0], '')).not.toContain('role="separator"');
    }
  });
});
