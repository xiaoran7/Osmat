/**
 * Behavioral regression tests for Magpie disabled sub-view exit in Settings,
 * MagpieStage Escape key guards, and narrow-screen wrapping in magpie-plugin.css.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

interface MockHookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps?: unknown[]; value: unknown }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effectIdx: number;
  idIdx: number;
}

function createHarness(): MockHookHarness {
  return {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    prevDeps: [],
    cleanups: [],
    stateIdx: 0,
    refIdx: 0,
    memoIdx: 0,
    effectIdx: 0,
    idIdx: 0,
  };
}

function flushEffects(h: MockHookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function unmountHarness(h: MockHookHarness): void {
  for (const cleanup of h.cleanups) cleanup?.();
  h.cleanups = [];
}

function collectElements(node: ReactNode, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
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

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<{ children?: ReactNode; title?: string }>).props;
    return collectText(props.children ?? props.title);
  }
  return '';
}

function makeMagpieConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'https://magpie.example.com',
    effectiveBaseUrl: 'https://magpie.example.com',
    hasApiKey: true,
    apiKeyMasked: 'mp-***9',
    ...overrides,
  };
}

function makeMagpieStore(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: makeMagpieConfig(),
    configLoaded: true,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: false,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 2, baseUrl: 'https://magpie.example.com' })),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
    ...overrides,
  };
}

function makeProductStore(): OsmatProductStore {
  return {
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux' },
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    sessions: [],
    checkpoints: [],
    models: [],
    serverVersion: '2.11.7',
    gatewayBaseUrl: '',
    osmatHome: { rootDir: '~/.Osmat' },
    pushToast: vi.fn(),
    refreshAndroidStatus: vi.fn(async () => {}),
    invokeShizukuAction: vi.fn(async () => ({ ok: false })),
  } as unknown as OsmatProductStore;
}

async function setupHookTestEnv() {
  vi.resetModules();
  const h = createHarness();
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;

  const mockDocument = {
    body: {},
    activeElement: null as unknown,
  };
  const mockWindow = {
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };

  (globalThis as Record<string, unknown>).HTMLElement = class {};
  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = mockDocument;

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return { ...actual, createPortal: (children: ReactNode) => children };
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
      memo: <T,>(comp: T) => comp,
      useId: () => `:test-${h.idIdx++}:`,
      useState: <T,>(init: T | (() => T)) => {
        const idx = h.stateIdx++;
        if (!(idx in h.states)) {
          h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
        };
        return [h.states[idx] as T, setter] as const;
      },
      useRef: <T,>(init: T) => {
        const idx = h.refIdx++;
        if (!(idx in h.refs)) h.refs[idx] = { current: init };
        return h.refs[idx];
      },
      useCallback: <T,>(fn: T) => fn,
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = h.memoIdx++;
        const prev = h.memos[idx];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) h.memos[idx] = { deps, value: factory() };
        return h.memos[idx]!.value as T;
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
      useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
    };
  });

  const renderWithHarness = <T,>(renderFn: () => T): T => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.memoIdx = 0;
    h.effectIdx = 0;
    const out = renderFn();
    flushEffects(h);
    return out;
  };

  const dispatchWindowKeyDown = (event: Record<string, unknown>) => {
    for (const fn of [...(listeners.get('keydown') ?? [])]) {
      fn(event);
    }
  };

  const cleanup = () => {
    unmountHarness(h);
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    (globalThis as Record<string, unknown>).HTMLElement = origHTMLElement;
  };

  return { h, mockDocument, renderWithHarness, dispatchWindowKeyDown, cleanup };
}

function parseCssRuleDeclarations(css: string, targetSelector: string): Map<string, string> {
  const decls = new Map<string, string>();
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let cursor = 0;
  while (cursor < stripped.length) {
    const openIdx = stripped.indexOf('{', cursor);
    if (openIdx < 0) break;
    const selectorText = stripped.slice(cursor, openIdx).trim();
    let depth = 1;
    let i = openIdx + 1;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth += 1;
      else if (stripped[i] === '}') depth -= 1;
      i += 1;
    }
    const body = stripped.slice(openIdx + 1, i - 1);
    const selectors = selectorText.split(',').map((s) => s.trim());
    if (selectors.includes(targetSelector)) {
      for (const part of body.split(';')) {
        const colonIdx = part.indexOf(':');
        if (colonIdx < 0) continue;
        const prop = part.slice(0, colonIdx).trim().toLowerCase();
        const val = part.slice(colonIdx + 1).trim().toLowerCase();
        if (prop) decls.set(prop, val);
      }
    }
    cursor = i;
  }
  return decls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SettingsPluginsPanel Magpie telemetry disable teardown', () => {
  it('exits magpie-telemetry to magpie when Magpie is disabled, and to root when magpiePlugin is absent', async () => {
    const env = await setupHookTestEnv();
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore();

      // 1. Active magpie-telemetry with Magpie enabled
      let tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }),
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 配额与用量看板');

      // 2. Disable Magpie -> effect exits magpie-telemetry to magpie config sub-view
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 云端网关插件');
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');

      // 3. Re-enter telemetry and drop magpiePlugin completely -> exits to root
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }),
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 2,
        }),
      );
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: undefined,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 2,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: undefined,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 2,
        }),
      );
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');
      expect(collectText(tree)).not.toContain('Magpie 云端网关插件');

      // 4. Re-enter telemetry and mark magpieAvailable=false -> exits to root
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 3,
        }),
      );
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 3,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 3,
        }),
      );
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');
    } finally {
      env.cleanup();
    }
  });
});

describe('OsmatSettingsPage usageView Magpie disable teardown and external nav gate', () => {
  it('gates external usage navigation to magpie on enabled and resets usageView to root on disable', async () => {
    const env = await setupHookTestEnv();
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const store = makeProductStore();

      const renderSettings = (magpiePlugin: MagpiePluginStore | undefined, seq: number) =>
        env.renderWithHarness(() =>
          OsmatSettingsPage({
            open: true,
            store,
            magpiePlugin,
            themeMode: 'light',
            onThemeModeChange: () => {},
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
            externalNavTarget: { category: 'usage', subView: 'magpie', seq },
          }),
        );

      const getUsageSubView = (tree: ReactNode) => {
        const panel = collectElements(tree).find((el) => el.type === SettingsUsagePanel);
        return panel?.props.subView;
      };

      // 1. External nav to usage/magpie while disabled stays on root
      renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }), 1);
      let tree = renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }), 1);
      expect(getUsageSubView(tree)).toBe('root');

      // 2. External nav to usage/magpie while enabled enters magpie sub-view
      renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }), 2);
      tree = renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }), 2);
      expect(getUsageSubView(tree)).toBe('magpie');

      // 3. Disabling Magpie while on usageView === 'magpie' resets usageView to 'root'
      renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }), 2);
      tree = renderSettings(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }), 2);
      expect(getUsageSubView(tree)).toBe('root');
    } finally {
      env.cleanup();
    }
  });

  it('routes disabled Magpie row clicks in SettingsUsagePanel to onOpenMagpieConfig when provided', async () => {
    const env = await setupHookTestEnv();
    try {
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const store = makeProductStore();
      const onNavigate = vi.fn();
      const onOpenMagpieConfig = vi.fn();

      const tree = env.renderWithHarness(() =>
        SettingsUsagePanel({
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
          subView: 'root',
          onNavigate,
          onOpenMagpieConfig,
        }),
      );
      const magpieRow = collectElements(tree).find(
        (el) => typeof el.props.onClick === 'function' && String(el.props.title ?? '').includes('Magpie'),
      );
      expect(magpieRow).toBeDefined();
      (magpieRow!.props.onClick as () => void)();
      expect(onOpenMagpieConfig).toHaveBeenCalledTimes(1);
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });
});

describe('MagpieStage Escape key exit and overlay/editable guards', () => {
  it('calls onBackToChat on Escape when visible, and ignores hidden, prevented, composing, editable, or overlay-active events', async () => {
    const env = await setupHookTestEnv();
    try {
      const { MagpieStage } = await import('../src/components/MagpieStage');
      const { registerOverlayBackHandler } = await import('../src/components/Primitives');
      const store = makeProductStore();
      const magpiePlugin = makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) });
      const onBackToChat = vi.fn();

      const renderStage = (visible: boolean) =>
        env.renderWithHarness(() =>
          MagpieStage({
            store,
            magpiePlugin,
            visible,
            onBackToChat,
          }),
        );

      // 1. Active visible stage exits on Escape
      renderStage(true);
      const escapeEv = { key: 'Escape', defaultPrevented: false, isComposing: false, target: null, preventDefault: vi.fn() };
      env.dispatchWindowKeyDown(escapeEv);
      expect(onBackToChat).toHaveBeenCalledTimes(1);
      expect(escapeEv.preventDefault).toHaveBeenCalledTimes(1);

      // 2. Ignores defaultPrevented, isComposing, and legacy IME keyCode === 229
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: true, isComposing: false, target: null, preventDefault: vi.fn() });
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: true, target: null, preventDefault: vi.fn() });
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, keyCode: 229, target: null, preventDefault: vi.fn() });
      expect(onBackToChat).toHaveBeenCalledTimes(1);

      // 3. Ignores editable targets and focused editable controls
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: { tagName: 'INPUT' }, preventDefault: vi.fn() });
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: { tagName: 'TEXTAREA' }, preventDefault: vi.fn() });
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: { tagName: 'SELECT' }, preventDefault: vi.fn() });
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: { tagName: 'DIV', isContentEditable: true }, preventDefault: vi.fn() });
      env.mockDocument.activeElement = { tagName: 'INPUT' };
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: null, preventDefault: vi.fn() });
      env.mockDocument.activeElement = null;
      expect(onBackToChat).toHaveBeenCalledTimes(1);

      // 4. Ignores Escape when an overlay back handler is active
      const unregisterOverlay = registerOverlayBackHandler(() => {});
      try {
        env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: null, preventDefault: vi.fn() });
        expect(onBackToChat).toHaveBeenCalledTimes(1);
      } finally {
        unregisterOverlay();
      }

      // 5. Detached when visible becomes false
      renderStage(false);
      env.dispatchWindowKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, target: null, preventDefault: vi.fn() });
      expect(onBackToChat).toHaveBeenCalledTimes(1);
    } finally {
      env.cleanup();
    }
  });
});

describe('useDisabledPluginStageReset mount latch teardown', () => {
  it('resets magpie and dovet mount latches only on confirmed disablement, preserving latches during cold boot', async () => {
    const env = await setupHookTestEnv();
    try {
      const { useDisabledPluginStageReset } = await import('../src/utils/pluginStageGuard');
      let stage: 'local' | 'dovet' | 'magpie' = 'local';
      const setPrimaryStage = vi.fn((next: 'local' | 'dovet' | 'magpie') => { stage = next; });
      const stageTrail = { current: [] as Array<{ stage: 'local' | 'dovet' | 'magpie' }> };
      const onResetMagpieMount = vi.fn();
      const onResetDovetMount = vi.fn();

      const renderReset = (magpieEnabled: boolean, magpieConfigLoaded: boolean, dovetEnabled: boolean, dovetConfigLoaded: boolean) =>
        env.renderWithHarness(() =>
          useDisabledPluginStageReset({
            primaryStage: stage,
            setPrimaryStage,
            stageTrail,
            magpiePlugin: { config: { enabled: magpieEnabled }, configLoaded: magpieConfigLoaded },
            dovetPlugin: { config: { enabled: dovetEnabled }, configLoaded: dovetConfigLoaded },
            onResetMagpieMount,
            onResetDovetMount,
          }),
        );

      // Cold boot before configLoaded: neither mount latch should be reset
      renderReset(false, false, false, false);
      expect(onResetMagpieMount).not.toHaveBeenCalled();
      expect(onResetDovetMount).not.toHaveBeenCalled();

      // Config loads with both plugins enabled: still no resets
      renderReset(true, true, true, true);
      expect(onResetMagpieMount).not.toHaveBeenCalled();
      expect(onResetDovetMount).not.toHaveBeenCalled();

      // Disabling Magpie resets only Magpie mount latch
      renderReset(false, true, true, true);
      expect(onResetMagpieMount).toHaveBeenCalledTimes(1);
      expect(onResetDovetMount).not.toHaveBeenCalled();

      // Re-enabling Magpie does not fire reset; disabling Dovet resets only Dovet mount latch
      onResetMagpieMount.mockClear();
      renderReset(true, true, false, true);
      expect(onResetMagpieMount).not.toHaveBeenCalled();
      expect(onResetDovetMount).toHaveBeenCalledTimes(1);
    } finally {
      env.cleanup();
    }
  });
});

describe('magpie-plugin.css narrow wrapping rules', () => {
  const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/magpie-plugin.css'), 'utf8');

  it('declares flex-wrap: wrap and min-width: 0 on .mp-telemetry-host and .mp-row-between', () => {
    const hostDecls = parseCssRuleDeclarations(css, '.mp-telemetry-host');
    expect(hostDecls.get('flex-wrap')).toBe('wrap');
    expect(hostDecls.get('min-width')).toBe('0');

    const rowDecls = parseCssRuleDeclarations(css, '.mp-row-between');
    expect(rowDecls.get('flex-wrap')).toBe('wrap');
    expect(rowDecls.get('min-width')).toBe('0');
  });
});
