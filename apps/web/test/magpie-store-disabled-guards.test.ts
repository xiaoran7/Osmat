/**
 * Behavioral regression suite for Magpie store action guards (`listMcpTools`,
 * `invokeMcpTool`, `fetchSessionRoute`) and `OsmatRemoteTimeline` route fetch gating.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MagpieMcpCallResult,
  MagpieSessionRouteResponse,
  PersistentChatSession,
  PublicMagpiePluginConfig,
  SessionTreeEntry,
} from '@osmat/protocol';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  callbackIdx: number;
  memoIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return ':r0:';
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      return h ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current
        ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)())
        : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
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
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.callbackIdx++;
      const prev = h.callbacks[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        h.callbacks[idx] = { fn, deps };
      }
      return h.callbacks[idx]!.fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        h.memos[idx] = { value: fn(), deps };
      }
      return h.memos[idx]!.value;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import * as magpieLifecycleClient from '../src/lib/magpieLifecycleClient';
import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import {
  isMagpieModeBlocked,
  useMagpiePluginStore,
  type MagpiePluginStore,
} from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    callbacks: [],
    memos: [],
    effects: [],
    stateIdx: 0,
    refIdx: 0,
    callbackIdx: 0,
    memoIdx: 0,
    effectIdx: 0,
  };
}

function runPendingEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (eff && eff.cleanup === undefined && eff.fn) {
      const fn = eff.fn;
      eff.fn = null as unknown as () => void;
      const cleanup = fn();
      eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
    }
  }
}

function cleanupAllEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (eff?.cleanup) {
      eff.cleanup();
      eff.cleanup = undefined;
    }
  }
}

function renderStore(
  h: HookHarness,
  params: { connectionMode: string; primaryBaseUrl: string; onToast?: (msg: string) => void },
): MagpiePluginStore {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.callbackIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    return useMagpiePluginStore({
      connectionMode: params.connectionMode,
      primaryBaseUrl: params.primaryBaseUrl,
      onToast: params.onToast ?? (() => {}),
    });
  } finally {
    harnessBox.current = null;
  }
}

function renderComponent<P>(component: unknown, props: P, h: HookHarness): ReactNode {
  const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
  h.stateIdx = 0;
  h.refIdx = 0;
  h.callbackIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    const tree = fn(props);
    runPendingEffects(h);
    return tree;
  } finally {
    harnessBox.current = null;
  }
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (isValidElement(node)) {
    out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props.children !== undefined) collectElements(props.children, out);
  }
  return out;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return extractText(props.children);
  }
  return '';
}

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    effectiveBaseUrl: 'https://magpie.example.com',
    baseUrl: 'https://magpie.example.com',
    ...overrides,
  };
}

function makeTimelineStore(connectionMode: OsmatProductStore['connectionMode']): OsmatProductStore {
  const entries: SessionTreeEntry[] = [
    { id: 'u1', parentId: null, timestamp: '2026-12-28T00:01:00Z', kind: 'user', harnessMode: 'auto', content: 'Hello' },
    { id: 'a1', parentId: 'u1', timestamp: '2026-12-28T00:01:05Z', kind: 'assistant', harnessMode: 'auto', content: 'World' },
  ];
  const session: PersistentChatSession = {
    sessionId: 'sess-magpie-1',
    title: 'Magpie Session',
    modelId: 'gpt-5',
    entries,
    activeLeafId: 'a1',
    todos: [],
    createdAt: '2026-12-28T00:01:00Z',
    updatedAt: '2026-12-28T00:01:05Z',
  };
  return {
    activeSession: session,
    connectionMode,
    models: [],
    streamingRun: null,
    activeCompareRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    promptSuggestion: null,
    searchJumpTarget: null,
  } as unknown as OsmatProductStore;
}

function makeMagpiePluginProp(
  config: PublicMagpiePluginConfig,
  fetchSessionRoute: MagpiePluginStore['fetchSessionRoute'],
): MagpiePluginStore {
  return {
    config,
    statusline: null,
    dashboard: null,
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
    listMcpTools: async (server) => ({ ok: true, server, tools: [] }),
    invokeMcpTool: async (server, tool) => ({ ok: true, server, tool, contentText: '' }),
    fetchSessionRoute,
  };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('isMagpieModeBlocked', () => {
  it('blocks browser-local and platform-gateway while allowing server-hub and android-standalone', () => {
    expect(isMagpieModeBlocked('browser-local')).toBe(true);
    expect(isMagpieModeBlocked('platform-gateway')).toBe(true);
    expect(isMagpieModeBlocked('server-hub')).toBe(false);
    expect(isMagpieModeBlocked('android-standalone')).toBe(false);
  });
});

describe('useMagpiePluginStore disabled, unconfigured, and mode-blocked guards', () => {
  const activeHarnesses: HookHarness[] = [];

  afterEach(() => {
    while (activeHarnesses.length > 0) {
      cleanupAllEffects(activeHarnesses.pop()!);
    }
    vi.restoreAllMocks();
  });

  function setupClientSpies(cfg: PublicMagpiePluginConfig) {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected global fetch'));
    vi.spyOn(magpieLifecycleClient, 'fetchMagpiePluginLifecycle').mockResolvedValue({
      ok: true,
      supported: true,
      status: 200,
      lifecycle: {
        id: 'magpie',
        installed: true,
        enabled: cfg.enabled,
        state: cfg.enabled ? 'installed_enabled' : 'installed_disabled',
        legacyDetected: false,
        canMigrateLegacy: false,
      },
    });
    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(cfg);
    vi.spyOn(magpiePluginClient, 'fetchMagpieStatusline').mockResolvedValue(null);
    const listSpy = vi.spyOn(magpiePluginClient, 'listMagpieMcpToolsRemote').mockResolvedValue({
      ok: true,
      server: 'docs',
      tools: [{ name: 'search', description: 'Search docs' }],
    });
    const invokeSpy = vi.spyOn(magpiePluginClient, 'callMagpieMcpRemote').mockResolvedValue({
      ok: true,
      server: 'docs',
      tool: 'search',
      contentText: 'matched',
    } satisfies MagpieMcpCallResult);
    const routeSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieSessionRouteRemote').mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      provider: 'anthropic',
      account: 'acct-primary',
      model: 'claude-sonnet',
      sticky: true,
    } satisfies MagpieSessionRouteResponse);
    return { fetchSpy, listSpy, invokeSpy, routeSpy };
  }

  it('returns safe local fallbacks with zero outbound requests when plugin is disabled', async () => {
    const h = createHarness();
    activeHarnesses.push(h);
    const spies = setupClientSpies(makeConfig({ enabled: false }));

    let store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });
    runPendingEffects(h);
    await flushMicrotasks();
    store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });

    const listRes = await store.listMcpTools('docs');
    const invokeRes = await store.invokeMcpTool('docs', 'search', { q: 'osmat' });
    const routeRes = await store.fetchSessionRoute('sess-1');

    expect(listRes).toEqual({
      ok: false,
      server: 'docs',
      tools: [],
      error: 'Magpie plugin is disabled or unavailable',
    });
    expect(invokeRes).toEqual({
      ok: false,
      server: 'docs',
      tool: 'search',
      contentText: '',
      error: 'Magpie plugin is disabled or unavailable',
    });
    expect(routeRes).toBeNull();
    expect(spies.listSpy).not.toHaveBeenCalled();
    expect(spies.invokeSpy).not.toHaveBeenCalled();
    expect(spies.routeSpy).not.toHaveBeenCalled();
    expect(spies.fetchSpy).not.toHaveBeenCalled();
  });

  it('returns safe local fallbacks with zero outbound requests when effectiveBaseUrl is empty or whitespace', async () => {
    const h = createHarness();
    activeHarnesses.push(h);
    const spies = setupClientSpies(makeConfig({ enabled: true, effectiveBaseUrl: '   ', baseUrl: '' }));

    let store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });
    runPendingEffects(h);
    await flushMicrotasks();
    store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });

    expect(await store.listMcpTools('docs')).toEqual({
      ok: false,
      server: 'docs',
      tools: [],
      error: 'Magpie plugin is disabled or unavailable',
    });
    expect(await store.invokeMcpTool('docs', 'search', { q: 'osmat' })).toEqual({
      ok: false,
      server: 'docs',
      tool: 'search',
      contentText: '',
      error: 'Magpie plugin is disabled or unavailable',
    });
    expect(await store.fetchSessionRoute('sess-1')).toBeNull();
    expect(spies.listSpy).not.toHaveBeenCalled();
    expect(spies.invokeSpy).not.toHaveBeenCalled();
    expect(spies.routeSpy).not.toHaveBeenCalled();
    expect(spies.fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['browser-local', 'platform-gateway'])(
    'blocks outbound calls in %s mode even after previously being active in server-hub',
    async (blockedMode) => {
      const h = createHarness();
      activeHarnesses.push(h);
      const spies = setupClientSpies(makeConfig({ enabled: true, effectiveBaseUrl: 'https://magpie.example.com' }));

      // Start active in server-hub so config is loaded and enabled
      let store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });
      runPendingEffects(h);
      await flushMicrotasks();
      store = renderStore(h, { connectionMode: 'server-hub', primaryBaseUrl: 'https://hub.example.com' });

      // Switch to blocked connectionMode
      store = renderStore(h, { connectionMode: blockedMode, primaryBaseUrl: 'https://hub.example.com' });
      runPendingEffects(h);
      await flushMicrotasks();
      store = renderStore(h, { connectionMode: blockedMode, primaryBaseUrl: 'https://hub.example.com' });

      expect(await store.listMcpTools('docs')).toEqual({
        ok: false,
        server: 'docs',
        tools: [],
        error: 'Magpie plugin is disabled or unavailable',
      });
      expect(await store.invokeMcpTool('docs', 'search', { q: 'osmat' })).toEqual({
        ok: false,
        server: 'docs',
        tool: 'search',
        contentText: '',
        error: 'Magpie plugin is disabled or unavailable',
      });
      expect(await store.fetchSessionRoute('sess-1')).toBeNull();
      expect(spies.listSpy).not.toHaveBeenCalled();
      expect(spies.invokeSpy).not.toHaveBeenCalled();
      expect(spies.routeSpy).not.toHaveBeenCalled();
      expect(spies.fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each(['server-hub', 'android-standalone'])(
    'forwards listMcpTools, invokeMcpTool, and fetchSessionRoute normally when active in %s mode',
    async (allowedMode) => {
      const h = createHarness();
      activeHarnesses.push(h);
      const spies = setupClientSpies(makeConfig({ enabled: true, effectiveBaseUrl: 'https://magpie.example.com' }));

      let store = renderStore(h, { connectionMode: allowedMode, primaryBaseUrl: 'https://hub.example.com' });
      runPendingEffects(h);
      await flushMicrotasks();
      store = renderStore(h, { connectionMode: allowedMode, primaryBaseUrl: 'https://hub.example.com' });

      const listRes = await store.listMcpTools('docs');
      const invokeRes = await store.invokeMcpTool('docs', 'search', { q: 'osmat' });
      const routeRes = await store.fetchSessionRoute('sess-1');

      expect(listRes).toEqual({
        ok: true,
        server: 'docs',
        tools: [{ name: 'search', description: 'Search docs' }],
      });
      expect(invokeRes).toEqual({
        ok: true,
        server: 'docs',
        tool: 'search',
        contentText: 'matched',
      });
      expect(routeRes).toMatchObject({
        ok: true,
        sessionId: 'sess-1',
        provider: 'anthropic',
        account: 'acct-primary',
      });
      expect(spies.listSpy).toHaveBeenCalledTimes(1);
      expect(spies.invokeSpy).toHaveBeenCalledTimes(1);
      expect(spies.routeSpy).toHaveBeenCalledTimes(1);
    },
  );
});

describe('OsmatRemoteTimeline Magpie route gating and stale state cleanup', () => {
  const activeHarnesses: HookHarness[] = [];

  afterEach(() => {
    while (activeHarnesses.length > 0) {
      cleanupAllEffects(activeHarnesses.pop()!);
    }
    vi.restoreAllMocks();
  });

  function hasRouteBadge(tree: ReactNode): boolean {
    const buttons = collectElements(tree).filter((el) => el.type === 'button');
    return buttons.some((btn) => extractText(btn).includes('Magpie 路由：'));
  }

  it('skips fetchSessionRoute when disabled, unconfigured, or mode-blocked', async () => {
    const scenarios: Array<{
      label: string;
      connectionMode: OsmatProductStore['connectionMode'];
      config: PublicMagpiePluginConfig;
    }> = [
      { label: 'disabled', connectionMode: 'server-hub', config: makeConfig({ enabled: false }) },
      { label: 'empty effectiveBaseUrl', connectionMode: 'server-hub', config: makeConfig({ enabled: true, effectiveBaseUrl: '' }) },
      { label: 'platform-gateway', connectionMode: 'platform-gateway', config: makeConfig({ enabled: true }) },
      { label: 'browser-local', connectionMode: 'browser-local', config: makeConfig({ enabled: true }) },
    ];

    for (const s of scenarios) {
      const h = createHarness();
      activeHarnesses.push(h);
      const fetchSessionRoute = vi.fn(async () => ({
        ok: true,
        sessionId: 'sess-magpie-1',
        provider: 'anthropic',
        account: 'acct-a',
      }));
      const tree = renderComponent(
        OsmatRemoteTimeline,
        {
          store: makeTimelineStore(s.connectionMode),
          magpiePlugin: makeMagpiePluginProp(s.config, fetchSessionRoute),
          isMobile: false,
        },
        h,
      );
      await flushMicrotasks();
      expect(fetchSessionRoute, `scenario ${s.label} should not fetch route`).not.toHaveBeenCalled();
      expect(hasRouteBadge(tree), `scenario ${s.label} should not render route badge`).toBe(false);
    }
  });

  it('clears stale sessionRoute when effectiveBaseUrl clears or connectionMode becomes blocked', async () => {
    const h = createHarness();
    activeHarnesses.push(h);
    const fetchSessionRoute = vi.fn(async (sessionId: string): Promise<MagpieSessionRouteResponse> => ({
      ok: true,
      sessionId,
      provider: 'anthropic',
      account: 'acct-primary',
      model: 'claude-sonnet',
      sticky: true,
    }));

    const activeConfig = makeConfig({ enabled: true, effectiveBaseUrl: 'https://magpie.example.com' });
    const activePlugin = makeMagpiePluginProp(activeConfig, fetchSessionRoute);

    // 1. Initial active render fetches route
    renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    await flushMicrotasks();
    expect(fetchSessionRoute).toHaveBeenCalledTimes(1);
    expect(fetchSessionRoute).toHaveBeenCalledWith('sess-magpie-1');

    // 2. Re-render displays fetched route badge
    const withRouteTree = renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    expect(hasRouteBadge(withRouteTree)).toBe(true);
    expect(extractText(withRouteTree)).toContain('acct-primary');

    // 3. Clearing effectiveBaseUrl clears sessionRoute and triggers no new fetch
    const unconfiguredPlugin = makeMagpiePluginProp(
      makeConfig({ enabled: true, effectiveBaseUrl: '' }),
      fetchSessionRoute,
    );
    renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: unconfiguredPlugin, isMobile: false },
      h,
    );
    await flushMicrotasks();
    const afterClearTree = renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: unconfiguredPlugin, isMobile: false },
      h,
    );
    expect(hasRouteBadge(afterClearTree)).toBe(false);
    expect(fetchSessionRoute).toHaveBeenCalledTimes(1);

    // 4. Re-enabling effectiveBaseUrl re-fetches route
    renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    await flushMicrotasks();
    const restoredTree = renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('server-hub'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    expect(fetchSessionRoute).toHaveBeenCalledTimes(2);
    expect(hasRouteBadge(restoredTree)).toBe(true);

    // 5. Switching connectionMode to platform-gateway immediately clears stale route with no fetch
    renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('platform-gateway'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    await flushMicrotasks();
    const blockedTree = renderComponent(
      OsmatRemoteTimeline,
      { store: makeTimelineStore('platform-gateway'), magpiePlugin: activePlugin, isMobile: false },
      h,
    );
    expect(hasRouteBadge(blockedTree)).toBe(false);
    expect(fetchSessionRoute).toHaveBeenCalledTimes(2);
  });
});
