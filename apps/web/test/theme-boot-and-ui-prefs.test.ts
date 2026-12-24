import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyOsmatTheme, readStoredOsmatTheme } from '../src/components/Primitives';
import {
  ACCENT_PALETTES,
  DEFAULT_UI_PREFS,
  applyUiPrefsToDom,
  getCachedHapticsEnabled,
  readStoredUiPrefs,
} from '../src/state/uiPreferences';
import {
  LEGACY_GATEWAY_LOCALE_KEY,
  UI_PREFS_STORAGE_KEY,
  persistStoredLocale,
  readStoredLocale,
} from '../src/utils/useDocumentMetadata';

const THEME_BOOT_SOURCE = readFileSync(
  resolve(process.cwd(), 'apps/web/public/theme-boot.js'),
  'utf8',
);

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
}

function runThemeBoot(opts: {
  search?: string;
  storage?: {
    getItem: (k: string) => string | null;
    setItem: (k: string, v: string) => void;
    removeItem?: (k: string) => void;
  };
  prefersDark?: boolean;
  bridge?: Record<string, unknown>;
}) {
  const dataset: Record<string, string> = {};
  const cssVars = new Map<string, string>();
  const metaAttrs = new Map<string, string>();
  const root = {
    lang: '',
    dataset,
    style: {
      setProperty: (k: string, v: string) => { cssVars.set(k, v); },
    },
  };
  const doc = {
    documentElement: root,
    querySelector: (selector: string) =>
      selector === 'meta[name="color-scheme"]'
        ? { setAttribute: (k: string, v: string) => { metaAttrs.set(k, v); } }
        : null,
  };
  const localStorage = opts.storage ?? createMemoryStorage();
  const win = {
    location: { search: opts.search ?? '' },
    matchMedia: () => ({ matches: Boolean(opts.prefersDark) }),
    localStorage,
    OsmatAndroidBridge: opts.bridge,
  };
  vm.runInNewContext(THEME_BOOT_SOURCE, {
    window: win,
    document: doc,
    localStorage,
    URLSearchParams,
    Object,
  });
  return { root, dataset, cssVars, metaAttrs };
}

describe('theme-boot.js hardening', () => {
  it('applies ?theme, ?lang, color-scheme, system bar appearance, and safe-area insets even when localStorage throws', () => {
    const setSystemBarAppearance = vi.fn();
    const throwingStorage = {
      getItem: () => { throw new DOMException('Blocked', 'SecurityError'); },
      setItem: () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); },
    };

    const { root, dataset, cssVars, metaAttrs } = runThemeBoot({
      search: '?theme=dark&lang=en',
      storage: throwingStorage,
      bridge: {
        setSystemBarAppearance,
        getSafeAreaInsetsJson: () => JSON.stringify({ top: 28, bottom: 16, left: 0, right: 0 }),
      },
    });

    expect(dataset.theme).toBe('dark');
    expect(metaAttrs.get('content')).toBe('dark');
    expect(root.lang).toBe('en');
    expect(cssVars.get('--osmat-font-scale')).toBe('1.0000');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(true, false);
    expect(cssVars.get('--osmat-safe-top')).toBe('28px');
    expect(cssVars.get('--osmat-safe-bottom')).toBe('16px');
  });

  it('keeps v26 locale fallback when v24 JSON is corrupt or non-object', () => {
    for (const badV24 of ['{broken', 'null', '"text"', '[]']) {
      const storage = createMemoryStorage({
        [UI_PREFS_STORAGE_KEY]: badV24,
        [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }),
      });
      const { root, dataset, cssVars } = runThemeBoot({ storage });
      expect(root.lang).toBe('en');
      expect(cssVars.get('--osmat-font-scale')).toBe('1.0000');
      expect(dataset.backdropKind).toBe('none');
    }
  });

  it('blocks Object.prototype textSize leaks and non-object background values', () => {
    const storage = createMemoryStorage({
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        textSize: 'toString',
        background: 'not-an-object',
        surfaceStyle: 'acrylic',
      }),
    });
    const { dataset, cssVars } = runThemeBoot({ storage });
    expect(cssVars.get('--osmat-font-scale')).toBe('1.0000');
    expect(dataset.backdropKind).toBe('none');
  });

  it('isolates malformed safe-area inset JSON and preserves darkTopBackdrop for default wallpaper', () => {
    const setSystemBarAppearance = vi.fn();
    const storage = createMemoryStorage({
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        locale: 'en',
        background: { mode: 'default', glassSchemaVer: 7 },
      }),
    });
    const { root, dataset, cssVars } = runThemeBoot({
      storage,
      bridge: {
        setSystemBarAppearance,
        getSafeAreaInsetsJson: () => '{malformed',
      },
    });
    expect(root.lang).toBe('en');
    expect(dataset.backdropKind).toBe('default');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(false, true);
    expect(cssVars.has('--osmat-safe-top')).toBe(false);
  });
});

describe('preference hydration and locale persistence hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('falls back to v26 locale and resets cachedHapticsEnabled when v24 JSON is corrupt or non-object', () => {
    const localStorage = createMemoryStorage({
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({ notifications: { haptics: false } }),
      [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'en' }),
    });
    vi.stubGlobal('window', { localStorage, addEventListener: vi.fn() });

    expect(readStoredUiPrefs().notifications.haptics).toBe(false);
    expect(getCachedHapticsEnabled()).toBe(false);

    for (const badV24 of ['{broken', 'null', '"text"', '[]']) {
      localStorage.setItem(UI_PREFS_STORAGE_KEY, badV24);
      const prefs = readStoredUiPrefs();
      expect(prefs.locale).toBe('en');
      expect(prefs.notifications.haptics).toBe(DEFAULT_UI_PREFS.notifications.haptics);
      expect(getCachedHapticsEnabled()).toBe(DEFAULT_UI_PREFS.notifications.haptics);
    }
  });

  it('rejects prototype accent keys and guards against spreading non-object nested fields', () => {
    const localStorage = createMemoryStorage({
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        paletteVer: 2,
        accent: 'toString',
        background: 'abc',
        notifications: 'xyz',
        chat: ['bad'],
        crossDevice: '123',
      }),
    });
    vi.stubGlobal('window', { localStorage });

    const prefs = readStoredUiPrefs();
    expect(prefs.accent).toBe('osmanthus');
    expect('0' in prefs.background).toBe(false);
    expect('0' in prefs.notifications).toBe(false);
    expect('0' in prefs.chat).toBe(false);
    expect('0' in (prefs.crossDevice ?? {})).toBe(false);

    const cssVars = new Map<string, string>();
    const dataset: Record<string, string> = { theme: 'light' };
    vi.stubGlobal('document', {
      documentElement: {
        lang: 'zh-CN',
        dataset,
        style: { setProperty: (k: string, v: string) => { cssVars.set(k, v); } },
      },
    });

    applyUiPrefsToDom({
      ...DEFAULT_UI_PREFS,
      accent: 'toString' as never,
      textSize: 'toString' as never,
    });
    expect(cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.lightFill);
    expect(cssVars.get('--osmat-font-scale')).toBe('1.0000');
  });

  it('recovers from corrupt or non-object v24 JSON in persistStoredLocale and removes legacy v26 key', () => {
    for (const badV24 of ['{corrupt', '"text"', '[]', 'null']) {
      const localStorage = createMemoryStorage({
        [UI_PREFS_STORAGE_KEY]: badV24,
        [LEGACY_GATEWAY_LOCALE_KEY]: JSON.stringify({ locale: 'zh' }),
      });
      vi.stubGlobal('window', { localStorage });

      persistStoredLocale('en');
      expect(JSON.parse(localStorage.getItem(UI_PREFS_STORAGE_KEY) || '{}')).toEqual({ locale: 'en' });
      expect(localStorage.getItem(LEGACY_GATEWAY_LOCALE_KEY)).toBeNull();
      expect(readStoredLocale()).toBe('en');
    }
  });
});

describe('Primitives theme read and Android system bar sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns URL ?theme override even when localStorage.setItem throws', () => {
    const throwingStorage = {
      getItem: () => null,
      setItem: () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); },
    };
    vi.stubGlobal('window', {
      location: { search: '?theme=dark' },
      localStorage: throwingStorage,
    });
    vi.stubGlobal('localStorage', throwingStorage);

    expect(readStoredOsmatTheme()).toBe('dark');
  });

  it('prefers setSystemBarAppearance with darkTopBackdrop from dataset.backdropKind and falls back to setSystemBarTheme', () => {
    const setSystemBarAppearance = vi.fn();
    const setSystemBarTheme = vi.fn();
    const dataset: Record<string, string> = { backdropKind: 'default' };
    const meta = { content: '' };

    vi.stubGlobal('document', {
      documentElement: { dataset },
      querySelector: () => meta,
    });
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
      OsmatAndroidBridge: { setSystemBarAppearance, setSystemBarTheme },
    });

    applyOsmatTheme('light');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(false, true);
    expect(setSystemBarTheme).not.toHaveBeenCalled();

    applyOsmatTheme('dark');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(true, true);
    expect(setSystemBarTheme).not.toHaveBeenCalled();

    dataset.backdropKind = 'none';
    applyOsmatTheme('light');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(false, false);

    // Legacy bridge without setSystemBarAppearance falls back to setSystemBarTheme
    vi.stubGlobal('window', {
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
      OsmatAndroidBridge: { setSystemBarTheme },
    });
    applyOsmatTheme('dark');
    expect(setSystemBarTheme).toHaveBeenCalledWith(true);
  });
});
