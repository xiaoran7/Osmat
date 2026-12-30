/**
 * Behavioral regression suite for desktop active-category sub-view reset,
 * SettingsUsagePanel opener focus restoration via useSettingsSubViewFocus,
 * and root `.settings-pane-stack` `tabIndex={-1}` parity across Settings panels.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import { createHostPluginRegistry } from '../src/plugins';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import type { UsageSubView } from '../src/components/SettingsUsagePanel';

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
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

class FakeHTMLElement {
  id = '';
  isConnected = true;
  attrs = new Map<string, string>();
  children: FakeHTMLElement[] = [];
  parent: FakeHTMLElement | null = null;
  className = '';
  scrollTop = 0;
  focus = vi.fn(() => {
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = this;
  });

  append(child: FakeHTMLElement) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  closest(selector: string): FakeHTMLElement | null {
    const cls = selector.startsWith('.') ? selector.slice(1) : selector;
    let cur: FakeHTMLElement | null = this;
    while (cur) {
      if (cur.className.split(/\s+/).includes(cls)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelector(selector: string): FakeHTMLElement | null {
    if (selector === '.ht-settings-title-group button') {
      return this.findDescendant((el) => el.attrs.get('data-role') === 'header-back');
    }
    if (selector === '.settings-sub-back-bar button') {
      return this.findDescendant((el) => el.attrs.get('data-role') === 'sub-back-btn');
    }
    return null;
  }

  querySelectorAll(): FakeHTMLElement[] {
    const result: FakeHTMLElement[] = [];
    const walk = (node: FakeHTMLElement) => {
      for (const child of node.children) {
        result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }

  private findDescendant(pred: (el: FakeHTMLElement) => boolean): FakeHTMLElement | null {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.findDescendant(pred);
      if (nested) return nested;
    }
    return null;
  }
}

async function mountHookEnv(locale: OsmatLocale = 'zh') {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  const layoutEffects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let pendingLayoutEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let layoutIdx = 0;
  let idIdx = 0;
  let rafId = 0;
  const rafQueue = new Map<number, () => void>();

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
  const bodyEl = new FakeHTMLElement();

  (globalThis as Record<string, unknown>).HTMLElement = FakeHTMLElement;
  (globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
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
    const changed = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
    return {
      ...actual,
      memo: <T,>(comp: T) => comp,
      useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
      useId: () => `:subview-reset-test-${idIdx++}:`,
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
        if (!prev || changed(prev.deps, deps)) memos[idx] = { deps, value: factory() };
        return memos[idx]!.value as T;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        const prev = callbacks[idx];
        if (!prev || changed(prev.deps, deps)) callbacks[idx] = { deps, value: fn };
        return callbacks[idx]!.value as T;
      },
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || changed(prev.deps, deps)) {
          pendingEffects.push(() => {
            prev?.cleanup?.();
            effects[idx] = { deps, cleanup: fn() };
          });
        }
      },
      useLayoutEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = layoutIdx++;
        const prev = layoutEffects[idx];
        if (!prev || changed(prev.deps, deps)) {
          pendingLayoutEffects.push(() => {
            prev?.cleanup?.();
            layoutEffects[idx] = { deps, cleanup: fn() };
          });
        }
      },
    };
  });

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale, t: MESSAGES[locale], m: MESSAGES[locale], setLocale: vi.fn() }),
  }));

  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return { ...actual, usePlatformGateway: () => ({ account: null }) };
  });

  const runRender = <T,>(fn: () => T, afterRender?: (tree: T) => void): T => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    cbIdx = 0;
    effectIdx = 0;
    layoutIdx = 0;
    idIdx = 0;
    pendingLayoutEffects = [];
    pendingEffects = [];
    const result = fn();
    afterRender?.(result);
    for (const run of pendingLayoutEffects) run();
    for (const run of pendingEffects) run();
    return result;
  };

  const resetHookState = () => {
    for (const eff of [...effects, ...layoutEffects]) eff?.cleanup?.();
    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    callbacks.length = 0;
    effects.length = 0;
    layoutEffects.length = 0;
  };

  const flushRaf = () => {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of cbs) cb();
  };

  const cleanup = () => {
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

  return { bodyEl, runRender, resetHookState, flushRaf, cleanup };
}

function makeMockStore(platform: 'desktop' | 'android' = 'desktop'): OsmatProductStore {
  return {
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    connectionMode: 'server-hub',
    connectionLabel: '本机控制面',
    gatewayBaseUrl: 'http://127.0.0.1:4390',
    hostCapabilities: { platform },
    sessions: [],
    checkpoints: [],
    models: [],
    skills: [],
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
      upstreamBaseUrl: '',
      smartPcActiveMute: true,
    },
    serverVersion: '2.11.7',
    updateSettings: vi.fn(async () => true),
    pushToast: vi.fn(),
    refreshConfig: vi.fn(async () => {}),
    checkConnection: vi.fn(async () => true),
  } as unknown as OsmatProductStore;
}

describe('Desktop active-category reset, Usage focus restoration & root tabIndex parity', () => {
  afterEach(() => vi.restoreAllMocks());

  it('increments .settings-md-detail-inner key on desktop active-category clicks and keeps SettingsUsagePanel mounted across usage sub-views', async () => {
    const env = await mountHookEnv('zh');
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const store = makeMockStore('desktop');
      const scrollEl = new FakeHTMLElement();

      const renderPage = (overrides: Record<string, unknown> = {}) => {
        const tree = env.runRender(
          () =>
            (OsmatSettingsPage as unknown as (p: Record<string, unknown>) => ReactElement)({
              open: true,
              store,
              isMobile: false,
              inTauriHost: false,
              themeMode: 'light',
              onThemeModeChange: vi.fn(),
              prefs: DEFAULT_UI_PREFS,
              updateUiPrefs: vi.fn(),
              resetAppearance: vi.fn(async () => {}),
              customMediaObjectUrl: '',
              setCustomMediaObjectUrl: vi.fn(),
              ...overrides,
            }),
          (t) => {
            const els = collectElements(t);
            const scroller = els.find((e) => String(e.props.className ?? '') === 'settings-md-detail');
            if (scroller?.props.ref) (scroller.props.ref as { current: unknown }).current = scrollEl;
          },
        );
        const elements = collectElements(tree);
        const detailInner = elements.find((e) => String(e.props.className ?? '').includes('settings-md-detail-inner'));
        const navButtons = elements.filter((e) => String(e.props.className ?? '').includes('settings-md-nav-item'));
        const usagePanel = elements.find((e) => e.type === SettingsUsagePanel);
        return { elements, detailInner, navButtons, usagePanel };
      };

      // Initial active category is connection:0
      let snap = renderPage();
      expect(snap.detailInner?.key).toBe('connection:0');

      // Clicking active desktop category (connection) increments categoryResetSeq and resets scrollTop
      scrollEl.scrollTop = 240;
      (snap.navButtons[0]!.props.onClick as () => void)();
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('connection:1');
      expect(scrollEl.scrollTop).toBe(0);

      // Clicking a different category (chat, index 2) switches without incrementing categoryResetSeq
      (snap.navButtons[2]!.props.onClick as () => void)();
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('chat:1');

      // Clicking active chat rail item again resets nested sub-views via key increment
      (snap.navButtons[2]!.props.onClick as () => void)();
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('chat:2');

      // Navigate into Usage -> local sub-view: key stays usage:2 so SettingsUsagePanel stays mounted
      (snap.navButtons[6]!.props.onClick as () => void)();
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('usage:2');
      expect(snap.usagePanel?.props.settingsOpen).toBe(true);
      expect(snap.usagePanel?.props.subView).toBe('root');

      (snap.usagePanel!.props.onNavigate as (v: UsageSubView) => void)('local');
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('usage:2');
      expect(snap.usagePanel?.props.subView).toBe('local');

      // Clicking active Usage rail item resets usageView back to root and bumps key
      (snap.navButtons[6]!.props.onClick as () => void)();
      snap = renderPage();
      expect(snap.detailInner?.key).toBe('usage:3');
      expect(snap.usagePanel?.props.subView).toBe('root');
    } finally {
      env.cleanup();
    }
  });

  it('restores focus to the exact SettingsUsagePanel opener row on Back and falls back to containerRef when opener is absent', async () => {
    const env = await mountHookEnv('zh');
    try {
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const { SettingsNavRow } = await import('../src/components/Primitives');
      const store = makeMockStore('desktop');

      const registry = createHostPluginRegistry();
      registry.register({
        id: 'acme-usage',
        manifest: {
          id: 'acme-usage',
          name: 'Acme Usage',
          version: '1.0.0',
          description: 'Acme plugin usage',
          enabled: true,
          uiSlots: [{ slot: 'usage', label: 'Acme 额度统计' }],
        },
        usage: {
          title: 'Acme 额度统计',
          render: () => null,
        },
      });

      const pageEl = new FakeHTMLElement();
      pageEl.className = 'settings-page';
      const headerBackBtn = new FakeHTMLElement();
      headerBackBtn.attrs.set('data-role', 'header-back');
      pageEl.append(headerBackBtn);

      let subView: UsageSubView = 'root';
      const onNavigate = vi.fn((next: UsageSubView) => {
        subView = next;
      });

      const renderUsage = (containerEl: FakeHTMLElement) => {
        pageEl.children = [headerBackBtn];
        pageEl.append(containerEl);
        let rootStack: ReactElement<Record<string, unknown>> | undefined;
        const tree = env.runRender(
          () =>
            SettingsUsagePanel({
              store,
              pluginRegistry: registry,
              settingsOpen: true,
              subView,
              onNavigate,
            }),
          (t) => {
            const els = collectElements(t);
            rootStack = els.find((e) => String(e.props.className ?? '').includes('settings-pane-stack'));
            if (rootStack?.props.ref) {
              (rootStack.props.ref as { current: unknown }).current = containerEl;
            }
          },
        );
        const elements = collectElements(tree);
        const navRows = elements.filter((e) => e.type === SettingsNavRow);
        return { rootStack, navRows };
      };

      // Verify all 3 opener rows restore focus via useSettingsSubViewFocus
      const cases: Array<{ rowIndex: number; targetView: UsageSubView; label: string }> = [
        { rowIndex: 0, targetView: 'workstations', label: '工作站 Token 与费用统计' },
        { rowIndex: 1, targetView: 'acme-usage', label: 'Acme 额度统计' },
        { rowIndex: 2, targetView: 'local', label: '本机 Osmat 会话统计' },
      ];

      for (const tc of cases) {
        const rootBefore = new FakeHTMLElement();
        const openerEl = new FakeHTMLElement();
        openerEl.attrs.set('aria-label', tc.label);
        rootBefore.append(openerEl);
        (globalThis.document as unknown as { activeElement: unknown }).activeElement = openerEl;

        const rootSnap = renderUsage(rootBefore);
        expect(rootSnap.rootStack?.props.tabIndex).toBe(-1);

        // Click opener row -> captures opener and navigates into sub-view
        (rootSnap.navRows[tc.rowIndex]!.props.onClick as () => void)();
        expect(onNavigate).toHaveBeenCalledWith(tc.targetView);
        openerEl.isConnected = false;
        (globalThis.document as unknown as { activeElement: unknown }).activeElement = env.bodyEl;

        // Render sub-view -> focuses header Back button and renders tabIndex={-1}
        const subContainer = new FakeHTMLElement();
        const subSnap = renderUsage(subContainer);
        expect(subSnap.rootStack?.props.tabIndex).toBe(-1);
        headerBackBtn.focus.mockClear();
        env.flushRaf();
        expect(headerBackBtn.focus).toHaveBeenCalledWith({ preventScroll: true });

        // Return to root -> focuses remounted opener button matching aria-label
        subView = 'root';
        const rootAfter = new FakeHTMLElement();
        const remountedOpener = new FakeHTMLElement();
        remountedOpener.attrs.set('aria-label', tc.label);
        rootAfter.append(remountedOpener);
        renderUsage(rootAfter);
        env.flushRaf();
        expect(remountedOpener.focus).toHaveBeenCalledWith({ preventScroll: true });
      }

      // Fallback: deep-link into sub-view without captureOpener, then return -> focuses root container
      subView = 'local';
      renderUsage(new FakeHTMLElement());
      env.flushRaf();

      subView = 'root';
      const fallbackRoot = new FakeHTMLElement();
      renderUsage(fallbackRoot);
      env.flushRaf();
      expect(fallbackRoot.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      env.cleanup();
    }
  });

  it('renders tabIndex={-1} on root .settings-pane-stack containers across all five Settings panels', async () => {
    const env = await mountHookEnv('zh');
    try {
      const { SettingsChatPanel } = await import('../src/components/SettingsChatAndNotifPanels');
      const { SettingsAppearanceSection } = await import('../src/components/SettingsAppearanceSection');
      const { SettingsNotificationsPanel } = await import('../src/components/SettingsNotificationsPanel');
      const { SettingsConnectionPanel } = await import('../src/components/SettingsConnectionPanel');
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeMockStore('desktop');

      const assertRootStackTabIndex = (renderFn: () => ReactElement) => {
        env.resetHookState();
        const tree = env.runRender(renderFn);
        const rootStack = collectElements(tree).find((e) =>
          String(e.props.className ?? '').includes('settings-pane-stack'),
        );
        expect(rootStack).toBeDefined();
        expect(rootStack?.props.tabIndex).toBe(-1);
        expect(rootStack?.props.ref).toBeDefined();
      };

      assertRootStackTabIndex(() =>
        SettingsChatPanel({
          store,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          settingsOpen: true,
          isMobile: false,
        }) as ReactElement,
      );

      assertRootStackTabIndex(() =>
        SettingsAppearanceSection({
          themeMode: 'light',
          onThemeModeChange: vi.fn(),
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: vi.fn(),
          onToast: vi.fn(),
          settingsOpen: true,
          isMobile: false,
        }) as ReactElement,
      );

      assertRootStackTabIndex(() =>
        SettingsNotificationsPanel({
          store,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          settingsOpen: true,
          isMobile: false,
        }) as ReactElement,
      );

      assertRootStackTabIndex(() =>
        SettingsConnectionPanel({
          store,
          settingsOpen: true,
        }) as ReactElement,
      );

      assertRootStackTabIndex(() =>
        SettingsPluginsPanel({
          devicesOnly: true,
          store,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          settingsOpen: true,
          isMobile: false,
        }) as ReactElement,
      );

      assertRootStackTabIndex(() =>
        SettingsPluginsPanel({
          devicesOnly: false,
          store,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          settingsOpen: true,
          isMobile: false,
        }) as ReactElement,
      );
    } finally {
      env.cleanup();
    }
  });
});
