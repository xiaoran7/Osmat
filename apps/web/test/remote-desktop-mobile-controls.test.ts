/**
 * Behavioral Regression Suite for reactive `mobileControls` in `RemoteDesktopStage`
 * and `useRemoteMobileControls` (`remote-desktop-mobile-controls.test.ts`):
 * - Desktop-to-mobile and mobile-to-desktop viewport transitions without tearing down an active session
 * - Preserving manual `quality` choice and reading live `mobileControlsRef.current` in JPEG capture
 * - Resetting open mobile `panel` to `null` when leaving mobile controls so back handler is not intercepted
 * - Reactive `(pointer: coarse)` matchMedia updates and safe SSR / minimal stub handling
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, resetHooks, streamMock, backHandlers } = vi.hoisted(() => {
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
  const streamMock = {
    runCount: 0,
    runImpl: null as null | ((opts: { onReady: () => void; signal: AbortSignal }) => Promise<{ kind: 'unsupported' | 'closed' | 'failed'; reason?: string }>),
  };
  const backHandlers: Array<() => void> = [];
  return {
    hookState,
    streamMock,
    backHandlers,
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
      streamMock.runCount = 0;
      streamMock.runImpl = null;
      backHandlers.length = 0;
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
  registerOverlayBackHandler: (fn: () => void) => {
    backHandlers.push(fn);
    return () => {
      const idx = backHandlers.lastIndexOf(fn);
      if (idx >= 0) backHandlers.splice(idx, 1);
    };
  },
}));
vi.mock('../src/lib/remoteDesktopStream', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopStream')>('../src/lib/remoteDesktopStream');
  class MockDesktopStream {
    constructor(private readonly opts: { onReady: () => void; signal: AbortSignal }) {}
    run() {
      streamMock.runCount += 1;
      return streamMock.runImpl
        ? streamMock.runImpl(this.opts)
        : Promise.resolve({ kind: 'unsupported' as const, reason: 'h264_decoder_unavailable' });
    }
    cancelInputs() {}
    updateConfig() {}
    sendInput() { return Promise.resolve(false); }
  }
  return { ...actual, DesktopStream: MockDesktopStream };
});

import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopMobileDock, RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import { useRemoteMobileControls } from '../src/components/useRemoteLandscape';

function findElement(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElement(item, type);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === type) return el;
  return findElement(el.props?.children as ReactNode, type);
}

function flushEffects() {
  const pending = hookState.pendingEffects.splice(0);
  for (const eff of pending) {
    hookState.effects[eff.idx]!.cleanup = eff.fn();
  }
}

async function flushMicrotasks(turns = 20) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function renderStage(isMobile: boolean, onClose = () => {}) {
  hookState.sIdx = 0;
  hookState.rIdx = 0;
  hookState.cIdx = 0;
  hookState.eIdx = 0;
  const tree = RemoteDesktopStage({
    target: {
      deviceKey: 'runner-resize-1',
      deviceName: 'Studio PC',
      runnerId: 'runner-resize-1',
      online: true,
      runningTaskCount: 0,
    },
    isMobile,
    isEn: true,
    onClose,
    onToast: () => {},
  });
  flushEffects();
  return tree;
}

describe('RemoteDesktopStage reactive mobileControls', () => {
  beforeEach(() => {
    resetHooks();
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
      location: new URL('http://localhost/'),
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      fullscreenElement: null,
    });
    vi.stubGlobal('screen', { orientation: undefined });
  });

  afterEach(() => {
    resetHooks();
    vi.unstubAllGlobals();
  });

  it('switches desktop <-> mobile controls without tearing down an active H.264 stream or overwriting quality', async () => {
    let screenInfoCalls = 0;
    let streamAborted = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.action === 'screen_info') {
        screenInfoCalls += 1;
        return new Response(JSON.stringify({ ok: true, width: 1920, height: 1080 }), { status: 200 });
      }
      if (body.action === 'list_windows') {
        return new Response(JSON.stringify({ ok: true, windows: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    streamMock.runImpl = ({ onReady, signal }) => new Promise((resolve) => {
      onReady();
      signal.addEventListener('abort', () => {
        streamAborted = true;
        resolve({ kind: 'closed' });
      }, { once: true });
    });

    // Mount on desktop (1440x900)
    renderStage(false);
    await flushMicrotasks();
    let tree = renderStage(false);
    let topbar = findElement(tree, RemoteDesktopTopbar);
    expect(topbar?.props.isMobile).toBe(false);
    expect(topbar?.props.quality).toBe('hd');
    expect(findElement(tree, RemoteDesktopMobileDock)).toBeNull();
    expect(screenInfoCalls).toBe(1);
    expect(streamMock.runCount).toBe(1);

    // Resize to mobile (390x844): switches controls, keeps active stream and user quality
    tree = renderStage(true);
    topbar = findElement(tree, RemoteDesktopTopbar);
    expect(topbar?.props.isMobile).toBe(true);
    expect(topbar?.props.quality).toBe('hd');
    expect(findElement(tree, RemoteDesktopMobileDock)).not.toBeNull();
    expect(streamAborted).toBe(false);
    expect(screenInfoCalls).toBe(1);
    expect(streamMock.runCount).toBe(1);

    // Resize back to desktop (1440x900): unmounts mobile dock, restores desktop topbar, stream still alive
    tree = renderStage(false);
    topbar = findElement(tree, RemoteDesktopTopbar);
    expect(topbar?.props.isMobile).toBe(false);
    expect(topbar?.props.quality).toBe('hd');
    expect(findElement(tree, RemoteDesktopMobileDock)).toBeNull();
    expect(streamAborted).toBe(false);
    expect(screenInfoCalls).toBe(1);
    expect(streamMock.runCount).toBe(1);
  });

  it('resets open mobile panel when leaving mobileControls so back handler closes stage directly', async () => {
    const onClose = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.action === 'screen_info') {
        return new Response(JSON.stringify({ ok: true, width: 1920, height: 1080 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, windows: [] }), { status: 200 });
    }));
    streamMock.runImpl = ({ onReady, signal }) => new Promise((resolve) => {
      onReady();
      signal.addEventListener('abort', () => resolve({ kind: 'closed' }), { once: true });
    });

    // Mount on mobile and open the keys panel
    renderStage(true, onClose);
    await flushMicrotasks();
    let tree = renderStage(true, onClose);
    const dock = findElement(tree, RemoteDesktopMobileDock);
    expect(dock).not.toBeNull();
    (dock!.props.onPanel as (next: 'keys' | 'mouse') => void)('keys');

    tree = renderStage(true, onClose);
    expect(findElement(tree, RemoteDesktopMobileDock)?.props.panel).toBe('keys');

    // Expand to desktop: mobileControls becomes false and panel resets to null
    tree = renderStage(false, onClose);
    tree = renderStage(false, onClose);
    expect(findElement(tree, RemoteDesktopMobileDock)).toBeNull();

    // Invoking the registered back handler closes the stage instead of being swallowed by hidden panel
    expect(backHandlers.length).toBeGreaterThan(0);
    backHandlers[backHandlers.length - 1]!();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reads updated mobileControlsRef.current in the JPEG capture loop without restarting session', async () => {
    vi.useFakeTimers();
    try {
      const captureWidths: number[] = [];
      let releaseCapture!: () => void;
      let captureCount = 0;

      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.action === 'screen_info') {
          return new Response(JSON.stringify({ ok: true, width: 1920, height: 1080 }), { status: 200 });
        }
        if (body.action === 'list_windows') {
          return new Response(JSON.stringify({ ok: true, windows: [] }), { status: 200 });
        }
        if (body.action === 'capture') {
          captureCount += 1;
          if (typeof body.max_width === 'number') captureWidths.push(body.max_width);
          if (captureCount === 1) {
            await new Promise<void>((r) => { releaseCapture = r; });
            return new Response(JSON.stringify({ ok: true, width: 1920, height: 1080, unchanged: true, hash: 'h1' }), { status: 200 });
          }
          return new Promise<Response>(() => {});
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }));

      // Mount on mobile -> initial quality is 'smooth', first JPEG capture uses mobile maxWidth 840
      renderStage(true);
      await flushMicrotasks();
      expect(captureWidths).toEqual([840]);

      // Resize to desktop while first capture is in flight, then complete it and advance capture delay
      renderStage(false);
      releaseCapture();
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2_000);
      await flushMicrotasks();

      // Next capture iteration uses desktop smooth maxWidth 1024 without restarting DesktopStream
      expect(streamMock.runCount).toBe(1);
      expect(captureWidths).toEqual([840, 1024]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks (pointer: coarse) matchMedia change events and tolerates SSR and minimal matchMedia stubs', () => {
    let matches = false;
    let listener: (() => void) | null = null;
    const removeSpy = vi.fn();
    vi.stubGlobal('window', {
      matchMedia: () => ({
        get matches() { return matches; },
        addEventListener: (_type: string, cb: () => void) => { listener = cb; },
        removeEventListener: removeSpy,
      }),
    });

    const evalHook = (isMobile: boolean) => {
      hookState.sIdx = 0;
      hookState.rIdx = 0;
      hookState.cIdx = 0;
      hookState.eIdx = 0;
      const result = useRemoteMobileControls(isMobile);
      flushEffects();
      return result;
    };

    expect(evalHook(false)).toBe(false);
    matches = true;
    listener?.();
    expect(evalHook(false)).toBe(true);
    matches = false;
    listener?.();
    expect(evalHook(false)).toBe(false);
    resetHooks();
    expect(removeSpy).toHaveBeenCalledTimes(1);

    // Minimal matchMedia stub without addEventListener/removeEventListener
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    expect(() => evalHook(false)).not.toThrow();
    expect(evalHook(true)).toBe(true);
    resetHooks();

    // SSR (window undefined)
    vi.stubGlobal('window', undefined);
    expect(() => evalHook(false)).not.toThrow();
    expect(evalHook(true)).toBe(true);
  });
});
