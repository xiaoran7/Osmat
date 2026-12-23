/**
 * Unit & Behavioral Regression Suite for AgentHub Insights Cache Generations, Force Flag & Scoped Panel State (#55).
 * Covers fault scenarios S4, S5, S8, cache-miss clearing, unmount guard, grouped plugin cache hydration,
 * and non-blocking stale error banner without adding test-only production wrappers.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
  cleanups: Array<() => void>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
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
      return harnessBox.current ? fn : actual.useCallback(fn as never, deps);
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
  };
});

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
  flattenRemotePlugins,
  formatInsightsFetchedAt,
} from '../src/components/AgentHubInsightsPanel';
import type {
  RemoteCapabilitiesResponse,
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteRunnerUsageResponse,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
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

const makeSummary = (tokens: number): RemoteUsageSummaryResponse => ({
  period: '7d',
  runners: [{ runner: 'runner-1', device_name: 'Workstation-A', online: true, usage: makeDigest(tokens) }],
  aggregate: makeDigest(tokens),
});

const makeRunnerUsage = (runner: string, tokens: number): RemoteRunnerUsageResponse => ({
  runner,
  period: '7d',
  usage: makeDigest(tokens),
});

const makeCaps = (runner: string, mcpCount: number): RemoteCapabilitiesResponse => ({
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
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  harnessBox.current = null;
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
        return url.includes('force=1')
          ? Promise.resolve(jsonResponse(makeSummary(9000)))
          : new Promise<Response>((res) => { resolveSlowSummary = res; });
      }
      if (url.includes('/runners/runner-1/usage')) {
        return url.includes('force=1')
          ? Promise.resolve(jsonResponse(makeRunnerUsage('runner-1', 8200)))
          : new Promise<Response>((res) => { resolveSlowRunner = res; });
      }
      if (url.includes('/runners/runner-1/capabilities')) {
        return url.includes('force=1')
          ? Promise.resolve(jsonResponse(makeCaps('runner-1', 9)))
          : new Promise<Response>((res) => { resolveSlowCaps = res; });
      }
      if (url.includes('/remote/plugins')) {
        return url.includes('force=1')
          ? Promise.resolve(jsonResponse({ plugins: [{ id: 'p-new', name: 'New' }] }))
          : new Promise<Response>((res) => { resolveSlowPlugins = res; });
      }
      return Promise.resolve(jsonResponse({}, 404));
    }));

    const slowSummary = fetchCachedUsageSummary('7d', false);
    const forcedSummary = await fetchCachedUsageSummary('7d', true);
    expect(forcedSummary.data?.aggregate.tokens).toBe(9000);
    expect(forcedSummary.fresh).toBe(true);
    resolveSlowSummary(jsonResponse(makeSummary(100)));
    expect((await slowSummary).fresh).toBe(false);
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

  it('resets generation epoch on clearAgentHubInsightsCache and blocks pre-clear late commits', async () => {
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

  it('S8: exposes fetchedAt/fresh metadata and TTL eviction while preserving getCached* signatures', async () => {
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
    expect((await fetchCachedUsageSummary('7d', false)).fetchedAt).toBe(baseTime);

    await fetchCachedRunnerUsage('runner-1', '7d', false);
    await fetchCachedRunnerCapabilities('runner-1', false);
    await fetchCachedRemotePlugins('runner-1', false);

    expect(getCachedUsageSummaryMeta('7d')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRunnerUsageMeta('runner-1', '7d')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRunnerCapabilitiesMeta('runner-1')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedRemotePluginsMeta('runner-1')).toMatchObject({ fetchedAt: baseTime, fresh: true });
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(4200);
    expect(getCachedRunnerUsage('runner-1', '7d')?.usage.tokens).toBe(1200);
    expect(getCachedRunnerCapabilities('runner-1')?.capabilities.total_mcp_servers).toBe(3);
    expect(getCachedRemotePlugins('runner-1')?.plugins?.[0]?.id).toBe('plug-1');

    vi.setSystemTime(baseTime + INSIGHTS_FRESH_TTL_MS + 1000);
    expect(getCachedUsageSummaryMeta('7d')).toMatchObject({ fetchedAt: baseTime, fresh: false });

    vi.setSystemTime(baseTime + 10 * 60_000 + 1000);
    expect(getCachedUsageSummaryMeta('7d')).toBeNull();
  });
});

describe('AgentHubInsightsPanel scoped state, unmount guard, plugin flattening & stale banner', () => {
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

  it('flattens grouped runners[].plugins on both network response and cache hydration', async () => {
    const grouped: RemotePluginsResponse = {
      runners: [
        { runner_id: 'runner-a', plugins: [{ id: 'alpha', name: 'Alpha Plugin', enabled: true }] },
        { runner_id: 'runner-b', plugins: [{ id: 'beta', name: 'Beta Plugin', enabled: false }] },
      ],
    };
    expect(flattenRemotePlugins(grouped)).toEqual([
      { id: 'alpha', name: 'Alpha Plugin', enabled: true, runner_id: 'runner-a' },
      { id: 'beta', name: 'Beta Plugin', enabled: false, runner_id: 'runner-b' },
    ]);

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(grouped))));
    await fetchCachedRemotePlugins(undefined, false);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      AgentHubInsightsPanel({ runners, onToast: () => {} });
    };
    render();
    h.states[0] = 'plugins';
    render();
    for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    expect((h.states[10] as Array<{ id: string; runner_id?: string }>).map((p) => `${p.runner_id}:${p.id}`))
      .toEqual(['runner-a:alpha', 'runner-b:beta']);
  });

  it('clears previous workstation state on cache miss, guards unmount, and keeps stale cached data on refresh error', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T12:00:00Z').getTime();
    vi.setSystemTime(t0);

    let failAll = false;
    let resolveSlowB!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/usage/summary')) {
        return failAll
          ? Promise.resolve(jsonResponse({ error: 'runner_offline', message: '工作站暂时不可达' }, 503))
          : Promise.resolve(jsonResponse(makeSummary(3400)));
      }
      if (url.includes('/runners/runner-b/usage')) {
        return new Promise<Response>((res) => { resolveSlowB = res; });
      }
      return Promise.resolve(jsonResponse({}, 404));
    }));

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const renderAndRunEffects = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      AgentHubInsightsPanel({ runners, onToast: () => {} });
      for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    };

    // 1. Initial load populates usageDigest (states[7]) and lastFetchedAt (states[12])
    renderAndRunEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(3400);
    expect(h.states[12]).toBe(t0);
    expect(h.states[13]).toBe(false);

    // 2. Advance past TTL and fail refresh -> cached data stays intact with stale=true + errorMsg
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 5000);
    failAll = true;
    renderAndRunEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(3400);
    expect(h.states[13]).toBe(true);
    expect(String(h.states[6])).toContain('已离线');

    // 3. Switch to runner-b (cache miss) -> clears usageDigest immediately, unmount blocks late commit
    h.states[2] = 'runner-b';
    renderAndRunEffects();
    expect(h.states[7]).toBeNull();
    expect(h.states[8]).toEqual([]);
    expect(h.states[5]).toBe(true);

    // Run unmount cleanup (increments loadSeqRef)
    for (const c of h.cleanups) c();
    resolveSlowB(jsonResponse(makeRunnerUsage('runner-b', 9999)));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[7]).toBeNull();
  });

  it('renders freshness timestamp and stale badge without repetitive current-scope subtitle', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T08:15:30Z').getTime();
    vi.setSystemTime(t0);
    expect(formatInsightsFetchedAt(t0)).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(makeSummary(6100)))));
    await fetchCachedUsageSummary('7d', false);
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 2000);

    const html = renderToStaticMarkup(createElement(AgentHubInsightsPanel, { runners, onToast: () => {} }));
    expect(html).not.toContain('当前范围：');
    expect(html).toContain(`更新于 ${formatInsightsFetchedAt(t0)}`);
    expect(html).toContain('缓存已过期');
    expect(html).toContain('6.1K');
  });
});
