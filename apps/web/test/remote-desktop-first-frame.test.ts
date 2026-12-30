/**
 * Regression tests for JPEG remote desktop first-frame gating & retry backoff.
 * Covers pure helpers and live RemoteDesktopStage component transitions for:
 * - initial `unchanged: true`, empty `jpegBase64`, and corrupt JPEG bytes (stays on status card, fails after maxErrs=2)
 * - recovery when capture #2 returns a valid JPEG frame
 * - stale epoch/unmount guards and post-open `unchanged: true` idle backoff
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

const { createHookInstance, setActiveInstance, mockFetchScreenInfo, mockFetchWindows, mockCaptureFrame } = vi.hoisted(() => {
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
      (globalThis as unknown as { __rdFirstFrameHookInst?: HookInstance | null }).__rdFirstFrameHookInst = inst;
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
    const inst = (globalThis as unknown as { __rdFirstFrameHookInst?: HookInstance | null }).__rdFirstFrameHookInst;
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
  return { ...actual, DesktopStream: UnsupportedDesktopStream };
});

import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopCanvasSurface } from '../src/components/RemoteDesktopCanvasSurface';
import { RemoteDesktopStatusCard } from '../src/components/RemoteDesktopStageChrome';
import {
  classifyInitialJpegFrame,
  computeCaptureErrorBackoffMs,
  computeCaptureLoopDelay,
  evaluateCaptureFailure,
  prepareInitialJpegFrame,
  verifyJpegBase64,
  waitAbortable,
} from '../src/lib/remoteDesktopInput';

function renderWithHooks<T>(inst: HookInstance, renderFn: () => T): T {
  setActiveInstance(inst);
  const result = renderFn();
  const effects = inst.pendingEffects.slice();
  inst.pendingEffects = [];
  for (const run of effects) run();
  return result;
}

function unmountHooks(inst: HookInstance) {
  for (const eff of inst.effects) eff?.cleanup?.();
  inst.effects.length = 0;
}

function findElementByType(node: ReactNode, targetType: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByType(child, targetType);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === targetType) return el;
  if (el.props && 'children' in el.props) return findElementByType(el.props.children as ReactNode, targetType);
  return null;
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function createFakeCanvas() {
  const drawn: unknown[] = [];
  const ratioProps: Record<string, string> = {};
  const canvas = {
    width: 0,
    height: 0,
    parentElement: { style: { setProperty: (k: string, v: string) => { ratioProps[k] = v; } } },
    getContext: () => ({ drawImage: (source: unknown) => { drawn.push(source); } }),
  } as unknown as HTMLCanvasElement;
  return { canvas, drawn, ratioProps };
}

describe('JPEG remote desktop first-frame gate (pure helpers)', () => {
  it('rejects unchanged or empty initial frames and enforces pre-open maxErrs=2 vs post-open maxErrs=6', async () => {
    expect(classifyInitialJpegFrame({ unchanged: true, jpegBase64: '' })).toEqual({ valid: false, jpegBase64: '' });
    expect(classifyInitialJpegFrame({ unchanged: true, jpegBase64: btoa('jpeg') })).toEqual({ valid: false, jpegBase64: '' });
    expect(classifyInitialJpegFrame({ unchanged: false, jpegBase64: '   ' })).toEqual({ valid: false, jpegBase64: '' });
    expect(classifyInitialJpegFrame({ unchanged: false, jpegBase64: btoa('ok') })).toEqual({ valid: true, jpegBase64: btoa('ok') });

    expect(computeCaptureErrorBackoffMs(1, 0)).toBe(250);
    expect(computeCaptureErrorBackoffMs(1, 1)).toBe(500);
    expect(computeCaptureErrorBackoffMs(5, 1)).toBe(4000);

    expect(evaluateCaptureFailure(0, false, 0.5)).toEqual({ nextErrors: 1, exhausted: false, waitMs: 375 });
    expect(evaluateCaptureFailure(1, false, 0.5)).toEqual({ nextErrors: 2, exhausted: true, waitMs: 0 });
    expect(evaluateCaptureFailure(4, true, 0)).toEqual({ nextErrors: 5, exhausted: false, waitMs: 2000 });
    expect(evaluateCaptureFailure(5, true, 0)).toEqual({ nextErrors: 6, exhausted: true, waitMs: 0 });

    const ctrl = new AbortController();
    const pending = waitAbortable(30_000, ctrl.signal);
    ctrl.abort();
    await pending;
  });

  it('rejects corrupt, 0x0, and stale-epoch initial decodes while keeping post-open idle backoff intact', async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    let closedCount = 0;
    try {
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((r) => { releaseSlow = r; });
      globalThis.createImageBitmap = (async (blob: Blob) => {
        const text = await blob.text();
        if (text === 'corrupt') throw new Error('corrupt_jpeg');
        if (text === 'zero') return { width: 0, height: 0, close: () => { closedCount += 1; } } as unknown as ImageBitmap;
        if (text === 'slow') await slowGate;
        return { width: 1280, height: 720, close: () => { closedCount += 1; } } as unknown as ImageBitmap;
      }) as typeof createImageBitmap;

      const { canvas, drawn } = createFakeCanvas();
      const hashes: string[] = [];
      expect(await prepareInitialJpegFrame({ unchanged: false, jpegBase64: btoa('corrupt'), hash: 'bad' }, canvas, () => true, (h) => hashes.push(h)))
        .toEqual({ ready: false, didDraw: false, decodeFailed: true, buffered: false, jpegBase64: '' });
      await expect(verifyJpegBase64(btoa('zero'))).resolves.toBe(false);

      let current = true;
      const stalePromise = prepareInitialJpegFrame({ unchanged: false, jpegBase64: btoa('slow'), hash: 'h-stale' }, null, () => current, (h) => hashes.push(h));
      current = false;
      releaseSlow();
      expect(await stalePromise).toEqual({ ready: false, didDraw: false, decodeFailed: false, buffered: false, jpegBase64: '' });
      expect(closedCount).toBe(2);
      expect(drawn).toHaveLength(0);
      expect(hashes).toHaveLength(0);

      expect(computeCaptureLoopDelay(true, false, 40, 0, false)).toEqual({ nextIdleStreak: 1, delayMs: 1500 });
      expect(computeCaptureLoopDelay(true, false, 40, 1, false)).toEqual({ nextIdleStreak: 2, delayMs: 2500 });
      expect(computeCaptureLoopDelay(true, false, 40, 2, false)).toEqual({ nextIdleStreak: 3, delayMs: 3000 });
    } finally {
      globalThis.createImageBitmap = origCreateImageBitmap;
    }
  });
});

describe('RemoteDesktopStage JPEG first-frame gating & recovery', () => {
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
    globalThis.createImageBitmap = (async (blob: Blob) => {
      const text = await blob.text();
      if (text === 'corrupt') throw new Error('corrupt_jpeg');
      return { width: 1280, height: 720, close: () => {} } as unknown as ImageBitmap;
    }) as typeof createImageBitmap;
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

  function mountStage(isEn = false) {
    const target = { deviceKey: 'dev-1', deviceName: 'Lab PC', runnerId: 'runner-1', online: true, runningTaskCount: 0 };
    const render = () => renderWithHooks(inst, () => RemoteDesktopStage({ target, isMobile: false, isEn, onClose: () => {}, onToast: () => {} }));
    render();
    return { render };
  }

  for (const [label, badFrame] of [
    ['initial unchanged: true', { ok: true, data: { unchanged: true, jpegBase64: '', hash: 'h0', width: 1280, height: 720 } }],
    ['initial empty data_b64', { ok: true, data: { unchanged: false, jpegBase64: '', hash: 'h1', width: 1280, height: 720 } }],
    ['initial corrupt JPEG bytes', { ok: true, data: { unchanged: false, jpegBase64: btoa('corrupt'), hash: 'h2', width: 1280, height: 720 } }],
  ] as const) {
    it(`keeps status card visible and surfaces error after maxErrs=2 on ${label}`, async () => {
      mockCaptureFrame.mockResolvedValue(badFrame);
      const { render } = mountStage(false);
      await flushMicrotasks();

      // After attempt #1: still connecting on status card, canvas not mounted.
      let tree = render();
      expect(mockCaptureFrame).toHaveBeenCalledTimes(1);
      expect(findElementByType(tree, RemoteDesktopCanvasSurface)).toBeNull();
      const card1 = findElementByType(tree, RemoteDesktopStatusCard);
      expect(card1).not.toBeNull();
      expect(card1!.props.connecting).toBe(true);
      expect(card1!.props.errorText).toBe('');

      // Advance past retry backoff (<= 500ms) -> attempt #2 exhausts maxErrs=2 and stops polling.
      await vi.advanceTimersByTimeAsync(600);
      await flushMicrotasks();
      tree = render();
      expect(mockCaptureFrame).toHaveBeenCalledTimes(2);
      expect(findElementByType(tree, RemoteDesktopCanvasSurface)).toBeNull();
      const card2 = findElementByType(tree, RemoteDesktopStatusCard);
      expect(card2).not.toBeNull();
      expect(card2!.props.connecting).toBe(false);
      expect(card2!.props.errorText).toBe('无法获取首帧桌面画面');

      // Polling has stopped: advancing time triggers no further captures.
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks();
      expect(mockCaptureFrame).toHaveBeenCalledTimes(2);
    });
  }

  it('recovers cleanly when capture #1 returns unchanged: true and capture #2 returns a valid JPEG frame', async () => {
    mockCaptureFrame
      .mockResolvedValueOnce({ ok: true, data: { unchanged: true, jpegBase64: '', hash: 'stale', width: 1280, height: 720 } })
      .mockResolvedValueOnce({ ok: true, data: { unchanged: false, jpegBase64: btoa('valid-jpeg'), hash: 'h-valid', width: 1280, height: 720 } })
      .mockImplementation(() => new Promise(() => {}));

    const { render } = mountStage(true);
    await flushMicrotasks();

    // Still on status card after capture #1.
    let tree = render();
    expect(findElementByType(tree, RemoteDesktopStatusCard)).not.toBeNull();
    expect(findElementByType(tree, RemoteDesktopCanvasSurface)).toBeNull();

    // Retry fires without stale lastHash and connects cleanly on valid capture #2 (then resumes normal polling).
    await vi.advanceTimersByTimeAsync(600);
    await flushMicrotasks();
    tree = render();
    expect(mockCaptureFrame.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockCaptureFrame.mock.calls[1]![1]?.lastHash).toBeUndefined();
    expect(findElementByType(tree, RemoteDesktopStatusCard)).toBeNull();
    expect(findElementByType(tree, RemoteDesktopCanvasSurface)).not.toBeNull();
  });
});
