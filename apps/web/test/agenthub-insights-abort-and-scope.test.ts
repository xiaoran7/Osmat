/**
 * Regression Suite for AgentHub Insights Ref-Counted Abort Fencing,
 * Cross-Scope Plugin Cache Invalidation, Full-ID Runner Labels, and Sliced Chart Alignment.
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
    useId: () => 'abort-test-id',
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
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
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
  getCachedUsageSummary,
  getCachedUsageSummaryMeta,
  invalidateRemotePluginsCache,
} from '../src/lib/agenthubInsightsCache';
import { AgentHubInsightsPanel } from '../src/components/AgentHubInsightsPanel';
import { InsightsActivityHeatmap } from '../src/components/AgentHubInsightsCharts';
import {
  fetchRemotePlugins,
  fetchRemoteRunnerCapabilities,
  fetchRemoteRunnerUsage,
  fetchRemoteUsageSummary,
  type RemotePluginsResponse,
  type RemoteRunnerInfo,
  type RemoteRunnerUsageResponse,
  type RemoteUsageDigest,
  type RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';

function makeDigest(tokens: number, overrides: Partial<RemoteUsageDigest> = {}): RemoteUsageDigest {
  return {
    calls: 5,
    sessions: 2,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 100,
    cache_write: 0,
    tokens,
    cost: 0.25,
    errors: 0,
    floor_out: 300,
    floor_ms: 1000,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
    ...overrides,
  };
}

const makeSummary = (tokens: number, overrides?: Partial<RemoteUsageDigest>): RemoteUsageSummaryResponse => ({
  period: '7d',
  runners: [{ runner: 'runner-a', device_name: 'Workstation-A', online: true, usage: makeDigest(tokens, overrides) }],
  aggregate: makeDigest(tokens, overrides),
});

const makeRunnerUsage = (runner: string, tokens: number): RemoteRunnerUsageResponse => ({
  runner,
  period: '7d',
  usage: makeDigest(tokens),
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function makeAbortableFetch() {
  const calls: Array<{
    url: string;
    signal?: AbortSignal;
    resolve: (res: Response) => void;
    reject: (err: unknown) => void;
  }> = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      calls.push({
        url,
        signal,
        resolve: (res) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
  });
  return { fetchMock, calls };
}

afterEach(() => {
  harnessBox.current = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearAgentHubInsightsCache();
});

describe('AgentHub Insights cache superseded fencing & ref-counted abort coalescing', () => {
  it('returns explicit superseded result on generation loss and after clearAgentHubInsightsCache', async () => {
    let resolveSlow!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('force=1')) return Promise.resolve(jsonResponse(makeSummary(9000)));
      return new Promise<Response>((res) => { resolveSlow = res; });
    }));

    const slowPromise = fetchCachedUsageSummary('7d', false);
    const fastRes = await fetchCachedUsageSummary('7d', true);
    expect(fastRes.ok).toBe(true);
    expect(fastRes.fresh).toBe(true);

    resolveSlow(jsonResponse(makeSummary(100)));
    const slowRes = await slowPromise;
    expect(slowRes).toEqual({
      ok: false,
      status: 0,
      data: null,
      fresh: false,
      superseded: true,
      errorCode: 'SUPERSEDED',
    });
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(9000);

    // Pre-clear request with abort-aware fetch is aborted and resolves superseded
    const { fetchMock, calls } = makeAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);
    const preClearPromise = fetchCachedUsageSummary('30d', true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(false);

    clearAgentHubInsightsCache();
    expect(calls[0]!.signal?.aborted).toBe(true);
    const preClearRes = await preClearPromise;
    expect(preClearRes).toEqual({
      ok: false,
      status: 0,
      data: null,
      fresh: false,
      superseded: true,
      errorCode: 'SUPERSEDED',
    });
    expect(getCachedUsageSummaryMeta('30d')).toBeNull();
  });

  it('forwards AbortSignal across all four remote insights fetchers', async () => {
    const { fetchMock } = makeAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);

    const controllers = [new AbortController(), new AbortController(), new AbortController(), new AbortController()];
    const promises = [
      fetchRemoteUsageSummary('7d', false, controllers[0]!.signal),
      fetchRemoteRunnerUsage('runner-a', '7d', false, controllers[1]!.signal),
      fetchRemoteRunnerCapabilities('runner-a', false, controllers[2]!.signal),
      fetchRemotePlugins('runner-a', false, controllers[3]!.signal),
    ];
    for (const c of controllers) c.abort();

    for (const p of promises) {
      await expect(p).rejects.toThrow();
    }
  });

  it('keeps coalesced upstream alive when 1 of 2 subscribers aborts and aborts upstream when last subscriber aborts', async () => {
    const { fetchMock, calls } = makeAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = fetchCachedUsageSummary('7d', false, c1.signal);
    const p2 = fetchCachedUsageSummary('7d', false, c2.signal);
    expect(calls).toHaveLength(1);

    // Abort first caller: detaches immediately without aborting shared upstream
    c1.abort();
    const r1 = await p1;
    expect(r1).toEqual({
      ok: false,
      status: 0,
      data: null,
      fresh: false,
      aborted: true,
      errorCode: 'ABORTED',
    });
    expect(calls[0]!.signal?.aborted).toBe(false);

    // Upstream completes for remaining second caller
    calls[0]!.resolve(jsonResponse(makeSummary(4500)));
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    expect(r2.fresh).toBe(true);
    expect(r2.data?.aggregate.tokens).toBe(4500);

    // Now start a new coalesced pair and abort both -> upstream aborts when count hits 0
    const c3 = new AbortController();
    const c4 = new AbortController();
    const p3 = fetchCachedRunnerUsage('runner-a', '7d', false, c3.signal);
    const p4 = fetchCachedRunnerUsage('runner-a', '7d', false, c4.signal);
    expect(calls).toHaveLength(2);

    c3.abort();
    expect(await p3).toMatchObject({ ok: false, aborted: true, errorCode: 'ABORTED' });
    expect(calls[1]!.signal?.aborted).toBe(false);

    c4.abort();
    expect(await p4).toMatchObject({ ok: false, aborted: true, errorCode: 'ABORTED' });
    expect(calls[1]!.signal?.aborted).toBe(true);

    // Pre-aborted caller returns aborted without issuing fetch
    const preAborted = new AbortController();
    preAborted.abort();
    const r5 = await fetchCachedRunnerCapabilities('runner-a', false, preAborted.signal);
    expect(r5).toMatchObject({ ok: false, aborted: true, errorCode: 'ABORTED' });
    expect(calls).toHaveLength(2);
  });

  it('invalidates both __all__ and per-runner plugin caches, aborts in-flight plugin fetches, and blocks late commits', async () => {
    let resolveLateRunner!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/usage/summary')) return Promise.resolve(jsonResponse(makeSummary(1234)));
      if (url.includes('runner=runner-late')) {
        return new Promise<Response>((res) => { resolveLateRunner = res; });
      }
      if (url.includes('runner=runner-inflight')) {
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (url.includes('runner=runner-a')) {
        return Promise.resolve(jsonResponse({ plugins: [{ id: 'p1', name: 'P1', enabled: true }] }));
      }
      return Promise.resolve(jsonResponse({ plugins: [{ id: 'p-all', name: 'PAll', enabled: true }] }));
    }));

    await fetchCachedUsageSummary('7d', false);
    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);
    const inFlightAborted = fetchCachedRemotePlugins('runner-inflight', false);
    const lateIgnoringAbort = fetchCachedRemotePlugins('runner-late', false);

    expect(getCachedRemotePlugins(undefined)?.plugins?.[0]?.id).toBe('p-all');
    expect(getCachedRemotePlugins('runner-a')?.plugins?.[0]?.id).toBe('p1');

    invalidateRemotePluginsCache();

    // All plugin scopes cleared while usage summary stays intact
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePluginsMeta('runner-a')).toBeNull();
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(1234);

    // In-flight plugin request aborted & resolves superseded
    expect(await inFlightAborted).toMatchObject({ ok: false, data: null, superseded: true, errorCode: 'SUPERSEDED' });

    // Late response that ignored abort is still blocked by advanced generation
    resolveLateRunner(jsonResponse({ plugins: [{ id: 'stale', name: 'Stale', enabled: false }] }));
    expect(await lateIgnoringAbort).toMatchObject({ ok: false, data: null, superseded: true, errorCode: 'SUPERSEDED' });
    expect(getCachedRemotePluginsMeta('runner-late')).toBeNull();
  });
});

describe('AgentHubInsightsPanel abort lifecycle, plugin scope invalidation, runner labels & sliced charts', () => {
  const collidingRunners: RemoteRunnerInfo[] = [
    {
      id: 'runner-alpha-shared1', deviceName: 'Workstation-A', online: true, hostGeneration: 'g1',
      universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [],
    },
    {
      id: 'runner-beta-shared1', deviceName: 'Workstation-A', online: false, hostGeneration: 'g2',
      universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [],
    },
  ];

  it('aborts prior fetches on scope switch and unmount without setting errorMsg or fabricating lastFetchedAt', async () => {
    const { fetchMock, calls } = makeAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const renderAndRun = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      AgentHubInsightsPanel({ runners: collidingRunners, onToast: () => {} });
      for (const c of h.cleanups.splice(0)) c();
      for (const fx of h.effects) { const c = fx(); if (typeof c === 'function') h.cleanups.push(c); }
    };

    // Initial mount loads 'all' summary
    renderAndRun();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(false);

    // Switch scope to runner-alpha-shared1 -> aborts first fetch
    h.states[2] = 'runner-alpha-shared1';
    renderAndRun();
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal?.aborted).toBe(false);

    // Unmount -> aborts second fetch
    for (const c of h.cleanups.splice(0)) c();
    expect(calls[1]!.signal?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 0));

    // Zero misattributed errors and no fabricated lastFetchedAt
    expect(h.states[6]).toBe('');
    expect(h.states[12]).toBeNull();
  });

  it('invalidates sibling plugin scopes after toggle and sync so switching scope fetches fresh state', async () => {
    let enabledState = true;
    const fetchedPluginUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/toggle')) {
        enabledState = !enabledState;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url.includes('/plugins/action')) {
        enabledState = true;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url.includes('/remote/plugins')) {
        fetchedPluginUrls.push(url);
        const payload: RemotePluginsResponse = {
          plugins: [{ id: 'plug-1', name: 'Plugin One', enabled: enabledState }],
        };
        return Promise.resolve(jsonResponse(payload));
      }
      return Promise.resolve(jsonResponse(makeSummary(100)));
    }));

    // Warm both '__all__' and per-runner plugin caches with enabled=true
    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-alpha-shared1', false);
    fetchedPluginUrls.length = 0;

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners: collidingRunners, onToast: () => {} });
    };
    render();
    h.states[0] = 'plugins';
    h.states[2] = 'runner-alpha-shared1';
    h.states[10] = [{ id: 'plug-1', name: 'Plugin One', enabled: true }];
    const tree = render();

    const findButtons = (node: unknown, acc: Array<{ text: string; onClick?: () => unknown }> = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const child of node) findButtons(child, acc);
        return acc;
      }
      const el = node as { type?: unknown; props?: { children?: unknown; onClick?: () => unknown } };
      if (el.type === 'button') {
        acc.push({ text: renderToStaticMarkup(el as never), onClick: el.props?.onClick });
      }
      if (el.props?.children) findButtons(el.props.children, acc);
      return acc;
    };

    const buttons = findButtons(tree);
    const toggleBtn = buttons.find((b) => b.text.includes('停用'));
    const syncBtn = buttons.find((b) => b.text.includes('同步工作站插件'));
    expect(toggleBtn?.onClick).toBeTypeOf('function');
    expect(syncBtn?.onClick).toBeTypeOf('function');

    // Toggle plugin on runner-alpha-shared1 -> '__all__' cache must be invalidated too
    toggleBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePlugins('runner-alpha-shared1')?.plugins?.[0]?.enabled).toBe(false);

    // Switching to '__all__' fetches fresh enabled=false state instead of stale 60s cache
    const allAfterToggle = await fetchCachedRemotePlugins(undefined, false);
    expect(allAfterToggle.data?.plugins?.[0]?.enabled).toBe(false);

    // Sync runner plugins -> both scopes invalidated and refreshed
    syncBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePlugins('runner-alpha-shared1')?.plugins?.[0]?.enabled).toBe(true);
    expect(fetchedPluginUrls.some((u) => u.includes('runner=runner-alpha-shared1&force=1'))).toBe(true);
  });

  it('escalates colliding 6-char runner suffixes to full IDs in selector, capability banner, and per-runner summary', async () => {
    const collidingSummary: RemoteUsageSummaryResponse = {
      period: '7d',
      runners: [
        { runner: 'runner-alpha-shared1', device_name: 'Workstation-A', online: true, usage: makeDigest(2000) },
        { runner: 'runner-beta-shared1', device_name: 'Workstation-A', online: false, usage: makeDigest(1000) },
      ],
      aggregate: makeDigest(3000),
    };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(collidingSummary))));
    await fetchCachedUsageSummary('7d', false);

    const html = renderToStaticMarkup(createElement(AgentHubInsightsPanel, { runners: collidingRunners, onToast: () => {} }));
    expect(html).toContain('Workstation-A (runner-alpha-shared1) (在线)');
    expect(html).toContain('Workstation-A (runner-beta-shared1) (离线)');
    expect(html).toContain('<span>Workstation-A (runner-alpha-shared1)</span>');
    expect(html).toContain('<span>Workstation-A (runner-beta-shared1)</span>');
    expect(html).not.toContain('Workstation-A (hared1)');

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners: collidingRunners, onToast: () => {} });
    };
    render();
    h.states[0] = 'capabilities';
    const capHtml = renderToStaticMarkup(render());
    expect(capHtml).toContain('默认工作站：Workstation-A (runner-alpha-shared1)');
  });

  it('scales trend bars and heatmap cells from visible 28-bucket and 90-day slices and renders days.length in heatmap title', async () => {
    // 32 series points: off-screen index 0 has cost=1000, visible tail (last 28) peaks at cost=10
    const series = Array.from({ length: 32 }, (_, i) => ({
      t: Date.UTC(2026, 11, 20, i % 24, 0, 0) + Math.floor(i / 24) * 86400_000,
      calls: 2,
      input: 500,
      output: 200,
      cache_read: 0,
      cache_write: 0,
      tokens: 700,
      cost: i === 0 ? 1000 : i === 31 ? 10 : 1,
      errors: 0,
      floor_out: 200,
      floor_ms: 1000,
    }));
    // 95 heat days: off-screen index 0 has tokens=1_000_000, visible tail (last 90) peaks at tokens=1000
    const heat = Array.from({ length: 95 }, (_, i) => ({
      date: `2026-${String(Math.floor(i / 28) + 9).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      calls: 1,
      tokens: i === 0 ? 1_000_000 : i === 94 ? 1000 : 100,
      cost: 0.1,
      errors: 0,
    }));

    const summary = makeSummary(5000, { series, heat });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(summary))));
    await fetchCachedUsageSummary('7d', false);

    const html = renderToStaticMarkup(createElement(AgentHubInsightsPanel, { runners: collidingRunners, onToast: () => {} }));

    // Trend peak bar in visible 28-bucket slice reaches 100% height (not crushed to 6% by index 0 spike)
    expect(html).toContain('height:100%');
    // Heatmap peak cell in visible 90-day slice reaches 92% mix (not crushed to 34% by index 0 spike)
    expect(html).toContain('92%');
    // Heatmap title displays visible days.length (90), not unsliced heat.length (95)
    expect(html).toContain('90 天');
    expect(html).not.toContain('95 天');

    // Direct InsightsActivityHeatmap check with 95 days also prints 90
    const directHeatHtml = renderToStaticMarkup(
      createElement(InsightsActivityHeatmap, { heat, heatMaxTokens: 1000, resetKey: '7d:all' }),
    );
    expect(directHeatHtml).toContain('90 天');
    expect(directHeatHtml).not.toContain('95 天');
  });
});
