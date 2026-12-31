/**
 * Regression Suite for AgentHub Insights Plugin Workstation Attribution, Composite Busy Scope,
 * and `verifiedLocalRunnerId` Disambiguation across All Mount Sites.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
  cleanups: Array<() => void>;
  i18nValue?: unknown;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'plugin-attribution-test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return h.i18nValue ?? ctx._currentValue;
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
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      return harnessBox.current
        ? getSnapshot()
        : actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
    },
  };
});

import '../src/i18n/registerAgentHubPanelMessages';
import { getMessages, type OsmatLocale } from '../src/i18n/messages';
import {
  AgentHubInsightsPanel,
  pluginBusyKey,
  type AgentHubInsightsPanelProps,
} from '../src/components/AgentHubInsightsPanel';
import { clearAgentHubInsightsCache } from '../src/lib/agenthubInsightsCache';
import type {
  RemoteCapabilitiesResponse,
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';

function makeRunner(id: string, deviceName: string, extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online: true,
    hostGeneration: 'g1',
    universalPreview: true,
    hasFullDiscovery: true,
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
    ...extra,
  };
}

function makeDigest(tokens: number): RemoteUsageDigest {
  return {
    calls: 2,
    sessions: 1,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 0,
    cache_write: 0,
    tokens,
    cost: 0.12,
    errors: 0,
    floor_out: 100,
    floor_ms: 500,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
  };
}

function collectElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) {
    const portal = node as { children?: ReactNode };
    if (portal.children) collectElements(portal.children, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  const props = node.props as { children?: ReactNode };
  if (props.children !== undefined) collectElements(props.children, predicate, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    return extractText((node.props as { children?: ReactNode }).children);
  }
  return '';
}

function createHarness(locale: OsmatLocale = 'zh') {
  const catalog = getMessages(locale);
  const h: HookHarness = {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    cleanups: [],
    i18nValue: { locale, t: catalog, m: catalog, setLocale: () => {} },
  };
  harnessBox.current = h;
  const render = (props: AgentHubInsightsPanelProps) => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.effects = [];
    return AgentHubInsightsPanel(props);
  };
  const flushEffects = async () => {
    const pending = h.effects.splice(0);
    for (const fn of pending) {
      const cleanup = fn();
      if (typeof cleanup === 'function') h.cleanups.push(cleanup);
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  return { h, render, flushEffects };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  const h = harnessBox.current;
  if (h) {
    for (const fn of h.cleanups) fn();
  }
  harnessBox.current = null;
  clearAgentHubInsightsCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AgentHubInsightsPanel plugin attribution, composite busy scope & verifiedLocalRunnerId', () => {
  it('builds collision-free tuple pluginBusyKey for runner-scoped, hub-level, and delimiter-ambiguous IDs', () => {
    expect(pluginBusyKey({ id: 'plug-a', runner_id: 'runner-1' })).toBe('["runner-1","plug-a"]');
    expect(pluginBusyKey({ id: 'plug-a' })).toBe('[null,"plug-a"]');
    expect(pluginBusyKey({ id: 'plug-a', runner_id: undefined })).toBe('[null,"plug-a"]');

    const syntheticKeys = [
      pluginBusyKey({ runner_id: 'worker-east', id: 'plugin-a' }),
      pluginBusyKey({ runner_id: 'worker', id: 'east-plugin-a' }),
      pluginBusyKey({ id: 'plugin-a' }),
      pluginBusyKey({ runner_id: 'hub', id: 'plugin-a' }),
      pluginBusyKey({ runner_id: 'null', id: 'plugin-a' }),
      pluginBusyKey({ runner_id: '', id: 'plugin-a' }),
      pluginBusyKey({ runner_id: 'a","b', id: 'c' }),
      pluginBusyKey({ runner_id: 'a', id: 'b","c' }),
    ];
    expect(new Set(syntheticKeys).size).toBe(syntheticKeys.length);
    expect(pluginBusyKey({ id: '__sync__' })).not.toBe('__sync__');
  });

  it('renders workstation badges in all scope, falls back to raw runner_id, omits in single-runner and hub-level plugins, and wraps header titles', async () => {
    const runners = [
      makeRunner('runner-local-111111', 'Workstation', { localDirect: true }),
      makeRunner('runner-remote-222222', 'Workstation'),
    ];
    const pluginsAllPayload: RemotePluginsResponse = {
      plugins: [
        { id: 'plug-a', name: 'Plugin Alpha', version: '1.0.0', enabled: true, runner_id: 'runner-local-111111' },
        { id: 'plug-a', name: 'Plugin Alpha', version: '1.0.0', enabled: true, runner_id: 'runner-remote-222222' },
        { id: 'plug-orphan', name: 'Plugin Orphan', enabled: true, runner_id: 'runner-unknown-999' },
        { id: 'plug-hub', name: 'Hub Global Plugin', version: '2.0.0', enabled: true },
      ],
    };
    const pluginsSinglePayload: RemotePluginsResponse = {
      plugins: [
        { id: 'plug-a', name: 'Plugin Alpha', version: '1.0.0', enabled: true, runner_id: 'runner-local-111111' },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/plugins?runner=runner-local-111111')) return jsonResponse(pluginsSinglePayload);
      if (url.includes('/v3/remote/plugins')) return jsonResponse(pluginsAllPayload);
      return jsonResponse({ period: '7d', runners: [], aggregate: makeDigest(0) });
    }));

    const { h, render, flushEffects } = createHarness('zh');
    const props: AgentHubInsightsPanelProps = {
      endpointKey: 'ep-badges',
      runners,
      verifiedLocalRunnerId: 'runner-local-111111',
      onToast: () => {},
    };

    // Switch to plugins tab in `all` scope
    h.states[0] = 'plugins';
    render(props);
    await flushEffects();
    const allTree = render(props);

    const tiles = collectElements(allTree, (el) => el.type === 'div' && (el.props as { className?: string }).className === 'stat-tile');
    expect(tiles.map((t) => t.key)).toEqual([
      '["runner-local-111111","plug-a"]',
      '["runner-remote-222222","plug-a"]',
      '["runner-unknown-999","plug-orphan"]',
      '[null,"plug-hub"]',
    ]);

    const tileBadges = tiles.map((tile) =>
      collectElements(tile, (el) => el.type === 'span' && (el.props as { className?: string }).className === 'pill pill-muted')
        .map((span) => extractText(span)),
    );
    expect(tileBadges).toEqual([
      ['Workstation（本机）'],
      ['Workstation'],
      ['runner-unknown-999'],
      [],
    ]);

    // Every tile header title container has flexWrap: 'wrap' for narrow 390x844 viewports
    for (const tile of tiles) {
      const titleContainers = collectElements(tile, (el) => {
        if (el.type !== 'div') return false;
        const style = (el.props as { style?: Record<string, unknown> }).style;
        return Boolean(style && style.minWidth === 0 && style.flexWrap === 'wrap');
      });
      expect(titleContainers.length).toBe(1);
    }

    // Switch to single-workstation scope: redundant workstation badge must be omitted
    const selectEl = collectElements(allTree, (el) => el.type === 'select')[0]!;
    (selectEl.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'runner-local-111111' },
    });
    render(props);
    await flushEffects();
    const singleTree = render(props);

    const singleTiles = collectElements(singleTree, (el) => el.type === 'div' && (el.props as { className?: string }).className === 'stat-tile');
    expect(singleTiles).toHaveLength(1);
    const singleBadges = collectElements(
      singleTiles[0]!,
      (el) => el.type === 'span' && (el.props as { className?: string }).className === 'pill pill-muted',
    );
    expect(singleBadges).toHaveLength(0);
  });

  it('isolates pluginBusyId by composite runner+plugin key while keeping global mutation lock', async () => {
    const runners = [
      makeRunner('runner-a', 'Workstation-A'),
      makeRunner('runner-b', 'Workstation-B'),
    ];
    const pluginsPayload: RemotePluginsResponse = {
      runners: [
        { runner_id: 'runner-a', plugins: [{ id: 'plug-a', name: 'Shared Plugin', enabled: true }] },
        { runner_id: 'runner-b', plugins: [{ id: 'plug-a', name: 'Shared Plugin', enabled: true }] },
      ],
    };

    let resolveToggle: ((res: Response) => void) | null = null;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/plugins/plug-a/toggle')) {
        return new Promise<Response>((resolve) => {
          resolveToggle = resolve;
        });
      }
      if (url.includes('/v3/remote/plugins')) return Promise.resolve(jsonResponse(pluginsPayload));
      return Promise.resolve(jsonResponse({ period: '7d', runners: [], aggregate: makeDigest(0) }));
    }));

    const { h, render, flushEffects } = createHarness('en');
    const props: AgentHubInsightsPanelProps = {
      endpointKey: 'ep-busy',
      runners,
      onToast: () => {},
    };

    h.states[0] = 'plugins';
    render(props);
    await flushEffects();
    const loadedTree = render(props);

    const getTileButtons = (tree: ReactNode) => {
      const tiles = collectElements(tree, (el) => el.type === 'div' && (el.props as { className?: string }).className === 'stat-tile');
      return tiles.map((tile) => {
        const btn = collectElements(tile, (el) => el.type === 'button')[0]!;
        return {
          key: tile.key,
          disabled: Boolean((btn.props as { disabled?: boolean }).disabled),
          label: extractText(btn),
          onClick: (btn.props as { onClick: () => void }).onClick,
        };
      });
    };

    const beforeBtns = getTileButtons(loadedTree);
    expect(beforeBtns.map((b) => [b.key, b.disabled, b.label])).toEqual([
      ['["runner-a","plug-a"]', false, 'Disable'],
      ['["runner-b","plug-a"]', false, 'Disable'],
    ]);

    // Trigger toggle on runner-a's plug-a; keep request in-flight
    beforeBtns[0]!.onClick();
    const busyTree = render(props);
    const busyBtns = getTileButtons(busyTree);
    const workingLabel = getMessages('en').ahInsightsWorking;

    // Only runner-a's plug-a shows working label (1/2), while both buttons stay disabled (pluginBusyId !== null)
    expect(busyBtns.map((b) => [b.key, b.disabled, b.label])).toEqual([
      ['["runner-a","plug-a"]', true, workingLabel],
      ['["runner-b","plug-a"]', true, 'Disable'],
    ]);

    // Resolve toggle and ensure busy state clears
    resolveToggle!(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    const afterTree = render(props);
    const afterBtns = getTileButtons(afterTree);
    expect(afterBtns.map((b) => [b.key, b.disabled, b.label])).toEqual([
      ['["runner-a","plug-a"]', false, 'Disable'],
      ['["runner-b","plug-a"]', false, 'Disable'],
    ]);
  });

  it('prevents busy-state collisions between hyphen-ambiguous IDs and unscoped hub vs literal hub runner', async () => {
    const runners = [
      makeRunner('worker-east', 'Worker East'),
      makeRunner('worker', 'Worker'),
      makeRunner('hub', 'Hub Runner'),
    ];
    const pluginsPayload: RemotePluginsResponse = {
      plugins: [
        { id: 'plugin-a', name: 'East Plugin', enabled: true, runner_id: 'worker-east' },
        { id: 'east-plugin-a', name: 'Worker East-Named Plugin', enabled: true, runner_id: 'worker' },
        { id: 'plugin-a', name: 'Unscoped Hub Plugin', enabled: true },
        { id: 'plugin-a', name: 'Literal Hub Runner Plugin', enabled: true, runner_id: 'hub' },
      ],
    };

    let resolveToggle: ((res: Response) => void) | null = null;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/plugins/') && url.includes('/toggle')) {
        return new Promise<Response>((resolve) => {
          resolveToggle = resolve;
        });
      }
      if (url.includes('/v3/remote/plugins')) return Promise.resolve(jsonResponse(pluginsPayload));
      return Promise.resolve(jsonResponse({ period: '7d', runners: [], aggregate: makeDigest(0) }));
    }));

    const { h, render, flushEffects } = createHarness('en');
    const props: AgentHubInsightsPanelProps = {
      endpointKey: 'ep-busy-collision',
      runners,
      onToast: () => {},
    };

    h.states[0] = 'plugins';
    render(props);
    await flushEffects();
    const loadedTree = render(props);

    const getTileButtons = (tree: ReactNode) => {
      const tiles = collectElements(tree, (el) => el.type === 'div' && (el.props as { className?: string }).className === 'stat-tile');
      return tiles.map((tile) => {
        const btn = collectElements(tile, (el) => el.type === 'button')[0]!;
        return {
          key: tile.key,
          disabled: Boolean((btn.props as { disabled?: boolean }).disabled),
          label: extractText(btn),
          onClick: (btn.props as { onClick: () => void }).onClick,
        };
      });
    };

    const workingLabel = getMessages('en').ahInsightsWorking;

    // 1. Toggling worker-east + plugin-a must NOT mark worker + east-plugin-a busy
    const initialBtns = getTileButtons(loadedTree);
    expect(new Set(initialBtns.map((b) => b.key)).size).toBe(4);
    initialBtns[0]!.onClick();
    const hyphenBusyBtns = getTileButtons(render(props));
    expect(hyphenBusyBtns.map((b) => [b.key, b.disabled, b.label])).toEqual([
      ['["worker-east","plugin-a"]', true, workingLabel],
      ['["worker","east-plugin-a"]', true, 'Disable'],
      ['[null,"plugin-a"]', true, 'Disable'],
      ['["hub","plugin-a"]', true, 'Disable'],
    ]);

    resolveToggle!(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));

    // 2. Toggling unscoped hub plugin must NOT mark literal runner_id='hub' plugin busy
    const readyBtns = getTileButtons(render(props));
    readyBtns[2]!.onClick();
    const hubBusyBtns = getTileButtons(render(props));
    expect(hubBusyBtns.map((b) => [b.key, b.disabled, b.label])).toEqual([
      ['["worker-east","plugin-a"]', true, 'Disable'],
      ['["worker","east-plugin-a"]', true, 'Disable'],
      ['[null,"plugin-a"]', true, workingLabel],
      ['["hub","plugin-a"]', true, 'Disable'],
    ]);

    resolveToggle!(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
  });

  it('disambiguates colliding local/remote workstations in zh and en via verifiedLocalRunnerId, and keeps 6-char/full-ID fallback when absent', async () => {
    const collidingRunners = [
      makeRunner('runner-local-111111', 'Workstation', { localDirect: true }),
      makeRunner('runner-remote-222222', 'Workstation'),
    ];
    const summaryPayload: RemoteUsageSummaryResponse = {
      period: '7d',
      runners: [
        { runner: 'runner-local-111111', device_name: 'Workstation', online: true, usage: makeDigest(1000) },
        { runner: 'runner-remote-222222', device_name: 'Workstation', online: true, usage: makeDigest(500) },
      ],
      aggregate: makeDigest(1500),
    };
    const capsPayload: RemoteCapabilitiesResponse = {
      runner: 'runner-local-111111',
      agents: [{ id: 'claude', name: 'Claude', available: true }],
      capabilities: {
        total_mcp_servers: 1,
        total_skills: 0,
        total_hooks: 0,
        mcp_servers: [],
        skills: [],
        hooks: [],
      },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/capabilities')) return jsonResponse(capsPayload);
      return jsonResponse(summaryPayload);
    }));

    // 1. Chinese with verifiedLocalRunnerId
    const zh = createHarness('zh');
    const zhProps: AgentHubInsightsPanelProps = {
      endpointKey: 'ep-zh',
      runners: collidingRunners,
      verifiedLocalRunnerId: 'runner-local-111111',
      onToast: () => {},
    };
    zh.render(zhProps);
    await zh.flushEffects();
    const zhUsageTree = zh.render(zhProps);
    const zhOptions = collectElements(zhUsageTree, (el) => el.type === 'option').map((o) => extractText(o));
    expect(zhOptions.some((t) => t.includes('Workstation（本机）'))).toBe(true);
    expect(zhOptions.some((t) => t.startsWith('Workstation ') || t.startsWith('Workstation（在') || t.includes('Workstation ·'))).toBe(true);
    expect(extractText(zhUsageTree)).toContain('Workstation（本机）');

    // Capabilities fallback banner also uses local label
    zh.h.states[0] = 'capabilities';
    zh.render(zhProps);
    await zh.flushEffects();
    const zhCapsTree = zh.render(zhProps);
    expect(extractText(zhCapsTree)).toContain('Workstation（本机）');

    // 2. English with verifiedLocalRunnerId
    const en = createHarness('en');
    const enProps: AgentHubInsightsPanelProps = {
      endpointKey: 'ep-en',
      runners: collidingRunners,
      verifiedLocalRunnerId: 'runner-local-111111',
      onToast: () => {},
    };
    en.render(enProps);
    await en.flushEffects();
    const enUsageTree = en.render(enProps);
    const enOptions = collectElements(enUsageTree, (el) => el.type === 'option').map((o) => extractText(o));
    expect(enOptions.some((t) => t.includes('Workstation (This device)'))).toBe(true);
    expect(extractText(enUsageTree)).toContain('Workstation (This device)');

    // 3. Without verifiedLocalRunnerId: 6-char suffix escalation (and full-ID when 6-char suffix collides)
    const sameSuffixRunners = [
      makeRunner('host-a-abcdef', 'Workstation'),
      makeRunner('host-b-abcdef', 'Workstation'),
    ];
    const noLocal = createHarness('en');
    const noLocalTree = noLocal.render({
      endpointKey: 'ep-fallback',
      runners: sameSuffixRunners,
      onToast: () => {},
    });
    const fallbackOptions = collectElements(noLocalTree, (el) => el.type === 'option').map((o) => extractText(o));
    expect(fallbackOptions.some((t) => t.includes('Workstation (host-a-abcdef)'))).toBe(true);
    expect(fallbackOptions.some((t) => t.includes('Workstation (host-b-abcdef)'))).toBe(true);
  });

  it('forwards verifiedLocalRunnerId from all three mount sites (AgentHubRemoteCard, SettingsUsagePanel, OsmatSettingsPage)', async () => {
    const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
    const { AgentHubRemoteCard } = await import('../src/components/AgentHubRemoteCard');
    const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');

    const findInsightsVerifiedLocalRunnerId = (node: ReactNode, targetType?: unknown): string | null | undefined => {
      if (!node || typeof node !== 'object') return undefined;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findInsightsVerifiedLocalRunnerId(child, targetType);
          if (hit !== undefined) return hit;
        }
        return undefined;
      }
      if (!isValidElement(node)) {
        const portal = node as { children?: ReactNode };
        return portal.children ? findInsightsVerifiedLocalRunnerId(portal.children, targetType) : undefined;
      }
      const props = node.props as {
        children?: ReactNode;
        runners?: unknown;
        onToast?: unknown;
        verifiedLocalRunnerId?: string | null;
      };
      if ((targetType && node.type === targetType) || ('runners' in props && 'onToast' in props && 'verifiedLocalRunnerId' in props)) {
        return props.verifiedLocalRunnerId;
      }
      return findInsightsVerifiedLocalRunnerId(props.children, targetType);
    };

    const runners = [makeRunner('runner-local-111111', 'Workstation', { localDirect: true })];
    const baseStore = {
      sessions: [],
      checkpoints: [],
      models: [],
      connectionMode: 'platform-gateway',
      settings: { hasAgentHubAuth: true, agentHubBaseUrl: 'https://hub-a.example.com' },
      pushToast: () => {},
      setRightSidebarOpen: () => {},
    } as never;
    const makeAgentHub = (verifiedLocalRunnerId: string | null) => ({
      endpointKey: 'ep-a',
      configured: true,
      loading: false,
      error: '',
      runners,
      onlineRunners: runners,
      verifiedLocalRunnerId,
      sessions: [],
      refreshSnapshot: async () => {},
      clearRemoteTarget: () => {},
      selectRemoteSession: () => {},
      pendingCountForSession: () => 0,
    }) as never;

    const { h } = createHarness('zh');
    const run = <T,>(fn: () => T) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effects = [];
      return fn();
    };

    // 1. SettingsUsagePanel
    const usageTree = run(() => SettingsUsagePanel({
      store: baseStore,
      agentHub: makeAgentHub('runner-local-111111'),
      subView: 'workstations',
      onNavigate: () => {},
    }));
    expect(findInsightsVerifiedLocalRunnerId(usageTree)).toBe('runner-local-111111');

    // 2. AgentHubRemoteCard
    h.states = [];
    const cardTree = run(() => AgentHubRemoteCard({
      store: baseStore,
      agentHub: makeAgentHub('runner-local-111111'),
    }));
    expect(findInsightsVerifiedLocalRunnerId(cardTree, AgentHubInsightsPanel)).toBe('runner-local-111111');

    // 3. OsmatSettingsPage (platform-gateway usage tab)
    vi.stubGlobal('document', { body: { nodeType: 1 } });
    const renderSettings = (OsmatSettingsPage as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    h.states = ['usage'];
    const settingsTree = run(() => renderSettings({
      isOpen: true,
      onClose: () => {},
      store: baseStore,
      agentHub: makeAgentHub('runner-local-111111'),
      themeMode: 'light',
      onThemeModeChange: () => {},
      prefs: { notifications: { ntfyEnabled: false } } as never,
      updateUiPrefs: () => {},
      customMediaObjectUrl: null,
      onUploadCustomMedia: async () => {},
      onClearCustomMedia: async () => {},
    }));
    expect(findInsightsVerifiedLocalRunnerId(settingsTree)).toBe('runner-local-111111');
  });
});
