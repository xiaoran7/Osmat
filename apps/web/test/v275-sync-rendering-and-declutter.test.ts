/**
 * Regression suite for Osmat v2.7.5 — Sync Deadlock, Session Rendering Tuning & Minimalist Decluttering:
 * 1) `loadingHistory` deadlock eliminated in `useAgentHubStore.ts`
 * 2) Idle/historical sessions NEVER display fake running background tasks or ticking timers
 * 3) `formatCleanBgTaskTitle` strips redundant `run_command:` / `Running ` prefixes
 * 4) `LiveTurnProgress` localizes `Thinking` -> `正在思考`, drops fake client-side timers & duplicate drawer
 * 5) `AgentHubThinkingAccordion` hides `Copy` action while collapsed
 * 6) Minimalist cleanup: no slash category pills, no engineer `QUICK_SNIPPETS` in `+`,
 *    no model/token/workspace/copy-ID clutter on sidebar rows, no duplicate runnerLabel on assistant cards
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { AgentHubThinkingAccordion } from '../src/components/AgentHubThinkingAccordion';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { ThinkingBlock } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import {
  extractActiveTurnRunningBackgroundTasks,
  formatCleanBgTaskTitle,
  type LiveToolSnapshot,
} from '../src/lib/liveTurnProgress';

describe('Osmat v2.7.5 — Session Rendering, Sync Safety & UI Whitespace Cleanup', () => {
  it('keeps a long shell command out of the background title and localizes foreground progress', () => {
    const command = "$env:JAVA_HOME='D:\\JDK'; $env:GRADLE_OPTS='-Dorg.gradle.workers.max=2'; ./gradlew check";
    const task = { id: 'shell', kind: 'tool' as const, title: 'Bash', command, status: 'running' as const };
    expect(formatCleanBgTaskTitle(task, false)).toBe('命令');
    expect(formatCleanBgTaskTitle({ ...task, description: `${command.slice(0, 42)}…` }, false)).toBe('命令');
    expect(formatCleanBgTaskTitle({ ...task, description: '验证移动端' }, false)).toBe('验证移动端');
    const render = (background: boolean) => renderToStaticMarkup(createElement(I18nProvider, {
      locale: 'zh', setLocale: () => {},
    }, createElement(LiveTurnProgress, { items: [{ ...task, background }], isTurnExecuting: true })));
    expect(render(true)).toContain('正在后台执行命令');
    expect(render(true)).not.toContain('JAVA_HOME');
    expect(render(false)).toContain('运行 Bash');
    expect(render(false)).not.toContain('JAVA_HOME');
    expect(render(false)).not.toContain('Running');
  });

  it('never surfaces historical or post-reply background tasks on idle sessions', () => {
    const itemsWithStaleBg: LiveToolSnapshot[] = [
      { id: 'u1', kind: 'user', text: 'daily push and deploy' },
      {
        id: 't1',
        kind: 'tool',
        title: 'Bash',
        description: 'Running 在沙箱隔离目录验证 Agent Nexus',
        command: 'bash verify.sh',
        status: 'running',
        background: true,
      },
      { id: 'a1', kind: 'assistant', text: '已完成全部验证与推送。', status: 'completed' },
    ];

    // Idle session -> strictly empty
    expect(extractActiveTurnRunningBackgroundTasks(itemsWithStaleBg, false)).toEqual([]);
    // Even if executing, a bg task already followed by a completed substantive assistant reply is dropped
    expect(extractActiveTurnRunningBackgroundTasks(itemsWithStaleBg, true)).toEqual([]);

    // Earlier turn bg task is never leaked into a newer user turn
    const multiTurn: LiveToolSnapshot[] = [
      { id: 'u1', kind: 'user', text: 'start server' },
      { id: 't1', kind: 'tool', title: 'run_command', description: 'run_command: Start Vite preview server', status: 'running', background: true },
      { id: 'u2', kind: 'user', text: 'now summarize' },
    ];
    expect(extractActiveTurnRunningBackgroundTasks(multiTurn, true)).toEqual([]);

    // Genuine active background task in current turn while executing IS shown
    const liveTurn: LiveToolSnapshot[] = [
      { id: 'u2', kind: 'user', text: 'start preview' },
      { id: 't2', kind: 'tool', title: 'run_command', description: 'run_command: Start Vite preview server for v0.8.0 QA', status: 'running', background: true },
    ];
    const active = extractActiveTurnRunningBackgroundTasks(liveTurn, true);
    expect(active).toHaveLength(1);
    expect(formatCleanBgTaskTitle(active[0]!, false)).toBe('Start Vite preview server for v0.8.0 QA');
    expect(formatCleanBgTaskTitle({ id: 'x', kind: 'tool', title: 'Bash', description: 'Running build checks' }, true)).toBe('build checks');
  });

  it('localizes Thinking shimmer in zh, omits fake stopwatch & duplicate lower chevron, and settles stale idle tasks', () => {
    // 1. Idle session with stale background task & in_progress plan step
    const idleHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [
            { id: 'u1', kind: 'user', text: 'daily push' },
            { id: 'bg1', kind: 'tool', title: 'Bash', description: 'Running 在沙箱隔离目录验证', status: 'running', background: true },
          ],
          eventPlanSteps: [{ step: 'Verify build', status: 'in_progress' }],
          isTurnExecuting: false,
        }),
      ),
    );
    expect(idleHtml).not.toContain('后台 ·');
    expect(idleHtml).not.toContain('is-in_progress');
    expect(idleHtml).toContain('is-pending');
    expect(idleHtml).not.toContain('remote-live-elapsed');

    // 2. Active zh Thinking & Working states render localized Chinese without fake timer or duplicate chevron
    const liveThinkingZhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [],
          isTurnExecuting: true,
          isStreamingAssistant: false,
        }),
      ),
    );
    expect(liveThinkingZhHtml).toContain('正在思考');
    expect(liveThinkingZhHtml).not.toContain('>Thinking<');
    expect(liveThinkingZhHtml).not.toContain('remote-live-elapsed');
    expect(liveThinkingZhHtml).not.toContain('remote-bg-tasks-chevron');

    const liveWorkingZhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [{ id: 't1', kind: 'tool', title: 'read_file', command: '{"path":"a.ts"}', status: 'completed' }],
          isTurnExecuting: true,
          isStreamingAssistant: false,
        }),
      ),
    );
    expect(liveWorkingZhHtml).toContain('正在处理');
    expect(liveWorkingZhHtml).not.toContain('>Working<');
    expect(liveWorkingZhHtml).not.toContain('remote-live-elapsed');
    expect(liveWorkingZhHtml).not.toContain('remote-bg-tasks-chevron');

    // 3. Single bg task without distinct detail renders cleanly without an empty toggle chevron
    const cleanBgHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [
            {
              id: 'bg-only',
              kind: 'tool',
              title: 'run_command',
              description: 'run_command: Start Vite preview server for v0.8.0 QA',
              status: 'running',
              background: true,
            },
          ],
          isTurnExecuting: true,
          isStreamingAssistant: false,
        }),
      ),
    );
    expect(cleanBgHtml).toContain('后台 · Start Vite preview server for v0.8.0 QA');
    expect(cleanBgHtml).not.toContain('run_command:');
    expect(cleanBgHtml).not.toContain('remote-bg-tasks-chevron');
  });

  it('unifies thinking to the bare inline Text Shimmer style (zero 3-dot card box) and hides duplicate runnerLabel on assistant cards', () => {
    const collapsedThinking = renderToStaticMarkup(
      createElement(AgentHubThinkingAccordion, { text: 'Internal plan', isLive: true, isEn: false }),
    );
    expect(collapsedThinking).toContain('正在思考');
    expect(collapsedThinking).toContain('remote-text-shimmer');
    expect(collapsedThinking).not.toContain('cds-thinking-dots');
    expect(collapsedThinking).not.toContain('cds-thinking-dot');
    expect(collapsedThinking).not.toContain('cds-thinking-copy');

    const openThinking = renderToStaticMarkup(
      createElement(AgentHubThinkingAccordion, { text: '## 排查\n\n- **检查** `version`', isLive: false, defaultOpen: true, isEn: false }),
    );
    expect(openThinking).toContain('cds-thinking-copy');
    expect(openThinking).toContain('md-h2');
    expect(openThinking).toContain('<strong>检查</strong>');
    expect(openThinking).toContain('md-inline-code');
    expect(openThinking).not.toContain('cds-thinking-dots');

    const localThinking = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ThinkingBlock, { title: '正在思考', text: 'Inspecting step 1', isLive: true }),
      ),
    );
    expect(localThinking).toContain('remote-text-shimmer');
    expect(localThinking).not.toContain('cds-thinking-dots');
    expect(localThinking).not.toContain('cds-thinking-elapsed');
    expect(localThinking).not.toContain('cds-thinking-copy');

    const cdsCss = readFileSync(resolve(import.meta.dirname, '../src/styles/cds-tokens.css'), 'utf8');
    expect(cdsCss).not.toContain('cds-thinking-dots');
    expect(cdsCss).not.toContain('cds-thinking-elapsed');
    const glassCss = readFileSync(resolve(import.meta.dirname, '../src/styles/mchose-glass.css'), 'utf8');
    expect(glassCss).not.toContain('.cds-thinking');
    const acrylicCss = readFileSync(resolve(import.meta.dirname, '../src/styles/acrylic-and-backdrop.css'), 'utf8');
    expect(acrylicCss).not.toContain('.cds-thinking');
    const liveProgressCss = readFileSync(resolve(import.meta.dirname, '../src/styles/live-progress.css'), 'utf8');
    expect(liveProgressCss).toContain('.remote-live-elapsed');
    expect(liveProgressCss).toContain('font-variant-numeric: tabular-nums');

    const assistantHtml = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { id: 'a1', kind: 'assistant', text: '已完成排查。' },
        agent: 'claude_code',
        runnerLabel: 'demo-pc',
        isStreaming: false,
        isEn: false,
      }),
    );
    expect(assistantHtml).toContain('Claude Code');
    expect(assistantHtml).not.toContain('demo-pc');
    expect(assistantHtml).not.toContain('md-stream-cursor');
  });

  it('enforces v2.7.5 source invariants (sync deadlock fix, zero slash pills, zero engineer + snippets, airy sidebar)', () => {
    const storeSrc = readFileSync(resolve(import.meta.dirname, '../src/state/useAgentHubStore.ts'), 'utf8');
    expect(storeSrc).toMatch(/if \(opts\?\.background && historyRequest\.current\) \{\s*pendingRefresh\.current = [^\n]+;\s*return;/);
    expect(storeSrc).toMatch(/if \(historyRequest\.current === request\) \{\s*historyRequest\.current = null;\s*if \(activeTargetRef\.current === target\) \{\s*setHistoryState\(outcome\);\s*if \(pendingRefresh\.current && !historySignal\.aborted\) void refreshActiveHistory\(false, pendingRefresh\.current\);/);
    expect(storeSrc).toContain('const historySignal = remoteRequestSignal(request.signal)');
    expect(storeSrc).toContain('historySignal.aborted || activeTargetRef.current !== target');

    const slashSrc = readFileSync(resolve(import.meta.dirname, '../src/components/ComposerSlashAndFileMenu.tsx'), 'utf8');
    expect(slashSrc).not.toContain('Tab / Enter');
    expect(slashSrc).not.toContain('item.category');

    const composerSrc = readFileSync(resolve(import.meta.dirname, '../src/components/AgentHubComposer.tsx'), 'utf8');
    expect(composerSrc).not.toContain('QUICK_SNIPPETS');
    expect(composerSrc).not.toContain('检查当前 Git 状态');

    const sidebarSrc = readFileSync(resolve(import.meta.dirname, '../src/components/SidebarAgentHubPanel.tsx'), 'utf8');
    expect(sidebarSrc).not.toContain('ah-tree-model');
    expect(sidebarSrc).not.toContain('ah-tree-tokens');
    expect(sidebarSrc).not.toContain('ah-tree-ws');
    expect(sidebarSrc).not.toContain('复制会话 ID');
  });
});
