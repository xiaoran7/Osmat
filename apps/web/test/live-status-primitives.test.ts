/**
 * WCAG 2.2 SC 4.1.3 Live-Region Primitives & Component Accessibility Tests (`live-status-primitives.test.ts`).
 * Verifies:
 * - `LiveStatusRegion` & `StatusBanner` exported from `Primitives.tsx`
 * - Polite (`role="status"`, `aria-live="polite"`, `aria-atomic="true"`) vs Assertive (`role="alert"`, `aria-live="assertive"`, `aria-atomic="true"`)
 * - Persistent mounting for polite regions before dynamic text changes
 * - Visually-hidden mode and existing CSS variant preservation across migrated components
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { MagpieStage } from '../src/components/MagpieStage';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { LiveStatusRegion, StatusBanner } from '../src/components/Primitives';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activePage: 'chat',
    sidebarCollapsed: false,
    sidebarWidth: 268,
    drawerOpen: false,
    sessions: [
      {
        sessionId: 'sess-1',
        title: '测试会话',
        createdAt: '2026-12-22T10:00:00Z',
        updatedAt: '2026-12-22T10:00:00Z',
        pinned: false,
        workspacePath: '/tmp/demo',
        modelId: 'gpt-5',
        messageCount: 2,
      },
    ],
    activeSessionId: 'sess-1',
    activeSession: {
      sessionId: 'sess-1',
      title: '测试会话',
      modelId: 'gpt-5',
      todos: [],
      entries: [
        {
          id: 'e-1',
          parentId: null,
          timestamp: '2026-12-22T10:00:00Z',
          kind: 'user',
          harnessMode: 'plan',
          content: 'Hello accessibility world',
        },
        {
          id: 'e-2',
          parentId: 'e-1',
          timestamp: '2026-12-22T10:00:02Z',
          kind: 'assistant',
          harnessMode: 'plan',
          content: 'Live regions announce updates without moving focus.',
        },
      ],
    },
    checkpoints: [],
    sessionHistory: 'ready',
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    commandPaletteOpen: true,
    skills: [],
    models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai' }],
    settings: {
      upstreamBaseUrl: 'http://127.0.0.1:3425',
      defaultModelId: 'gpt-5',
      defaultHarnessMode: 'plan',
      defaultReasoningEffort: 'medium',
      workspacePath: '/tmp/demo',
    },
    hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp/demo', adbDevicesCount: 1 },
    connectionMode: 'hub-local',
    selectSession: async () => {},
    createSession: async () => null,
    setFindInChatOpen: () => {},
    setFindInChatQuery: () => {},
    setCommandPaletteOpen: () => {},
    setActivePage: () => {},
    setSettingsOpen: () => {},
    setCheckpointsModalOpen: () => {},
    refreshBootstrap: async () => {},
    exportSessionMarkdown: async () => {},
    pushToast: () => {},
    invokeShizukuAction: async () => ({ ok: true }),
    invokeMediaAction: async () => ({ ok: true }),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function createStubMagpieStore(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: {
      enabled: true,
      reusePrimaryEndpoint: true,
      baseUrl: 'https://magpie.example.test',
      effectiveBaseUrl: 'https://magpie.example.test',
      hasApiKey: true,
      apiKeyMasked: 'sk-***',
      cfClientId: '',
      hasCfSecret: false,
      pinnedAccount: '',
      enabledMcpServers: [],
    },
    dashboard: {
      ok: true,
      heldKeyMode: false,
      quotas: [],
      usageWindows: [],
      accounts: [],
      trace: [],
      mcpServers: [],
    },
    loadingDashboard: false,
    savingConfig: false,
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => true,
    listMcpTools: async () => ({ ok: true, tools: [] }),
    ...overrides,
  } as unknown as MagpiePluginStore;
}

describe('LiveStatusRegion and StatusBanner primitives', () => {
  it('maps polite and assertive modes to WCAG ARIA22 / ARIA19 roles with aria-atomic="true"', () => {
    const politeHtml = renderToStaticMarkup(
      createElement(LiveStatusRegion, { politeness: 'polite', message: '3 matches found' }),
    );
    expect(politeHtml).toBe('<div role="status" aria-live="polite" aria-atomic="true">3 matches found</div>');

    const assertiveHtml = renderToStaticMarkup(
      createElement(LiveStatusRegion, { politeness: 'assertive', message: 'Connection failed' }),
    );
    expect(assertiveHtml).toBe('<div role="alert" aria-live="assertive" aria-atomic="true">Connection failed</div>');
  });

  it('stays persistently mounted when empty and supports visuallyHidden mode', () => {
    const emptyHidden = renderToStaticMarkup(
      createElement(LiveStatusRegion, { politeness: 'polite', visuallyHidden: true, message: '' }),
    );
    expect(emptyHidden).toBe('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');
  });

  it('renders StatusBanner variants with exact existing CSS classes and tone-matched politeness', () => {
    const statTile = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'stat-tile', politeness: 'assertive' }, 'Fetch failed'),
    );
    expect(statTile).toContain('role="alert"');
    expect(statTile).toContain('aria-live="assertive"');
    expect(statTile).toContain('aria-atomic="true"');
    expect(statTile).toContain('class="stat-tile"');

    const mpInfo = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'mp-notice', tone: 'info' }, 'Read-only key'),
    );
    expect(mpInfo).toContain('role="status"');
    expect(mpInfo).toContain('aria-live="polite"');
    expect(mpInfo).toContain('class="mp-notice is-info"');

    const mpWarn = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'mp-notice', tone: 'warn' }, 'Upstream error'),
    );
    expect(mpWarn).toContain('role="alert"');
    expect(mpWarn).toContain('aria-live="assertive"');
    expect(mpWarn).toContain('class="mp-notice is-warn"');

    const probeOk = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'probe', tone: 'ok' }, 'Connected'),
    );
    expect(probeOk).toContain('role="status"');
    expect(probeOk).toContain('aria-live="polite"');
    expect(probeOk).toContain('class="mp-probe-box is-ok"');

    const probeErr = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'probe', tone: 'error' }, 'Unreachable'),
    );
    expect(probeErr).toContain('role="alert"');
    expect(probeErr).toContain('aria-live="assertive"');
    expect(probeErr).toContain('class="mp-probe-box is-err"');

    const gateDanger = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'gate-callout-danger' }, 'Cashier blocked'),
    );
    expect(gateDanger).toContain('role="alert"');
    expect(gateDanger).toContain('aria-live="assertive"');
    expect(gateDanger).toContain('class="gate-callout gate-callout-danger"');

    const hiddenBanner = renderToStaticMarkup(
      createElement(StatusBanner, { variant: 'probe', tone: 'ok', visuallyHidden: true }),
    );
    expect(hiddenBanner).toBe('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');
  });
});

describe('Migrated Osmat components live-region semantics', () => {
  it('OsmatRemoteTimeline mounts a persistent polite live region and announces localized search counts', () => {
    const idleHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: createStubStore({ findInChatOpen: false, findInChatQuery: '' }),
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
        }),
      ),
    );
    expect(idleHtml).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');

    const matchedEnHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: createStubStore({ findInChatOpen: true, findInChatQuery: 'accessibility' }),
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
        }),
      ),
    );
    expect(matchedEnHtml).toContain('<span class="pill tabular" aria-hidden="true">1</span>');
    expect(matchedEnHtml).toContain(
      '<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">1 match for &quot;accessibility&quot;</div>',
    );

    const zeroZhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: createStubStore({ findInChatOpen: true, findInChatQuery: '不存在的关键词' }),
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
        }),
      ),
    );
    expect(zeroZhHtml).toContain('class="remote-notice"');
    expect(zeroZhHtml).toContain(
      '<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">未在当前对话中找到与 &quot;不存在的关键词&quot; 匹配的内容</div>',
    );
  });

  it('CommandPaletteModal mounts a sibling polite LiveStatusRegion outside role="listbox"', () => {
    const html = renderToStaticMarkup(
      createElement(CommandPaletteModal, { store: createStubStore() }),
    );
    const listboxCloseIdx = html.indexOf('role="listbox"');
    const statusIdx = html.indexOf('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');
    expect(listboxCloseIdx).toBeGreaterThan(-1);
    expect(statusIdx).toBeGreaterThan(listboxCloseIdx);
    expect(html.slice(statusIdx)).toContain('</dialog>');
  });

  it('MagpiePluginSheet keeps a persistent polite probe StatusBanner mounted before probing', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpiePluginSheet, {
          open: true,
          inline: true,
          onClose: () => {},
          onToast: () => {},
          onOpenTelemetry: () => {},
          magpiePlugin: createStubMagpieStore(),
        }),
      ),
    );
    expect(html).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');
  });

  it('MagpieStage uses role="status" for .mp-notice.is-info and role="alert" for .mp-notice.is-warn', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: createStubStore(),
          magpiePlugin: createStubMagpieStore({
            dashboard: {
              ok: false,
              heldKeyMode: true,
              error: 'Gateway 503',
              quotas: [],
              usageWindows: [],
              accounts: [],
              trace: [],
              mcpServers: [],
            } as MagpiePluginStore['dashboard'],
          }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(html).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="mp-notice is-info">');
    expect(html).toContain('<div role="alert" aria-live="assertive" aria-atomic="true" class="mp-notice is-warn">');
    expect(html).toContain('Gateway 503');
  });

  it('DevicesAndNodesPage mounts a persistent polite LiveStatusRegion for empty-state statusMessage', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DevicesAndNodesPage, {
          store: createStubStore({
            hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp/demo', adbDevicesCount: 1 },
          }),
        }),
      ),
    );
    expect(html).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');
  });
});
