/**
 * WCAG 2.2 Accessibility Regression Tests for Document Metadata & Heading Semantics
 * (`a11y-metadata-and-headings.test.ts`).
 * Covers SC 3.1.1 (Language of Page), SC 2.4.2 (Page Titled), and SC 1.3.1 (Info and Relationships).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { ModalDialog } from '../src/components/Primitives';
import { RemoteDesktopStatusCard } from '../src/components/RemoteDesktopStageChrome';
import { readStoredUiPrefs } from '../src/state/uiPreferences';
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
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function runThemeBoot({
  search = '',
  storage = {},
}: {
  search?: string;
  storage?: Record<string, string>;
}) {
  const bootCode = readFileSync(resolve(WEB_ROOT, 'public/theme-boot.js'), 'utf8');
  const localStorage = createMockStorage(storage);
  const styleProps = new Map<string, string>();
  const root = {
    lang: 'zh-CN',
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (k: string, v: string) => styleProps.set(k, v),
    },
  };
  const sandbox = {
    window: {
      location: { search },
      matchMedia: () => ({ matches: false }),
    },
    document: {
      documentElement: root,
      querySelector: () => ({ setAttribute: () => {} }),
    },
    localStorage,
    URLSearchParams,
  };
  vm.runInNewContext(bootCode, sandbox);
  return { root, localStorage, styleProps };
}

describe('Pre-paint language synchronization (theme-boot.js)', () => {
  it('sets <html lang="en"> from osmat.v24.ui-prefs before first paint', () => {
    const { root } = runThemeBoot({
      storage: { [UI_PREFS_STORAGE_KEY]: JSON.stringify({ locale: 'en' }) },
    });
    expect(root.lang).toBe('en');
  });

  it('falls back to legacy osmat.v26.ui-prefs when v24 prefs are absent', () => {
    const { root } = runThemeBoot({
      storage: { [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }) },
    });
    expect(root.lang).toBe('en');
  });

  it('honors ?lang=en query parameter over stored zh locale', () => {
    const { root } = runThemeBoot({
      search: '?lang=en',
      storage: { [UI_PREFS_STORAGE_KEY]: JSON.stringify({ locale: 'zh' }) },
    });
    expect(root.lang).toBe('en');
  });

  it('defaults to zh-CN when no locale is stored', () => {
    const { root } = runThemeBoot({});
    expect(root.lang).toBe('zh-CN');
  });
});

describe('Document metadata helpers & locale storage reconciliation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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
    const localStorage = createMockStorage({
      [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }),
    });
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

  it('resolves localized gateway titles for all authentication and boot routes', () => {
    expect(resolveGatewayDocumentTitle('signin', 'en')).toBe('Sign in | Osmat');
    expect(resolveGatewayDocumentTitle('signin', 'zh')).toBe('登录 | Osmat');
    expect(resolveGatewayDocumentTitle('setup', 'en')).toBe('Create Administrator Account | Osmat');
    expect(resolveGatewayDocumentTitle('setup', 'zh')).toBe('初始化管理员账号 | Osmat');
    expect(resolveGatewayDocumentTitle('forgot-password', 'en')).toBe('Reset Password | Osmat');
    expect(resolveGatewayDocumentTitle('verify-email', 'en')).toBe('Verify Email | Osmat');
    expect(resolveGatewayDocumentTitle('reset-password', 'en')).toBe('Reset Password | Osmat');
    expect(resolveGatewayDocumentTitle('gateway-error', 'en')).toBe('Gateway Unavailable | Osmat');
    expect(resolveGatewayDocumentTitle('boot', 'en')).toBe('Connecting | Osmat');
  });

  it('resolves localized workspace titles and prioritizes Settings while open', () => {
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'en',
        settingsOpen: false,
        primaryStage: 'dovet',
      }),
    ).toBe('Dovet Transfer | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'zh',
        settingsOpen: false,
        primaryStage: 'dovet',
      }),
    ).toBe('Dovet 跨端互传 | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'en',
        settingsOpen: false,
        primaryStage: 'magpie',
      }),
    ).toBe('Magpie Console | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'zh',
        settingsOpen: false,
        primaryStage: 'magpie',
      }),
    ).toBe('Magpie 控制台 | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'en',
        settingsOpen: true,
        primaryStage: 'dovet',
        remoteSessionTitle: 'Build Sprint',
      }),
    ).toBe('Settings | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'zh',
        settingsOpen: true,
        primaryStage: 'local',
        localSessionTitle: '会话一',
      }),
    ).toBe('设置 | Osmat');
    expect(
      resolveWorkspaceDocumentTitle({
        locale: 'en',
        settingsOpen: false,
        primaryStage: 'local',
        localSessionTitle: 'Release Checklist',
      }),
    ).toBe('Release Checklist | Osmat');
  });
});

describe('Modal dialog headings & view heading outlines', () => {
  it('renders ModalDialog title as <h2> referenced by aria-labelledby with zero <h1> inside <dialog>', () => {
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
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(OsmatWelcome, { store: fakeStore, isMobile: true }),
      ),
    );
    expect(mobileHtml).toMatch(/<h1 class="welcome-minimal-title">/);
    expect(mobileHtml).not.toMatch(/<h2[\s>]/);

    const desktopHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(OsmatWelcome, { store: fakeStore, isMobile: false }),
      ),
    );
    expect(desktopHtml).toMatch(/<h2 class="welcome-minimal-title">/);
    expect(desktopHtml).not.toMatch(/<h1[\s>]/);
  });

  it('renders RemoteDesktopStatusCard heading as <h2> with .rd-connect-card-title', () => {
    const html = renderToStaticMarkup(
      createElement(RemoteDesktopStatusCard, {
        deviceName: 'Studio PC',
        connecting: true,
        statusText: 'Connecting…',
        errorText: '',
        isEn: true,
        onRetry: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain('<h2 class="rd-connect-card-title">Studio PC · Remote Control</h2>');
    expect(html).not.toMatch(/<h3[\s>]/);
  });

  it('enforces zero <h1> inside custom dialogs, sequential headings, and class-based CSS selectors', () => {
    const cmdkSrc = readFileSync(resolve(WEB_ROOT, 'src/components/CommandPaletteAndCheckpoints.tsx'), 'utf8');
    expect(cmdkSrc).toContain('<h2 id="osmat-cmdk-title"');
    expect(cmdkSrc).toContain('<h2 id="osmat-checkpoints-title"');
    expect(cmdkSrc).not.toMatch(/<h1[\s>]/);

    const localIntSrc = readFileSync(resolve(WEB_ROOT, 'src/components/LocalIntegrationPromptDialog.tsx'), 'utf8');
    expect(localIntSrc).toContain('<h2 id={titleId} className="local-int-dialog-title">');
    expect(localIntSrc).not.toMatch(/<h1[\s>]/);

    const collabSrc = readFileSync(resolve(WEB_ROOT, 'src/components/ContextCollabPanel.tsx'), 'utf8');
    expect(collabSrc).toContain('<h2 id={discardTitleId} className="ctx-collab-dialog-title">');
    expect(collabSrc).not.toMatch(/<h1[\s>]/);

    const rdStageSrc = readFileSync(resolve(WEB_ROOT, 'src/components/RemoteDesktopStage.tsx'), 'utf8');
    expect(rdStageSrc).toContain('<h1 id={stageTitleId} className="visually-hidden">{stageTitle}</h1>');

    const promptPageSrc = readFileSync(resolve(WEB_ROOT, 'src/components/PromptSkillsMemoryPage.tsx'), 'utf8');
    expect(promptPageSrc).toMatch(/<h2[^>]*>\{groupName\}（\{items\.length\}）<\/h2>/);
    expect(promptPageSrc).not.toMatch(/<h3[\s>]/);

    const shellCss = readFileSync(resolve(WEB_ROOT, 'src/styles/shell-settings-v26.css'), 'utf8');
    expect(shellCss).toContain('.welcome-minimal-hero .welcome-minimal-title');
    expect(shellCss).not.toContain('.welcome-minimal-hero h2');

    const deviceCss = readFileSync(resolve(WEB_ROOT, 'src/styles/device-remote.css'), 'utf8');
    expect(deviceCss).toContain('.rd-connect-card .rd-connect-card-title');
    expect(deviceCss).not.toContain('.rd-connect-card h3');
  });
});
