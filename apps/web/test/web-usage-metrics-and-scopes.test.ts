/**
 * Regression suite for Web usage metrics, unknown-state rendering, and stale scope race guards:
 * - MagpieStage & MagpieTelemetrySheet explicit `--` / honest 0% quota / neutral status pills
 * - MagpieStage & MagpieTelemetrySheet ledger `cacheReadTokens` visibility without inflating input+output
 * - AgentHubInsightsPanel `formatInsightsCacheHitRate` guard + cache-miss / single-runner scope clear
 * - useMagpiePluginStore disabled guard, out-of-order `refreshDashboard` abort/gen guard & same-origin credential cache clear
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void>;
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
    useEffect(fn: () => void, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h || h.initialTabOverride !== undefined) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
  };
});

import {
  clearAgentHubInsightsCache,
  fetchCachedRemotePlugins,
  fetchCachedRunnerCapabilities,
  fetchCachedUsageSummary,
} from '../src/lib/agenthubInsightsCache';
import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import * as agenthubRemoteClient from '../src/lib/agenthubRemoteClient';
import {
  formatMagpieHttpStatus,
  formatMagpieOptionalCount,
  formatMagpieOptionalTokens,
  formatMagpieOptionalUsd,
  getMagpieQuotaScaleX,
  getMagpieQuotaTone,
  resolveMagpieQuotaRemainingPct,
} from '../src/lib/magpieStageHelpers';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieStageUsageTab } from '../src/components/MagpieStageTabs';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { AgentHubInsightsPanel, formatInsightsCacheHitRate } from '../src/components/AgentHubInsightsPanel';
import { I18nProvider } from '../src/i18n/messages';
import {
  shouldClearMagpieTelemetryOnConfigChange,
  useMagpiePluginStore,
  type MagpiePluginStore,
} from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBaseConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***1',
    cfClientId: '',
    hasCfSecret: false,
    pinnedAccount: '',
    enabledMcpServers: [],
    ...overrides,
  };
}

function makeDashboard(window: string, requests: number, totalTokens: number): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: new Date().toISOString(),
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [],
    hello: { ok: true, service: 'magpie', version: '0.2.0' },
    statusline: { ok: true, text: `win=${window}`, compact: `win=${window}` },
    limit: null,
    quotas: { ok: true, cards: [] },
    accounts: [],
    usage: {
      ok: true,
      window,
      requests,
      inputTokens: totalTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens,
      costUsd: 1.25,
      errors: 0,
      byModel: [],
      byProvider: [],
      byAccount: [],
    },
    recentRequests: [],
    concurrency: { ok: true, active: 1, waiting: 0, requests: [], keys: [], tools: [] },
    trace: [],
    mcpServers: [],
  };
}

function makeDigest(overrides: Partial<agenthubRemoteClient.RemoteUsageDigest> = {}): agenthubRemoteClient.RemoteUsageDigest {
  return {
    period: '7d',
    from: '2026-12-15',
    to: '2026-12-22',
    heat_from: '2026-12-01',
    heat_to: '2026-12-22',
    calls: 0,
    sessions: 0,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    tokens: 0,
    cost: 0,
    errors: 0,
    recovered: 0,
    retried: 0,
    floor_out: 0,
    floor_ms: 0,
    floor_n: 0,
    series: [],
    heat: [],
    by: { model: [], agent: [], provider: [] },
    ...overrides,
  };
}

describe('Web usage unknown metrics, ledger cache reads, and scope race guards', () => {
  beforeEach(() => {
    harnessBox.current = null;
    vi.restoreAllMocks();
    clearAgentHubInsightsCache();
  });

  it('formats unknown Magpie metrics explicitly without fabricating 0, $0.00, 100%, or HTTP 200 and renders ledger cacheReadTokens', () => {
    expect(formatMagpieOptionalCount(null)).toBe('--');
    expect(formatMagpieOptionalCount(undefined)).toBe('--');
    expect(formatMagpieOptionalCount(0)).toBe('0');
    expect(formatMagpieOptionalTokens(null)).toBe('--');
    expect(formatMagpieOptionalUsd(null)).toBe('--');

    expect(resolveMagpieQuotaRemainingPct(undefined, undefined)).toBeNull();
    expect(getMagpieQuotaTone(null)).toBe('unknown');
    expect(getMagpieQuotaScaleX(null)).toBe(0);
    expect(resolveMagpieQuotaRemainingPct(undefined, 35)).toBe(65);
    expect(formatMagpieHttpStatus(undefined)).toEqual({ label: '--', pillClass: 'pill-muted' });
    expect(formatMagpieHttpStatus(200)).toEqual({ label: '200', pillClass: 'pill-ok' });
    expect(formatMagpieHttpStatus(502)).toEqual({ label: '502', pillClass: 'pill-danger' });

    const stubStore = {
      sessions: [],
      activeSessionId: '',
      connectionMode: 'hub-local',
      models: [],
      pushToast: () => {},
    } as unknown as OsmatProductStore;

    const stubMagpie = {
      config: makeBaseConfig(),
      dashboard: {
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-22T00:00:00Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        heldKeyMode: false,
        degradedEndpoints: [],
        hello: { ok: true, service: 'magpie', version: '0.2.0' },
        statusline: null,
        limit: { ok: true, full: true, held: false, dailyBudgetUsd: 10 },
        quotas: {
          ok: true,
          cards: [
            {
              id: 'q-unknown',
              provider: 'openai',
              label: 'OpenAI',
              windows: [{ label: '5 hours' }],
              stale: false,
            },
          ],
        },
        accounts: [],
        usage: null,
        recentRequests: [
          {
            id: 'req-1',
            timestamp: '2026-12-22T00:00:00Z',
            model: 'gpt-5',
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 9000,
          },
        ],
        concurrency: null,
        trace: [{ id: 'tr-1', timestamp: '2026-12-22T00:00:00Z', model: 'gpt-5' }],
        mcpServers: [],
      },
      window: '24h',
      sheetOpen: true,
      loadingDashboard: false,
      refreshingQuotas: false,
      savingConfig: false,
      setWindow: () => {},
      setSheetOpen: () => {},
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      toggleMcpServer: async () => {},
      listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
      invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
      fetchSessionRoute: async () => null,
      reloadConfig: async () => {},
      saveConfig: async () => true,
      probeConnection: async () => ({ ok: true }),
    } as unknown as MagpiePluginStore;

    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, { store: stubStore, magpiePlugin: stubMagpie, visible: true, onBackToChat: () => {} }),
      ),
    );
    expect(stageHtml).toContain('scaleX(0)');
    expect(stageHtml).toContain('--');
    expect(stageHtml).not.toContain('余 100%');
    expect(stageHtml).not.toContain('$0.00');
    expect(stageHtml).not.toContain('· 0 并发');

    const sheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, { magpiePlugin: stubMagpie, onOpenSettings: () => {}, inline: true }),
      ),
    );
    expect(sheetHtml).toContain('日耗：-- / $10.00');
    expect(sheetHtml).toContain('width:0%');
    expect(sheetHtml).not.toContain('$0.00');

    // Render usage & trace tabs of MagpieTelemetrySheet and usage tab of MagpieStage
    for (const targetTab of ['usage', 'trace'] as const) {
      harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: targetTab };
      try {
        const tabHtml = renderToStaticMarkup(
          createElement(
            I18nProvider,
            { locale: 'zh', setLocale: () => {} },
            createElement(MagpieTelemetrySheet, { magpiePlugin: stubMagpie, onOpenSettings: () => {}, inline: true }),
          ),
        );
        if (targetTab === 'usage') {
          expect(tabHtml).toContain('1.2K tok');
          expect(tabHtml).toContain('缓存读 9.0K');
        } else {
          expect(tabHtml).toContain('<strong class="mp-kpi-num">--</strong>');
          expect(tabHtml).not.toContain('>OK<');
        }
      } finally {
        harnessBox.current = null;
      }
    }

    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'usage' };
    try {
      const stageUsageHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(MagpieStage, { store: stubStore, magpiePlugin: stubMagpie, visible: true, onBackToChat: () => {} }),
        ),
      );
      expect(stageUsageHtml).toContain('缓存 9.0K');
      expect(stageUsageHtml).toContain('pill-muted');
    } finally {
      harnessBox.current = null;
    }
  });

  it('guards AgentHub cache hit rate against zero-prompt and missing fields without mutating vendor', () => {
    expect(formatInsightsCacheHitRate(0, 0, 0)).toBe('--');
    expect(formatInsightsCacheHitRate(undefined, undefined, undefined)).toBe('--');
    expect(formatInsightsCacheHitRate(1000, undefined, 0)).toBe('--');
    expect(formatInsightsCacheHitRate(Number.NaN, 100, 0)).toBe('--');
    expect(formatInsightsCacheHitRate(1000, 0, 0)).toBe('0%');
    expect(formatInsightsCacheHitRate(1000, 500, 0)).toBe('33.3%');
    // Provider-aware inclusive-input (OpenAI / Gemini) can exceed 50%
    expect(formatInsightsCacheHitRate(1000, 800, 0, { provider: 'openai' })).toBe('80.0%');
    expect(formatInsightsCacheHitRate(1000, 900, 0, { provider: 'gemini' })).toBe('90.0%');
    expect(formatInsightsCacheHitRate(4000, 3000, 0, { provider: 'anthropic' })).toBe('42.9%');
    expect(
      formatInsightsCacheHitRate(1000, 800, 0, {
        digest: makeDigest({
          input: 1000,
          cache_read: 800,
          by: {
            provider: [
              {
                id: 'openai',
                name: 'OpenAI',
                calls: 2,
                input: 1000,
                output: 100,
                cache_read: 800,
                cache_write: 0,
                tokens: 1100,
                cost: 0.1,
                errors: 0,
                floor_out: 0,
                floor_ms: 0,
                floor_n: 0,
              },
            ],
            model: [],
            agent: [],
          },
        }),
      }),
    ).toBe('80.0%');

    // Truncated top-20 leaderboard must NOT extrapolate to global KPI (input=1000, cache_read=100 vs 20x 5/5)
    const makeRankRow = (id: string, input: number, cacheRead: number, cacheWrite = 0) => ({
      id,
      name: id,
      calls: 1,
      input,
      output: 10,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      tokens: input + 10,
      cost: 0.01,
      errors: 0,
      floor_out: 0,
      floor_ms: 0,
      floor_n: 0,
    });
    const truncatedProviders = Array.from({ length: 20 }, (_, i) => makeRankRow(`openai-${i + 1}`, 5, 5));
    expect(
      formatInsightsCacheHitRate(1000, 100, 0, {
        digest: makeDigest({
          input: 1000,
          cache_read: 100,
          cache_write: 0,
          by: { provider: truncatedProviders, model: [], agent: [] },
        }),
      }),
    ).toBe('--');
    const truncatedModels = Array.from({ length: 20 }, (_, i) => makeRankRow(`gpt-5-${i + 1}`, 5, 5));
    expect(
      formatInsightsCacheHitRate(1000, 100, 0, {
        digest: makeDigest({
          input: 1000,
          cache_read: 100,
          cache_write: 0,
          by: { provider: [], model: truncatedModels, agent: [] },
        }),
      }),
    ).toBe('--');
    // Complete 20-row leaderboard matching top-level totals is still provably complete
    const complete20Providers = Array.from({ length: 20 }, (_, i) => makeRankRow(`openai-${i + 1}`, 50, 40));
    expect(
      formatInsightsCacheHitRate(1000, 800, 0, {
        digest: makeDigest({
          input: 1000,
          cache_read: 800,
          cache_write: 0,
          by: { provider: complete20Providers, model: [], agent: [] },
        }),
      }),
    ).toBe('80.0%');
    // Mixed complete providers (OpenAI inclusive 1000/800 + Anthropic exclusive 4000/3000) => 3800 / 8000 = 47.5%
    expect(
      formatInsightsCacheHitRate(5000, 3800, 0, {
        digest: makeDigest({
          input: 5000,
          cache_read: 3800,
          cache_write: 0,
          by: {
            provider: [makeRankRow('openai', 1000, 800, 0), makeRankRow('anthropic', 4000, 3000, 0)],
            model: truncatedModels,
            agent: [],
          },
        }),
      }),
    ).toBe('47.5%');
  });

  it('renders omitted AgentHubInsightsPanel metrics as unknown (--) and guards MagpieStageUsageTab / MagpieTelemetrySheet', async () => {
    const partialDigest = {
      period: '7d',
      from: '2026-12-18',
      to: '2026-12-25',
      heat_from: '2026-10-01',
      heat_to: '2026-12-25',
      series: [],
      by: {
        model: [{ id: 'gpt-5', name: 'gpt-5' }],
        agent: [],
        provider: [],
      },
      heat: [],
      session_rows: [],
    } as unknown as agenthubRemoteClient.RemoteUsageDigest;

    vi.spyOn(agenthubRemoteClient, 'fetchRemoteUsageSummary').mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        period: '7d',
        aggregate: partialDigest,
        runners: [{ runner: 'r1', device_name: 'PC-1', online: true, usage: partialDigest }],
      },
    });
    await fetchCachedUsageSummary('7d', true);

    const panelHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubInsightsPanel, {
          runners: [{ id: 'r1', deviceName: 'PC-1', online: true, agents: ['codex'], workspaces: [] }],
          onToast: () => {},
        }),
      ),
    );
    expect(panelHtml).toContain('-- / --');
    expect(panelHtml).toContain('错误 --');
    expect(panelHtml).not.toContain('$0.00');
    expect(panelHtml).not.toContain('undefined');

    const usageSnapshot = {
      ok: true,
      window: '7d',
      requests: 12,
      inputTokens: 4000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0,
      totalTokens: 7500,
      costUsd: 1.25,
      errors: 0,
      byModel: [{ key: 'claude-sonnet', label: 'claude-sonnet', requests: 12, inputTokens: 4000, outputTokens: 500, cacheReadTokens: 3000, totalTokens: 7500, costUsd: 1.25 }],
      byProvider: [{ key: 'anthropic', label: 'anthropic', requests: 12, inputTokens: 4000, outputTokens: 500, cacheReadTokens: 3000, totalTokens: 7500, costUsd: 1.25 }],
      byAccount: [],
    };

    // Unhealthy usage hides breakdowns and shows -- placeholders
    const unhealthyTabHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStageUsageTab, {
          win: '24h',
          onChangeWindow: () => {},
          usage: usageSnapshot,
          usageHealthy: false,
          usageWindowMismatch: true,
          requests: [],
        }),
      ),
    );
    expect(unhealthyTabHtml).not.toContain('claude-sonnet');
    expect(unhealthyTabHtml).not.toContain('4.0K');
    expect(unhealthyTabHtml).toContain('--');

    // Healthy usage with window mismatch appends stale snapshot suffix
    const mismatchTabHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStageUsageTab, {
          win: '24h',
          onChangeWindow: () => {},
          usage: usageSnapshot,
          usageHealthy: true,
          usageWindowMismatch: true,
          requests: [],
        }),
      ),
    );
    expect(mismatchTabHtml).toContain('(7d · 旧快照)');
    expect(mismatchTabHtml).toContain('claude-sonnet');

    // MagpieTelemetrySheet applies usageMismatchSuffix to all 4 KPI tiles
    const stubMismatchMagpie = {
      config: makeBaseConfig(),
      statusline: null,
      dashboard: {
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-25T10:00:00Z',
        effectiveBaseUrl: 'https://gw.example.com',
        heldKeyMode: false,
        degradedEndpoints: [],
        hello: { ok: true, service: 'magpie' },
        statusline: null,
        limit: null,
        quotas: { ok: true, cards: [] },
        accounts: [],
        usage: usageSnapshot,
        recentRequests: [],
        concurrency: null,
        trace: [],
        mcpServers: [],
      },
      window: '24h',
      sheetOpen: true,
      loadingDashboard: false,
      refreshingQuotas: false,
      savingConfig: false,
      setWindow: () => {},
      setSheetOpen: () => {},
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      toggleMcpServer: async () => {},
      listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
      invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
      fetchSessionRoute: async () => null,
      reloadConfig: async () => {},
      saveConfig: async () => true,
      probeConnection: async () => ({ ok: true }),
    } as unknown as MagpiePluginStore;

    harnessBox.current = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], initialTabOverride: 'usage' };
    try {
      const sheetMismatchHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(MagpieTelemetrySheet, { magpiePlugin: stubMismatchMagpie, onOpenSettings: () => {}, inline: true }),
        ),
      );
      expect(sheetMismatchHtml).toContain('请求数 (7d · 旧快照)');
      expect(sheetMismatchHtml).toContain('总 Token (7d · 旧快照)');
      expect(sheetMismatchHtml).toContain('估算费用 (7d · 旧快照)');
      expect(sheetMismatchHtml).toContain('缓存命中 (7d · 旧快照)');
    } finally {
      harnessBox.current = null;
    }
  });

  it('detects Magpie config changes including same-origin credential updates that must clear stale telemetry', () => {
    const base = makeBaseConfig();
    expect(shouldClearMagpieTelemetryOnConfigChange(base, { ...base, enabled: false }, { enabled: false })).toBe(true);
    expect(
      shouldClearMagpieTelemetryOnConfigChange(
        base,
        { ...base, effectiveBaseUrl: 'https://gw2.example.com' },
        { baseUrl: 'https://gw2.example.com' },
      ),
    ).toBe(true);
    expect(
      shouldClearMagpieTelemetryOnConfigChange(
        base,
        { ...base, reusePrimaryEndpoint: true },
        { reusePrimaryEndpoint: true },
      ),
    ).toBe(true);
    expect(shouldClearMagpieTelemetryOnConfigChange(base, base, { apiKey: 'mp-new-secret' })).toBe(true);
    expect(shouldClearMagpieTelemetryOnConfigChange(base, base, { clearApiKey: true })).toBe(true);
    expect(shouldClearMagpieTelemetryOnConfigChange(base, base, { cfClientSecret: 'cf-new' })).toBe(true);
    expect(
      shouldClearMagpieTelemetryOnConfigChange(
        base,
        { ...base, enabledMcpServers: ['web-search'] },
        { enabledMcpServers: ['web-search'] },
      ),
    ).toBe(false);
  });

  it('gates disabled refreshDashboard, aborts earlier requests, discards out-of-order responses, and clears telemetry on same-origin credential rotation', async () => {
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    const req24h = createDeferred<MagpieDashboardSnapshot | null>();
    const req7d = createDeferred<MagpieDashboardSnapshot | null>();
    const signals: Array<AbortSignal | undefined> = [];

    const dashSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockImplementation((win, opts) => {
      signals.push(opts?.signal);
      return win === '24h' ? req24h.promise : req7d.promise;
    });
    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeBaseConfig());
    vi.spyOn(magpiePluginClient, 'updateMagpiePluginConfig').mockResolvedValue(
      makeBaseConfig({ apiKeyMasked: 'mp-***2' }),
    );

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
      // Disabled default config must NOT fire dashboard request
      let store = renderStore();
      await store.refreshDashboard('24h');
      expect(dashSpy).not.toHaveBeenCalled();

      // Hydrate enabled config via reloadConfig
      await store.reloadConfig();
      store = renderStore();
      expect(store.config.enabled).toBe(true);

      const p1 = store.refreshDashboard('24h');
      const p2 = store.refreshDashboard('7d');

      expect(signals).toHaveLength(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      // Resolve newer 7d request first, then stale 24h request arrives late
      req7d.resolve(makeDashboard('7d', 77, 77_000));
      await p2;
      store = renderStore();
      expect(store.dashboard?.usage?.window).toBe('7d');
      expect(store.dashboard?.usage?.requests).toBe(77);
      expect(store.loadingDashboard).toBe(false);

      req24h.resolve(makeDashboard('24h', 24, 24_000));
      await p1;
      store = renderStore();
      expect(store.dashboard?.usage?.window).toBe('7d');
      expect(store.dashboard?.usage?.requests).toBe(77);

      // Rotating same-origin API key via saveConfig must immediately clear stale dashboard and statusline
      const saved = await store.saveConfig({ apiKey: 'mp-rotated-key' });
      expect(saved).toBe(true);
      store = renderStore();
      expect(store.dashboard).toBeNull();
      expect(store.statusline).toBeNull();
    } finally {
      harnessBox.current = null;
    }
  });

  it('clears stale AgentHubInsightsPanel scope state on cache miss and single-runner switch', async () => {
    vi.spyOn(agenthubRemoteClient, 'fetchRemoteUsageSummary').mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        period: '7d',
        aggregate: makeDigest({ tokens: 5000, input: 3000, output: 2000, cache_read: 0, calls: 5, sessions: 2 }),
        runners: [{ runner: 'r1', device_name: 'PC-1', online: true, usage: makeDigest({ tokens: 5000 }) }],
      },
    });
    const pendingRunnerUsage = createDeferred<agenthubRemoteClient.RemoteApiResult<agenthubRemoteClient.RemoteRunnerUsageResponse>>();
    vi.spyOn(agenthubRemoteClient, 'fetchRemoteRunnerUsage').mockReturnValue(pendingRunnerUsage.promise);
    vi.spyOn(agenthubRemoteClient, 'fetchRemoteRunnerCapabilities').mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        runner_id: 'r1',
        agents: [],
        capabilities: { total_mcp_servers: 1, total_skills: 0, total_hooks: 0, mcp_servers: [], skills: [], hooks: [] },
      },
    });
    vi.spyOn(agenthubRemoteClient, 'fetchRemotePlugins').mockResolvedValue({
      ok: true,
      status: 200,
      data: { plugins: [{ id: 'p1', name: 'Plugin 1', enabled: true }] },
    });

    await fetchCachedUsageSummary('7d', false);
    await fetchCachedRunnerCapabilities('r1', false);
    await fetchCachedRemotePlugins(undefined, false);

    const runners: agenthubRemoteClient.RemoteRunnerInfo[] = [
      { id: 'r1', deviceName: 'PC-1', online: true, agents: ['codex'], workspaces: [] },
      { id: 'r2', deviceName: 'PC-2', online: true, agents: ['codex'], workspaces: [] },
    ];

    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    const invokePanel = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    try {
      invokePanel();
      expect((harness.states[7] as agenthubRemoteClient.RemoteUsageDigest | null)?.tokens).toBe(5000);
      expect((harness.states[8] as unknown[]).length).toBe(1);

      // Switch to single runner 'r2' (cache miss) -> must clear BOTH usageDigest AND summaryRunners immediately
      harness.states[2] = 'r2';
      invokePanel();
      harness.effects.forEach((fn) => fn());
      expect(harness.states[7]).toBeNull();
      expect(harness.states[8]).toEqual([]);

      pendingRunnerUsage.resolve({
        ok: true,
        status: 200,
        data: { runner_id: 'r2', period: '7d', usage: makeDigest({ tokens: 900 }) },
      });
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      harnessBox.current = null;
    }
  });
});
