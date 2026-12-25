/**
 * Behavioral regression tests for desktopDriverClient and WindowsLiveDriverCard:
 * - Preserves structured failure payloads on ok:false, HTTP 400/403/500/503, non-JSON, timeout, and network errors
 * - Strictly gates UIA, capture, and FloorJob badges on ok === true
 * - Displays pill-danger + role="alert" with exact error/detail and zero false pill-ok states
 * - Clears stale receipts on snapshot refresh when a window disappears or the driver disconnects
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

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  idCounter: 0,
  effects: [] as Array<() => void>,
}));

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
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useContext: () => null,
    useEffect: (effect: () => void) => {
      hookState.effects.push(effect);
    },
    useId: () => `:osmat-test-${++hookState.idCounter}:`,
  };
});

import {
  captureDesktopWindowPrint,
  fetchDesktopSnapshot,
  inspectDesktopWindowUia,
  probeDesktopControl,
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
    title: '无标题 - 记事本',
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
    selfSetPids: [1234, 1235, 1236],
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

function findButtonByText(node: ReactNode, label: string): ReactElement<{ onClick?: () => unknown }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; onClick?: () => unknown }>(node)) {
    if (node.type === 'button' && extractText(node.props.children).includes(label)) {
      return node;
    }
    return findButtonByText(node.props.children, label);
  }
  return null;
}

function renderCard(): { tree: ReactElement; html: string } {
  hookState.cursor = 0;
  hookState.idCounter = 0;
  hookState.effects = [];
  const tree = WindowsLiveDriverCard({ hostPlatform: 'win32' });
  const savedCursor = hookState.cursor;
  const html = renderToStaticMarkup(tree);
  hookState.cursor = savedCursor;
  return { tree, html };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function clickButton(tree: ReactElement, label: string): Promise<void> {
  const btn = findButtonByText(tree, label);
  expect(btn, `expected button containing "${label}"`).not.toBeNull();
  btn?.props.onClick?.();
  await flushMicrotasks();
}

beforeEach(() => {
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.idCounter = 0;
  hookState.effects = [];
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
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
  vi.restoreAllMocks();
});

describe('desktopDriverClient structured failure handling', () => {
  it('preserves ok:false, HTTP 503, HTTP 400, HTTP 500, timeout, and network errors in inspectDesktopWindowUia', async () => {
    const win = makeWindow();

    // 1. HTTP 200 with ok: false
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        hwnd: win.hwnd,
        epoch: 1,
        foregroundUnchanged: true,
        nodeCount: 0,
        nodes: [],
        error: 'SAFETY_GATE_DENIED: Target window rejected by safety gate.',
      }),
    ) as typeof fetch;
    const denied = await inspectDesktopWindowUia(win);
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe('SAFETY_GATE_DENIED: Target window rejected by safety gate.');

    // 2. HTTP 503 DRIVER_BINARY_NOT_FOUND
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        hwnd: win.hwnd,
        epoch: 2,
        foregroundUnchanged: true,
        nodeCount: 0,
        nodes: [],
        error: 'DRIVER_BINARY_NOT_FOUND: osmat-win-driver.exe missing',
      }, 503),
    ) as typeof fetch;
    const missing = await inspectDesktopWindowUia(win);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('DRIVER_BINARY_NOT_FOUND');

    // 3. HTTP 400 invalid_hwnd
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ ok: false, error: 'invalid_hwnd', message: 'Positive integer hwnd is required.' }, 400),
    ) as typeof fetch;
    const badReq = await inspectDesktopWindowUia(win);
    expect(badReq.ok).toBe(false);
    expect(badReq.error).toContain('invalid_hwnd');

    // 4. HTTP 500 non-JSON
    globalThis.fetch = vi.fn(async () =>
      new Response('Internal Server Error', { status: 500, headers: { 'Content-Type': 'text/plain' } }),
    ) as typeof fetch;
    const serverErr = await inspectDesktopWindowUia(win);
    expect(serverErr.ok).toBe(false);
    expect(serverErr.error).toBe('HTTP 500');

    // 5. Network failure
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const netErr = await inspectDesktopWindowUia(win);
    expect(netErr.ok).toBe(false);
    expect(netErr.error).toBe('Failed to fetch');

    // 6. Timeout AbortError
    globalThis.fetch = vi.fn(async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;
    const timeoutErr = await inspectDesktopWindowUia(win);
    expect(timeoutErr.ok).toBe(false);
    expect(timeoutErr.error).toContain('超时');
  });

  it('preserves HTTP 403 forbidden_path, HTTP 500, ok:false, and network errors in captureDesktopWindowPrint', async () => {
    const win = makeWindow();

    // HTTP 403 forbidden_path
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        error: 'forbidden_path',
        message: 'WorkspaceBoundaryError: capture file escapes workspace root.',
      }, 403),
    ) as typeof fetch;
    const forbidden = await captureDesktopWindowPrint(win);
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error).toContain('forbidden_path');
    expect(forbidden.error).toContain('WorkspaceBoundaryError');

    // HTTP 200 ok: false
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        hwnd: win.hwnd,
        width: 0,
        height: 0,
        bytesWritten: 0,
        outputPath: '',
        foregroundUnchanged: true,
        error: 'CAPTURE_FAILED: PrintWindow returned 0',
      }),
    ) as typeof fetch;
    const failed = await captureDesktopWindowPrint(win);
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('CAPTURE_FAILED: PrintWindow returned 0');

    // HTTP 500
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ ok: false, error: 'HUB_INTERNAL_ERROR' }, 500),
    ) as typeof fetch;
    const http500 = await captureDesktopWindowPrint(win);
    expect(http500.ok).toBe(false);
    expect(http500.error).toBe('HUB_INTERNAL_ERROR');
  });

  it('preserves HTTP 503 DRIVER_BINARY_NOT_FOUND, HTTP 500, ok:false, and network errors in verifyDesktopFloorJob', async () => {
    // HTTP 503 DRIVER_BINARY_NOT_FOUND
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        jobKillOnCloseArmed: false,
        breakawayAllowed: false,
        windowsHideApplied: true,
        spawnedChildPid: 0,
        survivingProcessesAfterClose: 0,
        durationMs: 2,
        detail: 'DRIVER_BINARY_NOT_FOUND: osmat-win-driver.exe not found',
      }, 503),
    ) as typeof fetch;
    const missing = await verifyDesktopFloorJob();
    expect(missing.source).toBe('http-hub');
    expect(missing.result.ok).toBe(false);
    expect(missing.result.detail).toContain('DRIVER_BINARY_NOT_FOUND');

    // HTTP 500 non-JSON
    globalThis.fetch = vi.fn(async () =>
      new Response('boom', { status: 500, headers: { 'Content-Type': 'text/plain' } }),
    ) as typeof fetch;
    const err500 = await verifyDesktopFloorJob();
    expect(err500.result.ok).toBe(false);
    expect(err500.result.detail).toBe('HTTP 500');

    // Network error
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const netErr = await verifyDesktopFloorJob();
    expect(netErr.source).toBe('disconnected');
    expect(netErr.result.ok).toBe(false);
    expect(netErr.result.detail).toBe('ECONNREFUSED');
  });

  it('preserves fetchDesktopSnapshot and probeDesktopControl behavior on HTTP 503 JSON payloads', async () => {
    const unavailableHost = makeHostStatus({ ok: false, driverAvailable: false, error: 'DRIVER_BINARY_NOT_FOUND' });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) return jsonResponse({ ...unavailableHost, report: unavailableHost }, 503);
      if (url.includes('/v1/desktop/windows')) return jsonResponse({ ok: false, driverAvailable: false, windows: [] }, 503);
      if (url.includes('/v1/desktop/control-status')) return jsonResponse({ ok: false, error: 'not_ready' }, 503);
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const snap = await fetchDesktopSnapshot();
    expect(snap.source).toBe('http-hub');
    expect(snap.hostStatus?.driverAvailable).toBe(false);
    expect(snap.windows).toEqual([]);

    const probe = await probeDesktopControl();
    expect(probe.ok).toBe(false);
    expect(probe.error).toBe('not_ready');
  });

  it('preserves ok:false and DESKTOP_LOCKED error on HTTP 200 /v1/desktop/windows', async () => {
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) return jsonResponse({ ...host, report: host });
      if (url.includes('/v1/desktop/windows')) {
        return jsonResponse({ ok: false, driverAvailable: true, windows: [], error: lockMsg });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const snap = await fetchDesktopSnapshot();
    expect(snap.source).toBe('http-hub');
    expect(snap.hostStatus?.driverAvailable).toBe(true);
    expect(snap.windows).toEqual([]);
    expect(snap.windowsOk).toBe(false);
    expect(snap.windowsError).toBe(lockMsg);
  });

  it('preserves Tauri IPC native rejection errors without falling back to HTTP', async () => {
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_desktop_host_status') throw new Error('Command osmat_desktop_host_status not found');
      if (cmd === 'osmat_host_doctor') return host;
      if (cmd === 'osmat_desktop_windows') throw lockMsg;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    const fetchMock = vi.fn(async () => new Response('', { status: 500 }));
    globalThis.fetch = fetchMock as typeof fetch;
    (globalThis as { window?: Record<string, unknown> }).window = {
      ...(globalThis as { window?: Record<string, unknown> }).window,
      __TAURI_INTERNALS__: { invoke: invokeMock },
    };

    const snap = await fetchDesktopSnapshot();
    expect(snap.source).toBe('tauri-ipc');
    expect(snap.hostStatus?.driverAvailable).toBe(true);
    expect(snap.windows).toEqual([]);
    expect(snap.windowsOk).toBe(false);
    expect(snap.windowsError).toBe(lockMsg);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('WindowsLiveDriverCard receipt ok-gating and stale receipt clearing', () => {
  it('gates UIA, capture, and FloorJob receipts strictly on ok === true and replaces stale receipts on failure', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();

    let uiaResponder: () => Response | Promise<Response> = () =>
      jsonResponse({
        ok: true,
        hwnd: 101,
        epoch: 1,
        foregroundUnchanged: true,
        nodeCount: 1,
        nodes: [{
          refId: '@e1',
          epoch: 1,
          name: '文本编辑器',
          controlType: 'Document',
          automationId: 'Editor',
          rect: { left: 0, top: 0, width: 400, height: 300 },
          supportsInvoke: false,
          supportsValue: true,
          isPassword: false,
        }],
      } satisfies DesktopUiaInspectionResult);

    let captureResponder: () => Response | Promise<Response> = () =>
      jsonResponse({
        ok: true,
        hwnd: 101,
        width: 1280,
        height: 720,
        bytesWritten: 24576,
        outputPath: 'captures/window-101.bmp',
        foregroundUnchanged: true,
      } satisfies DesktopPrintWindowResult);

    let floorResponder: () => Response | Promise<Response> = () =>
      jsonResponse({
        ok: true,
        jobKillOnCloseArmed: true,
        breakawayAllowed: false,
        windowsHideApplied: true,
        spawnedChildPid: 9001,
        survivingProcessesAfterClose: 0,
        durationMs: 14,
        detail: 'Zero surviving child processes.',
      } satisfies FloorJobVerificationResult);

    let snapshotWindows: LiveDesktopWindowInfo[] = [notepad];
    let snapshotHost: DesktopHostDoctorReport | null = host;
    let disconnectSnapshot = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        if (disconnectSnapshot) throw new Error('offline');
        return jsonResponse(snapshotHost ? { ...snapshotHost, report: snapshotHost } : {}, snapshotHost?.driverAvailable ? 200 : 503);
      }
      if (url.includes('/v1/desktop/windows')) {
        if (disconnectSnapshot) throw new Error('offline');
        return jsonResponse({ ok: true, driverAvailable: snapshotHost?.driverAvailable ?? false, windows: snapshotWindows });
      }
      if (url.includes('/v1/desktop/inspect-uia')) return await uiaResponder();
      if (url.includes('/v1/desktop/capture-window')) return await captureResponder();
      if (url.includes('/v1/desktop/floor-job-verify')) return await floorResponder();
      return new Response('', { status: 404 });
    }) as typeof fetch;

    // Initial mount effect triggers refreshSnapshot to populate windows & hostStatus
    let view = renderCard();
    for (const fx of hookState.effects) fx();
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('notepad.exe');

    // 1. UIA ok: true renders green focus badge & node chip
    await clickButton(view.tree, '读取元素');
    view = renderCard();
    expect(view.html).toContain('未打断当前焦点');
    expect(view.html).toContain('文本编辑器');
    expect(view.html).not.toContain('读取失败');

    // 2. UIA ok: false replaces stale receipt with pill-danger + role="alert" and zero false pill-ok
    uiaResponder = () =>
      jsonResponse({
        ok: false,
        hwnd: 101,
        epoch: 2,
        foregroundUnchanged: true,
        nodeCount: 0,
        nodes: [],
        error: 'SAFETY_GATE_DENIED: Target window rejected by safety gate.',
      } satisfies DesktopUiaInspectionResult);
    await clickButton(view.tree, '读取元素');
    view = renderCard();
    expect(view.html).toContain('pill-danger');
    expect(view.html).toContain('读取失败');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('SAFETY_GATE_DENIED: Target window rejected by safety gate.');
    expect(view.html).not.toContain('未打断当前焦点');
    expect(view.html).not.toContain('文本编辑器');

    // 3. Capture ok: true renders green focus badge & dimensions
    await clickButton(view.tree, '截图');
    view = renderCard();
    expect(view.html).toContain('未打断当前焦点');
    expect(view.html).toContain('1280 × 720 px');

    // 4. Capture HTTP 403 forbidden_path replaces stale receipt with pill-danger + role="alert"
    captureResponder = () =>
      jsonResponse({ ok: false, error: 'forbidden_path', message: 'WorkspaceBoundaryError: escaped' }, 403);
    await clickButton(view.tree, '截图');
    view = renderCard();
    expect(view.html).toContain('截图失败');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('forbidden_path');
    expect(view.html).not.toContain('未打断当前焦点');
    expect(view.html).not.toContain('1280 × 720 px');
    expect(view.html).not.toContain('0 × 0 px');

    // 5. FloorJob ok: true renders green 残留子进程：0
    await clickButton(view.tree, '检验零残留');
    view = renderCard();
    expect(view.html).toContain('残留子进程：0');
    expect(view.html).not.toContain('检验失败');

    // 6. FloorJob HTTP 503 DRIVER_BINARY_NOT_FOUND replaces stale receipt with pill-danger + role="alert"
    floorResponder = () =>
      jsonResponse({
        ok: false,
        jobKillOnCloseArmed: false,
        breakawayAllowed: false,
        windowsHideApplied: true,
        spawnedChildPid: 0,
        survivingProcessesAfterClose: 0,
        durationMs: 1,
        detail: 'DRIVER_BINARY_NOT_FOUND: osmat-win-driver.exe missing',
      } satisfies FloorJobVerificationResult, 503);
    await clickButton(view.tree, '检验零残留');
    view = renderCard();
    expect(view.html).toContain('检验失败');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('DRIVER_BINARY_NOT_FOUND: osmat-win-driver.exe missing');
    expect(view.html).not.toContain('残留子进程：0');

    // 7. FloorJob network failure replaces stale receipt with structured error
    floorResponder = () => {
      throw new TypeError('Network unreachable');
    };
    await clickButton(view.tree, '检验零残留');
    view = renderCard();
    expect(view.html).toContain('检验失败');
    expect(view.html).toContain('Network unreachable');
    expect(view.html).not.toContain('残留子进程：0');

    // 8. Refresh when target window disappears clears stale window receipt, keeps FloorJob receipt
    snapshotWindows = [makeWindow({ hwnd: 202, exeName: 'code.exe', title: 'Osmat' })];
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).not.toContain('后台截图 · notepad.exe');
    expect(view.html).toContain('检验失败');

    // 9. Refresh when driverAvailable becomes false preserves cached windows, hostStatus, and FloorJob receipt with inline alert
    snapshotHost = makeHostStatus({ ok: false, driverAvailable: false });
    snapshotWindows = [];
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('桌面组件未就绪');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('缓存采样');
    expect(view.html).toContain('code.exe');
    expect(view.html).toContain('检验失败');
    expect(view.html).toContain('Network unreachable');

    // 10. Reconnect, capture a receipt, then disconnect -> preserves windows, receipts, and renders freshness/error banner
    snapshotHost = host;
    snapshotWindows = [notepad];
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    await clickButton(view.tree, '读取元素');
    view = renderCard();
    expect(view.html).toContain('窗口元素 · notepad.exe');

    disconnectSnapshot = true;
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('未连接桌面驱动');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('缓存采样');
    expect(view.html).toContain('notepad.exe');
    expect(view.html).toContain('窗口元素 · notepad.exe');
    expect(view.html).toContain('检验失败');
  });

  it('renders unlock alert instead of empty-window copy on HTTP 200 and Tauri IPC DESKTOP_LOCKED receipts', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';

    let windowsPayload: Record<string, unknown> = {
      ok: true,
      driverAvailable: true,
      windows: [notepad],
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) return jsonResponse({ ...host, report: host });
      if (url.includes('/v1/desktop/windows')) return jsonResponse(windowsPayload);
      if (url.includes('/v1/desktop/inspect-uia')) {
        return jsonResponse({
          ok: true,
          hwnd: 101,
          epoch: 1,
          foregroundUnchanged: true,
          nodeCount: 1,
          nodes: [{
            refId: '@e1',
            epoch: 1,
            name: '编辑器',
            controlType: 'Document',
            automationId: 'Editor',
            rect: { left: 0, top: 0, width: 400, height: 300 },
            supportsInvoke: false,
            supportsValue: true,
            isPassword: false,
          }],
        } satisfies DesktopUiaInspectionResult);
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    // Initial unlocked render + UIA receipt
    let view = renderCard();
    for (const fx of hookState.effects) fx();
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('notepad.exe');
    await clickButton(view.tree, '读取元素');
    view = renderCard();
    expect(view.html).toContain('窗口元素 · notepad.exe');

    // Lock screen via HTTP 200 { ok: false, driverAvailable: true, windows: [], error: DESKTOP_LOCKED }
    windowsPayload = { ok: false, driverAvailable: true, windows: [], error: lockMsg };
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('pill-danger');
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('当前未检出可协同的可见桌面窗口');
    expect(view.html).not.toContain('notepad.exe');
    expect(view.html).not.toContain('窗口元素 · notepad.exe');

    // Unlock with 0 visible windows clears the lock alert and restores normal empty copy
    windowsPayload = { ok: true, driverAvailable: true, windows: [] };
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('当前未检出可协同的可见桌面窗口。');
    expect(view.html).not.toContain('role="alert"');
    expect(view.html).not.toContain('DESKTOP_LOCKED');

    // Tauri IPC native rejection surfaces DESKTOP_LOCKED without HTTP fallback
    const fetchMock = vi.fn(async () => new Response('', { status: 500 }));
    globalThis.fetch = fetchMock as typeof fetch;
    (globalThis as { window?: Record<string, unknown> }).window = {
      ...(globalThis as { window?: Record<string, unknown> }).window,
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'osmat_desktop_host_status') return host;
          if (cmd === 'osmat_desktop_windows') throw lockMsg;
          throw new Error(`Command ${cmd} not found`);
        }),
      },
    };
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('pill-danger');
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('当前未检出可协同的可见桌面窗口');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('discards stale in-flight UIA inspect and capture receipts that resolve after a DESKTOP_LOCKED refresh', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';

    let windowsPayload: Record<string, unknown> = {
      ok: true,
      driverAvailable: true,
      windows: [notepad],
    };
    let resolvePendingUia: ((res: Response) => void) | null = null;
    let resolvePendingCapture: ((res: Response) => void) | null = null;

    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) return Promise.resolve(jsonResponse({ ...host, report: host }));
      if (url.includes('/v1/desktop/windows')) return Promise.resolve(jsonResponse(windowsPayload));
      if (url.includes('/v1/desktop/inspect-uia')) {
        return new Promise<Response>((resolve) => {
          resolvePendingUia = resolve;
        });
      }
      if (url.includes('/v1/desktop/capture-window')) {
        return new Promise<Response>((resolve) => {
          resolvePendingCapture = resolve;
        });
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof fetch;

    // 1. Initial unlocked render with notepad visible
    let view = renderCard();
    for (const fx of hookState.effects) fx();
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('notepad.exe');

    // 2. Start UIA inspect but keep the response pending
    const inspectBtn = findButtonByText(view.tree, '读取元素');
    expect(inspectBtn).not.toBeNull();
    inspectBtn?.props.onClick?.();
    await flushMicrotasks();
    expect(resolvePendingUia).not.toBeNull();

    // 3. Refresh receives DESKTOP_LOCKED while UIA request is still in-flight
    windowsPayload = { ok: false, driverAvailable: true, windows: [], error: lockMsg };
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('窗口元素 · notepad.exe');

    // 4. Release the stale UIA success response -> must NOT reappear alongside lock alert
    resolvePendingUia!(
      jsonResponse({
        ok: true,
        hwnd: 101,
        epoch: 1,
        foregroundUnchanged: true,
        nodeCount: 1,
        nodes: [{
          refId: '@e1',
          epoch: 1,
          name: '陈旧节点',
          controlType: 'Document',
          automationId: 'Editor',
          rect: { left: 0, top: 0, width: 400, height: 300 },
          supportsInvoke: false,
          supportsValue: true,
          isPassword: false,
        }],
      } satisfies DesktopUiaInspectionResult),
    );
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('窗口元素 · notepad.exe');
    expect(view.html).not.toContain('陈旧节点');

    // 5. Unlock -> start capture -> lock again -> unlock -> release pre-lock capture (ABA check)
    windowsPayload = { ok: true, driverAvailable: true, windows: [notepad] };
    await clickButton(view.tree, '刷新窗口');
    view = renderCard();
    const captureBtn = findButtonByText(view.tree, '截图');
    expect(captureBtn).not.toBeNull();
    captureBtn?.props.onClick?.();
    await flushMicrotasks();
    expect(resolvePendingCapture).not.toBeNull();

    windowsPayload = { ok: false, driverAvailable: true, windows: [], error: lockMsg };
    await clickButton(view.tree, '刷新窗口');
    windowsPayload = { ok: true, driverAvailable: true, windows: [notepad] };
    await clickButton(view.tree, '刷新窗口');

    resolvePendingCapture!(
      jsonResponse({
        ok: true,
        hwnd: 101,
        width: 1280,
        height: 720,
        bytesWritten: 24576,
        outputPath: 'captures/stale-101.bmp',
        foregroundUnchanged: true,
      } satisfies DesktopPrintWindowResult),
    );
    await flushMicrotasks();
    view = renderCard();
    expect(view.html).toContain('notepad.exe');
    expect(view.html).not.toContain('后台截图 · notepad.exe');
    expect(view.html).not.toContain('captures/stale-101.bmp');
  });
});
