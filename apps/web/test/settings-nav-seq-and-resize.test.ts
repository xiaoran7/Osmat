/**
 * Behavioral Regression Suite for `OsmatSettingsPage`:
 * 1. Sequence-gated `externalNavTarget` handling across `isMobile` & `magpiePlugin` changes.
 * 2. Deterministic sub-view resets (`'root'` + new `seq` and non-target clears).
 * 3. Desktop-to-mobile resize continuity without unmounting the active pane.
 * 4. Fresh mobile open without a shortcut initializing on the mobile category index list.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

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

async function mountSettingsHarness(opts: { isMobile?: boolean; open?: boolean; gateway?: boolean } = {}) {
  vi.resetModules();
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
      useId: () => `:settings-seq-${idIdx++}:`,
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
    useI18n: () => ({ locale: 'zh', t: MESSAGES.zh, setLocale: vi.fn() }),
  }));

  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return {
      ...actual,
      usePlatformGateway: () => ({ account: null }),
    };
  });

  const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
  const { SettingsConnectionPanel } = await import('../src/components/SettingsConnectionPanel');
  const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
  const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
  const { consumeTopOverlayBack } = await import('../src/components/Primitives');

  const setSettingsOpen = vi.fn();
  const store = {
    settingsOpen: opts.open ?? true,
    setSettingsOpen,
    connectionMode: opts.gateway ? 'platform-gateway' : 'server-hub',
    connectionLabel: '本机控制面',
    hostCapabilities: { platform: opts.isMobile ? 'android' : 'desktop' },
    settings: { hasAgentHubAuth: false, agentHubBaseUrl: '' },
    serverVersion: '2.11.1',
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;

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
      open: opts.open ?? true,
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
    for (const run of pendingLayoutEffects) run();
    for (const run of pendingEffects) run();
    const detailInner = elements.find((e) => String(e.props.className ?? '').includes('settings-md-detail-inner'));
    const searchInput = elements.find((e) => e.type === 'input' && e.props.type === 'search');
    const mobileIndexRows = elements.filter((e) => Boolean(e.props['data-settings-cat']));
    const connPanel = elements.find((e) => e.type === SettingsConnectionPanel);
    const pluginsPanel = elements.find((e) => e.type === SettingsPluginsPanel);
    const usagePanel = elements.find((e) => e.type === SettingsUsagePanel);
    return { elements, detailInner, searchInput, mobileIndexRows, connPanel, pluginsPanel, usagePanel };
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

  return { render, unmount, setSettingsOpen, consumeTopOverlayBack };
}

describe('OsmatSettingsPage sequence-gated shortcut handling & resize continuity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])('puts remote access second and opens the same category from search or shortcut (gateway: %s)', async gateway => {
    const harness = await mountSettingsHarness({ isMobile: true, gateway });
    try {
      const index = harness.render();
      expect(index.mobileIndexRows.slice(0, 3).map(row => row.props['data-settings-cat'])).toEqual(['connection', 'remote', 'chat']);
      (index.searchInput!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '远控' } });
      expect(harness.render().mobileIndexRows.map(row => row.props['data-settings-cat'])).toEqual(['remote']);
      const externalNavTarget = { category: 'remote', seq: 1 };
      harness.render({ externalNavTarget });
      const view = harness.render({ externalNavTarget });
      expect(view.detailInner?.key).toBe('remote:root');
      expect(view.elements.find(element => element.type === 'h1')?.props.children).toMatchObject({ props: { children: '远控与设备' } });
      expect(view.searchInput).toBeUndefined();
      if (!gateway) expect(view.pluginsPanel?.props.devicesOnly).toBe(true);
    } finally {
      harness.unmount();
    }
  });

  it('ignores stale externalNavTarget replays when isMobile or magpiePlugin changes', async () => {
    const h = await mountSettingsHarness({ isMobile: false });
    const mockMagpie = { reloadConfig: vi.fn(async () => {}) } as unknown as MagpiePluginStore;
    const staleTarget = { category: 'connection' as const, subView: 'agenthub', seq: 1 };
    try {
      // Initial shortcut opens connection -> agenthub (seq 1)
      h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: undefined });
      let view = h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: undefined });
      expect(view.detailInner?.key).toBe('connection:root');
      expect(view.connPanel?.props.initialSubView).toBe('agenthub');
      expect(view.connPanel?.props.initialSubViewSeq).toBe(1);

      // User switches to Appearance and enters a search query
      const navButtons = view.elements.filter((e) => String(e.props.className ?? '').includes('settings-md-nav-item'));
      const appearanceBtn = navButtons.find((btn) =>
        collectElements(btn.props.children as ReactNode).some((c) => c.props.children === '外观与背景'),
      );
      expect(appearanceBtn).toBeDefined();
      (appearanceBtn!.props.onClick as () => void)();
      view = h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: undefined });
      expect(view.detailInner?.key).toBe('appearance:root');

      (view.searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'theme' } });
      view = h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: undefined });
      expect(view.searchInput?.props.value).toBe('theme');

      // Viewport crosses desktop -> mobile -> desktop and magpiePlugin changes while staleTarget remains
      view = h.render({ externalNavTarget: staleTarget, isMobile: true, magpiePlugin: undefined });
      view = h.render({ externalNavTarget: staleTarget, isMobile: true, magpiePlugin: mockMagpie });
      view = h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: mockMagpie });
      expect(view.searchInput?.props.value).toBe('theme');

      // Clear search and verify active category is still Appearance (never snapped back to connection)
      const clearBtn = view.elements.find((e) => String(e.props.className ?? '').includes('remote-search-clear'));
      expect(clearBtn).toBeDefined();
      (clearBtn!.props.onClick as () => void)();
      view = h.render({ externalNavTarget: staleTarget, isMobile: false, magpiePlugin: mockMagpie });
      expect(view.detailInner?.key).toBe('appearance:root');
    } finally {
      h.unmount();
    }
  });

  it('deterministically resets target sub-views to root and clears non-target sub-views on new shortcuts', async () => {
    const h = await mountSettingsHarness({ isMobile: false });
    try {
      h.render({ externalNavTarget: { category: 'remote', subView: 'runner', seq: 1 } });
      let view = h.render({ externalNavTarget: { category: 'remote', subView: 'runner', seq: 1 } });
      expect(view.pluginsPanel?.props.initialSubView).toBe('runner');
      expect(view.pluginsPanel?.props.initialSubViewSeq).toBe(1);

      // 2. Root shortcut to plugins without subView (seq 2) -> explicit view: 'root', seq: 2
      h.render({ externalNavTarget: { category: 'plugins', seq: 2 } });
      view = h.render({ externalNavTarget: { category: 'plugins', seq: 2 } });
      expect(view.pluginsPanel?.props.initialSubView).toBe('root');
      expect(view.pluginsPanel?.props.initialSubViewSeq).toBe(2);

      // 3. Shortcut to connection -> model (seq 3)
      h.render({ externalNavTarget: { category: 'connection', subView: 'model', seq: 3 } });
      view = h.render({ externalNavTarget: { category: 'connection', subView: 'model', seq: 3 } });
      expect(view.connPanel?.props.initialSubView).toBe('model');
      expect(view.connPanel?.props.initialSubViewSeq).toBe(3);

      // 4. Root shortcut to connection without subView (seq 4) -> explicit view: 'root', seq: 4
      h.render({ externalNavTarget: { category: 'connection', seq: 4 } });
      view = h.render({ externalNavTarget: { category: 'connection', seq: 4 } });
      expect(view.connPanel?.props.initialSubView).toBe('root');
      expect(view.connPanel?.props.initialSubViewSeq).toBe(4);

      h.render({ externalNavTarget: { category: 'usage', subView: 'local', seq: 5 } });
      view = h.render({ externalNavTarget: { category: 'usage', subView: 'local', seq: 5 } });
      expect(view.usagePanel?.props.subView).toBe('local');

      h.render({ externalNavTarget: { category: 'remote', subView: 'host-status', seq: 6 } });
      view = h.render({ externalNavTarget: { category: 'remote', subView: 'host-status', seq: 6 } });
      expect(view.pluginsPanel?.props.initialSubView).toBe('host-status');
      expect(view.pluginsPanel?.props.initialSubViewSeq).toBe(6);

      // Navigating to connection via shortcut to appearance (seq 7) and then clicking connection left rail must not inherit stale connSubTarget
      h.render({ externalNavTarget: { category: 'appearance', seq: 7 } });
      view = h.render({ externalNavTarget: { category: 'appearance', seq: 7 } });
      expect(view.detailInner?.key).toBe('appearance:root');
      const navButtons = view.elements.filter((e) => String(e.props.className ?? '').includes('settings-md-nav-item'));
      (navButtons[0]!.props.onClick as () => void)();
      view = h.render({ externalNavTarget: { category: 'appearance', seq: 7 } });
      expect(view.connPanel?.props.initialSubView).toBeUndefined();
      expect(view.connPanel?.props.initialSubViewSeq).toBe(0);
    } finally {
      h.unmount();
    }
  });

  it('keeps active pane mounted with drillDir none when resizing desktop to mobile while open', async () => {
    const h = await mountSettingsHarness({ isMobile: false, open: true });
    try {
      // Open on desktop without any shortcut
      let view = h.render({ isMobile: false, open: true });
      expect(view.detailInner?.key).toBe('connection:root');
      expect(view.connPanel).toBeDefined();
      expect(view.mobileIndexRows.length).toBe(0);

      // Transition render: desktop -> mobile while open must NOT flash 'index' or unmount connPanel
      view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('connection:root');
      expect(view.detailInner?.props['data-dir']).toBe('none');
      expect(view.connPanel).toBeDefined();
      expect(view.mobileIndexRows.length).toBe(0);

      // Post-effect settled render on mobile keeps pane mounted with drillDir 'none'
      view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('connection:root');
      expect(view.detailInner?.props['data-dir']).toBe('none');
      expect(view.connPanel).toBeDefined();

      // Back button on mobile still drills back to the category index list
      h.consumeTopOverlayBack();
      expect(h.setSettingsOpen).not.toHaveBeenCalled();
      view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('index');
      expect(view.mobileIndexRows.length).toBeGreaterThan(0);
    } finally {
      h.unmount();
    }
  });

  it('shows mobile category index on fresh mobile open and after closing and reopening on mobile', async () => {
    const h = await mountSettingsHarness({ isMobile: true, open: true });
    try {
      // Fresh open directly on mobile without shortcut
      let view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('index');
      expect(view.mobileIndexRows.length).toBeGreaterThan(0);

      // Drill into a category, close Settings, and reopen on mobile -> back to index
      (view.mobileIndexRows[0]!.props.onClick as () => void)();
      view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('connection:root');

      h.render({ isMobile: true, open: false });
      view = h.render({ isMobile: true, open: true });
      expect(view.detailInner?.key).toBe('index');
      expect(view.mobileIndexRows.length).toBeGreaterThan(0);
    } finally {
      h.unmount();
    }
  });

  it.each([false, true])('navigates from previously active usage category to auth settings when Sign in banner fires after closing Settings (gateway: %s)', async (gateway) => {
    const h = await mountSettingsHarness({ isMobile: false, open: true, gateway });
    const { resolveAuthSettingsTarget, SidebarStatusBanner } = await import('../src/components/SidebarStatusBanner');
    const { PlatformAccountPanel } = await import('../src/components/PlatformAccountPanel');
    try {
      // 1. User opens Settings and navigates to an unrelated category ("usage")
      let view = h.render({ open: true });
      const navButtons = view.elements.filter((e) => String(e.props.className ?? '').includes('settings-md-nav-item'));
      const usageBtn = navButtons.find((btn) =>
        collectElements(btn.props.children as ReactNode).some((c) => String(c.props.children ?? '').includes('用量')),
      );
      expect(usageBtn).toBeDefined();
      (usageBtn!.props.onClick as () => void)();
      view = h.render({ open: true });
      expect(view.detailInner?.key).toBe('usage:root');

      // 2. Close Settings — generic reopen without externalNavTarget would stay on "usage"
      h.render({ open: false });
      view = h.render({ open: true });
      expect(view.detailInner?.key).toBe('usage:root');
      h.render({ open: false });

      // 3. Click Sign in button on SidebarStatusBanner, triggering targeted auth settings navigation
      let seq = 0;
      let externalNavTarget: { category: 'connection'; subView?: 'agenthub'; seq: number } | undefined;
      const onSignIn = () => {
        const target = resolveAuthSettingsTarget(gateway ? 'platform-gateway' : 'server-hub');
        seq += 1;
        externalNavTarget = { ...target, seq };
      };
      const bannerTree = SidebarStatusBanner({
        error: 'Failed to fetch',
        gatewayPhase: 'auth_required',
        isEn: false,
        onSignIn,
      });
      const signInBtn = collectElements(bannerTree).find(
        (e) => e.type === 'button' && String(e.props.className ?? '').includes('ah-sb-banner-action'),
      );
      expect(signInBtn).toBeDefined();
      (signInBtn!.props.onClick as () => void)();
      expect(externalNavTarget).toEqual(
        gateway
          ? { category: 'connection', seq: 1 }
          : { category: 'connection', subView: 'agenthub', seq: 1 },
      );

      // 4. Reopen Settings with externalNavTarget -> switches away from usage to login-related settings
      h.render({ open: true, externalNavTarget });
      view = h.render({ open: true, externalNavTarget });
      expect(view.detailInner?.key).toBe('connection:root');
      if (gateway) {
        expect(view.elements.some((e) => e.type === PlatformAccountPanel)).toBe(true);
      } else {
        expect(view.connPanel?.props.initialSubView).toBe('agenthub');
        expect(view.connPanel?.props.initialSubViewSeq).toBe(1);
      }
    } finally {
      h.unmount();
    }
  });
});
