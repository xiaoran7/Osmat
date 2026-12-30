/**
 * Regression tests for:
 * - ContextHostTelemetryCard clearing stale localRunnerReadiness & localRunnerId on HTTP error, network failure, and probe timeout
 * - ContextHostTelemetryCard excluding browser-local mode from local-host probing and false-online "This PC" dot
 * - Wake / visibilitychange / online refresh subscriptions & unmount cleanup in ContextHostTelemetryCard and AgentHubRunnerSidecarCard
 * - SettingsSystemPanel bounded IPC timeouts for setDesktopRunnerAutoStart and setDesktopLaunchAtLogin
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const callbacks: Array<{ fn: unknown; deps: unknown[] | undefined }> = [];
  const effectDeps: Array<unknown[] | undefined> = [];
  const effectCleanups: Array<(() => void) | null> = [];
  const pendingEffects: Array<{ idx: number; fn: () => void | (() => void) }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let callbackCursor = 0;
  let effectCursor = 0;
  return {
    reset() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = null;
      }
      states.length = 0;
      refs.length = 0;
      callbacks.length = 0;
      effectDeps.length = 0;
      effectCleanups.length = 0;
      pendingEffects.length = 0;
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
      pendingEffects.length = 0;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setter];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const idx = callbackCursor++;
      const prev = callbacks[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        callbacks[idx] = { fn, deps: deps ? [...deps] : undefined };
      }
      return callbacks[idx].fn as T;
    },
    useMemo<T>(factory: () => T): T {
      return factory();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++;
      const prev = effectDeps[idx];
      const changed =
        !deps ||
        !prev ||
        deps.length !== prev.length ||
        deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        effectDeps[idx] = deps ? [...deps] : undefined;
        pendingEffects.push({ idx, fn });
      }
    },
    flushEffects() {
      const batch = pendingEffects.splice(0, pendingEffects.length);
      for (const item of batch) {
        effectCleanups[item.idx]?.();
        const cleanup = item.fn();
        effectCleanups[item.idx] = typeof cleanup === 'function' ? cleanup : null;
      }
    },
    unmount() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = null;
      }
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: hookHarness.useState,
    useRef: hookHarness.useRef,
    useCallback: hookHarness.useCallback,
    useMemo: hookHarness.useMemo,
    useEffect: hookHarness.useEffect,
  };
});

vi.mock('../src/state/useHostTelemetry', () => ({
  useHostTelemetry: () => ({
    snapshot: null,
    loading: false,
    errorMsg: '',
    showStale: false,
    refresh: vi.fn(),
  }),
}));

import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import { SettingsSystemPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsSwitchRow } from '../src/components/Primitives';
import { RUNNER_ACTION_TIMEOUT_MS } from '../src/components/runnerSidecarHelpers';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

function createEventEnv(tauriInvoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const docObj = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener(type: string, fn: () => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const winObj: Record<string, unknown> = {
    location: new URL('http://127.0.0.1:4390/'),
    addEventListener(type: string, fn: () => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
  };
  if (tauriInvoke) {
    winObj.__TAURI_INTERNALS__ = { invoke: tauriInvoke };
  }
  vi.stubGlobal('document', docObj);
  vi.stubGlobal('window', winObj);
  return {
    winListeners,
    docListeners,
    setVisibility(state: 'visible' | 'hidden') {
      docObj.visibilityState = state;
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
    },
    fireWindowEvent(type: string) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn();
    },
  };
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    selectedWorkspacePath: 'C:\\Work\\repo',
    androidStatus: null,
    osmatHome: { rootDir: '~/.Osmat' },
    pushToast: vi.fn(),
    setSettingsOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    settings: {
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-1',
      agentHubBaseUrl: 'https://hub.example.test',
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ContextHostTelemetryCard stale readiness clearing and browser-local exclusion', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('clears localRunnerReadiness and localRunnerId on HTTP 500, network error, and 10s probe timeout', async () => {
    vi.useFakeTimers();
    const readyRunner = {
      running: true,
      deviceId: 'runner-local-1',
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
    };
    let mode: 'ok' | 'http500' | 'network' | 'hang' | 'bodyHang' = 'ok';
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (mode === 'ok') {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, runner: readyRunner }), { status: 200 }));
      }
      if (mode === 'http500') {
        return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }));
      }
      if (mode === 'network') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      if (mode === 'bodyHang') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise(() => undefined),
        } as unknown as Response);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = makeStore();
    const agentHub = {
      runners: [{ id: 'runner-local-1', deviceName: 'My-PC', online: true }],
      sessions: [],
      activeRunner: null,
    } as unknown as AgentHubGlobalStore;
    const onOpenRunner = vi.fn();

    const renderCard = () => {
      hookHarness.beginRender();
      const tree = ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: onOpenRunner });
      hookHarness.flushEffects();
      return tree;
    };

    const getRunnerLink = (tree: unknown) =>
      findButtons(tree).find((b) => b.props.className === 'ctx-host-runner-link')!;

    // 1) Initial probe succeeds -> ready green dot & localRunnerId deduplicates My-PC (no switcher)
    renderCard();
    await vi.advanceTimersByTimeAsync(0);
    let tree = renderCard();
    expect(getText(getRunnerLink(tree))).toContain('osmat-runner 运行中 · 供手机直连');
    expect(findElements(getRunnerLink(tree), (el) => String(el.props?.className ?? '').includes('online'))).toHaveLength(1);
    expect(findElements(tree, (el) => el.props?.className === 'ctx-host-switcher')).toHaveLength(0);

    // 2) Non-200 HTTP response -> clears readiness dot and localRunnerId (switcher reappears with local-host + remote)
    mode = 'http500';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).not.toContain('供手机直连');
    expect(findElements(getRunnerLink(tree), (el) => String(el.props?.className ?? '').includes('online'))).toHaveLength(0);
    expect(findElements(tree, (el) => el.props?.className === 'ctx-host-switcher')).toHaveLength(1);

    // 3) Re-establish ready, then fail with network error -> clears readiness & localRunnerId
    mode = 'ok';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).toContain('osmat-runner 运行中 · 供手机直连');

    mode = 'network';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).not.toContain('供手机直连');
    expect(findElements(getRunnerLink(tree), (el) => String(el.props?.className ?? '').includes('online'))).toHaveLength(0);

    // 4) Re-establish ready, then stall fetch past 10s timeout -> clears readiness
    mode = 'ok';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).toContain('osmat-runner 运行中 · 供手机直连');

    mode = 'hang';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(10_001);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).not.toContain('供手机直连');
    expect(findElements(getRunnerLink(tree), (el) => String(el.props?.className ?? '').includes('online'))).toHaveLength(0);

    // 5) Re-establish ready, then stall res.json() body past 10s timeout -> clears readiness
    mode = 'ok';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).toContain('osmat-runner 运行中 · 供手机直连');

    mode = 'bodyHang';
    (findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(10_001);
    tree = renderCard();
    expect(getText(getRunnerLink(tree))).not.toContain('供手机直连');
    expect(findElements(getRunnerLink(tree), (el) => String(el.props?.className ?? '').includes('online'))).toHaveLength(0);
  });

  it('excludes browser-local from canQueryLocalHost so it never probes or renders a green This PC dot', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const store = makeStore({ connectionMode: 'browser-local', hostCapabilities: { platform: 'browser' } as OsmatProductStore['hostCapabilities'] });
    const agentHub = { runners: [], sessions: [], activeRunner: null } as unknown as AgentHubGlobalStore;
    const onBindWorkstation = vi.fn();

    hookHarness.beginRender();
    const tree = ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn(), onBindWorkstation });
    hookHarness.flushEffects();
    await new Promise((r) => setTimeout(r, 0));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(findElements(tree, (el) => String(el.props?.className ?? '').includes('remote-status-dot online'))).toHaveLength(0);
    expect(getText(tree)).not.toContain('本机电脑');
    const bind = findButtons(tree).find(button => getText(button) === '前往绑定工作站');
    expect(bind).toBeDefined();
    (bind!.props.onClick as () => void)();
    expect(onBindWorkstation).toHaveBeenCalledOnce();
  });
});

describe('Wake, visibilitychange, and online refresh subscriptions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('re-probes ContextHostTelemetryCard on OSMAT_POWER_RESUMED_EVENT, visible visibilitychange, and online, and cleans up on unmount', async () => {
    const env = createEventEnv();
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            runner: { running: true, deviceId: 'r-1', boundGateway: 'https://hub.example.test', remoteConnected: true },
          }),
          { status: 200 },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const store = makeStore();
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hidden visibilitychange must NOT trigger a probe
    env.setVisibility('hidden');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible visibilitychange triggers a probe
    env.setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Window online triggers a probe
    env.fireWindowEvent('online');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Power resume event triggers a probe
    env.fireWindowEvent(OSMAT_POWER_RESUMED_EVENT);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Unmount removes all listeners
    hookHarness.unmount();
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    expect(env.winListeners.get('online')?.size ?? 0).toBe(0);
    expect(env.winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(0);

    env.fireWindowEvent(OSMAT_POWER_RESUMED_EVENT);
    env.fireWindowEvent('online');
    env.setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reloads AgentHubRunnerSidecarCard status on OSMAT_POWER_RESUMED_EVENT, visible visibilitychange, and online, and cleans up on unmount', async () => {
    const env = createEventEnv();
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true, runner: makeStatus() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const store = makeStore();
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    env.setVisibility('hidden');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    env.setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    env.fireWindowEvent('online');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    env.fireWindowEvent(OSMAT_POWER_RESUMED_EVENT);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    hookHarness.unmount();
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    expect(env.winListeners.get('online')?.size ?? 0).toBe(0);
    expect(env.winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(0);

    env.fireWindowEvent(OSMAT_POWER_RESUMED_EVENT);
    env.fireWindowEvent('online');
    env.setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('SettingsSystemPanel bounded IPC toggle timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('times out stalled setDesktopRunnerAutoStart and setDesktopLaunchAtLogin, rolls back state, unlocks switches, and surfaces timeout errors', async () => {
    vi.useFakeTimers();
    let stallToggles = true;
    const invokeMock = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_runner_status') {
        return Promise.resolve(makeStatus({ autoStartWithOsmat: true, launchAtLogin: false }));
      }
      if (cmd === 'osmat_runner_set_auto_start') {
        if (stallToggles) return new Promise(() => undefined);
        return Promise.resolve(makeStatus({ autoStartWithOsmat: Boolean(args?.enabled) }));
      }
      if (cmd === 'osmat_set_launch_at_login') {
        if (stallToggles) return new Promise(() => undefined);
        return Promise.resolve(Boolean(args?.enabled));
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    createEventEnv(invokeMock);

    const pushToast = vi.fn();
    const store = makeStore({ pushToast });
    const renderPanel = () => {
      hookHarness.beginRender();
      const tree = SettingsSystemPanel({
        store,
        inTauriHost: true,
        prefs: DEFAULT_UI_PREFS,
        updateUiPrefs: vi.fn(),
        resetAppearance: vi.fn().mockResolvedValue(undefined),
      });
      hookHarness.flushEffects();
      return tree;
    };

    const getSwitches = (tree: unknown) => {
      const switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
      return {
        autoStart: switches.find((s) => String(s.props.title ?? '').includes('osmat-runner'))!,
        launchAtLogin: switches.find((s) => String(s.props.title ?? '').includes('开机静默启动'))!,
      };
    };

    renderPanel();
    await vi.advanceTimersByTimeAsync(0);
    let tree = renderPanel();
    let { autoStart, launchAtLogin } = getSwitches(tree);
    expect(autoStart.props.checked).toBe(true);
    expect(launchAtLogin.props.checked).toBe(false);

    // 1) Stall runnerAutoStart toggle -> busy while pending, then rolls back & unlocks at timeout
    const autoStartPromise = (autoStart.props.onChange as (on: boolean) => Promise<void>)(false);
    tree = renderPanel();
    ({ autoStart } = getSwitches(tree));
    expect(autoStart.props.disabled).toBe(true);
    expect(autoStart.props.checked).toBe(false);

    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await autoStartPromise;
    tree = renderPanel();
    ({ autoStart } = getSwitches(tree));
    expect(autoStart.props.disabled).toBe(false);
    expect(autoStart.props.checked).toBe(true);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('桌面端调用超时'));

    // 2) Stall launchAtLogin toggle -> rolls back & unlocks at timeout
    ({ launchAtLogin } = getSwitches(tree));
    const loginPromise = (launchAtLogin.props.onChange as (on: boolean) => Promise<void>)(true);
    tree = renderPanel();
    ({ launchAtLogin } = getSwitches(tree));
    expect(launchAtLogin.props.disabled).toBe(true);
    expect(launchAtLogin.props.checked).toBe(true);

    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await loginPromise;
    tree = renderPanel();
    ({ launchAtLogin } = getSwitches(tree));
    expect(launchAtLogin.props.disabled).toBe(false);
    expect(launchAtLogin.props.checked).toBe(false);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('桌面端调用超时'));

    // 3) Once IPC recovers, toggle succeeds cleanly
    stallToggles = false;
    (launchAtLogin.props.onChange as (on: boolean) => void)(true);
    await vi.advanceTimersByTimeAsync(0);
    tree = renderPanel();
    ({ launchAtLogin } = getSwitches(tree));
    expect(launchAtLogin.props.checked).toBe(true);
    expect(launchAtLogin.props.disabled).toBe(false);
  });

  it('suppresses timeout toast when SettingsSystemPanel unmounts during a stalled IPC toggle', async () => {
    vi.useFakeTimers();
    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') return Promise.resolve(makeStatus());
      if (cmd === 'osmat_runner_set_auto_start') return new Promise(() => undefined);
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    createEventEnv(invokeMock);

    const pushToast = vi.fn();
    const store = makeStore({ pushToast });
    hookHarness.beginRender();
    const tree = SettingsSystemPanel({
      store,
      inTauriHost: true,
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: vi.fn(),
      resetAppearance: vi.fn().mockResolvedValue(undefined),
    });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    const autoStart = findElements(tree, (el) => el.type === SettingsSwitchRow).find((s) =>
      String(s.props.title ?? '').includes('osmat-runner'),
    )!;
    const togglePromise = (autoStart.props.onChange as (on: boolean) => Promise<void>)(false);
    hookHarness.unmount();
    await togglePromise;
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    expect(pushToast).not.toHaveBeenCalled();
  });
});
