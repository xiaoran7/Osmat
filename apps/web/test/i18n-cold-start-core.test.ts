/**
 * Un-preloaded cold-start regression tests for core i18n catalogs (`i18n-cold-start-core.test.ts`).
 * Explicitly clears `globalThis.__OSMAT_TEST_I18N_PRELOAD__` and avoids importing any
 * `register*Messages` slice so missing core keys cannot be masked by Vitest's global preload.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalSessionStoreActions } from '../src/components/LocalSessionActions';
import type { OsmatLocale } from '../src/i18n/messageCatalogStore';

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

type GlobalWithPreload = typeof globalThis & {
  __OSMAT_TEST_I18N_PRELOAD__?: { zh: Record<string, unknown>; en: Record<string, unknown> };
  localStorage?: Storage;
  document?: Document;
  window?: Window & typeof globalThis;
};

const savedPreload = (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;
const savedLocalStorage = (globalThis as GlobalWithPreload).localStorage;
const savedDocument = (globalThis as GlobalWithPreload).document;
const savedWindow = (globalThis as GlobalWithPreload).window;

function stubThemeStorage(theme: 'light' | 'dark'): void {
  const data = new Map<string, string>([['osmat-theme', theme]]);
  (globalThis as GlobalWithPreload).window = {
    location: { search: '' },
    matchMedia: () => ({ matches: theme === 'dark' }),
  } as unknown as Window & typeof globalThis;
  (globalThis as GlobalWithPreload).localStorage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

function makeDummySession(): PersistentChatSession {
  return {
    sessionId: 'sess-cold-start-1',
    title: 'Cold Start Session',
    pinned: false,
    archived: false,
    workspaceLabel: 'Osmat',
    workspacePath: '/workspace/osmat',
    agentId: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    executionPlane: 'local',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    todos: [],
    activeLeafId: null,
    entries: [],
  };
}

const dummyLocalStore: LocalSessionStoreActions = {
  renameSession: async () => {},
  togglePinSession: async () => {},
  exportSessionMarkdown: async () => {},
  exportSession: async () => {},
  archiveSession: async () => {},
  deleteSession: async () => {},
};

afterEach(() => {
  (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__ = savedPreload;
  if (savedLocalStorage === undefined) {
    delete (globalThis as GlobalWithPreload).localStorage;
  } else {
    (globalThis as GlobalWithPreload).localStorage = savedLocalStorage;
  }
  if (savedDocument === undefined) {
    delete (globalThis as GlobalWithPreload).document;
  } else {
    (globalThis as GlobalWithPreload).document = savedDocument;
  }
  if (savedWindow === undefined) {
    delete (globalThis as GlobalWithPreload).window;
  } else {
    (globalThis as GlobalWithPreload).window = savedWindow;
  }
  vi.doUnmock('react');
  vi.resetModules();
});

describe.each<{
  locale: OsmatLocale;
  closeDialogAria: string;
  closeSheetAria: string;
  switchToDarkAria: string;
  switchToLightAria: string;
  themeDarkShort: string;
  themeLightShort: string;
  exportMenuAria: string;
  exportShort: string;
  exportMd: string;
  exportJson: string;
  copyAsMarkdown: string;
  rename: string;
}>([
  {
    locale: 'zh',
    closeDialogAria: '关闭弹窗',
    closeSheetAria: '关闭面板',
    switchToDarkAria: '切换到深色模式',
    switchToLightAria: '切换到浅色模式',
    themeDarkShort: '深色',
    themeLightShort: '浅色',
    exportMenuAria: '导出会话',
    exportShort: '导出',
    exportMd: '导出 Markdown',
    exportJson: '导出 JSON',
    copyAsMarkdown: '复制为 Markdown',
    rename: '重命名',
  },
  {
    locale: 'en',
    closeDialogAria: 'Close dialog',
    closeSheetAria: 'Close panel',
    switchToDarkAria: 'Switch to dark mode',
    switchToLightAria: 'Switch to light mode',
    themeDarkShort: 'Dark',
    themeLightShort: 'Light',
    exportMenuAria: 'Export session',
    exportShort: 'Export',
    exportMd: 'Export Markdown',
    exportJson: 'Export JSON',
    copyAsMarkdown: 'Copy as Markdown',
    rename: 'Rename',
  },
])('cold-start core i18n without Vitest full preload ($locale)', (expected) => {
  it('renders Primitives close buttons, theme toggle, and session export triggers without lazy slices', async () => {
    delete (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;
    vi.resetModules();

    const { I18nProvider, MESSAGES, ensureCoreLocaleMessages } = await import('../src/i18n/messages');
    const { BottomSheet, ModalDialog, ThemeToggleButton } = await import('../src/components/Primitives');
    const { SessionExportMenu } = await import('../src/components/SessionExportMenu');

    await ensureCoreLocaleMessages(expected.locale);

    // Prove lazy sub-catalogs are NOT preloaded in this cold-start state.
    expect(MESSAGES[expected.locale].cmdkTitle).toBeUndefined();
    expect(MESSAGES[expected.locale].collabModeIsolated).toBeUndefined();

    const wrap = (child: ReactNode) =>
      createElement(I18nProvider, { locale: expected.locale, setLocale: () => {}, children: child });

    const dialogHtml = renderToStaticMarkup(
      wrap(
        createElement(ModalDialog, {
          open: true,
          onClose: () => {},
          title: 'Dialog',
          titleId: 'cold-dialog-title',
          children: createElement('div', null, 'body'),
        }),
      ),
    );
    expect(dialogHtml).toContain(`aria-label="${expected.closeDialogAria}"`);

    (globalThis as GlobalWithPreload).document = { body: {} } as Document;
    const sheetHtml = renderToStaticMarkup(
      wrap(
        createElement(BottomSheet, {
          open: true,
          onClose: () => {},
          title: 'Sheet',
          children: createElement('div', null, 'body'),
        }),
      ),
    );
    expect(sheetHtml).toContain(`aria-label="${expected.closeSheetAria}"`);

    stubThemeStorage('light');
    const lightToggleHtml = renderToStaticMarkup(wrap(createElement(ThemeToggleButton)));
    expect(lightToggleHtml).toContain(`aria-label="${expected.switchToDarkAria}"`);
    expect(lightToggleHtml).toContain(`<span>${expected.themeDarkShort}</span>`);

    stubThemeStorage('dark');
    const darkToggleHtml = renderToStaticMarkup(wrap(createElement(ThemeToggleButton)));
    expect(darkToggleHtml).toContain(`aria-label="${expected.switchToLightAria}"`);
    expect(darkToggleHtml).toContain(`<span>${expected.themeLightShort}</span>`);

    const exportTriggerHtml = renderToStaticMarkup(
      wrap(createElement(SessionExportMenu, { variant: 'pill', onSelectAction: () => {} })),
    );
    expect(exportTriggerHtml).toContain(`aria-label="${expected.exportMenuAria}"`);
    expect(exportTriggerHtml).toContain(`<span>${expected.exportShort}</span>`);
  });

  it('renders open SessionExportMenu, RemoteSessionRowMenu, and LocalSessionActions items without lazy slices', async () => {
    delete (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;
    vi.resetModules();

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => (initial === false ? [true, () => {}] : actual.useState(initial)),
      };
    });

    const { I18nProvider, MESSAGES, ensureCoreLocaleMessages } = await import('../src/i18n/messages');
    const { RemoteSessionRowMenu, SessionExportMenu } = await import('../src/components/SessionExportMenu');
    const { LocalSessionActions } = await import('../src/components/LocalSessionActions');

    await ensureCoreLocaleMessages(expected.locale);
    expect(MESSAGES[expected.locale].cmdkTitle).toBeUndefined();
    expect(MESSAGES[expected.locale].collabModeIsolated).toBeUndefined();

    const wrap = (child: ReactNode) =>
      createElement(I18nProvider, { locale: expected.locale, setLocale: () => {}, children: child });

    const headerExportHtml = renderToStaticMarkup(
      wrap(createElement(SessionExportMenu, { variant: 'pill', onSelectAction: () => {} })),
    );
    expect(headerExportHtml).toContain(`<span>${expected.exportMd}</span>`);
    expect(headerExportHtml).toContain(`<span>${expected.exportJson}</span>`);
    expect(headerExportHtml).toContain(`<span>${expected.copyAsMarkdown}</span>`);

    const remoteMenuHtml = renderToStaticMarkup(
      wrap(
        createElement(RemoteSessionRowMenu, {
          title: 'Remote Session',
          showArchived: false,
          onExport: () => {},
          onToggleArchive: () => {},
        }),
      ),
    );
    expect(remoteMenuHtml).toContain(`<span>${expected.exportMd}</span>`);
    expect(remoteMenuHtml).toContain(`<span>${expected.exportJson}</span>`);
    expect(remoteMenuHtml).toContain(`<span>${expected.copyAsMarkdown}</span>`);

    const localMenuHtml = renderToStaticMarkup(
      wrap(
        createElement(LocalSessionActions, {
          session: makeDummySession(),
          store: dummyLocalStore,
          onRename: () => {},
        }),
      ),
    );
    expect(localMenuHtml).toContain(expected.rename);
    expect(localMenuHtml).toContain(expected.exportMd);
    expect(localMenuHtml).toContain(expected.exportJson);
    expect(localMenuHtml).toContain(expected.copyAsMarkdown);
  });
});
