/**
 * Behavioral regression tests for Remote Desktop input lifecycle:
 * - Closing the mobile `Keys` panel or blurring mid-composition resets IME refs so Enter/Send is not stuck.
 * - Switching from a focused window to Full Screen (or another window) within the 55ms touch throttle
 *   cancels pending touch timers and wheel buffers so queued scrolls never leak to the new target.
 * - Failed window focus returns early without canceling active window inputs.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookInstance {
  states: Array<{ value: unknown; setter: (next: unknown) => void }>;
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] | undefined }>;
  effects: Array<{ deps: unknown[] | undefined; cleanup?: () => void }>;
  imperatives: Array<{ deps: unknown[] | undefined }>;
  sIdx: number;
  rIdx: number;
  cIdx: number;
  eIdx: number;
  iIdx: number;
  idIdx: number;
  pendingEffects: Array<() => void>;
}

const {
  createHookInstance,
  setActiveInstance,
  mockFetchScreenInfo,
  mockFetchWindows,
  mockCaptureFrame,
  mockFocusWindow,
  mockSendInput,
  streamHarness,
} = vi.hoisted(() => {
  let active: HookInstance | null = null;
  const createHookInstance = (): HookInstance => ({
    states: [],
    refs: [],
    callbacks: [],
    effects: [],
    imperatives: [],
    sIdx: 0,
    rIdx: 0,
    cIdx: 0,
    eIdx: 0,
    iIdx: 0,
    idIdx: 0,
    pendingEffects: [],
  });
  return {
    createHookInstance,
    setActiveInstance: (inst: HookInstance | null) => {
      active = inst;
      if (inst) {
        inst.sIdx = 0;
        inst.rIdx = 0;
        inst.cIdx = 0;
        inst.eIdx = 0;
        inst.iIdx = 0;
        inst.idIdx = 0;
        inst.pendingEffects = [];
      }
    },
    getActive: () => active,
    mockFetchScreenInfo: vi.fn(),
    mockFetchWindows: vi.fn(),
    mockCaptureFrame: vi.fn(),
    mockFocusWindow: vi.fn(),
    mockSendInput: vi.fn(),
    streamHarness: {
      enabled: false,
      instances: [] as Array<{
        opts: {
          onReady: () => void;
          onInputError: (code: string) => void;
        };
        sendInput: ReturnType<typeof vi.fn>;
        updateConfig: ReturnType<typeof vi.fn>;
        cancelInputs: ReturnType<typeof vi.fn>;
        resolveRun: (outcome: { kind: 'aborted' } | { kind: 'unsupported' } | { kind: 'failed'; code: string }) => void;
      }>,
    },
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const getInst = (): HookInstance => {
    const inst = (globalThis as unknown as { __rdHookInst?: HookInstance }).__rdHookInst;
    if (!inst) throw new Error('No active hook instance');
    return inst;
  };
  return {
    ...actual,
    useId: () => {
      const inst = getInst();
      return `:rd-test-${inst.idIdx++}:`;
    },
    useState: <T>(initial: T | (() => T)) => {
      const inst = getInst();
      const idx = inst.sIdx++;
      if (!inst.states[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        inst.states[idx] = slot;
      }
      return [inst.states[idx]!.value as T, inst.states[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const inst = getInst();
      const idx = inst.rIdx++;
      if (!inst.refs[idx]) inst.refs[idx] = { current: initial };
      return inst.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const inst = getInst();
      const idx = inst.cIdx++;
      const prev = inst.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { fn, deps };
      }
      return inst.callbacks[idx]!.fn as T;
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const inst = getInst();
      const idx = inst.eIdx++;
      const prev = inst.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = effect();
          inst.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        });
      }
    },
    useImperativeHandle: <T>(ref: { current: T | null } | null | undefined, createHandle: () => T, deps?: unknown[]) => {
      const inst = getInst();
      const idx = inst.iIdx++;
      const prev = inst.imperatives[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.imperatives[idx] = { deps };
        if (ref) ref.current = createHandle();
      }
    },
  };
});

vi.mock('../src/lib/remoteDesktopClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopClient')>('../src/lib/remoteDesktopClient');
  return {
    ...actual,
    fetchRunnerDesktopScreenInfo: (...args: unknown[]) => mockFetchScreenInfo(...args),
    fetchRunnerDesktopWindows: (...args: unknown[]) => mockFetchWindows(...args),
    captureRunnerDesktopFrame: (...args: unknown[]) => mockCaptureFrame(...args),
    focusRunnerDesktopWindow: (...args: unknown[]) => mockFocusWindow(...args),
    sendRunnerDesktopInput: (...args: unknown[]) => mockSendInput(...args),
  };
});

vi.mock('../src/utils/overlayBackStack', () => ({
  registerOverlayBackHandler: () => () => {},
}));

vi.mock('../src/lib/remoteDesktopStream', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopStream')>('../src/lib/remoteDesktopStream');
  class MockDesktopStream {
    readonly opts: {
      onReady: () => void;
      onInputError: (code: string) => void;
    };
    readonly sendInput = vi.fn(async () => true);
    readonly updateConfig = vi.fn();
    readonly cancelInputs = vi.fn();
    private runResolver: ((outcome: { kind: 'aborted' } | { kind: 'unsupported' } | { kind: 'failed'; code: string }) => void) | null = null;

    constructor(opts: { onReady: () => void; onInputError: (code: string) => void }) {
      this.opts = opts;
      if (streamHarness.enabled) {
        streamHarness.instances.push({
          opts,
          sendInput: this.sendInput,
          updateConfig: this.updateConfig,
          cancelInputs: this.cancelInputs,
          resolveRun: (outcome) => this.runResolver?.(outcome),
        });
      }
    }

    run() {
      if (!streamHarness.enabled) {
        return Promise.resolve({ kind: 'unsupported' as const });
      }
      return new Promise<{ kind: 'aborted' } | { kind: 'unsupported' } | { kind: 'failed'; code: string }>((resolve) => {
        this.runResolver = resolve;
      });
    }
  }
  return {
    ...actual,
    DesktopStream: MockDesktopStream,
  };
});

import { RemoteDesktopCanvasSurface, type RemoteDesktopSurfaceHandle } from '../src/components/RemoteDesktopCanvasSurface';
import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import {
  RemoteDesktopMobileDock,
  RemoteDesktopStageBanners,
  type RemoteDesktopMobileDockProps,
  type RemoteDesktopStageBannersProps,
} from '../src/components/RemoteDesktopStageChrome';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';

function renderWithHooks<T>(inst: HookInstance, renderFn: () => T): T {
  setActiveInstance(inst);
  (globalThis as unknown as { __rdHookInst?: HookInstance }).__rdHookInst = inst;
  const result = renderFn();
  const effects = inst.pendingEffects.slice();
  inst.pendingEffects = [];
  for (const run of effects) run();
  return result;
}

function unmountHooks(inst: HookInstance) {
  for (const eff of inst.effects) {
    eff?.cleanup?.();
  }
  inst.effects.length = 0;
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function installFakeDomGlobals() {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const fakeWindow = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  };
  const fakeDocument = {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    fullscreenElement: null,
  };
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
  return () => {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
    }
    if (origDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    }
  };
}

function makeFakeCanvas(): HTMLCanvasElement {
  return {
    width: 1920,
    height: 1080,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 202.5, right: 360, bottom: 202.5, x: 0, y: 0, toJSON: () => ({}) }),
    focus: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLCanvasElement;
}

describe('Remote Desktop IME composition reset & touch flush cancellation', () => {
  let restoreDom: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    restoreDom = installFakeDomGlobals();
    mockFetchScreenInfo.mockReset();
    mockFetchWindows.mockReset();
    mockCaptureFrame.mockReset();
    mockFocusWindow.mockReset();
    mockSendInput.mockReset();
    streamHarness.enabled = false;
    streamHarness.instances.length = 0;
  });

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
    vi.useRealTimers();
  });

  it('resets IME composition state when closing Keys panel mid-composition so subsequent Enter/Send succeeds', async () => {
    const inst = createHookInstance();
    const onSendInput = vi.fn(async () => true);
    const baseProps: Omit<RemoteDesktopMobileDockProps, 'panel'> = {
      landscape: false,
      gestureMode: 'scroll',
      isEn: true,
      onToggleWindows: vi.fn(),
      onToggleLandscape: vi.fn(),
      onCycleGesture: vi.fn(),
      onPanel: vi.fn(),
      onSendInput,
      onMouse: vi.fn(),
      onSyncClipboard: vi.fn(),
    };

    // Open Keys panel and type text
    let tree = renderWithHooks(inst, () => RemoteDesktopMobileDock({ ...baseProps, panel: 'keys' }));
    let input = findElement(tree, (el) => el.type === 'input')!;
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'hello' } });
    tree = renderWithHooks(inst, () => RemoteDesktopMobileDock({ ...baseProps, panel: 'keys' }));
    input = findElement(tree, (el) => el.type === 'input')!;
    let form = findElement(tree, (el) => el.type === 'form')!;

    // Start IME composition without firing compositionend
    (input.props.onCompositionStart as () => void)();
    const enterMidComp = {
      key: 'Enter',
      timeStamp: 100,
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    (input.props.onKeyDown as (e: unknown) => void)(enterMidComp);
    expect(enterMidComp.preventDefault).toHaveBeenCalledTimes(1);
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });
    expect(onSendInput).not.toHaveBeenCalled();

    // Close Keys panel mid-composition (unmounts <input>, skips compositionend), then reopen
    renderWithHooks(inst, () => RemoteDesktopMobileDock({ ...baseProps, panel: null }));
    tree = renderWithHooks(inst, () => RemoteDesktopMobileDock({ ...baseProps, panel: 'keys' }));
    input = findElement(tree, (el) => el.type === 'input')!;
    form = findElement(tree, (el) => el.type === 'form')!;

    const enterAfterReopen = {
      key: 'Enter',
      timeStamp: 120,
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    (input.props.onKeyDown as (e: unknown) => void)(enterAfterReopen);
    expect(enterAfterReopen.preventDefault).not.toHaveBeenCalled();

    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });
    expect(onSendInput).toHaveBeenCalledTimes(1);
    expect(onSendInput).toHaveBeenCalledWith({ kind: 'text', text: 'hello' });

    unmountHooks(inst);
  });

  it('resets IME composition state when the mobile input blurs mid-composition', async () => {
    const inst = createHookInstance();
    const onSendInput = vi.fn(async () => true);
    const props: RemoteDesktopMobileDockProps = {
      panel: 'keys',
      landscape: false,
      gestureMode: 'scroll',
      isEn: true,
      onToggleWindows: vi.fn(),
      onToggleLandscape: vi.fn(),
      onCycleGesture: vi.fn(),
      onPanel: vi.fn(),
      onSendInput,
      onMouse: vi.fn(),
      onSyncClipboard: vi.fn(),
    };

    let tree = renderWithHooks(inst, () => RemoteDesktopMobileDock(props));
    let input = findElement(tree, (el) => el.type === 'input')!;
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'world' } });
    tree = renderWithHooks(inst, () => RemoteDesktopMobileDock(props));
    input = findElement(tree, (el) => el.type === 'input')!;
    const form = findElement(tree, (el) => el.type === 'form')!;

    (input.props.onCompositionStart as () => void)();
    expect(input.props.onBlur).toBeTypeOf('function');
    (input.props.onBlur as () => void)();

    const enterAfterBlur = {
      key: 'Enter',
      timeStamp: 120,
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    (input.props.onKeyDown as (e: unknown) => void)(enterAfterBlur);
    expect(enterAfterBlur.preventDefault).not.toHaveBeenCalled();

    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });
    expect(onSendInput).toHaveBeenCalledTimes(1);
    expect(onSendInput).toHaveBeenCalledWith({ kind: 'text', text: 'world' });

    unmountHooks(inst);
  });

  it('cancels queued touch scroll timers when switching from a focused window to Full Screen within 55ms', async () => {
    const stageInst = createHookInstance();
    const surfaceInst = createHookInstance();

    mockFetchScreenInfo.mockResolvedValue({ ok: true, data: { width: 1920, height: 1080 } });
    mockFetchWindows.mockResolvedValue({
      ok: true,
      data: [{ hwnd: 101, title: 'Notepad', processName: 'notepad.exe' }],
    });
    const origCreateImageBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = (async () => ({
      width: 1920,
      height: 1080,
      close: () => {},
    }) as unknown as ImageBitmap) as typeof createImageBitmap;
    // Resolve first frame with a valid JPEG so stage transitions to connected=true, then park subsequent polls
    mockCaptureFrame
      .mockResolvedValueOnce({ ok: true, data: { unchanged: false, jpegBase64: btoa('init'), hash: 'h-init' } })
      .mockImplementation(() => new Promise(() => {}));
    mockFocusWindow.mockResolvedValue({ ok: true, data: { focused: true } });
    const sentPayloads: Array<RunnerDesktopInputPayload & { hwnd?: number }> = [];
    mockSendInput.mockImplementation(async (_runnerId: string, payload: RunnerDesktopInputPayload & { hwnd?: number }) => {
      sentPayloads.push(payload);
      return { ok: true, data: { applied: true } };
    });

    const stageProps = {
      target: { deviceKey: 'pc-1', deviceName: 'Office PC', runnerId: 'runner-1', online: true, runningTaskCount: 0 },
      isEn: true,
      onClose: vi.fn(),
      onToast: vi.fn(),
    };

    const renderStage = () => renderWithHooks(stageInst, () => RemoteDesktopStage(stageProps));
    renderStage();
    // Resolve screen info + initial JPEG verify promises so stage transitions to connected=true
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    globalThis.createImageBitmap = origCreateImageBitmap;

    let stageTree = renderStage();
    const overlayRef = (stageTree as ReactElement<{ ref?: { current: unknown } }>).props.ref;
    if (overlayRef) overlayRef.current = {};
    const surfaceEl = findElement(stageTree, (el) => el.type === RemoteDesktopCanvasSurface)!;
    expect(surfaceEl).not.toBeNull();
    const surfaceControlRef = surfaceEl.props.surfaceControlRef as { current: RemoteDesktopSurfaceHandle | null };
    const canvasRef = surfaceEl.props.canvasRef as { current: HTMLCanvasElement | null };
    canvasRef.current = makeFakeCanvas();

    const renderSurface = (onSendInput: (input: RunnerDesktopInputPayload) => void) =>
      renderWithHooks(surfaceInst, () =>
        RemoteDesktopCanvasSurface({
          canvasRef,
          surfaceControlRef,
          gestureMode: 'scroll',
          isEn: true,
          onSendInput,
        }),
      );

    // Open windows drawer and focus hwnd 101
    const topbarEl = findElement(stageTree, (el) => typeof el.props?.onToggleWindows === 'function')!;
    (topbarEl.props.onToggleWindows as () => void)();
    stageTree = renderStage();
    const drawerEl = findElement(stageTree, (el) => typeof el.props?.onSelectWindow === 'function')!;
    await (drawerEl.props.onSelectWindow as (w: { hwnd: number; title: string; processName: string }) => Promise<void>)({
      hwnd: 101,
      title: 'Notepad',
      processName: 'notepad.exe',
    });
    stageTree = renderStage();

    const updatedSurfaceEl = findElement(stageTree, (el) => el.type === RemoteDesktopCanvasSurface)!;
    const surfaceTree = renderSurface(updatedSurfaceEl.props.onSendInput as (input: RunnerDesktopInputPayload) => void);
    const canvasEl = findElement(surfaceTree, (el) => el.type === 'canvas')!;

    // First touch move flushes immediately for hwnd 101 once performance.now() >= 55ms
    vi.advanceTimersByTime(100);
    (canvasEl.props.onTouchStart as (e: unknown) => void)({ touches: [{ clientX: 180, clientY: 120 }] });
    (canvasEl.props.onTouchMove as (e: unknown) => void)({ touches: [{ clientX: 180, clientY: 100 }] });
    await Promise.resolve();
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toMatchObject({ kind: 'wheel', hwnd: 101 });

    // Second touch move 10ms later (< 55ms throttle) queues trailing wheel delta on trailingFlushTimerRef
    vi.advanceTimersByTime(10);
    (canvasEl.props.onTouchMove as (e: unknown) => void)({ touches: [{ clientX: 180, clientY: 70 }] });
    expect(sentPayloads).toHaveLength(1);

    // Switch to Full Screen before the 55ms trailing timer fires
    const updatedTopbarEl = findElement(stageTree, (el) => typeof el.props?.onFullScreen === 'function')!;
    (updatedTopbarEl.props.onFullScreen as () => void)();

    // Advance well past 55ms: the queued wheel delta must NOT fire with hwnd: undefined (Full Screen)
    vi.advanceTimersByTime(200);
    await Promise.resolve();
    await Promise.resolve();
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads.some((p) => p.hwnd === undefined)).toBe(false);

    // Also verify failed focusRunnerDesktopWindow does NOT cancel pending inputs
    mockFocusWindow.mockResolvedValueOnce({ ok: false, error: 'window_not_focused' });
    const cancelSpy = vi.spyOn(surfaceControlRef.current!, 'cancelPendingInputs');
    (updatedTopbarEl.props.onToggleWindows as () => void)();
    stageTree = renderStage();
    const drawerEl2 = findElement(stageTree, (el) => typeof el.props?.onSelectWindow === 'function')!;
    await (drawerEl2.props.onSelectWindow as (w: { hwnd: number; title: string; processName: string }) => Promise<void>)({
      hwnd: 202,
      title: 'Closed Window',
      processName: 'closed.exe',
    });
    expect(cancelSpy).not.toHaveBeenCalled();

    unmountHooks(surfaceInst);
    unmountHooks(stageInst);
  });

  it('clears H.264 stream inputError on delivered non-move inputs while preserving it for move, failed delivery, and stale streams', async () => {
    streamHarness.enabled = true;
    const stageInst = createHookInstance();
    mockFetchScreenInfo.mockResolvedValue({ ok: true, data: { width: 1920, height: 1080 } });
    mockFetchWindows.mockResolvedValue({ ok: true, data: [] });

    const stageProps = {
      target: { deviceKey: 'pc-1', deviceName: 'Office PC', runnerId: 'runner-1', online: true, runningTaskCount: 0 },
      isEn: true,
      onClose: vi.fn(),
      onToast: vi.fn(),
    };

    const renderStage = () => renderWithHooks(stageInst, () => RemoteDesktopStage(stageProps));
    const findErrorBanner = (tree: ReactNode) => {
      const bannersEl = findElement(tree, (el) => el.type === RemoteDesktopStageBanners);
      if (!bannersEl) return null;
      const rendered = RemoteDesktopStageBanners(bannersEl.props as unknown as RemoteDesktopStageBannersProps);
      return findElement(rendered, (el) => el.type === 'button' && el.props?.className === 'rd-input-error');
    };

    let stageTree = renderStage();
    const overlayRef = (stageTree as ReactElement<{ ref?: { current: unknown } }>).props.ref;
    if (overlayRef) overlayRef.current = {};

    await Promise.resolve();
    await Promise.resolve();
    expect(streamHarness.instances).toHaveLength(1);
    const stream1 = streamHarness.instances[0]!;
    stream1.opts.onReady();
    stream1.opts.onInputError('window_protected');
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    const getSendInput = (tree: ReactNode) =>
      findElement(tree, (el) => el.type === RemoteDesktopCanvasSurface)!.props.onSendInput as (
        input: RunnerDesktopInputPayload,
      ) => Promise<boolean>;

    // 1. Move inputs keep inputError intact even when delivered
    stream1.sendInput.mockResolvedValueOnce(true);
    await expect(getSendInput(stageTree)({ kind: 'move', x: 0.4, y: 0.5 })).resolves.toBe(true);
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    // 2. Non-move inputs that resolve delivered: false keep inputError intact
    stream1.sendInput.mockResolvedValueOnce(false);
    await expect(getSendInput(stageTree)({ kind: 'text', text: 'blocked' })).resolves.toBe(false);
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    // 3. Delivered non-move inputs clear inputError
    stream1.sendInput.mockResolvedValueOnce(true);
    await expect(
      getSendInput(stageTree)({ kind: 'key', key: ' ', code: 'Space', state: 'press', shift: true }),
    ).resolves.toBe(true);
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).toBeNull();

    // 4. Stale stream promises resolving true after reconnect do not clear the new stream's inputError
    stream1.opts.onInputError('window_protected');
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    let resolveStaleDelivery!: (delivered: boolean) => void;
    stream1.sendInput.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveStaleDelivery = resolve;
      }),
    );
    const stalePromise = getSendInput(stageTree)({ kind: 'click', x: 0.5, y: 0.5, button: 'left' });

    // Simulate stream1 failing and user clicking Retry to start stream2
    stream1.resolveRun({ kind: 'failed', code: 'stream_closed' });
    await Promise.resolve();
    await Promise.resolve();
    stageTree = renderStage();
    const statusCard = findElement(stageTree, (el) => typeof el.props?.onRetry === 'function')!;
    (statusCard.props.onRetry as () => void)();
    stageTree = renderStage();
    await Promise.resolve();
    await Promise.resolve();
    expect(streamHarness.instances).toHaveLength(2);
    const stream2 = streamHarness.instances[1]!;
    stream2.opts.onReady();
    stream2.opts.onInputError('window_protected');
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    resolveStaleDelivery(true);
    await expect(stalePromise).resolves.toBe(true);
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).not.toBeNull();

    // Current stream2's own delivered non-move input clears inputError
    stream2.sendInput.mockResolvedValueOnce(true);
    await expect(getSendInput(stageTree)({ kind: 'click', x: 0.5, y: 0.5, button: 'left' })).resolves.toBe(true);
    stageTree = renderStage();
    expect(findErrorBanner(stageTree)).toBeNull();

    unmountHooks(stageInst);
  });
});
