/**
 * Behavioral regression tests for HTTP headers-received / slow JSON body abort & timeout handling:
 * - desktopDriverClient.fetchDesktopSnapshot: slow/hanging res.json() under timeout vs caller AbortSignal vs real JSON SyntaxError
 * - AgentHubRunnerSidecarCard.loadStatus: slow/hanging res.json() after HTTP 200 headers triggers timeout alert & releases loading while retaining cache
 * - Bilingual i18n dictionary coverage for diagnostic card hardening copy (zh / en)
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  locale: 'zh' | 'en';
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
  locale: 'zh',
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => {
      const catalog = actual.getMessages(h.locale);
      return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} };
    },
  };
});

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
      return `:body-abort-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { fetchDesktopSnapshot } from '../src/utils/desktopDriverClient';
import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';
import { AGENTHUB_PANEL_MESSAGES_EN, AGENTHUB_PANEL_MESSAGES_ZH } from '../src/i18n/agentHubPanelMessages';
import { DEVICES_TERMINAL_MESSAGES_EN, DEVICES_TERMINAL_MESSAGES_ZH } from '../src/i18n/devicesTerminalMessages';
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
  h.locale = 'zh';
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

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButton(
  node: ReactNode,
  predicate: (el: ReactElement<{ onClick?: () => unknown; disabled?: boolean; children?: ReactNode }>) => boolean,
): ReactElement<{ onClick?: () => unknown; disabled?: boolean; children?: ReactNode }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ onClick?: () => unknown; disabled?: boolean; children?: ReactNode }>(node)) {
    if (node.type === 'button' && predicate(node)) return node;
    return findButton(node.props.children, predicate);
  }
  return null;
}

function makeSlowJsonResponse(signal?: AbortSignal | null, abortAware = true): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () =>
      new Promise<unknown>((_resolve, reject) => {
        if (!abortAware || !signal) return;
        const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }),
  } as unknown as Response;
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
    deviceName: 'Workstation-Cached',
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HTTP headers received with slow/hanging JSON body', () => {
  it('classifies slow JSON body timeout as timeout (not JSON parse error) in desktopDriverClient', async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      makeSlowJsonResponse(init?.signal, true),
    ) as typeof fetch;

    const snapPromise = fetchDesktopSnapshot();
    await flushMicrotasks();
    vi.advanceTimersByTime(3_000);
    const snap = await snapPromise;

    expect(snap.source).toBe('disconnected');
    expect(snap.aborted).not.toBe(true);
    expect(snap.error).toContain('请求超时');
    expect(snap.error).not.toContain('JSON 解析失败');
  });

  it('classifies caller AbortSignal during slow JSON body as aborted:true in desktopDriverClient', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      makeSlowJsonResponse(init?.signal, true),
    ) as typeof fetch;

    const callerCtrl = new AbortController();
    const snapPromise = fetchDesktopSnapshot(callerCtrl.signal);
    await flushMicrotasks();
    callerCtrl.abort();
    const snap = await snapPromise;

    expect(snap.source).toBe('disconnected');
    expect(snap.aborted).toBe(true);
    expect(snap.error).toBe('请求已取消');
    expect(snap.error).not.toContain('JSON 解析失败');
    expect(snap.error).not.toContain('超时');
  });

  it('still reports JSON parse error when body is invalid JSON without abort or timeout', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }) as unknown as Response) as typeof fetch;

    const snap = await fetchDesktopSnapshot();
    expect(snap.source).toBe('disconnected');
    expect(snap.aborted).not.toBe(true);
    expect(snap.error).toBe('响应 JSON 解析失败');
  });

  it('surfaces timeout alert and releases loading when AgentHubRunnerSidecarCard receives headers but JSON body hangs', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ok: true, runner: makeRunnerStatus() }),
        } as unknown as Response;
      }
      return makeSlowJsonResponse(init?.signal, true);
    }) as typeof fetch;

    const store = {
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

    renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    flushEffects();
    await flushMicrotasks();

    let view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    expect(view.html).toContain('Workstation-Cached');
    expect(view.html).toContain('最近采样');
    expect(view.html).not.toContain('role="alert"');

    // Trigger refresh whose HTTP headers arrive immediately but JSON body hangs until 8s timeout
    const refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新'));
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    vi.advanceTimersByTime(8_000);
    await flushMicrotasks(24);

    view = renderWithHarness(() => AgentHubRunnerSidecarCard({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('查询本机 osmat-runner 状态超时');
    expect(view.html).toContain('缓存采样');
    expect(view.html).not.toContain('最近采样');
    expect(view.html).toContain('Workstation-Cached');
    const btnAfter = findButton(view.tree, (b) => extractText(b.props.children).includes('刷新'));
    expect(btnAfter?.props.disabled).toBe(false);
  });

  it('shows English disconnected copy when a cached WindowsLiveDriverCard later times out', async () => {
    vi.useFakeTimers();
    h.locale = 'en';
    let hang = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (hang) return makeSlowJsonResponse(init?.signal, true);
      const host = { ok: true, driverAvailable: true, dpiAwareness: 'PerMonitorV2', selfSetPids: [1] };
      const body = String(input).includes('host-status') ? { ...host, report: host } : { ok: true, windows: [] };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const render = () => renderWithHarness(() => WindowsLiveDriverCard({ hostPlatform: 'win32' }));
    render();
    flushEffects();
    await flushMicrotasks(24);
    let view = render();
    expect(view.html).not.toContain(DEVICES_TERMINAL_MESSAGES_EN.winDisconnectedCached);

    hang = true;
    findButton(view.tree, (b) => extractText(b.props.children).includes(DEVICES_TERMINAL_MESSAGES_EN.winRefreshWindows))!
      .props.onClick?.();
    await flushMicrotasks();
    vi.advanceTimersByTime(2_400);
    await flushMicrotasks(24);

    view = render();
    expect(view.html).toContain(DEVICES_TERMINAL_MESSAGES_EN.winDisconnectedCached);
    expect(view.html).not.toContain('请求超时');
  });

  it('provides matching zh and en bilingual copy for diagnostic hardening messages', () => {
    expect(AGENTHUB_PANEL_MESSAGES_ZH.ahRunnerStatusTimeout).toContain('超时');
    expect(AGENTHUB_PANEL_MESSAGES_EN.ahRunnerStatusTimeout).toContain('Timed out');
    expect(AGENTHUB_PANEL_MESSAGES_EN.ahRunnerCachedSampleAt('12:00:00')).toBe('Cached 12:00:00');
    expect(AGENTHUB_PANEL_MESSAGES_EN.ahRunnerRecentSampleAt('12:00:00')).toBe('Sampled 12:00:00');
    expect(DEVICES_TERMINAL_MESSAGES_ZH.devScreenshotStaleBadge('12:00:00')).toBe('截图为旧画面（12:00:00）');
    expect(DEVICES_TERMINAL_MESSAGES_EN.devScreenshotStaleBadge('12:00:00')).toBe('Stale screenshot (12:00:00)');
    expect(DEVICES_TERMINAL_MESSAGES_EN.devScreenIpcFailed).toContain('Shizuku');
    expect(DEVICES_TERMINAL_MESSAGES_EN.devMediaFailed('Play')).toBe('Media control failed: Play');
    expect(DEVICES_TERMINAL_MESSAGES_EN.winDriverNotReadyCached).toContain('keeping previous');
    expect(DEVICES_TERMINAL_MESSAGES_EN.winDisconnectedCached).toContain('keeping previous');
    expect(DEVICES_TERMINAL_MESSAGES_EN.winCachedSampleAt('12:00:00')).toBe('Cached 12:00:00');
  });
});
