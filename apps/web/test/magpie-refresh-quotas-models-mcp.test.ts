/**
 * Behavioral regression suite for Magpie manual forceRefresh, null-dashboard quota hydration,
 * honest gateway models catalog (with retry and zero store.models fallback), and MCP probe
 * AbortController + monotonic sequence guards.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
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
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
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
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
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
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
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
import {
  DEFAULT_MAGPIE_PUBLIC_CONFIG,
  fetchMagpieDashboard,
  fetchMagpieModelsRemote,
  fetchMagpieModelsResultRemote,
} from '../src/lib/magpiePluginClient';
import { MagpieMcpServerList } from '../src/components/MagpieMcpServerList';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { useMagpiePluginStore, type MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createDeferred<T>() {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
}

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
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
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    out.push(el);
    if (el.type === MagpieMcpServerList) {
      collectElements(MagpieMcpServerList(el.props as Parameters<typeof MagpieMcpServerList>[0]), out);
    }
    if (el.props?.children !== undefined) {
      collectElements(el.props.children, out);
    }
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in node) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    if (el.type === MagpieMcpServerList) {
      return textContent(MagpieMcpServerList(el.props as Parameters<typeof MagpieMcpServerList>[0]));
    }
    return textContent(el.props?.children);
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
    enabledMcpServers: ['web-search', 'vision'],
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
    usage: null,
    recentRequests: [],
    concurrency: null,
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
    models: [
      { id: 'primary-chat-only-model', provider: 'primary-chat' },
    ],
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  if (harnessBox.current) cleanupAllEffects(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Magpie forceRefresh, quota hydration, honest models, and MCP guards', () => {
  it('appends refresh=1 only when forceRefresh is true and preserves cached automatic reads', async () => {
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];

    globalThis.fetch = (async (input) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify(makeDashboard()), { status: 200 });
    }) as typeof fetch;

    try {
      await fetchMagpieDashboard('24h');
      await fetchMagpieDashboard('7d', { forceRefresh: false });
      await fetchMagpieDashboard('7d', { forceRefresh: true });

      expect(seenUrls[0]).toMatch(/\/v1\/plugins\/magpie\/dashboard\?window=24h$/);
      expect(seenUrls[1]).toMatch(/\/v1\/plugins\/magpie\/dashboard\?window=7d$/);
      expect(seenUrls[2]).toMatch(/\/v1\/plugins\/magpie\/dashboard\?window=7d&refresh=1$/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('forwards forceRefresh in store.refreshDashboard and triggers it only from manual refresh buttons', async () => {
    const h = createHarness();
    harnessBox.current = h;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const dashSpy = vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValue(makeDashboard());

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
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

    await store.refreshDashboard('24h');
    expect(dashSpy.mock.calls[0]?.[0]).toBe('24h');
    expect(dashSpy.mock.calls[0]?.[1]?.forceRefresh).toBeUndefined();

    await store.refreshDashboard('7d', { forceRefresh: true });
    expect(dashSpy.mock.calls[1]?.[0]).toBe('7d');
    expect(dashSpy.mock.calls[1]?.[1]?.forceRefresh).toBe(true);

    // Component-level check: MagpieStage manual Refresh passes forceRefresh: true, mount effect omits it
    const stageHarness = createHarness();
    harnessBox.current = stageHarness;
    const stageRefreshSpy = vi.fn(async () => {});
    const stageTree = MagpieStage({
      store: makeProductStoreStub(),
      magpiePlugin: makeStoreStub({ window: '7d', refreshDashboard: stageRefreshSpy }),
      visible: true,
      onBackToChat: () => {},
    });
    runPendingEffects(stageHarness);
    expect(stageRefreshSpy).toHaveBeenCalledTimes(1);
    expect(stageRefreshSpy).toHaveBeenLastCalledWith('7d');

    const stageButtons = collectElements(stageTree).filter((el) => el.type === 'button');
    const stageManualBtn = stageButtons.find((el) => textContent(el).includes('刷新数据'));
    expect(stageManualBtn).toBeTruthy();
    (stageManualBtn!.props as { onClick: () => void }).onClick();
    expect(stageRefreshSpy).toHaveBeenLastCalledWith('7d', { forceRefresh: true });

    // Component-level check: MagpieTelemetrySheet manual Refresh passes forceRefresh: true, inline effect omits it
    const sheetHarness = createHarness();
    harnessBox.current = sheetHarness;
    const sheetRefreshSpy = vi.fn(async () => {});
    const sheetTree = MagpieTelemetrySheet({
      magpiePlugin: makeStoreStub({ window: '30d', refreshDashboard: sheetRefreshSpy }),
      onOpenSettings: () => {},
      inline: true,
    });
    runPendingEffects(sheetHarness);
    expect(sheetRefreshSpy).toHaveBeenCalledTimes(1);
    expect(sheetRefreshSpy).toHaveBeenLastCalledWith('30d');

    const sheetButtons = collectElements(sheetTree).filter((el) => el.type === 'button');
    const sheetManualBtn = sheetButtons.find((el) => textContent(el).trim() === '刷新');
    expect(sheetManualBtn).toBeTruthy();
    (sheetManualBtn!.props as { onClick: () => void }).onClick();
    expect(sheetRefreshSpy).toHaveBeenLastCalledWith('30d', { forceRefresh: true });
  });

  it('hydrates a minimal honest dashboard snapshot when refreshQuotas runs with dashboard === null and toasts only after saving', async () => {
    const h = createHarness();
    harnessBox.current = h;
    const toasts: string[] = [];

    const fetchedCards: MagpieQuotaCard[] = [
      {
        id: 'quota-openai-1',
        provider: 'openai',
        label: 'OpenAI Primary',
        remainingPct: 72,
        usedPct: 28,
        windows: [{ label: '5h', remainingPct: 72, usedPct: 28 }],
      },
    ];

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const quotaSpy = vi
      .spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(fetchedCards);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: (msg) => toasts.push(msg),
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();
    expect(store.dashboard).toBeNull();

    // Failed quota refresh leaves dashboard null and emits failure toast
    await store.refreshQuotas();
    store = renderStore();
    expect(store.dashboard).toBeNull();
    expect(toasts[0]).toContain('刷新配额失败');

    // Successful quota refresh hydrates minimal honest snapshot and emits success toast
    await store.refreshQuotas();
    store = renderStore();
    expect(quotaSpy).toHaveBeenCalledTimes(2);
    expect(store.dashboard).not.toBeNull();
    expect(store.dashboard?.ok).toBe(true);
    expect(store.dashboard?.configured).toBe(true);
    expect(store.dashboard?.enabled).toBe(true);
    expect(store.dashboard?.effectiveBaseUrl).toBe('http://127.0.0.1:3425');
    expect(store.dashboard?.quotas?.ok).toBe(true);
    expect(store.dashboard?.quotas?.cards).toEqual(fetchedCards);
    expect(store.dashboard?.usage).toBeNull();
    expect(store.dashboard?.concurrency).toBeNull();
    expect(store.dashboard?.hello).toBeNull();
    expect(store.dashboard?.statusline).toBeNull();
    expect(store.dashboard?.limit).toBeNull();
    expect(store.dashboard?.accounts).toEqual([]);
    expect(store.dashboard?.recentRequests).toEqual([]);
    expect(store.dashboard?.trace).toEqual([]);
    expect(store.dashboard?.mcpServers).toEqual([]);
    expect(toasts[1]).toBe('已刷新 Magpie 配额快照');
  });

  it('returns structured ok/models/error from fetchMagpieModelsResultRemote while keeping fetchMagpieModelsRemote compatible', async () => {
    const origFetch = globalThis.fetch;
    let mode: 'error' | 'empty' | 'ok' = 'error';

    globalThis.fetch = (async () => {
      if (mode === 'error') {
        return new Response(JSON.stringify({ ok: false, error: 'UPSTREAM_503', message: 'Gateway unavailable' }), {
          status: 503,
        });
      }
      if (mode === 'empty') {
        return new Response(JSON.stringify({ ok: true, models: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ok: true, models: [{ id: 'gpt-5', owned_by: 'openai' }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const errRes = await fetchMagpieModelsResultRemote();
      expect(errRes.ok).toBe(false);
      expect(errRes.models).toEqual([]);
      expect(errRes.error).toContain('Gateway unavailable');
      expect(await fetchMagpieModelsRemote()).toEqual([]);

      mode = 'empty';
      const emptyRes = await fetchMagpieModelsResultRemote();
      expect(emptyRes).toEqual({ ok: true, models: [] });
      expect(await fetchMagpieModelsRemote()).toEqual([]);

      mode = 'ok';
      const okRes = await fetchMagpieModelsResultRemote();
      expect(okRes).toEqual({ ok: true, models: [{ id: 'gpt-5', provider: 'openai' }] });
      expect(await fetchMagpieModelsRemote()).toEqual([{ id: 'gpt-5', provider: 'openai' }]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('displays honest error alert and empty state on Models tab, never substitutes store.models, and retries cleanly', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const modelsSpy = vi
      .spyOn(magpiePluginClient, 'fetchMagpieModelsResultRemote')
      .mockResolvedValueOnce({ ok: false, models: [], error: 'HTTP 503 Gateway Down' })
      .mockResolvedValueOnce({ ok: true, models: [] })
      .mockResolvedValueOnce({ ok: true, models: [{ id: 'claude-sonnet-4', provider: 'anthropic' }] });

    const productStore = makeProductStoreStub();
    const magpieStore = makeStoreStub();

    const renderStage = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return MagpieStage({
        store: productStore,
        magpiePlugin: magpieStore,
        visible: true,
        onBackToChat: () => {},
      });
    };

    // Initial render starts on 'quotas'; switch to 'models' tab
    let tree = renderStage();
    runPendingEffects(h);
    const tabs = collectElements(tree).filter((el) => (el.props as { role?: string })?.role === 'tab');
    const modelsTabBtn = tabs.find((el) => textContent(el).includes('模型与 MCP'));
    expect(modelsTabBtn).toBeTruthy();

    const hadWindow = 'window' in globalThis && globalThis.window !== undefined;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390' },
        requestAnimationFrame: () => 0,
      },
    });

    try {
      (modelsTabBtn!.props as { onClick: () => void }).onClick();
      tree = renderStage();
      runPendingEffects(h);
      // While loadingModels is true, heading renders (--) instead of (0)
      tree = renderStage();
      expect(textContent(tree)).toContain('网关可用模型 (--)');
      expect(textContent(tree)).not.toContain('网关可用模型 (0)');
      await Promise.resolve();
      await Promise.resolve();
      tree = renderStage();

      // 1. Error state: shows role="alert" notice with Retry button and ZERO store.models fallback
      const alerts = collectElements(tree).filter((el) => (el.props as { role?: string })?.role === 'alert');
      expect(alerts.some((el) => textContent(el).includes('HTTP 503 Gateway Down'))).toBe(true);
      expect(textContent(tree)).not.toContain('primary-chat-only-model');

      // Revisit models tab (quotas -> models) retries because failed reqKey was NOT cached
      const quotasTabBtn = collectElements(tree).find(
        (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('配额监控'),
      );
      (quotasTabBtn!.props as { onClick: () => void }).onClick();
      tree = renderStage();
      runPendingEffects(h);

      const modelsTabBtn2 = collectElements(tree).find(
        (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('模型与 MCP'),
      );
      (modelsTabBtn2!.props as { onClick: () => void }).onClick();
      tree = renderStage();
      runPendingEffects(h);
      await Promise.resolve();
      await Promise.resolve();
      tree = renderStage();

      // 2. Empty gateway catalog state: no alert, honest empty message, ZERO store.models fallback
      expect(modelsSpy).toHaveBeenCalledTimes(2);
      expect(textContent(tree)).toContain('当前网关未返回可用模型目录');
      expect(textContent(tree)).not.toContain('primary-chat-only-model');

      // 3. Manual refresh triggers 3rd fetch and displays real gateway models
      const manualRefreshBtn = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el).includes('刷新数据'),
      );
      (manualRefreshBtn!.props as { onClick: () => void }).onClick();
      tree = renderStage();
      runPendingEffects(h);
      await Promise.resolve();
      await Promise.resolve();
      tree = renderStage();

      expect(modelsSpy).toHaveBeenCalledTimes(3);
      expect(textContent(tree)).toContain('claude-sonnet-4');
      expect(textContent(tree)).not.toContain('primary-chat-only-model');
    } finally {
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
      } else {
        delete (globalThis as unknown as Record<string, unknown>).window;
      }
    }
  });

  it('forwards AbortSignal in listMcpTools and guards concurrent probes and endpoint switches in MagpieStage and MagpieTelemetrySheet', async () => {
    // 1. Store listMcpTools forwards options.signal to listMagpieMcpToolsRemote
    const storeHarness = createHarness();
    harnessBox.current = storeHarness;
    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    const remoteSpy = vi
      .spyOn(magpiePluginClient, 'listMagpieMcpToolsRemote')
      .mockResolvedValue({ ok: true, server: 'web-search', tools: [] });

    const store = useMagpiePluginStore({
      connectionMode: 'hub-local',
      primaryBaseUrl: 'http://127.0.0.1:3425',
      onToast: () => {},
    });
    await store.reloadConfig();
    const ac = new AbortController();
    await store.listMcpTools('web-search', { signal: ac.signal });
    expect(remoteSpy).toHaveBeenCalledWith('web-search', { signal: ac.signal });

    // 2. MagpieStage concurrent MCP probes: 2nd click aborts 1st, late 1st response ignored, endpoint change clears output
    vi.spyOn(magpiePluginClient, 'fetchMagpieModelsResultRemote').mockResolvedValue({ ok: true, models: [] });
    const hadWindow = 'window' in globalThis && globalThis.window !== undefined;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390' },
        requestAnimationFrame: () => 0,
      },
    });
    const stageHarness = createHarness();
    harnessBox.current = stageHarness;
    const d1 = createDeferred<{ ok: boolean; server: string; tools: Array<{ name: string }> }>();
    const d2 = createDeferred<{ ok: boolean; server: string; tools: Array<{ name: string }> }>();
    const signals: Array<AbortSignal | undefined> = [];

    const listSpy = vi.fn((server: string, opts?: magpiePluginClient.MagpieRequestOptions) => {
      signals.push(opts?.signal);
      return server === 'web-search' ? d1.promise : d2.promise;
    });

    let currentConfig = makeConfig();
    const renderStage = () => {
      stageHarness.stateIdx = 0;
      stageHarness.refIdx = 0;
      stageHarness.effectIdx = 0;
      return MagpieStage({
        store: makeProductStoreStub(),
        magpiePlugin: makeStoreStub({ config: currentConfig, listMcpTools: listSpy }),
        visible: true,
        onBackToChat: () => {},
      });
    };

    try {
      let tree = renderStage();
      runPendingEffects(stageHarness);
      // Switch to models tab (where MCP cards live)
      const modelsTab = collectElements(tree).find(
        (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('模型与 MCP'),
      );
      (modelsTab!.props as { onClick: () => void }).onClick();
      tree = renderStage();
      runPendingEffects(stageHarness);

      const probeBtns = collectElements(tree).filter(
        (el) => el.type === 'button' && textContent(el).includes('列出工具'),
      );
      expect(probeBtns.length).toBe(2);

      // Click probe A ('web-search'), then immediately probe B ('vision')
      const p1 = (probeBtns[0]!.props as { onClick: () => Promise<void> }).onClick();
      const p2 = (probeBtns[1]!.props as { onClick: () => Promise<void> }).onClick();
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      // Resolve B first, then A late
      d2.resolve({ ok: true, server: 'vision', tools: [{ name: 'ocr' }] });
      await p2;
      d1.resolve({ ok: true, server: 'web-search', tools: [{ name: 'stale_search' }] });
      await p1;

      tree = renderStage();
      expect(textContent(tree)).toContain('[vision]');
      expect(textContent(tree)).toContain('ocr');
      expect(textContent(tree)).not.toContain('stale_search');

      // Switching effectiveBaseUrl clears stale mcpTestOutput
      currentConfig = makeConfig({ effectiveBaseUrl: 'http://127.0.0.1:3426', baseUrl: 'http://127.0.0.1:3426' });
      tree = renderStage();
      runPendingEffects(stageHarness);
      tree = renderStage();
      expect(textContent(tree)).not.toContain('[vision]');
    } finally {
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
      } else {
        delete (globalThis as unknown as Record<string, unknown>).window;
      }
    }

    // 3. MagpieTelemetrySheet concurrent MCP probes + disable guard
    const sheetHarness = createHarness();
    harnessBox.current = sheetHarness;
    const s1 = createDeferred<{ ok: boolean; server: string; tools: Array<{ name: string }> }>();
    const s2 = createDeferred<{ ok: boolean; server: string; tools: Array<{ name: string }> }>();
    const sheetSignals: Array<AbortSignal | undefined> = [];
    const sheetListSpy = vi.fn((server: string, opts?: magpiePluginClient.MagpieRequestOptions) => {
      sheetSignals.push(opts?.signal);
      return server === 'web-search' ? s1.promise : s2.promise;
    });

    let sheetConfig = makeConfig();
    const renderSheet = () => {
      sheetHarness.stateIdx = 0;
      sheetHarness.refIdx = 0;
      sheetHarness.effectIdx = 0;
      return MagpieTelemetrySheet({
        magpiePlugin: makeStoreStub({ config: sheetConfig, listMcpTools: sheetListSpy }),
        onOpenSettings: () => {},
        inline: true,
      });
    };

    let sheetTree = renderSheet();
    runPendingEffects(sheetHarness);
    const mcpTab = collectElements(sheetTree).find(
      (el) => (el.props as { role?: string })?.role === 'tab' && textContent(el).includes('云端 MCP'),
    );
    (mcpTab!.props as { onClick: () => void }).onClick();
    sheetTree = renderSheet();
    runPendingEffects(sheetHarness);

    const sheetProbeBtns = collectElements(sheetTree).filter(
      (el) => el.type === 'button' && textContent(el).trim() === '测试',
    );
    expect(sheetProbeBtns.length).toBe(2);

    const sp1 = (sheetProbeBtns[0]!.props as { onClick: () => Promise<void> }).onClick();
    const sp2 = (sheetProbeBtns[1]!.props as { onClick: () => Promise<void> }).onClick();
    expect(sheetSignals[0]?.aborted).toBe(true);
    expect(sheetSignals[1]?.aborted).toBe(false);

    // Disable Magpie while s2 is still in flight -> aborts s2 and ignores late response
    sheetConfig = makeConfig({ enabled: false });
    sheetTree = renderSheet();
    runPendingEffects(sheetHarness);
    expect(sheetSignals[1]?.aborted).toBe(true);

    s1.resolve({ ok: true, server: 'web-search', tools: [{ name: 'stale_a' }] });
    s2.resolve({ ok: true, server: 'vision', tools: [{ name: 'stale_b' }] });
    await Promise.all([sp1, sp2]);

    sheetTree = renderSheet();
    expect(textContent(sheetTree)).not.toContain('stale_a');
    expect(textContent(sheetTree)).not.toContain('stale_b');
  });

  it('decouples refreshQuotas from in-flight refreshDashboard, merges newer quotas monotonically, and preserves probedAt and dashboardError', async () => {
    const h = createHarness();
    harnessBox.current = h;
    const dash1 = createDeferred<MagpieDashboardSnapshot | null>();
    const quotas1 = createDeferred<MagpieQuotaCard[] | null>();
    let dashSignal: AbortSignal | undefined;

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockImplementation((_w, opts) => {
      dashSignal = opts?.signal;
      return dash1.promise;
    });
    vi.spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote').mockImplementation(() => quotas1.promise);

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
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

    const dashPromise = store.refreshDashboard('24h');
    const quotaPromise = store.refreshQuotas();
    store = renderStore();
    expect(dashSignal?.aborted).toBe(false);
    expect(store.loadingDashboard).toBe(true);
    expect(store.refreshingQuotas).toBe(true);

    const freshCard: MagpieQuotaCard = {
      id: 'quota-newer',
      provider: 'openai',
      label: 'OpenAI Newer',
      remainingPct: 88,
      usedPct: 12,
      windows: [{ label: '5h', remainingPct: 88, usedPct: 12 }],
    };
    quotas1.resolve([freshCard]);
    await quotaPromise;
    store = renderStore();
    expect(store.dashboard).toBeNull();

    dash1.resolve(
      makeDashboard({
        probedAt: '2026-12-23T08:00:00.000Z',
        degradedEndpoints: ['quotas'],
        quotas: { ok: false, cards: [] },
        usage: {
          ok: true, window: '24h', requests: 7, inputTokens: 100, outputTokens: 50,
          cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.1,
          errors: 0, byModel: [], byProvider: [], byAccount: [],
        },
      }),
    );
    await dashPromise;
    store = renderStore();
    expect(store.dashboard?.quotas?.cards).toEqual([freshCard]);
    expect(store.dashboard?.degradedEndpoints).toEqual([]);
    expect(store.dashboard?.usage?.requests).toBe(7);
    expect(store.dashboard?.mcpServers).toHaveLength(2);

    // Failed dashboard refresh sets dashboardError; subsequent partial refreshQuotas keeps probedAt and dashboardError intact
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValueOnce(null);
    await store.refreshDashboard('24h');
    vi.spyOn(magpiePluginClient, 'refreshMagpieQuotasRemote').mockResolvedValueOnce([freshCard]);
    await store.refreshQuotas();
    store = renderStore();
    expect(store.dashboard?.probedAt).toBe('2026-12-23T08:00:00.000Z');
    expect(store.dashboardError).toBeTruthy();
  });
});
