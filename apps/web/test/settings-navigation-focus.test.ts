/**
 * Behavioral Regression Suite for `OsmatSettingsPage` searchOrigin scoping,
 * mobile & usageView focus handoff/restoration, and localized search clear label.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

interface MockEl {
  tag: string;
  props: Record<string, unknown>;
  isConnected: boolean;
  scrollTop: number;
  focus: ReturnType<typeof vi.fn>;
  querySelector: (selector: string) => MockEl | null;
}

function createMockEl(tag: string, props: Record<string, unknown> = {}, root?: () => MockEl[]): MockEl {
  return {
    tag,
    props,
    isConnected: true,
    scrollTop: 0,
    focus: vi.fn(),
    querySelector: (selector: string) => {
      const m = selector.match(/^\[data-settings-cat="([^"]+)"\]$/);
      if (!m || !root) return null;
      return root().find((el) => el.props['data-settings-cat'] === m[1]) ?? null;
    },
  };
}

function collectElements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

async function mountSettingsHarness(opts: { isMobile?: boolean; locale?: OsmatLocale } = {}) {
  vi.resetModules();
  let locale: OsmatLocale = opts.locale ?? 'zh';
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  const layoutEffects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingLayoutEffects: Array<() => void> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let layoutIdx = 0;
  let idIdx = 0;

  let rafId = 0;
  const rafQueue = new Map<number, () => void>();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
  (globalThis as Record<string, unknown>).HTMLElement = class {};
  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame: (cb: () => void) => {
      const id = ++rafId;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
  };
  (globalThis as Record<string, unknown>).document = {
    body: {},
    activeElement: null,
  };

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return { ...actual, createPortal: (children: ReactNode) => children };
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      memo: <T,>(comp: T) => comp,
      useId: () => `:settings-test-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = memoIdx++;
        const prev = memos[idx];
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) memos[idx] = { deps, value: factory() };
        return memos[idx]!.value as T;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          pendingEffects.push(() => {
            prev?.cleanup?.();
            effects[idx] = { deps, cleanup: fn() };
          });
        }
      },
      useLayoutEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = layoutIdx++;
        const prev = layoutEffects[idx];
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          pendingLayoutEffects.push(() => {
            prev?.cleanup?.();
            layoutEffects[idx] = { deps, cleanup: fn() };
          });
        }
      },
    };
  });

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale, t: MESSAGES[locale], setLocale: (next: OsmatLocale) => { locale = next; } }),
  }));

  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return {
      ...actual,
      usePlatformGateway: () => ({ account: null }),
    };
  });

  const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
  const { consumeTopOverlayBack } = await import('../src/components/Primitives');

  const setSettingsOpen = vi.fn();
  const store = {
    settingsOpen: true,
    setSettingsOpen,
    connectionMode: 'server-hub',
    connectionLabel: '本机控制面',
    hostCapabilities: { platform: opts.isMobile ? 'android' : 'desktop' },
    settings: { hasAgentHubAuth: false, agentHubBaseUrl: '' },
    serverVersion: '2.10.7',
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;

  let currentMockEls: MockEl[] = [];
  const keyToDetailEl = new Map<string, MockEl>();
  let searchInputEl: MockEl | null = null;
  let pageEl: MockEl | null = null;

  const render = (overrides: Record<string, unknown> = {}) => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    layoutIdx = 0;
    idIdx = 0;
    pendingLayoutEffects = [];
    pendingEffects = [];
    const tree = (OsmatSettingsPage as unknown as (p: Record<string, unknown>) => ReactElement)({
      open: true,
      store,
      isMobile: opts.isMobile ?? false,
      inTauriHost: false,
      themeMode: 'light',
      onThemeModeChange: vi.fn(),
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: vi.fn(),
      resetAppearance: vi.fn(async () => {}),
      customMediaObjectUrl: '',
      setCustomMediaObjectUrl: vi.fn(),
      ...overrides,
    });
    const elements = collectElements(tree);
    currentMockEls = [];
    for (const el of elements) {
      const refProp = el.props.ref as { current: unknown } | undefined;
      const cls = String(el.props.className ?? '');
      if (typeof el.type === 'string') {
        if (cls.includes('settings-page')) {
          pageEl = pageEl ?? createMockEl('div', el.props, () => currentMockEls);
          pageEl.props = el.props;
          if (refProp) refProp.current = pageEl;
          currentMockEls.push(pageEl);
        } else if (cls.includes('settings-md-detail-inner')) {
          const k = String(el.key ?? 'default');
          let detailEl = keyToDetailEl.get(k);
          if (!detailEl) {
            detailEl = createMockEl('div', el.props);
            keyToDetailEl.set(k, detailEl);
          }
          detailEl.props = el.props;
          if (refProp) refProp.current = detailEl;
          currentMockEls.push(detailEl);
        } else if (el.type === 'input' && el.props.type === 'search') {
          searchInputEl = searchInputEl ?? createMockEl('input', el.props);
          searchInputEl.props = el.props;
          if (refProp) refProp.current = searchInputEl;
          currentMockEls.push(searchInputEl);
        } else if (el.type === 'button' && el.props['data-settings-cat']) {
          const btnEl = createMockEl('button', el.props);
          currentMockEls.push(btnEl);
        }
      }
    }
    for (const run of pendingLayoutEffects) run();
    for (const run of pendingEffects) run();
    return { elements };
  };

  const flushRaf = () => {
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of callbacks) cb();
  };

  const unmount = () => {
    for (const eff of [...effects, ...layoutEffects]) eff?.cleanup?.();
    rafQueue.clear();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
    if (origHTMLElement === undefined) delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
    else (globalThis as { HTMLElement?: unknown }).HTMLElement = origHTMLElement;
    vi.doUnmock('react');
    vi.doUnmock('react-dom');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/lib/platformGateway');
  };

  return {
    render,
    flushRaf,
    unmount,
    setSettingsOpen,
    consumeTopOverlayBack,
    setLocale: (next: OsmatLocale) => { locale = next; },
    getDetailEl: (key: string) => keyToDetailEl.get(key) ?? null,
    getSearchInputEl: () => searchInputEl,
    getMobileCatEl: (catId: string) => currentMockEls.find((e) => e.props['data-settings-cat'] === catId) ?? null,
  };
}

describe('OsmatSettingsPage searchOrigin scoping & mobile focus handoff', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hands off focus to detail container on mobile drill-in and restores focus to category row on Back', async () => {
    const h = await mountSettingsHarness({ isMobile: true, locale: 'zh' });
    try {
      const { elements } = h.render();
      const appearanceBtn = elements.find((e) => e.props['data-settings-cat'] === 'appearance');
      expect(appearanceBtn).toBeDefined();

      // Drill into appearance category
      (appearanceBtn!.props.onClick as () => void)();
      const afterDrill = h.render();
      const detailInner = afterDrill.elements.find((e) => String(e.props.className ?? '').includes('settings-md-detail-inner'));
      expect(detailInner?.props.tabIndex).toBe(-1);

      h.flushRaf();
      expect(h.getDetailEl('appearance:0')?.focus).toHaveBeenCalledWith({ preventScroll: true });

      // Press Back / Escape -> returns to mobile index and restores focus to [data-settings-cat="appearance"]
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).not.toHaveBeenCalled();
      h.render();
      h.flushRaf();
      expect(h.getMobileCatEl('appearance')?.focus).toHaveBeenCalledWith({ preventScroll: true });

      // Second Back / Escape closes Settings
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).toHaveBeenCalledWith(false);
    } finally {
      h.unmount();
    }
  });

  it('closes Settings on first Escape after desktop left-rail switch instead of resurrecting prior search', async () => {
    const h = await mountSettingsHarness({ isMobile: false, locale: 'zh' });
    try {
      let { elements } = h.render();
      const searchInput = elements.find((e) => e.type === 'input' && e.props.type === 'search');
      expect(searchInput).toBeDefined();

      // Type query -> localized zh-CN clear button appears
      (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'theme' } });
      ({ elements } = h.render());
      const clearBtnZh = elements.find((e) => String(e.props.className ?? '').includes('remote-search-clear'));
      expect(clearBtnZh?.props['aria-label']).toBe('清除搜索');

      // Switch to en locale -> localized en clear button label
      h.setLocale('en');
      ({ elements } = h.render());
      const clearBtnEn = elements.find((e) => String(e.props.className ?? '').includes('remote-search-clear'));
      expect(clearBtnEn?.props['aria-label']).toBe('Clear search');

      // Click a desktop left-rail category button -> clears search & searchOrigin
      const navButtons = elements.filter((e) => String(e.props.className ?? '').includes('settings-md-nav-item'));
      expect(navButtons.length).toBeGreaterThan(1);
      (navButtons[1]!.props.onClick as () => void)();
      ({ elements } = h.render());
      const inputAfterClick = elements.find((e) => e.type === 'input' && e.props.type === 'search');
      expect(inputAfterClick?.props.value).toBe('');

      // First Escape closes Settings immediately
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).toHaveBeenCalledTimes(1);
      expect(h.setSettingsOpen).toHaveBeenCalledWith(false);
    } finally {
      h.unmount();
    }
  });

  it('restores search query and focuses search input on Escape after selecting a search result row', async () => {
    const h = await mountSettingsHarness({ isMobile: false, locale: 'zh' });
    try {
      let { elements } = h.render();
      const searchInput = elements.find((e) => e.type === 'input' && e.props.type === 'search');
      (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'theme' } });
      ({ elements } = h.render());

      // Click matched search result row (fromSearch = true)
      const resultRow = elements.find((e) => String(e.props.className ?? '').includes('ht-row-interactive'));
      expect(resultRow).toBeDefined();
      (resultRow!.props.onClick as () => void)();
      h.render();
      h.flushRaf();
      expect(h.getDetailEl('appearance:0')?.focus).toHaveBeenCalledWith({ preventScroll: true });

      // Escape #1 restores searchQuery and focuses search input
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).not.toHaveBeenCalled();
      ({ elements } = h.render());
      h.flushRaf();
      expect(elements.find((e) => e.type === 'input' && e.props.type === 'search')?.props.value).toBe('theme');
      expect(h.getSearchInputEl()?.focus).toHaveBeenCalledWith({ preventScroll: true });

      // Escape #2 clears searchQuery
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).not.toHaveBeenCalled();
      ({ elements } = h.render());
      expect(elements.find((e) => e.type === 'input' && e.props.type === 'search')?.props.value).toBe('');

      // Escape #3 closes Settings
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).toHaveBeenCalledWith(false);
    } finally {
      h.unmount();
    }
  });

  it('clears searchOrigin on externalNavTarget and clear button, and moves focus on usageView transitions', async () => {
    const h = await mountSettingsHarness({ isMobile: false, locale: 'zh' });
    try {
      let { elements } = h.render();
      const searchInput = elements.find((e) => e.type === 'input' && e.props.type === 'search');
      (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'usage' } });
      ({ elements } = h.render());

      // Open usage from search result (sets searchOrigin)
      const resultRow = elements.find((e) => String(e.props.className ?? '').includes('ht-row-interactive'));
      (resultRow!.props.onClick as () => void)();
      ({ elements } = h.render());

      // Drill into usage sub-view and back -> keeps usage detail container mounted so useSettingsSubViewFocus owns focus
      const usagePanel = elements.find((e) => typeof e.props.onNavigate === 'function' && e.props.subView === 'root');
      expect(usagePanel).toBeDefined();
      expect(usagePanel?.props.settingsOpen).toBe(true);
      h.flushRaf();
      h.getDetailEl('usage:0')?.focus.mockClear();
      (usagePanel!.props.onNavigate as (v: string) => void)('local');
      ({ elements } = h.render());
      h.flushRaf();
      expect(elements.find((e) => typeof e.props.onNavigate === 'function')?.props.subView).toBe('local');
      expect(h.getDetailEl('usage:0')?.focus).not.toHaveBeenCalled();

      // Back from usage sub-view returns to usage root without unmounting SettingsUsagePanel
      h.consumeTopOverlayBack();
      ({ elements } = h.render());
      h.flushRaf();
      expect(elements.find((e) => typeof e.props.onNavigate === 'function')?.props.subView).toBe('root');
      expect(h.getDetailEl('usage:0')?.focus).not.toHaveBeenCalled();

      // externalNavTarget clears searchOrigin so next Escape closes Settings immediately
      h.render({ externalNavTarget: { category: 'system', seq: 1 } });
      h.render({ externalNavTarget: { category: 'system', seq: 1 } });
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).toHaveBeenCalledTimes(1);
      expect(h.setSettingsOpen).toHaveBeenCalledWith(false);

      // Clear button resets searchQuery & searchOrigin and focuses search input
      ({ elements } = h.render());
      const inputAgain = elements.find((e) => e.type === 'input' && e.props.type === 'search');
      (inputAgain!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'theme' } });
      ({ elements } = h.render());
      const clearBtn = elements.find((e) => String(e.props.className ?? '').includes('remote-search-clear'));
      expect(clearBtn).toBeDefined();
      (clearBtn!.props.onClick as () => void)();
      ({ elements } = h.render());
      expect(elements.find((e) => e.type === 'input' && e.props.type === 'search')?.props.value).toBe('');
      expect(h.getSearchInputEl()?.focus).toHaveBeenCalledWith({ preventScroll: true });
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).toHaveBeenCalledTimes(2);
    } finally {
      h.unmount();
    }
  });
});

async function mountSimpleHookHarness() {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;
  let rafId = 0;
  const rafQueue = new Map<number, () => void>();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;

  class FakeHTMLElement {
    id = '';
    isConnected = true;
    attrs = new Map<string, string>();
    children: FakeHTMLElement[] = [];
    style: Record<string, string> = {};
    classList = { add: vi.fn(), remove: vi.fn() };
    focus = vi.fn(() => {
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = this;
    });
    getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
    hasAttribute(name: string): boolean { return this.attrs.has(name); }
    contains(target: unknown): boolean { return target === this || this.children.some((c) => c.contains(target)); }
    querySelector(selector: string): FakeHTMLElement | null {
      if (selector === '.settings-sub-back-bar button') {
        return this.children.find((c) => c.attrs.get('data-role') === 'sub-back-btn') ?? null;
      }
      return null;
    }
    querySelectorAll(): FakeHTMLElement[] {
      return this.children.filter((c) => !c.hasAttribute('hidden') && c.getAttribute('aria-hidden') !== 'true');
    }
  }

  (globalThis as Record<string, unknown>).HTMLElement = FakeHTMLElement;
  const bodyEl = new FakeHTMLElement();
  (globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    requestAnimationFrame: (cb: () => void) => { const id = ++rafId; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame: (id: number) => { rafQueue.delete(id); },
  };
  (globalThis as Record<string, unknown>).document = {
    body: bodyEl,
    activeElement: bodyEl,
    getElementById: () => null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return { ...actual, createPortal: (children: ReactNode) => children };
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    const depsChanged = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
    return {
      ...actual,
      useId: () => `:focus-test-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        const prev = callbacks[idx];
        if (!prev || depsChanged(prev.deps, deps)) callbacks[idx] = { deps, value: fn };
        return callbacks[idx]!.value as T;
      },
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            prev?.cleanup?.();
            effects[idx] = { deps, cleanup: fn() };
          });
        }
      },
    };
  });

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale: 'zh' as OsmatLocale, t: MESSAGES.zh, setLocale: vi.fn() }),
  }));

  const runRender = <T,>(fn: () => T): T => {
    refIdx = 0; stateIdx = 0; cbIdx = 0; effectIdx = 0; idIdx = 0;
    pendingEffects = [];
    const result = fn();
    for (const run of pendingEffects) run();
    return result;
  };
  const flushRaf = () => {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of cbs) cb();
  };
  const cleanup = () => {
    for (const eff of effects) eff?.cleanup?.();
    rafQueue.clear();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
    if (origHTMLElement === undefined) delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
    else (globalThis as { HTMLElement?: unknown }).HTMLElement = origHTMLElement;
    vi.doUnmock('react');
    vi.doUnmock('react-dom');
    vi.doUnmock('../src/i18n/messages');
  };

  return { FakeHTMLElement, bodyEl, runRender, flushRaf, cleanup };
}

describe('Inline sub-view focus, BottomSheet focus trap, native dialog restore & overlay stack', () => {
  afterEach(() => vi.restoreAllMocks());

  it('useSettingsSubViewFocus moves focus into sub-view on enter and restores remounted opener on return', async () => {
    const h = await mountSimpleHookHarness();
    try {
      const { useSettingsSubViewFocus } = await import('../src/utils/useSettingsSubViewFocus');
      const rootContainer = new h.FakeHTMLElement();
      const opener1 = new h.FakeHTMLElement();
      opener1.attrs.set('aria-label', '背景与材质');
      rootContainer.children.push(opener1);
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = opener1;

      let subView: 'root' | 'background' = 'root';
      let hook = h.runRender(() => useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen: true }));
      hook.containerRef.current = rootContainer as unknown as HTMLDivElement;

      hook.captureOpener();
      opener1.isConnected = false;
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = h.bodyEl;

      const subContainer = new h.FakeHTMLElement();
      const backBtn = new h.FakeHTMLElement();
      backBtn.attrs.set('data-role', 'sub-back-btn');
      subContainer.children.push(backBtn);

      subView = 'background';
      hook = h.runRender(() => useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen: true }));
      hook.containerRef.current = subContainer as unknown as HTMLDivElement;
      h.flushRaf();
      expect(backBtn.focus).toHaveBeenCalledWith({ preventScroll: true });

      const remountedRoot = new h.FakeHTMLElement();
      const remountedOpener = new h.FakeHTMLElement();
      remountedOpener.attrs.set('aria-label', '背景与材质');
      remountedRoot.children.push(remountedOpener);

      subView = 'root';
      hook = h.runRender(() => useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen: true }));
      hook.containerRef.current = remountedRoot as unknown as HTMLDivElement;
      h.flushRaf();
      expect(remountedOpener.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      h.cleanup();
    }
  });

  it('BottomSheet focuses first focusable on open, traps Tab/Shift+Tab, and restores opener focus on close', async () => {
    const h = await mountSimpleHookHarness();
    try {
      const { BottomSheet } = await import('../src/components/Primitives');
      const triggerBtn = new h.FakeHTMLElement();
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = triggerBtn;

      const panelEl = new h.FakeHTMLElement();
      const firstBtn = new h.FakeHTMLElement();
      const lastBtn = new h.FakeHTMLElement();
      panelEl.children.push(firstBtn, lastBtn);

      let tree = h.runRender(() => BottomSheet({ open: true, onClose: vi.fn(), title: 'Sheet', children: null }));
      const panelNode = collectElements(tree).find((el) => el.props.role === 'dialog');
      expect(panelNode).toBeDefined();
      (panelNode!.props.ref as { current: unknown }).current = panelEl;
      h.flushRaf();
      expect(firstBtn.focus).toHaveBeenCalledWith({ preventScroll: true });

      const shiftTabEvent = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() };
      (panelNode!.props.onKeyDown as (e: unknown) => void)(shiftTabEvent);
      expect(shiftTabEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(lastBtn.focus).toHaveBeenCalledWith({ preventScroll: true });

      const tabEvent = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };
      (panelNode!.props.onKeyDown as (e: unknown) => void)(tabEvent);
      expect(tabEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(firstBtn.focus).toHaveBeenCalledTimes(2);

      tree = h.runRender(() => BottomSheet({ open: false, onClose: vi.fn(), title: 'Sheet', children: null }));
      expect(tree).toBeNull();
      expect(triggerBtn.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      h.cleanup();
    }
  });

  it('useNativeModalDialog restores focus to previously active element on unmount (Ctrl+K toggle)', async () => {
    const h = await mountSimpleHookHarness();
    try {
      const { useNativeModalDialog } = await import('../src/utils/useNativeModalDialog');
      const opener = new h.FakeHTMLElement();
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = opener;
      const dialog = {
        open: false,
        returnValue: '',
        contains: () => false,
        showModal: vi.fn(function (this: { open: boolean }) { this.open = true; }),
        close: vi.fn(function (this: { open: boolean }) { this.open = false; }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      h.runRender(() => useNativeModalDialog({ current: dialog as unknown as HTMLDialogElement }, true, vi.fn()));
      expect(dialog.showModal).toHaveBeenCalledTimes(1);
      h.cleanup();
      expect(opener.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      h.cleanup();
    }
  });

  it('SettingsNotificationsPanel preserves overlayBackStack order when ntfy preferences change', async () => {
    const h = await mountSimpleHookHarness();
    try {
      const { SettingsNotificationsPanel } = await import('../src/components/SettingsNotificationsPanel');
      const { SettingsNavRow, consumeTopOverlayBack, registerOverlayBackHandler } = await import('../src/components/Primitives');
      let prefs = {
        ...DEFAULT_UI_PREFS,
        notifications: { ...DEFAULT_UI_PREFS.notifications, ntfyServer: 'https://ntfy.sh', ntfyTopic: 'topic-a', ntfyToken: 'tok-1' },
      };
      const store = {
        settingsOpen: true,
        setSettingsOpen: vi.fn(),
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'desktop' },
        settings: { smartPcActiveMute: true },
        updateSettings: vi.fn(async () => true),
        pushToast: vi.fn(),
      } as unknown as OsmatProductStore;
      const render = () => h.runRender(() => SettingsNotificationsPanel({
        store,
        prefs,
        updateUiPrefs: (fn) => { prefs = fn(prefs); },
        settingsOpen: true,
        isMobile: false,
      }));

      let tree = render();
      (collectElements(tree).filter((el) => el.type === SettingsNavRow).at(-1)!.props.onClick as () => void)();
      tree = render();

      const childOverlayClose = vi.fn();
      const unregChild = registerOverlayBackHandler(childOverlayClose);
      prefs = { ...prefs, notifications: { ...prefs.notifications, ntfyTopic: 'topic-b', ntfyToken: 'tok-2' } };
      render();

      expect(consumeTopOverlayBack()).toBe(true);
      expect(childOverlayClose).toHaveBeenCalledTimes(1);
      unregChild();

      expect(consumeTopOverlayBack()).toBe(true);
      tree = render();
      expect(collectElements(tree).some((el) => el.type === SettingsNavRow)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('handleGlobalEscapePrecheck dismisses BottomSheet stacked above native <dialog> before deferring to <dialog>', async () => {
    const { consumeTopOverlayBack, isTopOverlayNativeDialog, registerOverlayBackHandler } = await import('../src/utils/overlayBackStack');
    const { NATIVE_OPEN_DIALOG_SELECTOR, handleGlobalEscapePrecheck } = await import('../src/utils/globalShortcutGuard');
    const fakeDialog = {} as Element;
    const docWithOpenDialog = {
      querySelector: (selector: string) => (selector === NATIVE_OPEN_DIALOG_SELECTOR ? fakeDialog : null),
    };
    const closeDialog = vi.fn();
    const closeSheet = vi.fn();
    const unregDialog = registerOverlayBackHandler(closeDialog, 'native-dialog');
    const unregSheet = registerOverlayBackHandler(closeSheet, 'overlay');
    try {
      expect(isTopOverlayNativeDialog()).toBe(false);
      const esc1 = { defaultPrevented: false, isComposing: false, preventDefault: vi.fn() };
      expect(handleGlobalEscapePrecheck(esc1, consumeTopOverlayBack, docWithOpenDialog)).toBe(true);
      expect(closeSheet).toHaveBeenCalledTimes(1);
      expect(closeDialog).not.toHaveBeenCalled();
      expect(esc1.preventDefault).toHaveBeenCalledTimes(1);

      unregSheet();
      expect(isTopOverlayNativeDialog()).toBe(true);
      const esc2 = { defaultPrevented: false, isComposing: false, preventDefault: vi.fn() };
      expect(handleGlobalEscapePrecheck(esc2, consumeTopOverlayBack, docWithOpenDialog)).toBe(true);
      expect(closeDialog).not.toHaveBeenCalled();
      expect(esc2.preventDefault).not.toHaveBeenCalled();
    } finally {
      unregSheet();
      unregDialog();
    }
  });
});
