/**
 * Behavioral regression suite for Magpie state hardening, nullable degraded metrics,
 * concurrent MCP save guards, ARIA linkage/live regions, and 44px touch targets.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type Context, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
  initialTabOverride?: string;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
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
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
    useId() {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useId();
      return ':r-magpie:';
    },
    useContext<T>(ctx: Context<T>) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages('zh');
        return { locale: 'zh', t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG, fetchMagpieDashboard } from '../src/lib/magpiePluginClient';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import { useMagpiePluginStore, type MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createDeferred<T>() {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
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
    enabledMcpServers: [],
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<MagpieDashboardSnapshot> = {}): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: '2026-12-23T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [],
    hello: { ok: true, service: 'magpie', version: '2.10.7' },
    statusline: { ok: true, text: '65% · $0.42', compact: '65% · $0.42' },
    limit: null,
    quotas: { ok: true, cards: [] },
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
      byModel: [],
      byProvider: [],
      byAccount: [],
    },
    recentRequests: [],
    concurrency: { ok: true, active: 2, waiting: 1, requests: [], keys: [], tools: [] },
    trace: [],
    mcpServers: [
      { name: 'web-search', endpoint: '/v1/magpie/mcp/web-search', enabled: true },
      { name: 'vision', endpoint: '/v1/magpie/mcp/vision', enabled: true },
    ],
    ...overrides,
  };
}

function makeStoreStub(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: makeConfig(),
    statusline: { ok: true, text: '65%', compact: '65%' },
    dashboard: makeDashboard(),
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
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
    ...overrides,
  };
}

function makeProductStoreStub(): OsmatProductStore {
  return {
    sessions: [],
    activeSessionId: '',
    connectionMode: 'hub-local',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/app' },
    settings: { upstreamBaseUrl: 'http://127.0.0.1:3425' },
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Magpie state, errors, ARIA, and touch target hardening', () => {
  it('tracks explicit dashboard & statusline null refresh errors and clears them on recovery', async () => {
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const dashSpy = vi
      .spyOn(magpiePluginClient, 'fetchMagpieDashboard')
      .mockResolvedValueOnce(makeDashboard())
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeDashboard());

    const renderStore = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();

    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard?.ok).toBe(true);
    expect(store.dashboardError).toBeNull();

    // Simulated gateway outage returns null -> records dashboardError while keeping previous snapshot
    await store.refreshDashboard('7d');
    store = renderStore();
    expect(store.dashboardError).toBeTruthy();
    expect(store.dashboard?.usage?.window).toBe('24h');

    // Subsequent healthy refresh clears dashboardError
    await store.refreshDashboard('7d');
    store = renderStore();
    expect(store.dashboardError).toBeNull();
    expect(dashSpy).toHaveBeenCalledTimes(3);
  });

  it('gates initial statusline fetch when document starts hidden and fetches once tab becomes visible', async () => {
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    const listeners = new Map<string, Set<() => void>>();
    let visState: DocumentVisibilityState = 'hidden';
    const origDocument = globalThis.document;
    const origWindow = globalThis.window;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get visibilityState() {
          return visState;
        },
        addEventListener(type: string, fn: () => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        setInterval: vi.fn(() => 1),
        clearInterval: vi.fn(),
      },
    });

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const statusSpy = vi
      .spyOn(magpiePluginClient, 'fetchMagpieStatusline')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ok: true, text: 'ok', compact: 'ok' });

    const renderStore = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    try {
      let store = renderStore();
      await store.reloadConfig();
      store = renderStore();
      // Effect index 3 is the statusline polling effect
      const cleanups = harness.effects.slice(3, 4).map((fx) => fx());
      expect(statusSpy).toHaveBeenCalledTimes(0);

      // Tab becomes visible -> triggers statusline load (first returns null -> sets statuslineError)
      visState = 'visible';
      for (const fn of listeners.get('visibilitychange') ?? []) fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(statusSpy).toHaveBeenCalledTimes(1);
      store = renderStore();
      expect(store.statuslineError).toBeTruthy();

      // Next visibilitychange succeeds -> clears statuslineError
      for (const fn of listeners.get('visibilitychange') ?? []) fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(statusSpy).toHaveBeenCalledTimes(2);
      store = renderStore();
      expect(store.statuslineError).toBeNull();

      for (const cleanup of cleanups) {
        if (typeof cleanup === 'function') cleanup();
      }
      expect(listeners.get('visibilitychange')?.size ?? 0).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('guards saveConfig against out-of-order PATCH responses and reads configRef in toggleMcpServer', async () => {
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    const patch1 = createDeferred<magpiePluginClient.MagpieConfigUpdateOutcome>();
    const patch2 = createDeferred<magpiePluginClient.MagpieConfigUpdateOutcome>();
    const seenPatches: Array<Record<string, unknown>> = [];

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig({ enabledMcpServers: [] }));
    vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig').mockImplementation((patch) => {
      seenPatches.push(patch as Record<string, unknown>);
      return seenPatches.length === 1 ? patch1.promise : patch2.promise;
    });

    const renderStore = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();

    // Two overlapping saves: second finishes first, stale first resolves late
    const p1 = store.saveConfig({ enabledMcpServers: ['web-search'] });
    const p2 = store.saveConfig({ enabledMcpServers: ['web-search', 'vision'] });
    store = renderStore();
    expect(store.savingConfig).toBe(true);

    // Resolve stale p1 first while p2 is still in flight -> must NOT clear savingConfig or overwrite
    patch1.resolve({ ok: true, config: makeConfig({ enabledMcpServers: ['web-search'] }) });
    expect(await p1).toBe(false);
    store = renderStore();
    expect(store.savingConfig).toBe(true);
    expect(store.config.enabledMcpServers).toEqual([]);

    // Resolve newer p2 -> commits latest config and clears savingConfig
    patch2.resolve({ ok: true, config: makeConfig({ enabledMcpServers: ['web-search', 'vision'] }) });
    expect(await p2).toBe(true);
    store = renderStore();
    expect(store.savingConfig).toBe(false);
    expect(store.config.enabledMcpServers).toEqual(['web-search', 'vision']);

    // Sequential toggleMcpServer uses configRef.current even without re-rendering closure
    const p3Spy = vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig').mockResolvedValueOnce({
      ok: true,
      config: makeConfig({ enabledMcpServers: ['vision'] }),
    });
    await store.toggleMcpServer('web-search');
    expect(p3Spy).toHaveBeenCalledWith({ enabledMcpServers: ['vision'] });
  });

  it('preserves nullable degraded usage & concurrency metrics in fetchMagpieDashboard', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          configured: true,
          enabled: true,
          probedAt: '2026-12-23T08:00:00.000Z',
          effectiveBaseUrl: 'http://127.0.0.1:3425',
          heldKeyMode: false,
          degradedEndpoints: ['usage', 'concurrency'],
          usage: { ok: false, window: '24h' },
          concurrency: { ok: false },
        }),
        { status: 200 },
      )) as typeof fetch;

    try {
      const dash = await fetchMagpieDashboard('24h');
      expect(dash?.usage?.ok).toBe(false);
      expect(dash?.usage?.requests).toBeNull();
      expect(dash?.usage?.totalTokens).toBeNull();
      expect(dash?.usage?.costUsd).toBeNull();
      expect(dash?.concurrency?.ok).toBe(false);
      expect(dash?.concurrency?.active).toBeNull();
      expect(dash?.concurrency?.waiting).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders stale/error status, window mismatch tags, nullable -- metrics, ARIA links, and disabled MCP buttons', () => {
    // 1. Stale refresh error + cross-window mismatch (selected 7d, cached snapshot is 24h)
    const staleStore = makeStoreStub({
      window: '7d',
      dashboardError: '网关遥测刷新失败，当前显示可能已过期',
      dashboard: makeDashboard({
        ok: true,
        heldKeyMode: true,
        degradedEndpoints: ['quotas', 'usage', 'concurrency', 'accounts'],
        quotas: { ok: false, cards: [] },
        usage: {
          ok: false,
          window: '24h',
          requests: null,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          totalTokens: null,
          costUsd: null,
          errors: null,
          byModel: [],
          byProvider: [],
          byAccount: [],
        },
        concurrency: { ok: false, active: null, waiting: null, requests: [], keys: [], tools: [] },
      }),
    });

    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: staleStore,
          onBackToChat: () => {},
        }),
      ),
    );
    expect(stageHtml).not.toContain('已连通');
    expect(stageHtml).toContain('数据过期');
    expect(stageHtml).toContain('role="alert"');
    expect(stageHtml).toContain('请求数 (24h · 旧快照)');
    expect(stageHtml).toContain('总 Token (24h · 旧快照)');
    expect(stageHtml).toContain('<span>--</span>');
    // Verify aria-controls matches role="tabpanel" id
    const stagePanelId = /role="tabpanel"[^>]*id="([^"]+)"/.exec(stageHtml)?.[1];
    expect(stagePanelId).toBeTruthy();
    expect(stageHtml).toContain(`aria-controls="${stagePanelId}"`);

    // Header online dot clears on refresh error
    const headerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store: makeProductStoreStub(),
          magpiePlugin: staleStore,
          isMobile: false,
          primaryStage: 'local',
          onSwitchStage: () => {},
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(headerHtml).not.toContain('mp-header-status-dot');

    // 2. MagpieTelemetrySheet: role="status", role="alert", aria-controls <-> tabpanel id, stale badge
    const sheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: staleStore,
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(sheetHtml).not.toContain('remote-status-dot online');
    expect(sheetHtml).toContain('数据过期');
    expect(sheetHtml).toContain('class="mp-held-banner" role="status"');
    expect(sheetHtml).toContain('class="mp-notice is-warn" role="alert"');
    const sheetPanelId = /role="tabpanel"[^>]*id="([^"]+)"/.exec(sheetHtml)?.[1];
    expect(sheetPanelId).toBeTruthy();
    expect(sheetHtml).toContain(`aria-controls="${sheetPanelId}"`);

    // 3. Unloaded snapshot (dashboard: null) renders -- instead of 0 on accounts/trace/usage tabs
    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'accounts' };
    const stageAccountsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ dashboard: null }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(stageAccountsHtml).toContain('上游账号池</span><strong class="mp-kpi-val tabular">--</strong>');

    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'trace' };
    const sheetTraceHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({ dashboard: null }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(sheetTraceHtml).toContain('上游账号</span><strong class="mp-kpi-num">--</strong>');

    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'usage' };
    const sheetUsageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: staleStore,
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(sheetUsageHtml).toContain('请求数 (24h · 旧快照)');
    expect(sheetUsageHtml).toContain('<strong class="mp-kpi-num">--</strong>');

    // 4. MCP toggle buttons disabled while savingConfig is true
    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'models' };
    const stageMcpHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ savingConfig: true }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(stageMcpHtml).toMatch(/<button[^>]*disabled=""[^>]*><span>启用<\/span><\/button>/);

    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'mcp' };
    const sheetMcpHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({ savingConfig: true }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(sheetMcpHtml).toMatch(/<button[^>]*disabled=""[^>]*><span>启用<\/span><\/button>/);
  });

  it('focuses the model search input when clicking non-button areas of .mp-model-search and keeps clear button independent', () => {
    const findEl = (node: unknown, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findEl(item, pred);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as ReactElement<Record<string, unknown>>;
      if (el.props && pred(el)) return el;
      return el.props?.children ? findEl(el.props.children, pred) : null;
    };

    const harness: HookHarness = { states: ['models'], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;
    const renderStage = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      return MagpieStage({
        store: makeProductStoreStub(),
        magpiePlugin: makeStoreStub(),
        onBackToChat: () => {},
      });
    };

    let tree = renderStage();
    const searchBox = findEl(tree, (el) => el.props.className === 'mp-model-search');
    const searchInput = findEl(searchBox, (el) => el.type === 'input' && el.props.type === 'search');
    expect(searchBox).toBeTruthy();
    expect(searchInput).toBeTruthy();

    // Type a query so the clear button renders
    (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'gpt' } });
    tree = renderStage();

    const activeSearchBox = findEl(tree, (el) => el.props.className === 'mp-model-search')!;
    const clearBtn = findEl(activeSearchBox, (el) => el.type === 'button' && el.props.className === 'remote-search-clear');
    expect(clearBtn).toBeTruthy();

    const onContainerClick = activeSearchBox.props.onClick as (e: unknown) => void;
    const focusSpy = vi.fn();
    const currentTarget = { querySelector: (sel: string) => (sel === 'input' ? { focus: focusSpy } : null) };

    // Clicking the search icon / wrapper padding delegates focus to the input
    onContainerClick({ target: { closest: () => null }, currentTarget });
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Clicking inside the clear button or input does not hijack focus
    onContainerClick({ target: { closest: (sel: string) => (sel.includes('button') ? {} : null) }, currentTarget });
    onContainerClick({ target: { closest: (sel: string) => (sel.includes('input') ? {} : null) }, currentTarget });
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Clicking the clear button clears the search value
    (clearBtn!.props.onClick as () => void)();
    tree = renderStage();
    const clearedInput = findEl(tree, (el) => el.type === 'input' && el.props.type === 'search')!;
    expect(clearedInput.props.value).toBe('');
  });

  it('expands header icon, stage tab, model search input/clear button, and header pill touch targets to >= 44px on coarse pointer and narrow viewports', () => {
    const stageCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/magpie-stage.css'), 'utf8');
    const headerCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/ux-v269.css'), 'utf8');
    const pluginCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/magpie-plugin.css'), 'utf8');

    expect(stageCss).toContain('@media (pointer: coarse), (max-width: 700px)');
    expect(headerCss).toMatch(/\.remote-icon-btn,[^{}]*\.mp-header-icon-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
    expect(stageCss).toMatch(/\.mp-stage-tab\s*\{\s*min-height:\s*44px;/);
    expect(stageCss).toMatch(/\.mp-model-search input[\s\S]*?min-height:\s*44px;/);
    expect(stageCss).toMatch(/\.mp-model-search \.remote-search-clear\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px;/);
    expect(pluginCss).toContain('@media (pointer: coarse), (max-width: 700px)');
    expect(pluginCss).toMatch(/\.mp-header-pill\s*\{\s*min-height:\s*44px;/);
  });
});
