/**
 * WCAG 2.2 Accessibility Regression Tests for Document Metadata, Headings & Live Regions
 * (`a11y-metadata-and-headings.test.ts`).
 * Covers SC 3.1.1 (Language), SC 2.4.2 (Page Title), SC 1.3.1 (Headings), and SC 4.1.3 (Live Status).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { MagpieStage } from '../src/components/MagpieStage';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { ModalDialog } from '../src/components/Primitives';
import { DEFAULT_UI_PREFS, readStoredUiPrefs } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';
import {
  LEGACY_GATEWAY_LOCALE_KEY,
  UI_PREFS_STORAGE_KEY,
  persistStoredLocale,
  readStoredLocale,
  resolveDocumentLang,
  resolveGatewayDocumentTitle,
  resolveWorkspaceDocumentTitle,
  syncDocumentLanguage,
} from '../src/utils/useDocumentMetadata';

const WEB_ROOT = resolve(import.meta.dirname, '..');

function createMockStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  };
}

function runThemeBoot({ search = '', storage = {} }: { search?: string; storage?: Record<string, string> }) {
  const bootCode = readFileSync(resolve(WEB_ROOT, 'public/theme-boot.js'), 'utf8');
  const localStorage = createMockStorage(storage);
  const styleProps = new Map<string, string>();
  const root = {
    lang: 'zh-CN',
    dataset: {} as Record<string, string>,
    style: { setProperty: (k: string, v: string) => styleProps.set(k, v) },
  };
  vm.runInNewContext(bootCode, {
    window: { location: { search }, matchMedia: () => ({ matches: false }) },
    document: { documentElement: root, querySelector: () => ({ setAttribute: () => {} }) },
    localStorage,
    URLSearchParams,
  });
  return { root, localStorage, styleProps };
}

describe('Pre-paint language synchronization (theme-boot.js)', () => {
  it('syncs <html lang> from osmat.v24.ui-prefs, legacy osmat.v26.ui-prefs, ?lang=en, and default zh-CN', () => {
    expect(runThemeBoot({ storage: { [UI_PREFS_STORAGE_KEY]: JSON.stringify({ locale: 'en' }) } }).root.lang).toBe('en');
    expect(runThemeBoot({ storage: { [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }) } }).root.lang).toBe('en');
    expect(runThemeBoot({ search: '?lang=en', storage: { [UI_PREFS_STORAGE_KEY]: JSON.stringify({ locale: 'zh' }) } }).root.lang).toBe('en');
    expect(runThemeBoot({}).root.lang).toBe('zh-CN');
  });
});

describe('Document metadata helpers & locale storage reconciliation', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('syncs document.documentElement.lang for en and zh locales', () => {
    const fakeDoc = { documentElement: { lang: 'zh-CN' } };
    vi.stubGlobal('document', fakeDoc);
    expect(resolveDocumentLang('en')).toBe('en');
    expect(resolveDocumentLang('zh')).toBe('zh-CN');
    syncDocumentLanguage('en');
    expect(fakeDoc.documentElement.lang).toBe('en');
    syncDocumentLanguage('zh');
    expect(fakeDoc.documentElement.lang).toBe('zh-CN');
  });

  it('reconciles osmat.v24.ui-prefs and legacy osmat.v26.ui-prefs without losing preferences', () => {
    const localStorage = createMockStorage({ [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }) });
    vi.stubGlobal('window', { localStorage });

    expect(readStoredLocale()).toBe('en');
    expect(readStoredUiPrefs().locale).toBe('en');

    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ locale: 'zh', accent: 'blue' }));
    persistStoredLocale('en');
    expect(localStorage.getItem(LEGACY_GATEWAY_LOCALE_KEY)).toBeNull();
    const persisted = JSON.parse(localStorage.getItem(UI_PREFS_STORAGE_KEY) || '{}') as Record<string, unknown>;
    expect(persisted.locale).toBe('en');
    expect(persisted.accent).toBe('blue');
    expect(readStoredLocale()).toBe('en');
  });

  it('resolves localized gateway and workspace titles (using Magpie Gateway, not Magpie Console)', () => {
    expect(resolveGatewayDocumentTitle('signin', 'en')).toBe('Sign in | Osmat');
    expect(resolveGatewayDocumentTitle('signin', 'zh')).toBe('登录 | Osmat');
    expect(resolveGatewayDocumentTitle('setup', 'en')).toBe('Create Administrator Account | Osmat');
    expect(resolveGatewayDocumentTitle('forgot-password', 'en')).toBe('Reset Password | Osmat');
    expect(resolveGatewayDocumentTitle('verify-email', 'en')).toBe('Verify Email | Osmat');
    expect(resolveGatewayDocumentTitle('reset-password', 'en')).toBe('Reset Password | Osmat');
    expect(resolveGatewayDocumentTitle('gateway-error', 'en')).toBe('Gateway Unavailable | Osmat');
    expect(resolveGatewayDocumentTitle('boot', 'en')).toBe('Connecting | Osmat');

    expect(resolveWorkspaceDocumentTitle({ locale: 'en', settingsOpen: false, primaryStage: 'dovet' })).toBe('Dovet Transfer | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'zh', settingsOpen: false, primaryStage: 'dovet' })).toBe('Dovet 跨端互传 | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'en', settingsOpen: false, primaryStage: 'magpie' })).toBe('Magpie Gateway | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'zh', settingsOpen: false, primaryStage: 'magpie' })).toBe('Magpie 控制台 | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'en', settingsOpen: true, primaryStage: 'dovet', remoteSessionTitle: 'Build Sprint' })).toBe('Settings | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'zh', settingsOpen: true, primaryStage: 'local', localSessionTitle: '会话一' })).toBe('设置 | Osmat');
    expect(resolveWorkspaceDocumentTitle({ locale: 'en', settingsOpen: false, primaryStage: 'local', localSessionTitle: 'Release Checklist' })).toBe('Release Checklist | Osmat');
  });
});

describe('Modal dialog headings, view heading outlines & lightweight live regions', () => {
  it('renders ModalDialog title as <h2> with zero <h1> inside <dialog>', () => {
    const html = renderToStaticMarkup(
      createElement(
        ModalDialog,
        { open: true, titleId: 'confirm-action-title', title: 'Confirm Action', onClose: () => {} },
        createElement('p', null, 'Body content'),
      ),
    );
    expect(html).toContain('aria-labelledby="confirm-action-title"');
    expect(html).toContain('<h2 id="confirm-action-title"');
    expect(html).not.toMatch(/<h1[\s>]/);
  });

  it('renders OsmatWelcome hero heading as <h1> on mobile and <h2> on desktop using .welcome-minimal-title', () => {
    const fakeStore = {
      connectionMode: 'platform-gateway',
      magpieConnected: true,
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      setSettingsOpen: () => {},
    } as unknown as OsmatProductStore;

    const mobileHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(OsmatWelcome, { store: fakeStore, isMobile: true })),
    );
    expect(mobileHtml).toMatch(/<h1 class="welcome-minimal-title">/);
    expect(mobileHtml).not.toMatch(/<h2[\s>]/);

    const desktopHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(OsmatWelcome, { store: fakeStore, isMobile: false })),
    );
    expect(desktopHtml).toMatch(/<h2 class="welcome-minimal-title">/);
    expect(desktopHtml).not.toMatch(/<h1[\s>]/);
  });

  it('enforces zero <h1> inside custom/remote dialogs and sequential headings in PromptSkillsMemoryPage', () => {
    for (const rel of [
      'src/components/CommandPaletteAndCheckpoints.tsx',
      'src/components/LocalIntegrationPromptDialog.tsx',
      'src/components/ContextCollabPanel.tsx',
      'src/components/RemoteDesktopStage.tsx',
    ]) {
      const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8');
      expect(src).not.toMatch(/<h1[\s>]/);
    }
    const promptPageSrc = readFileSync(resolve(WEB_ROOT, 'src/components/PromptSkillsMemoryPage.tsx'), 'utf8');
    expect(promptPageSrc).toMatch(/<h2[^>]*>\{groupName\}（\{items\.length\}）<\/h2>/);
    expect(promptPageSrc).not.toMatch(/<h3[\s>]/);

    const shellCss = readFileSync(resolve(WEB_ROOT, 'src/styles/shell-settings-v26.css'), 'utf8');
    expect(shellCss).toContain('.welcome-minimal-hero .welcome-minimal-title');
    expect(shellCss).not.toContain('.welcome-minimal-hero h2');
  });

  it('mounts persistent polite search status region in OsmatRemoteTimeline and keeps CommandPalette empty state outside role="listbox"', () => {
    const baseStore = {
      activePage: 'chat',
      sessions: [],
      activeSessionId: 'sess-1',
      activeSession: {
        sessionId: 'sess-1',
        title: 'Demo',
        modelId: 'gpt-5',
        todos: [],
        entries: [
          { id: 'e-1', parentId: null, timestamp: '2026-12-22T10:00:00Z', kind: 'user', harnessMode: 'plan', content: 'Hello accessibility world' },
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
      settings: { upstreamBaseUrl: '', defaultModelId: 'gpt-5', defaultHarnessMode: 'plan', defaultReasoningEffort: 'medium', workspacePath: '/tmp' },
      hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp', adbDevicesCount: 0 },
      connectionMode: 'hub-local',
      setFindInChatOpen: () => {},
      setFindInChatQuery: () => {},
      setCommandPaletteOpen: () => {},
      pushToast: () => {},
    } as unknown as OsmatProductStore;

    const idleHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(OsmatRemoteTimeline, { store: baseStore, isMobile: false, chatPrefs: DEFAULT_UI_PREFS.chat })),
    );
    expect(idleHtml).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden"></div>');

    const matchedEnHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: { ...baseStore, findInChatOpen: true, findInChatQuery: 'accessibility' } as unknown as OsmatProductStore,
          isMobile: false,
          chatPrefs: DEFAULT_UI_PREFS.chat,
        }),
      ),
    );
    expect(matchedEnHtml).toContain('<span class="pill tabular timeline-find-count" aria-hidden="true">1 / 1</span>');
    expect(matchedEnHtml).toContain('<div role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">1 match for &quot;accessibility&quot;</div>');

    const paletteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, { store: baseStore, themeMode: 'light', onToggleQuickTheme: () => {} }),
      ),
    );
    expect(paletteHtml).toContain('role="listbox"');

    const magpieHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: baseStore,
          magpiePlugin: {
            config: { enabled: true, reusePrimaryEndpoint: true, baseUrl: 'https://m.test', effectiveBaseUrl: 'https://m.test', hasApiKey: true, apiKeyMasked: 'sk-***', cfClientId: '', hasCfSecret: false, pinnedAccount: '', enabledMcpServers: [] },
            dashboard: { ok: false, heldKeyMode: true, error: 'Gateway 503', quotas: [], usageWindows: [], accounts: [], trace: [], mcpServers: [] },
            loadingDashboard: false,
            savingConfig: false,
            saveConfig: async () => true,
            probeConnection: async () => ({ ok: true }),
            refreshDashboard: async () => {},
            refreshQuotas: async () => true,
            listMcpTools: async () => ({ ok: true, tools: [] }),
          } as unknown as MagpiePluginStore,
          onBackToChat: () => {},
        }),
      ),
    );
    expect(magpieHtml).toContain('<div class="mp-notice is-info" role="status">');
    expect(magpieHtml).toContain('<div class="mp-notice is-warn" role="alert">');
  });
});
