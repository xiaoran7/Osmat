/**
 * Behavioral regression tests for legacy JPEG fallback idle backoff & input-ack wakeup:
 * - Order 1: input `applied` arrives while a capture is in-flight, then stale capture returns `unchanged`
 *   -> skips the 1500ms idle backoff and immediately issues a fresh capture (without busy-looping afterward).
 * - Order 2: capture returns `unchanged` first and enters 1500ms sleep, then input `applied` arrives
 *   -> cancels the sleep immediately and issues a fresh capture.
 * - No-input static screen: follows `[1500, 2500, 3000]` ms backoff with <= 0.5 req/s poll rate
 *   in both the 3.5s window and steady state.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookInstance {
  states: Array<{ value: unknown; setter: (next: unknown) => void }>;
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] | undefined }>;
  effects: Array<{ deps: unknown[] | undefined; cleanup?: () => void }>;
  sIdx: number;
  rIdx: number;
  cIdx: number;
  eIdx: number;
  pendingEffects: Array<() => void>;
}

const {
  createHookInstance,
  setActiveInstance,
  mockFetchScreenInfo,
  mockFetchWindows,
  mockCaptureFrame,
  mockSendInput,
} = vi.hoisted(() => {
  const createHookInstance = (): HookInstance => ({
    states: [],
    refs: [],
    callbacks: [],
    effects: [],
    sIdx: 0,
    rIdx: 0,
    cIdx: 0,
    eIdx: 0,
    pendingEffects: [],
  });
  return {
    createHookInstance,
    setActiveInstance: (inst: HookInstance | null) => {
      (globalThis as unknown as { __rdIdleHookInst?: HookInstance | null }).__rdIdleHookInst = inst;
      if (inst) {
        inst.sIdx = 0;
        inst.rIdx = 0;
        inst.cIdx = 0;
        inst.eIdx = 0;
        inst.pendingEffects = [];
      }
    },
    mockFetchScreenInfo: vi.fn(),
    mockFetchWindows: vi.fn(),
    mockCaptureFrame: vi.fn(),
    mockSendInput: vi.fn(),
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const getInst = (): HookInstance => {
    const inst = (globalThis as unknown as { __rdIdleHookInst?: HookInstance | null }).__rdIdleHookInst;
    if (!inst) throw new Error('No active hook instance');
    return inst;
  };
  return {
    ...actual,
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
  };
});

vi.mock('../src/styles/device-remote.css', () => ({}));
vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));

vi.mock('../src/lib/remoteDesktopClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopClient')>('../src/lib/remoteDesktopClient');
  return {
    ...actual,
    fetchRunnerDesktopScreenInfo: (...args: unknown[]) => mockFetchScreenInfo(...args),
    fetchRunnerDesktopWindows: (...args: unknown[]) => mockFetchWindows(...args),
    captureRunnerDesktopFrame: (...args: unknown[]) => mockCaptureFrame(...args),
    sendRunnerDesktopInput: (...args: unknown[]) => mockSendInput(...args),
  };
});

vi.mock('../src/lib/remoteDesktopStream', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopStream')>('../src/lib/remoteDesktopStream');
  class UnsupportedDesktopStream {
    run() {
      return Promise.resolve({ kind: 'unsupported' as const });
    }
    sendInput() {
      return Promise.resolve(true);
    }
    updateConfig() {}
    cancelInputs() {}
  }
  return {
    ...actual,
    DesktopStream: UnsupportedDesktopStream,
  };
});

import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopCanvasSurface } from '../src/components/RemoteDesktopCanvasSurface';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderWithHooks<T>(inst: HookInstance, renderFn: () => T): T {
  setActiveInstance(inst);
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

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

const TARGET = {
  runnerId: 'runner-jpeg-1',
  deviceName: 'Lab Desktop',
  deviceId: 'dev-1',
  platform: 'windows' as const,
};

const INITIAL_FRAME = {
  ok: true,
  data: {
    jpegBase64: btoa('init-frame'),
    hash: 'h-init',
    unchanged: false,
    width: 1280,
    height: 720,
  },
};

const UNCHANGED_FRAME = {
  ok: true,
  data: {
    jpegBase64: '',
    hash: 'h-init',
    unchanged: true,
    width: 1280,
    height: 720,
  },
};

describe('RemoteDesktopStage JPEG fallback idle backoff & input-ack wakeup', () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origCreateImageBitmap = globalThis.createImageBitmap;
  let inst: HookInstance;

  beforeEach(() => {
    vi.useFakeTimers();
    inst = createHookInstance();
    mockFetchScreenInfo.mockReset().mockResolvedValue({ ok: true, data: { width: 1280, height: 720 } });
    mockFetchWindows.mockReset().mockResolvedValue({ ok: true, data: [] });
    mockCaptureFrame.mockReset();
    mockSendInput.mockReset();
    globalThis.createImageBitmap = (async () => ({
      width: 1280,
      height: 720,
      close: () => {},
    }) as unknown as ImageBitmap) as typeof createImageBitmap;

    (globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });

  afterEach(() => {
    unmountHooks(inst);
    setActiveInstance(null);
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    globalThis.createImageBitmap = origCreateImageBitmap;
    vi.restoreAllMocks();
  });

  function mountStage() {
    const render = () =>
      renderWithHooks(inst, () =>
        RemoteDesktopStage({
          target: TARGET,
          isMobile: false,
          isEn: false,
          onClose: () => {},
          onToast: () => {},
        }),
      );
    const tree = render() as ReactElement<{ ref?: { current: unknown } }>;
    const overlayRef = tree?.props?.ref;
    if (overlayRef) overlayRef.current = {};
    return { render };
  }

  function getOnSendInput(render: () => ReactNode) {
    const tree = render();
    const surface = findElementByType(tree, RemoteDesktopCanvasSurface);
    expect(surface).not.toBeNull();
    return surface!.props.onSendInput as (input: RunnerDesktopInputPayload) => Promise<boolean>;
  }

  it('skips 1500ms idle backoff when input applied arrives during an in-flight capture that returns unchanged', async () => {
    const capture1 = deferred<typeof INITIAL_FRAME>();
    const capture2 = deferred<typeof UNCHANGED_FRAME>();
    const capture3 = deferred<typeof UNCHANGED_FRAME>();
    const capture4 = deferred<typeof UNCHANGED_FRAME>();
    const captures = [capture1, capture2, capture3, capture4];
    let captureIdx = 0;
    mockCaptureFrame.mockImplementation(() => captures[captureIdx++]!.promise);

    const inputAck = deferred<{ ok: boolean; data: { applied: boolean } }>();
    mockSendInput.mockImplementation(() => inputAck.promise);

    const { render } = mountStage();
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(1);

    // Complete initial frame so stage is connected and enters 1st idle sleep (1500ms).
    capture1.resolve(INITIAL_FRAME);
    await flushMicrotasks();
    const onSendInput = getOnSendInput(render);

    // Advance 1500ms so capture #2 is now in-flight.
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(2);

    // Order 1: user presses a key and receives `applied: true` BEFORE capture #2 returns.
    const inputPromise = onSendInput({ kind: 'key', key: 'a', state: 'press' });
    await flushMicrotasks();
    expect(mockSendInput).toHaveBeenCalledTimes(1);
    inputAck.resolve({ ok: true, data: { applied: true } });
    await expect(inputPromise).resolves.toBe(true);

    // Now the stale in-flight capture #2 resolves with `unchanged: true`.
    capture2.resolve(UNCHANGED_FRAME);
    await flushMicrotasks();

    // Must immediately issue capture #3 without waiting 1500ms!
    expect(mockCaptureFrame).toHaveBeenCalledTimes(3);

    // If capture #3 also returns `unchanged: true` with NO further input, normal 1500ms backoff resumes (no busy loop).
    capture3.resolve(UNCHANGED_FRAME);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1499);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(4);
  });

  it('wakes immediately when unchanged arrives first and input applied arrives during the 1500ms idle sleep', async () => {
    const capture1 = deferred<typeof INITIAL_FRAME>();
    const capture2 = deferred<typeof UNCHANGED_FRAME>();
    const capture3 = deferred<typeof UNCHANGED_FRAME>();
    const captures = [capture1, capture2, capture3];
    let captureIdx = 0;
    mockCaptureFrame.mockImplementation(() => captures[captureIdx++]!.promise);

    const inputAck = deferred<{ ok: boolean; data: { applied: boolean } }>();
    mockSendInput.mockImplementation(() => inputAck.promise);

    const { render } = mountStage();
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(1);

    // Order 2: capture #1 opens with initial JPEG frame, capture #2 returns `unchanged: true` entering 1500ms sleep.
    capture1.resolve(INITIAL_FRAME);
    await flushMicrotasks();
    const onSendInput = getOnSendInput(render);

    await vi.advanceTimersByTimeAsync(60);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(2);
    capture2.resolve(UNCHANGED_FRAME);
    await flushMicrotasks();

    // Still sleeping at +100ms.
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(mockCaptureFrame).toHaveBeenCalledTimes(2);

    // Input arrives and is confirmed applied during the sleep -> cancels sleep immediately.
    const inputPromise = onSendInput({ kind: 'click', x: 0.5, y: 0.5, button: 'left' });
    await flushMicrotasks();
    inputAck.resolve({ ok: true, data: { applied: true } });
    await expect(inputPromise).resolves.toBe(true);
    await flushMicrotasks();

    // Capture #3 is triggered immediately without waiting the remaining 1400ms.
    expect(mockCaptureFrame).toHaveBeenCalledTimes(3);
  });

  it('maintains <= 0.5 req/s idle polling rate in both 3.5s window and steady state when there is no input', async () => {
    vi.setSystemTime(0);
    const pollTimesMs: number[] = [];
    mockCaptureFrame.mockImplementation(async () => {
      pollTimesMs.push(Date.now());
      return pollTimesMs.length === 1 ? INITIAL_FRAME : UNCHANGED_FRAME;
    });

    mountStage();
    await flushMicrotasks();
    // Initial capture at t=0, followed by first idle unchanged poll at t=60ms.
    expect(pollTimesMs).toEqual([0]);
    await vi.advanceTimersByTimeAsync(60);
    await flushMicrotasks();
    expect(pollTimesMs).toEqual([0, 60]);

    // Advance 3500ms of static idle screen: only 1 unchanged poll at +1500ms (0.286 req/s <= 0.5 req/s).
    await vi.advanceTimersByTimeAsync(3500);
    await flushMicrotasks();
    const pollsIn3500ms = pollTimesMs.filter((t) => t > 60 && t <= 3560);
    expect(pollsIn3500ms).toEqual([1560]);
    expect(pollsIn3500ms.length / 3.5).toBeLessThanOrEqual(0.5);

    // Advance further to observe 2nd step (+2500ms -> t=4060ms) and steady state (+3000ms -> t=7060ms, t=10060ms).
    await vi.advanceTimersByTimeAsync(6500);
    await flushMicrotasks();
    expect(pollTimesMs).toEqual([0, 60, 1560, 4060, 7060, 10060]);

    // Steady-state interval is 3000ms -> 0.333 req/s <= 0.5 req/s.
    const steadyIntervalMs = pollTimesMs[5]! - pollTimesMs[4]!;
    expect(steadyIntervalMs).toBe(3000);
    expect(1000 / steadyIntervalMs).toBeLessThanOrEqual(0.5);
  });
});
