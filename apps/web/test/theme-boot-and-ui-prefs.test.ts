import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const effectCleanups: Array<() => void> = [];
let hookIndex = 0;
let hookSlots: unknown[] = [];

function resetHookRuntime() {
  while (effectCleanups.length > 0) {
    effectCleanups.pop()?.();
  }
  hookSlots = [];
  hookIndex = 0;
}

function beginRender() {
  hookIndex = 0;
}

function depsEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookIndex++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        const prev = hookSlots[idx] as T;
        hookSlots[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [hookSlots[idx] as T, setter] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookIndex++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookIndex++;
      const prev = hookSlots[idx] as { deps?: readonly unknown[]; cleanup?: () => void } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        prev?.cleanup?.();
        const cleanup = fn();
        const entry = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        hookSlots[idx] = entry;
        if (entry.cleanup) effectCleanups.push(entry.cleanup);
      }
    },
  };
});

import { applyOsmatTheme, readStoredOsmatTheme } from '../src/components/Primitives';
import {
  ACCENT_PALETTES,
  DEFAULT_UI_PREFS,
  applyUiPrefsToDom,
  getCachedHapticsEnabled,
  readStoredUiPrefs,
  useUiPreferences,
  type AccentPresetId,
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

const PARITY_CSS_VARS = [
  '--osmat-light-clay-ink',
  '--osmat-light-clay-soft',
  '--cds-clay',
  '--cds-clay-ink',
  '--cds-clay-hover',
  '--cds-clay-soft',
  '--cds-on-clay',
  '--remote-accent',
  '--accent-primary',
  '--remote-selected',
  '--remote-user-msg-bg',
  '--remote-user-msg-border',
  '--osmat-font-scale',
  '--acrylic-blur',
  '--glass-backdrop-filter',
  '--glass-chrome-backdrop-filter',
  '--acrylic-alpha',
  '--backdrop-veil-alpha',
] as const;

const PARITY_DATASET_KEYS = [
  'surface',
  'glassActive',
  'hasBackdrop',
  'backdropKind',
  'pureBlack',
  'ultraGlass',
  'glassBlurZero',
] as const;

function assertBootHydrationParity(options: {
  theme: 'light' | 'dark';
  storedPrefs?: Record<string, string>;
}) {
  const initialStorage: Record<string, string> = {
    'osmat-theme': options.theme,
    ...(options.storedPrefs ?? {}),
  };
  const bootOverlay = vi.fn();
  const bootSysBar = vi.fn();
  const boot = runThemeBoot({
    storage: createMemoryStorage(initialStorage),
    bridge: { setOverlayAppearance: bootOverlay, setSystemBarAppearance: bootSysBar },
  });

  const hydratedCssVars = new Map<string, string>();
  const hydratedDataset: Record<string, string> = { theme: options.theme };
  const hydratedOverlay = vi.fn();
  const hydratedSysBar = vi.fn();
  const hydratedStorage = createMemoryStorage(initialStorage);
  vi.stubGlobal('window', {
    localStorage: hydratedStorage,
    OsmatAndroidBridge: { setOverlayAppearance: hydratedOverlay, setSystemBarAppearance: hydratedSysBar },
  });
  vi.stubGlobal('document', {
    documentElement: {
      lang: '',
      dataset: hydratedDataset,
      style: { setProperty: (k: string, v: string) => { hydratedCssVars.set(k, v); } },
    },
  });

  applyUiPrefsToDom(readStoredUiPrefs());

  for (const key of PARITY_CSS_VARS) {
    expect(boot.cssVars.get(key), `CSS var ${key} (${options.theme})`).toBe(hydratedCssVars.get(key));
  }
  for (const key of PARITY_DATASET_KEYS) {
    expect(boot.dataset[key], `dataset.${key} (${options.theme})`).toBe(hydratedDataset[key]);
  }
  expect(boot.root.lang).toBe(document.documentElement.lang);
  expect(bootOverlay.mock.calls).toEqual(hydratedOverlay.mock.calls);
  expect(bootSysBar.mock.calls).toEqual(hydratedSysBar.mock.calls);
  return { boot, hydratedCssVars, hydratedDataset };
}

describe('theme-boot.js vs applyUiPrefsToDom parity contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('matches all 12 accent tokens, 5 glass tokens, font scale, dataset flags, and bridge calls across all 7 accents in light and dark modes', () => {
    const accents = Object.keys(ACCENT_PALETTES) as AccentPresetId[];
    expect(accents).toHaveLength(7);
    for (const theme of ['light', 'dark'] as const) {
      for (const accent of accents) {
        assertBootHydrationParity({
          theme,
          storedPrefs: {
            [UI_PREFS_STORAGE_KEY]: JSON.stringify({
              locale: theme === 'dark' ? 'en' : 'zh',
              paletteVer: 2,
              accent,
              surfaceStyle: 'acrylic',
              textSize: 'large',
              pureBlack: true,
              background: {
                mode: 'default',
                glassSchemaVer: 7,
                glassAlpha: 0.24,
                acrylicBlurPx: 26,
                veilPct: 12,
              },
            }),
          },
        });
      }
    }
  });

  it('matches paletteVer < 2 migration, glassSchemaVer < 2 / < 6 / < 7 migrations, zero-blur, and pureBlack rules', () => {
    const scenarios: Array<{ name: string; theme: 'light' | 'dark'; raw: unknown }> = [
      {
        name: 'paletteVer < 2 forest migrates to osmanthus',
        theme: 'light',
        raw: { paletteVer: 1, accent: 'forest' },
      },
      {
        name: 'glassSchemaVer < 2 resets low alpha to 0.72',
        theme: 'light',
        raw: {
          paletteVer: 2,
          accent: 'teal',
          surfaceStyle: 'acrylic',
          background: { mode: 'preset', glassSchemaVer: 1, glassAlpha: 0.18, acrylicBlurPx: 10, veilPct: 14 },
        },
      },
      {
        name: 'glassSchemaVer < 6 lifts liquid blur < 18 to 20 and low alpha to 0.72',
        theme: 'dark',
        raw: {
          paletteVer: 2,
          accent: 'violet',
          surfaceStyle: 'liquid',
          background: { mode: 'default', glassSchemaVer: 5, glassAlpha: 0.3, acrylicBlurPx: 12, veilPct: 16 },
        },
      },
      {
        name: 'glassSchemaVer < 7 oldDefault migrates to solid + none',
        theme: 'light',
        raw: {
          paletteVer: 2,
          accent: 'rose',
          surfaceStyle: 'acrylic',
          pureBlack: true,
          background: { mode: 'default', glassSchemaVer: 6, glassAlpha: 0.72, acrylicBlurPx: 22, veilPct: 14, specularPct: 64 },
        },
      },
      {
        name: 'zero veil forces effectiveBlur to 0 and glassBlurZero to true',
        theme: 'light',
        raw: {
          paletteVer: 2,
          accent: 'blue',
          surfaceStyle: 'acrylic',
          background: { mode: 'default', glassSchemaVer: 7, glassAlpha: 0.2, acrylicBlurPx: 24, veilPct: 0 },
        },
      },
      {
        name: 'pureBlack stays true when background mode is none',
        theme: 'dark',
        raw: {
          paletteVer: 2,
          accent: 'amber',
          surfaceStyle: 'solid',
          pureBlack: true,
          background: { mode: 'none', glassSchemaVer: 7 },
        },
      },
    ];

    for (const s of scenarios) {
      assertBootHydrationParity({
        theme: s.theme,
        storedPrefs: { [UI_PREFS_STORAGE_KEY]: JSON.stringify(s.raw) },
      });
    }
  });

  it('matches defaults for empty, malformed, and prototype-polluted storage inputs', () => {
    const malformedCases: Array<Record<string, string>> = [
      {},
      { [UI_PREFS_STORAGE_KEY]: '{corrupt-json' },
      { [UI_PREFS_STORAGE_KEY]: 'null' },
      { [UI_PREFS_STORAGE_KEY]: '[]' },
      {
        [UI_PREFS_STORAGE_KEY]: JSON.stringify({
          paletteVer: 2,
          accent: 'toString',
          textSize: '__proto__',
          background: 'not-an-object',
        }),
      },
    ];
    for (const theme of ['light', 'dark'] as const) {
      for (const storedPrefs of malformedCases) {
        assertBootHydrationParity({ theme, storedPrefs });
      }
    }
  });

  it('isolates throwing setOverlayAppearance without skipping setSystemBarAppearance', () => {
    const setSystemBarAppearance = vi.fn();
    const { cssVars } = runThemeBoot({
      storage: createMemoryStorage({
        'osmat-theme': 'light',
        [UI_PREFS_STORAGE_KEY]: JSON.stringify({ paletteVer: 2, accent: 'blue' }),
      }),
      bridge: {
        setOverlayAppearance: () => { throw new Error('bridge boom'); },
        setSystemBarAppearance,
      },
    });
    expect(cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.lightFill);
    expect(setSystemBarAppearance).toHaveBeenCalledWith(false, false);
  });
});

describe('useUiPreferences cross-tab storage synchronization', () => {
  afterEach(() => {
    resetHookRuntime();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupHookHarness(initialStorage: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initialStorage));
    const setItemSpy = vi.fn((key: string, value: string) => { store.set(key, String(value)); });
    const removeItemSpy = vi.fn((key: string) => { store.delete(key); });
    const localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: setItemSpy,
      removeItem: removeItemSpy,
      clear: () => { store.clear(); },
    };
    const listeners = new Map<string, Set<(evt: unknown) => void>>();
    const cssVars = new Map<string, string>();
    const dataset: Record<string, string> = { theme: 'light' };

    const win = {
      location: { search: '' },
      localStorage,
      matchMedia: () => ({ matches: false }),
      addEventListener: vi.fn((type: string, cb: (evt: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: (evt: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      }),
    };
    const doc = {
      visibilityState: 'visible',
      documentElement: {
        lang: 'zh-CN',
        dataset,
        style: { setProperty: (k: string, v: string) => { cssVars.set(k, v); } },
      },
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', localStorage);

    const renderHook = (themeMode: 'light' | 'dark' = 'light') => {
      beginRender();
      return useUiPreferences(themeMode);
    };
    const dispatchStorage = (key: string | null) => {
      for (const cb of [...(listeners.get('storage') ?? [])]) {
        cb({ key });
      }
    };
    return { store, setItemSpy, listeners, cssVars, dataset, renderHook, dispatchStorage };
  }

  it('updates React prefs state and DOM tokens on cross-tab storage event without echo-writing localStorage', () => {
    const h = setupHookHarness({
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        paletteVer: 2,
        accent: 'osmanthus',
        surfaceStyle: 'solid',
        textSize: 'default',
      }),
    });

    let result = h.renderHook('light');
    expect(result.prefs.accent).toBe('osmanthus');
    expect(h.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.lightFill);
    expect(h.dataset.surface).toBe('solid');
    h.setItemSpy.mockClear();

    // Simulate another tab updating localStorage directly
    h.store.set(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        paletteVer: 2,
        accent: 'blue',
        surfaceStyle: 'acrylic',
        textSize: 'large',
        background: {
          mode: 'default',
          glassSchemaVer: 7,
          glassAlpha: 0.24,
          acrylicBlurPx: 20,
          veilPct: 14,
        },
      }),
    );
    h.dispatchStorage(UI_PREFS_STORAGE_KEY);
    result = h.renderHook('light');

    expect(result.prefs.accent).toBe('blue');
    expect(result.prefs.surfaceStyle).toBe('acrylic');
    expect(result.prefs.textSize).toBe('large');
    expect(h.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.lightFill);
    expect(h.cssVars.get('--cds-clay-ink')).toBe(ACCENT_PALETTES.blue.darkInk);
    expect(h.cssVars.get('--osmat-font-scale')).toBe('1.1250');
    expect(h.dataset.surface).toBe('acrylic');
    expect(h.dataset.ultraGlass).toBe('true');
    expect(h.setItemSpy).not.toHaveBeenCalled();
  });

  it('cancels pending debounced write on inbound sync, handles storage clear (key === null), ignores unrelated keys, and cleans up on unmount', () => {
    vi.useFakeTimers();
    const h = setupHookHarness();

    let result = h.renderHook('light');
    h.setItemSpy.mockClear();

    // Queue a debounced local write (e.g. slider drag)
    result.updateUiPrefs((prev) => ({ ...prev, accent: 'rose' }), { debounce: true });
    expect(h.setItemSpy).not.toHaveBeenCalled();

    // Unrelated storage key should be ignored and NOT cancel pending debounced write
    h.dispatchStorage('some-unrelated-key');
    result = h.renderHook('light');
    expect(result.prefs.accent).toBe('rose');

    // Sibling tab writes teal; inbound storage event must cancel our stale debounced rose write
    h.store.set(UI_PREFS_STORAGE_KEY, JSON.stringify({ paletteVer: 2, accent: 'teal' }));
    h.dispatchStorage(UI_PREFS_STORAGE_KEY);
    result = h.renderHook('light');
    expect(result.prefs.accent).toBe('teal');

    vi.advanceTimersByTime(300);
    expect(h.setItemSpy).not.toHaveBeenCalled();
    expect(JSON.parse(h.store.get(UI_PREFS_STORAGE_KEY) || '{}').accent).toBe('teal');

    // Storage clear (key === null) resets to defaults without echo write
    h.store.clear();
    h.dispatchStorage(null);
    result = h.renderHook('light');
    expect(result.prefs.accent).toBe('osmanthus');
    expect(h.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.lightFill);
    expect(h.setItemSpy).not.toHaveBeenCalled();

    // Unmount removes the storage listener
    expect(h.listeners.get('storage')?.size).toBe(1);
    resetHookRuntime();
    expect(h.listeners.get('storage')?.size).toBe(0);
  });
});
