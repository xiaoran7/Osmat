/**
 * Unit & Regression Suite for AgentHub Insights Cache Generations, Force Flag & Scoped Panel State.
 * Covers fault matrix scenarios S4, S5, S8 plus scope-miss clearing, unmount guard, and stale error banner.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearAgentHubInsightsCache,
  fetchCachedRemotePlugins,
  fetchCachedRunnerCapabilities,
  fetchCachedRunnerUsage,
  fetchCachedUsageSummary,
  getCachedRemotePlugins,
  getCachedRemotePluginsMeta,
  getCachedRunnerCapabilities,
  getCachedRunnerCapabilitiesMeta,
  getCachedRunnerUsage,
  getCachedRunnerUsageMeta,
  getCachedUsageSummary,
  getCachedUsageSummaryMeta,
  INSIGHTS_FRESH_TTL_MS,
} from '../src/lib/agenthubInsightsCache';
import {
  AgentHubInsightsPanel,
  buildInsightsScopeKey,
  flattenRemotePlugins,
  formatInsightsFetchedAt,
  resolveInsightsScopeLabel,
  runInsightsScopeLoad,
  type InsightsScopeLoadTarget,
} from '../src/components/AgentHubInsightsPanel';
import type {
  RemoteCapabilitiesResponse,
  RemotePluginItem,
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteRunnerUsageResponse,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
  RemoteUsageSummaryRunnerItem,
} from '../src/lib/agenthubRemoteClient';

function makeDigest(tokens: number, cost = 0.25): RemoteUsageDigest {
  return {
    calls: 5,
    sessions: 2,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 100,
    cache_write: 0,
    tokens,
    cost,
    errors: 0,
    floor_out: 300,
    floor_ms: 1000,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
  };
}

function makeSummary(tokens: number): RemoteUsageSummaryResponse {
  return {
    period: '7d',
    runners: [{ runner: 'runner-1', device_name: 'Workstation-A', online: true, usage: makeDigest(tokens) }],
    aggregate: makeDigest(tokens),
  };
}

function makeRunnerUsage(runner: string, tokens: number): RemoteRunnerUsageResponse {
  return { runner, period: '7d', usage: makeDigest(tokens) };
}

function makeCaps(runner: string, mcpCount: number): RemoteCapabilitiesResponse {
  return {
    runner,
    agents: [{ id: 'codex', name: 'Codex', available: true }],
    capabilities: {
      total_mcp_servers: mcpCount,
      total_skills: 2,
      total_hooks: 1,
      mcp_servers: [],
      skills: [],
      hooks: [],
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createPanelHarness() {
  const state = {
    loading: false,
    errorMsg: '',
    usageDigest: null as RemoteUsageDigest | null,
    summaryRunners: [] as RemoteUsageSummaryRunnerItem[],
    caps: null as RemoteCapabilitiesResponse | null,
    plugins: [] as RemotePluginItem[],
    lastFetchedAt: null as number | null,
    isStale: false,
    setterCalls: 0,
  };
  const loadSeqRef = { current: 0 };
  const activeScopeKeyRef = { current: '' };
  const track = <T>(assign: (v: T) => void) => (v: T) => {
    state.setterCalls += 1;
    assign(v);
  };
  const makeTarget = (
    overrides: Partial<Pick<InsightsScopeLoadTarget, 'subTab' | 'period' | 'scopeRunnerId' | 'selectedCapRunner' | 'force'>>,
  ): InsightsScopeLoadTarget => ({
    subTab: overrides.subTab ?? 'usage',
    period: overrides.period ?? '7d',
    scopeRunnerId: overrides.scopeRunnerId ?? 'all',
    selectedCapRunner: overrides.selectedCapRunner ?? 'runner-1',
    force: overrides.force ?? false,
    loadSeqRef,
    activeScopeKeyRef,
    setLoading: track((v) => { state.loading = v; }),
    setErrorMsg: track((v) => { state.errorMsg = v; }),
    setUsageDigest: track((v) => { state.usageDigest = v; }),
    setSummaryRunners: track((v) => { state.summaryRunners = v; }),
    setCaps: track((v) => { state.caps = v; }),
    setPlugins: track((v) => { state.plugins = v; }),
    setLastFetchedAt: track((v) => { state.lastFetchedAt = v; }),
    setIsStale: track((v) => { state.isStale = v; }),
  });
  return { state, loadSeqRef, activeScopeKeyRef, makeTarget };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearAgentHubInsightsCache();
});

describe('AgentHub Insights Cache monotonic generations, force flag & metadata', () => {
  it('S4: prevents slow non-force requests from overwriting fresher forced cache writes across all endpoints', async () => {
    let resolveSlowSummary!: (r: Response) => void;
    let resolveSlowRunner!: (r: Response) => void;
    let resolveSlowCaps!: (r: Response) => void;
    let resolveSlowPlugins!: (r: Response) => void;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/usage/summary')) {
        if (url.includes('force=1')) return Promise.resolve(jsonResponse(makeSummary(9000)));
        return new Promise<Response>((res) => { resolveSlowSummary = res; });
      }
      if (url.includes('/runners/runner-1/usage')) {
        if (url.includes('force=1')) return Promise.resolve(jsonResponse(makeRunnerUsage('runner-1', 8200)));
        return new Promise<Response>((res) => { resolveSlowRunner = res; });
      }
      if (url.includes('/runners/runner-1/capabilities')) {
        if (url.includes('force=1')) return Promise.resolve(jsonResponse(makeCaps('runner-1', 9)));
        return new Promise<Response>((res) => { resolveSlowCaps = res; });
      }
      if (url.includes('/remote/plugins')) {
        if (url.includes('force=1')) return Promise.resolve(jsonResponse({ plugins: [{ id: 'p-new', name: 'New' }] }));
        return new Promise<Response>((res) => { resolveSlowPlugins = res; });
      }
      return Promise.resolve(jsonResponse({}, 404));
    }));

    const slowSummary = fetchCachedUsageSummary('7d', false);
    const forcedSummary = await fetchCachedUsageSummary('7d', true);
    expect(forcedSummary.data?.aggregate.tokens).toBe(9000);
    expect(forcedSummary.fresh).toBe(true);
    expect(typeof forcedSummary.fetchedAt).toBe('number');
    resolveSlowSummary(jsonResponse(makeSummary(100)));
    const lateSummary = await slowSummary;
    expect(lateSummary.fresh).toBe(false);
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(9000);

    const slowRunner = fetchCachedRunnerUsage('runner-1', '7d', false);
    await fetchCachedRunnerUsage('runner-1', '7d', true);
    resolveSlowRunner(jsonResponse(makeRunnerUsage('runner-1', 200)));
    await slowRunner;
    expect(getCachedRunnerUsage('runner-1', '7d')?.usage.tokens).toBe(8200);

    const slowCaps = fetchCachedRunnerCapabilities('runner-1', false);
    await fetchCachedRunnerCapabilities('runner-1', true);
    resolveSlowCaps(jsonResponse(makeCaps('runner-1', 1)));
    await slowCaps;
    expect(getCachedRunnerCapabilities('runner-1')?.capabilities.total_mcp_servers).toBe(9);

    const slowPlugins = fetchCachedRemotePlugins('runner-1', false);
    await fetchCachedRemotePlugins('runner-1', true);
    resolveSlowPlugins(jsonResponse({ plugins: [{ id: 'p-old', name: 'Old' }] }));
    await slowPlugins;
    expect(getCachedRemotePlugins('runner-1')?.plugins?.[0]?.id).toBe('p-new');
  });

  it('resets generation state on clearAgentHubInsightsCache and blocks pre-clear late commits', async () => {
    let resolvePreClear!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => { resolvePreClear = res; })));

    const pending = fetchCachedUsageSummary('7d', false);
    clearAgentHubInsightsCache();
    resolvePreClear(jsonResponse(makeSummary(777)));
    await pending;

    expect(getCachedUsageSummary('7d')).toBeNull();
    expect(getCachedUsageSummaryMeta('7d')).toBeNull();
  });

  it('S5: forwards force=1 on fetchCachedRemotePlugins for both scoped and global queries', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      urls.push(String(input));
      return Promise.resolve(jsonResponse({ plugins: [] }));
    }));

    await fetchCachedRemotePlugins('runner-1', true);
    await fetchCachedRemotePlugins(undefined, true);
    await fetchCachedRemotePlugins('runner-2', false);

    expect(urls).toEqual([
      '/v3/remote/plugins?runner=runner-1&force=1',
      '/v3/remote/plugins?force=1',
      '/v3/remote/plugins?runner=runner-2',
    ]);
  });

  it('S8: exposes fetchedAt and fresh in metadata getters and InsightsApiResult while preserving getCached* signatures', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-22T10:00:00Z').getTime();
    vi.setSystemTime(baseTime);

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/usage/summary')) return Promise.resolve(jsonResponse(makeSummary(4200)));
      if (url.includes('/usage')) return Promise.resolve(jsonResponse(makeRunnerUsage('runner-1', 1200)));
      if (url.includes('/capabilities')) return Promise.resolve(jsonResponse(makeCaps('runner-1', 3)));
      return Promise.resolve(jsonResponse({ plugins: [{ id: 'plug-1', name: 'Plug 1' }] }));
    }));

    const netRes = await fetchCachedUsageSummary('7d', false);
    expect(netRes.fetchedAt).toBe(baseTime);
    expect(netRes.fresh).toBe(true);

    const hitRes = await fetchCachedUsageSummary('7d', false);
    expect(hitRes.fetchedAt).toBe(baseTime);
    expect(hitRes.fresh).toBe(true);

    await fetchCachedRunnerUsage('runner-1', '7d', false);
    await fetchCachedRunnerCapabilities('runner-1', false);
    await fetchCachedRemotePlugins('runner-1', false);

    expect(getCachedUsageSummaryMeta('7d')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRunnerUsageMeta('runner-1', '7d')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRunnerCapabilitiesMeta('runner-1')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRemotePluginsMeta('runner-1')).toMatchObject({ fetchedAt: baseTime, fresh: true });

    // Backward-compatible getters still return raw payload directly
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(4200);
    expect(getCachedRunnerUsage('runner-1', '7d')?.usage.tokens).toBe(1200);
    expect(getCachedRunnerCapabilities('runner-1')?.capabilities.total_mcp_servers).toBe(3);
    expect(getCachedRemotePlugins('runner-1')?.plugins?.[0]?.id).toBe('plug-1');

    // After fresh TTL (60s), metadata marks entry stale while keeping data available
    vi.setSystemTime(baseTime + INSIGHTS_FRESH_TTL_MS + 1000);
    expect(getCachedUsageSummaryMeta('7d')).toMatchObject({ fetchedAt: baseTime, fresh: false });

    // After stale max (10m), cache evicts entry
    vi.setSystemTime(baseTime + 10 * 60_000 + 1000);
    expect(getCachedUsageSummaryMeta('7d')).toBeNull();
    expect(getCachedUsageSummary('7d')).toBeNull();
  });
});

describe('AgentHubInsightsPanel scoped state, unmount guard, plugin flattening & stale error banner', () => {
  const runners: RemoteRunnerInfo[] = [
    {
      id: 'runner-a', deviceName: 'Office-Mac', online: true, hostGeneration: 'g1',
      universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [],
    },
    {
      id: 'runner-b', deviceName: 'Lab-Linux', online: true, hostGeneration: 'g2',
      universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [],
    },
  ];

  it('clears previous workstation state immediately on a cache miss and prevents cross-node misattribution', async () => {
    let resolveRunnerB!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/runners/runner-a/usage')) {
        return Promise.resolve(jsonResponse(makeRunnerUsage('runner-a', 5500)));
      }
      if (url.includes('/runners/runner-b/usage')) {
        return new Promise<Response>((res) => { resolveRunnerB = res; });
      }
      return Promise.resolve(jsonResponse({}, 404));
    }));

    const harness = createPanelHarness();
    await runInsightsScopeLoad(harness.makeTarget({ subTab: 'usage', period: '7d', scopeRunnerId: 'runner-a' }));
    expect(harness.state.usageDigest?.tokens).toBe(5500);
    expect(harness.state.lastFetchedAt).not.toBeNull();

    // Switch to runner-b (cache miss): runner-a metrics must clear immediately before runner-b resolves
    const pendingB = runInsightsScopeLoad(harness.makeTarget({ subTab: 'usage', period: '7d', scopeRunnerId: 'runner-b' }));
    expect(harness.state.usageDigest).toBeNull();
    expect(harness.state.summaryRunners).toEqual([]);
    expect(harness.state.lastFetchedAt).toBeNull();
    expect(harness.state.loading).toBe(true);

    resolveRunnerB(jsonResponse(makeRunnerUsage('runner-b', 1200)));
    await pendingB;
    expect(harness.state.usageDigest?.tokens).toBe(1200);
    expect(harness.state.loading).toBe(false);
  });

  it('guards against late responses after unmount by incrementing loadSeqRef', async () => {
    let resolveSlow!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => { resolveSlow = res; })));

    const harness = createPanelHarness();
    const inFlightLoad = runInsightsScopeLoad(harness.makeTarget({ subTab: 'usage', period: '7d', scopeRunnerId: 'all' }));
    const callsBeforeUnmount = harness.state.setterCalls;

    // Simulate unmount cleanup effect
    harness.loadSeqRef.current += 1;

    resolveSlow(jsonResponse(makeSummary(9999)));
    await inFlightLoad;

    expect(harness.state.setterCalls).toBe(callsBeforeUnmount);
    expect(harness.state.usageDigest).toBeNull();
  });

  it('preserves stale cached data and surfaces non-blocking error message when refresh fails', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T12:00:00Z').getTime();
    vi.setSystemTime(t0);

    let shouldFail = false;
    vi.stubGlobal('fetch', vi.fn(() => {
      if (shouldFail) {
        return Promise.resolve(jsonResponse({ error: 'runner_offline', message: '工作站暂时不可达' }, 503));
      }
      return Promise.resolve(jsonResponse(makeSummary(3400)));
    }));

    const harness = createPanelHarness();
    await runInsightsScopeLoad(harness.makeTarget({ subTab: 'usage', period: '7d', scopeRunnerId: 'all' }));
    expect(harness.state.usageDigest?.tokens).toBe(3400);
    expect(harness.state.isStale).toBe(false);

    // Advance past fresh TTL so cached entry becomes stale, then fail refresh
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 5000);
    shouldFail = true;
    await runInsightsScopeLoad(harness.makeTarget({ subTab: 'usage', period: '7d', scopeRunnerId: 'all', force: true }));

    expect(harness.state.usageDigest?.tokens).toBe(3400);
    expect(harness.state.lastFetchedAt).toBe(t0);
    expect(harness.state.isStale).toBe(true);
    expect(harness.state.errorMsg).toContain('已离线');
  });

  it('shares one plugin flattening helper between cache hydration and network responses', async () => {
    const groupedPayload: RemotePluginsResponse = {
      runners: [
        { runner_id: 'runner-a', plugins: [{ id: 'alpha', name: 'Alpha Plugin', enabled: true }] },
        { id: 'runner-b', plugins: [{ id: 'beta', name: 'Beta Plugin', enabled: false }] },
      ],
    };
    expect(flattenRemotePlugins(groupedPayload)).toEqual([
      { id: 'alpha', name: 'Alpha Plugin', enabled: true, runner_id: 'runner-a' },
      { id: 'beta', name: 'Beta Plugin', enabled: false, runner_id: 'runner-b' },
    ]);

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(groupedPayload))));

    const h1 = createPanelHarness();
    await runInsightsScopeLoad(h1.makeTarget({ subTab: 'plugins', scopeRunnerId: 'all' }));
    const fromNetwork = [...h1.state.plugins];

    // Hydrate second harness strictly from cache (no extra network call)
    const h2 = createPanelHarness();
    await runInsightsScopeLoad(h2.makeTarget({ subTab: 'plugins', scopeRunnerId: 'all' }));
    expect(h2.state.plugins).toEqual(fromNetwork);
    expect(h2.state.plugins.map((p) => `${p.runner_id}:${p.id}`)).toEqual(['runner-a:alpha', 'runner-b:beta']);
  });

  it('renders compact status line with fetchedAt, stale badge, and resolved capabilities workstation name', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T08:15:30Z').getTime();
    vi.setSystemTime(t0);

    expect(buildInsightsScopeKey('usage', '7d', 'all', 'runner-a')).toBe('usage|7d|all|runner-a');
    expect(resolveInsightsScopeLabel('capabilities', 'all', 'runner-a', runners)).toBe('Office-Mac（默认工作站）');
    expect(resolveInsightsScopeLabel('capabilities', 'runner-b', 'runner-b', runners)).toBe('Lab-Linux');
    expect(resolveInsightsScopeLabel('usage', 'all', 'runner-a', runners)).toBe('全部工作站聚合');
    expect(formatInsightsFetchedAt(t0)).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(makeSummary(6100)))));
    await fetchCachedUsageSummary('7d', false);

    // Move past fresh TTL so initial SSR hydration displays stale badge + timestamp
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 2000);
    const html = renderToStaticMarkup(
      createElement(AgentHubInsightsPanel, {
        runners,
        onToast: () => {},
      }),
    );

    expect(html).toContain('当前范围：');
    expect(html).toContain('全部工作站聚合');
    expect(html).toContain(`更新于 ${formatInsightsFetchedAt(t0)}`);
    expect(html).toContain('缓存已过期');
    expect(html).toContain('6.1K');
  });
});
