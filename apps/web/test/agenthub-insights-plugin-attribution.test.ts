/**
 * Regression Suite for AgentHub Insights Plugin Attribution, Composite Busy Key & Verified Local Runner Labels.
 * Covers all-scope workstation badges, single-runner omission, hub-level & unknown-runner fallbacks,
 * composite `pluginBusyId` isolation across shared plugin IDs, zh/en local-host disambiguation,
 * and `verifiedLocalRunnerId` forwarding across all three panel mount sites.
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
      return h.i18nValue !== undefined ? h.i18nValue : ctx._currentValue;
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
  fetchCachedUsageSummary,
} from '../src/lib/agenthubInsightsCache';
import { pluginBusyKey } from '../src/lib/agenthubInsightsFormatting';
import { AgentHubInsightsPanel } from '../src/components/AgentHubInsightsPanel';
import { ensureCoreLocaleMessages, getMessages, I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import type {
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';

function makeRunner(id: string, deviceName: string, online = true, localDirect = false): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online,
    localDirect,
    hostGeneration: 'g1',
    universalPreview: true,
    hasFullDiscovery: true,
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeDigest(tokens: number, cost = 0.2): RemoteUsageDigest {
  return {
    calls: 4,
    sessions: 2,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 80,
    cache_write: 0,
    tokens,
    cost,
    errors: 0,
    floor_out: 250,
    floor_ms: 1000,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
  };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface ButtonInfo {
  text: string;
  disabled?: boolean;
  onClick?: () => unknown;
}

function findButtons(node: unknown, acc: ButtonInfo[] = []): ButtonInfo[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, acc);
    return acc;
  }
  const el = node as { type?: unknown; props?: { children?: unknown; disabled?: boolean; onClick?: () => unknown } };
  if (el.type === 'button') {
    acc.push({
      text: renderToStaticMarkup(el as never),
      disabled: el.props?.disabled,
      onClick: el.props?.onClick,
    });
  }
  if (el.props?.children) findButtons(el.props.children, acc);
  return acc;
}

function makeI18nValue(locale: OsmatLocale) {
  const m = getMessages(locale);
  return { locale, t: m, m, setLocale: () => {} };
}

function createHarness(locale: OsmatLocale = 'zh'): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    cleanups: [],
    i18nValue: makeI18nValue(locale),
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.unstubAllGlobals();
  clearAgentHubInsightsCache();
});

describe('AgentHubInsightsPanel plugin workstation attribution, composite busy key & local runner labels', () => {
  it('computes collision-free tuple pluginBusyKey for runner-scoped, hub-level, and hyphenated IDs', () => {
    expect(pluginBusyKey({ id: 'plug-a', runner_id: 'runner-1' })).toBe('["runner-1","plug-a"]');
    expect(pluginBusyKey({ id: 'plug-hub' })).toBe('[null,"plug-hub"]');
    expect(pluginBusyKey({ id: 'plug-hub', runner_id: undefined })).toBe('[null,"plug-hub"]');

    // Hyphenated boundary splits must not collide
    const splitA = pluginBusyKey({ runner_id: 'worker-east', id: 'plugin-a' });
    const splitB = pluginBusyKey({ runner_id: 'worker', id: 'east-plugin-a' });
    expect(splitA).not.toBe(splitB);

    // Missing runner_id must not collide with literal 'hub', 'null', or empty string runner IDs
    const hubUnscoped = pluginBusyKey({ id: 'plugin-a' });
    const literalHub = pluginBusyKey({ runner_id: 'hub', id: 'plugin-a' });
    const literalNull = pluginBusyKey({ runner_id: 'null', id: 'plugin-a' });
    const emptyRunner = pluginBusyKey({ runner_id: '', id: 'plugin-a' });
    expect(new Set([hubUnscoped, literalHub, literalNull, emptyRunner]).size).toBe(4);

    // Delimiter-like characters inside IDs must not collide or match '__sync__'
    expect(pluginBusyKey({ runner_id: 'a","b', id: 'c' })).not.toBe(
      pluginBusyKey({ runner_id: 'a', id: 'b","c' }),
    );
    expect(pluginBusyKey({ id: '__sync__' })).not.toBe('__sync__');
  });

  it('renders workstation badges in all scope with flexWrap, handles unknown runner & hub fallback, and omits badges in single-runner scope', async () => {
    const runners = [
      makeRunner('runner-alpha-111111', 'Workstation', true, true),
      makeRunner('runner-beta-222222', 'Workstation', true, false),
    ];
    const pluginsPayload: RemotePluginsResponse = {
      plugins: [
        { id: 'plug-a', name: 'Shared Plugin', version: '1.0.0', enabled: true, runner_id: 'runner-alpha-111111' },
        { id: 'plug-a', name: 'Shared Plugin', version: '1.0.0', enabled: true, runner_id: 'runner-beta-222222' },
        { id: 'plug-ghost', name: 'Ghost Plugin', enabled: true, runner_id: 'runner-unknown-999' },
        { id: 'plug-hub', name: 'Hub Plugin', enabled: true },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(pluginsPayload))));
    await fetchCachedRemotePlugins(undefined, false);
    await fetchCachedRemotePlugins('runner-alpha-111111', false);

    const h = createHarness('zh');
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effects = [];
      return AgentHubInsightsPanel({
        runners,
        verifiedLocalRunnerId: 'runner-alpha-111111',
        onToast: () => {},
      });
    };

    render();
    h.states[0] = 'plugins';
    h.states[10] = pluginsPayload.plugins;
    const allScopeHtml = renderToStaticMarkup(render());

    // All-scope tiles show disambiguated workstation badges (including local marker) and wrap cleanly
    expect(allScopeHtml).toContain('<span class="pill pill-muted">Workstation（本机）</span>');
    expect(allScopeHtml).toContain('<span class="pill pill-muted">Workstation</span>');
    // Unknown runner_id falls back to raw runner_id
    expect(allScopeHtml).toContain('<span class="pill pill-muted">runner-unknown-999</span>');
    // Tile header container allows wrapping for narrow viewports (390x844)
    expect(allScopeHtml).toContain('flex-wrap:wrap');
    // Hub-level plugin has no workstation badge (only the 3 runner-owned pills + 2 version pills)
    const hubTileStart = allScopeHtml.indexOf('Hub Plugin');
    expect(hubTileStart).toBeGreaterThan(-1);
    const hubTileSlice = allScopeHtml.slice(hubTileStart, hubTileStart + 260);
    expect(hubTileSlice).not.toContain('pill pill-muted');

    // Single-workstation scope omits redundant per-tile workstation badges
    h.states[2] = 'runner-alpha-111111';
    h.states[10] = [pluginsPayload.plugins![0]];
    const singleScopeHtml = renderToStaticMarkup(render());
    expect(singleScopeHtml).not.toContain('<span class="pill pill-muted">Workstation（本机）</span>');
    expect(singleScopeHtml).toContain('Shared Plugin');
  });

  it('isolates pluginBusyId per runner+plugin so toggling a shared plugin ID marks only 1/2 tiles busy while locking all controls', async () => {
    const runners = [
      makeRunner('runner-alpha-111111', 'Workstation-A'),
      makeRunner('runner-beta-222222', 'Workstation-B'),
    ];
    const pluginFixture = [
      { id: 'plug-a', name: 'Shared Plugin', enabled: true, runner_id: 'runner-alpha-111111' },
      { id: 'plug-a', name: 'Shared Plugin', enabled: true, runner_id: 'runner-beta-222222' },
      { id: 'plug-hub', name: 'Hub Plugin', enabled: false },
    ];
    let resolveToggle!: (r: Response) => void;
    let resolveSync!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/plugins/plug-a') || url.includes('/plugins/plug-hub')) {
        return new Promise<Response>((res) => { resolveToggle = res; });
      }
      if (url.includes('/action')) {
        return new Promise<Response>((res) => { resolveSync = res; });
      }
      return Promise.resolve(jsonResponse({ plugins: pluginFixture }));
    }));

    const h = createHarness('zh');
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    render();
    h.states[0] = 'plugins';
    h.states[10] = pluginFixture;

    const initialTree = render();
    const initialButtons = findButtons(initialTree);
    const disableButtons = initialButtons.filter((b) => b.text.includes('停用'));
    expect(disableButtons).toHaveLength(2);

    // Toggle runner-alpha's plug-a: only 1/2 shared tiles becomes busy, all buttons disabled
    disableButtons[0]!.onClick!();
    expect(h.states[11]).toBe('["runner-alpha-111111","plug-a"]');

    const busyTree = render();
    const busyHtml = renderToStaticMarkup(busyTree);
    const workingMatches = busyHtml.match(/处理中…/g) ?? [];
    expect(workingMatches).toHaveLength(1);
    expect(busyHtml).toContain('停用');

    const busyButtons = findButtons(busyTree);
    const syncBtn = busyButtons.find((b) => b.text.includes('同步工作站插件'));
    const pluginActionBtns = busyButtons.filter(
      (b) => b.text.includes('处理中…') || b.text.includes('停用') || b.text.includes('启用'),
    );
    expect(syncBtn?.disabled).toBe(true);
    expect(pluginActionBtns).toHaveLength(3);
    expect(pluginActionBtns.every((b) => b.disabled === true)).toBe(true);

    // Settle toggle -> busy state clears
    resolveToggle(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();

    // Toggle hub-level plugin -> uses `[null,"<id>"]` tuple key
    const afterTree = render();
    const enableHubBtn = findButtons(afterTree).find((b) => b.text.includes('启用'));
    enableHubBtn!.onClick!();
    expect(h.states[11]).toBe('[null,"plug-hub"]');
    resolveToggle(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();

    // Sync button keeps '__sync__' busy sentinel
    const syncTree = render();
    const syncBtnReady = findButtons(syncTree).find((b) => b.text.includes('同步工作站插件'));
    syncBtnReady!.onClick!();
    expect(h.states[11]).toBe('__sync__');
    resolveSync(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();
  });

  it('prevents busy-state collisions between hyphen-ambiguous IDs and hub-unscoped vs literal hub runner', async () => {
    const runners = [
      makeRunner('worker-east', 'Worker East'),
      makeRunner('worker', 'Worker'),
      makeRunner('hub', 'Hub Runner'),
    ];
    const pluginFixture = [
      { id: 'plugin-a', name: 'East Plugin', enabled: true, runner_id: 'worker-east' },
      { id: 'east-plugin-a', name: 'Worker East-Named Plugin', enabled: true, runner_id: 'worker' },
      { id: 'plugin-a', name: 'Unscoped Hub Plugin', enabled: true },
      { id: 'plugin-a', name: 'Literal Hub Runner Plugin', enabled: true, runner_id: 'hub' },
    ];
    let resolveToggle!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/plugins/plugin-a') || url.includes('/plugins/east-plugin-a')) {
        return new Promise<Response>((res) => { resolveToggle = res; });
      }
      return Promise.resolve(jsonResponse({ plugins: pluginFixture }));
    }));

    const h = createHarness('zh');
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    render();
    h.states[0] = 'plugins';
    h.states[10] = pluginFixture;

    // 1. Toggling worker-east + plugin-a must NOT mark worker + east-plugin-a busy
    const initialButtons = findButtons(render()).filter((b) => b.text.includes('停用'));
    expect(initialButtons).toHaveLength(4);
    initialButtons[0]!.onClick!();
    expect(h.states[11]).toBe('["worker-east","plugin-a"]');
    const hyphenBusyHtml = renderToStaticMarkup(render());
    expect(hyphenBusyHtml.match(/处理中…/g) ?? []).toHaveLength(1);
    expect(hyphenBusyHtml.match(/停用/g) ?? []).toHaveLength(3);

    resolveToggle(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();

    // 2. Toggling unscoped hub plugin must NOT mark literal runner_id='hub' plugin busy
    const hubButtons = findButtons(render()).filter((b) => b.text.includes('停用'));
    hubButtons[2]!.onClick!();
    expect(h.states[11]).toBe('[null,"plugin-a"]');
    const hubBusyHtml = renderToStaticMarkup(render());
    expect(hubBusyHtml.match(/处理中…/g) ?? []).toHaveLength(1);
    expect(hubBusyHtml.match(/停用/g) ?? []).toHaveLength(3);

    resolveToggle(jsonResponse({ ok: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.states[11]).toBeNull();
  });

  it('disambiguates verified local runner in zh and en across scope select, capability fallback, usage summary, and plugin badges while preserving suffix escalation when unverified', async () => {
    await ensureCoreLocaleMessages('en');
    const collidingRunners = [
      makeRunner('runner-local-111111', 'Workstation', true, true),
      makeRunner('runner-remote-222222', 'Workstation', true, false),
    ];
    const summaryPayload: RemoteUsageSummaryResponse = {
      period: '7d',
      runners: [
        { runner: 'runner-local-111111', device_name: 'Workstation', online: true, usage: makeDigest(2000, 0.2) },
        { runner: 'runner-remote-222222', device_name: 'Workstation', online: true, usage: makeDigest(1000, 0.1) },
      ],
      aggregate: makeDigest(3000, 0.3),
    };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(summaryPayload))));
    await fetchCachedUsageSummary('7d', false);

    // Chinese with verifiedLocalRunnerId
    const zhHtml = renderToStaticMarkup(
      createElement(AgentHubInsightsPanel, {
        runners: collidingRunners,
        verifiedLocalRunnerId: 'runner-local-111111',
        onToast: () => {},
      }),
    );
    expect(zhHtml).toContain('Workstation（本机） (在线)');
    expect(zhHtml).toContain('Workstation (在线)');
    expect(zhHtml).toContain('<span>Workstation（本机）</span>');
    expect(zhHtml).not.toContain('Workstation (111111)');

    // English with verifiedLocalRunnerId (usage + capabilities + plugins)
    const enUsageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(AgentHubInsightsPanel, {
          runners: collidingRunners,
          verifiedLocalRunnerId: 'runner-local-111111',
          onToast: () => {},
        }),
      ),
    );
    expect(enUsageHtml).toContain('Workstation (This device) (Online)');
    expect(enUsageHtml).toContain('<span>Workstation (This device)</span>');
    expect(enUsageHtml).not.toContain('Workstation (111111)');

    const hEn = createHarness('en');
    harnessBox.current = hEn;
    const renderEn = () => {
      hEn.stateIdx = 0;
      hEn.refIdx = 0;
      hEn.effects = [];
      return AgentHubInsightsPanel({
        runners: collidingRunners,
        verifiedLocalRunnerId: 'runner-local-111111',
        onToast: () => {},
      });
    };
    renderEn();
    hEn.states[0] = 'capabilities';
    expect(renderToStaticMarkup(renderEn())).toContain('Workstation (This device)');
    hEn.states[0] = 'plugins';
    hEn.states[10] = [
      { id: 'plug-a', name: 'Shared Plugin', enabled: true, runner_id: 'runner-local-111111' },
      { id: 'plug-a', name: 'Shared Plugin', enabled: true, runner_id: 'runner-remote-222222' },
    ];
    const enPluginsHtml = renderToStaticMarkup(renderEn());
    expect(enPluginsHtml).toContain('<span class="pill pill-muted">Workstation (This device)</span>');
    expect(enPluginsHtml).toContain('<span class="pill pill-muted">Workstation</span>');

    // Without verifiedLocalRunnerId: 6-char suffix escalation to full ID stays unchanged
    harnessBox.current = null;
    const suffixCollisionRunners = [
      makeRunner('runner-west-abc123', 'Workstation', true, false),
      makeRunner('runner-east-abc123', 'Workstation', true, false),
    ];
    const unverifiedHtml = renderToStaticMarkup(
      createElement(AgentHubInsightsPanel, {
        runners: suffixCollisionRunners,
        verifiedLocalRunnerId: null,
        onToast: () => {},
      }),
    );
    expect(unverifiedHtml).toContain('Workstation (runner-west-abc123)');
    expect(unverifiedHtml).toContain('Workstation (runner-east-abc123)');
  });

  it('forwards verifiedLocalRunnerId from all three mount sites (AgentHubRemoteCard, SettingsUsagePanel, OsmatSettingsPage)', async () => {
    const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
    const { AgentHubRemoteCard } = await import('../src/components/AgentHubRemoteCard');
    const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');

    const findInsightsVerifiedLocalId = (node: ReactNode, targetType?: unknown): string | null | undefined => {
      if (!node || typeof node !== 'object') return undefined;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findInsightsVerifiedLocalId(child, targetType);
          if (hit !== undefined) return hit;
        }
        return undefined;
      }
      if (!isValidElement(node)) {
        const portal = node as { children?: ReactNode };
        return portal.children ? findInsightsVerifiedLocalId(portal.children, targetType) : undefined;
      }
      const props = node.props as {
        children?: ReactNode;
        runners?: unknown;
        onToast?: unknown;
        verifiedLocalRunnerId?: string | null;
      };
      if ((targetType && node.type === targetType) || ('runners' in props && 'onToast' in props && node.key !== null)) {
        return props.verifiedLocalRunnerId;
      }
      return findInsightsVerifiedLocalId(props.children, targetType);
    };

    const runners = [makeRunner('runner-local-111111', 'Workstation', true, true)];
    const baseStore = {
      sessions: [],
      checkpoints: [],
      models: [],
      connectionMode: 'platform-gateway',
      settings: { hasAgentHubAuth: true, agentHubBaseUrl: 'https://hub.example.com' },
      pushToast: () => {},
      setRightSidebarOpen: () => {},
    } as never;
    const agentHub = {
      endpointKey: 'ep-local',
      configured: true,
      loading: false,
      error: '',
      runners,
      onlineRunners: runners,
      verifiedLocalRunnerId: 'runner-local-111111',
      sessions: [],
      refreshSnapshot: async () => {},
      clearRemoteTarget: () => {},
      selectRemoteSession: () => {},
      pendingCountForSession: () => 0,
    } as never;

    const h = createHarness('zh');
    harnessBox.current = h;
    const run = <T,>(fn: () => T) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effects = [];
      return fn();
    };

    // 1. SettingsUsagePanel
    const usageTree = run(() => SettingsUsagePanel({
      store: baseStore,
      agentHub,
      subView: 'workstations',
      onNavigate: () => {},
    }));
    expect(findInsightsVerifiedLocalId(usageTree)).toBe('runner-local-111111');

    // 2. AgentHubRemoteCard
    h.states = [];
    const cardTree = run(() => AgentHubRemoteCard({ store: baseStore, agentHub }));
    expect(findInsightsVerifiedLocalId(cardTree, AgentHubInsightsPanel)).toBe('runner-local-111111');

    // 3. OsmatSettingsPage (platform-gateway usage tab)
    vi.stubGlobal('document', { body: { nodeType: 1 } });
    const renderSettings = (OsmatSettingsPage as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    h.states = ['usage'];
    const settingsTree = run(() => renderSettings({
      isOpen: true,
      onClose: () => {},
      store: baseStore,
      agentHub,
      themeMode: 'light',
      onThemeModeChange: () => {},
      prefs: { notifications: { ntfyEnabled: false } } as never,
      updateUiPrefs: () => {},
      customMediaObjectUrl: null,
      onUploadCustomMedia: async () => {},
      onClearCustomMedia: async () => {},
    }));
    expect(findInsightsVerifiedLocalId(settingsTree)).toBe('runner-local-111111');
  });
});
