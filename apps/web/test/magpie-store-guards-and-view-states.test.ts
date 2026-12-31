/**
 * Behavioral regression suite for Magpie store concurrency/blocked-mode guards
 * and Settings / TelemetrySheet / Stage view state alignment.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, MagpieQuotaCard, PublicMagpiePluginConfig } from '@osmat/protocol';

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
  initialTabOverride?: string;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useId() {
      return ':r0:';
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      if (
        h.initialTabOverride !== undefined &&
        (init === 'quotas' || (typeof init === 'function' && (init as () => unknown)() === 'quotas'))
      ) {
        return actual.useState(h.initialTabOverride);
      }
      if (h.initialTabOverride !== undefined) return actual.useState(init);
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
      if (!h || h.initialTabOverride !== undefined) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useCallback(fn as never, deps);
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
      if (!h || h.initialTabOverride !== undefined) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useEffect(fn, deps);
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

import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieStageUsageTab } from '../src/components/MagpieStageTabs';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { I18nContext, I18nProvider, MESSAGES } from '../src/i18n/messages';
import { useMagpiePluginStore, type MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createDeferred<T>() {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
}

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], effects: [], stateIdx: 0, refIdx: 0, callbackIdx: 0, effectIdx: 0 };
}

function runPendingEffects(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff && eff.cleanup === undefined && eff.fn) {
      const fn = eff.fn;
      eff.fn = null as unknown as () => void;
      eff.cleanup = fn();
    }
  }
}

function cleanupAllEffects(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) {
      eff.cleanup();
      eff.cleanup = undefined;
    }
  }
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    out.push(el);
    if (el.props?.children !== undefined) collectElements(el.props.children, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***1',
    enabledMcpServers: ['web-search'],
    ...overrides,
  };
}

function makeQuotaCard(overrides: Partial<MagpieQuotaCard> = {}): MagpieQuotaCard {
  return {
    id: 'quota-1',
    provider: 'openai',
    label: 'OpenAI Primary',
    remainingPct: 68,
    usedPct: 32,
    windows: [{ label: '5h', remainingPct: 68, usedPct: 32 }],
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<MagpieDashboardSnapshot> = {}): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: '2026-12-25T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [],
    hello: { ok: true, service: 'magpie', version: '2.10.9' },
    statusline: { ok: true, text: '68% · $0.42', compact: '68% · $0.42' },
    limit: null,
    quotas: { ok: true, cards: [makeQuotaCard()] },
    accounts: [],
    usage: {
      ok: true,
      window: '24h',
      requests: 12,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 1500,
      costUsd: 0.42,
      errors: 0,
      byModel: [{ key: 'gpt-5', label: 'gpt-5', requests: 12, totalTokens: 1500, costUsd: 0.42 }],
      byProvider: [{ key: 'openai', label: 'OpenAI', requests: 12, totalTokens: 1500, costUsd: 0.42 }],
      byAccount: [],
    },
    recentRequests: [],
    concurrency: { ok: true, active: 2, waiting: 0, requests: [], keys: [], tools: [] },
    trace: [],
    mcpServers: [{ name: 'web-search', endpoint: '/v1/magpie/mcp/web-search', enabled: true }],
    ...overrides,
  };
}

function makeStoreStub(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: makeConfig(),
    statusline: { ok: true, text: '68%', compact: '68%' },
    dashboard: makeDashboard(),
    statuslineError: null,
    dashboardError: null,
    telemetryVersion: 0,
    window: '24h',
    setWindow: () => {},
    sheetOpen: true,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async (server) => ({ ok: true, server, tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
    ...overrides,
  };
}

function makeProductStoreStub(): OsmatProductStore {
  return {
    sessions: [],
    checkpoints: [],
    activeSessionId: '',
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/app' },
    settings: { upstreamBaseUrl: 'http://127.0.0.1:3425', hasAgentHubAuth: false, agentHubBaseUrl: '' },
    models: [],
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  if (harnessBox.current) cleanupAllEffects(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Magpie store guards and view state alignment', () => {
  it('resets config, closes sheetOpen, and fires zero requests when switching to blocked connection modes', async () => {
    const hadWindow = 'window' in globalThis && globalThis.window !== undefined;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390' },
        setInterval: vi.fn(() => 1),
        clearInterval: vi.fn(),
      },
    });

    try {
      const h = createHarness();
      harnessBox.current = h;

      const cfgSpy = vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
      const statusSpy = vi
        .spyOn(magpiePluginClient, 'fetchMagpieStatusline')
        .mockResolvedValue({ ok: true, text: 'ok', compact: 'ok' });
      const dashSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValue(makeDashboard());
      const quotasSpy = vi.spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote').mockResolvedValue([makeQuotaCard()]);

      let mode = 'server-hub';
      const renderStore = () => {
        h.stateIdx = 0;
        h.refIdx = 0;
        h.callbackIdx = 0;
        h.effectIdx = 0;
        return useMagpiePluginStore({
          connectionMode: mode,
          primaryBaseUrl: 'http://127.0.0.1:3425',
          onToast: () => {},
        });
      };

      let store = renderStore();
      runPendingEffects(h);
      await new Promise((r) => setTimeout(r, 0));
      store = renderStore();
      expect(store.config.enabled).toBe(true);

      store.setSheetOpen(true);
      store = renderStore();
      runPendingEffects(h);
      await Promise.resolve();
      await Promise.resolve();
      store = renderStore();
      expect(store.sheetOpen).toBe(true);

      const cfgCallsBefore = cfgSpy.mock.calls.length;
      const statusCallsBefore = statusSpy.mock.calls.length;
      const dashCallsBefore = dashSpy.mock.calls.length;

      // Switch to browser-local
      mode = 'browser-local';
      store = renderStore();
      runPendingEffects(h);
      store = renderStore();
      runPendingEffects(h);
      await Promise.resolve();
      store = renderStore();

      expect(store.config).toEqual(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      expect(store.config.enabled).toBe(false);
      expect(store.sheetOpen).toBe(false);
      expect(store.dashboard).toBeNull();
      expect(store.statusline).toBeNull();

      // Subsequent manual refresh calls in blocked mode trigger zero requests
      await store.refreshDashboard('24h');
      await store.refreshQuotas();
      expect(cfgSpy).toHaveBeenCalledTimes(cfgCallsBefore);
      expect(statusSpy).toHaveBeenCalledTimes(statusCallsBefore);
      expect(dashSpy).toHaveBeenCalledTimes(dashCallsBefore);
      expect(quotasSpy).toHaveBeenCalledTimes(0);

      // Re-enable in server-hub then switch to platform-gateway
      mode = 'server-hub';
      store = renderStore();
      runPendingEffects(h);
      await new Promise((r) => setTimeout(r, 0));
      store = renderStore();
      store.setSheetOpen(true);
      store = renderStore();
      expect(store.config.enabled).toBe(true);
      expect(store.sheetOpen).toBe(true);

      const cfgCallsBeforePlatform = cfgSpy.mock.calls.length;
      mode = 'platform-gateway';
      store = renderStore();
      runPendingEffects(h);
      store = renderStore();
      expect(store.config).toEqual(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      expect(store.configLoaded).toBe(true);
      expect(store.sheetOpen).toBe(false);
      expect(cfgSpy).toHaveBeenCalledTimes(cfgCallsBeforePlatform);
    } finally {
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
      } else {
        delete (globalThis as unknown as Record<string, unknown>).window;
      }
    }
  });

  it('keeps in-flight refreshDashboard alive when refreshQuotas runs and merges newer quotas into the slower dashboard response', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const dashDeferred = createDeferred<MagpieDashboardSnapshot | null>();
    const quotasDeferred = createDeferred<MagpieQuotaCard[] | null>();
    let dashSignal: AbortSignal | undefined;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockImplementation((_win, opts) => {
      dashSignal = opts?.signal;
      return dashDeferred.promise;
    });
    vi.spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote').mockImplementation(() => quotasDeferred.promise);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.callbackIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'server-hub',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();

    const dashPromise = store.refreshDashboard('24h');
    store = renderStore();
    expect(store.loadingDashboard).toBe(true);
    expect(dashSignal?.aborted).toBe(false);

    const quotasPromise = store.refreshQuotas();
    store = renderStore();
    expect(dashSignal?.aborted).toBe(false);
    expect(store.loadingDashboard).toBe(true);
    expect(store.refreshingQuotas).toBe(true);

    const freshCard = makeQuotaCard({ id: 'quota-fresh', remainingPct: 92, usedPct: 8 });
    quotasDeferred.resolve([freshCard]);
    await quotasPromise;
    store = renderStore();
    // No synthetic empty dashboard shell while full dashboard load is still in flight
    expect(store.dashboard).toBeNull();
    expect(store.loadingDashboard).toBe(true);
    expect(store.refreshingQuotas).toBe(false);

    // Slower dashboard resolution populates full sections while merging newer quotas
    dashDeferred.resolve(
      makeDashboard({
        degradedEndpoints: ['quotas'],
        quotas: { ok: true, cards: [makeQuotaCard({ id: 'quota-stale', remainingPct: 10, usedPct: 90 })] },
        mcpServers: [{ name: 'web-search', endpoint: '/v1/magpie/mcp/web-search', enabled: true }],
      }),
    );
    await dashPromise;
    store = renderStore();
    expect(store.loadingDashboard).toBe(false);
    expect(store.dashboard?.quotas?.cards).toEqual([freshCard]);
    expect(store.dashboard?.degradedEndpoints).toEqual([]);
    expect(store.dashboard?.usage?.requests).toBe(12);
    expect(store.dashboard?.mcpServers).toHaveLength(1);
  });

  it('aborts and ignores concurrent reloadConfig when saveConfig resolves with newer config', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const saveDeferred = createDeferred<magpiePluginClient.MagpieConfigUpdateOutcome>();
    const reloadDeferred = createDeferred<PublicMagpiePluginConfig | null>();
    let reloadSignal: AbortSignal | undefined;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockImplementation((opts) => {
      reloadSignal = opts?.signal;
      return reloadDeferred.promise;
    });
    vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig').mockImplementation(() => saveDeferred.promise);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.callbackIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'server-hub',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    const savePromise = store.saveConfig({ baseUrl: 'http://127.0.0.1:3499', enabled: true });

    // Trigger reloadConfig while PATCH is still in flight
    const reloadPromise = store.reloadConfig();
    await new Promise((r) => setTimeout(r, 0));
    expect(reloadSignal?.aborted).toBe(false);

    const savedCfg = makeConfig({ baseUrl: 'http://127.0.0.1:3499', effectiveBaseUrl: 'http://127.0.0.1:3499' });
    saveDeferred.resolve({ ok: true, config: savedCfg });
    expect(await savePromise).toBe(true);
    expect(reloadSignal?.aborted).toBe(true);

    store = renderStore();
    expect(store.config.effectiveBaseUrl).toBe('http://127.0.0.1:3499');

    // Late stale reloadConfig response must be ignored
    reloadDeferred.resolve(makeConfig({ baseUrl: 'http://127.0.0.1:3425', effectiveBaseUrl: 'http://127.0.0.1:3425' }));
    await reloadPromise;
    store = renderStore();
    expect(store.config.effectiveBaseUrl).toBe('http://127.0.0.1:3499');
  });

  it('renders accurate SettingsUsagePanel Magpie badge states and disabled inline prompt', () => {
    const renderRoot = (stub: MagpiePluginStore, locale: 'en' | 'zh' = 'en') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(SettingsUsagePanel, {
            store: makeProductStoreStub(),
            magpiePlugin: stub,
            subView: 'root',
            onNavigate: () => {},
          }),
        ),
      );

    // Off
    const offHtml = renderRoot(makeStoreStub({ config: makeConfig({ enabled: false }), dashboard: null, statusline: null }));
    expect(offHtml).toContain('tone-muted">Off<');

    // Unconfigured
    const uncfgHtml = renderRoot(
      makeStoreStub({ config: makeConfig({ enabled: true, effectiveBaseUrl: '' }), dashboard: null, statusline: null }),
    );
    expect(uncfgHtml).toContain('tone-warn">Unconfigured<');

    // Pending (enabled & configured, no telemetry or error yet)
    const pendingHtml = renderRoot(makeStoreStub({ dashboard: null, statusline: null }));
    expect(pendingHtml).toContain('tone-muted">Pending<');
    expect(pendingHtml).not.toContain('Connected');

    // Connected (healthy statusline even before dashboard opens)
    const connectedHtml = renderRoot(makeStoreStub({ dashboard: null, statusline: { ok: true, text: 'ok', compact: 'ok' } }));
    expect(connectedHtml).toContain('tone-ok">Connected<');

    // Stale (healthy snapshot + error)
    const staleHtml = renderRoot(makeStoreStub({ dashboardError: 'HTTP 503' }));
    expect(staleHtml).toContain('tone-warn">Stale<');
    expect(staleHtml).not.toContain('Connected');

    // Sync Failed (error with no healthy snapshot)
    const failedHtml = renderRoot(
      makeStoreStub({ dashboard: null, statusline: null, statuslineError: 'Network error' }),
    );
    expect(failedHtml).toContain('tone-warn">Sync Failed<');

    // Sync Failed when dashboard.ok === false and statusline is null
    const badSnapHtml = renderRoot(
      makeStoreStub({ dashboard: makeDashboard({ ok: false }), statusline: null }),
    );
    expect(badSnapHtml).toContain('tone-warn">Sync Failed<');

    // Disabled subView renders setup prompt and invokes onOpenMagpieConfig (no dead Refresh buttons)
    const onOpenMagpieConfig = vi.fn();
    const h = createHarness();
    harnessBox.current = h;
    const disabledTree = SettingsUsagePanel({
      store: makeProductStoreStub(),
      magpiePlugin: makeStoreStub({ config: makeConfig({ enabled: false }), dashboard: null, statusline: null }),
      subView: 'magpie',
      onNavigate: () => {},
      onOpenMagpieConfig,
    });
    const buttons = collectElements(disabledTree).filter((el) => el.type === 'button');
    expect(buttons).toHaveLength(1);
    (buttons[0]!.props as { onClick: () => void }).onClick();
    expect(onOpenMagpieConfig).toHaveBeenCalledTimes(1);
    expect(textContent(disabledTree)).toContain('请先在「网关配置」开启 Magpie 插件并测试连通性');
    expect(textContent(disabledTree)).not.toContain('手动刷新配额');
  });

  it('disables MagpieTelemetrySheet refresh controls when disabled/unconfigured and suffixes Est. Cost and Cache Hit on window mismatch', () => {
    const disabledSheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({
            config: makeConfig({ enabled: false }),
            dashboard: null,
            statusline: null,
          }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(disabledSheetHtml).toContain('pill pill-muted">Disabled<');
    expect(disabledSheetHtml).toContain('Enable the Magpie plugin in Gateway Settings and test the connection first.');
    expect(disabledSheetHtml).not.toContain('No quota cards returned by gateway.');
    expect(disabledSheetHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh<\/span><\/button>/);
    expect(disabledSheetHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh Quotas<\/span><\/button>/);

    // Enabled but missing effectiveBaseUrl also disables both refresh buttons
    const uncfgSheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({
            config: makeConfig({ enabled: true, effectiveBaseUrl: '' }),
            dashboard: null,
            statusline: null,
          }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(uncfgSheetHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh<\/span><\/button>/);
    expect(uncfgSheetHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh Quotas<\/span><\/button>/);

    // Usage tab appends usageMismatchSuffix to all four KPI tiles (Requests, Total Tokens, Est. Cost, Cache Read)
    harnessBox.current = { ...createHarness(), initialTabOverride: 'usage' };
    const mismatchUsageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({
            window: '7d',
            dashboard: makeDashboard({
              usage: {
                ...makeDashboard().usage!,
                window: '24h',
              },
            }),
          }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(mismatchUsageHtml).toContain('Requests (24h · stale)');
    expect(mismatchUsageHtml).toContain('Total Tokens (24h · stale)');
    expect(mismatchUsageHtml).toContain('Est. Cost (24h · stale)');
    expect(mismatchUsageHtml).toContain('Cache Read (24h · stale)');
  });

  it('labels Cost / Active with usageWindowLabel in MagpieStage and masks degraded or labels mismatched MagpieStageUsageTab', () => {
    // 1. MagpieStage hero Cost / Active includes usageWindowLabel (matched & mismatched)
    const matchedStageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ window: '24h' }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(matchedStageHtml).toContain('Cost (24h) / Active');

    const mismatchedStageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({
            window: '30d',
            dashboard: makeDashboard({
              usage: { ...makeDashboard().usage!, window: '24h' },
            }),
          }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(mismatchedStageHtml).toContain('Cost (24h · stale) / Active');

    // 2. MagpieStageUsageTab masks degraded usage summary to -- and hides stale byModel/byProvider breakdowns
    const degradedUsageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieStageUsageTab, {
          win: '24h',
          onChangeWindow: () => {},
          usage: makeDashboard().usage!,
          usageHealthy: false,
          usageWindowMismatch: false,
          usageWindowLabel: '24h',
          requests: [],
        }),
      ),
    );
    expect(degradedUsageHtml).toContain('Input -- · Output -- · Cache --');
    expect(degradedUsageHtml).toContain('Usage breakdown is unavailable while the usage endpoint is degraded.');
    expect(degradedUsageHtml).not.toContain('gpt-5');
    expect(degradedUsageHtml).not.toContain('OpenAI');
    expect(degradedUsageHtml).not.toContain('$0.42');

    // 3. MagpieStageUsageTab labels mismatched window summary and breakdown headers when healthy
    const mismatchedTabHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieStageUsageTab, {
          win: '7d',
          onChangeWindow: () => {},
          usage: makeDashboard().usage!,
          usageHealthy: true,
          usageWindowMismatch: true,
          usageWindowLabel: '24h · stale',
          requests: [],
        }),
      ),
    );
    expect(mismatchedTabHtml).toContain('Input 1.0K · Output 500 · Cache 200 (24h · stale)');
    expect(mismatchedTabHtml).toContain('By Model (24h · stale)');
    expect(mismatchedTabHtml).toContain('By Provider (24h · stale)');
    expect(mismatchedTabHtml).toContain('gpt-5');
    expect(mismatchedTabHtml).toContain('OpenAI');
  });

  it('surfaces backend save validation errors and localized zh/en fallbacks in updateMagpiePluginConfig and saveConfig', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'INVALID_BASE_URL', message: 'Invalid Magpie gateway URL' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
    try {
      const clientRes = await magpiePluginClient.updateMagpiePluginConfig({ baseUrl: 'ftp://bad.example' });
      expect(clientRes).toEqual({
        ok: false,
        config: null,
        error: 'INVALID_BASE_URL',
        message: 'Invalid Magpie gateway URL',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    const h = createHarness();
    harnessBox.current = h;
    const toasts: string[] = [];
    const updateSpy = vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig')
      .mockResolvedValueOnce({ ok: false, config: null, error: 'INVALID_BASE_URL', message: 'Gateway URL rejected' })
      .mockResolvedValueOnce({ ok: false, config: null, error: 'ERR_FORBIDDEN' })
      .mockResolvedValueOnce({ ok: false, config: null })
      .mockResolvedValueOnce({ ok: false, config: null });

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.callbackIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'server-hub',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: (msg) => { toasts.push(msg); },
      });
    };

    const origCtx = (I18nContext as unknown as { _currentValue?: unknown })._currentValue;
    try {
      let store = renderStore();
      expect(await store.saveConfig({ baseUrl: 'http://bad' })).toBe(false);
      expect(await store.saveConfig({ baseUrl: 'http://bad' })).toBe(false);
      expect(await store.saveConfig({ baseUrl: 'http://bad' })).toBe(false);
      expect(toasts).toEqual(['Gateway URL rejected', 'ERR_FORBIDDEN', MESSAGES.zh.mpSaveFailedFallback]);

      (I18nContext as unknown as { _currentValue?: unknown })._currentValue = {
        locale: 'en',
        t: MESSAGES.en,
        m: MESSAGES.en,
        setLocale: () => {},
      };
      store = renderStore();
      expect(await store.saveConfig({ baseUrl: 'http://bad' })).toBe(false);
      expect(toasts.at(-1)).toBe(MESSAGES.en.mpSaveFailedFallback);
      expect(updateSpy).toHaveBeenCalledTimes(4);
    } finally {
      (I18nContext as unknown as { _currentValue?: unknown })._currentValue = origCtx;
      cleanupAllEffects(h);
    }
  });
});
