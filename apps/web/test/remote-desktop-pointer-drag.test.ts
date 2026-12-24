/**
 * Unit Regression Suite for Desktop Pointer Capture, Trailing Drag/Hover Move Flush,
 * and Window MouseUp Coordinate Mapping (`remote-desktop-pointer-drag.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';

interface HookCell {
  value: unknown;
}

interface FakeCanvasOptions {
  withPointerCapture?: boolean;
  rect?: { left: number; top: number; width: number; height: number };
}

async function mountDesktopPointerHarness(options: {
  onSendInput: (input: RunnerDesktopInputPayload) => void;
  canvas?: FakeCanvasOptions;
}) {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: HookCell[] = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void; fn: () => (() => void) | void }> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;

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
  const emitListener = (mapKey: string, ...args: unknown[]) => {
    for (const cb of [...(listeners.get(mapKey) ?? [])]) cb(...args);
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
      useId: () => `:rd-ptr-${idIdx++}:`,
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
      useImperativeHandle: () => {},
    };
  });

  const { RemoteDesktopCanvasSurface } = await import('../src/components/RemoteDesktopCanvasSurface');
  const capturedIds = new Set<number>();
  const setPointerCapture = vi.fn((id: number) => {
    capturedIds.add(id);
  });
  const hasPointerCapture = vi.fn((id: number) => capturedIds.has(id));
  const releasePointerCapture = vi.fn((id: number) => {
    capturedIds.delete(id);
  });

  let canvasRect = options.canvas?.rect ?? { left: 100, top: 50, width: 960, height: 540 };
  const fakeCanvasBase: Record<string, unknown> = {
    width: 1920,
    height: 1080,
    focus: vi.fn(),
    getBoundingClientRect: () => canvasRect,
  };
  if (options.canvas?.withPointerCapture !== false) {
    fakeCanvasBase.setPointerCapture = setPointerCapture;
    fakeCanvasBase.hasPointerCapture = hasPointerCapture;
    fakeCanvasBase.releasePointerCapture = releasePointerCapture;
  }
  const fakeCanvas = fakeCanvasBase as unknown as HTMLCanvasElement;
  const canvasRef = { current: fakeCanvas };
  const surfaceControlRef = { current: null };

  let canvasProps: Record<string, (...args: unknown[]) => void> = {};
  const render = () => {
    refIdx = 0;
    stateIdx = 0;
    effectIdx = 0;
    idIdx = 0;
    const tree = RemoteDesktopCanvasSurface({
      canvasRef,
      surfaceControlRef,
      gestureMode: 'direct',
      isEn: true,
      onSendInput: options.onSendInput,
    }) as ReactElement<{ children: ReactElement[] }>;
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
    fakeCanvas,
    capturedIds,
    setPointerCapture,
    hasPointerCapture,
    releasePointerCapture,
    getCanvasProps: () => canvasProps,
    setCanvasRect: (next: { left: number; top: number; width: number; height: number }) => {
      canvasRect = next;
    },
    triggerWindowMouseUp: (event?: Partial<MouseEvent>) => emitListener('win:mouseup', event),
    triggerBlur: () => emitListener('win:blur'),
    triggerVisibilityHidden: () => {
      hidden = true;
      emitListener('doc:visibilitychange');
    },
    unmount,
  };
}

describe('RemoteDesktopCanvasSurface desktop pointer capture and trailing drag flush', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('flushes trailing fast drag moves after 45ms throttle window with 0px misalignment', async () => {
    vi.useFakeTimers();
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountDesktopPointerHarness({
      onSendInput: (input) => sent.push(input),
    });

    try {
      const props = harness.getCanvasProps();
      // Start drag at (100 + 96, 50 + 54) => norm (0.1, 0.1)
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 7,
        button: 0,
        clientX: 196,
        clientY: 104,
        currentTarget: harness.fakeCanvas,
      });
      expect(harness.setPointerCapture).toHaveBeenCalledWith(7);

      // Leading move at t=1000 => sent immediately
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 7, clientX: 292, clientY: 158 });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual({ kind: 'move', x: 0.2, y: 0.2 });

      // Rapid moves inside 45ms window: t=1010 and t=1025 => coalesced into trailing flush
      nowMs = 1010;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 7, clientX: 388, clientY: 212 });
      nowMs = 1025;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 7, clientX: 580, clientY: 320 });
      expect(sent).toHaveLength(2);

      // Pause: after remaining 35ms (t=1045), latest move (0.5, 0.5) flushes exactly
      nowMs = 1045;
      vi.advanceTimersByTime(35);
      expect(sent).toHaveLength(3);
      expect(sent[2]).toEqual({ kind: 'move', x: 0.5, y: 0.5 });

      // Also verify hover (not dragging) trailing flush after 110ms window
      props.onPointerUp!({
        pointerType: 'mouse',
        pointerId: 7,
        button: 0,
        clientX: 580,
        clientY: 320,
        currentTarget: harness.fakeCanvas,
      });
      expect(harness.hasPointerCapture).toHaveBeenCalledWith(7);
      expect(harness.releasePointerCapture).toHaveBeenCalledWith(7);

      sent.length = 0;
      nowMs = 1065; // 20ms since lastMoveSentAtRef (1045) < 110ms hover gap
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 7, clientX: 868, clientY: 482 });
      expect(sent).toHaveLength(0);
      nowMs = 1155;
      vi.advanceTimersByTime(90);
      expect(sent).toEqual([{ kind: 'move', x: 0.8, y: 0.8 }]);
    } finally {
      harness.unmount();
    }
  });

  it('captures pointer on down, supersedes pending move on pointerup, and releases capture on pointercancel', async () => {
    vi.useFakeTimers();
    let nowMs = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountDesktopPointerHarness({
      onSendInput: (input) => sent.push(input),
    });

    try {
      const props = harness.getCanvasProps();
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 11,
        button: 0,
        clientX: 196,
        clientY: 104,
        currentTarget: harness.fakeCanvas,
      });
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 11, clientX: 292, clientY: 158 });
      nowMs = 2015;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 11, clientX: 388, clientY: 212 });

      // Release before the 45ms trailing timer fires: must send exact release coordinates and cancel stale move
      nowMs = 2020;
      props.onPointerUp!({
        pointerType: 'mouse',
        pointerId: 11,
        button: 0,
        clientX: 772,
        clientY: 428,
        currentTarget: harness.fakeCanvas,
      });
      expect(harness.releasePointerCapture).toHaveBeenCalledWith(11);
      expect(sent[sent.length - 1]).toEqual({ kind: 'mouseup', x: 0.7, y: 0.7, button: 'left' });

      // Advancing timers must not emit the superseded buffered move
      const countAfterUp = sent.length;
      nowMs = 2200;
      vi.advanceTimersByTime(200);
      expect(sent).toHaveLength(countAfterUp);

      // Start another drag and trigger pointercancel -> releases capture and sends mouseup
      sent.length = 0;
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 12,
        button: 2,
        clientX: 580,
        clientY: 320,
        currentTarget: harness.fakeCanvas,
      });
      expect(harness.capturedIds.has(12)).toBe(true);
      props.onPointerCancel!();
      expect(harness.releasePointerCapture).toHaveBeenCalledWith(12);
      expect(harness.capturedIds.has(12)).toBe(false);
      expect(sent).toEqual([
        { kind: 'mousedown', x: 0.5, y: 0.5, button: 'right' },
        { kind: 'mouseup', x: 0.5, y: 0.5, button: 'right' },
      ]);
    } finally {
      harness.unmount();
    }
  });

  it('maps outside-canvas window mouseup coordinates clamped to [0, 1] and falls back when canvas rect is zero', async () => {
    vi.useFakeTimers();
    let nowMs = 3000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountDesktopPointerHarness({
      onSendInput: (input) => sent.push(input),
    });

    try {
      const props = harness.getCanvasProps();
      // Drag inside canvas at (0.5, 0.5)
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 21,
        button: 0,
        clientX: 580,
        clientY: 320,
        currentTarget: harness.fakeCanvas,
      });
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 21, clientX: 676, clientY: 374 });
      nowMs = 3010;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 21, clientX: 772, clientY: 428 });

      // Release outside bottom-right edge via window mouseup fallback -> clamped to (1, 1), not stale (0.6, 0.6)
      harness.triggerWindowMouseUp({ clientX: 1500, clientY: 900 });
      expect(harness.releasePointerCapture).toHaveBeenCalledWith(21);
      expect(sent[sent.length - 1]).toEqual({ kind: 'mouseup', x: 1, y: 1, button: 'left' });

      // Pending move timer must be cleared so no stale move fires after window mouseup
      const countAfterFallback = sent.length;
      nowMs = 3200;
      vi.advanceTimersByTime(200);
      expect(sent).toHaveLength(countAfterFallback);

      // Zero-sized canvas fallback: mapClientToNorm returns null -> falls back to lastNormPtRef
      sent.length = 0;
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 22,
        button: 0,
        clientX: 388,
        clientY: 212,
        currentTarget: harness.fakeCanvas,
      });
      harness.setCanvasRect({ left: 0, top: 0, width: 0, height: 0 });
      harness.triggerWindowMouseUp({ clientX: 1500, clientY: 900 });
      expect(sent[sent.length - 1]).toEqual({ kind: 'mouseup', x: 0.3, y: 0.3, button: 'left' });
    } finally {
      harness.unmount();
    }
  });

  it('clears pending desktop move timer and pointer capture on blur, visibilitychange, and unmount, and tolerates missing capture APIs', async () => {
    vi.useFakeTimers();
    let nowMs = 4000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountDesktopPointerHarness({
      onSendInput: (input) => sent.push(input),
      canvas: { withPointerCapture: false },
    });

    try {
      const props = harness.getCanvasProps();
      // Touch pointer events are ignored
      props.onPointerDown!({ pointerType: 'touch', pointerId: 99, button: 0, clientX: 580, clientY: 320 });
      expect(sent).toHaveLength(0);

      // 1. Window blur clears pending move timer and releases active drag without throwing when pointer capture APIs are absent
      props.onPointerDown!({
        pointerType: 'mouse',
        pointerId: 31,
        button: 0,
        clientX: 196,
        clientY: 104,
        currentTarget: harness.fakeCanvas,
      });
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 292, clientY: 158 });
      nowMs = 4010;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 484, clientY: 266 });
      harness.triggerBlur();
      const countAfterBlur = sent.length;
      expect(sent[countAfterBlur - 1]).toEqual({ kind: 'mouseup', x: 0.2, y: 0.2, button: 'left' });
      nowMs = 4200;
      vi.advanceTimersByTime(200);
      expect(sent).toHaveLength(countAfterBlur);

      // 2. Document visibilitychange (hidden) clears pending hover move timer
      sent.length = 0;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 580, clientY: 320 });
      expect(sent).toHaveLength(1);
      nowMs = 4220;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 676, clientY: 374 });
      harness.triggerVisibilityHidden();
      nowMs = 4500;
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(1);

      // 3. Unmount clears pending desktop move timer
      sent.length = 0;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 772, clientY: 428 });
      expect(sent).toHaveLength(1);
      nowMs = 4520;
      props.onPointerMove!({ pointerType: 'mouse', pointerId: 31, clientX: 868, clientY: 482 });
      harness.unmount();
      nowMs = 4800;
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(1);
    } finally {
      harness.unmount();
    }
  });
});
