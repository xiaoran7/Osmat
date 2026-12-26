/**
 * Regression Suite for AgentHub Insights Plugin Mutation Scope & Live Ref Reload Guards.
 * Verifies runner-scoped plugin cache invalidation and live mount/tab/scope ref guards
 * across mid-mutation tab switches, workstation switches, unmounts, and same-scope refreshes.
 * Author: Tanner
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cleanup?: () => void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effectRecords: EffectRecord[];
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'plugin-mutation-scope-test-id',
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
      const idx = h.effectIdx++;
      const prev = h.effectRecords[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effectRecords[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
  };
});

import {
  clearAgentHubInsightsCache,
  fetchCachedRemotePlugins,
  getCachedRemotePlugins,
  getCachedRemotePluginsMeta,
  invalidateRemotePluginsCache,
} from '../src/lib/agenthubInsightsCache';
import { AgentHubInsightsPanel } from '../src/components/AgentHubInsightsPanel';
import type {
  RemoteCapabilitiesResponse,
  RemotePluginItem,
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteRunnerUsageResponse,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';

const runners: RemoteRunnerInfo[] = [
  {
    id: 'runner-a', deviceName: 'Workstation-A', online: true, hostGeneration: 'g1',
    universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
    remoteFsSupported: true, candidates: [],
  },
  {
    id: 'runner-b', deviceName: 'Workstation-B', online: true, hostGeneration: 'g2',
    universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
    remoteFsSupported: true, candidates: [],
  },
];

function makeDigest(tokens: number): RemoteUsageDigest {
  return {
    calls: 8,
    sessions: 3,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 120,
    cache_write: 0,
    tokens,
    cost: 0.42,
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
  runners: [{ runner: 'runner-a', device_name: 'Workstation-A', online: true, usage: makeDigest(tokens) }],
  aggregate: makeDigest(tokens),
});

const makeRunnerUsage = (runner: string, tokens: number): RemoteRunnerUsageResponse => ({
  runner,
  period: '7d',
  usage: makeDigest(tokens),
});

const makeCaps = (runner: string): RemoteCapabilitiesResponse => ({
  runner,
  device_name: runner === 'runner-a' ? 'Workstation-A' : 'Workstation-B',
  online: true,
  capabilities: {
    total_mcp_servers: 1,
    total_skills: 2,
    total_hooks: 0,
    mcp_servers: [],
    skills: [],
    hooks: [],
  },
  agents: [],
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface DeferredCall {
  url: string;
  signal?: AbortSignal;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

function createDeferred(): { promise: Promise<Response>; resolve: (r: Response) => void; reject: (e: unknown) => void } {
  let resolve!: (r: Response) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAbortableCall(url: string, signal?: AbortSignal): { promise: Promise<Response>; call: DeferredCall } {
  let resolve!: (res: Response) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    const onAbort = () => rej(new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    resolve = (r) => {
      signal?.removeEventListener('abort', onAbort);
      res(r);
    };
    reject = (e) => {
      signal?.removeEventListener('abort', onAbort);
      rej(e);
    };
  });
  return { promise, call: { url, signal, resolve, reject } };
}

function findButtons(node: unknown, acc: Array<{ text: string; onClick?: () => unknown }> = []) {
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
}

function createPanelDriver(onToast: (msg: string) => void = () => {}) {
  const h: HookHarness = {
    states: [],
    refs: [],
    effectRecords: [],
    pendingEffects: [],
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
  };
  harnessBox.current = h;

  const render = () => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.effectIdx = 0;
    h.pendingEffects = [];
    const tree = AgentHubInsightsPanel({ runners, onToast });
    for (const fx of h.pendingEffects.splice(0)) {
      h.effectRecords[fx.idx]?.cleanup?.();
      const cleanup = fx.fn();
      h.effectRecords[fx.idx] = { deps: fx.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    return tree;
  };

  const unmount = () => {
    for (const rec of h.effectRecords) {
      rec?.cleanup?.();
      if (rec) rec.cleanup = undefined;
    }
  };

  return { h, render, unmount };
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  harnessBox.current = null;
  vi.unstubAllGlobals();
  clearAgentHubInsightsCache();
});

describe('invalidateRemotePluginsCache runner scoping', () => {
  it('invalidates only target runner and __all__ caches/in-flight requests while preserving sibling runners', async () => {
    const inFlightA = createDeferred();
    const inFlightB = createDeferred();
    const abortedUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      init?.signal?.addEventListener('abort', () => abortedUrls.push(url), { once: true });
      if (url.includes('runner=runner-a') && url.includes('force=1')) return inFlightA.promise;
      if (url.includes('runner=runner-b') && url.includes('force=1')) return inFlightB.promise;
      if (url.includes('runner=runner-a')) {
        return Promise.resolve(jsonResponse({ plugins: [{ id: 'pa', name: 'Plugin A', runner_id: 'runner-a', enabled: true }] }));
      }
      if (url.includes('runner=runner-b')) {
        return Promise.resolve(jsonResponse({ plugins: [{ id: 'pb', name: 'Plugin B', runner_id: 'runner-b', enabled: true }] }));
      }
      return Promise.resolve(jsonResponse({ plugins: [{ id: 'pall', name: 'Plugin All', enabled: true }] }));
    }));

    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);
    await fetchCachedRemotePlugins('runner-b', false);

    const pendingA = fetchCachedRemotePlugins('runner-a', true);
    const pendingB = fetchCachedRemotePlugins('runner-b', true);

    invalidateRemotePluginsCache('runner-a');

    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePluginsMeta('runner-a')).toBeNull();
    expect(getCachedRemotePlugins('runner-b')?.plugins?.[0]?.id).toBe('pb');
    expect(abortedUrls.some((u) => u.includes('runner=runner-a'))).toBe(true);
    expect(abortedUrls.some((u) => u.includes('runner=runner-b'))).toBe(false);

    inFlightA.resolve(jsonResponse({ plugins: [{ id: 'pa-stale', name: 'Stale A', enabled: false }] }));
    inFlightB.resolve(jsonResponse({ plugins: [{ id: 'pb-fresh', name: 'Fresh B', runner_id: 'runner-b', enabled: true }] }));

    expect(await pendingA).toMatchObject({ ok: false, superseded: true, errorCode: 'SUPERSEDED' });
    const resB = await pendingB;
    expect(resB.ok).toBe(true);
    expect(resB.data?.plugins?.[0]?.id).toBe('pb-fresh');
    expect(getCachedRemotePlugins('runner-b')?.plugins?.[0]?.id).toBe('pb-fresh');
  });
});

describe('AgentHubInsightsPanel plugin mutation live-ref guards', () => {
  it('does not abort active usage fetch or wipe usageDigest, summaryRunners, caps, or lastFetchedAt when switching plugins -> usage mid-mutation', async () => {
    const toggleRpc = createDeferred();
    const usageCalls: DeferredCall[] = [];
    const postMutationPluginFetches: string[] = [];
    let toggleResolved = false;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/toggle')) return toggleRpc.promise;
      if (url.includes('/usage/summary')) return Promise.resolve(jsonResponse(makeSummary(4200)));
      if (url.includes('/runners/runner-a/usage')) {
        const { promise, call } = makeAbortableCall(url, init?.signal ?? undefined);
        usageCalls.push(call);
        return promise;
      }
      if (url.includes('/remote/plugins')) {
        if (toggleResolved) postMutationPluginFetches.push(url);
        const payload: RemotePluginsResponse = {
          plugins: [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }],
        };
        return Promise.resolve(jsonResponse(payload));
      }
      return Promise.resolve(jsonResponse(makeSummary(4200)));
    }));

    // Warm caches for __all__, runner-a, and runner-b
    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);
    await fetchCachedRemotePlugins('runner-b', false);

    const toasts: string[] = [];
    const { h, render } = createPanelDriver((msg) => toasts.push(msg));
    render();
    await flushMicrotasks();

    // Enter plugins tab on runner-a
    h.states[0] = 'plugins';
    h.states[2] = 'runner-a';
    h.states[9] = makeCaps('runner-a');
    h.states[10] = [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }] satisfies RemotePluginItem[];
    const tree = render();
    const toggleBtn = findButtons(tree).find((b) => b.text.includes('停用'));
    expect(toggleBtn?.onClick).toBeTypeOf('function');

    // Start plugin toggle on runner-a
    const togglePromise = toggleBtn!.onClick!();

    // Switch to usage tab mid-mutation (uncached runner-a usage fetch is now in flight)
    h.states[0] = 'usage';
    render();

    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0]!.signal?.aborted).toBe(false);

    // Populate active tab state (as if hydrated/loaded) before toggle RPC resolves
    h.states[7] = makeDigest(4200);
    h.states[8] = makeSummary(4200).runners;
    h.states[9] = makeCaps('runner-a');
    h.states[12] = 1_700_000_000_000;

    // Resolve toggle RPC while user is viewing usage tab
    toggleResolved = true;
    toggleRpc.resolve(jsonResponse({ ok: true }));
    await togglePromise;
    await flushMicrotasks();

    // Usage fetch was NOT aborted and active state was NOT wiped
    expect(usageCalls[0]!.signal?.aborted).toBe(false);
    expect(postMutationPluginFetches).toHaveLength(0);
    expect(h.states[7]).toEqual(makeDigest(4200));
    expect(h.states[8]).toEqual(makeSummary(4200).runners);
    expect(h.states[9]).toEqual(makeCaps('runner-a'));
    expect(h.states[12]).toBe(1_700_000_000_000);
    expect(h.states[11]).toBeNull();
    expect(toasts).toHaveLength(1);

    // Scoped invalidation cleared runner-a and __all__ but preserved runner-b
    expect(getCachedRemotePluginsMeta('runner-a')).toBeNull();
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePluginsMeta('runner-b')).not.toBeNull();

    // In-flight usage fetch can still complete cleanly
    usageCalls[0]!.resolve(jsonResponse(makeRunnerUsage('runner-a', 9100)));
    await flushMicrotasks();
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(9100);
    expect(h.states[6]).toBe('');
  });

  it('does not abort runner-b plugin fetch or overwrite runner-b plugins when switching runner-a -> runner-b mid-sync', async () => {
    const syncRpc = createDeferred();
    const runnerBCalls: DeferredCall[] = [];
    const runnerAFetchesAfterSync: string[] = [];
    let syncResolved = false;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/plugins/action')) return syncRpc.promise;
      if (url.includes('runner=runner-b')) {
        const { promise, call } = makeAbortableCall(url, init?.signal ?? undefined);
        runnerBCalls.push(call);
        return promise;
      }
      if (url.includes('runner=runner-a')) {
        if (syncResolved) runnerAFetchesAfterSync.push(url);
        return Promise.resolve(jsonResponse({
          plugins: [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }],
        }));
      }
      if (url.includes('/remote/plugins')) {
        return Promise.resolve(jsonResponse({
          plugins: [{ id: 'plug-all', name: 'Plugin All', enabled: true }],
        }));
      }
      return Promise.resolve(jsonResponse(makeSummary(100)));
    }));

    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);

    const { h, render } = createPanelDriver();
    render();
    await flushMicrotasks();

    // Open plugins tab on runner-a
    h.states[0] = 'plugins';
    h.states[2] = 'runner-a';
    h.states[10] = [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }];
    const tree = render();
    const syncBtn = findButtons(tree).find((b) => b.text.includes('同步工作站插件'));
    expect(syncBtn?.onClick).toBeTypeOf('function');

    // Start sync on runner-a
    const syncPromise = syncBtn!.onClick!();

    // Switch scope to runner-b while sync is in flight
    h.states[2] = 'runner-b';
    render();
    expect(runnerBCalls).toHaveLength(1);
    expect(runnerBCalls[0]!.signal?.aborted).toBe(false);

    // Resolve runner-a sync mid-flight
    syncResolved = true;
    syncRpc.resolve(jsonResponse({ ok: true }));
    await syncPromise;
    await flushMicrotasks();

    // runner-b fetch was NOT aborted, no stale runner-a reload was issued
    expect(runnerBCalls[0]!.signal?.aborted).toBe(false);
    expect(runnerAFetchesAfterSync).toHaveLength(0);
    expect(getCachedRemotePluginsMeta('runner-a')).toBeNull();
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();

    // runner-b fetch resolves and populates runner-b's plugins cleanly
    runnerBCalls[0]!.resolve(jsonResponse({
      plugins: [{ id: 'plug-b', name: 'Plugin B', runner_id: 'runner-b', enabled: true }],
    }));
    await flushMicrotasks();
    expect((h.states[10] as RemotePluginItem[]).map((p) => p.id)).toEqual(['plug-b']);
    expect(h.states[6]).toBe('');
  });

  it('sends 0 post-close requests and zero error attribution when unmounted mid-mutation, and survives StrictMode double-effect', async () => {
    const toggleRpc = createDeferred();
    const postCloseUrls: string[] = [];
    let closed = false;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (closed) postCloseUrls.push(url);
      if (url.includes('/toggle')) return toggleRpc.promise;
      if (url.includes('/remote/plugins')) {
        return Promise.resolve(jsonResponse({
          plugins: [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }],
        }));
      }
      return Promise.resolve(jsonResponse(makeSummary(100)));
    }));

    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);

    const toasts: string[] = [];
    const { h, render, unmount } = createPanelDriver((msg) => toasts.push(msg));
    render();
    await flushMicrotasks();

    // Simulate React StrictMode mount -> cleanup -> remount on mount/unmount effect
    for (const rec of h.effectRecords) {
      if (rec?.deps?.length === 0) {
        rec.cleanup?.();
      }
    }
    // Re-invoke mount effect as StrictMode does
    h.effectRecords = [];
    h.states[0] = 'plugins';
    h.states[2] = 'runner-a';
    h.states[10] = [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }];
    const tree = render();
    const toggleBtn = findButtons(tree).find((b) => b.text.includes('停用'));
    expect(toggleBtn?.onClick).toBeTypeOf('function');

    // Start toggle then unmount drawer mid-mutation
    const togglePromise = toggleBtn!.onClick!();
    closed = true;
    unmount();

    toggleRpc.resolve(jsonResponse({ ok: true }));
    await togglePromise;
    await flushMicrotasks();

    expect(postCloseUrls).toHaveLength(0);
    expect(toasts).toHaveLength(0);
    expect(h.states[6]).toBe('');
    expect(getCachedRemotePluginsMeta('runner-a')).toBeNull();
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
  });

  it('invalidates runner and __all__ caches and refreshes immediately when staying on the same runner and plugins tab', async () => {
    let enabled = true;
    const fetchedPluginUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/toggle')) {
        enabled = !enabled;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url.includes('/remote/plugins')) {
        fetchedPluginUrls.push(url);
        if (url.includes('runner=runner-b')) {
          return Promise.resolve(jsonResponse({
            plugins: [{ id: 'plug-b', name: 'Plugin B', runner_id: 'runner-b', enabled: true }],
          }));
        }
        return Promise.resolve(jsonResponse({
          plugins: [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled }],
        }));
      }
      return Promise.resolve(jsonResponse(makeSummary(100)));
    }));

    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-a', false);
    await fetchCachedRemotePlugins('runner-b', false);
    fetchedPluginUrls.length = 0;

    const toasts: string[] = [];
    const { h, render } = createPanelDriver((msg) => toasts.push(msg));
    render();
    await flushMicrotasks();

    h.states[0] = 'plugins';
    h.states[2] = 'runner-a';
    h.states[10] = [{ id: 'plug-a', name: 'Plugin A', runner_id: 'runner-a', enabled: true }];
    const tree = render();
    const toggleBtn = findButtons(tree).find((b) => b.text.includes('停用'));
    expect(toggleBtn?.onClick).toBeTypeOf('function');

    await toggleBtn!.onClick!();
    await flushMicrotasks();

    expect(fetchedPluginUrls.some((u) => u.includes('runner=runner-a') && u.includes('force=1'))).toBe(true);
    expect(getCachedRemotePluginsMeta(undefined)).toBeNull();
    expect(getCachedRemotePlugins('runner-a')?.plugins?.[0]?.enabled).toBe(false);
    expect(getCachedRemotePlugins('runner-b')?.plugins?.[0]?.id).toBe('plug-b');
    expect((h.states[10] as RemotePluginItem[])[0]?.enabled).toBe(false);
    expect(h.states[11]).toBeNull();
    expect(toasts).toHaveLength(1);
  });
});
