/**
 * Regression Suite for Latest-First Sync, Composer Attach/Effort Bar, Expand-All,
 * Default-Off Reasoning, Assistant Continuity Merge, Compact Tool Card, Overflow Help Toggletip,
 * and Mobile Terminal/Shizuku UI Declutter (`v277-feedback-ux-fixes.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { AgentHubToolCard, formatFriendlyToolLabel, readableRemoteText } from '../src/components/AgentHubToolCard';
import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { SettingsNavRow } from '../src/components/Primitives';
import { SettingsSystemPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { shouldOfferExpandAllOnly } from '../src/components/SidebarAgentHubPanel';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import {
  resolveFastResumeStartCursor,
  resolveInitialStreamAfterCursor,
  sanitizeColdCachedRunners,
  sanitizeColdCachedSessions,
} from '../src/state/agentHubDiff';
import {
  CURRENT_CHAT_SCHEMA_VER,
  DEFAULT_UI_PREFS,
  readStoredUiPrefs,
} from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'android-standalone',
    hostCapabilities: { platform: 'android', workspaceRoot: '', adbDevicesCount: 0 },
    settings: { agentHubBaseUrl: '' },
    agentHubStatus: null,
    androidStatus: { shizuku: { binderAlive: false } },
    serverVersion: '2.7.7',
    osmatHome: { rootDir: '~/.Osmat' },
    pushToast: () => {},
    refreshAndroidStatus: async () => {},
    invokeShizukuAction: async () => ({ ok: false }),
    invokeMediaAction: async () => ({ ok: false }),
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('Osmat v2.7.7 UX Feedback & Latest-First Sync Regressions', () => {
  it('clears stale desktop running badges from fresh /hello idle candidates and jumps to latest cursors', () => {
    const staleRunningSession: RemoteSessionInfo = {
      runnerId: 'runner_xt',
      hubSessionId: 'hub_1',
      providerSessionId: 'ag_ended',
      title: 'App Bug Feedback And Fixes',
      agent: 'antigravity',
      workspacePath: 'ws-osmat',
      executionState: 'running',
      desktopActive: true,
      controlConnected: false,
      hostGeneration: 'gen-2',
      online: true,
      lastActivityAtMs: 1_000,
    };
    const freshRunner: RemoteRunnerInfo = {
      id: 'runner_xt',
      deviceName: 'demo-pc',
      online: true,
      hostGeneration: 'gen-2',
      workspaces: ['ws-osmat'],
      workspaceLabels: { 'ws-osmat': 'osmat' },
      remoteFsSupported: true,
      candidates: [
        {
          providerSessionId: 'ag_ended',
          workspacePath: 'ws-osmat',
          title: 'App Bug Feedback And Fixes',
          provider: 'antigravity',
          executionState: 'idle',
          desktopActive: false,
          lastActivityAtMs: 5_000,
        },
      ],
    };

    const enriched = enrichSessionsWithRunners([staleRunningSession], [freshRunner]);
    expect(enriched[0]?.executionState).toBe('idle');
    expect(enriched[0]?.desktopActive).toBe(false);
    expect(enriched[0]?.lastActivityAtMs).toBe(5_000);

    // Cold/stale cache (>30s) starts SSE at live tail (0), while fresh cache (<30s) resumes seamlessly
    expect(resolveInitialStreamAfterCursor(100_000, 999, 200_000)).toBe(0);
    expect(resolveInitialStreamAfterCursor(190_000, 999, 200_000)).toBe(999);

    // Cold cache (>60s) strips phantom running/desktopActive badges until fresh sync returns
    const sanitizedCold = sanitizeColdCachedSessions(100_000, [staleRunningSession], 200_000);
    expect(sanitizedCold[0]?.executionState).toBe('idle');
    expect(sanitizedCold[0]?.desktopActive).toBe(false);
    const coldRunners = sanitizeColdCachedRunners(100_000, [{
      ...freshRunner, candidates: [{ ...freshRunner.candidates[0]!, executionState: 'running', desktopActive: true }],
    }], 200_000);
    expect(enrichSessionsWithRunners(sanitizedCold, coldRunners)[0]?.executionState).toBe('idle');
    const preservedWarm = sanitizeColdCachedSessions(170_000, [staleRunningSession], 200_000);
    expect(preservedWarm[0]?.executionState).toBe('running');

    // Fast resume jumps to transcript-1 even when approvals is 0/absent
    expect(resolveFastResumeStartCursor({ transcript: 4200, approvals: 0 })).toBe(4199);
    expect(resolveFastResumeStartCursor({ transcript: 4200, approvals: 4100 })).toBe(4099);
    expect(resolveFastResumeStartCursor(null)).toBe(0);
  });

  it('pins the + attachment trigger outside the scrollable toolbar and exposes a thinking effort picker', () => {
    const html = renderToStaticMarkup(
      createElement(AgentHubComposer, {
        session: {
          runnerId: 'runner_xt',
          hubSessionId: 'hub_1',
          title: 'Test Session',
          agent: 'antigravity',
          workspacePath: 'ws-osmat',
          executionState: 'idle',
          controlConnected: true,
          hostGeneration: 'gen-1',
          online: true,
        },
        runnerLabel: 'demo-pc',
        isMobile: true,
        isEn: false,
        isRemoteRunning: false,
        cmdBusy: false,
        browserOnline: true,
        promptDraft: '',
        queuedPrompt: '',
        onPromptDraftChange: () => {},
        onSubmitPrompt: async () => {},
        onInterrupt: () => {},
        onFlushQueuedNow: () => {},
        onEditQueued: () => {},
        onCancelQueued: () => {},
      }),
    );

    const plusIdx = html.indexOf('is-add-plus');
    const scrollTrackIdx = html.indexOf('ah-composer-tools-left');
    expect(plusIdx).toBeGreaterThan(-1);
    expect(scrollTrackIdx).toBeGreaterThan(plusIdx);
    expect(html.indexOf('composer-mic')).toBeGreaterThan(scrollTrackIdx);
    expect(html.indexOf('remote-send-btn')).toBeGreaterThan(html.indexOf('composer-mic'));
    expect(html).toContain('aria-label="上传图片或文件"');
    expect(html).toContain('<span class="sr-only"> · 选择模型 · 思考强度</span>');
    expect(html).toContain('accept="image/*"');
  });

  it('switches session list pagination to Expand All after 2 clicks or when remaining <= page size', () => {
    expect(shouldOfferExpandAllOnly(0, 80, 24)).toBe(false);
    expect(shouldOfferExpandAllOnly(1, 56, 24)).toBe(false);
    expect(shouldOfferExpandAllOnly(2, 32, 24)).toBe(true);
    expect(shouldOfferExpandAllOnly(0, 24, 24)).toBe(true);
    expect(shouldOfferExpandAllOnly(0, 0, 24)).toBe(false);
  });

  it('defaults showReasoning to false, migrates legacy storage once, merges adjacent assistant segments, and hides duplicate continuation headers', () => {
    expect(DEFAULT_UI_PREFS.chat.showReasoning).toBe(false);
    expect(DEFAULT_UI_PREFS.chat.chatSchemaVer).toBe(CURRENT_CHAT_SCHEMA_VER);

    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
      },
    });
    try {
      storage.set('osmat.v24.ui-prefs', JSON.stringify({ chat: { showReasoning: true } }));
      expect(readStoredUiPrefs().chat.showReasoning).toBe(false);

      storage.set(
        'osmat.v24.ui-prefs',
        JSON.stringify({ chat: { showReasoning: true, chatSchemaVer: CURRENT_CHAT_SCHEMA_VER } }),
      );
      expect(readStoredUiPrefs().chat.showReasoning).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }

    // When showReasoning is false, thinking-only blocks between assistant chunks vanish and chunks merge seamlessly
    const blocks = buildTurnRenderBlocks(
      [
        { id: 'u1', kind: 'user', text: 'Build release' },
        { id: 'a1', kind: 'assistant', text: '第一步完成。' },
        { id: 'th1', kind: 'assistant', text: '<thinking>checking build output</thinking>' },
        { id: 'a2', kind: 'assistant', text: '第二步完成。' },
      ],
      { mergeAdjacentTools: true, showReasoning: false, showToolActivity: true },
    );
    const assistantBlocks = blocks.filter((b) => b.kind === 'message' && b.item.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    expect(assistantBlocks[0]?.kind === 'message' ? assistantBlocks[0].answerText : '').toContain('第一步完成。');
    expect(assistantBlocks[0]?.kind === 'message' ? assistantBlocks[0].answerText : '').toContain('第二步完成。');

    const contHtml = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { id: 'a-cont', kind: 'assistant', text: '后续总结内容' },
        agent: 'antigravity',
        runnerLabel: 'demo-pc',
        isContinuation: true,
        showFooterActions: true,
      }),
    );
    expect(contHtml).not.toContain('ah-assistant-head');
    expect(contHtml).toContain('is-continuation');
    expect(contHtml).toMatch(/<footer class="message-footer">[\s\S]*复制回复/);
  });

  it('humanizes compact tool rows, removes double vertical rails, and fixes clipped status dot overflow', () => {
    expect(formatFriendlyToolLabel('run_command', false)).toBe('命令');
    expect(formatFriendlyToolLabel('update_steps', false)).toBe('步骤');
    expect(formatFriendlyToolLabel('update_focus', false)).toBe('状态');
    expect(
      readableRemoteText(
        JSON.stringify({
          steps: [
            { title: 'Build release', status: 'done' },
            { title: 'Deploy server', status: 'in_progress' },
          ],
        }),
      ),
    ).toBe('Deploy server (1/2)');

    const okRowHtml = renderToStaticMarkup(
      createElement(AgentHubToolCard, {
        item: { id: 't1', kind: 'tool', title: 'run_command', command: 'npm run verify', text: '', status: 'completed' },
        compact: true,
        isEn: false,
      }),
    );
    expect(okRowHtml).toContain('ah-tool-kind-chip');
    expect(okRowHtml).toContain('>命令<');
    expect(okRowHtml).toContain('ah-tool-state-icon is-done');
    expect(okRowHtml).not.toContain('>已完成<');

    const failRowHtml = renderToStaticMarkup(
      createElement(AgentHubToolCard, {
        item: { id: 't2', kind: 'tool', title: 'run_command', command: 'deploy.sh', text: '', status: 'failed' },
        compact: true,
        isEn: false,
      }),
    );
    expect(failRowHtml).toContain('pill-danger');
    expect(failRowHtml).toContain('>失败<');

    const v263Css = readFileSync(resolve(import.meta.dirname, '../src/styles/agenthub-v263.css'), 'utf8');
    const ctxCss = readFileSync(resolve(import.meta.dirname, '../src/styles/context-sidebar.css'), 'utf8');
    expect(v263Css).not.toMatch(/\.ah-activity-body\s*\{[^}]*border-left/);
    expect(ctxCss).toMatch(/\.ctx-nav-right\s*\{[^}]*overflow:\s*visible/);
  });

  it('renders valid non-nested SettingsNavRow and top-layer hint toggletip for truncated secondary copy', () => {
    const navHtml = renderToStaticMarkup(
      createElement(SettingsNavRow, {
        title: 'Magpie 云端网关插件',
        detail: '只读查询配额、用量账本、路由状态与模型连通性',
        value: '未启用',
        onClick: () => {},
      }),
    );
    expect(navHtml).toContain('ht-row-host');
    expect(navHtml).toContain('ht-row-stretch-btn');

    expect(navHtml).not.toContain('class="ht-row-detail"');
    expect(navHtml).toContain('ht-detail-help-trigger');
    expect(navHtml).toMatch(/popovertargetaction="show"/i);
    expect(navHtml).toContain('popover="hint"');
    expect(navHtml).toContain('role="tooltip"');
    expect(navHtml).toContain('aria-expanded="false"');
    expect(navHtml).toContain('anchor-name:--ht-tip-');
    expect(navHtml).toContain('position-anchor:--ht-tip-');
  });

  it('hides manual Shizuku screen console & Termux shell on mobile frontend while retaining Shizuku authorization switch', () => {
    const mobileStore = makeStubStore();
    const devicesHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DevicesAndNodesPage, { store: mobileStore }),
      ),
    );
    expect(devicesHtml).not.toContain('Android 屏幕实时观测与快捷操控');
    expect(devicesHtml).not.toContain('刷新手机屏幕');

    const sysHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SettingsSystemPanel, {
          store: mobileStore,
          inTauriHost: false,
          isMobile: true,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: () => {},
          resetAppearance: async () => {},
        }),
      ),
    );
    expect(sysHtml).toContain('请求 Shizuku 屏幕授权');
    expect(sysHtml).toContain('开启 Shizuku 供 Agent 控屏');
    expect(sysHtml).not.toContain('内置 Termux 命令行');

    const localComposerSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/OsmatRemoteComposer.tsx'),
      'utf8',
    );
    expect(localComposerSrc.indexOf('remote-attach-menu-wrap')).toBeLessThan(
      localComposerSrc.indexOf('className="remote-composer-left"'),
    );
  });
});
