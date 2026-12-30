/**
 * Behavioral regression tests for WindowsLiveDriverCard disconnect cleanup & desktopDriverClient i18n:
 * - Aborts and drops in-flight UIA inspect, capture, and FloorJob verify actions on disconnect/unavailable
 * - Disables cached actions and switches cached DPI/FloorJob pills from pill-ok to pill-warn while disconnected,
 *   then restores pill-ok, re-enables actions, and clears refreshError upon reconnect
 * - Localizes timeout, abort, JSON parse, non-JSON, network, and Tauri IPC errors for English (`en`) with zero CJK leakage
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DesktopUiaInspectionResult,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
} from '@osmat/protocol';

type LocaleCode = 'zh' | 'en';

const CJK_RE = /[\u4e00-\u9fff]/;

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  idCounter: 0,
  locale: 'zh' as LocaleCode,
  pendingEffects: [] as Array<() => void>,
}));

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((item, idx) => !Object.is(item, prev[idx]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.slots[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(hookState.slots[idx] as T)
          : next;
      };
      return [hookState.slots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = { current: initial };
      }
      return hookState.slots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { fn, deps };
      }
      return (hookState.slots[idx] as { fn: T }).fn;
    },
    useEffect: (effect: () => void, deps?: readonly unknown[]) => {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx] as { deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { deps };
        hookState.pendingEffects.push(effect);
      }
    },
    useContext: () => null,
    useId: () => `:osmat-disconnect-i18n-${++hookState.idCounter}:`,
  };
});

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return {
    ...actual,
    useI18n: () => {
      const m = actual.getMessages(hookState.locale);
      return { locale: hookState.locale, t: m, m, setLocale: (next: LocaleCode) => { hookState.locale = next; } };
    },
  };
});

import {
  captureDesktopWindowPrint,
  fetchDesktopSnapshot,
  inspectDesktopWindowUia,
  verifyDesktopFloorJob,
} from '../src/utils/desktopDriverClient';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';

const origFetch = globalThis.fetch;
const origWindow = (globalThis as { window?: unknown }).window;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeWindow(overrides: Partial<LiveDesktopWindowInfo> = {}): LiveDesktopWindowInfo {
  return {
    hwnd: 101,
    pid: 4001,
    exeName: 'notepad.exe',
    className: 'Notepad',
    normalizedClass: 'StandardWin32Window',
    title: 'Untitled - Notepad',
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
    selfSetPids: [1234, 1235],
    floorJobKernelVerified: true,
    antiFlashCloakSupported: true,
    snapLayoutsSupported: true,
    ...overrides,
  };
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButtonByText(
  node: ReactNode,
  label: string,
): ReactElement<{ disabled?: boolean; onClick?: () => unknown }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; disabled?: boolean; onClick?: () => unknown }>(node)) {
    if (node.type === 'button' && extractText(node.props.children).includes(label)) {
      return node;
    }
    return findButtonByText(node.props.children, label);
  }
  return null;
}

function renderCard(): { tree: ReactElement; html: string } {
  hookState.cursor = 0;
  hookState.pendingEffects = [];
  const tree = WindowsLiveDriverCard({ hostPlatform: 'win32' });
  const savedCursor = hookState.cursor;
  const html = renderToStaticMarkup(tree);
  hookState.cursor = savedCursor;
  return { tree, html };
}

function runPendingEffects(): void {
  const effects = hookState.pendingEffects.splice(0);
  for (const fx of effects) fx();
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.idCounter = 0;
  hookState.locale = 'zh';
  hookState.pendingEffects = [];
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
  };
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
  vi.restoreAllMocks();
});

describe('WindowsLiveDriverCard disconnect abort and stale-state recovery', () => {
  it('aborts and drops in-flight UIA, capture, and FloorJob requests when refresh transitions to disconnected', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();

    let disconnectSnapshot = false;
    let uiaSignal: AbortSignal | undefined;
    let resolveUia: ((res: Response) => void) | null = null;
    let captureSignal: AbortSignal | undefined;
    let resolveCapture: ((res: Response) => void) | null = null;
    let floorSignal: AbortSignal | undefined;
    let resolveFloor: ((res: Response) => void) | null = null;

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        if (disconnectSnapshot) return Promise.reject(new Error('offline'));
        return Promise.resolve(jsonResponse({ ...host, report: host }));
      }
      if (url.includes('/v1/desktop/windows')) {
        if (disconnectSnapshot) return Promise.reject(new Error('offline'));
        return Promise.resolve(jsonResponse({ ok: true, driverAvailable: true, windows: [notepad] }));
      }
      if (url.includes('/v1/desktop/inspect-uia')) {
        uiaSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveUia = resolve;
        });
      }
      if (url.includes('/v1/desktop/capture-window')) {
        captureSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveCapture = resolve;
        });
      }
      if (url.includes('/v1/desktop/floor-job-verify')) {
        floorSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFloor = resolve;
        });
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof fetch;

    // 1. Mount & load connected snapshot
    renderCard();
    runPendingEffects();
    await flushMicrotasks();
    let view = renderCard();
    expect(view.html).toContain('notepad.exe');

    // 2. Start UIA inspect + FloorJob verify concurrently and keep both pending
    findButtonByText(view.tree, '读取元素')?.props.onClick?.();
    findButtonByText(view.tree, '检验零残留')?.props.onClick?.();
    await flushMicrotasks();
    expect(resolveUia).not.toBeNull();
    expect(resolveFloor).not.toBeNull();
    expect(uiaSignal?.aborted).toBe(false);
    expect(floorSignal?.aborted).toBe(false);

    view = renderCard();
    expect(view.html).toContain('正在检验…');

    // 3. Disconnect on refresh -> aborts both in-flight signals and clears busy states
    disconnectSnapshot = true;
    findButtonByText(view.tree, '刷新窗口')?.props.onClick?.();
    await flushMicrotasks();
    expect(uiaSignal?.aborted).toBe(true);
    expect(floorSignal?.aborted).toBe(true);

    view = renderCard();
    expect(view.html).toContain('未连接桌面驱动');
    expect(view.html).not.toContain('正在检验…');
    expect(view.html).toContain('检验零残留');

    // 4. Late settlement of stale UIA & FloorJob responses must be dropped
    resolveUia!(
      jsonResponse({
        ok: true,
        hwnd: 101,
        epoch: 1,
        foregroundUnchanged: true,
        nodeCount: 1,
        nodes: [{
          refId: '@e1',
          epoch: 1,
          name: 'StaleEditor',
          controlType: 'Document',
          automationId: 'Editor',
          rect: { left: 0, top: 0, width: 400, height: 300 },
          supportsInvoke: false,
          supportsValue: true,
          isPassword: false,
        }],
      } satisfies DesktopUiaInspectionResult),
    );
    resolveFloor!(
      jsonResponse({
        ok: true,
        jobKillOnCloseArmed: true,
        breakawayAllowed: false,
        windowsHideApplied: true,
        spawnedChildPid: 9001,
        survivingProcessesAfterClose: 0,
        durationMs: 12,
        detail: 'Zero surviving child processes.',
      } satisfies FloorJobVerificationResult),
    );
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).not.toContain('StaleEditor');
    expect(view.html).not.toContain('窗口元素 · notepad.exe');
    expect(view.html).not.toContain('残留子进程：0');

    // 5. Reconnect -> start capture -> disconnect -> late capture must be aborted & dropped
    disconnectSnapshot = false;
    findButtonByText(view.tree, '刷新窗口')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();
    findButtonByText(view.tree, '截图')?.props.onClick?.();
    await flushMicrotasks();
    expect(resolveCapture).not.toBeNull();
    expect(captureSignal?.aborted).toBe(false);

    disconnectSnapshot = true;
    findButtonByText(view.tree, '刷新窗口')?.props.onClick?.();
    await flushMicrotasks();
    expect(captureSignal?.aborted).toBe(true);

    resolveCapture!(
      jsonResponse({
        ok: true,
        hwnd: 101,
        width: 1280,
        height: 720,
        bytesWritten: 24576,
        outputPath: 'captures/stale-disconnect.bmp',
        foregroundUnchanged: true,
      } satisfies DesktopPrintWindowResult),
    );
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).not.toContain('后台截图 · notepad.exe');
    expect(view.html).not.toContain('stale-disconnect.bmp');
  });

  it('disables cached actions and marks cached DPI/FloorJob pills stale on disconnect, then recovers on reconnect', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();
    let disconnectSnapshot = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        if (disconnectSnapshot) throw new Error('offline');
        return jsonResponse({ ...host, report: host });
      }
      if (url.includes('/v1/desktop/windows')) {
        if (disconnectSnapshot) throw new Error('offline');
        return jsonResponse({ ok: true, driverAvailable: true, windows: [notepad] });
      }
      if (url.includes('/v1/desktop/floor-job-verify')) {
        return jsonResponse({
          ok: true,
          jobKillOnCloseArmed: true,
          breakawayAllowed: false,
          windowsHideApplied: true,
          spawnedChildPid: 9001,
          survivingProcessesAfterClose: 0,
          durationMs: 11,
          detail: 'ok',
        } satisfies FloorJobVerificationResult);
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    // 1. Connected with green FloorJob receipt
    renderCard();
    runPendingEffects();
    await flushMicrotasks();
    let view = renderCard();
    findButtonByText(view.tree, '检验零残留')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();

    expect(findButtonByText(view.tree, '读取元素')?.props.disabled).toBe(false);
    expect(findButtonByText(view.tree, '截图')?.props.disabled).toBe(false);
    expect(findButtonByText(view.tree, '检验零残留')?.props.disabled).toBe(false);
    expect(view.html).toContain('<span class="pill pill-ok">PerMonitorAwareV2</span>');
    expect(view.html).toContain('<span class="pill tabular pill-ok">残留子进程：0</span>');

    // 2. Disconnect -> cached actions disabled, green pill-ok downgraded to pill-warn
    disconnectSnapshot = true;
    findButtonByText(view.tree, '刷新窗口')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();

    expect(findButtonByText(view.tree, '读取元素')?.props.disabled).toBe(true);
    expect(findButtonByText(view.tree, '截图')?.props.disabled).toBe(true);
    expect(findButtonByText(view.tree, '检验零残留')?.props.disabled).toBe(true);
    expect(findButtonByText(view.tree, '刷新窗口')?.props.disabled).toBe(false);
    expect(view.html).toContain('<span class="pill pill-warn">PerMonitorAwareV2</span>');
    expect(view.html).toContain('<span class="pill tabular pill-warn">残留子进程：0</span>');
    expect(view.html).not.toContain('<span class="pill pill-ok">PerMonitorAwareV2</span>');
    expect(view.html).not.toContain('<span class="pill tabular pill-ok">残留子进程：0</span>');
    expect(view.html).toContain('role="alert"');

    // 3. Reconnect via Refresh -> restores pill-ok, re-enables actions, clears refreshError
    disconnectSnapshot = false;
    findButtonByText(view.tree, '刷新窗口')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();

    expect(findButtonByText(view.tree, '读取元素')?.props.disabled).toBe(false);
    expect(findButtonByText(view.tree, '截图')?.props.disabled).toBe(false);
    expect(findButtonByText(view.tree, '检验零残留')?.props.disabled).toBe(false);
    expect(view.html).toContain('<span class="pill pill-ok">PerMonitorAwareV2</span>');
    expect(view.html).toContain('<span class="pill tabular pill-ok">残留子进程：0</span>');
    expect(view.html).not.toContain('role="alert"');
  });
});

describe('desktopDriverClient English locale error localization', () => {
  it('returns English timeout, abort, JSON parse, non-JSON, network, and Tauri IPC errors with zero CJK leakage', async () => {
    const win = makeWindow();

    // 1. Caller abort across all four functions
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const snapAbort = await fetchDesktopSnapshot(abortedCtrl.signal, 'en');
    const floorAbort = await verifyDesktopFloorJob(abortedCtrl.signal, 'en');
    const uiaAbort = await inspectDesktopWindowUia(win, abortedCtrl.signal, 'en');
    const capAbort = await captureDesktopWindowPrint(win, abortedCtrl.signal, 'en');
    for (const msg of [snapAbort.error, floorAbort.result.detail, uiaAbort.error, capAbort.error]) {
      expect(msg).toBe('Request cancelled');
      expect(CJK_RE.test(msg ?? '')).toBe(false);
    }

    // 2. HTTP timeout
    globalThis.fetch = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;
    const snapTimeout = await fetchDesktopSnapshot(undefined, 'en');
    const floorTimeout = await verifyDesktopFloorJob(undefined, 'en');
    const uiaTimeout = await inspectDesktopWindowUia(win, undefined, 'en');
    const capTimeout = await captureDesktopWindowPrint(win, undefined, 'en');
    for (const msg of [snapTimeout.error, floorTimeout.result.detail, uiaTimeout.error, capTimeout.error]) {
      expect(msg?.toLowerCase()).toContain('timed out');
      expect(CJK_RE.test(msg ?? '')).toBe(false);
    }

    // 3. JSON parse failure
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }) as unknown as Response) as typeof fetch;
    const snapBadJson = await fetchDesktopSnapshot(undefined, 'en');
    expect(snapBadJson.error).toContain('JSON');
    expect(CJK_RE.test(snapBadJson.error ?? '')).toBe(false);

    // 4. Non-JSON 200 response
    globalThis.fetch = vi.fn(async () =>
      new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ) as typeof fetch;
    const uiaNonJson = await inspectDesktopWindowUia(win, undefined, 'en');
    expect(uiaNonJson.error).toContain('non-JSON');
    expect(CJK_RE.test(uiaNonJson.error ?? '')).toBe(false);

    // 5. Network failure with empty error message
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('');
    }) as typeof fetch;
    const capNet = await captureDesktopWindowPrint(win, undefined, 'en');
    expect(capNet.error).toContain('Unable to connect');
    expect(CJK_RE.test(capNet.error ?? '')).toBe(false);

    // 6. Tauri IPC timeout and command failure without message
    vi.useFakeTimers();
    const host = makeHostStatus();
    (globalThis as { window?: Record<string, unknown> }).window = {
      ...(globalThis as { window?: Record<string, unknown> }).window,
      __TAURI_INTERNALS__: {
        invoke: vi.fn((cmd: string) => {
          if (cmd === 'osmat_desktop_host_status') return Promise.resolve(host);
          return new Promise(() => {});
        }),
      },
    };
    const ipcTimeoutPromise = fetchDesktopSnapshot(undefined, 'en');
    await vi.advanceTimersByTimeAsync(2_400);
    const ipcTimeoutSnap = await ipcTimeoutPromise;
    expect(ipcTimeoutSnap.windowsOk).toBe(false);
    expect(ipcTimeoutSnap.windowsError?.toLowerCase()).toContain('timed out');
    expect(CJK_RE.test(ipcTimeoutSnap.windowsError ?? '')).toBe(false);
    vi.useRealTimers();

    (globalThis as { window?: Record<string, unknown> }).window = {
      ...(globalThis as { window?: Record<string, unknown> }).window,
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'osmat_desktop_host_status') return host;
          throw {};
        }),
      },
    };
    const ipcErrSnap = await fetchDesktopSnapshot(undefined, 'en');
    expect(ipcErrSnap.windowsOk).toBe(false);
    expect(ipcErrSnap.windowsError).toContain('Tauri command osmat_desktop_windows failed.');
    expect(CJK_RE.test(ipcErrSnap.windowsError ?? '')).toBe(false);
  });

  it('renders English error alerts with zero CJK leakage in WindowsLiveDriverCard under en locale', async () => {
    hookState.locale = 'en';
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) return jsonResponse({ ...host, report: host });
      if (url.includes('/v1/desktop/windows')) return jsonResponse({ ok: true, driverAvailable: true, windows: [notepad] });
      if (url.includes('/v1/desktop/inspect-uia')) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (url.includes('/v1/desktop/floor-job-verify')) {
        throw new TypeError('');
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    renderCard();
    runPendingEffects();
    await flushMicrotasks();
    let view = renderCard();

    findButtonByText(view.tree, 'Inspect UI')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('Request timed out');
    expect(CJK_RE.test(view.html)).toBe(false);

    findButtonByText(view.tree, 'Verify Zero Orphan')?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('Unable to connect to the local desktop service.');
    expect(CJK_RE.test(view.html)).toBe(false);
  });
});
