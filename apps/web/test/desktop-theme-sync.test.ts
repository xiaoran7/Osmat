import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { applyOsmatTheme } from '../src/components/Primitives';
import { useUiPreferences } from '../src/state/uiPreferences';
import {
  resetDesktopWindowThemeSyncCache,
  syncDesktopWindowTheme,
  useTauriDesktopLifecycle,
} from '../src/utils/tauriHostBridge';

function createDesktopDomHarness(options: { prefersDark?: boolean; storedTheme?: string } = {}) {
  let prefersDark = options.prefersDark ?? false;
  const storage = new Map<string, string>();
  if (options.storedTheme) {
    storage.set('osmat-theme', options.storedTheme);
  }
  const cssVars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const invoke = vi.fn(async () => true);

  const win = {
    __TAURI_INTERNALS__: { invoke },
    location: { search: '' },
    devicePixelRatio: 1,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    matchMedia: (query: string) => ({
      media: query,
      matches: query.includes('prefers-color-scheme: dark') ? prefersDark : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  const doc = {
    documentElement: {
      lang: 'zh-CN',
      dataset,
      style: {
        fontSize: '',
        setProperty: (k: string, v: string) => {
          cssVars.set(k, v);
        },
        removeProperty: (k: string) => {
          cssVars.delete(k);
        },
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  (globalThis as { window?: unknown }).window = win;
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { localStorage?: unknown }).localStorage = win.localStorage;

  return {
    win,
    doc,
    dataset,
    cssVars,
    storage,
    invoke,
    setPrefersDark: (next: boolean) => {
      prefersDark = next;
    },
    themeCalls: () => invoke.mock.calls.filter(([cmd]) => cmd === 'osmat_set_window_theme'),
  };
}

describe('desktop window theme sync deduplication and mode preservation', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  beforeEach(() => {
    resetHookRuntime();
    resetDesktopWindowThemeSyncCache();
  });

  afterEach(() => {
    resetHookRuntime();
    resetDesktopWindowThemeSyncCache();
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { document?: unknown }).document = originalDocument;
    (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
  });

  it('does not invoke osmat_set_window_theme on unrelated appearance slider updates in useUiPreferences', () => {
    const harness = createDesktopDomHarness({ prefersDark: true, storedTheme: 'dark' });

    beginRender();
    let api = useUiPreferences('dark');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'dark' }],
    ]);

    // Simulate dragging appearance sliders (glassAlpha, glassBlur, accent) with unchanged themeMode.
    api.updateUiPrefs((prev) => ({
      ...prev,
      accent: 'blue',
      background: { ...prev.background, glassAlpha: 0.42, glassBlur: 18 },
    }));
    beginRender();
    api = useUiPreferences('dark');

    api.updateUiPrefs((prev) => ({
      ...prev,
      background: { ...prev.background, glassAlpha: 0.68, glassBlur: 24 },
    }));
    beginRender();
    api = useUiPreferences('dark');

    // DOM CSS vars updated, but zero extra desktop theme IPC calls were emitted.
    expect(harness.cssVars.get('--cds-on-clay')).toBe('#0b1410');
    expect(harness.themeCalls()).toHaveLength(1);

    // Changing themeMode triggers a single desktop theme sync with the new mode.
    beginRender();
    useUiPreferences('light');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'dark' }],
      ['osmat_set_window_theme', { dark: false, mode: 'light' }],
    ]);
  });

  it('deduplicates identical (mode, dark) tuples and clears cache when IPC fails', async () => {
    const harness = createDesktopDomHarness();

    await syncDesktopWindowTheme(true, 'dark');
    await syncDesktopWindowTheme(true, 'dark');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'dark' }],
    ]);

    // Same dark boolean but different mode ('system') must still sync.
    await syncDesktopWindowTheme(true, 'system');
    await syncDesktopWindowTheme(true, 'system');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'dark' }],
      ['osmat_set_window_theme', { dark: true, mode: 'system' }],
    ]);

    // Failed IPC clears the cache so the next identical call retries.
    harness.invoke.mockRejectedValueOnce(new Error('ipc busy'));
    await syncDesktopWindowTheme(false, 'light');
    expect(harness.themeCalls()).toHaveLength(3);

    await syncDesktopWindowTheme(false, 'light');
    expect(harness.themeCalls()).toHaveLength(4);
    expect(harness.themeCalls()[3]).toEqual([
      'osmat_set_window_theme',
      { dark: false, mode: 'light' },
    ]);

    // A false receipt (e.g. async persistence failure or missing main window) clears cache for retry.
    harness.invoke.mockResolvedValueOnce(false);
    await syncDesktopWindowTheme(true, 'dark');
    expect(harness.themeCalls()).toHaveLength(5);

    await syncDesktopWindowTheme(true, 'dark');
    expect(harness.themeCalls()).toHaveLength(6);
    expect(harness.themeCalls()[5]).toEqual([
      'osmat_set_window_theme',
      { dark: true, mode: 'dark' },
    ]);
  });

  it('does not let a stale out-of-order false receipt clobber a newer sync with the same key', async () => {
    const harness = createDesktopDomHarness();
    const resolvers: Array<(ok: boolean) => void> = [];
    harness.invoke.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // Rapid dark -> light -> dark sequence where the first dark call resolves false last.
    const firstDark = syncDesktopWindowTheme(true, 'dark');
    const middleLight = syncDesktopWindowTheme(false, 'light');
    const latestDark = syncDesktopWindowTheme(true, 'dark');
    expect(harness.themeCalls()).toHaveLength(3);

    resolvers[1]?.(true);
    resolvers[2]?.(true);
    await Promise.all([middleLight, latestDark]);

    // Stale first dark call now resolves false (e.g. superseded gen in Rust).
    resolvers[0]?.(false);
    await firstDark;

    // Cache must still hold latestDark so a duplicate call is deduplicated.
    await syncDesktopWindowTheme(true, 'dark');
    expect(harness.themeCalls()).toHaveLength(3);
  });

  it('preserves mode: "system" on mount in useTauriDesktopLifecycle and across OS theme transitions', () => {
    const harness = createDesktopDomHarness({ prefersDark: true, storedTheme: 'system' });
    harness.dataset.theme = 'dark';

    beginRender();
    useTauriDesktopLifecycle('default');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'system' }],
    ]);

    // Subsequent applyOsmatTheme('system') with the same resolved dark state is deduplicated.
    applyOsmatTheme('system');
    expect(harness.themeCalls()).toHaveLength(1);

    // OS theme changes to light while still in system mode -> sends { dark: false, mode: 'system' }.
    harness.setPrefersDark(false);
    applyOsmatTheme('system');
    expect(harness.themeCalls()).toEqual([
      ['osmat_set_window_theme', { dark: true, mode: 'system' }],
      ['osmat_set_window_theme', { dark: false, mode: 'system' }],
    ]);
  });
});
