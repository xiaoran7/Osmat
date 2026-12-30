/**
 * Unit & Behavioral Regression Suite for AgentHub Insights Cache Generations, Force Flag & Scoped Panel State (#55).
 * Covers fault scenarios S4, S5, S8, cache-miss clearing, unmount guard, grouped plugin cache hydration,
 * and non-blocking stale error banner without adding test-only production wrappers.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactNode } from 'react';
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
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useId: () => 'test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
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
    useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => (harnessBox.current ? harnessBox.current.effects.push(fn) : actual.useLayoutEffect(fn, deps)),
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
import {
  dispatchRemoteCommand,
  fetchRemotePlugins,
  fetchRemoteRunnerCapabilities,
  fetchRemoteRunnerUsage,
  fetchRemoteUsageSummary,
  type RemoteCapabilitiesResponse,
  type RemotePluginsResponse,
  type RemoteRunnerInfo,
  type RemoteRunnerUsageResponse,
  type RemoteUsageDigest,
  type RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';
import { fetchRemoteJson } from '../src/lib/agenthubRemoteFetch';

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

  it('normalizes TypeError and TimeoutError across insights fetchers, preserves caller abort, and keeps command_outcome_unknown', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    const netResults = await Promise.all([
      fetchRemoteUsageSummary('7d'),
      fetchRemoteRunnerUsage('runner-a', '7d'),
      fetchRemoteRunnerCapabilities('runner-a'),
      fetchRemotePlugins('runner-a'),
    ]);
    for (const res of netResults) {
      expect(res).toMatchObject({ ok: false, status: 0, data: null, errorCode: 'NETWORK_ERROR' });
      expect(res.errorMessage).toContain('网络连接失败');
    }
    const netCmd = await dispatchRemoteCommand('runner-a', 'hub-1', 'g1', { action: 'send_prompt', text: 'hi' }, 'cmd-net');
    expect(netCmd).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-net',
    });

    const timeoutErr = new DOMException('The operation timed out', 'TimeoutError');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(timeoutErr)));
    const timeoutResults = await Promise.all([
      fetchRemoteUsageSummary('7d'),
      fetchRemoteRunnerUsage('runner-a', '7d'),
      fetchRemoteRunnerCapabilities('runner-a'),
      fetchRemotePlugins('runner-a'),
    ]);
    for (const res of timeoutResults) {
      expect(res).toMatchObject({ ok: false, status: 408, data: null, errorCode: 'REQUEST_TIMEOUT' });
      expect(res.errorMessage).toContain('请求超时');
    }
    const timeoutCmd = await dispatchRemoteCommand('runner-a', 'hub-1', 'g1', { action: 'send_prompt', text: 'hi' }, 'cmd-to');
    expect(timeoutCmd).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-to',
    });

    const controller = new AbortController();
    const abortErr = new DOMException('Aborted by caller', 'AbortError');
    vi.stubGlobal('fetch', vi.fn(() => {
      controller.abort(abortErr);
      return Promise.reject(abortErr);
    }));
    await expect(fetchRemoteJson('/v3/remote/usage/summary?period=7d', { signal: controller.signal }))
      .rejects.toThrow('Aborted by caller');
  });

  it('renders role="alert" with retry on transport failures both without cache and while preserving cached metrics', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T14:00:00Z').getTime();
    vi.setSystemTime(t0);

    let mode: 'network' | 'ok' | 'timeout' = 'network';
    vi.stubGlobal('fetch', vi.fn(() => {
      if (mode === 'network') return Promise.reject(new TypeError('socket hang up'));
      if (mode === 'timeout') return Promise.reject(new DOMException('timed out', 'TimeoutError'));
      return Promise.resolve(jsonResponse(makeSummary(4800)));
    }));

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };
    const runEffects = () => {
      for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    };

    render();
    runEffects();
    await vi.advanceTimersByTimeAsync(0);
    const noCacheHtml = renderToStaticMarkup(render());
    expect(noCacheHtml).toContain('role="alert"');
    expect(noCacheHtml).toContain('拉取失败');
    expect(noCacheHtml).toContain('socket hang up');
    expect(noCacheHtml).toContain('重试');
    expect(noCacheHtml).not.toContain('暂无统计数据。');

    // Now succeed and cache data, then expire and fail with timeout -> cached metrics + alert banner stay visible
    mode = 'ok';
    render();
    runEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(4800);

    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 3000);
    mode = 'timeout';
    render();
    runEffects();
    await vi.advanceTimersByTimeAsync(0);
    const cachedErrHtml = renderToStaticMarkup(render());
    expect(cachedErrHtml).toContain('role="alert"');
    expect(cachedErrHtml).toContain('刷新失败');
    expect(cachedErrHtml).toContain('请求超时');
    expect(cachedErrHtml).toContain('重试');
    expect(cachedErrHtml).toContain('4.8K');
    expect(cachedErrHtml).toContain('缓存已过期');
  });

  it('clears pluginBusyId and reports errors via onToast when plugin toggle or refresh fails', async () => {
    const toasts: string[] = [];
    const pluginList: RemotePluginsResponse = {
      plugins: [{ id: 'plug-alpha', name: 'Alpha', enabled: true }],
    };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/toggle') || url.includes('/plugins/action')) {
        return Promise.reject(new TypeError('gateway unreachable'));
      }
      return Promise.resolve(jsonResponse(pluginList));
    }));
    await fetchCachedRemotePlugins(undefined, false);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: (m) => toasts.push(m) });
    };
    render();
    h.states[0] = 'plugins';
    h.states[10] = pluginList.plugins;
    const tree = render();

    const findButtons = (node: unknown, acc: Array<{ text: string; onClick?: () => unknown }> = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const child of node) findButtons(child, acc);
        return acc;
      }
      const el = node as { type?: unknown; props?: { children?: unknown; onClick?: () => unknown } };
      if (el.type === 'button') {
        const text = renderToStaticMarkup(el as never);
        acc.push({ text, onClick: el.props?.onClick });
      }
      if (el.props?.children) findButtons(el.props.children, acc);
      return acc;
    };

    const buttons = findButtons(tree);
    const syncBtn = buttons.find((b) => b.text.includes('同步工作站插件'));
    const toggleBtn = buttons.find((b) => b.text.includes('停用'));
    expect(syncBtn?.onClick).toBeTypeOf('function');
    expect(toggleBtn?.onClick).toBeTypeOf('function');

    toggleBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();
    expect(toasts[0]).toContain('gateway unreachable');

    syncBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();
    expect(toasts[1]).toContain('gateway unreachable');
  });

  it('flips isStale live after 60s timer and on visibilitychange / online events without remount', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-22T15:00:00Z').getTime();
    vi.setSystemTime(t0);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(makeSummary(2500)))));

    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => { docListeners.get(type)?.delete(fn); },
    };
    const fakeWin = {
      location: { origin: 'http://localhost', protocol: 'http:', hostname: 'localhost', href: 'http://localhost/' },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => { winListeners.get(type)?.delete(fn); },
    };
    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };
    const runEffects = () => {
      for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    };

    // 1. Load fresh data, then mount staleness effect and advance timer past 60s
    render();
    runEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[12]).toBe(t0);
    expect(h.states[13]).toBe(false);

    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWin);

    render();
    const cleanupTimer = h.effects[1](); // staleness effect with fresh lastFetchedAt
    await vi.advanceTimersByTimeAsync(INSIGHTS_FRESH_TTL_MS + 1);
    expect(h.states[13]).toBe(true);
    expect(renderToStaticMarkup(render())).toContain('缓存已过期');
    if (typeof cleanupTimer === 'function') cleanupTimer();

    // 2. Re-evaluate on visibilitychange after clock jump
    const t1 = t0 + 120_000;
    vi.setSystemTime(t1);
    h.states[12] = t1;
    h.states[13] = false;
    render();
    const cleanupVis = h.effects[1]();
    vi.setSystemTime(t1 + INSIGHTS_FRESH_TTL_MS + 2000);
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(h.states[13]).toBe(true);
    if (typeof cleanupVis === 'function') cleanupVis();
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);

    // 3. Re-evaluate on online event after clock jump
    const t2 = t1 + 120_000;
    vi.setSystemTime(t2);
    h.states[12] = t2;
    h.states[13] = false;
    render();
    const cleanupOnline = h.effects[1]();
    vi.setSystemTime(t2 + INSIGHTS_FRESH_TTL_MS + 2000);
    for (const fn of winListeners.get('online') ?? []) fn();
    expect(h.states[13]).toBe(true);
    if (typeof cleanupOnline === 'function') cleanupOnline();
    expect(winListeners.get('online')?.size ?? 0).toBe(0);
  });

  it('appends 6-character runner ID suffixes for duplicate workstation names in scope select, capability fallback, and contribution rows', async () => {
    const dupRunners: RemoteRunnerInfo[] = [
      {
        id: 'runner-alpha-111111', deviceName: 'Workstation-A', online: true, hostGeneration: 'g1',
        universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
        remoteFsSupported: true, candidates: [],
      },
      {
        id: 'runner-beta-222222', deviceName: 'Workstation-A', online: false, hostGeneration: 'g2',
        universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
        remoteFsSupported: true, candidates: [],
      },
      {
        id: 'runner-gamma-333333', deviceName: 'Lab-Linux', online: true, hostGeneration: 'g3',
        universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
        remoteFsSupported: true, candidates: [],
      },
    ];
    const dupSummary: RemoteUsageSummaryResponse = {
      period: '7d',
      runners: [
        { runner: 'runner-alpha-111111', device_name: 'Workstation-A', online: true, usage: makeDigest(2000, 0.2) },
        { runner: 'runner-beta-222222', device_name: 'Workstation-A', online: false, usage: makeDigest(1000, 0.1) },
        { runner: 'runner-gamma-333333', device_name: 'Lab-Linux', online: true, usage: makeDigest(500, 0.05) },
      ],
      aggregate: makeDigest(3500, 0.35),
    };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(dupSummary))));
    await fetchCachedUsageSummary('7d', false);

    const html = renderToStaticMarkup(createElement(AgentHubInsightsPanel, { runners: dupRunners, onToast: () => {} }));
    expect(html).toContain('Workstation-A (111111) (在线)');
    expect(html).toContain('Workstation-A (222222) (离线)');
    expect(html).toContain('Lab-Linux (在线)');
    expect(html).not.toContain('Lab-Linux (333333)');
    expect(html).toContain('<span>Workstation-A (111111)</span>');
    expect(html).toContain('<span>Workstation-A (222222)</span>');

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners: dupRunners, onToast: () => {} });
    };
    render();
    h.states[0] = 'capabilities';
    const capHtml = renderToStaticMarkup(render());
    expect(capHtml).toContain('默认工作站：Workstation-A (111111)');
  });

  it('resets scopeRunnerId to all when runners no longer contains the selected runner without firing an orphaned runner request', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/runners/runner-b/usage')) return Promise.resolve(jsonResponse(makeRunnerUsage('runner-b', 1400)));
      return Promise.resolve(jsonResponse(makeSummary(3100)));
    }));

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const renderAndRun = (activeRunners: RemoteRunnerInfo[]) => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      AgentHubInsightsPanel({ runners: activeRunners, onToast: () => {} });
      for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    };

    // Select runner-b while present
    renderAndRun(runners);
    h.states[2] = 'runner-b';
    renderAndRun(runners);
    await Promise.resolve();
    requestedUrls.length = 0;

    // Clear cache (simulating endpoint switch) & remove runner-b -> guard resets scopeRunnerId to 'all' with ZERO orphaned /runners/runner-b/usage requests
    clearAgentHubInsightsCache();
    renderAndRun([runners[0]!]);
    expect(h.states[2]).toBe('all');
    expect(requestedUrls).toEqual([]);

    // Next render fetches 'all' summary cleanly
    renderAndRun([runners[0]!]);
    await Promise.resolve();
    expect(requestedUrls).toEqual(['/v3/remote/usage/summary?period=7d']);
  });

  it('keys AgentHubInsightsPanel / PlatformInsightsPanel by agentHub.endpointKey across all three mount sites', async () => {
    const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
    const { AgentHubRemoteCard } = await import('../src/components/AgentHubRemoteCard');
    const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');

    const findKeyedInsights = (node: ReactNode, targetType?: unknown): string | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findKeyedInsights(child, targetType);
          if (hit !== null) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) {
        const portal = node as { children?: ReactNode };
        return portal.children ? findKeyedInsights(portal.children, targetType) : null;
      }
      const props = node.props as { children?: ReactNode; runners?: unknown; onToast?: unknown };
      if ((targetType && node.type === targetType) || ('runners' in props && 'onToast' in props && node.key !== null)) {
        return node.key;
      }
      return findKeyedInsights(props.children, targetType);
    };

    const baseStore = {
      sessions: [], checkpoints: [], models: [], connectionMode: 'platform-gateway',
      settings: { hasAgentHubAuth: true, agentHubBaseUrl: 'https://hub-a.example.com' },
      pushToast: () => {}, setRightSidebarOpen: () => {},
    } as never;
    const makeAgentHub = (endpointKey: string) => ({
      endpointKey, configured: true, loading: false, error: '', runners, onlineRunners: runners, sessions: [],
      refreshSnapshot: async () => {}, clearRemoteTarget: () => {}, selectRemoteSession: () => {}, pendingCountForSession: () => 0,
    }) as never;

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const run = <T,>(fn: () => T) => { h.stateIdx = 0; h.refIdx = 0; h.effects = []; return fn(); };

    // 1. SettingsUsagePanel
    const usageA = run(() => SettingsUsagePanel({ store: baseStore, agentHub: makeAgentHub('ep-a'), subView: 'workstations', onNavigate: () => {} }));
    const usageB = run(() => SettingsUsagePanel({ store: baseStore, agentHub: makeAgentHub('ep-b'), subView: 'workstations', onNavigate: () => {} }));
    expect(findKeyedInsights(usageA)).toBe('ep-a');
    expect(findKeyedInsights(usageB)).toBe('ep-b');

    // 2. AgentHubRemoteCard
    h.states = [];
    const cardA = run(() => AgentHubRemoteCard({ store: baseStore, agentHub: makeAgentHub('ep-a') }));
    const cardB = run(() => AgentHubRemoteCard({ store: baseStore, agentHub: makeAgentHub('ep-b') }));
    expect(findKeyedInsights(cardA, AgentHubInsightsPanel)).toBe('ep-a');
    expect(findKeyedInsights(cardB, AgentHubInsightsPanel)).toBe('ep-b');

    // 3. OsmatSettingsPage (platform-gateway usage tab)
    vi.stubGlobal('document', { body: { nodeType: 1 } });
    const renderSettings = (OsmatSettingsPage as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    h.states = ['usage'];
    const settingsProps = (ep: string) => ({
      isOpen: true, onClose: () => {}, store: baseStore, agentHub: makeAgentHub(ep),
      themeMode: 'light', onThemeModeChange: () => {}, prefs: { notifications: { ntfyEnabled: false } } as never, updateUiPrefs: () => {},
      customMediaObjectUrl: null, onUploadCustomMedia: async () => {}, onClearCustomMedia: async () => {},
    });
    expect(findKeyedInsights(run(() => renderSettings(settingsProps('ep-a'))))).toBe('ep-a');
    expect(findKeyedInsights(run(() => renderSettings(settingsProps('ep-b'))))).toBe('ep-b');
  });
});
