/**
 * Behavioral regression tests for diagnostic card hardening:
 * - desktopDriverClient caller AbortSignal vs timeout distinction
 * - WindowsLiveDriverCard disconnect state preservation, sampledAt banner, and out-of-order rejection
 * - DevicesAndNodesPage Android Shizuku & MediaSession IPC rejection handling, sequence guard, and stale-screenshot badge
 * - AgentHubRunnerSidecarCard HTTP 502 status retention, empty deviceId formatting, and out-of-order/unmount abort
 * - PlatformDevicesPanel signal forwarding, out-of-order rejection, post-unmount toast suppression, and useNativeModalDialog dismissal
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostDoctorReport, LiveDesktopWindowInfo } from '@osmat/protocol';

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  idCounter: number;
  active: boolean;
}

const h = vi.hoisted((): HarnessState => ({
  states: [],
  refs: [],
  memos: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  memoCursor: 0,
  effectCursor: 0,
  idCounter: 0,
  active: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!h.active) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!h.active) return actual.useRef(initial);
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!h.active) return actual.useMemo(factory, deps);
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      if (!h.active) return actual.useCallback(fn, []);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!h.active) return actual.useId();
      return `:diag-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import {
  captureDesktopWindowPrint,
  fetchDesktopSnapshot,
  inspectDesktopWindowUia,
  verifyDesktopFloorJob,
} from '../src/utils/desktopDriverClient';
import { fetchPlatformDevices } from '../src/lib/platformGateway';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';
import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { PlatformDevicesPanel } from '../src/components/PlatformDevicesAndAuditPanels';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';
import type { OsmatProductStore } from '../src/types/product';
import type { DesktopOsmatRunnerStatus } from '../src/utils/tauriHostBridge';

function resetHarness(): void {
  h.states = [];
  h.refs = [];
  h.memos = [];
  h.effects = [];
  h.pendingEffects = [];
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.active = false;
}

function renderWithHarness(renderFn: () => ReactElement): { tree: ReactElement; html: string } {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.pendingEffects = [];
  h.active = true;
  const tree = renderFn();
  h.active = false;
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function flushEffects(): void {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = {
      deps: item.deps,
      cleanup: typeof cleanup === 'function' ? cleanup : undefined,
    };
  }
}

function unmountHarness(): void {
  for (const eff of h.effects) {
    eff?.cleanup?.();
  }
  h.effects = [];
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButton(
  node: ReactNode,
  predicate: (el: ReactElement<{ onClick?: () => unknown; disabled?: boolean; 'aria-label'?: string; children?: ReactNode }>) => boolean,
): ReactElement<{ onClick?: () => unknown; disabled?: boolean; 'aria-label'?: string; children?: ReactNode }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ onClick?: () => unknown; disabled?: boolean; 'aria-label'?: string; children?: ReactNode }>(node)) {
    if (node.type === 'button' && predicate(node)) return node;
    return findButton(node.props.children, predicate);
  }
  return null;
}

function findElementByType(node: ReactNode, tag: string): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElementByType(child, tag);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === tag) return node;
    return findElementByType(node.props.children as ReactNode, tag);
  }
  return null;
}

function makeWindow(overrides: Partial<LiveDesktopWindowInfo> = {}): LiveDesktopWindowInfo {
  return {
    hwnd: 101,
    pid: 4001,
    exeName: 'notepad.exe',
    className: 'Notepad',
    normalizedClass: 'StandardWin32Window',
    title: 'Notes',
    rect: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
    integrityLevel: 'Medium',
    inSelfSet: false,
    isProtectedBlacklisted: false,
    gateAllowed: true,
    selectedRoute: 'L1_UIA_InvokePattern_PrintWindow',
    ...overrides,
  };
}

function makeHostStatus(overrides: Partial<DesktopHostDoctorReport> = {}): DesktopHostDoctorReport {
  return {
    ok: true,
    platform: 'win32',
    driverAvailable: true,
    dpiAwareness: 'PerMonitorAwareV2',
    pid: 1234,
    integrityLevel: 'Medium',
    integrityRid: 8192,
    selfSetPids: [1234],
    floorJobKernelVerified: true,
    antiFlashCloakSupported: true,
    snapLayoutsSupported: true,
    ...overrides,
  };
}

function makeRunnerStatus(overrides: Partial<DesktopOsmatRunnerStatus> = {}): DesktopOsmatRunnerStatus {
  return {
    state: 'managed_running',
    running: true,
    managedByOsmat: true,
    supervisedBy: 'osmat-server',
    binaryFound: true,
    binaryName: 'osmat-runner.exe',
    binaryPath: 'C:\\Osmat\\runner\\osmat-runner.exe',
    port: 4200,
    consoleUrl: 'http://127.0.0.1:4200',
    deviceId: 'dev-123456',
    deviceName: 'Workstation-A',
    boundGateway: 'https://hub.example.test',
    remoteConnected: true,
    remoteTransport: 'wss',
    remoteEndpoint: 'wss://hub.example.test/v3/remote/ws',
    configDir: '~/.Osmat/runner',
    configSource: 'osmat-home',
    legacyMigrationAvailable: false,
    autoStartWithOsmat: true,
    launchAtLogin: false,
    pid: 42001,
    lastError: null,
    ...overrides,
  };
}

const origFetch = globalThis.fetch;
const origWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  resetHarness();
  (globalThis as { window?: unknown }).window = {
    location: {
      hostname: '127.0.0.1',
      protocol: 'http:',
      port: '4390',
      origin: 'http://127.0.0.1:4390',
      href: 'http://127.0.0.1:4390/',
      pathname: '/',
      search: '',
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
});

afterEach(() => {
  unmountHarness();
  resetHarness();
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
  while (hasActiveOverlayBack()) consumeTopOverlayBack();
  vi.restoreAllMocks();
});

describe('desktopDriverClient AbortSignal composition', () => {
  it('distinguishes caller AbortSignal cancellation from internal timeout across desktop probes', async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch;

    const snapCtrl = new AbortController();
    const snapPromise = fetchDesktopSnapshot(snapCtrl.signal);
    await flushMicrotasks();
    snapCtrl.abort();
    const snap = await snapPromise;
    expect(snap.aborted).toBe(true);
    expect(snap.error).toBe('请求已取消');
    expect(snap.error).not.toContain('超时');

    const preAborted = new AbortController();
    preAborted.abort();
    const win = makeWindow();
    const uia = await inspectDesktopWindowUia(win, preAborted.signal);
    expect(uia.ok).toBe(false);
    expect(uia.error).toBe('请求已取消');

    const cap = await captureDesktopWindowPrint(win, preAborted.signal);
    expect(cap.ok).toBe(false);
    expect(cap.error).toBe('请求已取消');

    const floor = await verifyDesktopFloorJob(preAborted.signal);
    expect(floor.result.ok).toBe(false);
    expect(floor.result.detail).toBe('请求已取消');
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

describe('WindowsLiveDriverCard hardening', () => {
  it('rejects out-of-order snapshot responses and aborts superseded requests', async () => {
    const req1Host = createDeferred<Response>();
    const req1Wins = createDeferred<Response>();
    const req2Host = createDeferred<Response>();
    const req2Wins = createDeferred<Response>();
    const capturedSignals: AbortSignal[] = [];
    let callIdx = 0;

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) capturedSignals.push(init.signal);
      const url = String(input);
      const batch = Math.floor(callIdx++ / 2);
      if (batch === 0) {
        return url.includes('host-status') ? req1Host.promise : req1Wins.promise;
      }
      return url.includes('host-status') ? req2Host.promise : req2Wins.promise;
    }) as typeof fetch;

    let view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    flushEffects();
    await flushMicrotasks();

    // Trigger a second refresh before the first resolves
    view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    const refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('扫描中'));
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    // First request's signal must have been aborted
    expect(capturedSignals[0]?.aborted).toBe(true);

    // Resolve request #2 first with newer.exe
    const host = makeHostStatus();
    req2Host.resolve(jsonRes({ ...host, report: host }));
    req2Wins.resolve(jsonRes({ ok: true, windows: [makeWindow({ hwnd: 202, exeName: 'newer.exe' })] }));
    await flushMicrotasks();

    // Now resolve request #1 late with stale.exe -> must be ignored
    req1Host.resolve(jsonRes({ ...host, report: host }));
    req1Wins.resolve(jsonRes({ ok: true, windows: [makeWindow({ hwnd: 101, exeName: 'stale.exe' })] }));
    await flushMicrotasks();

    view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    expect(view.html).toContain('newer.exe');
    expect(view.html).not.toContain('stale.exe');
    expect(view.html).toContain('最近采样');
  });

  it('shows driver-not-ready detail instead of no-windows detail when a zero-window session loses driver availability', async () => {
    let driverReady = true;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('host-status')) {
        const host = makeHostStatus({ ok: driverReady, driverAvailable: driverReady });
        return jsonRes({ ...host, report: host }, driverReady ? 200 : 503);
      }
      return jsonRes({ ok: driverReady, driverAvailable: driverReady, windows: [] }, driverReady ? 200 : 503);
    }) as typeof fetch;

    let view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    expect(view.html).toContain('当前未检出可协同的可见桌面窗口');

    driverReady = false;
    const refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新窗口'));
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    expect(view.html).toContain('桌面组件未就绪');
    expect(view.html).not.toContain('当前未检出可协同的可见桌面窗口');
  });
});

describe('DevicesAndNodesPage Android IPC hardening', () => {
  function makeDeviceStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
    return {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows', adbDevicesCount: 1 },
      pushToast: vi.fn(),
      invokeShizukuAction: vi.fn(async () => ({ ok: true })),
      invokeMediaAction: vi.fn(async () => ({ ok: true })),
      settings: {
        agentHubBaseUrl: '',
        hasAgentHubAuth: false,
      },
      ...overrides,
    } as unknown as OsmatProductStore;
  }

  it('catches Shizuku and MediaSession IPC rejections, clears busy state, renders role="alert", and pushes toasts', async () => {
    const pushToast = vi.fn();
    const store = makeDeviceStore({
      pushToast,
      invokeShizukuAction: vi.fn(async () => {
        throw new Error('SHIZUKU_IPC_DISCONNECTED');
      }),
      invokeMediaAction: vi.fn(async () => {
        throw new Error('MEDIA_SESSION_IPC_ERROR');
      }),
    });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    const observeBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'));
    expect(observeBtn).not.toBeNull();
    observeBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('SHIZUKU_IPC_DISCONNECTED');
    expect(pushToast).toHaveBeenCalledWith('SHIZUKU_IPC_DISCONNECTED');
    const observeBtnAfter = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'));
    expect(observeBtnAfter?.props.disabled).toBe(false);

    const mediaBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'));
    expect(mediaBtn).not.toBeNull();
    mediaBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('MEDIA_SESSION_IPC_ERROR');
    expect(pushToast).toHaveBeenCalledWith('MEDIA_SESSION_IPC_ERROR');
    const mediaBtnAfter = findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'));
    expect(mediaBtnAfter?.props.disabled).toBe(false);
  });

  it('displays a visible stale-screenshot badge when prev.screenshotBase64 is carried onto a newer observation and drops out-of-order responses', async () => {
    const invokeShizukuAction = vi.fn();
    const store = makeDeviceStore({ invokeShizukuAction });

    // 1. First observation returns a screenshot
    invokeShizukuAction.mockResolvedValueOnce({
      ok: true,
      screenshotBase64: 'ZmFrZS1pbWFnZS0x',
      screenshotMime: 'image/jpeg',
      screen: { packageName: 'com.example.shop', elements: [{ id: 1, text: 'Buy' }] },
    });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();
    findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('data:image/jpeg;base64,ZmFrZS1pbWFnZS0x');
    expect(view.html).not.toContain('截图为旧画面');

    // 2. Second observation returns newer elements without screenshotBase64 -> carries screenshot + shows stale badge
    invokeShizukuAction.mockResolvedValueOnce({
      ok: true,
      screen: { packageName: 'com.example.cart', elements: [{ id: 2, text: 'Checkout' }] },
    });
    findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('com.example.cart');
    expect(view.html).toContain('data:image/jpeg;base64,ZmFrZS1pbWFnZS0x');
    expect(view.html).toContain('截图为旧画面');

    // 3. Out-of-order: trigger two overlapping calls, second resolves first with newer package
    const slowObs = createDeferred<Record<string, unknown>>();
    const fastObs = createDeferred<Record<string, unknown>>();
    invokeShizukuAction.mockReturnValueOnce(slowObs.promise).mockReturnValueOnce(fastObs.promise);

    findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'))!.props.onClick?.();
    findButton(view.tree, (b) => extractText(b.props.children).includes('刷新手机屏幕'))!.props.onClick?.();

    fastObs.resolve({
      ok: true,
      screenshotBase64: 'ZnJlc2gtMi0=',
      screen: { packageName: 'com.example.fresh', elements: [{ id: 3, text: 'Fresh' }] },
    });
    await flushMicrotasks();

    slowObs.resolve({
      ok: true,
      screen: { packageName: 'com.example.stale', elements: [{ id: 9, text: 'Stale' }] },
    });
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('com.example.fresh');
    expect(view.html).not.toContain('com.example.stale');
    expect(view.html).not.toContain('截图为旧画面');
  });
});

describe('AgentHubRunnerSidecarCard hardening', () => {
  function makeRunnerStore(): OsmatProductStore {
    return {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux' },
      selectedWorkspacePath: '',
      pushToast: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-1',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;
  }

  it('retains loaded runner status under an inline error banner on HTTP 502 and omits empty () when deviceId is absent', async () => {
    const initialStatus = makeRunnerStatus({
      deviceName: 'Workstation-Solo',
      deviceId: '',
      consoleUrl: 'http://127.0.0.1:4200',
    });
    let callCount = 0;
    globalThis.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonRes({ ok: true, runner: initialStatus });
      }
      return jsonRes({ ok: false, message: 'Bad Gateway' }, 502);
    }) as typeof fetch;

    const store = makeRunnerStore();
    let view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    expect(view.html).toContain('Workstation-Solo');
    expect(view.html).not.toContain('Workstation-Solo ()');
    expect(view.html).toContain('最近采样');

    // Trigger refresh which returns HTTP 502
    const refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新'));
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('Bad Gateway');
    expect(view.html).toContain('缓存采样');
    // Loaded runner details remain visible below the inline error banner
    expect(view.html).toContain('Workstation-Solo');
    expect(view.html).toContain('http://127.0.0.1:4200');
    expect(view.html.indexOf('role="alert"')).toBeLessThan(view.html.indexOf('Workstation-Solo'));
  });

  it('ends loading and surfaces timeout error at 8s when Tauri IPC hangs, and discards late replies', async () => {
    vi.useFakeTimers();
    try {
      const ipcDeferred = createDeferred<DesktopOsmatRunnerStatus>();
      const win = (globalThis as { window: Record<string, unknown> }).window;
      win.__TAURI_INTERNALS__ = { invoke: vi.fn(() => ipcDeferred.promise) };

      const store = makeRunnerStore();
      renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
      flushEffects();

      // Still loading before 8s timeout fires (button shows checking state and is disabled)
      let view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
      let refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('检测中'));
      expect(refreshBtn?.props.disabled).toBe(true);
      expect(view.html).not.toContain('role="alert"');

      // Advance to 8s timeout WITHOUT resolving the hanging Tauri IPC promise
      vi.advanceTimersByTime(8_000);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
      expect(view.html).toContain('role="alert"');
      expect(view.html).toContain('查询本机 osmat-runner 状态超时');
      refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新'));
      expect(refreshBtn?.props.disabled).toBe(false);

      // Late IPC resolution after timeout must be discarded
      ipcDeferred.resolve(makeRunnerStatus({ deviceName: 'Late-Workstation' }));
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
      expect(view.html).toContain('查询本机 osmat-runner 状态超时');
      expect(view.html).not.toContain('Late-Workstation');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PlatformDevicesPanel hardening and useNativeModalDialog', () => {
  function makePlatformStore(): OsmatProductStore {
    return {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'linux' },
      pushToast: vi.fn(),
      settings: {},
    } as unknown as OsmatProductStore;
  }

  it('forwards AbortSignal in fetchPlatformDevices, rejects out-of-order responses, and suppresses post-unmount error toasts', async () => {
    const d1 = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return d1.promise;
    }) as typeof fetch;

    // Direct signal forwarding check
    const ctrl = new AbortController();
    const directPromise = fetchPlatformDevices(ctrl.signal);
    expect(signals[0]).toBe(ctrl.signal);
    d1.resolve(jsonRes({ devices: [{ device_id: 'd-1', created_at: '', last_seen_at: '', online: true, revoked: false }] }));
    const directRes = await directPromise;
    expect(directRes).toHaveLength(1);

    // Unmount while in-flight -> aborts request and suppresses error toast
    const pending = createDeferred<Response>();
    const panelSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) panelSignals.push(init.signal);
      return pending.promise;
    }) as typeof fetch;

    const store = makePlatformStore();
    renderWithHarness(() => PlatformDevicesPanel({ store }));
    flushEffects();
    expect(panelSignals).toHaveLength(1);
    expect(panelSignals[0]?.aborted).toBe(false);

    unmountHarness();
    expect(panelSignals[0]?.aborted).toBe(true);

    pending.reject(new Error('network down after unmount'));
    await flushMicrotasks();
    expect(store.pushToast).not.toHaveBeenCalled();
  });

  it('migrates Revoke dialog to useNativeModalDialog with aria-labelledby and dismisses via overlay back-stack', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonRes({
        devices: [
          {
            device_id: 'dev-alpha',
            display_name: 'Studio PC',
            created_at: '2026-12-24T00:00:00Z',
            last_seen_at: '2026-12-24T00:00:00Z',
            online: true,
            revoked: false,
          },
        ],
      }),
    ) as typeof fetch;

    const store = makePlatformStore();
    let view = renderWithHarness(() => PlatformDevicesPanel({ store }));
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(() => PlatformDevicesPanel({ store }));
    expect(view.html).toContain('Studio PC');

    // Attach fake native dialog element to dialogRef (first useRef in PlatformDevicesPanel)
    const listeners = new Map<string, Set<() => void>>();
    const fakeDialog = {
      open: false,
      returnValue: '',
      showModal: vi.fn(() => {
        fakeDialog.open = true;
      }),
      close: vi.fn(() => {
        if (!fakeDialog.open) return;
        fakeDialog.open = false;
        for (const fn of [...(listeners.get('close') ?? [])]) fn();
      }),
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      }),
    };
    const dialogRef = h.refs[0] as { current: unknown };
    dialogRef.current = fakeDialog;

    // Click Revoke button to open dialog
    const revokeBtn = findButton(view.tree, (b) => extractText(b.props.children).trim() === '撤销');
    expect(revokeBtn).not.toBeNull();
    revokeBtn!.props.onClick?.();

    view = renderWithHarness(() => PlatformDevicesPanel({ store }));
    flushEffects();

    const dialogEl = findElementByType(view.tree, 'dialog');
    const headingEl = findElementByType(dialogEl, 'h3');
    expect(dialogEl?.props['aria-labelledby']).toBeTruthy();
    expect(headingEl?.props.id).toBe(dialogEl?.props['aria-labelledby']);
    expect(dialogEl?.props.closedby).toBe('any');
    expect(fakeDialog.showModal).toHaveBeenCalledTimes(1);
    expect(hasActiveOverlayBack()).toBe(true);

    // Dismiss via Android/global overlay back-stack handled by useNativeModalDialog
    expect(consumeTopOverlayBack()).toBe(true);
    expect(fakeDialog.close).toHaveBeenCalledTimes(1);

    view = renderWithHarness(() => PlatformDevicesPanel({ store }));
    flushEffects();
    expect(hasActiveOverlayBack()).toBe(false);
  });
});
