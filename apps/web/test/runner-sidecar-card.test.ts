/**
 * Regression tests for AgentHubRunnerSidecarCard:
 * - Accurate remote-offline warning badge (`pill-warn` + `本地运行 · 远程离线`) when `managed_running` && `remoteConnected === false`
 * - Preserved green badge (`pill-ok` + `内置运行中`) when `remoteConnected` is `true`, `null`, or `undefined`
 * - Normalized gateway URL comparison & one-click re-bind button with `{ forceRebind: true }`
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectPrevDeps: unknown[] | undefined;
  let pendingEffect: (() => void | (() => void)) | null = null;
  let effectCleanup: (() => void) | null = null;
  return {
    reset() {
      effectCleanup?.();
      effectCleanup = null;
      states.length = 0;
      refs.length = 0;
      stateCursor = 0;
      refCursor = 0;
      effectPrevDeps = undefined;
      pendingEffect = null;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      pendingEffect = null;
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
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const changed =
        !deps ||
        !effectPrevDeps ||
        deps.length !== effectPrevDeps.length ||
        deps.some((d, i) => !Object.is(d, effectPrevDeps![i]));
      if (changed) {
        effectPrevDeps = deps ? [...deps] : undefined;
        pendingEffect = fn;
      }
    },
    flushEffect() {
      const fn = pendingEffect;
      pendingEffect = null;
      if (fn) {
        effectCleanup?.();
        const cleanup = fn();
        effectCleanup = typeof cleanup === 'function' ? cleanup : null;
      }
    },
    unmount() {
      effectCleanup?.();
      effectCleanup = null;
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
    useEffect: hookHarness.useEffect,
  };
});

import {
  AgentHubRunnerSidecarCard,
  executeAutoBindRunner,
  isGatewayMismatch,
  normalizeGatewayUrl,
  requestAutoBindRunner,
  resolveRunnerBindAction,
  resolveRunnerStateBadge,
} from '../src/components/AgentHubRunnerSidecarCard';
import type { OsmatProductStore } from '../src/types/product';
import {
  resolveLocalRunnerReadiness,
  resolveLocalRunnerReadinessDisplay,
} from '../src/components/ContextHostTelemetryCard';
import {
  getDesktopOsmatRunnerStatus,
  getDesktopOsmatRunnerStatusResult,
  type DesktopOsmatRunnerStatus,
} from '../src/utils/tauriHostBridge';
import { IconAlertFence } from '../src/components/Icons';
import { SettingsSwitchRow } from '../src/components/Primitives';
import { WindowsControlPanel } from '../src/components/WindowsControlPanel';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

describe('AgentHubRunnerSidecarCard offline badge and gateway re-bind', () => {
  it('renders pill-warn when managed_running and remoteConnected is false', () => {
    const badge = resolveRunnerStateBadge(makeStatus({ state: 'managed_running', remoteConnected: false }));
    expect(badge).toEqual({ cls: 'pill-warn', label: '本地运行 · 远程离线' });
  });

  it('preserves pill-ok when managed_running and remoteConnected is true, null, or undefined', () => {
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: true }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: null }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: undefined }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
  });

  it('shows warning offline badge for external_running when remoteConnected is false and preserves other badges', () => {
    expect(resolveRunnerStateBadge(makeStatus({ state: 'external_running', remoteConnected: false }))).toEqual({
      cls: 'pill-warn',
      label: '外部运行 · 远程离线',
    });
    for (const remoteConnected of [true, null, undefined] as const) {
      expect(resolveRunnerStateBadge(makeStatus({ state: 'external_running', remoteConnected }))).toEqual({
        cls: 'pill-warn',
        label: '检测到外部独立 Runner',
      });
    }
    expect(resolveRunnerStateBadge(makeStatus({ state: 'stopped', running: false }))).toEqual({
      cls: 'pill-muted',
      label: '已内置 · 待启动',
    });
    expect(resolveRunnerStateBadge(makeStatus({ state: 'binary_missing', running: false, binaryFound: false }))).toEqual({
      cls: 'pill-danger',
      label: '未检测到 osmat-runner',
    });
  });

  it('resolves rebind action with forceRebind: true for same-gateway remoteConnected=false runners as well as unbound and mismatched gateways', () => {
    expect(resolveRunnerBindAction(makeStatus({ boundGateway: null, remoteConnected: false }), true, 'https://hub.example.test')).toEqual({
      forceRebind: false,
      idleLabel: '复用平台账号一键绑定',
      busyLabel: '绑定中…',
    });
    expect(resolveRunnerBindAction(makeStatus({ boundGateway: 'https://old.example.test', remoteConnected: true }), true, 'https://new.example.test')).toEqual({
      forceRebind: true,
      idleLabel: '重新绑定当前网关',
      busyLabel: '重新绑定中…',
    });
    // Revoked / account-switched on same gateway: boundGateway matches, remoteConnected === false
    expect(resolveRunnerBindAction(makeStatus({ state: 'managed_running', boundGateway: 'https://hub.example.test', remoteConnected: false }), true, 'https://hub.example.test')).toEqual({
      forceRebind: true,
      idleLabel: '重新绑定当前网关',
      busyLabel: '重新绑定中…',
    });
    expect(resolveRunnerBindAction(makeStatus({ state: 'external_running', boundGateway: 'https://hub.example.test', remoteConnected: false }), true, 'https://hub.example.test')).toEqual({
      forceRebind: true,
      idleLabel: '重新绑定当前网关',
      busyLabel: '重新绑定中…',
    });
    // Online or unknown on same gateway -> button hidden
    expect(resolveRunnerBindAction(makeStatus({ boundGateway: 'https://hub.example.test', remoteConnected: true }), true, 'https://hub.example.test')).toBeNull();
    expect(resolveRunnerBindAction(makeStatus({ boundGateway: 'https://hub.example.test', remoteConnected: null }), true, 'https://hub.example.test')).toBeNull();
    expect(resolveRunnerBindAction(makeStatus({ boundGateway: 'https://hub.example.test', remoteConnected: false }), false, 'https://hub.example.test')).toBeNull();
  });

  it('normalizes gateway URLs by trimming whitespace, lowercasing scheme/host, and stripping trailing slashes', () => {
    expect(normalizeGatewayUrl('  HTTPS://Hub.Example.TEST/  ')).toBe('https://hub.example.test');
    expect(normalizeGatewayUrl('https://hub.example.test:3443/v3///')).toBe('https://hub.example.test:3443/v3');
    expect(normalizeGatewayUrl('HTTP://127.0.0.1:3430/')).toBe('http://127.0.0.1:3430');
    expect(normalizeGatewayUrl('')).toBe('');
    expect(normalizeGatewayUrl(null)).toBe('');
    expect(normalizeGatewayUrl(undefined)).toBe('');
  });

  it('detects gateway mismatch only when both URLs are present and differ after normalization', () => {
    expect(isGatewayMismatch('https://old.example.test/', 'https://new.example.test')).toBe(true);
    expect(isGatewayMismatch('  HTTPS://Hub.Example.Test/ ', 'https://hub.example.test')).toBe(false);
    expect(isGatewayMismatch(null, 'https://hub.example.test')).toBe(false);
    expect(isGatewayMismatch('https://hub.example.test', '')).toBe(false);
  });

  it('sends forceRebind: true to POST /v1/desktop/osmat-runner/auto-bind when re-binding a mismatched gateway', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, message: 'rebound' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const rebindRes = await requestAutoBindRunner(true, fetchMock);
    expect(rebindRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/desktop/osmat-runner/auto-bind');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ forceRebind: true });

    const firstBindRes = await requestAutoBindRunner(false, fetchMock);
    expect(firstBindRes.ok).toBe(true);
    const [, firstInit] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(firstInit.body))).toEqual({});
  });

  it('preserves Tauri IPC status on auto-bind by calling loadStatus instead of setStatus(data.status)', async () => {
    const startDesktopRunner = vi.fn();
    const setStatus = vi.fn();
    const loadStatus = vi.fn(async () => undefined);
    const pushToast = vi.fn();
    const nodeHubPayload = makeStatus({
      state: 'external_running',
      managedByOsmat: false,
      pid: null,
      autoStartWithOsmat: undefined,
      launchAtLogin: undefined,
    });
    const requestAutoBind = vi.fn(async () => ({
      ok: true,
      statusCode: 200,
      status: nodeHubPayload,
      message: 'bound',
    }));

    await executeAutoBindRunner({
      inTauri: true,
      currentStatus: makeStatus({ running: true, boundGateway: null }),
      workspacePath: 'C:\\repo',
      forceRebind: false,
      startDesktopRunner,
      requestAutoBind,
      setStatus,
      loadStatus,
      pushToast,
    });

    expect(startDesktopRunner).not.toHaveBeenCalled();
    expect(requestAutoBind).toHaveBeenCalledWith(false);
    expect(setStatus).not.toHaveBeenCalled();
    expect(loadStatus).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('bound');
  });

  it('starts stopped Tauri runner before auto-bind and aborts without calling auto-bind if start fails', async () => {
    const stoppedStatus = makeStatus({ state: 'stopped', running: false, managedByOsmat: false, pid: null });
    const startedStatus = makeStatus({ state: 'managed_running', running: true, managedByOsmat: true, pid: 9001 });
    const nodeHubStatus = makeStatus({ state: 'external_running', managedByOsmat: false, pid: null });

    // 1) Start fails -> updates status from start response, pushes toast, skips requestAutoBind
    const failedStart = vi.fn(async () => ({
      ok: false,
      status: { ...stoppedStatus, lastError: 'port 4200 occupied' },
      message: 'port 4200 occupied',
    }));
    const requestAutoBindFail = vi.fn();
    const setStatusFail = vi.fn();
    const loadStatusFail = vi.fn(async () => undefined);
    const pushToastFail = vi.fn();

    await executeAutoBindRunner({
      inTauri: true,
      currentStatus: stoppedStatus,
      workspacePath: 'C:\\repo',
      forceRebind: false,
      startDesktopRunner: failedStart,
      requestAutoBind: requestAutoBindFail,
      setStatus: setStatusFail,
      loadStatus: loadStatusFail,
      pushToast: pushToastFail,
    });

    expect(failedStart).toHaveBeenCalledWith('C:\\repo');
    expect(setStatusFail).toHaveBeenCalledWith({ ...stoppedStatus, lastError: 'port 4200 occupied' });
    expect(pushToastFail).toHaveBeenCalledWith('port 4200 occupied');
    expect(requestAutoBindFail).not.toHaveBeenCalled();
    expect(loadStatusFail).not.toHaveBeenCalled();

    // 2) Start succeeds -> calls requestAutoBind, refreshes via loadStatus, never applies Node Hub data.status
    const okStart = vi.fn(async () => ({ ok: true, status: startedStatus, message: 'started' }));
    const requestAutoBindOk = vi.fn(async () => ({
      ok: true,
      statusCode: 200,
      status: nodeHubStatus,
      message: 'bound ok',
    }));
    const setStatusOk = vi.fn();
    const loadStatusOk = vi.fn(async () => undefined);
    const pushToastOk = vi.fn();

    await executeAutoBindRunner({
      inTauri: true,
      currentStatus: stoppedStatus,
      workspacePath: 'C:\\repo',
      forceRebind: true,
      startDesktopRunner: okStart,
      requestAutoBind: requestAutoBindOk,
      setStatus: setStatusOk,
      loadStatus: loadStatusOk,
      pushToast: pushToastOk,
    });

    expect(okStart).toHaveBeenCalledWith('C:\\repo');
    expect(requestAutoBindOk).toHaveBeenCalledWith(true);
    expect(setStatusOk).toHaveBeenCalledTimes(1);
    expect(setStatusOk).toHaveBeenCalledWith(startedStatus);
    expect(loadStatusOk).toHaveBeenCalledTimes(1);
    expect(pushToastOk).toHaveBeenCalledWith('bound ok');
  });

  it('applies data.status directly in non-Tauri Web/Server mode', async () => {
    const webStatus = makeStatus({ supervisedBy: 'osmat-server', boundGateway: 'https://hub.example.test' });
    const setStatus = vi.fn();
    const loadStatus = vi.fn(async () => undefined);
    const pushToast = vi.fn();
    const startDesktopRunner = vi.fn();

    await executeAutoBindRunner({
      inTauri: false,
      currentStatus: makeStatus({ running: false, state: 'stopped' }),
      forceRebind: false,
      startDesktopRunner,
      requestAutoBind: vi.fn(async () => ({ ok: true, statusCode: 200, status: webStatus, message: 'web bound' })),
      setStatus,
      loadStatus,
      pushToast,
    });

    expect(startDesktopRunner).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith(webStatus);
    expect(loadStatus).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith('web bound');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  const extractText = getText;

  it('renders rebind button with forceRebind: true for same-gateway offline runner and refreshes on agentHubAuthFingerprint/agentHubBaseUrl changes', async () => {
    hookHarness.reset();
    const offlineRunner = makeStatus({
      state: 'external_running',
      managedByOsmat: false,
      boundGateway: 'https://hub.example.test',
      remoteConnected: false,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(JSON.stringify({ ok: true, runner: offlineRunner }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/desktop/osmat-runner/auto-bind')) {
        return new Response(
          JSON.stringify({ ok: true, status: { ...offlineRunner, remoteConnected: true }, message: 'rebound' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url} (${init?.method ?? 'GET'})`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const makeStore = (authFingerprint: string, baseUrl: string) =>
      ({
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'linux' },
        selectedWorkspacePath: '',
        pushToast: vi.fn(),
        settings: {
          hasAgentHubAuth: true,
          agentHubAuthFingerprint: authFingerprint,
          agentHubBaseUrl: baseUrl,
        },
      }) as unknown as OsmatProductStore;

    // Initial mount loads status
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store: makeStore('fp-account-a', 'https://hub.example.test') });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Re-render with populated offline status -> rebind button must appear and send forceRebind: true
    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store: makeStore('fp-account-a', 'https://hub.example.test') });
    hookHarness.flushEffect();
    const rebindBtn = findButtons(tree).find((b) => extractText(b.props.children).includes('重新绑定当前网关'));
    expect(rebindBtn).toBeDefined();
    await (rebindBtn!.props.onClick as () => Promise<void>)();
    const bindCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/v1/desktop/osmat-runner/auto-bind'));
    expect(bindCall).toBeDefined();
    expect(JSON.parse(String(bindCall![1]?.body))).toEqual({ forceRebind: true });

    const statusCountBefore = fetchMock.mock.calls.filter(([u]) => String(u).includes('/v1/desktop/osmat-runner/status')).length;

    // Changing agentHubAuthFingerprint triggers a fresh status load
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store: makeStore('fp-account-b', 'https://hub.example.test') });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    const statusCountAfterFp = fetchMock.mock.calls.filter(([u]) => String(u).includes('/v1/desktop/osmat-runner/status')).length;
    expect(statusCountAfterFp).toBe(statusCountBefore + 1);

    // Changing agentHubBaseUrl triggers another fresh status load
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store: makeStore('fp-account-b', 'https://hub2.example.test') });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    const statusCountAfterUrl = fetchMock.mock.calls.filter(([u]) => String(u).includes('/v1/desktop/osmat-runner/status')).length;
    expect(statusCountAfterUrl).toBe(statusCountAfterFp + 1);
  });

  it('keeps Stop Managed Runner button visible for hung managed child even with autoStartWithOsmat=false', async () => {
    hookHarness.reset();
    const hungManaged = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      autoStartWithOsmat: false,
      pid: 42001,
      lastError: 'osmat-runner 进程存活但本地 HTTP 状态接口无响应',
    });
    const afterStop = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      autoStartWithOsmat: false,
      pid: null,
      lastError: null,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(JSON.stringify({ ok: true, runner: hungManaged }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/desktop/osmat-runner/stop')) {
        return new Response(JSON.stringify({ ok: true, status: afterStop, message: 'stopped' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url} (${init?.method ?? 'GET'})`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux' },
      selectedWorkspacePath: '',
      pushToast: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-hung',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    const buttons = findButtons(tree);
    const stopBtn = buttons.find((b) => extractText(b.props.children).includes('停止托管 Runner'));
    expect(stopBtn).toBeDefined();
    await (stopBtn!.props.onClick as () => Promise<void>)();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/v1/desktop/osmat-runner/stop'))).toBe(true);
  });
});

describe('ContextHostTelemetryCard resolveLocalRunnerReadiness', () => {
  it('returns ready only when running, boundGateway is non-empty, and remoteConnected is strictly true', () => {
    const readiness = resolveLocalRunnerReadiness({
      running: true,
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
    });
    expect(readiness).toBe('ready');
    expect(resolveLocalRunnerReadinessDisplay(readiness, false)).toEqual({
      dotClass: 'online',
      label: 'osmat-runner 运行中 · 供手机直连',
    });
    expect(resolveLocalRunnerReadinessDisplay(readiness, true)).toEqual({
      dotClass: 'online',
      label: 'osmat-runner live · ready for phone',
    });
  });

  it('returns bound_unknown when running and bound but remoteConnected is null or undefined (never falsely phone-ready)', () => {
    for (const remoteConnected of [null, undefined] as const) {
      const readiness = resolveLocalRunnerReadiness({
        running: true,
        boundGateway: 'https://hub.example.test',
        remoteConnected,
      });
      expect(readiness).toBe('bound_unknown');

      const zh = resolveLocalRunnerReadinessDisplay(readiness, false);
      expect(zh.dotClass).toBe('warn');
      expect(zh.label).toBe('osmat-runner 已绑定 · 远端状态未知');
      expect(zh.label).not.toContain('供手机直连');

      const en = resolveLocalRunnerReadinessDisplay(readiness, true);
      expect(en.dotClass).toBe('warn');
      expect(en.label).toBe('osmat-runner bound · remote status unknown');
      expect(en.label).not.toContain('ready for phone');
    }
  });

  it('returns local_only when running but unbound or remoteConnected is false', () => {
    expect(resolveLocalRunnerReadiness({ running: true, boundGateway: null, remoteConnected: true })).toBe('local_only');
    expect(resolveLocalRunnerReadiness({ running: true, boundGateway: '   ', remoteConnected: true })).toBe('local_only');
    expect(resolveLocalRunnerReadiness({ running: true, boundGateway: null, remoteConnected: null })).toBe('local_only');
    expect(resolveLocalRunnerReadiness({ running: true, boundGateway: 'https://hub.example.test', remoteConnected: false })).toBe('local_only');
    expect(resolveLocalRunnerReadinessDisplay('local_only', false)).toEqual({
      dotClass: 'warn',
      label: 'osmat-runner 本地运行 · 未连网关',
    });
  });

  it('returns standby when runner is stopped or missing', () => {
    expect(resolveLocalRunnerReadiness({ running: false, boundGateway: 'https://hub.example.test', remoteConnected: true })).toBe('standby');
    expect(resolveLocalRunnerReadiness(null)).toBe('standby');
    expect(resolveLocalRunnerReadiness(undefined)).toBe('standby');
    expect(resolveLocalRunnerReadinessDisplay('standby', false)).toEqual({
      dotClass: '',
      label: 'osmat-runner 待启动 · 点击管理',
    });
  });
});

describe('AgentHubRunnerSidecarCard Tauri schema alignment and IPC envelopes', () => {
  const makeTauriStore = (pushToast = vi.fn()) =>
    ({
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      selectedWorkspacePath: 'C:\\repo',
      pushToast,
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-tauri',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    }) as unknown as OsmatProductStore;

  const stubTauriWindow = (invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390' },
    });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('renders pill-warn with IconAlertFence and disables Start when portOccupiedByOther is true', async () => {
    const conflictStatus = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      portOccupiedByOther: true,
      binaryFound: true,
      pid: null,
      lastError: 'Port 4200 occupied by another process',
    });
    expect(resolveRunnerStateBadge(conflictStatus, 'zh')).toEqual({
      cls: 'pill-warn',
      label: '端口被其他进程占用',
    });
    expect(resolveRunnerStateBadge(conflictStatus, 'en')).toEqual({
      cls: 'pill-warn',
      label: 'Port Occupied by Another Process',
    });

    stubTauriWindow(vi.fn(async () => conflictStatus));
    const store = makeTauriStore();
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    const pill = findElements(tree, (el) => el.type === 'span' && String(el.props?.className ?? '').includes('pill-warn'))[0];
    expect(pill).toBeDefined();
    expect(getText(pill.props.children)).toContain('端口被其他进程占用');
    expect(findElements(pill.props.children, (el) => el.type === IconAlertFence)).toHaveLength(1);
    const startBtn = findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('启动 osmat-runner'))[0];
    expect(startBtn).toBeDefined();
    expect(startBtn.props.disabled).toBe(true);
  });

  it('shows legacy takeover button only for legacy-agenthub-runner and hides it for external osmat-runner', async () => {
    const externalOsmat = makeStatus({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      runningBinaryKind: 'osmat-runner',
      runningBinaryPath: 'C:\\Osmat\\runner\\osmat-runner.exe',
      unifiedHomeActive: true,
      legacyAutostartEntries: [],
    });
    stubTauriWindow(vi.fn(async () => externalOsmat));
    const store = makeTauriStore();
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    let tree = AgentHubRunnerSidecarCard({ store });
    expect(findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('切换为 Osmat 内置执行器'))).toHaveLength(0);

    hookHarness.reset();
    const externalLegacy = makeStatus({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      runningBinaryKind: 'legacy-agenthub-runner',
      runningBinaryPath: 'C:\\Legacy\\agenthub-runner.exe',
    });
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_runner_status') return externalLegacy;
      if (cmd === 'osmat_runner_takeover_legacy') throw new Error('takeover ipc rejected');
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    stubTauriWindow(invokeMock);
    const pushToast = vi.fn();
    const legacyStore = makeTauriStore(pushToast);

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store: legacyStore });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store: legacyStore });
    const takeoverBtn = findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('切换为 Osmat 内置执行器'))[0];
    expect(takeoverBtn).toBeDefined();

    (takeoverBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('takeover ipc rejected'));
  });

  it('surfaces Tauri IPC errors for status, start, stop, and migrate without falling back to Node Hub fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // 1) Status IPC failure -> shows alert banner, never calls fetch; non-throwing helper still returns null
    stubTauriWindow(vi.fn(async () => { throw new Error('status bridge down'); }));
    expect(await getDesktopOsmatRunnerStatus()).toBeNull();
    expect(await getDesktopOsmatRunnerStatusResult()).toEqual({ ok: false, error: 'status bridge down' });

    const pushToast = vi.fn();
    const store = makeTauriStore(pushToast);
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    hookHarness.beginRender();
    let tree = AgentHubRunnerSidecarCard({ store });
    const alert = findElements(tree, (el) => el.props?.role === 'alert')[0];
    expect(alert).toBeDefined();
    expect(getText(alert.props.children)).toContain('status bridge down');
    expect(fetchMock).not.toHaveBeenCalled();

    // 2) Start, stop, and migrate IPC failures -> push error toasts and never call fetch
    hookHarness.reset();
    const stoppedManaged = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      binaryFound: true,
      portOccupiedByOther: false,
      legacyMigrationAvailable: true,
    });
    stubTauriWindow(
      vi.fn(async (cmd: string) => {
        if (cmd === 'osmat_runner_status') return stoppedManaged;
        throw new Error(`${cmd} failed`);
      }),
    );
    pushToast.mockClear();
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });

    const startBtn = findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('启动 osmat-runner'))[0];
    const stopBtn = findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('停止托管 Runner'))[0];
    const migrateBtn = findElements(tree, (el) => el.type === 'button' && getText(el.props?.children).includes('无损迁移'))[0];
    (startBtn.props.onClick as () => void)();
    (stopBtn.props.onClick as () => void)();
    (migrateBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));

    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('osmat_runner_start failed'));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('osmat_runner_stop failed'));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('osmat_runner_migrate_legacy_config failed'));
    expect(fetchMock.mock.calls.filter(([u]) => !String(u).includes('/v1/desktop/osmat-runner/status'))).toEqual([]);
  });

  it('scopes busyAction labels & aria-busy to active button, stabilizes WindowsControlPanel key, and renders SettingsSwitchRow', async () => {
    let resolveMigrate!: (value: unknown) => void;
    const statusPayload = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      binaryFound: true,
      boundGateway: null,
      legacyMigrationAvailable: true,
      autoStartWithOsmat: true,
      launchAtLogin: false,
    });
    stubTauriWindow(
      vi.fn((cmd: string) => {
        if (cmd === 'osmat_runner_status') return Promise.resolve(statusPayload);
        if (cmd === 'osmat_runner_migrate_legacy_config') {
          return new Promise((resolve) => { resolveMigrate = resolve; });
        }
        return Promise.reject(new Error(`unexpected ${cmd}`));
      }),
    );
    const store = makeTauriStore();
    const target = { runnerId: 'r-1', hubSessionId: 's-1' };

    hookHarness.beginRender();
    const initialTree = AgentHubRunnerSidecarCard({ store, target });
    const initialPanel = findElements(initialTree, (el) => el.type === WindowsControlPanel)[0];
    expect(initialPanel?.key).toBe('r-1/s-1');
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    const hydratedTree = AgentHubRunnerSidecarCard({ store, target });
    const hydratedPanel = findElements(hydratedTree, (el) => el.type === WindowsControlPanel)[0];
    expect(hydratedPanel?.key).toBe('r-1/s-1');

    expect(findElements(hydratedTree, (el) => el.type === 'input' && el.props?.type === 'checkbox')).toHaveLength(0);
    const switches = findElements(hydratedTree, (el) => el.type === SettingsSwitchRow);
    expect(switches).toHaveLength(2);
    const renderedSwitch = SettingsSwitchRow(switches[0].props as Parameters<typeof SettingsSwitchRow>[0]);
    const switchBtn = findElements(renderedSwitch, (el) => el.props?.role === 'switch')[0];
    expect(switchBtn?.props['aria-checked']).toBe(true);

    const migrateBtn = findButtons(hydratedTree).find((b) => getText(b.props.children).includes('无损迁移'))!;
    const pendingMigrate = (migrateBtn.props.onClick as () => Promise<void>)();

    hookHarness.beginRender();
    const busyTree = AgentHubRunnerSidecarCard({ store, target });
    const busyBtns = findButtons(busyTree);
    const busyMigrate = busyBtns.find((b) => getText(b.props.children).includes('迁移中…'));
    const idleStart = busyBtns.find((b) => getText(b.props.children).includes('启动 osmat-runner'));
    const idleStop = busyBtns.find((b) => getText(b.props.children).includes('停止托管 Runner'));
    expect(busyMigrate?.props['aria-busy']).toBe(true);
    expect(busyMigrate?.props.disabled).toBe(true);
    expect(idleStart?.props.disabled).toBe(true);
    expect(idleStart?.props['aria-busy']).toBeUndefined();
    expect(idleStop?.props.disabled).toBe(true);
    expect(idleStop?.props['aria-busy']).toBeUndefined();

    resolveMigrate({ ok: true, status: { ...statusPayload, legacyMigrationAvailable: false }, message: 'migrated' });
    await pendingMigrate;
  });
});
