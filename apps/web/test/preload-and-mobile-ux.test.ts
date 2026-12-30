/**
 * Osmat — Regression suite for Preloading, SWR Cache, Viewport-Clamped Popovers,
 * BottomSheet Guard, Desktop/Mobile Capability Gating, Vendor Icons & Magpie UI Boundaries.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeComposerPopoverBounds } from '../src/components/ComposerModelPopover';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { DetailHelpToggletip } from '../src/components/DetailHelpTip';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { MagpieStage } from '../src/components/MagpieStage';
import { ModelVendorIcon, resolveModelVendorIcon } from '../src/components/ModelVendorIcon';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { SegmentedControl, registerOverlayBackHandler } from '../src/components/Primitives';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { SettingsAppearanceSection } from '../src/components/SettingsAppearanceSection';
import { SettingsConnectionPanel } from '../src/components/SettingsConnectionPanel';
import { SettingsLoadingShell } from '../src/components/SettingsLoadingShell';
import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { I18nProvider } from '../src/i18n/messages';
import {
  clearAgentHubInsightsCache,
  fetchCachedUsageSummary,
  getCachedUsageSummary,
} from '../src/lib/agenthubInsightsCache';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MAX_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
  clampRightSidebarWidth,
} from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';
import { isMobilePlatformContext } from '../src/utils/tauriHostBridge';
import { isInteractiveDragExemptTarget } from '../src/utils/useBottomSheetPhysics';
import { attachMobileEdgeSwipeListeners, handleOsmatAndroidBack } from '../src/utils/useMobileGesturesAndViewport';
import {
  intentPreloadHandlers,
  isSettingsChunkReady,
  preloadSettingsPage,
  resetViewPreloaderForTest,
} from '../src/utils/viewPreloader';

describe('@osmat/web preload, popover bounds & desktop/mobile UX regressions', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalElement = (globalThis as { Element?: unknown }).Element;

  afterEach(() => {
    clearAgentHubInsightsCache();
    resetViewPreloaderForTest();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
    if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
    else (globalThis as { Element?: unknown }).Element = originalElement;
    vi.restoreAllMocks();
  });

  it('clamps ComposerModelPopover and anchors Context Ring / right-aligned popovers within mobile & desktop viewports', () => {
    // 360x800 Android phone (the exact screenshot case where left=68.57 + width=312 overflowed to 380.57!)
    const mobile360 = computeComposerPopoverBounds({
      vpW: 360,
      vpH: 800,
      windowInnerH: 800,
      isMobile: true,
      triggerRect: { left: 68.57, top: 739.43, width: 108 },
      cardRect: { left: 10, top: 690, bottom: 790, width: 340 },
    });
    expect(mobile360).not.toBeNull();
    expect(mobile360!.left).toBe(12);
    expect(mobile360!.right).toBe(12);
    expect(mobile360!.width).toBe('auto');
    expect(mobile360!.bottom).toBe(69);
    expect(mobile360!.maxHeight).toBeLessThanOrEqual(739 - 64);

    // Desktop right-edge clamp (trigger near right edge of 1440px screen)
    const desktopRight = computeComposerPopoverBounds({
      vpW: 1440,
      vpH: 900,
      windowInnerH: 900,
      isMobile: false,
      triggerRect: { left: 1320, top: 820, width: 100 },
      cardRect: { left: 300, top: 780, width: 760 },
    });
    expect(desktopRight).not.toBeNull();
    expect(desktopRight!.width).toBe(320);
    expect(desktopRight!.left + (desktopRight!.width as number)).toBeLessThanOrEqual(1440 - 12);
    expect(desktopRight!.left).toBeGreaterThanOrEqual(12);

    const ctxStyle = computeComposerPopoverBounds({
      vpW: 1280,
      vpH: 800,
      windowInnerH: 800,
      isMobile: false,
      triggerRect: { left: 260, right: 940, top: 610, width: 680 },
      cardRect: null,
      desiredDesktopWidth: 352,
      align: 'end',
      cssZoom: 1,
    });
    expect(ctxStyle).toMatchObject({ left: 940 - 352, width: 352, bottom: 800 - 610 + 10 });

    const permBounds = computeComposerPopoverBounds({
      vpW: 1280,
      vpH: 800,
      windowInnerH: 800,
      isMobile: false,
      triggerRect: { left: 760, right: 850, top: 718, width: 90 },
      cardRect: { left: 260, right: 940, top: 610, width: 680 },
      desiredDesktopWidth: 264,
      align: 'end',
    });
    expect(permBounds).not.toBeNull();
    expect(permBounds!.left).toBe(850 - 264);
    expect(permBounds!.bottom).toBe(800 - 718 + 10);
  });

  it('centers on the card but keeps the original mobile controls available', () => {
    const desktop = {
      vpW: 1440, vpH: 900, windowInnerH: 900, isMobile: false, cssZoom: 1.25,
      cardRect: { left: 300, top: 750, width: 950 },
      triggerRect: { left: 720, top: 820, width: 100 },
      desiredDesktopWidth: 264, align: 'center' as const,
    };
    expect(computeComposerPopoverBounds(desktop)).toMatchObject({ left: 484, width: 264, bottom: 130 });
    const mobile = { ...desktop, vpW: 390, isMobile: true, cssZoom: 1, cardRect: { left: 12, top: 750, bottom: 880, width: 366 } };
    for (const buttonLeft of [16, 185, 310]) {
      const triggerRect = { left: buttonLeft, top: 820, width: 40 };
      expect(computeComposerPopoverBounds({ ...mobile, triggerRect })).toMatchObject({ left: 63, width: 264, bottom: 88 });
    }
  });

  it('keeps the menu inside a shifted visual viewport while the keyboard is moving', () => {
    const viewport = {
      vpW: 390, vpH: 400, vpOffsetTop: 90, windowInnerH: 844, isMobile: true,
      triggerRect: null, cardRect: { left: 12, top: 280, bottom: 380, width: 366 },
    };
    const aboveCard = computeComposerPopoverBounds(viewport)!;
    expect(aboveCard.bottom).toBe(844 - 280 + 8);
    expect(aboveCard.maxHeight).toBe(280 - 90 - 12 - 8);
    const behindKeyboard = computeComposerPopoverBounds({
      ...viewport, cardRect: { ...viewport.cardRect, top: 720, bottom: 820 },
    })!;
    expect(behindKeyboard.bottom).toBe(844 - (90 + 400) + 8);
    expect(behindKeyboard.maxHeight).toBe(400 - 64 - 8);
    const short = computeComposerPopoverBounds({
      ...viewport, vpH: 240, cardRect: { ...viewport.cardRect, top: 128, bottom: 218 },
    })!;
    expect(short.bottom).toBe(844 - (90 + 240) + 12);
    expect(short.maxHeight).toBe(330 - 12 - 218 - 8);
  });

  it('exempts buttons and interactive controls inside sheet headers from BottomSheet pointer drag capture', () => {
    const mockButton = {
      closest: (sel: string) => (sel.includes('button') ? {} : null),
    };
    const mockBlankHeader = {
      closest: () => null,
    };
    expect(isInteractiveDragExemptTarget(mockButton as unknown as EventTarget)).toBe(true);
    expect(isInteractiveDragExemptTarget(mockBlankHeader as unknown as EventTarget)).toBe(false);
    expect(isInteractiveDragExemptTarget(null)).toBe(false);
  });

  it('memoizes settings chunk preload and fires intentPreloadHandlers once on hover/touch', async () => {
    expect(isSettingsChunkReady()).toBe(false);
    const p1 = preloadSettingsPage();
    const p2 = preloadSettingsPage();
    expect(p1).toBe(p2);
    const mod = await p1;
    expect(mod.OsmatSettingsPage).toBeDefined();
    expect(isSettingsChunkReady()).toBe(true);

    let calls = 0;
    const handlers = intentPreloadHandlers(() => {
      calls += 1;
      return Promise.resolve();
    });
    handlers.onPointerEnter();
    handlers.onFocus();
    handlers.onTouchStart();
    expect(calls).toBe(1);
  });

  it('coalesces concurrent usage summary requests and serves instant SWR cache hits', async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          period: '7d',
          runners: [],
          aggregate: {
            period: '7d',
            calls: 12,
            sessions: 3,
            input: 1000,
            output: 500,
            cache_read: 4000,
            cache_write: 0,
            tokens: 1500,
            cost: 0.42,
            errors: 0,
            floor_out: 500,
            floor_ms: 1000,
            series: [],
            by: { model: [], agent: [], provider: [] },
            heat: [],
            session_rows: [],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const [a, b] = await Promise.all([
      fetchCachedUsageSummary('7d', false),
      fetchCachedUsageSummary('7d', false),
    ]);
    expect(fetchCalls).toBe(1);
    expect(a.ok).toBe(true);
    expect(b.data?.aggregate.cost).toBe(0.42);
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(1500);

    // Subsequent non-forced call hits fresh cache with 0 network calls
    const c = await fetchCachedUsageSummary('7d', false);
    expect(fetchCalls).toBe(1);
    expect(c.data?.aggregate.calls).toBe(12);

    // Force refresh bypasses cache
    await fetchCachedUsageSummary('7d', true);
    expect(fetchCalls).toBe(2);
  });

  it('marks 4+ option SegmentedControls scrollable and guards Magpie ARIA tabpanel & zero :3425/CF Access boundaries', () => {
    const html4 = renderToStaticMarkup(
      createElement(SegmentedControl<'a' | 'b' | 'c' | 'd'>, {
        ariaLabel: '4-tab test',
        value: 'a',
        onChange: () => {},
        options: [
          { value: 'a', label: '默认指令' },
          { value: 'b', label: '技能库', badge: '6' },
          { value: 'c', label: '长期记忆', badge: '0' },
          { value: 'd', label: '工具目录' },
        ],
      }),
    );
    expect(html4).toContain('is-scrollable');

    const html3 = renderToStaticMarkup(
      createElement(SegmentedControl<'light' | 'dark' | 'system'>, {
        ariaLabel: '3-radio test',
        value: 'light',
        onChange: () => {},
        options: [
          { value: 'system', label: '跟随系统' },
          { value: 'light', label: '浅色' },
          { value: 'dark', label: '深色' },
        ],
      }),
    );
    expect(html3).not.toContain('is-scrollable');

    const stubStore = {
      settings: { agentHubBaseUrl: '', hasAgentHubAuth: false },
      sessions: [],
      checkpoints: [],
      models: [],
      setSettingsOpen: () => {},
      pushToast: () => {},
    } as unknown as OsmatProductStore;

    const stubMagpie = {
      config: {
        enabled: true,
        baseUrl: '',
        effectiveBaseUrl: 'https://magpie.example.test',
        hasApiKey: true,
        hasCfAccessCredentials: false,
        enabledMcpServers: [],
        quotaRefreshMode: 'manual',
      },
      dashboard: null,
      window: '24h',
      setWindow: () => {},
      loadingConfig: false,
      loadingDashboard: false,
      refreshingQuotas: false,
      testing: false,
      saving: false,
      sheetOpen: false,
      setSheetOpen: () => {},
      configOpen: false,
      setConfigOpen: () => {},
      lastError: '',
      refreshConfig: async () => {},
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      saveConfig: async () => true,
      testConnection: async () => ({ ok: true }),
      toggleMcpServer: async () => {},
      callMcpTool: async () => ({ ok: true }),
    } as unknown as MagpiePluginStore;

    const magpieHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: stubStore,
          magpiePlugin: stubMagpie,
          onBackToChat: () => {},
        }),
      ),
    );
    expect(magpieHtml).toContain('role="tablist"');
    expect(magpieHtml).toContain('role="tabpanel"');
    expect(magpieHtml).toContain('aria-labelledby=');
    expect(magpieHtml).not.toContain(':3425');
    expect(magpieHtml).not.toContain('Cloudflare Access');

    const magpieSheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpiePluginSheet, {
          open: true,
          inline: true,
          onClose: () => {},
          onToast: () => {},
          onOpenTelemetry: () => {},
          magpiePlugin: {
            ...stubMagpie,
            config: {
              enabled: false,
              reusePrimaryEndpoint: false,
              baseUrl: '',
              effectiveBaseUrl: '',
              hasApiKey: false,
              apiKeyMasked: '',
              cfClientId: '',
              hasCfSecret: false,
              pinnedAccount: '',
              enabledMcpServers: [],
            },
            savingConfig: false,
            probeConnection: async () => ({ ok: true }),
            listMcpTools: async () => ({ ok: true, tools: [] }),
          } as never,
        }),
      ),
    );
    expect(magpieSheetHtml).not.toContain('Cloudflare Access');
    expect(magpieSheetHtml).not.toContain('CF-Access');
    expect(magpieSheetHtml).not.toContain(':3425');
  });

  it('enforces desktop vs mobile platform gating, right sidebar width clamping/resizer, vendor SVG matching, collapsed skills & Git popover', () => {
    expect(isMobilePlatformContext('windows', 'server-hub', false)).toBe(false);
    expect(isMobilePlatformContext('android', 'android-standalone', false)).toBe(true);
    expect(isMobilePlatformContext('windows', 'server-hub', true)).toBe(false);
    expect(isMobilePlatformContext('browser', 'browser-local', true)).toBe(true);
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke: async () => true } };
    expect(isMobilePlatformContext('windows', 'server-hub', true)).toBe(false);
    delete (globalThis as { window?: unknown }).window;

    expect(clampRightSidebarWidth(100)).toBe(RIGHT_SIDEBAR_MIN_WIDTH);
    expect(clampRightSidebarWidth(999)).toBe(RIGHT_SIDEBAR_MAX_WIDTH);
    expect(clampRightSidebarWidth(Number.NaN)).toBe(RIGHT_SIDEBAR_DEFAULT_WIDTH);
    expect(clampRightSidebarWidth(420)).toBe(420);

    const workspaceEntry: WorkspaceDirectoryEntry = {
      id: 'ws-cs',
      label: 'DemoSpace',
      path: 'D:/DemoSpace',
      exists: true,
      isGitRepo: true,
      gitBranch: 'main',
      gitDirtyCount: 3,
      gitAhead: 1,
      gitRepoName: 'tangwg/osmat',
      gitLastCommitHash: '1275eaf',
      gitLastCommitSubject: 'chore(release): release Osmat',
    };
    const baseStore = {
      connectionMode: 'server-hub',
      rightSidebarOpen: true,
      rightSidebarTab: 'review',
      rightSidebarWidth: 420,
      workspaces: [workspaceEntry],
      selectedWorkspacePath: 'D:/DemoSpace',
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic' }],
      selectedModelId: 'anthropic/claude-opus-4-6',
      settings: { startInstruction: '' },
      checkpoints: [],
      skills: [
        {
          id: 'codebase-surgical-refactor',
          name: 'Codebase Surgical Refactor',
          category: 'code',
          summary: 'Parallel glob/grep discovery.',
          enabled: true,
          autoLoad: true,
          builtin: true,
          requiresTools: ['read_file'],
          content: '# Playbook\n1. Never dump raw playbook.',
          scanStatus: 'clean',
          scanFindings: [],
          updatedAt: '2026-12-07T00:00:00Z',
        },
      ],
      memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
      hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
      setRightSidebarOpen: () => {},
      setRightSidebarWidth: () => {},
      pushToast: () => {},
      selectWorkspacePath: async () => {},
      refreshWorkspaceGit: async () => ({ ok: false, error: '', aborted: false }),
    } as unknown as OsmatProductStore;

    const desktopSidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatContextSidebar, { store: baseStore, isMobile: false, isOverlay: false }),
      ),
    );
    expect(desktopSidebarHtml).toContain('context-sidebar-resizer');
    expect(desktopSidebarHtml).toMatch(/<aside [^>]*id="osmat-context-sidebar"[^>]*><div role="separator"[^>]*aria-label="调整右侧栏宽度"/);
    expect(desktopSidebarHtml).toContain('width:420px');
    expect(desktopSidebarHtml).not.toContain('内置终端');
    expect(desktopSidebarHtml).not.toContain('设备协同');

    const mobileStore = {
      ...baseStore,
      connectionMode: 'android-standalone',
      rightSidebarTab: 'devices',
      hostCapabilities: { platform: 'android', workspaceRoot: '' },
    } as unknown as OsmatProductStore;
    const mobileSidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatContextSidebar, { store: mobileStore, isMobile: true, isOverlay: false }),
      ),
    );
    expect(mobileSidebarHtml).not.toContain('context-sidebar-resizer');
    expect(mobileSidebarHtml).not.toContain('内置终端');
    expect(mobileSidebarHtml).toContain('设备协同');
    expect(mobileSidebarHtml).not.toContain('辅助面板');

    const login = renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
      createElement(SettingsConnectionPanel, { store: baseStore, initialSubView: 'agenthub' })));
    expect(login).toMatch(/<input[^>]*aria-label="Account email"[^>]*autoComplete="username"/i);
    expect(login).toMatch(/<input[^>]*aria-label="Account password"[^>]*autoComplete="current-password"/i);
    const accountId = login.match(/role="group" aria-labelledby="([^"]+)"/)?.[1];
    expect(login).toContain(`id="${accountId}">Or Sign In with AgentHub Account`);

    const desktopNotifHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SettingsNotificationsPanel, { store: baseStore, prefs: DEFAULT_UI_PREFS, updateUiPrefs: () => {}, isMobile: false }),
      ),
    );
    expect(desktopNotifHtml).not.toContain('触感与振动反馈');
    expect(desktopNotifHtml).not.toContain('Firebase 手机推送 (FCM)');

    const mobileNotifHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SettingsNotificationsPanel, { store: mobileStore, prefs: DEFAULT_UI_PREFS, updateUiPrefs: () => {}, isMobile: true }),
      ),
    );
    expect(mobileNotifHtml).toContain('触感与振动反馈');
    expect(mobileNotifHtml).toContain('Firebase 手机推送 (FCM)');

    const skillsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(PromptSkillsMemoryPage, { store: baseStore, isMobile: false }),
      ),
    );
    expect(skillsHtml).toContain('Codebase Surgical Refactor');
    expect(skillsHtml).not.toContain('<pre');

    const gitPopoverHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ComposerWorkspaceMenu, {
          store: baseStore,
          currentWsPath: 'D:/DemoSpace',
          currentWsLabel: 'DemoSpace',
          activeWorkspace: workspaceEntry,
          initialMode: 'git',
          onClose: () => {},
        }),
      ),
    );
    expect(gitPopoverHtml).toContain('tangwg/osmat');
    expect(gitPopoverHtml).toContain('1275eaf');
    expect(gitPopoverHtml).toContain('↑1');

    expect(resolveModelVendorIcon('openrouter/anthropic/claude-opus-4-6')).toEqual({ icon: 'claude-color', color: true });
    expect(resolveModelVendorIcon('openai/gpt-5.4')).toEqual({ icon: 'openai', color: false });
    expect(resolveModelVendorIcon('openai/gpt-5.3-codex')).toEqual({ icon: 'codex-color', color: true });
    expect(resolveModelVendorIcon('o3-mini')).toEqual({ icon: 'openai', color: false });
    expect(resolveModelVendorIcon('google/gemini-2.5-pro')).toEqual({ icon: 'gemini-color', color: true });
    expect(resolveModelVendorIcon('deepseek/deepseek-r1')).toEqual({ icon: 'deepseek-color', color: true });
    expect(resolveModelVendorIcon('bailian/qwen3-coder-plus')).toEqual({ icon: 'qwen-color', color: true });
    expect(resolveModelVendorIcon('zhipu/glm-4.7')).toEqual({ icon: 'zhipu-color', color: true });
    expect(resolveModelVendorIcon('moonshot/kimi-k2')).toEqual({ icon: 'kimi', color: false });
    expect(resolveModelVendorIcon('xai/grok-3')).toEqual({ icon: 'grok', color: false });
    expect(resolveModelVendorIcon('mistral/codestral-latest')).toEqual({ icon: 'mistral-color', color: true });
    expect(resolveModelVendorIcon('minimax/MiniMax-M2.5')).toEqual({ icon: 'minimax-color', color: true });
    expect(resolveModelVendorIcon('volces/doubao-seed-1.6')).toEqual({ icon: 'doubao-color', color: true });
    expect(resolveModelVendorIcon('meta-llama/llama-3.3-70b')).toEqual({ icon: 'meta-color', color: true });
    expect(resolveModelVendorIcon('unknown-custom-model', 'ollama')).toEqual({ icon: 'ollama', color: false });
    expect(resolveModelVendorIcon('totally-unknown-x')).toBeNull();

    expect(renderToStaticMarkup(createElement(ModelVendorIcon, { modelId: 'anthropic/claude-opus-4-6', size: 15 }))).toContain('./icons/models/claude-color.svg');
    const monoHtml = renderToStaticMarkup(createElement(ModelVendorIcon, { modelId: 'openai/gpt-5.4', size: 15 }));
    expect(monoHtml).toContain('is-mono');
    expect(monoHtml).toContain('./icons/models/openai.svg');
  });

  it('renders DetailHelpToggletip with toggle popover action and aligns local and gateway SettingsLoadingShell navigation', () => {
    const tipHtml = renderToStaticMarkup(
      createElement(DetailHelpToggletip, {
        title: '自动压缩时机',
        detail: '上下文达到阈值后自动压缩旧对话',
        isEn: false,
      }),
    );
    expect(tipHtml.toLowerCase()).toContain('popovertargetaction="toggle"');
    expect(tipHtml).toContain('aria-expanded="false"');
    expect(tipHtml).toContain('role="tooltip"');
    expect(tipHtml).toContain('查看“自动压缩时机”完整说明');

    expect(renderToStaticMarkup(createElement(SettingsLoadingShell, { open: false, isMobile: false }))).toBe('');

    const desktopShellHtml = renderToStaticMarkup(
      createElement(SettingsLoadingShell, { open: true, isMobile: false }),
    );
    expect(desktopShellHtml).toContain('class="settings-md-body"');
    expect(desktopShellHtml).toContain('class="settings-md-nav"');
    expect(desktopShellHtml).toContain('class="settings-md-detail"');
    expect(desktopShellHtml).toContain('class="settings-md-detail-inner"');
    expect(desktopShellHtml).not.toContain('ht-settings-column');
    const navMatch = desktopShellHtml.match(/<aside class="settings-md-nav"[^>]*>([\s\S]*?)<\/aside>/);
    expect((navMatch?.[1].match(/osmat-skeleton-card/g) ?? []).length).toBe(8);
    const gatewayShell = renderToStaticMarkup(createElement(SettingsLoadingShell, { open: true, isMobile: false, gateway: true }));
    expect(gatewayShell.match(/<aside[^>]*>([\s\S]*?)<\/aside>/)?.[1].match(/osmat-skeleton-card/g)).toHaveLength(7);

    const mobileShellHtml = renderToStaticMarkup(
      createElement(SettingsLoadingShell, { open: true, isMobile: true }),
    );
    expect(mobileShellHtml).toContain('class="settings-md-body"');
    expect(mobileShellHtml).not.toContain('class="settings-md-nav"');
    expect(mobileShellHtml).toContain('class="settings-md-detail"');
    expect(mobileShellHtml).toContain('class="settings-md-detail-inner"');
  });

  it('supports symmetric left-drawer and right-sidebar mobile swipe open/close with scroller, gesture, and overlay guards', () => {
    class FakeElement {
      scrollWidth = 0;
      clientWidth = 0;
      parentElement: FakeElement | null = null;
      constructor(private readonly matchesScroller = false) {}
      closest(_selector: string): FakeElement | null {
        return this.matchesScroller ? this : null;
      }
    }
    (globalThis as { Element?: unknown }).Element = FakeElement;
    (globalThis as { document?: unknown }).document = { body: null, documentElement: null };

    const haptics: string[] = [];
    const listeners = new Map<string, Set<EventListener>>();
    const mockWin = {
      innerWidth: 390,
      OsmatAndroidBridge: { performHaptic: (kind: string) => haptics.push(kind) },
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { window?: unknown }).window = mockWin;

    const state = {
      drawerOpen: false,
      rightSidebarOpen: false,
      rightSidebarTab: 'review' as const,
      settingsOpen: false,
      commandPaletteOpen: false,
      checkpointsModalOpen: false,
    };
    const store = {
      get drawerOpen() { return state.drawerOpen; },
      get rightSidebarOpen() { return state.rightSidebarOpen; },
      get rightSidebarTab() { return state.rightSidebarTab; },
      get settingsOpen() { return state.settingsOpen; },
      get commandPaletteOpen() { return state.commandPaletteOpen; },
      get checkpointsModalOpen() { return state.checkpointsModalOpen; },
      setDrawerOpen: (open: boolean) => { state.drawerOpen = open; },
      setRightSidebarOpen: (open: boolean) => { state.rightSidebarOpen = open; },
      openContextSidebar: () => { state.rightSidebarOpen = true; },
    } as unknown as OsmatProductStore;

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) (fn as (e: unknown) => void)(event);
    };
    const swipe = (x1: number, y1: number, x2: number, y2: number, target: EventTarget | null = new FakeElement(false) as unknown as EventTarget) => {
      emit('touchstart', { touches: [{ clientX: x1, clientY: y1 }], timeStamp: 100, target });
      emit('touchmove', { touches: [{ clientX: (x1 + x2) / 2, clientY: (y1 + y2) / 2 }], timeStamp: 120, target });
      emit('touchend', { changedTouches: [{ clientX: x2, clientY: y2 }], timeStamp: 140, target });
    };

    const detach = attachMobileEdgeSwipeListeners(
      () => store,
      mockWin as unknown as Pick<Window, 'innerWidth' | 'addEventListener' | 'removeEventListener'>,
    );
    try {
      swipe(12, 320, 140, 324);
      expect(state.drawerOpen).toBe(true);
      swipe(220, 320, 80, 324);
      expect(state.drawerOpen).toBe(false);

      swipe(378, 320, 240, 324);
      expect(state.rightSidebarOpen).toBe(true);
      swipe(140, 320, 280, 324);
      expect(state.rightSidebarOpen).toBe(false);
      expect(state.drawerOpen).toBe(false);
      expect(haptics).toEqual(['light', 'light', 'light', 'light']);

      // Closing right sidebar from near left edge must not open left drawer
      state.rightSidebarOpen = true;
      swipe(12, 320, 160, 324);
      expect(state.rightSidebarOpen).toBe(false);
      expect(state.drawerOpen).toBe(false);

      // Horizontal scroller inside right sidebar stays exempt from swipe close
      state.rightSidebarOpen = true;
      swipe(120, 320, 280, 324, new FakeElement(true) as unknown as EventTarget);
      expect(state.rightSidebarOpen).toBe(true);

      // Vertical scroll disambiguation drops swipe
      swipe(140, 300, 210, 440);
      expect(state.rightSidebarOpen).toBe(true);

      // Multi-touch and touchcancel abort swipe
      emit('touchstart', { touches: [{ clientX: 140, clientY: 320 }, { clientX: 180, clientY: 320 }], timeStamp: 200, target: new FakeElement(false) });
      emit('touchend', { changedTouches: [{ clientX: 280, clientY: 320 }], timeStamp: 240, target: new FakeElement(false) });
      expect(state.rightSidebarOpen).toBe(true);

      emit('touchstart', { touches: [{ clientX: 140, clientY: 320 }], timeStamp: 300, target: new FakeElement(false) });
      emit('touchcancel', {});
      emit('touchend', { changedTouches: [{ clientX: 280, clientY: 320 }], timeStamp: 340, target: new FakeElement(false) });
      expect(state.rightSidebarOpen).toBe(true);

      // Active modal / overlay guards block swipe close
      for (const flag of ['settingsOpen', 'commandPaletteOpen', 'checkpointsModalOpen'] as const) {
        state[flag] = true;
        swipe(140, 320, 280, 324);
        expect(state.rightSidebarOpen).toBe(true);
        state[flag] = false;
      }
      const unregisterOverlay = registerOverlayBackHandler(() => {});
      try {
        swipe(140, 320, 280, 324);
        expect(state.rightSidebarOpen).toBe(true);
      } finally {
        unregisterOverlay();
      }
    } finally {
      detach();
    }
  });

  it('dismisses overlay right sidebar on Android Back in compact overlay and mobile modes while keeping desktop docked sidebar open', () => {
    const store = {
      commandPaletteOpen: false,
      checkpointsModalOpen: false,
      settingsOpen: false,
      findInChatOpen: false,
      drawerOpen: false,
      rightSidebarOpen: true,
      rightSidebarTab: 'files',
      setRightSidebarOpen(open: boolean) { this.rightSidebarOpen = open; },
      setDrawerOpen(open: boolean) { this.drawerOpen = open; },
    };
    const asStore = store as unknown as OsmatProductStore;

    expect(handleOsmatAndroidBack(asStore, false, true)).toBe(true);
    expect(store.rightSidebarOpen).toBe(false);
    expect(store.rightSidebarTab).toBe('files');

    store.rightSidebarOpen = true;
    expect(handleOsmatAndroidBack(asStore, false, false)).toBe(false);
    expect(store.rightSidebarOpen).toBe(true);

    expect(handleOsmatAndroidBack(asStore, true, false)).toBe(true);
    expect(store.rightSidebarOpen).toBe(false);
  });

  it('renders mobile vs desktop pure-black copy in SettingsAppearanceSection according to isMobile', () => {
    const baseProps = {
      themeMode: 'dark' as const,
      onThemeModeChange: () => {},
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: () => {},
      customMediaObjectUrl: '',
      setCustomMediaObjectUrl: () => {},
      onToast: () => {},
      settingsOpen: true,
    };
    const mobileZh = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(SettingsAppearanceSection, { ...baseProps, isMobile: true })),
    );
    expect(mobileZh).toContain('纯黑深色底板');
    expect(mobileZh).not.toContain('纯黑深色背景 (OLED)');

    const desktopZh = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(SettingsAppearanceSection, { ...baseProps, isMobile: false })),
    );
    expect(desktopZh).toContain('纯黑深色背景 (OLED)');

    const mobileEn = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(SettingsAppearanceSection, { ...baseProps, isMobile: true })),
    );
    expect(mobileEn).toContain('Pure Black Dark Mode');
    expect(mobileEn).not.toContain('Pure Black Dark Mode (OLED)');
  });

  it('matches default wallpaper contrast and baseline ink rules for both mobile h1 and desktop h2 welcome headings', () => {
    const fakeStore = {
      connectionMode: 'platform-gateway',
      bootstrapped: true,
      magpieConnected: true,
      models: [],
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      setSettingsOpen: () => {},
    } as unknown as OsmatProductStore;

    const mobileHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(OsmatWelcome, { store: fakeStore, isMobile: true })),
    );
    const desktopHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(OsmatWelcome, { store: fakeStore, isMobile: false })),
    );
    expect(mobileHtml).toMatch(/<div class="remote-welcome is-minimal-home">[\s\S]*<h1 class="welcome-minimal-title">/);
    expect(desktopHtml).toMatch(/<div class="remote-welcome is-minimal-home">[\s\S]*<h2 class="welcome-minimal-title">/);

    const webRoot = resolve(import.meta.dirname, '..');
    const parseCssBlocks = (css: string) =>
      Array.from(css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]+)\}/g), (m) => ({
        selector: m[1].trim().replace(/\s+/g, ' '),
        body: m[2].trim(),
      }));

    const backdropBlocks = parseCssBlocks(readFileSync(resolve(webRoot, 'src/styles/acrylic-and-backdrop.css'), 'utf8'));
    const contrastBlock = backdropBlocks.find((b) =>
      b.selector.startsWith(':root[data-backdrop-kind="default"] :is(') &&
      /color:\s*#f8fbf9\b/i.test(b.body) &&
      /text-shadow:\s*0 2px 14px rgba\(10, 14, 24, 0\.78\),\s*0 1px 3px rgba\(8, 12, 22, 0\.86\)/i.test(b.body),
    );
    expect(contrastBlock).toBeDefined();
    expect(contrastBlock!.body).not.toMatch(/!\s*important/i);
    const isArgs = contrastBlock!.selector.match(/:is\(([^)]+)\)/)?.[1].split(',').map((s) => s.trim()) ?? [];
    expect(isArgs).toEqual(expect.arrayContaining(['.remote-welcome h1', '.remote-welcome h2', '.welcome-minimal-title', '.ht-section-label']));

    const composerBlocks = parseCssBlocks(readFileSync(resolve(webRoot, 'src/styles/remote-timeline-composer.css'), 'utf8'));
    const baselineBlock = composerBlocks.find((b) =>
      b.selector === '.remote-welcome :is(h1, h2)' && /color:\s*var\(--remote-ink\)/i.test(b.body),
    );
    expect(baselineBlock).toBeDefined();
  });
});
