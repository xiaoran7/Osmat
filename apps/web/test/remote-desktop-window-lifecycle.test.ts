/**
 * Behavioral Regression Suite for RemoteDesktopStage Window Lifecycle (`remote-desktop-window-lifecycle.test.ts`):
 * - `RunnerDesktopRpcResult.errorCode` preservation & `focusRunnerDesktopWindow` AbortSignal forwarding
 * - Single-window `window_not_found` immediate full-screen fallback without retry/disconnect
 * - Preserved retry/error behavior for transient failures and `window_protected`
 * - Sequenced/abortable `handleSelectWindow` & `refreshWindows` under out-of-order responses
 * - Pre-switch `releaseAllInputs()` (`mouseup`) + `cancelPendingInputs()` and unmount abort cleanup
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, resetHooks } = vi.hoisted(() => {
  const hookState = {
    sIdx: 0,
    rIdx: 0,
    cIdx: 0,
    eIdx: 0,
    stateSlots: [] as Array<{ value: unknown; setter: (next: unknown) => void }>,
    refSlots: [] as Array<{ current: unknown }>,
    callbackSlots: [] as Array<{ fn: unknown; deps: unknown[] | undefined }>,
    effects: [] as Array<{ deps: unknown[] | undefined; cleanup?: (() => void) | void }>,
    pendingEffects: [] as Array<{ idx: number; fn: () => (() => void) | void }>,
  };
  return {
    hookState,
    resetHooks: () => {
      for (const eff of hookState.effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      hookState.sIdx = 0;
      hookState.rIdx = 0;
      hookState.cIdx = 0;
      hookState.eIdx = 0;
      hookState.stateSlots.length = 0;
      hookState.refSlots.length = 0;
      hookState.callbackSlots.length = 0;
      hookState.effects.length = 0;
      hookState.pendingEffects.length = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookState.sIdx++;
      if (!hookState.stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        hookState.stateSlots[idx] = slot;
      }
      return [hookState.stateSlots[idx]!.value as T, hookState.stateSlots[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hookState.rIdx++;
      if (!hookState.refSlots[idx]) hookState.refSlots[idx] = { current: initial };
      return hookState.refSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookState.cIdx++;
      const prev = hookState.callbackSlots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.callbackSlots[idx] = { fn, deps };
      }
      return hookState.callbackSlots[idx]!.fn as T;
    },
    useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
      const idx = hookState.eIdx++;
      const prev = hookState.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        hookState.effects[idx] = { deps };
        hookState.pendingEffects.push({ idx, fn });
      }
    },
  };
});

vi.mock('../src/styles/device-remote.css', () => ({}));
vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));

import {
  captureRunnerDesktopFrame,
  focusRunnerDesktopWindow,
  type RunnerDesktopInputPayload,
  type RunnerDesktopWindow,
} from '../src/lib/remoteDesktopClient';
import {
  isLatestRequest,
  shouldFallbackToFullScreenCapture,
} from '../src/lib/remoteDesktopInput';
import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopCanvasSurface } from '../src/components/RemoteDesktopCanvasSurface';
import {
  RemoteDesktopStatusCard,
  RemoteDesktopTopbar,
  RemoteDesktopWindowsDrawer,
} from '../src/components/RemoteDesktopStageChrome';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findElementByType(node: ReactNode, targetType: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElementByType(item, targetType);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === targetType) return el;
  if (el.props && 'children' in el.props) {
    return findElementByType(el.props.children as ReactNode, targetType);
  }
  return null;
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
};

const WIN_A: RunnerDesktopWindow = {
  hwnd: 1001,
  title: 'Synthetic Editor',
  width: 1280,
  height: 720,
  minimized: false,
  foreground: true,
};

const WIN_B: RunnerDesktopWindow = {
  hwnd: 1002,
  title: 'Synthetic Terminal',
  width: 1280,
  height: 720,
  minimized: false,
  foreground: false,
};

describe('RemoteDesktopStage window lifecycle & fallback', () => {
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origCreateImageBitmap = globalThis.createImageBitmap;

  beforeEach(() => {
    resetHooks();
    globalThis.createImageBitmap = (async () => ({
      width: 1280,
      height: 720,
      close: () => {},
    }) as unknown as ImageBitmap) as typeof createImageBitmap;
    const fakeWin = {
      location: {
        origin: 'http://127.0.0.1:4390',
        href: 'http://127.0.0.1:4390/',
        protocol: 'http:',
        hostname: '127.0.0.1',
        host: '127.0.0.1:4390',
        port: '4390',
        pathname: '/',
        search: '',
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    const fakeDoc = {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).window = fakeWin;
    (globalThis as Record<string, unknown>).document = fakeDoc;
  });

  afterEach(() => {
    resetHooks();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    globalThis.createImageBitmap = origCreateImageBitmap;
    vi.restoreAllMocks();
  });

  it('preserves raw errorCode on RunnerDesktopRpcResult while keeping localized error strings and forwards AbortSignal on focus', async () => {
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string; hwnd?: number };
      if (req.action === 'capture') {
        return Response.json({ ok: false, error: 'window_not_found' }, { status: 404 });
      }
      if (req.action === 'focus_window' && req.hwnd === 999) {
        return Response.json({ ok: false, error: 'window_protected' }, { status: 403 });
      }
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        const onAbort = () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          rej(err);
        };
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch;

    const notFound = await captureRunnerDesktopFrame('runner-1', { hwnd: 1001 });
    expect(notFound.ok).toBe(false);
    expect(notFound.errorCode).toBe('window_not_found');
    expect(notFound.error).toContain('窗口已关闭');

    const protectedRes = await focusRunnerDesktopWindow('runner-1', 999);
    expect(protectedRes.ok).toBe(false);
    expect(protectedRes.errorCode).toBe('window_protected');
    expect(protectedRes.error).toContain('受保护的窗口');

    const ac = new AbortController();
    const pendingFocus = focusRunnerDesktopWindow('runner-1', 1001, ac.signal);
    ac.abort();
    const abortedRes = await pendingFocus;
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(true);
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.error).toBe('aborted');
  });

  it('classifies single-window window_not_found fallback and monotonic request freshness purely', () => {
    expect(shouldFallbackToFullScreenCapture(1001, { ok: false, errorCode: 'window_not_found' })).toBe(true);
    expect(shouldFallbackToFullScreenCapture(null, { ok: false, errorCode: 'window_not_found' })).toBe(false);
    expect(shouldFallbackToFullScreenCapture(1001, { ok: false, errorCode: 'window_protected' })).toBe(false);
    expect(shouldFallbackToFullScreenCapture(1001, { ok: false, error: 'network error' })).toBe(false);
    expect(shouldFallbackToFullScreenCapture(1001, { ok: true })).toBe(false);

    const ac = new AbortController();
    expect(isLatestRequest(3, 3, ac.signal, true)).toBe(true);
    expect(isLatestRequest(2, 3, ac.signal, true)).toBe(false);
    expect(isLatestRequest(3, 3, ac.signal, false)).toBe(false);
    ac.abort();
    expect(isLatestRequest(3, 3, ac.signal, true)).toBe(false);
  });

  function renderStage(onToast: (msg: string) => void) {
    hookState.sIdx = 0;
    hookState.rIdx = 0;
    hookState.cIdx = 0;
    hookState.eIdx = 0;
    const tree = RemoteDesktopStage({
      target: {
        deviceKey: 'dev-1',
        deviceName: 'Bench-PC',
        runnerId: 'runner-1',
        online: true,
        runningTaskCount: 0,
      },
      isMobile: false,
      isEn: false,
      onClose: () => {},
      onToast,
    });
    const toRun = hookState.pendingEffects.splice(0, hookState.pendingEffects.length);
    for (const item of toRun) {
      hookState.effects[item.idx]!.cleanup = item.fn();
    }
    return tree;
  }

  it('falls back immediately to full-screen on single-window window_not_found without retrying or disconnecting', async () => {
    const toasts: string[] = [];
    const captureHwnds: Array<number | null> = [];
    const inputPayloads: RunnerDesktopInputPayload[] = [];
    let listCalls = 0;
    let closeWinA = false;
    let firstFullFallbackGate = deferred<Response>();
    let releaseCapture = true;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (req.action === 'screen_info') {
        return Response.json({ ok: true, width: 1280, height: 720, os: 'windows' });
      }
      if (req.action === 'list_windows') {
        listCalls += 1;
        return Response.json({ ok: true, windows: closeWinA ? [WIN_B] : [WIN_A, WIN_B] });
      }
      if (req.action === 'focus_window') {
        return Response.json({ ok: true, focused: true });
      }
      if (req.action === 'input') {
        inputPayloads.push(req as unknown as RunnerDesktopInputPayload);
        return Response.json({ ok: true, dispatched: true });
      }
      if (req.action === 'capture') {
        const hwnd = typeof req.hwnd === 'number' ? req.hwnd : null;
        captureHwnds.push(hwnd);
        if (hwnd === WIN_A.hwnd && closeWinA) {
          return Response.json({ ok: false, error: 'window_not_found' }, { status: 404 });
        }
        if (hwnd === null && closeWinA && !releaseCapture) {
          return await firstFullFallbackGate.promise;
        }
        const isFirst = captureHwnds.length === 1;
        return Response.json({
          ok: true,
          unchanged: !isFirst,
          data_b64: isFirst ? btoa('init') : '',
          hash: hwnd ? `h-${hwnd}` : 'h-full',
          width: 1280,
          height: 720,
          scaled_width: 1280,
          scaled_height: 720,
        });
      }
      return Response.json({ ok: false, error: 'unknown' }, { status: 400 });
    }) as typeof fetch;

    let tree = renderStage((m) => toasts.push(m));
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    // Attach surfaceControlRef & overlayRef to verify releaseAllInputs & cancelPendingInputs run on fallback
    const canvasEl = findElementByType(tree, RemoteDesktopCanvasSurface);
    expect(canvasEl).not.toBeNull();
    const onSendInput = canvasEl!.props.onSendInput as (input: RunnerDesktopInputPayload) => void;
    const surfaceRef = canvasEl!.props.surfaceControlRef as {
      current: { cancelPendingInputs: () => void; releaseAllInputs: () => void; sendMouse: () => void } | null;
    };
    let releasedCount = 0;
    let cancelledTouchCount = 0;
    surfaceRef.current = {
      cancelPendingInputs: () => {
        cancelledTouchCount += 1;
      },
      releaseAllInputs: () => {
        releasedCount += 1;
        onSendInput({ kind: 'mouseup', x: 0.4, y: 0.5, button: 'left' });
      },
      sendMouse: () => {},
    };
    // Mark overlay mounted via root element's ref
    const overlayRef = (tree.props as { ref?: { current: unknown } }).ref;
    if (overlayRef) overlayRef.current = {};

    // Open windows drawer and select Window A
    const topbar = findElementByType(tree, RemoteDesktopTopbar)!;
    (topbar.props.onToggleWindows as () => void)();
    tree = renderStage((m) => toasts.push(m));
    const drawer = findElementByType(tree, RemoteDesktopWindowsDrawer)!;
    (drawer.props.onSelectWindow as (w: RunnerDesktopWindow) => void)(WIN_A);
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_A.title);

    // Now close Window A while a wheel input is queued so the next capture returns window_not_found
    const listsBeforeClose = listCalls;
    const releasedBeforeClose = releasedCount;
    const cancelledBeforeClose = cancelledTouchCount;
    inputPayloads.length = 0;
    onSendInput({ kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -120 });
    captureHwnds.length = 0;
    releaseCapture = false;
    closeWinA = true;
    await new Promise((r) => setTimeout(r, 420));
    tree = renderStage((m) => toasts.push(m));

    // Verify immediate fallback on first window_not_found without 6-retry loop or disconnect
    expect(captureHwnds.filter((h) => h === WIN_A.hwnd).length).toBe(1);
    expect(captureHwnds.includes(null)).toBe(true);
    expect(findElementByType(tree, RemoteDesktopStatusCard)).toBeNull();
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.connected).toBe(true);
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toContain('整屏桌面');
    expect(listCalls).toBeGreaterThan(listsBeforeClose);
    expect(releasedCount).toBeGreaterThan(releasedBeforeClose);
    expect(cancelledTouchCount).toBeGreaterThan(cancelledBeforeClose);
    expect(inputPayloads.some((p) => p.hwnd === undefined)).toBe(false);
    expect(toasts.some((t) => t.includes('整屏桌面'))).toBe(true);

    firstFullFallbackGate.resolve(
      Response.json({ ok: true, unchanged: true, hash: 'h-full', width: 1280, height: 720 }),
    );
  });

  it('sequences out-of-order focus_window & list_windows responses, releases drags before switches, and aborts on unmount', async () => {
    const toasts: string[] = [];
    const focusGates = new Map<number, { gate: ReturnType<typeof deferred<Response>>; signal?: AbortSignal }>();
    const listGates: Array<{ gate: ReturnType<typeof deferred<Response>>; signal?: AbortSignal }> = [];
    const eventOrder: string[] = [];
    let initialListDone = false;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (req.action === 'screen_info') {
        return Response.json({ ok: true, width: 1280, height: 720, os: 'windows' });
      }
      if (req.action === 'list_windows') {
        if (!initialListDone) {
          initialListDone = true;
          return Response.json({ ok: true, windows: [WIN_A, WIN_B] });
        }
        const gate = deferred<Response>();
        const entry = { gate, signal: init?.signal ?? undefined };
        listGates.push(entry);
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          gate.reject(err);
        }, { once: true });
        return await gate.promise;
      }
      if (req.action === 'focus_window') {
        const hwnd = Number(req.hwnd);
        eventOrder.push(`focus:${hwnd}`);
        if (hwnd === 9999) {
          return Response.json({ ok: false, error: 'window_protected' }, { status: 403 });
        }
        const gate = deferred<Response>();
        focusGates.set(hwnd, { gate, signal: init?.signal ?? undefined });
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          gate.reject(err);
        }, { once: true });
        return await gate.promise;
      }
      if (req.action === 'input') {
        eventOrder.push(`input:${String(req.kind)}:${String(req.hwnd ?? 'full')}`);
        return Response.json({ ok: true, dispatched: true });
      }
      return Response.json({ ok: true, unchanged: false, data_b64: btoa('init'), hash: 'h-1', width: 1280, height: 720 });
    }) as typeof fetch;

    let tree = renderStage((m) => toasts.push(m));
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    // Wire surfaceControlRef to emit mouseup when releaseAllInputs is called and track cancelPendingInputs
    const canvasEl = findElementByType(tree, RemoteDesktopCanvasSurface)!;
    const onSendInput = canvasEl.props.onSendInput as (input: RunnerDesktopInputPayload) => void;
    const surfaceRef = canvasEl.props.surfaceControlRef as {
      current: { cancelPendingInputs: () => void; releaseAllInputs: () => void; sendMouse: () => void } | null;
    };
    let cancelCount = 0;
    surfaceRef.current = {
      cancelPendingInputs: () => {
        cancelCount += 1;
      },
      releaseAllInputs: () => {
        onSendInput({ kind: 'mouseup', x: 0.5, y: 0.5, button: 'left' });
      },
      sendMouse: () => {},
    };
    const overlayRef = (tree.props as { ref?: { current: unknown } }).ref;
    if (overlayRef) overlayRef.current = {};

    // Open drawer -> triggers list_windows #1 (stale), then manually refresh -> list_windows #2 (fresh)
    (findElementByType(tree, RemoteDesktopTopbar)!.props.onToggleWindows as () => void)();
    tree = renderStage((m) => toasts.push(m));
    const drawer = findElementByType(tree, RemoteDesktopWindowsDrawer)!;
    (drawer.props.onRefresh as () => void)();
    expect(listGates.length).toBe(2);
    expect(listGates[0]!.signal?.aborted).toBe(true);
    listGates[1]!.gate.resolve(Response.json({ ok: true, windows: [WIN_A, WIN_B] }));
    await flushMicrotasks();

    // Start slow switch to Window A, then immediately switch to Window B (fast)
    eventOrder.length = 0;
    const selectWindow = drawer.props.onSelectWindow as (w: RunnerDesktopWindow) => Promise<void>;
    const pA = selectWindow(WIN_A);
    const pB = selectWindow(WIN_B);

    // Window A's focus request must be aborted when Window B is clicked
    expect(focusGates.get(WIN_A.hwnd)?.signal?.aborted).toBe(true);
    expect(focusGates.get(WIN_B.hwnd)?.signal?.aborted).toBe(false);

    // Resolve Window B first, then await both
    focusGates.get(WIN_B.hwnd)!.gate.resolve(Response.json({ ok: true, focused: true }));
    await Promise.all([pA, pB]);
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    // Final active window MUST be Window B and mouseup was emitted before switch
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_B.title);
    expect(eventOrder.some((e) => e.startsWith('input:mouseup:'))).toBe(true);

    // window_protected preserves blocklist error message and keeps Window B active
    await selectWindow({ ...WIN_A, hwnd: 9999, title: 'KeePassXC' });
    tree = renderStage((m) => toasts.push(m));
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_B.title);

    // Switching to Full Screen emits mouseup with old hwnd (1002), cancels pending inputs, and resets activeTitle
    eventOrder.length = 0;
    const cancelBeforeFull = cancelCount;
    (findElementByType(tree, RemoteDesktopTopbar)!.props.onFullScreen as () => void)();
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));
    expect(cancelCount).toBeGreaterThan(cancelBeforeFull);
    expect(eventOrder).toContain(`input:mouseup:${WIN_B.hwnd}`);
    expect(eventOrder.some((e) => e.endsWith(':full'))).toBe(false);
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toContain('整屏桌面');

    // Start another focus + list request, then unmount -> both signals must abort
    (findElementByType(tree, RemoteDesktopTopbar)!.props.onToggleWindows as () => void)();
    tree = renderStage((m) => toasts.push(m));
    const drawer2 = findElementByType(tree, RemoteDesktopWindowsDrawer)!;
    const pendingSwitch = (drawer2.props.onSelectWindow as (w: RunnerDesktopWindow) => Promise<void>)(WIN_A);
    const lastListGate = listGates[listGates.length - 1]!;
    const lastFocusGate = focusGates.get(WIN_A.hwnd)!;
    expect(lastListGate.signal?.aborted).toBe(false);
    expect(lastFocusGate.signal?.aborted).toBe(false);

    resetHooks();
    await pendingSwitch;
    expect(lastListGate.signal?.aborted).toBe(true);
    expect(lastFocusGate.signal?.aborted).toBe(true);
  });

  it('preserves retry backoff without full-screen fallback for transient network errors and window_protected', async () => {
    const toasts: string[] = [];
    const captureHwnds: Array<number | null> = [];
    let failMode: 'none' | 'transient' | 'protected' = 'none';
    let failCount = 0;

    // Fast-forward retry backoff timers so the test stays deterministic and quick
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    (globalThis.window as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) =>
      realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (req.action === 'screen_info') {
        return Response.json({ ok: true, width: 1280, height: 720, os: 'windows' });
      }
      if (req.action === 'list_windows') {
        return Response.json({ ok: true, windows: [WIN_A, WIN_B] });
      }
      if (req.action === 'focus_window') {
        return Response.json({ ok: true, focused: true });
      }
      if (req.action === 'capture') {
        const hwnd = typeof req.hwnd === 'number' ? req.hwnd : null;
        captureHwnds.push(hwnd);
        if (hwnd === WIN_A.hwnd && failMode !== 'none') {
          failCount += 1;
          if (failMode === 'transient') {
            if (failCount <= 2) throw new Error('network_blip');
            return Response.json({ ok: true, unchanged: true, hash: 'recovered', width: 1280, height: 720 });
          }
          return Response.json({ ok: false, error: 'window_protected' }, { status: 403 });
        }
        const isFirst = captureHwnds.length === 1;
        return Response.json({ ok: true, unchanged: !isFirst, data_b64: isFirst ? btoa('init') : '', hash: 'h-1', width: 1280, height: 720 });
      }
      return Response.json({ ok: false, error: 'unknown' }, { status: 400 });
    }) as typeof fetch;

    let tree = renderStage((m) => toasts.push(m));
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    // Switch to Window A
    (findElementByType(tree, RemoteDesktopTopbar)!.props.onToggleWindows as () => void)();
    tree = renderStage((m) => toasts.push(m));
    (findElementByType(tree, RemoteDesktopWindowsDrawer)!.props.onSelectWindow as (w: RunnerDesktopWindow) => void)(WIN_A);
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_A.title);

    // Transient network blip retries on Window A and recovers without falling back to full screen
    captureHwnds.length = 0;
    failCount = 0;
    failMode = 'transient';
    await new Promise((r) => realSetTimeout(r, 80));
    tree = renderStage((m) => toasts.push(m));
    expect(captureHwnds.every((h) => h === WIN_A.hwnd)).toBe(true);
    expect(captureHwnds.length).toBeGreaterThanOrEqual(3);
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_A.title);
    expect(toasts).toHaveLength(0);

    // Persistent window_protected retries 6 times and disconnects instead of falling back to full screen
    captureHwnds.length = 0;
    failCount = 0;
    failMode = 'protected';
    await new Promise((r) => realSetTimeout(r, 120));
    tree = renderStage((m) => toasts.push(m));
    expect(captureHwnds.every((h) => h === WIN_A.hwnd)).toBe(true);
    expect(failCount).toBe(6);
    expect(findElementByType(tree, RemoteDesktopStatusCard)).not.toBeNull();
    expect(String(findElementByType(tree, RemoteDesktopStatusCard)!.props.errorText)).toContain('受保护的窗口');
  });

  it('releases drag on old window, cancels touch trailing flush, and clears wheel queue without leaking old inputs to new window', async () => {
    const toasts: string[] = [];
    const sentInputs: Array<RunnerDesktopInputPayload & { hwnd?: number }> = [];
    let firstInputGate = deferred<Response>();
    let blockNextInput = false;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (req.action === 'screen_info') {
        return Response.json({ ok: true, width: 1280, height: 720, os: 'windows' });
      }
      if (req.action === 'list_windows') {
        return Response.json({ ok: true, windows: [WIN_A, WIN_B] });
      }
      if (req.action === 'focus_window') {
        return Response.json({ ok: true, focused: true });
      }
      if (req.action === 'input') {
        if (blockNextInput) {
          blockNextInput = false;
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            firstInputGate.reject(err);
          }, { once: true });
          return await firstInputGate.promise;
        }
        sentInputs.push(req as unknown as RunnerDesktopInputPayload & { hwnd?: number });
        return Response.json({ ok: true, dispatched: true });
      }
      return Response.json({ ok: true, unchanged: false, data_b64: btoa('init'), hash: 'h-1', width: 1280, height: 720 });
    }) as typeof fetch;

    let tree = renderStage((m) => toasts.push(m));
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    const canvasEl = findElementByType(tree, RemoteDesktopCanvasSurface)!;
    const onSendInput = canvasEl.props.onSendInput as (input: RunnerDesktopInputPayload) => void;
    const surfaceRef = canvasEl.props.surfaceControlRef as {
      current: { cancelPendingInputs: () => void; releaseAllInputs: () => void; sendMouse: () => void } | null;
    };
    const overlayRef = (tree.props as { ref?: { current: unknown } }).ref;
    if (overlayRef) overlayRef.current = {};

    let cancelledTouchFlush = 0;
    let releasedDrag = 0;
    surfaceRef.current = {
      cancelPendingInputs: () => {
        cancelledTouchFlush += 1;
      },
      releaseAllInputs: () => {
        releasedDrag += 1;
        onSendInput({ kind: 'mouseup', x: 0.3, y: 0.4, button: 'left' });
      },
      sendMouse: () => {},
    };

    // Focus Window A first
    (findElementByType(tree, RemoteDesktopTopbar)!.props.onToggleWindows as () => void)();
    tree = renderStage((m) => toasts.push(m));
    const drawer = findElementByType(tree, RemoteDesktopWindowsDrawer)!;
    const selectWindow = drawer.props.onSelectWindow as (w: RunnerDesktopWindow) => Promise<void>;
    await selectWindow(WIN_A);
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));
    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_A.title);

    // Block in-flight wheel on Window A, then enqueue coalesced wheel deltas + move while dragging
    sentInputs.length = 0;
    cancelledTouchFlush = 0;
    releasedDrag = 0;
    blockNextInput = true;
    firstInputGate = deferred<Response>();
    onSendInput({ kind: 'wheel', x: 0.2, y: 0.2, delta_x: 0, delta_y: -40 });
    await Promise.resolve();
    onSendInput({ kind: 'wheel', x: 0.25, y: 0.25, delta_x: 0, delta_y: -80 });
    onSendInput({ kind: 'wheel', x: 0.3, y: 0.3, delta_x: 0, delta_y: -120 });
    onSendInput({ kind: 'move', x: 0.35, y: 0.35 });

    // Switch mid-drag to Window B
    await selectWindow(WIN_B);
    await flushMicrotasks();
    tree = renderStage((m) => toasts.push(m));

    expect(findElementByType(tree, RemoteDesktopTopbar)!.props.activeTitle).toBe(WIN_B.title);
    expect(releasedDrag).toBe(1);
    expect(cancelledTouchFlush).toBeGreaterThanOrEqual(1);
    // Old window received mouseup release; NO old wheel/move/mouseup leaked to Window B
    expect(sentInputs).toEqual([
      expect.objectContaining({ kind: 'mouseup', hwnd: WIN_A.hwnd, button: 'left' }),
    ]);
    expect(sentInputs.some((p) => p.hwnd === WIN_B.hwnd)).toBe(false);

    // Fresh wheel on Window B carries ONLY Window B's delta (proving pendingWheelRef was cleared)
    sentInputs.length = 0;
    onSendInput({ kind: 'wheel', x: 0.6, y: 0.6, delta_x: 0, delta_y: -60 });
    await flushMicrotasks();
    expect(sentInputs).toEqual([
      expect.objectContaining({ kind: 'wheel', hwnd: WIN_B.hwnd, delta_y: -60 }),
    ]);
  });
});
