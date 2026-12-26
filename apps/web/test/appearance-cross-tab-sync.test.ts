/**
 * Osmat — Regression tests for cross-tab appearance synchronization, pre-paint
 * unconfigured media mode parity, IndexedDB blob revision reloads, and same-URL
 * external media retry recovery.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookContext {
  slots: unknown[];
  index: number;
  cleanups: Array<() => void>;
}

const extraHookContexts: HookContext[] = [];
const defaultHookCtx: HookContext = { slots: [], index: 0, cleanups: [] };
let activeHookCtx: HookContext = defaultHookCtx;

function createHookContext(): HookContext {
  const ctx: HookContext = { slots: [], index: 0, cleanups: [] };
  extraHookContexts.push(ctx);
  return ctx;
}

function withHookContext<T>(ctx: HookContext, fn: () => T): T {
  const prev = activeHookCtx;
  activeHookCtx = ctx;
  ctx.index = 0;
  try {
    return fn();
  } finally {
    activeHookCtx = prev;
  }
}

function resetHookRuntime() {
  for (const ctx of [defaultHookCtx, ...extraHookContexts]) {
    while (ctx.cleanups.length > 0) {
      ctx.cleanups.pop()?.();
    }
    ctx.slots = [];
    ctx.index = 0;
  }
  extraHookContexts.length = 0;
  activeHookCtx = defaultHookCtx;
}

function beginRender() {
  activeHookCtx = defaultHookCtx;
  defaultHookCtx.index = 0;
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
    memo: <T,>(component: T) => component,
    useState: <T,>(initial: T | (() => T)) => {
      const ctx = activeHookCtx;
      const idx = ctx.index++;
      if (!(idx in ctx.slots)) {
        ctx.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        const prev = ctx.slots[idx] as T;
        ctx.slots[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [ctx.slots[idx] as T, setter] as const;
    },
    useRef: <T,>(initial: T) => {
      const ctx = activeHookCtx;
      const idx = ctx.index++;
      if (!(idx in ctx.slots)) {
        ctx.slots[idx] = { current: initial };
      }
      return ctx.slots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useContext: () => ({ locale: 'zh', t: new Proxy({}, { get: (_target, prop) => String(prop) }) }),
    useId: () => 'test-id',
    useMemo: <T,>(fn: () => T) => fn(),
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const ctx = activeHookCtx;
      const idx = ctx.index++;
      const prev = ctx.slots[idx] as { deps?: readonly unknown[]; cleanup?: () => void } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        prev?.cleanup?.();
        const cleanup = fn();
        const entry = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        ctx.slots[idx] = entry;
        if (entry.cleanup) ctx.cleanups.push(entry.cleanup);
      }
    },
  };
});

import { DynamicBackdrop } from '../src/components/DynamicBackdrop';
import { SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import type { OsmatThemeMode } from '../src/components/Primitives';
import {
  ACCENT_PALETTES,
  DEFAULT_UI_PREFS,
  applyUiPrefsToDom,
  nextMediaRevision,
  readStoredUiPrefs,
  useUiPreferences,
  type OsmatUiPreferences,
} from '../src/state/uiPreferences';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';

const THEME_BOOT_SOURCE = readFileSync(
  resolve(process.cwd(), 'apps/web/public/theme-boot.js'),
  'utf8',
);

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, String(value));
  });
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  return {
    store,
    setItem,
    removeItem,
    storage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem,
      removeItem,
      clear: () => {
        store.clear();
      },
    },
  };
}

function runThemeBoot(initialStorage: Record<string, string>) {
  const { storage } = createMemoryStorage(initialStorage);
  const dataset: Record<string, string> = {};
  const cssVars = new Map<string, string>();
  const root = {
    lang: '',
    dataset,
    style: { setProperty: (k: string, v: string) => { cssVars.set(k, v); } },
  };
  const win = {
    location: { search: '' },
    matchMedia: () => ({ matches: false }),
    localStorage: storage,
  };
  const doc = {
    documentElement: root,
    querySelector: () => null,
  };
  vm.runInNewContext(THEME_BOOT_SOURCE, {
    window: win,
    document: doc,
    localStorage: storage,
    URLSearchParams,
    URL,
  });
  return { dataset, cssVars };
}

function createMockIndexedDb(onGet: (resolve: (blob: Blob | null) => void) => void) {
  return {
    open: () => {
      const openReq: Record<string, unknown> = {};
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: vi.fn(),
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const getReq: Record<string, unknown> = {};
              onGet((blob) => {
                getReq.result = blob;
                (getReq.onsuccess as (() => void) | undefined)?.();
              });
              return getReq;
            },
          }),
        }),
      };
      queueMicrotask(() => {
        openReq.result = db;
        (openReq.onsuccess as (() => void) | undefined)?.();
      });
      return openReq;
    },
  };
}

function stubDocument(dataset: Record<string, string> = { theme: 'light' }, cssVars?: Map<string, string>) {
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    hidden: false,
    documentElement: {
      lang: 'zh-CN',
      dataset,
      style: {
        setProperty: (k: string, v: string) => {
          cssVars?.set(k, v);
        },
      },
    },
    querySelector: () => null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function findElementByType(node: unknown, targetType: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByType(child, targetType);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === targetType) return el;
  return findElementByType(el.props?.children, targetType);
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props?.children) findElements(el.props.children, predicate, out);
  return out;
}

describe('Cross-tab appearance sync, pre-paint media fallback & media retry recovery', () => {
  afterEach(() => {
    resetHookRuntime();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('degrades unconfigured media mode to none in theme-boot.js matching hydrated applyUiPrefsToDom', () => {
    const unconfiguredCases = [
      { hasStoredBlob: false, mediaExternalUrl: '' },
      { hasStoredBlob: false, mediaExternalUrl: 'javascript:alert(1)' },
      { hasStoredBlob: false, mediaExternalUrl: 'ftp://example.com/wall.jpg' },
    ];

    for (const bgOverrides of unconfiguredCases) {
      const payload = JSON.stringify({
        paletteVer: 2,
        accent: 'osmanthus',
        surfaceStyle: 'solid',
        pureBlack: true,
        background: {
          mode: 'media',
          glassSchemaVer: 7,
          ...bgOverrides,
        },
      });
      const initial = { 'osmat-theme': 'dark', [UI_PREFS_STORAGE_KEY]: payload };
      const boot = runThemeBoot(initial);

      expect(boot.dataset.hasBackdrop).toBe('false');
      expect(boot.dataset.backdropKind).toBe('none');
      expect(boot.dataset.pureBlack).toBe('true');

      const { storage } = createMemoryStorage(initial);
      const hydratedDataset: Record<string, string> = { theme: 'dark' };
      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('document', {
        documentElement: {
          lang: '',
          dataset: hydratedDataset,
          style: { setProperty: () => {} },
        },
      });
      applyUiPrefsToDom(readStoredUiPrefs());

      expect(boot.dataset.hasBackdrop).toBe(hydratedDataset.hasBackdrop);
      expect(boot.dataset.backdropKind).toBe(hydratedDataset.backdropKind);
      expect(boot.dataset.pureBlack).toBe(hydratedDataset.pureBlack);
    }

    // Configured media (stored blob or valid https URL) remains active backdrop
    for (const bgOverrides of [
      { hasStoredBlob: true, mediaExternalUrl: '' },
      { hasStoredBlob: false, mediaExternalUrl: 'https://cdn.example.com/bg.webp' },
    ]) {
      const boot = runThemeBoot({
        'osmat-theme': 'dark',
        [UI_PREFS_STORAGE_KEY]: JSON.stringify({
          surfaceStyle: 'solid',
          pureBlack: true,
          background: { mode: 'media', glassSchemaVer: 7, ...bgOverrides },
        }),
      });
      expect(boot.dataset.hasBackdrop).toBe('true');
      expect(boot.dataset.backdropKind).toBe('media');
      expect(boot.dataset.pureBlack).toBe('false');
    }
  });

  it('syncs osmat-theme storage events and storage clears without losing ui-prefs or echo-writing localStorage', () => {
    const initialPrefs = JSON.stringify({
      paletteVer: 2,
      accent: 'blue',
      surfaceStyle: 'acrylic',
      background: { mode: 'preset', glassSchemaVer: 7, glassAlpha: 0.72, acrylicBlurPx: 22, veilPct: 14 },
    });
    const { store, setItem, storage } = createMemoryStorage({
      'osmat-theme': 'light',
      [UI_PREFS_STORAGE_KEY]: initialPrefs,
    });
    const listeners = new Map<string, Set<(evt: unknown) => void>>();
    const cssVars = new Map<string, string>();
    const dataset: Record<string, string> = { theme: 'light' };

    vi.stubGlobal('window', {
      location: { search: '?theme=light' },
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, cb: (evt: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: (evt: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
    });
    stubDocument(dataset, cssVars);
    vi.stubGlobal('localStorage', storage);

    let activeTheme: OsmatThemeMode = 'light';
    const onExternalThemeChange = vi.fn((next: OsmatThemeMode) => {
      activeTheme = next;
    });

    beginRender();
    let hook = useUiPreferences(activeTheme, onExternalThemeChange);
    expect(hook.prefs.accent).toBe('blue');
    expect(dataset.theme).toBe('light');
    expect(cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.lightFill);
    setItem.mockClear();

    // Another tab switches osmat-theme to dark
    store.set('osmat-theme', 'dark');
    for (const cb of [...(listeners.get('storage') ?? [])]) {
      cb({ key: 'osmat-theme' });
    }

    expect(onExternalThemeChange).toHaveBeenCalledWith('dark');
    expect(activeTheme).toBe('dark');
    expect(dataset.theme).toBe('dark');
    expect(dataset.themeMode).toBe('dark');
    expect(cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.darkFill);
    expect(store.get(UI_PREFS_STORAGE_KEY)).toBe(initialPrefs);
    expect(setItem).not.toHaveBeenCalled();

    // Storage clear (key === null) resets both prefs and theme to defaults without echo write
    store.clear();
    for (const cb of [...(listeners.get('storage') ?? [])]) {
      cb({ key: null });
    }
    beginRender();
    hook = useUiPreferences(activeTheme, onExternalThemeChange);
    expect(activeTheme).toBe('light');
    expect(dataset.theme).toBe('light');
    expect(hook.prefs.accent).toBe('osmanthus');
    expect(cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.lightFill);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('reloads IndexedDB blob on incremented mediaRevision and revokes old object URL only after replacement loads', async () => {
    const initialPayload = JSON.stringify({
      paletteVer: 2,
      background: {
        mode: 'media',
        glassSchemaVer: 7,
        hasStoredBlob: true,
        mediaKind: 'image',
        mediaExternalUrl: '',
      },
    });
    const { store, storage } = createMemoryStorage({
      'osmat-theme': 'light',
      [UI_PREFS_STORAGE_KEY]: initialPayload,
    });
    const listeners = new Map<string, Set<(evt: unknown) => void>>();
    const pendingGets: Array<(blob: Blob | null) => void> = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];

    vi.stubGlobal('indexedDB', createMockIndexedDb((resolve) => pendingGets.push(resolve)));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => {
        const url = `blob:wallpaper-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });
    vi.stubGlobal('window', {
      location: { search: '' },
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, cb: (evt: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: (evt: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
    });
    stubDocument();
    vi.stubGlobal('localStorage', storage);

    // Legacy record without mediaRevision safely defaults to ''
    beginRender();
    let hook = useUiPreferences('light');
    expect(hook.prefs.background.mediaRevision).toBe('');
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingGets).toHaveLength(1);
    pendingGets.shift()!(new Blob(['img-v1'], { type: 'image/png' }));
    await new Promise((r) => setTimeout(r, 0));

    beginRender();
    hook = useUiPreferences('light');
    expect(hook.customMediaObjectUrl).toBe('blob:wallpaper-1');
    expect(revokedUrls).toEqual([]);

    // Another tab replaces wallpaper in IndexedDB and generates a new mediaRevision token
    const nextRev = nextMediaRevision(hook.prefs.background.mediaRevision);
    expect(nextRev).not.toBe('');
    store.set(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        paletteVer: 2,
        background: {
          mode: 'media',
          glassSchemaVer: 7,
          hasStoredBlob: true,
          mediaKind: 'image',
          mediaExternalUrl: '',
          mediaRevision: nextRev,
        },
      }),
    );
    for (const cb of [...(listeners.get('storage') ?? [])]) {
      cb({ key: UI_PREFS_STORAGE_KEY });
    }

    beginRender();
    hook = useUiPreferences('light');
    expect(hook.prefs.background.mediaRevision).toBe(nextRev);
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingGets).toHaveLength(1);
    // Old object URL must remain valid while replacement blob is still loading
    expect(revokedUrls).toEqual([]);

    pendingGets.shift()!(new Blob(['img-v2'], { type: 'image/png' }));
    await new Promise((r) => setTimeout(r, 0));

    beginRender();
    hook = useUiPreferences('light');
    expect(hook.customMediaObjectUrl).toBe('blob:wallpaper-2');
    expect(revokedUrls).toEqual(['blob:wallpaper-1']);

    // Re-rendering with unchanged mediaRevision does not trigger a duplicate load
    beginRender();
    useUiPreferences('light');
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingGets).toHaveLength(0);
  });

  it('converges two tabs saving different blobs with identical metadata from the same starting revision', async () => {
    const initialPayload = JSON.stringify({
      paletteVer: 2,
      background: {
        mode: 'media',
        glassSchemaVer: 7,
        hasStoredBlob: true,
        mediaKind: 'image',
        mediaExternalUrl: '',
        mediaRevision: 3,
      },
    });
    const store = new Map<string, string>([
      ['osmat-theme', 'light'],
      [UI_PREFS_STORAGE_KEY, initialPayload],
    ]);
    const tabListeners: Record<'A' | 'B', Set<(evt: unknown) => void>> = {
      A: new Set(),
      B: new Set(),
    };
    const queuedEvents: Record<'A' | 'B', Array<{ key: string | null }>> = { A: [], B: [] };
    let activeTab: 'A' | 'B' = 'A';

    const sharedStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        const nextVal = String(value);
        const prevVal = store.get(key) ?? null;
        store.set(key, nextVal);
        // Real browser Storage spec: storage event fires on peer tabs ONLY when value actually changes
        if (prevVal !== nextVal) {
          const peer: 'A' | 'B' = activeTab === 'A' ? 'B' : 'A';
          queuedEvents[peer].push({ key });
        }
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    };

    const blobLabels = new WeakMap<Blob, string>();
    const makeLabeledBlob = (label: string) => {
      const b = new Blob([label], { type: 'image/png' });
      blobLabels.set(b, label);
      return b;
    };
    let persistedBlob: Blob | null = makeLabeledBlob('img-v0');
    let urlCounter = 0;
    const revokedUrls: string[] = [];

    vi.stubGlobal('indexedDB', createMockIndexedDb((resolve) => queueMicrotask(() => resolve(persistedBlob))));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn((blob: Blob) => `blob:${blobLabels.get(blob) ?? 'unknown'}-${++urlCounter}`),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });
    vi.stubGlobal('window', {
      location: { search: '' },
      localStorage: sharedStorage,
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, cb: (evt: unknown) => void) => {
        if (type === 'storage') tabListeners[activeTab].add(cb);
      },
      removeEventListener: (type: string, cb: (evt: unknown) => void) => {
        if (type === 'storage') {
          tabListeners.A.delete(cb);
          tabListeners.B.delete(cb);
        }
      },
    });
    stubDocument();
    vi.stubGlobal('localStorage', sharedStorage);

    const ctxA = createHookContext();
    const ctxB = createHookContext();
    const renderTab = (tab: 'A' | 'B') => {
      activeTab = tab;
      return withHookContext(tab === 'A' ? ctxA : ctxB, () => useUiPreferences('light'));
    };

    // Both tabs start from the same legacy numeric revision 3 (normalized to '3') and load img-v0
    let tabA = renderTab('A');
    let tabB = renderTab('B');
    expect(tabA.prefs.background.mediaRevision).toBe('3');
    expect(tabB.prefs.background.mediaRevision).toBe('3');
    await new Promise((r) => setTimeout(r, 0));
    tabA = renderTab('A');
    tabB = renderTab('B');
    expect(tabA.customMediaObjectUrl).toMatch(/^blob:img-v0-/);
    expect(tabB.customMediaObjectUrl).toMatch(/^blob:img-v0-/);

    // Tab A saves blobA to shared IndexedDB and updates prefs with identical metadata
    const blobA = makeLabeledBlob('img-tab-a');
    persistedBlob = blobA;
    activeTab = 'A';
    tabA.updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode: 'media',
        mediaKind: 'image',
        hasStoredBlob: true,
        mediaExternalUrl: '',
        mediaRevision: nextMediaRevision(prev.background.mediaRevision),
      },
    }));
    const urlA = URL.createObjectURL(blobA);
    tabA.setCustomMediaObjectUrl(urlA);
    const serializedAfterA = store.get(UI_PREFS_STORAGE_KEY)!;
    tabA = renderTab('A');
    const revA = tabA.prefs.background.mediaRevision;

    // Concurrently (before Tab B consumes Tab A's storage event), Tab B still has revision '3',
    // saves blobB to the same IndexedDB key, and updates prefs with identical metadata
    const blobB = makeLabeledBlob('img-tab-b');
    persistedBlob = blobB;
    activeTab = 'B';
    tabB.updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode: 'media',
        mediaKind: 'image',
        hasStoredBlob: true,
        mediaExternalUrl: '',
        mediaRevision: nextMediaRevision(prev.background.mediaRevision),
      },
    }));
    const urlB = URL.createObjectURL(blobB);
    tabB.setCustomMediaObjectUrl(urlB);
    const serializedAfterB = store.get(UI_PREFS_STORAGE_KEY)!;
    tabB = renderTab('B');
    const revB = tabB.prefs.background.mediaRevision;

    // Distinct commit tokens guarantee different serialized payloads and a real storage event to Tab A
    expect(revA).not.toBe('3');
    expect(revB).not.toBe('3');
    expect(revA).not.toBe(revB);
    expect(serializedAfterB).not.toBe(serializedAfterA);
    expect(queuedEvents.A).toEqual([{ key: UI_PREFS_STORAGE_KEY }]);

    // Deliver the storage event to Tab A and verify it reloads blobB instead of skipping
    activeTab = 'A';
    while (queuedEvents.A.length > 0) {
      const evt = queuedEvents.A.shift()!;
      for (const cb of [...tabListeners.A]) cb(evt);
    }
    tabA = renderTab('A');
    expect(tabA.prefs.background.mediaRevision).toBe(revB);
    await new Promise((r) => setTimeout(r, 0));
    tabA = renderTab('A');

    expect(tabA.customMediaObjectUrl).toMatch(/^blob:img-tab-b-/);
    expect(tabB.customMediaObjectUrl).toBe(urlB);
    expect(revokedUrls).toContain(urlA);
  });

  it('clears failedMediaSrc in DynamicBackdrop when mediaRevision increments for the same external URL', () => {
    const dataset: Record<string, string> = { theme: 'dark' };
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    stubDocument(dataset);

    const basePrefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        hasStoredBlob: false,
        mediaExternalUrl: 'https://cdn.example.com/retry.jpg',
        mediaRevision: 'rev-1',
      },
    };
    applyUiPrefsToDom(basePrefs);

    const renderBackdrop = (prefs: OsmatUiPreferences) => {
      beginRender();
      return (DynamicBackdrop as unknown as (props: {
        prefs: OsmatUiPreferences;
        customMediaObjectUrl: string;
      }) => unknown)({ prefs, customMediaObjectUrl: '' });
    };

    const initialTree = renderBackdrop(basePrefs);
    const imgEl = findElementByType(initialTree, 'img');
    expect(imgEl).not.toBeNull();
    expect(imgEl!.props.src).toBe('https://cdn.example.com/retry.jpg');
    expect(dataset.hasBackdrop).toBe('true');

    // Simulate network failure on the image element
    (imgEl!.props.onError as () => void)();
    const failedTree = renderBackdrop(basePrefs);
    expect(failedTree).toBeNull();
    expect(dataset.hasBackdrop).toBe('false');

    // Re-applying the SAME URL bumps mediaRevision -> effect clears failedMediaSrc and next render recovers
    const retriedPrefs: OsmatUiPreferences = {
      ...basePrefs,
      background: {
        ...basePrefs.background,
        mediaRevision: nextMediaRevision(basePrefs.background.mediaRevision),
      },
    };
    renderBackdrop(retriedPrefs);
    const recoveredTree = renderBackdrop(retriedPrefs);
    const recoveredImg = findElementByType(recoveredTree, 'img');
    expect(recoveredImg).not.toBeNull();
    expect(recoveredImg!.props.src).toBe('https://cdn.example.com/retry.jpg');
    expect(dataset.hasBackdrop).toBe('true');
    expect(dataset.backdropKind).toBe('media');
  });

  it('bumps mediaRevision and clears failedMediaSrc in SettingsBackgroundSheet when re-applying the same external URL', async () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('document', {
      documentElement: { dataset: { theme: 'light' } },
    });
    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('Image', MockImage);

    let currentPrefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        hasStoredBlob: false,
        mediaExternalUrl: 'https://cdn.example.com/retry.jpg',
        mediaRevision: 'rev-1',
      },
    };
    const updateUiPrefs = vi.fn((updater: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      currentPrefs = updater(currentPrefs);
    });
    const setCustomMediaObjectUrl = vi.fn();
    const onToast = vi.fn();

    const renderSheet = () => {
      beginRender();
      return SettingsBackgroundSheet({
        open: true,
        inline: true,
        resolvedTheme: 'light',
        onClose: () => {},
        prefs: currentPrefs,
        updateUiPrefs,
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl,
        onToast,
      });
    };

    const initialTree = renderSheet();
    const previewImg = findElementByType(initialTree, 'img');
    expect(previewImg).not.toBeNull();
    expect(previewImg!.props.src).toBe('https://cdn.example.com/retry.jpg');

    // Preview image fails to load
    (previewImg!.props.onError as () => void)();
    const failedTree = renderSheet();
    expect(findElementByType(failedTree, 'img')).toBeNull();

    // User clicks Apply again with the same URL once network recovers
    const applyBtn = findElements(
      failedTree,
      (el) => el.type === 'button' && el.props.children === 'applyUrlBtn',
    )[0];
    expect(applyBtn).toBeDefined();
    (applyBtn!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));

    expect(currentPrefs.background.mediaExternalUrl).toBe('https://cdn.example.com/retry.jpg');
    expect(currentPrefs.background.mediaRevision).toBeTruthy();
    expect(currentPrefs.background.mediaRevision).not.toBe('rev-1');

    const recoveredTree = renderSheet();
    const recoveredImg = findElementByType(recoveredTree, 'img');
    expect(recoveredImg).not.toBeNull();
    expect(recoveredImg!.props.src).toBe('https://cdn.example.com/retry.jpg');
  });
});
