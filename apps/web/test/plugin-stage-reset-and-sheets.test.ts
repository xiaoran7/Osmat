/**
 * Behavioral regression suite for disabled plugin stage reset, OsmatRemoteHeader guards,
 * MagpiePluginSheet probe/key-mask/clearApiKey flows, and DovetPluginSheet validation/reload/probe flows.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DovetProbeResult, PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  effectIdx: number;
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
      h.effects[idx] = { fn, deps };
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
  };
});

import { DovetPluginSheet, type DovetPluginSheetProps } from '../src/components/DovetPluginSheet';
import { MagpiePluginSheet, type MagpiePluginSheetProps } from '../src/components/MagpiePluginSheet';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_DOVET_PUBLIC_CONFIG, probeDovetPlugin } from '../src/lib/dovetPluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG, type MagpieProbeOutcome } from '../src/lib/magpiePluginClient';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';
import {
  pruneDisabledPluginStageTrail,
  resolveEffectivePrimaryStage,
  useDisabledPluginStageReset,
  type StageTrailEntry,
} from '../src/utils/pluginStageGuard';
import { resolveWorkspaceDocumentTitle } from '../src/utils/useDocumentMetadata';

function createHarness(): HookHarness {
  return { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], prevDeps: [], cleanups: [], effectIdx: 0 };
}

function flushEffects(h: HookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const cleanup of h.cleanups) cleanup?.();
  h.cleanups = [];
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (cur === null || cur === undefined || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function makeMagpieConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'https://magpie.example.com',
    effectiveBaseUrl: 'https://magpie.example.com',
    hasApiKey: true,
    apiKeyMasked: 'mp-***9',
    ...overrides,
  };
}

function makeMagpieStore(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: makeMagpieConfig(),
    configLoaded: true,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: false,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 3, baseUrl: 'https://magpie.example.com' })),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
    ...overrides,
  };
}

function makeDovetConfig(overrides: Partial<PublicDovetPluginConfig> = {}): PublicDovetPluginConfig {
  return {
    ...DEFAULT_DOVET_PUBLIC_CONFIG,
    enabled: true,
    serverUrl: 'https://dovet.example.com',
    effectiveServerUrl: 'https://dovet.example.com',
    hasAuthCode: true,
    authCodePreview: 'dv-***4',
    ...overrides,
  };
}

function makeDovetStore(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: makeDovetConfig(),
    configLoaded: true,
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:test',
    roomPages: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'idle',
    loadingRoom: false,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: () => {},
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, serverUrl: 'https://dovet.example.com', latencyMs: 12, protocolVersion: 2, roomsCount: 2 })),
    refreshRoom: async () => {},
    refreshChannels: async () => {},
    loadOlderMessages: async () => {},
    sendText: async () => true,
    deliverFile: async () => true,
    uploadFiles: async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] }),
    pullMessageToWorkspace: async () => null,
    createChannel: async () => true,
    deleteChannel: async () => true,
    revokeMessage: async () => true,
    markRoomRead: () => {},
    ...overrides,
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Disabled plugin stage fallback, reset, and OsmatRemoteHeader guards', () => {
  it('resolves disabled plugin stages to local and restores Local Chat document title', () => {
    expect(resolveEffectivePrimaryStage('magpie', { magpieEnabled: false, dovetEnabled: true })).toBe('local');
    expect(resolveEffectivePrimaryStage('dovet', { magpieEnabled: true, dovetEnabled: false })).toBe('local');
    expect(resolveEffectivePrimaryStage('magpie', { magpieEnabled: true, dovetEnabled: false })).toBe('magpie');
    expect(resolveEffectivePrimaryStage('dovet', { magpieEnabled: false, dovetEnabled: true })).toBe('dovet');

    const title = resolveWorkspaceDocumentTitle({
      locale: 'zh',
      settingsOpen: false,
      primaryStage: resolveEffectivePrimaryStage('magpie', { magpieEnabled: false, dovetEnabled: false }),
      localSessionTitle: '本地会话 A',
    });
    expect(title).toBe('本地会话 A | Osmat');
  });

  it('preserves persisted stage before configLoaded, then resets stage and prunes stageTrail when disabled', () => {
    const h = createHarness();
    harnessBox.current = h;
    let stage: PrimaryStageId = 'magpie';
    const setPrimaryStage = vi.fn((next: PrimaryStageId) => { stage = next; });
    const stageTrail = { current: [{ stage: 'local' }, { stage: 'magpie' }, { stage: 'dovet' }] as StageTrailEntry[] };

    const renderReset = (magpieEnabled: boolean, magpieConfigLoaded: boolean, dovetEnabled: boolean, dovetConfigLoaded: boolean) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      useDisabledPluginStageReset({
        primaryStage: stage,
        setPrimaryStage,
        stageTrail,
        magpiePlugin: { config: { enabled: magpieEnabled }, configLoaded: magpieConfigLoaded },
        dovetPlugin: { config: { enabled: dovetEnabled }, configLoaded: dovetConfigLoaded },
      });
      flushEffects(h);
    };

    // Cold start before initial config loads: default enabled=false must NOT wipe persisted 'magpie' stage
    renderReset(false, false, false, false);
    expect(stage).toBe('magpie');
    expect(setPrimaryStage).not.toHaveBeenCalled();

    // Config loads with magpie enabled -> stays on 'magpie'
    renderReset(true, true, true, true);
    expect(stage).toBe('magpie');

    // Disabling magpie transitions true -> false -> resets primaryStage to 'local' and prunes 'magpie' from trail
    renderReset(false, true, true, true);
    expect(stage).toBe('local');
    expect(stageTrail.current).toEqual([{ stage: 'local' }, { stage: 'dovet' }]);

    // Confirming dovet disabled after initial load prunes 'dovet' and resets active dovet stage
    stage = 'dovet';
    renderReset(false, true, false, true);
    expect(stage).toBe('local');
    expect(stageTrail.current).toEqual([{ stage: 'local' }]);
    expect(pruneDisabledPluginStageTrail([{ stage: 'local' }, { stage: 'magpie' }], { magpieConfirmedDisabled: true, dovetConfirmedDisabled: false }))
      .toEqual([{ stage: 'local' }]);
  });

  it('guards inMagpie and inDovet in OsmatRemoteHeader so disabled plugins render Local Chat session & Find action', () => {
    const store = {
      activeSession: { sessionId: 'sess-local', title: '本地研发对话' },
      checkpoints: [],
      pendingApproval: null,
      streamingRun: null,
      sidebarCollapsed: false,
      rightSidebarOpen: false,
      rightSidebarTab: 'overview',
      findInChatOpen: false,
      drawerOpen: false,
      hostCapabilities: { platform: 'linux' },
      connectionMode: 'server-hub',
      setFindInChatOpen: () => {},
      exportSessionMarkdown: async () => {},
      openContextSidebar: () => {},
      openWelcome: () => {},
      toggleSidebarCollapsed: () => {},
      setRightSidebarOpen: () => {},
      setDrawerOpen: () => {},
    } as unknown as OsmatProductStore;

    const magpieDisabledHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
          dovetPlugin: makeDovetStore({ config: makeDovetConfig({ enabled: false }) }),
          primaryStage: 'magpie',
          onSwitchStage: () => {},
          onOpenRemoteSession: () => {},
          isMobile: false,
          inTauriHost: false,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(magpieDisabledHtml).toContain('本地研发对话');
    expect(magpieDisabledHtml).toContain('Ctrl+F');
    expect(magpieDisabledHtml).not.toContain('Magpie 控制台');

    const dovetDisabledHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store,
          magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
          dovetPlugin: makeDovetStore({ config: makeDovetConfig({ enabled: false }) }),
          primaryStage: 'dovet',
          onSwitchStage: () => {},
          onOpenRemoteSession: () => {},
          isMobile: false,
          inTauriHost: false,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(dovetDisabledHtml).toContain('本地研发对话');
    expect(dovetDisabledHtml).not.toContain('Dovet 跨端互传');
  });
});

describe('MagpiePluginSheet probe invalidation, primary key mask hiding, and clearApiKey', () => {
  it('hides primary key mask when unchecking reusePrimary, supports clearApiKey on probe/save, and aborts probes on edit', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const probeSignals: Array<AbortSignal | undefined> = [];
    const probeDrafts: Array<Record<string, unknown> | undefined> = [];
    const probeDeferred = createDeferred<MagpieProbeOutcome>();
    const saveConfig = vi.fn(async () => true);
    const probeConnection = vi.fn(async (draft?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      probeDrafts.push(draft);
      probeSignals.push(opts?.signal);
      if (probeSignals.length === 1) return probeDeferred.promise;
      return { ok: true, modelsCount: 2, baseUrl: 'https://custom.magpie.example' };
    });

    const renderSheet = (props: MagpiePluginSheetProps) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const tree = MagpiePluginSheet(props);
      flushEffects(h);
      return tree;
    };

    // 1. Saved config uses reusePrimaryEndpoint=true with primary key mask -> unchecking reusePrimary must hide primary mask
    const primaryReuseStore = makeMagpieStore({
      config: makeMagpieConfig({ reusePrimaryEndpoint: true, hasApiKey: true, apiKeyMasked: 'sk-primary-***' }),
      saveConfig,
      probeConnection,
    });
    let tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      magpiePlugin: primaryReuseStore,
      onToast: () => {},
      onOpenTelemetry: () => {},
    });

    const switches = findElements(tree, (el) => typeof el.props.onChange === 'function' && 'checked' in el.props);
    expect(switches).toHaveLength(2);
    // Uncheck reusePrimary
    (switches[1]!.props.onChange as (next: boolean) => void)(false);
    tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      magpiePlugin: primaryReuseStore,
      onToast: () => {},
      onOpenTelemetry: () => {},
    });
    const passwordInput1 = findElements(tree, (el) => el.type === 'input' && el.props.type === 'password')[0]!;
    expect(passwordInput1.props.placeholder).toBe('粘贴 Magpie 访问密钥');
    expect(findElements(tree, (el) => el.type === 'span' && el.props.children === 'sk-primary-***')).toHaveLength(0);
    expect(findElements(tree, (el) => el.type === 'button' && el.props.children === '清除已存密钥')).toHaveLength(0);

    // 2. Saved custom key config -> shows mask pill + clear button; editing aborts in-flight probe and clears verdict; clearApiKey forwards true
    unmountHarness(h);
    const h2 = createHarness();
    harnessBox.current = h2;
    const renderSheet2 = (props: MagpiePluginSheetProps) => {
      h2.stateIdx = 0;
      h2.refIdx = 0;
      h2.effectIdx = 0;
      const t = MagpiePluginSheet(props);
      flushEffects(h2);
      return t;
    };
    const customKeyStore = makeMagpieStore({
      config: makeMagpieConfig({ reusePrimaryEndpoint: false, hasApiKey: true, apiKeyMasked: 'mp-custom-***' }),
      saveConfig,
      probeConnection,
    });
    const baseProps: MagpiePluginSheetProps = {
      open: true,
      inline: true,
      onClose: () => {},
      magpiePlugin: customKeyStore,
      onToast: () => {},
      onOpenTelemetry: () => {},
    };
    tree = renderSheet2(baseProps);
    expect(findElements(tree, (el) => el.type === 'span' && el.props.children === 'mp-custom-***')).toHaveLength(1);
    const clearBtn = findElements(tree, (el) => el.type === 'button' && el.props.children === '清除已存密钥')[0]!;
    const probeBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'btn btn-subtle')[0]!;

    // Start in-flight probe
    const inFlightPromise = (probeBtn.props.onClick as () => Promise<void>)();
    expect(probeSignals[0]?.aborted).toBe(false);

    // Editing baseUrl aborts active probe immediately
    const urlInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    (urlInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'https://custom.magpie.example' } });
    expect(probeSignals[0]?.aborted).toBe(true);
    probeDeferred.resolve({ ok: false, message: 'stale' });
    await inFlightPromise;

    tree = renderSheet2(baseProps);
    expect(findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('mp-probe-box'))).toHaveLength(0);

    // Click clearApiKey -> hides pill/clear button, forwards clearApiKey: true to probeConnection & saveConfig
    (clearBtn.props.onClick as () => void)();
    tree = renderSheet2(baseProps);
    expect(findElements(tree, (el) => el.type === 'span' && el.props.children === 'mp-custom-***')).toHaveLength(0);
    expect(findElements(tree, (el) => el.type === 'button' && el.props.children === '清除已存密钥')).toHaveLength(0);

    const probeBtn2 = findElements(tree, (el) => el.type === 'button' && el.props.className === 'btn btn-subtle')[0]!;
    await (probeBtn2.props.onClick as () => Promise<void>)();
    expect(probeDrafts[1]).toMatchObject({ reusePrimaryEndpoint: false, baseUrl: 'https://custom.magpie.example', clearApiKey: true });

    const form = findElements(tree, (el) => el.type === 'form')[0]!;
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://custom.magpie.example',
      clearApiKey: true,
    }));
  });
});

describe('DovetPluginSheet noValidate, dirtyRef reload guard, probe abort, and ARIA alert role', () => {
  it('supports disabling with invalid URL, preserves unsaved edits across config reloads, aborts racing probes, and sets role=alert on failure', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const firstDeferred = createDeferred<DovetProbeResult>();
    const secondDeferred = createDeferred<DovetProbeResult>();
    const signals: Array<AbortSignal | undefined> = [];
    const saveConfig = vi.fn(async () => true);
    const probeConnection = vi.fn(async (_draft?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      signals.push(opts?.signal);
      return signals.length === 1 ? firstDeferred.promise : secondDeferred.promise;
    });

    const renderSheet = (props: DovetPluginSheetProps) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const t = DovetPluginSheet(props);
      flushEffects(h);
      return t;
    };

    const dovetStore = makeDovetStore({ saveConfig, probeConnection });
    let tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      dovetPlugin: dovetStore,
      onToast: () => {},
      onOpenDovetStage: () => {},
    });

    // 1. Form has noValidate
    const form = findElements(tree, (el) => el.type === 'form')[0]!;
    expect(form.props.noValidate).toBe(true);

    // 2. Edit serverUrl to malformed URL and toggle enabled OFF
    const switches = findElements(tree, (el) => typeof el.props.onChange === 'function' && 'checked' in el.props);
    (switches[0]!.props.onChange as (next: boolean) => void)(false);
    const urlInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    (urlInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'not-a-valid-url' } });

    // 3. Background config reload arrives while form is dirty -> must NOT overwrite unsaved edits
    const reloadedStore = makeDovetStore({
      config: makeDovetConfig({ enabled: true, serverUrl: 'https://reloaded.example.com' }),
      saveConfig,
      probeConnection,
    });
    tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      dovetPlugin: reloadedStore,
      onToast: () => {},
      onOpenDovetStage: () => {},
    });
    const urlAfterReload = findElements(tree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    expect(urlAfterReload.props.value).toBe('not-a-valid-url');

    // 4. Rapid probe clicks cancel earlier probe & failed probe renders role="alert"
    const probeBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'btn btn-subtle')[0]!;
    (probeBtn.props.onClick as () => void)();
    (probeBtn.props.onClick as () => void)();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    secondDeferred.resolve({ ok: false, serverUrl: 'not-a-valid-url', latencyMs: 5, error: 'INVALID_URL', message: '无效地址' });
    firstDeferred.resolve({ ok: true, serverUrl: 'https://stale.example.com', latencyMs: 1 });
    await new Promise((r) => setTimeout(r, 0));

    tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      dovetPlugin: reloadedStore,
      onToast: () => {},
      onOpenDovetStage: () => {},
    });
    const probeCard = findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dovet-probe-card'))[0]!;
    expect(probeCard.props.role).toBe('alert');

    // Editing serverUrl clears stale probeResult
    const urlInput2 = findElements(tree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    (urlInput2.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'not-a-valid-url' } });
    tree = renderSheet({
      open: true,
      inline: true,
      onClose: () => {},
      dovetPlugin: reloadedStore,
      onToast: () => {},
      onOpenDovetStage: () => {},
    });
    expect(findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dovet-probe-card'))).toHaveLength(0);

    // 5. Submit succeeds with enabled: false even with malformed URL
    const formAfter = findElements(tree, (el) => el.type === 'form')[0]!;
    (formAfter.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
      enabled: false,
      serverUrl: 'not-a-valid-url',
    }));
  });

  it('forwards AbortSignal in probeDovetPlugin and reports ABORTED when cancelled', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      seenSignal = init?.signal;
      controller.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });

    const result = await probeDovetPlugin({ serverUrl: 'https://dovet.example.com' }, { signal: controller.signal });
    expect(seenSignal).toBeDefined();
    expect(result.ok).toBe(false);
    expect(result.error).toBe('ABORTED');
  });
});
