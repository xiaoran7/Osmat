/**
 * Behavioral unit tests for Magpie lifecycle client, store transitions,
 * uninstall teardown/stage reset, and Settings lifecycle card visibility.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  callbackIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return ':mp-lc:';
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.callbackIdx++;
      const prev = h.callbacks[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) h.callbacks[idx] = { fn, deps };
      return h.callbacks[idx]!.fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import * as magpieLifecycleClient from '../src/lib/magpieLifecycleClient';
import {
  fetchMagpiePluginLifecycle,
  installMagpiePlugin,
  migrateMagpieLegacyPlugin,
  parseMagpieLifecycleStatus,
  uninstallMagpiePlugin,
  type MagpiePluginLifecycleStatus,
} from '../src/lib/magpieLifecycleClient';
import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { I18nProvider } from '../src/i18n/messages';
import { createBuiltinHostPluginRegistry } from '../src/plugins/builtinAdapters';
import { MagpiePluginLifecycleCard } from '../src/plugins/MagpiePluginLifecycleCard';
import { SettingsPluginsPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { createDormantMagpiePluginStore } from '../src/state/deferredPluginStubs';
import {
  OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY,
  readOptionalPluginActivationHint,
  writeOptionalPluginActivationHint,
} from '../src/state/pluginAvailability';
import * as productModelProbe from '../src/state/productModelProbe';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { useDeferredOptionalPlugins } from '../src/state/useDeferredOptionalPlugins';
import { useMagpiePluginStore, type MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';
import { useDisabledPluginStageReset, type StageTrailEntry } from '../src/utils/pluginStageGuard';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], effects: [], stateIdx: 0, refIdx: 0, callbackIdx: 0, effectIdx: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.callbackIdx = 0;
  h.effectIdx = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (eff && eff.cleanup === undefined && eff.fn) {
      const fn = eff.fn;
      eff.fn = null as unknown as () => void;
      eff.cleanup = fn();
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
}

function makeLifecycle(overrides: Partial<MagpiePluginLifecycleStatus> = {}): MagpiePluginLifecycleStatus {
  const state = overrides.state ?? 'not_installed';
  return {
    pluginId: 'magpie',
    state,
    installed: overrides.installed ?? state !== 'not_installed',
    enabled: overrides.enabled ?? state === 'installed_enabled',
    storeInitialized: overrides.storeInitialized ?? state !== 'not_installed',
    hasLegacyConfig: overrides.hasLegacyConfig ?? false,
    migratedFromLegacy: overrides.migratedFromLegacy ?? false,
    updatedAt: overrides.updatedAt ?? '2026-12-27T00:00:00.000Z',
  };
}

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***9',
    ...overrides,
  };
}

function makeProductStore(connectionMode: OsmatProductStore['connectionMode'] = 'server-hub'): OsmatProductStore {
  return {
    sessions: [],
    checkpoints: [],
    models: [],
    connectionMode,
    connectionLabel: 'Local Hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
    settings: { hasAgentHubAuth: false, agentHubBaseUrl: '', upstreamBaseUrl: '' },
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    serverVersion: '2.11.7',
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function collectElements(
  node: ReactNode,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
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

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('magpieLifecycleClient parsing and HTTP contract', () => {
  it('parses valid lifecycle statuses and rejects malformed payloads', () => {
    expect(
      parseMagpieLifecycleStatus({
        pluginId: 'magpie',
        state: 'not_installed',
        installed: false,
        enabled: false,
        storeInitialized: false,
        hasLegacyConfig: true,
        migratedFromLegacy: false,
        updatedAt: null,
      }),
    ).toEqual({
      pluginId: 'magpie',
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      hasLegacyConfig: true,
      migratedFromLegacy: false,
      updatedAt: null,
    });
    expect(parseMagpieLifecycleStatus({ state: 'unknown_state' })).toBeNull();
    expect(parseMagpieLifecycleStatus(null)).toBeNull();
  });

  it('wraps GET /lifecycle and POST /{install,migrate,uninstall} and surfaces server error codes', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/' },
    });

    // 1) GET /v1/plugins/magpie/lifecycle -> not_installed with legacy config
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const getRes = await fetchMagpiePluginLifecycle();
    expect(getRes.ok).toBe(true);
    expect(getRes.supported).toBe(true);
    expect(getRes.lifecycle?.state).toBe('not_installed');
    expect(getRes.lifecycle?.hasLegacyConfig).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/plugins/magpie/lifecycle');

    // 2) Legacy host 404 without MAGPIE_* code -> supported: false
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: 'Route not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const missingRes = await fetchMagpiePluginLifecycle();
    expect(missingRes.ok).toBe(false);
    expect(missingRes.supported).toBe(false);

    // 3) POST /install -> installed_disabled + config
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          lifecycle: makeLifecycle({ state: 'installed_disabled' }),
          config: makeConfig({ enabled: false }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const installRes = await installMagpiePlugin();
    expect(installRes.ok).toBe(true);
    expect(installRes.lifecycle?.state).toBe('installed_disabled');
    expect(installRes.config?.enabled).toBe(false);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('/v1/plugins/magpie/lifecycle/install');

    // 4) POST /migrate -> 404 MAGPIE_LEGACY_CONFIG_NOT_FOUND
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
          code: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
          message: 'No legacy magpie-plugin.json found in dataDir to migrate.',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const migrateErr = await migrateMagpieLegacyPlugin();
    expect(migrateErr.ok).toBe(false);
    expect(migrateErr.error).toBe('MAGPIE_LEGACY_CONFIG_NOT_FOUND');
    expect(migrateErr.message).toContain('No legacy magpie-plugin.json');

    // 5) POST /uninstall -> not_installed
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, lifecycle: makeLifecycle({ state: 'not_installed' }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const uninstallRes = await uninstallMagpiePlugin();
    expect(uninstallRes.ok).toBe(true);
    expect(uninstallRes.lifecycle?.state).toBe('not_installed');

    // 6) Network failure -> NETWORK_ERROR
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const netErr = await installMagpiePlugin();
    expect(netErr.ok).toBe(false);
    expect(netErr.error).toBe('NETWORK_ERROR');
    expect(netErr.message).toBe('socket hang up');
  });
});

describe('useMagpiePluginStore lifecycle transitions and teardown', () => {
  it('queries lifecycle first, skips /config and polling when not_installed, and transitions across install/migrate/uninstall', async () => {
    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
    const toasts: string[] = [];
    const onToolsChanged = vi.fn();
    const probeSpy = vi.spyOn(productModelProbe, 'setClientMagpieProbeState');
    const cfgSpy = vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const statusSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieStatusline').mockResolvedValue(null);
    const lifecycleSpy = vi.spyOn(magpieLifecycleClient, 'fetchMagpiePluginLifecycle').mockResolvedValue({
      ok: true,
      supported: true,
      status: 200,
      lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }),
    });
    const installSpy = vi.spyOn(magpieLifecycleClient, 'installMagpiePlugin').mockResolvedValue({
      ok: true,
      status: 200,
      lifecycle: makeLifecycle({ state: 'installed_disabled' }),
      config: makeConfig({ enabled: false }),
    });
    const migrateSpy = vi.spyOn(magpieLifecycleClient, 'migrateMagpieLegacyPlugin');
    const uninstallSpy = vi.spyOn(magpieLifecycleClient, 'uninstallMagpiePlugin').mockResolvedValue({
      ok: true,
      status: 200,
      lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: false }),
      config: null,
    });

    const h = createHarness();
    const renderStore = () =>
      renderWithHarness(h, () =>
        useMagpiePluginStore({
          connectionMode: 'server-hub',
          primaryBaseUrl: 'http://127.0.0.1:3425',
          onToast: (msg) => toasts.push(msg),
          onToolsChanged,
        }),
      );

    let store = renderStore();
    flushEffects(h);
    await new Promise((r) => setTimeout(r, 0));
    store = renderStore();

    // Fresh not_installed: lifecycle fetched, /config NOT fetched, zero polling
    expect(lifecycleSpy).toHaveBeenCalledTimes(1);
    expect(cfgSpy).not.toHaveBeenCalled();
    expect(statusSpy).not.toHaveBeenCalled();
    expect(store.lifecycle?.state).toBe('not_installed');
    expect(store.lifecycle?.hasLegacyConfig).toBe(true);
    expect(store.configLoaded).toBe(false);

    // Failed migrate must NOT mutate local state to installed and must surface error toast
    migrateSpy.mockResolvedValueOnce({
      ok: false,
      status: 404,
      lifecycle: null,
      config: null,
      error: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
      message: 'No legacy magpie-plugin.json found',
    });
    const failMigrate = await store.migrateLegacyPlugin!();
    store = renderStore();
    expect(failMigrate.ok).toBe(false);
    expect(failMigrate.error).toBe('MAGPIE_LEGACY_CONFIG_NOT_FOUND');
    expect(store.lifecycle?.state).toBe('not_installed');
    expect(store.configLoaded).toBe(false);
    expect(toasts.at(-1)).toContain('No legacy magpie-plugin.json found');

    // Successful install transitions to installed_disabled and loads config without reload
    const installOutcome = await store.installPlugin!();
    store = renderStore();
    expect(installOutcome.ok).toBe(true);
    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(store.lifecycle?.state).toBe('installed_disabled');
    expect(store.configLoaded).toBe(true);
    expect(store.config.enabled).toBe(false);
    expect(statusSpy).not.toHaveBeenCalled();
    expect(onToolsChanged).toHaveBeenCalledTimes(1);

    // Successful migrate loads enabled legacy config
    migrateSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      lifecycle: makeLifecycle({ state: 'installed_enabled', migratedFromLegacy: true }),
      config: makeConfig({ enabled: true }),
    });
    const migrateOutcome = await store.migrateLegacyPlugin!();
    store = renderStore();
    expect(migrateOutcome.ok).toBe(true);
    expect(store.lifecycle?.state).toBe('installed_enabled');
    expect(store.lifecycle?.migratedFromLegacy).toBe(true);
    expect(store.config.enabled).toBe(true);

    let finishSave!: () => void;
    vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig').mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishSave = () => resolve({ ok: true, config: makeConfig({ enabled: true }) });
      }),
    );
    let finishRead!: () => void;
    lifecycleSpy.mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = () => resolve({
        ok: true, supported: true, status: 200, lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      });
    }));
    const pendingSave = store.saveConfig({ enabled: true });
    const pendingRead = store.reloadLifecycle!();
    const uninstallOutcome = await store.uninstallPlugin!();
    finishRead();
    finishSave();
    expect(await pendingRead).toBeNull();
    expect(await pendingSave).toBe(false);
    store = renderStore();
    expect(store.savingConfig).toBe(false);
    expect(uninstallOutcome.ok).toBe(true);
    expect(uninstallSpy).toHaveBeenCalledTimes(1);
    expect(store.lifecycle?.state).toBe('not_installed');
    expect(store.configLoaded).toBe(false);
    expect(store.config).toEqual(DEFAULT_MAGPIE_PUBLIC_CONFIG);
    expect(store.sheetOpen).toBe(false);
    expect(probeSpy).toHaveBeenLastCalledWith(null);
    expect(onToolsChanged).toHaveBeenCalledTimes(3);

    unmountHarness(h);
  });

  it('clears persisted activation hint and resets active magpie stage on uninstall', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });
    writeOptionalPluginActivationHint({ magpie: true, dovet: false });
    expect(readOptionalPluginActivationHint()).toEqual({ magpie: true, dovet: false });

    const coordH = createHarness();
    const guardH = createHarness();
    let primaryStage: PrimaryStageId = 'magpie';
    const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
      primaryStage = next;
    });
    const stageTrail = { current: [{ stage: 'local' as PrimaryStageId }, { stage: 'magpie' as PrimaryStageId }] as StageTrailEntry[] };

    const enabledMagpie: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      configLoaded: true,
      config: makeConfig({ enabled: true }),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
    };

    let coord = renderWithHarness(coordH, () =>
      useDeferredOptionalPlugins({
        initialStage: 'magpie',
        primaryStage,
        connectionMode: 'server-hub',
        settingsOpen: false,
        refreshCompiledPrompt: () => {},
        prefsRef: { current: DEFAULT_UI_PREFS },
      }),
    );
    flushEffects(coordH);
    coord.setLiveMagpiePlugin(enabledMagpie);
    coord = renderWithHarness(coordH, () =>
      useDeferredOptionalPlugins({
        initialStage: 'magpie',
        primaryStage,
        connectionMode: 'server-hub',
        settingsOpen: false,
        refreshCompiledPrompt: () => {},
        prefsRef: { current: DEFAULT_UI_PREFS },
      }),
    );
    flushEffects(coordH);

    // Mount stage guard while installed+enabled
    let registry = createBuiltinHostPluginRegistry({
      connectionMode: 'server-hub',
      magpiePlugin: coord.magpiePlugin,
    });
    renderWithHarness(guardH, () =>
      useDisabledPluginStageReset({
        primaryStage,
        setPrimaryStage,
        stageTrail,
        registry,
      }),
    );
    flushEffects(guardH);
    expect(primaryStage).toBe('magpie');

    // Transition to uninstalled (not_installed)
    const uninstalledMagpie: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      configLoaded: false,
      config: DEFAULT_MAGPIE_PUBLIC_CONFIG,
      lifecycle: makeLifecycle({ state: 'not_installed' }),
    };
    coord.setLiveMagpiePlugin(uninstalledMagpie);
    coord = renderWithHarness(coordH, () =>
      useDeferredOptionalPlugins({
        initialStage: 'magpie',
        primaryStage,
        connectionMode: 'server-hub',
        settingsOpen: false,
        refreshCompiledPrompt: () => {},
        prefsRef: { current: DEFAULT_UI_PREFS },
      }),
    );
    flushEffects(coordH);
    expect(storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBeNull();

    registry = createBuiltinHostPluginRegistry({
      connectionMode: 'server-hub',
      magpiePlugin: coord.magpiePlugin,
    });
    renderWithHarness(guardH, () =>
      useDisabledPluginStageReset({
        primaryStage,
        setPrimaryStage,
        stageTrail,
        registry,
      }),
    );
    flushEffects(guardH);
    expect(setPrimaryStage).toHaveBeenCalledWith('local');
    expect(primaryStage).toBe('local');
    expect(stageTrail.current.map((e) => e.stage)).toEqual(['local']);

    unmountHarness(guardH);
    unmountHarness(coordH);
  });
});

describe('not_installed Settings visibility and MagpiePluginLifecycleCard interactions', () => {
  it('shows Magpie in Settings with Not installed badge while hiding usage, header, and stage slots', () => {
    const notInstalledStore: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      configLoaded: false,
      lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }),
    };

    const registry = createBuiltinHostPluginRegistry({
      connectionMode: 'server-hub',
      magpiePlugin: notInstalledStore,
    });
    expect(registry.resolveSlots('settings', { includeDisabled: true }).map((p) => p.id)).toEqual(['magpie']);
    expect(registry.resolveSlots('usage', { includeDisabled: true })).toEqual([]);
    expect(registry.resolveSlots('header')).toEqual([]);
    expect(registry.resolveSlots('stage')).toEqual([]);
    expect(registry.isPluginEnabled('magpie')).toBe(false);

    const pluginsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store: makeProductStore('server-hub'),
          magpiePlugin: notInstalledStore,
        }),
      ),
    );
    expect(pluginsHtml).toContain('Magpie Cloud Gateway');
    expect(pluginsHtml).toContain('Not installed');

    const usageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsUsagePanel, {
          store: makeProductStore('server-hub'),
          magpiePlugin: notInstalledStore,
          subView: 'root',
          onNavigate: () => {},
        }),
      ),
    );
    expect(usageHtml).not.toContain('Magpie Quotas');
  });

  it('renders Install + conditional Migrate when not_installed, disables buttons when busy, and supports inline uninstall confirm with Escape focus return', async () => {
    // 1) not_installed without legacy config -> Install only
    const freshHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpiePluginLifecycleCard, {
          magpiePlugin: {
            ...createDormantMagpiePluginStore('server-hub', () => {}),
            lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: false }),
            lifecycleBusy: false,
          },
        }),
      ),
    );
    expect(freshHtml).toContain('Not installed');
    expect(freshHtml).toContain('Install plugin');
    expect(freshHtml).not.toContain('Migrate legacy config');

    // 2) not_installed with legacy config and busy -> both buttons disabled
    const legacyBusyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpiePluginLifecycleCard, {
          magpiePlugin: {
            ...createDormantMagpiePluginStore('server-hub', () => {}),
            lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }),
            lifecycleBusy: true,
          },
        }),
      ),
    );
    expect(legacyBusyHtml).toContain('Install plugin');
    expect(legacyBusyHtml).toContain('Migrate legacy config');
    expect((legacyBusyHtml.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(2);

    // 3) Interactive inline uninstall confirmation + Escape focus return + error alert
    const h = createHarness();
    const uninstallMock = vi.fn().mockResolvedValue({
      ok: false,
      lifecycle: null,
      config: null,
      error: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
      message: 'Legacy file missing',
    });
    const installedStore: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      configLoaded: true,
      config: makeConfig({ enabled: true }),
      lifecycle: makeLifecycle({ state: 'installed_enabled', migratedFromLegacy: true }),
      lifecycleBusy: false,
      uninstallPlugin: uninstallMock,
    };

    const renderCard = () =>
      renderWithHarness(h, () => MagpiePluginLifecycleCard({ magpiePlugin: installedStore }));

    const prevWindow = globalThis.window;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
    });

    try {
      let tree = renderCard();
      flushEffects(h);
      let buttons = collectElements(tree).filter((el) => el.type === 'button');
      const uninstallBtn = buttons.find((b) => textOf(b).includes('卸载插件'));
      expect(uninstallBtn).toBeDefined();

      // Attach mock focusable trigger ref
      const focusSpy = vi.fn();
      (h.refs[0] as { current: unknown }).current = { focus: focusSpy };

      // Click Uninstall -> opens inline confirmation
      (uninstallBtn!.props.onClick as () => void)();
      tree = renderCard();
      flushEffects(h);
      const confirmRegion = collectElements(tree).find((el) => el.props.role === 'region');
      expect(confirmRegion).toBeDefined();

      // Press Escape -> closes confirmation and restores focus after remount + rAF
      const stopPropagation = vi.fn();
      const preventDefault = vi.fn();
      (confirmRegion!.props.onKeyDown as (e: unknown) => void)({
        key: 'Escape',
        preventDefault,
        stopPropagation,
      });
      expect(preventDefault).toHaveBeenCalled();
      expect(stopPropagation).toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();

      // Re-render remounted trigger, flush effects, and run scheduled rAF
      tree = renderCard();
      flushEffects(h);
      for (const cb of [...rafQueue.values()]) cb(0);
      rafQueue.clear();
      expect(focusSpy).toHaveBeenCalledTimes(1);

      // Re-open confirmation and trigger failed uninstall -> renders role="alert" with error code
      buttons = collectElements(tree).filter((el) => el.type === 'button');
      (buttons.find((b) => textOf(b).includes('卸载插件'))!.props.onClick as () => void)();
      tree = renderCard();
      flushEffects(h);
      buttons = collectElements(tree).filter((el) => el.type === 'button');
      const confirmBtn = buttons.find((b) => textOf(b).includes('确认卸载'));
      await (confirmBtn!.props.onClick as () => Promise<void>)();

      tree = renderCard();
      const alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
      expect(alertEl).toBeDefined();
      expect(textOf(alertEl!)).toContain('MAGPIE_LEGACY_CONFIG_NOT_FOUND');
      expect(textOf(alertEl!)).toContain('Legacy file missing');

      unmountHarness(h);
    } finally {
      if (prevWindow === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal('window', prevWindow);
      }
    }
  });
});
