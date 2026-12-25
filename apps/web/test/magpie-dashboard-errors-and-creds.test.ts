/**
 * Behavioral regression suite for Web Magpie non-2xx error guarding, cached telemetry preservation,
 * quota degraded-endpoint recovery, null-hydration accounts `--` honesty, and same-URL credential
 * rotation via monotonic `telemetryVersion`.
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
import { DEFAULT_MAGPIE_PUBLIC_CONFIG, fetchMagpieDashboard } from '../src/lib/magpiePluginClient';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { I18nProvider } from '../src/i18n/messages';
import { useMagpiePluginStore, type MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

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
    probedAt: '2026-12-24T08:00:00.000Z',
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
      byModel: [],
      byProvider: [],
      byAccount: [],
    },
    recentRequests: [],
    concurrency: { ok: true, active: 1, waiting: 0, requests: [], keys: [], tools: [] },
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
    activeSessionId: '',
    connectionMode: 'hub-local',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/app' },
    settings: { upstreamBaseUrl: 'http://127.0.0.1:3425' },
    models: [],
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  if (harnessBox.current) cleanupAllEffects(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Magpie dashboard error guards, quota recovery, and credential invalidation', () => {
  it('returns null for generic non-2xx JSON error bodies in fetchMagpieDashboard while preserving structured degraded snapshots', async () => {
    const origFetch = globalThis.fetch;
    const cases: Array<{ status: number; body: Record<string, unknown> }> = [
      { status: 429, body: { error: 'rate_limited', message: 'Too many requests', limit: 60 } },
      { status: 401, body: { ok: false, error: 'unauthorized', message: 'Invalid API key' } },
      { status: 502, body: { detail: 'Bad Gateway' } },
      { status: 503, body: { error: 'UPSTREAM_503', message: 'Service Unavailable' } },
    ];

    try {
      for (const c of cases) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(c.body), {
            status: c.status,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch;
        expect(await fetchMagpieDashboard('24h')).toBeNull();
      }

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            configured: true,
            enabled: true,
            probedAt: '2026-12-24T09:00:00.000Z',
            effectiveBaseUrl: 'http://127.0.0.1:3425',
            degradedEndpoints: ['quotas'],
            error: 'HTTP 429 rate limited',
            quotas: { ok: false, cards: [] },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const structured = await fetchMagpieDashboard('24h');
      expect(structured).not.toBeNull();
      expect(structured?.ok).toBe(false);
      expect(structured?.degradedEndpoints).toEqual(['quotas']);
      expect(structured?.error).toBe('HTTP 429 rate limited');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('preserves previous healthy dashboard on null or snap.ok===false and records upstream or fallback dashboardError', async () => {
    const h = createHarness();
    harnessBox.current = h;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const healthy = makeDashboard({ probedAt: '2026-12-24T08:00:00.000Z' });
    const failedSnap = makeDashboard({
      ok: false,
      probedAt: '2026-12-24T08:05:00.000Z',
      error: 'HTTP 429 upstream throttled',
      quotas: { ok: false, cards: [] },
    });
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard')
      .mockResolvedValueOnce(failedSnap)
      .mockResolvedValueOnce(healthy)
      .mockResolvedValueOnce(failedSnap)
      .mockResolvedValueOnce(null);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.callbackIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();

    // 1. Initial failed snapshot -> dashboard stays null, dashboardError records upstream message
    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard).toBeNull();
    expect(store.dashboardError).toBe('HTTP 429 upstream throttled');

    // 2. Healthy snapshot -> populates dashboard and clears dashboardError
    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard?.ok).toBe(true);
    expect(store.dashboard?.probedAt).toBe('2026-12-24T08:00:00.000Z');
    expect(store.dashboardError).toBeNull();

    // 3. Subsequent snap.ok === false -> preserves previous healthy dashboard and surfaces upstream error
    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard?.ok).toBe(true);
    expect(store.dashboard?.probedAt).toBe('2026-12-24T08:00:00.000Z');
    expect(store.dashboard?.quotas?.cards).toHaveLength(1);
    expect(store.dashboardError).toBe('HTTP 429 upstream throttled');

    // 4. Subsequent null response -> still preserves healthy dashboard and sets fallback stale notice
    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard?.ok).toBe(true);
    expect(store.dashboard?.probedAt).toBe('2026-12-24T08:00:00.000Z');
    expect(store.dashboardError).toBe('网关遥测刷新失败，当前显示可能已过期');
  });

  it('clears quotas from degradedEndpoints and updates probedAt on refreshQuotas, and keeps unfetched accounts as -- when prev is null', async () => {
    const h = createHarness();
    harnessBox.current = h;
    const freshCards = [makeQuotaCard({ id: 'quota-fresh', remainingPct: 45, usedPct: 55 })];

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValue(
      makeDashboard({
        probedAt: '2026-12-24T07:00:00.000Z',
        degradedEndpoints: ['quotas'],
        quotas: { ok: false, cards: [] },
      }),
    );
    vi.spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote').mockResolvedValue(freshCards);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.callbackIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();

    // Case A: refreshQuotas when prev === null -> hydrates quotas while accounts renders '--' (not 0)
    await store.refreshQuotas();
    store = renderStore();
    expect(store.dashboard?.quotas?.ok).toBe(true);
    expect(store.dashboard?.quotas?.cards).toEqual(freshCards);
    expect(store.dashboard?.degradedEndpoints).toEqual([]);

    harnessBox.current = { ...createHarness(), initialTabOverride: 'accounts' };
    const stageAccountsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ dashboard: store.dashboard }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(stageAccountsHtml).toContain('上游账号池</span><strong class="mp-kpi-val tabular">--</strong>');
    expect(stageAccountsHtml).not.toContain('部分只读接口降级');
    expect(stageAccountsHtml).toContain('最低 45%');

    harnessBox.current = { ...createHarness(), initialTabOverride: 'trace' };
    const sheetTraceHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, {
          inline: true,
          magpiePlugin: makeStoreStub({ dashboard: store.dashboard }),
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(sheetTraceHtml).toContain('上游账号</span><strong class="mp-kpi-num">--</strong>');

    // Case B: refreshQuotas when prev has degradedEndpoints: ['quotas'] -> removes 'quotas' and updates probedAt
    harnessBox.current = h;
    await store.refreshDashboard('24h');
    store = renderStore();
    expect(store.dashboard?.degradedEndpoints).toEqual(['quotas']);
    expect(store.dashboard?.probedAt).toBe('2026-12-24T07:00:00.000Z');

    await store.refreshQuotas();
    store = renderStore();
    expect(store.dashboard?.degradedEndpoints).toEqual([]);
    expect(store.dashboard?.probedAt).not.toBe('2026-12-24T07:00:00.000Z');
    expect(store.dashboard?.quotas?.ok).toBe(true);
    expect(store.dashboard?.quotas?.cards).toEqual(freshCards);

    harnessBox.current = null;
    const recoveredStageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpieStage, {
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ dashboard: store.dashboard }),
          onBackToChat: () => {},
        }),
      ),
    );
    expect(recoveredStageHtml).not.toContain('Degraded endpoints');
    expect(recoveredStageHtml).toContain('min 45%');
  });

  it('renders Stale when cached healthy snapshot exists with error, Sync failed when none exists, and never Pending sync after error', () => {
    const staleWithCache = makeStoreStub({
      dashboard: makeDashboard({ ok: true }),
      dashboardError: 'HTTP 503 Service Unavailable',
    });
    const failedNoCache = makeStoreStub({
      dashboard: null,
      dashboardError: 'HTTP 503 Service Unavailable',
    });
    const failedSnapshotOnly = makeStoreStub({
      dashboard: makeDashboard({ ok: false, error: 'HTTP 429 rate limited' }),
      dashboardError: null,
      statuslineError: null,
    });

    const renderStageEn = (stub: MagpiePluginStore) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(MagpieStage, {
            store: makeProductStoreStub(),
            magpiePlugin: stub,
            onBackToChat: () => {},
          }),
        ),
      );

    const renderSheetZh = (stub: MagpiePluginStore) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(MagpieTelemetrySheet, {
            inline: true,
            magpiePlugin: stub,
            onOpenSettings: () => {},
          }),
        ),
      );

    const stageStale = renderStageEn(staleWithCache);
    expect(stageStale).toContain('>Stale<');
    expect(stageStale).not.toContain('Pending sync');
    expect(stageStale).not.toContain('Connected');

    const stageFailedNull = renderStageEn(failedNoCache);
    expect(stageFailedNull).toContain('>Sync Failed<');
    expect(stageFailedNull).not.toContain('Pending sync');

    const stageFailedSnap = renderStageEn(failedSnapshotOnly);
    expect(stageFailedSnap).toContain('>Sync Failed<');
    expect(stageFailedSnap).not.toContain('Pending sync');

    const sheetStale = renderSheetZh(staleWithCache);
    expect(sheetStale).toContain('数据过期');
    expect(sheetStale).not.toContain('remote-status-dot online');

    const sheetFailedNull = renderSheetZh(failedNoCache);
    expect(sheetFailedNull).toContain('同步失败');

    const sheetFailedSnap = renderSheetZh(failedSnapshotOnly);
    expect(sheetFailedSnap).toContain('同步失败');
  });

  it('increments telemetryVersion on same-URL credential rotation and re-fetches statusline, dashboard, and models', async () => {
    const hadWindow = 'window' in globalThis && globalThis.window !== undefined;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390' },
        setInterval: vi.fn(() => 1),
        clearInterval: vi.fn(),
        requestAnimationFrame: () => 0,
      },
    });

    try {
      // 1. Store: same-URL apiKey rotation bumps telemetryVersion and re-fetches statusline + open sheet dashboard
      const h = createHarness();
      harnessBox.current = h;
      const baseCfg = makeConfig({ apiKeyMasked: 'mp-***1' });
      const rotatedCfg = makeConfig({ apiKeyMasked: 'mp-***2' });

      vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(baseCfg);
      vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig')
        .mockResolvedValueOnce(makeConfig({ apiKeyMasked: 'mp-***1', enabledMcpServers: ['web-search', 'vision'] }))
        .mockResolvedValueOnce(rotatedCfg);
      const statusSpy = vi
        .spyOn(magpiePluginClient, 'fetchMagpieStatusline')
        .mockResolvedValue({ ok: true, text: 'ok', compact: 'ok' });
      const dashSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValue(makeDashboard());

      const renderStore = () => {
        h.stateIdx = 0;
        h.refIdx = 0;
        h.callbackIdx = 0;
        h.effectIdx = 0;
        return useMagpiePluginStore({
          connectionMode: 'hub-local',
          primaryBaseUrl: 'http://127.0.0.1:3425',
          onToast: () => {},
        });
      };

      let store = renderStore();
      await store.reloadConfig();
      store = renderStore();
      store.setSheetOpen(true);
      store = renderStore();
      runPendingEffects(h);
      await Promise.resolve();
      await Promise.resolve();

      expect(store.telemetryVersion).toBe(0);
      expect(statusSpy).toHaveBeenCalledTimes(1);
      expect(dashSpy).toHaveBeenCalledTimes(1);

      // Non-credential MCP toggle does NOT bump telemetryVersion or re-fetch
      await store.saveConfig({ enabledMcpServers: ['web-search', 'vision'] });
      store = renderStore();
      runPendingEffects(h);
      expect(store.telemetryVersion).toBe(0);
      expect(statusSpy).toHaveBeenCalledTimes(1);
      expect(dashSpy).toHaveBeenCalledTimes(1);

      // Same-URL credential rotation bumps telemetryVersion and re-fetches both statusline and dashboard
      await store.saveConfig({ apiKey: 'mp-new-secret-key' });
      store = renderStore();
      expect(store.telemetryVersion).toBe(1);
      expect(store.dashboard).toBeNull();
      expect(store.statusline).toBeNull();
      runPendingEffects(h);
      await Promise.resolve();
      await Promise.resolve();
      expect(statusSpy).toHaveBeenCalledTimes(2);
      expect(dashSpy).toHaveBeenCalledTimes(2);
      cleanupAllEffects(h);

      // 2. MagpieStage: telemetryVersion bump re-fetches dashboard and invalidates/re-fetches models
      const stageHarness = createHarness();
      harnessBox.current = stageHarness;
      const stageRefreshSpy = vi.fn(async () => {});
      const modelsSpy = vi
        .spyOn(magpiePluginClient, 'fetchMagpieModelsResultRemote')
        .mockResolvedValueOnce({ ok: true, models: [{ id: 'old-model', provider: 'openai' }] })
        .mockResolvedValueOnce({ ok: true, models: [{ id: 'new-model', provider: 'anthropic' }] });

      let version = 0;
      const renderStage = () => {
        stageHarness.stateIdx = 0;
        stageHarness.refIdx = 0;
        stageHarness.callbackIdx = 0;
        stageHarness.effectIdx = 0;
        return MagpieStage({
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({ telemetryVersion: version, refreshDashboard: stageRefreshSpy }),
          visible: true,
          onBackToChat: () => {},
        });
      };

      let stageTree = renderStage();
      runPendingEffects(stageHarness);
      expect(stageRefreshSpy).toHaveBeenCalledTimes(1);

      const modelsTab = collectElements(stageTree).find(
        (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('模型与 MCP'),
      );
      (modelsTab!.props as { onClick: () => void }).onClick();
      stageTree = renderStage();
      runPendingEffects(stageHarness);
      await Promise.resolve();
      await Promise.resolve();
      stageTree = renderStage();
      expect(modelsSpy).toHaveBeenCalledTimes(1);
      expect(textContent(stageTree)).toContain('old-model');

      // Rotate credentials (same effectiveBaseUrl, telemetryVersion 0 -> 1)
      version = 1;
      stageTree = renderStage();
      runPendingEffects(stageHarness);
      await Promise.resolve();
      await Promise.resolve();
      stageTree = renderStage();
      expect(stageRefreshSpy).toHaveBeenCalledTimes(2);
      expect(modelsSpy).toHaveBeenCalledTimes(2);
      expect(textContent(stageTree)).toContain('new-model');
      expect(textContent(stageTree)).not.toContain('old-model');
      cleanupAllEffects(stageHarness);

      // 3. MagpieTelemetrySheet (inline): telemetryVersion bump re-fetches dashboard
      const sheetHarness = createHarness();
      harnessBox.current = sheetHarness;
      const sheetRefreshSpy = vi.fn(async () => {});
      let sheetVersion = 0;
      const renderSheet = () => {
        sheetHarness.stateIdx = 0;
        sheetHarness.refIdx = 0;
        sheetHarness.callbackIdx = 0;
        sheetHarness.effectIdx = 0;
        return MagpieTelemetrySheet({
          magpiePlugin: makeStoreStub({ telemetryVersion: sheetVersion, refreshDashboard: sheetRefreshSpy }),
          onOpenSettings: () => {},
          inline: true,
        });
      };

      renderSheet();
      runPendingEffects(sheetHarness);
      expect(sheetRefreshSpy).toHaveBeenCalledTimes(1);

      sheetVersion = 1;
      renderSheet();
      runPendingEffects(sheetHarness);
      expect(sheetRefreshSpy).toHaveBeenCalledTimes(2);
      cleanupAllEffects(sheetHarness);
    } finally {
      if (harnessBox.current) {
        cleanupAllEffects(harnessBox.current);
        harnessBox.current = null;
      }
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
      } else {
        delete (globalThis as unknown as Record<string, unknown>).window;
      }
    }
  });
});
