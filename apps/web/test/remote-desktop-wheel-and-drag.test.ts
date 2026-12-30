/**
 * Unit Regression Suite for Desktop Wheel Coalescing, deltaMode Scaling, Stage Queue Coalescing,
 * and Direct-Mode Touch Drag Trailing Flush (`remote-desktop-wheel-and-drag.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';
import {
  advanceTouchMove,
  coalesceDesktopWheel,
  coalesceStageWheelInput,
  coalesceTouchActions,
  createPendingTouchDispatch,
  createTouchGestureState,
  drainPendingTouchActions,
  finishTouchGesture,
  hasPendingTouchDispatch,
  normalizeWheelAxisDelta,
  normalizeWheelEventDeltas,
  shouldForwardDesktopWheelEvent,
  WHEEL_DELTA_LINE_UNITS,
  WHEEL_DELTA_PAGE_MAX,
  WHEEL_DELTA_PAGE_UNITS,
  type PendingStageWheel,
} from '../src/lib/remoteDesktopInput';

interface HookCell {
  value: unknown;
}

/**
 * Minimal React hooks runtime for exercising `RemoteDesktopCanvasSurface` handlers
 * directly under Vitest's node environment without DOM/jsdom overhead.
 */
async function mountCanvasSurfaceHarness(initialProps: {
  gestureMode?: 'direct' | 'scroll' | 'trackpad';
  canvasRect?: { left: number; top: number; width: number; height: number };
  onSendInput: (input: RunnerDesktopInputPayload) => void;
}) {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: HookCell[] = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void; fn: () => (() => void) | void }> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;
  let imperativeHandle: Record<string, unknown> | null = null;

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const addListener = (mapKey: string, cb: (...args: unknown[]) => void) => {
    let set = listeners.get(mapKey);
    if (!set) {
      set = new Set();
      listeners.set(mapKey, set);
    }
    set.add(cb);
  };
  const removeListener = (mapKey: string, cb: (...args: unknown[]) => void) => {
    listeners.get(mapKey)?.delete(cb);
  };
  const emitListener = (mapKey: string) => {
    for (const cb of [...(listeners.get(mapKey) ?? [])]) cb();
  };

  let hidden = false;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (ev: string, cb: (...args: unknown[]) => void) => addListener(`win:${ev}`, cb),
    removeEventListener: (ev: string, cb: (...args: unknown[]) => void) => removeListener(`win:${ev}`, cb),
  };
  (globalThis as Record<string, unknown>).document = {
    get hidden() {
      return hidden;
    },
    addEventListener: (ev: string, cb: (...args: unknown[]) => void) => addListener(`doc:${ev}`, cb),
    removeEventListener: (ev: string, cb: (...args: unknown[]) => void) => removeListener(`doc:${ev}`, cb),
  };

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => `:rd-test-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          prev?.cleanup?.();
          const cleanup = fn();
          effects[idx] = { deps, fn, cleanup };
        }
      },
      useImperativeHandle: (_ref: unknown, create: () => Record<string, unknown>) => {
        imperativeHandle = create();
      },
    };
  });

  const { RemoteDesktopCanvasSurface } = await import('../src/components/RemoteDesktopCanvasSurface');
  const canvasListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const canvasListenerOptions: Array<{ type: string; options?: boolean | AddEventListenerOptions }> = [];
  let canvasRect = initialProps.canvasRect ?? { left: 0, top: 0, width: 960, height: 540 };
  const fakeCanvas = {
    width: 1920,
    height: 1080,
    focus: vi.fn(),
    getBoundingClientRect: () => canvasRect,
    addEventListener: (type: string, cb: (...args: unknown[]) => void, options?: boolean | AddEventListenerOptions) => {
      canvasListenerOptions.push({ type, options });
      let set = canvasListeners.get(type);
      if (!set) {
        set = new Set();
        canvasListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: (...args: unknown[]) => void) => {
      canvasListeners.get(type)?.delete(cb);
    },
  } as unknown as HTMLCanvasElement;
  const dispatchWheel = (init: {
    clientX: number;
    clientY: number;
    deltaX?: number;
    deltaY?: number;
    deltaMode?: number;
    ctrlKey?: boolean;
  }) => {
    const event = {
      clientX: init.clientX,
      clientY: init.clientY,
      deltaX: init.deltaX ?? 0,
      deltaY: init.deltaY ?? 0,
      deltaMode: init.deltaMode ?? 0,
      ctrlKey: init.ctrlKey ?? false,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const cb of [...(canvasListeners.get('wheel') ?? [])]) {
      cb(event);
    }
    return event;
  };
  const canvasRef = { current: fakeCanvas };
  const surfaceControlRef = { current: null };

  let currentProps = {
    canvasRef,
    surfaceControlRef,
    gestureMode: initialProps.gestureMode ?? ('direct' as const),
    isEn: true,
    onSendInput: initialProps.onSendInput,
  };

  let canvasProps: Record<string, (...args: unknown[]) => void> = {};
  const render = (overrides?: Partial<typeof currentProps>) => {
    if (overrides) currentProps = { ...currentProps, ...overrides };
    refIdx = 0;
    stateIdx = 0;
    effectIdx = 0;
    idIdx = 0;
    const tree = RemoteDesktopCanvasSurface(currentProps) as ReactElement<{ children: ReactElement[] }>;
    const children = Array.isArray(tree.props.children) ? tree.props.children : [tree.props.children];
    const canvasEl = children[0] as ReactElement<Record<string, (...args: unknown[]) => void>>;
    canvasProps = canvasEl.props;
    return canvasProps;
  };

  render();

  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    for (const eff of effects) eff.cleanup?.();
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    vi.doUnmock('react');
  };

  return {
    getCanvasProps: () => canvasProps,
    getImperativeHandle: () => imperativeHandle,
    getCanvasListenerOptions: () => canvasListenerOptions,
    getCanvasListenerCount: (type: string) => canvasListeners.get(type)?.size ?? 0,
    setCanvasRect: (rect: { left: number; top: number; width: number; height: number }) => {
      canvasRect = rect;
    },
    dispatchWheel,
    rerender: render,
    triggerBlur: () => emitListener('win:blur'),
    triggerVisibilityHidden: () => {
      hidden = true;
      emitListener('doc:visibilitychange');
    },
    unmount,
  };
}

describe('Remote desktop wheel deltaMode scaling, coalescing, and direct-drag flush', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes wheel deltas across DOM_DELTA_PIXEL, DOM_DELTA_LINE, and DOM_DELTA_PAGE', () => {
    // Pixel mode (0): rounded with sign inversion, no -0
    expect(normalizeWheelAxisDelta(24, 0)).toBe(-24);
    expect(normalizeWheelAxisDelta(-24.4, 0)).toBe(24);
    expect(Object.is(normalizeWheelAxisDelta(0.2, 0), 0)).toBe(true);
    expect(normalizeWheelAxisDelta(Number.NaN, 0)).toBe(0);
    expect(normalizeWheelAxisDelta(Number.POSITIVE_INFINITY, 0)).toBe(0);

    // Line mode (1): 40 units per line so deltaY = 3 produces -120 (one Windows WHEEL_DELTA detent)
    expect(WHEEL_DELTA_LINE_UNITS).toBe(40);
    expect(normalizeWheelEventDeltas({ deltaX: 0, deltaY: 3, deltaMode: 1 })).toEqual({
      deltaX: 0,
      deltaY: -120,
    });
    expect(normalizeWheelEventDeltas({ deltaX: -1, deltaY: -3, deltaMode: 1 })).toEqual({
      deltaX: 40,
      deltaY: 120,
    });

    // Page mode (2): scaled and bounded to [-WHEEL_DELTA_PAGE_MAX, WHEEL_DELTA_PAGE_MAX]
    expect(normalizeWheelEventDeltas({ deltaX: 0, deltaY: 1, deltaMode: 2 })).toEqual({
      deltaX: 0,
      deltaY: -WHEEL_DELTA_PAGE_UNITS,
    });
    expect(normalizeWheelEventDeltas({ deltaX: 10, deltaY: -10, deltaMode: 2 })).toEqual({
      deltaX: -WHEEL_DELTA_PAGE_MAX,
      deltaY: WHEEL_DELTA_PAGE_MAX,
    });
  });

  it('coalesces desktop wheel bursts, flushes before pointer/key events, and clears on blur/visibility/unmount', async () => {
    vi.useFakeTimers();
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountCanvasSurfaceHarness({
      onSendInput: (input) => sent.push(input),
    });

    try {
      // 1. Burst of 6 wheel events within 55ms -> leading edge sends 1, remaining 5 coalesce into 1 trailing flush
      const props = harness.getCanvasProps();
      expect(props.onWheel).toBeUndefined();
      expect(harness.getCanvasListenerOptions()).toContainEqual({ type: 'wheel', options: { passive: false } });
      for (let i = 0; i < 6; i += 1) {
        const ev = harness.dispatchWheel({ clientX: 480 + i * 10, clientY: 270, deltaX: 0, deltaY: 20, deltaMode: 0 });
        expect(ev.defaultPrevented).toBe(true);
        nowMs += 8;
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({ kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -20 });

      nowMs += 60;
      vi.advanceTimersByTime(60);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ kind: 'wheel', delta_x: 0, delta_y: -100 });
      expect(sent[1]!.x).toBeCloseTo((480 + 50) / 960, 5);

      // 2. Buffered wheel flushes immediately BEFORE onPointerDown (causal order)
      sent.length = 0;
      nowMs += 10;
      expect(harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 3, deltaMode: 1 }).defaultPrevented).toBe(true);
      expect(sent).toHaveLength(0);
      props.onPointerDown!({ pointerType: 'mouse', button: 0, clientX: 480, clientY: 270 });
      expect(sent).toEqual([
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -120 },
        { kind: 'mousedown', x: 0.5, y: 0.5, button: 'left' },
      ]);

      // 3. Buffered wheel flushes immediately BEFORE onPointerUp
      sent.length = 0;
      nowMs += 10;
      expect(harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 30, deltaMode: 0 }).defaultPrevented).toBe(true);
      expect(sent).toHaveLength(0);
      props.onPointerUp!({ pointerType: 'mouse', button: 0, clientX: 480, clientY: 270 });
      expect(sent).toEqual([
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -30 },
        { kind: 'mouseup', x: 0.5, y: 0.5, button: 'left' },
      ]);

      // 4. Buffered wheel flushes immediately BEFORE onKeyDown
      sent.length = 0;
      nowMs += 10;
      expect(harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 25, deltaMode: 0 }).defaultPrevented).toBe(true);
      expect(sent).toHaveLength(0);
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      props.onKeyDown!({
        key: 'a',
        code: 'KeyA',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        nativeEvent: { isComposing: false },
        preventDefault,
        stopPropagation,
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -25 },
        { kind: 'text', text: 'a' },
      ]);

      // 5. Blur clears pending wheel without sending stale delta, while still releasing active mouse drag
      sent.length = 0;
      props.onPointerDown!({ pointerType: 'mouse', button: 0, clientX: 480, clientY: 270 });
      nowMs += 10;
      harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 50, deltaMode: 0 });
      harness.triggerBlur();
      vi.advanceTimersByTime(100);
      expect(sent).toEqual([
        { kind: 'mousedown', x: 0.5, y: 0.5, button: 'left' },
        { kind: 'mouseup', x: 0.5, y: 0.5, button: 'left' },
      ]);

      // 6. Visibility hidden clears pending wheel without sending stale delta
      sent.length = 0;
      nowMs += 10;
      harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 50, deltaMode: 0 });
      harness.triggerVisibilityHidden();
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(0);

      // 7. Unmount clears pending wheel timer and removes native wheel listener
      nowMs += 10;
      harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 50, deltaMode: 0 });
      harness.unmount();
      expect(harness.getCanvasListenerCount('wheel')).toBe(0);
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(0);
    } finally {
      harness.unmount();
    }
  });

  it('prevents default browser zoom on Ctrl+wheel without sending wheel RPCs, including near unmapped borders', async () => {
    expect(shouldForwardDesktopWheelEvent({ ctrlKey: true })).toBe(false);
    expect(shouldForwardDesktopWheelEvent({ ctrlKey: false })).toBe(true);
    expect(shouldForwardDesktopWheelEvent({})).toBe(true);

    vi.useFakeTimers();
    let nowMs = 3000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountCanvasSurfaceHarness({
      onSendInput: (input) => sent.push(input),
    });

    try {
      expect(harness.getCanvasProps().onWheel).toBeUndefined();
      expect(harness.getCanvasListenerOptions()).toContainEqual({ type: 'wheel', options: { passive: false } });

      // Ctrl+wheel / trackpad pinch inside video frame: defaultPrevented === true, zero RPCs
      const pinchIn = harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: -120, ctrlKey: true });
      const pinchOut = harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 120, ctrlKey: true });
      expect(pinchIn.defaultPrevented).toBe(true);
      expect(pinchOut.defaultPrevented).toBe(true);
      nowMs += 100;
      vi.advanceTimersByTime(100);
      expect(sent).toEqual([]);

      // Ctrl+wheel when mapClientToNorm returns null (zero-sized/border rect): still prevents browser zoom
      harness.setCanvasRect({ left: 0, top: 0, width: 0, height: 0 });
      const borderZoom = harness.dispatchWheel({ clientX: 0, clientY: 0, deltaX: 0, deltaY: -120, ctrlKey: true });
      expect(borderZoom.defaultPrevented).toBe(true);
      expect(sent).toEqual([]);

      // Normal wheel restores coalesced forwarding while still preventing host page scroll
      harness.setCanvasRect({ left: 0, top: 0, width: 960, height: 540 });
      const scroll1 = harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 40, ctrlKey: false });
      nowMs += 10;
      const scroll2 = harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: 80, ctrlKey: false });
      expect(scroll1.defaultPrevented).toBe(true);
      expect(scroll2.defaultPrevented).toBe(true);
      nowMs += 60;
      vi.advanceTimersByTime(60);
      expect(sent).toEqual([
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -40 },
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -80 },
      ]);

      // Unmount removes listener cleanly
      harness.unmount();
      expect(harness.getCanvasListenerCount('wheel')).toBe(0);
      const afterUnmount = harness.dispatchWheel({ clientX: 480, clientY: 270, deltaX: 0, deltaY: -120, ctrlKey: true });
      expect(afterUnmount.defaultPrevented).toBe(false);
    } finally {
      harness.unmount();
    }
  });

  it('coalesces RemoteDesktopStage queue wheel bursts under async latency while preserving click order and resets', async () => {
    // Pure helper contract checks
    const first = coalesceStageWheelInput(null, { kind: 'wheel', x: 0.2, y: 0.3, delta_x: 10, delta_y: -40 }, 101, 1);
    expect(first.merged).toBe(false);
    const second = coalesceStageWheelInput(
      first.entry,
      { kind: 'wheel', x: 0.4, y: 0.5, delta_x: 5, delta_y: -80 },
      101,
      1,
    );
    expect(second.merged).toBe(true);
    expect(second.entry.payload).toEqual({ kind: 'wheel', x: 0.4, y: 0.5, delta_x: 15, delta_y: -120 });

    // Different hwnd or epoch creates a fresh entry instead of merging
    const diffHwnd = coalesceStageWheelInput(
      second.entry,
      { kind: 'wheel', x: 0.6, y: 0.6, delta_x: 0, delta_y: -40 },
      202,
      1,
    );
    expect(diffHwnd.merged).toBe(false);
    const diffEpoch = coalesceStageWheelInput(
      second.entry,
      { kind: 'wheel', x: 0.6, y: 0.6, delta_x: 0, delta_y: -40 },
      101,
      2,
    );
    expect(diffEpoch.merged).toBe(false);

    // Async queue simulation matching RemoteDesktopStage.handleSendInput
    const dispatched: RunnerDesktopInputPayload[] = [];
    const gates: Array<() => void> = [];
    let inputQueue = Promise.resolve(true);
    let pendingWheel: PendingStageWheel | null = null;
    let activeHwnd: number | null = 101;
    let epoch = 0;

    const enqueue = (input: RunnerDesktopInputPayload) => {
      const hwnd = activeHwnd;
      const reqEpoch = epoch;
      let wheelEntry: PendingStageWheel | null = null;
      if (input.kind === 'wheel') {
        const next = coalesceStageWheelInput(pendingWheel, input, hwnd, reqEpoch);
        pendingWheel = next.entry;
        if (next.merged) return inputQueue;
        wheelEntry = next.entry;
      } else {
        pendingWheel = null;
      }
      inputQueue = inputQueue.then(async () => {
        if (wheelEntry && pendingWheel === wheelEntry) pendingWheel = null;
        if (hwnd !== activeHwnd || reqEpoch !== epoch) return false;
        const activeInput = wheelEntry ? wheelEntry.payload : input;
        if (activeInput.kind === 'wheel' && (activeInput.delta_x ?? 0) === 0 && (activeInput.delta_y ?? 0) === 0) {
          return true;
        }
        await new Promise<void>((resolve) => gates.push(resolve));
        dispatched.push(activeInput);
        return true;
      });
      return inputQueue;
    };

    // Enqueue 10 wheel bursts while #1 is in-flight, followed by a click, then 1 more wheel
    enqueue({ kind: 'wheel', x: 0.1, y: 0.1, delta_x: 0, delta_y: -40 });
    await Promise.resolve(); // #1 starts and blocks on gate[0]
    for (let i = 2; i <= 10; i += 1) {
      enqueue({ kind: 'wheel', x: 0.1 * i, y: 0.2, delta_x: 0, delta_y: -40 });
    }
    enqueue({ kind: 'mousedown', x: 0.5, y: 0.5, button: 'left' });
    enqueue({ kind: 'wheel', x: 0.9, y: 0.9, delta_x: 0, delta_y: -120 });

    // Drain gates one by one
    for (let step = 0; step < 4; step += 1) {
      while (gates.length === 0) await Promise.resolve();
      gates.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    await inputQueue;

    // 10 pre-click wheels collapsed into 2 RPCs (#1 + merged #2..#10), followed by click, then post-click wheel
    expect(dispatched).toEqual([
      { kind: 'wheel', x: 0.1, y: 0.1, delta_x: 0, delta_y: -40 },
      { kind: 'wheel', x: 1, y: 0.2, delta_x: 0, delta_y: -360 },
      { kind: 'mousedown', x: 0.5, y: 0.5, button: 'left' },
      { kind: 'wheel', x: 0.9, y: 0.9, delta_x: 0, delta_y: -120 },
    ]);

    // Epoch cancellation drops queued wheel without dispatching
    dispatched.length = 0;
    enqueue({ kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -40 });
    epoch += 1;
    pendingWheel = null;
    await inputQueue;
    expect(dispatched).toHaveLength(0);

    // Pure coalesceDesktopWheel sums deltas and tracks latest normalized point
    const acc = coalesceDesktopWheel(coalesceDesktopWheel(null, 0.2, 0.3, 10, -20), 0.8, 0.7, -5, -40);
    expect(acc).toEqual({ x: 0.8, y: 0.7, deltaX: 5, deltaY: -60 });
  });

  it('buffers direct-mode mouse_client drag moves and flushes final position with 0px drop error', async () => {
    // Pure PendingTouchDispatch checks for direct-mode mouse_client moves
    const st = createTouchGestureState(100, 200);
    const pending = createPendingTouchDispatch();
    const firstMove = advanceTouchMove(st, 120, 200, 'direct', { x: 0.5, y: 0.5 }, { width: 960, height: 540 });
    const immediate = coalesceTouchActions(pending, firstMove.actions);
    expect(immediate).toEqual([{ kind: 'mouse_client', clientX: 100, clientY: 200, phase: 'down', button: 'left' }]);
    expect(hasPendingTouchDispatch(pending)).toBe(true);

    // Rapid subsequent moves overwrite pending.moveClient with latest coordinates
    for (let x = 140; x <= 380; x += 30) {
      const next = advanceTouchMove(st, x, 210, 'direct', { x: 0.5, y: 0.5 }, { width: 960, height: 540 });
      expect(coalesceTouchActions(pending, next.actions)).toHaveLength(0);
    }
    const drained = drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY });
    expect(drained).toEqual([{ kind: 'mouse_client', clientX: 380, clientY: 210, phase: 'move', button: 'left' }]);
    expect(hasPendingTouchDispatch(pending)).toBe(false);
    expect(finishTouchGesture(st, 380, 210, 'direct', { x: 0.5, y: 0.5 }, false)).toEqual([
      { kind: 'mouse_client', clientX: 380, clientY: 210, phase: 'up', button: 'left' },
    ]);

    // End-to-end surface test with fake timers: rapid direct drag + hold -> 0px error before mouseup
    vi.useFakeTimers();
    let nowMs = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountCanvasSurfaceHarness({
      gestureMode: 'direct',
      onSendInput: (input) => sent.push(input),
    });

    try {
      const props = harness.getCanvasProps();
      props.onTouchStart!({ touches: [{ clientX: 100, clientY: 200 }] });
      // Rapid 10ms drag steps ending at clientX = 460 (inside the 55ms throttle window)
      for (let i = 1; i <= 12; i += 1) {
        nowMs += 10;
        props.onTouchMove!({ touches: [{ clientX: 100 + i * 30, clientY: 200 }] });
      }
      // First event must be mousedown at startX=100 before any move
      expect(sent[0]).toEqual({ kind: 'mousedown', x: 100 / 960, y: 200 / 540, button: 'left' });

      // Hold finger still for 60ms -> trailing timer flushes final position (460 / 960)
      nowMs += 60;
      vi.advanceTimersByTime(60);
      const moves = sent.filter((e) => e.kind === 'move');
      expect(moves.length).toBeGreaterThan(0);
      const lastMove = moves[moves.length - 1]!;
      const dropErrorPx = Math.abs(lastMove.x! - 460 / 960) * 1920;
      expect(dropErrorPx).toBe(0);

      // Lifting finger sends mouseup after the final move
      props.onTouchEnd!({ touches: [], changedTouches: [{ clientX: 460, clientY: 200 }] });
      expect(sent[sent.length - 1]).toEqual({ kind: 'mouseup', x: 460 / 960, y: 200 / 540, button: 'left' });

      // Switching gestureMode mid-drag flushes buffered move before releasing drag
      sent.length = 0;
      nowMs += 100;
      props.onTouchStart!({ touches: [{ clientX: 200, clientY: 200 }] });
      nowMs += 10;
      props.onTouchMove!({ touches: [{ clientX: 230, clientY: 200 }] });
      nowMs += 10;
      props.onTouchMove!({ touches: [{ clientX: 320, clientY: 200 }] });
      harness.rerender({ gestureMode: 'scroll' });
      const kinds = sent.map((e) => e.kind);
      expect(kinds[0]).toBe('mousedown');
      expect(kinds[kinds.length - 2]).toBe('move');
      expect(sent[sent.length - 2]!.x).toBeCloseTo(320 / 960, 5);
      expect(kinds[kinds.length - 1]).toBe('mouseup');
    } finally {
      harness.unmount();
    }
  });
});
