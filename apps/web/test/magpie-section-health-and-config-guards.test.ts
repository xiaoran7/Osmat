/**
 * Behavioral regression suite for unified Magpie section health states and empty-config guards
 * across `magpieStageHelpers`, `MagpieStage`, `MagpieStageTabs`, and `MagpieTelemetrySheet`.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import {
  canRefreshMagpie,
  deriveMagpieHealthStatus,
  deriveMagpieTelemetryViewState,
  getMagpieSectionAvailabilities,
  getMagpieSectionAvailability,
  probeMagpieMcpServer,
  resolveRovingTabIndex,
} from '../src/lib/magpieStageHelpers';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { I18nProvider } from '../src/i18n/messages';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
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
      byModel: [],
      byProvider: [],
      byAccount: [],
    },
    recentRequests: [],
    concurrency: { ok: true, active: 1, waiting: 0, requests: [], keys: [], tools: [] },
    trace: [],
    mcpServers: [],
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

function renderStage(stub: MagpiePluginStore, locale: 'en' | 'zh', tab: string): string {
  harnessBox.current = { ...createHarness(), initialTabOverride: tab };
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(MagpieStage, {
        store: makeProductStoreStub(),
        magpiePlugin: stub,
        onBackToChat: () => {},
      }),
    ),
  );
}

function renderSheet(stub: MagpiePluginStore, locale: 'en' | 'zh', tab: string): string {
  harnessBox.current = { ...createHarness(), initialTabOverride: tab };
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(MagpieTelemetrySheet, {
        inline: true,
        magpiePlugin: stub,
        onOpenSettings: () => {},
      }),
    ),
  );
}

afterEach(() => {
  if (harnessBox.current) cleanupAllEffects(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Magpie section health and empty-config guards', () => {
  it('computes canRefreshMagpie and per-section availability across unconfigured, loading, unsynced, degraded, and ready states', () => {
    expect(canRefreshMagpie({ enabled: false, effectiveBaseUrl: 'http://127.0.0.1:3425' })).toBe(false);
    expect(canRefreshMagpie({ enabled: true, effectiveBaseUrl: '' })).toBe(false);
    expect(canRefreshMagpie({ enabled: true, effectiveBaseUrl: '   ' })).toBe(false);
    expect(canRefreshMagpie({ enabled: true, effectiveBaseUrl: 'http://127.0.0.1:3425' })).toBe(true);

    const uncfg = getMagpieSectionAvailabilities({
      config: makeConfig({ enabled: true, effectiveBaseUrl: '' }),
      dashboard: null,
      loadingDashboard: false,
    });
    expect(uncfg).toEqual({ quotas: 'unconfigured', requests: 'unconfigured', traces: 'unconfigured', mcp: 'unconfigured' });

    const loading = getMagpieSectionAvailabilities({
      config: makeConfig(),
      dashboard: null,
      loadingDashboard: true,
    });
    expect(loading).toEqual({ quotas: 'loading', requests: 'loading', traces: 'loading', mcp: 'loading' });

    const unsynced = getMagpieSectionAvailabilities({
      config: makeConfig(),
      dashboard: null,
      loadingDashboard: false,
    });
    expect(unsynced).toEqual({ quotas: 'unsynced', requests: 'unsynced', traces: 'unsynced', mcp: 'unsynced' });

    // Recognizes both 'usage_requests' and 'requests' keys for requests section
    const degradedByRequests = getMagpieSectionAvailabilities({
      config: makeConfig(),
      dashboard: makeDashboard({ degradedEndpoints: ['quotas', 'requests', 'trace', 'mcp'] }),
      loadingDashboard: false,
    });
    expect(degradedByRequests).toEqual({ quotas: 'degraded', requests: 'degraded', traces: 'degraded', mcp: 'degraded' });
    expect(
      getMagpieSectionAvailability('requests', {
        config: makeConfig(),
        dashboard: makeDashboard({ degradedEndpoints: ['usage_requests'] }),
        loadingDashboard: false,
      }),
    ).toBe('degraded');

    // Partial quota-only hydration keeps quotas ready while other unfetched sections stay unsynced
    const quotaOnly = getMagpieSectionAvailabilities({
      config: makeConfig(),
      dashboard: makeDashboard({
        probedAt: '',
        hello: null,
        statusline: null,
        limit: null,
        usage: null,
        concurrency: null,
        accounts: [],
        recentRequests: [],
        trace: [],
        mcpServers: [],
      }),
      loadingDashboard: false,
    });
    expect(quotaOnly).toEqual({ quotas: 'ready', requests: 'unsynced', traces: 'unsynced', mcp: 'unsynced' });

    const ready = getMagpieSectionAvailabilities({
      config: makeConfig(),
      dashboard: makeDashboard(),
      loadingDashboard: false,
    });
    expect(ready).toEqual({ quotas: 'ready', requests: 'ready', traces: 'ready', mcp: 'ready' });
  });

  it('shows unconfigured pill, disables Refresh and Refresh Quotas, and triggers zero model or dashboard fetches when enabled without effectiveBaseUrl', async () => {
    const uncfgStore = makeStoreStub({
      config: makeConfig({ enabled: true, baseUrl: '', effectiveBaseUrl: '' }),
      dashboard: null,
      statusline: null,
    });

    const stageEn = renderStage(uncfgStore, 'en', 'quotas');
    expect(stageEn).toContain('>Unconfigured<');
    expect(stageEn).not.toContain('Pending sync');
    expect(stageEn).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh<\/span><\/button>/);
    expect(stageEn).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Refresh Quotas<\/span><\/button>/);
    expect(stageEn).toContain('Magpie gateway URL is not configured.');

    const stageZh = renderStage(uncfgStore, 'zh', 'quotas');
    expect(stageZh).toContain('>未配置<');
    expect(stageZh).not.toContain('待同步');
    expect(stageZh).toContain('尚未配置 Magpie 网关地址');

    const sheetEn = renderSheet(uncfgStore, 'en', 'quotas');
    expect(sheetEn).toContain('>Unconfigured<');
    expect(sheetEn).toContain('Magpie gateway URL is not configured.');

    // Behavioral check: mounting MagpieStage and switching to Models tab makes zero model/dashboard fetches
    const hadWindow = 'window' in globalThis && globalThis.window !== undefined;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { requestAnimationFrame: () => 0 },
    });

    try {
      const h = createHarness();
      harnessBox.current = h;
      const refreshDashSpy = vi.fn(async () => {});
      const modelsSpy = vi
        .spyOn(magpiePluginClient, 'fetchMagpieModelsResultRemote')
        .mockResolvedValue({ ok: true, models: [{ id: 'gpt-5', provider: 'openai' }] });

      const renderLive = () => {
        h.stateIdx = 0;
        h.refIdx = 0;
        h.callbackIdx = 0;
        h.effectIdx = 0;
        return MagpieStage({
          store: makeProductStoreStub(),
          magpiePlugin: makeStoreStub({
            config: makeConfig({ enabled: true, baseUrl: '', effectiveBaseUrl: '' }),
            dashboard: null,
            statusline: null,
            refreshDashboard: refreshDashSpy,
          }),
          visible: true,
          onBackToChat: () => {},
        });
      };

      let tree = renderLive();
      runPendingEffects(h);
      const modelsTab = collectElements(tree).find(
        (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('模型与 MCP'),
      );
      (modelsTab!.props as { onClick: () => void }).onClick();
      tree = renderLive();
      runPendingEffects(h);
      await Promise.resolve();

      expect(refreshDashSpy).toHaveBeenCalledTimes(0);
      expect(modelsSpy).toHaveBeenCalledTimes(0);
      expect(textContent(tree)).toContain('网关可用模型 (--)');
      expect(textContent(tree)).toContain('云端 MCP 服务器 (--)');
    } finally {
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
      } else {
        delete (globalThis as unknown as Record<string, unknown>).window;
      }
    }
  });

  it('renders -- and unavailable copy instead of (0) across Stage and TelemetrySheet when initial sync failed (dashboard === null)', () => {
    const failedStore = makeStoreStub({
      dashboard: null,
      statusline: null,
      dashboardError: 'HTTP 503 Service Unavailable',
    });

    // Stage EN
    const stageQuotasEn = renderStage(failedStore, 'en', 'quotas');
    expect(stageQuotasEn).toContain('Gateway telemetry is not synced yet; quota cards are unavailable.');
    expect(stageQuotasEn).not.toContain('No active quota cards yet.');

    const stageUsageEn = renderStage(failedStore, 'en', 'usage');
    expect(stageUsageEn).toContain('Recent Requests (--)');
    expect(stageUsageEn).not.toContain('Recent Requests (0)');
    expect(stageUsageEn).toContain('Gateway telemetry is not synced yet; recent requests are unavailable.');

    const stageAccountsEn = renderStage(failedStore, 'en', 'accounts');
    expect(stageAccountsEn).toContain('Live Route Traces (--)');
    expect(stageAccountsEn).not.toContain('Live Route Traces (0)');
    expect(stageAccountsEn).toContain('Gateway telemetry is not synced yet; live route traces are unavailable.');

    const stageModelsEn = renderStage(failedStore, 'en', 'models');
    expect(stageModelsEn).toContain('Cloud MCP Servers (--)');
    expect(stageModelsEn).not.toContain('Cloud MCP Servers (0)');
    expect(stageModelsEn).toContain('Gateway telemetry is not synced yet; cloud MCP servers are unavailable.');

    // TelemetrySheet ZH
    const sheetQuotasZh = renderSheet(failedStore, 'zh', 'quotas');
    expect(sheetQuotasZh).toContain('尚未成功同步网关数据，暂无法展示配额卡片。');
    expect(sheetQuotasZh).not.toContain('当前网关未返回配额卡片。');

    const sheetUsageZh = renderSheet(failedStore, 'zh', 'usage');
    expect(sheetUsageZh).toContain('最近请求账本 (--)');
    expect(sheetUsageZh).not.toContain('最近请求账本 (0)');
    expect(sheetUsageZh).toContain('尚未成功同步网关数据，暂无法展示最近请求记录。');

    const sheetTraceZh = renderSheet(failedStore, 'zh', 'trace');
    expect(sheetTraceZh).toContain('实时网关追踪 (--)');
    expect(sheetTraceZh).not.toContain('实时网关追踪 (0)');
    expect(sheetTraceZh).toContain('尚未成功同步网关数据，暂无法展示实时追踪记录。');

    const sheetMcpZh = renderSheet(failedStore, 'zh', 'mcp');
    expect(sheetMcpZh).toContain('尚未成功同步网关数据，暂无法展示云端 MCP 服务列表。');
    expect(sheetMcpZh).not.toContain('当前网关未暴露云端 MCP 服务列表。');
  });

  it('renders -- and degraded copy across Stage and TelemetrySheet for partial degradedEndpoints while preserving heldKeyMode', () => {
    const degradedStore = makeStoreStub({
      dashboard: makeDashboard({
        degradedEndpoints: ['quotas', 'usage', 'requests', 'trace', 'mcp'],
        quotas: { ok: false, cards: [] },
        usage: {
          ...makeDashboard().usage!,
          ok: false,
        },
      }),
    });

    // Stage ZH
    expect(renderStage(degradedStore, 'zh', 'quotas')).toContain('配额接口当前降级，暂无法获取配额卡片。');
    const stageUsageZh = renderStage(degradedStore, 'zh', 'usage');
    expect(stageUsageZh).toContain('最近请求账本 (--)');
    expect(stageUsageZh).toContain('请求账本接口当前降级，暂无法获取最近请求记录。');
    expect(stageUsageZh).toContain('用量接口当前降级，暂不展示模型与渠道分布明细。');

    const stageAccountsZh = renderStage(degradedStore, 'zh', 'accounts');
    expect(stageAccountsZh).toContain('实时路由追踪 (--)');
    expect(stageAccountsZh).toContain('路由追踪接口当前降级，暂无法获取实时追踪记录。');

    const stageModelsZh = renderStage(degradedStore, 'zh', 'models');
    expect(stageModelsZh).toContain('云端 MCP 服务器 (--)');
    expect(stageModelsZh).toContain('云端 MCP 接口当前降级，暂无法获取服务器列表。');

    // TelemetrySheet EN
    expect(renderSheet(degradedStore, 'en', 'quotas')).toContain(
      'Quotas endpoint is currently degraded; quota cards are unavailable.',
    );
    const sheetUsageEn = renderSheet(degradedStore, 'en', 'usage');
    expect(sheetUsageEn).toContain('Recent Requests (--)');
    expect(sheetUsageEn).toContain('Recent requests endpoint is currently degraded; request ledger is unavailable.');

    const sheetTraceEn = renderSheet(degradedStore, 'en', 'trace');
    expect(sheetTraceEn).toContain('Live Gateway Traces (--)');
    expect(sheetTraceEn).toContain('Trace endpoint is currently degraded; live route traces are unavailable.');

    const sheetMcpEn = renderSheet(degradedStore, 'en', 'mcp');
    expect(sheetMcpEn).toContain('MCP endpoint is currently degraded; cloud MCP servers are unavailable.');

    // Held-key mode with degraded quotas still shows restricted-key guidance
    const heldKeyStore = makeStoreStub({
      dashboard: makeDashboard({
        heldKeyMode: true,
        degradedEndpoints: ['quotas'],
        quotas: { ok: false, cards: [] },
      }),
    });
    expect(renderStage(heldKeyStore, 'en', 'quotas')).toContain(
      'Restricted keys do not expose global quota cards.',
    );
    expect(renderSheet(heldKeyStore, 'en', 'quotas')).toContain(
      'Restricted keys do not expose global quota cards.',
    );
  });

  it('derives shared Magpie telemetry view state, roving tab index, and MCP probe output consistently', async () => {
    const healthy = deriveMagpieTelemetryViewState({
      config: makeConfig(),
      dashboard: makeDashboard({
        quotas: {
          ok: true,
          cards: [
            makeQuotaCard({ id: 'active-1' }),
            makeQuotaCard({ id: 'unread-1', notReadYet: true, windows: [], remainingPct: undefined }),
            makeQuotaCard({ id: 'issue-1', windows: [], remainingPct: undefined, error: 'quota fetch error' }),
          ],
        },
        usage: { ...makeDashboard().usage!, window: '7d' },
      }),
      loadingDashboard: false,
      window: '24h',
      telemetryVersion: 3,
      dashboardError: null,
      statuslineError: null,
    });
    expect(healthy.telemetryVersion).toBe(3);
    expect(healthy.canRefresh).toBe(true);
    expect(healthy.hasHealthySnapshot).toBe(true);
    expect(healthy.errorMessage).toBeNull();
    expect(healthy.isConnected).toBe(true);
    expect(healthy.hasErrorState).toBe(false);
    expect(healthy.activeQuotaCards.map((c) => c.id)).toEqual(['active-1']);
    expect(healthy.unreadCards.map((c) => c.id)).toEqual(['unread-1']);
    expect(healthy.issueCards.map((c) => c.id)).toEqual(['issue-1']);
    expect(healthy.quotasHealthy).toBe(true);
    expect(healthy.usageHealthy).toBe(true);
    expect(healthy.concurrencyHealthy).toBe(true);
    expect(healthy.accountsHealthy).toBe(true);
    expect(healthy.usageWindowMismatch).toBe(true);

    const errored = deriveMagpieTelemetryViewState({
      config: makeConfig(),
      dashboard: makeDashboard({
        ok: false,
        error: 'gateway timeout',
        degradedEndpoints: ['quotas', 'usage', 'concurrency', 'accounts', 'mcp'],
      }),
      loadingDashboard: false,
      window: '24h',
      statuslineError: 'statusline 503',
    });
    expect(errored.telemetryVersion).toBe(0);
    expect(errored.refreshError).toBe('statusline 503');
    expect(errored.errorMessage).toBe('statusline 503');
    expect(errored.isConnected).toBe(false);
    expect(errored.hasErrorState).toBe(true);
    expect(errored.degradedSet.has('mcp')).toBe(true);
    expect(errored.sectionAvailability.mcp).toBe('degraded');
    expect(errored.quotasHealthy).toBe(false);
    expect(errored.usageHealthy).toBe(false);
    expect(errored.concurrencyHealthy).toBe(false);
    expect(errored.accountsHealthy).toBe(false);

    expect(resolveRovingTabIndex('ArrowRight', 3, 4)).toBe(0);
    expect(resolveRovingTabIndex('ArrowLeft', 0, 4)).toBe(3);
    expect(resolveRovingTabIndex('Home', 2, 4)).toBe(0);
    expect(resolveRovingTabIndex('End', 1, 4)).toBe(3);
    expect(resolveRovingTabIndex('Enter', 1, 4)).toBeNull();
    expect(resolveRovingTabIndex('ArrowRight', 0, 0)).toBeNull();

    const skippedRun = vi.fn();
    const skippedList = vi.fn();
    expect(
      await probeMagpieMcpServer({
        canRefresh: false,
        serverName: 'web-search',
        locale: 'en',
        runMcpProbe: skippedRun,
        listMcpTools: skippedList,
      }),
    ).toBeUndefined();
    expect(skippedRun).not.toHaveBeenCalled();
    expect(skippedList).not.toHaveBeenCalled();

    const ac = new AbortController();
    const runMcpProbe = vi.fn(async (task: (signal: AbortSignal) => Promise<string>, key?: string) => {
      expect(key).toBe('web-search');
      return task(ac.signal);
    });
    const listMcpTools = vi.fn(async (server: string, opts?: { signal?: AbortSignal }) => {
      expect(server).toBe('web-search');
      expect(opts?.signal).toBe(ac.signal);
      return { ok: true, tools: [{ name: 'search' }] };
    });
    const output = await probeMagpieMcpServer({
      canRefresh: true,
      serverName: 'web-search',
      locale: 'en',
      runMcpProbe,
      listMcpTools,
    });
    expect(output).toBe('[web-search] found 1 tool: search');
  });

  it('derives all 7 Magpie health states consistently and suppresses false green badges/dots on partial degradation across all surfaces', () => {
    expect(deriveMagpieHealthStatus({ config: makeConfig({ enabled: false }) })).toBe('disabled');
    expect(deriveMagpieHealthStatus({ config: makeConfig({ enabled: true, effectiveBaseUrl: '' }) })).toBe('unconfigured');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: null, statusline: null })).toBe('pending');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: null, statusline: null, dashboardError: '503' })).toBe('sync_failed');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: makeDashboard({ ok: false }), statusline: { ok: true, text: 'ok', compact: 'ok' } })).toBe('sync_failed');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: makeDashboard({ ok: true }), dashboardError: '503' })).toBe('stale');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: makeDashboard({ degradedEndpoints: ['usage'] }) })).toBe('degraded');
    expect(deriveMagpieHealthStatus({ config: makeConfig(), dashboard: makeDashboard() })).toBe('connected');

    const degradedStore = makeStoreStub({
      dashboard: makeDashboard({ ok: true, degradedEndpoints: ['usage'] }),
      statusline: { ok: true, text: '68%', compact: '68%' },
    });
    const failedDashStore = makeStoreStub({
      dashboard: makeDashboard({ ok: false, error: 'HTTP 503' }),
      statusline: { ok: true, text: '68%', compact: '68%' },
    });
    const healthyStore = makeStoreStub({
      dashboard: makeDashboard({ ok: true, degradedEndpoints: [] }),
      statusline: { ok: true, text: '68%', compact: '68%' },
    });

    // SettingsUsagePanel: warning 'Degraded' badge instead of green 'Connected'
    const renderUsage = (stub: MagpiePluginStore, locale: 'en' | 'zh' = 'en') =>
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
    expect(renderUsage(degradedStore, 'en')).toContain('tone-warn">Degraded<');
    expect(renderUsage(degradedStore, 'en')).not.toContain('tone-ok">Connected<');
    expect(renderUsage(degradedStore, 'zh')).toContain('tone-warn">部分降级<');

    // OsmatRemoteHeader: green dot only when fully connected, suppressed on degraded or dashboard.ok === false
    const renderHeader = (stub: MagpiePluginStore) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(OsmatRemoteHeader, {
            store: makeProductStoreStub(),
            magpiePlugin: stub,
            primaryStage: 'local',
            onSwitchStage: () => {},
            onOpenRemoteSession: () => {},
            isMobile: false,
            inTauriHost: false,
            themeMode: 'light',
            onToggleQuickTheme: () => {},
          }),
        ),
      );
    expect(renderHeader(healthyStore)).toContain('mp-header-status-dot');
    expect(renderHeader(degradedStore)).not.toContain('mp-header-status-dot');
    expect(renderHeader(failedDashStore)).not.toContain('mp-header-status-dot');

    // MagpieStage & MagpieTelemetrySheet: warning pill for partial degradation, never green Connected
    const degradedStageEn = renderStage(degradedStore, 'en', 'quotas');
    expect(degradedStageEn).toContain('pill-warn');
    expect(degradedStageEn).toContain('>Degraded<');
    expect(degradedStageEn).not.toContain('>Connected<');
    expect(degradedStageEn).not.toContain('remote-status-dot online');

    const degradedSheetZh = renderSheet(degradedStore, 'zh', 'quotas');
    expect(degradedSheetZh).toContain('pill-warn">部分降级<');
    expect(degradedSheetZh).not.toContain('remote-status-dot online');

    // App.tsx + HostPluginStages route plugin stage settings directly to plugins/<pluginId> (e.g. plugins/dovet)
    const appSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/App.tsx'), 'utf8');
    const hostStagesSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/plugins/HostPluginStages.tsx'), 'utf8');
    expect(appSrc).toContain("onOpenSettings={(pluginId) => openSettingsAt('plugins', pluginId)}");
    expect(hostStagesSrc).toContain('onOpenSettings: () => onOpenSettings(plugin.id)');
  });
});
