import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const effectCleanups: Array<() => void> = [];

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: <T,>(initial: T) => ({ current: initial }),
    useEffect: (fn: () => void | (() => void)) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        effectCleanups.push(cleanup);
      }
    },
  };
});

import { resolveEffectiveDesktopZoom } from '../src/App';
import {
  OSMAT_WINDOW_ZOOM_EVENT,
  getActiveCssZoom,
  syncDesktopWindowZoom,
} from '../src/utils/tauriHostBridge';
import { useMobileGesturesAndViewport } from '../src/utils/useMobileGesturesAndViewport';
import type { OsmatProductStore } from '../src/types/product';

function createDomHarness(initialVvHeight = 844) {
  const winListeners = new Map<string, Set<EventListener>>();
  const vvListeners = new Map<string, Set<EventListener>>();
  const cssVars = new Map<string, string>();
  const dispatchedZoomEvents: Array<{ zoom?: number }> = [];
  let vvHeight = initialVvHeight;

  const style = {
    zoom: '',
    setProperty: vi.fn((name: string, value: string) => {
      cssVars.set(name, value);
    }),
    removeProperty: vi.fn((name: string) => {
      cssVars.delete(name);
    }),
    getPropertyValue: (name: string) => cssVars.get(name) ?? '',
  };

  const visualViewport = {
    get height() {
      return vvHeight;
    },
    set height(next: number) {
      vvHeight = next;
    },
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!vvListeners.has(type)) vvListeners.set(type, new Set());
      vvListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      vvListeners.get(type)?.delete(fn);
    }),
    dispatchEvent: (event: Event) => {
      for (const fn of [...(vvListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };

  const win: Record<string, unknown> = {
    innerWidth: 390,
    visualViewport,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      winListeners.get(type)?.delete(fn);
    }),
    dispatchEvent: vi.fn((event: Event) => {
      if (event.type === OSMAT_WINDOW_ZOOM_EVENT) {
        dispatchedZoomEvents.push((event as CustomEvent<{ zoom?: number }>).detail ?? {});
      }
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
      return true;
    }),
  };

  const doc = {
    documentElement: { style },
    body: {},
  };

  return { win, doc, style, cssVars, visualViewport, winListeners, vvListeners, dispatchedZoomEvents };
}

const dummyStore = {} as OsmatProductStore;

describe('CSS zoom viewport height (--vvh) and --osmat-css-zoom scaling', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;

  beforeEach(() => {
    effectCleanups.length = 0;
  });

  afterEach(() => {
    while (effectCleanups.length > 0) {
      effectCleanups.pop()?.();
    }
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it('publishes --osmat-css-zoom and dispatches OSMAT_WINDOW_ZOOM_EVENT on CSS zoom changes and resets', async () => {
    const { win, doc, style, cssVars, dispatchedZoomEvents } = createDomHarness();
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    await syncDesktopWindowZoom(1.25);
    expect(style.zoom).toBe('1.25');
    expect(cssVars.get('--osmat-css-zoom')).toBe('1.25');
    expect(getActiveCssZoom()).toBe(1.25);
    expect(dispatchedZoomEvents).toEqual([{ zoom: 1.25 }]);

    await syncDesktopWindowZoom(1);
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(getActiveCssZoom()).toBe(1);
    expect(dispatchedZoomEvents).toEqual([{ zoom: 1.25 }, { zoom: 1 }]);
  });

  it('clears style.zoom and --osmat-css-zoom when native Tauri osmat_window_set_zoom succeeds', async () => {
    const { win, doc, style, cssVars, dispatchedZoomEvents } = createDomHarness();
    style.zoom = '1.25';
    cssVars.set('--osmat-css-zoom', '1.25');
    const invoke = vi.fn(async (cmd: string) => cmd === 'osmat_window_set_zoom');
    win.__TAURI_INTERNALS__ = { invoke };
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    await syncDesktopWindowZoom(1.25);
    expect(invoke).toHaveBeenCalledWith('osmat_window_set_zoom', { factor: 1.25 });
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(dispatchedZoomEvents).toEqual([]);
  });

  it('divides --vvh by getActiveCssZoom at 100% and 125% and re-syncs on zoom and resize events', async () => {
    const { win, doc, style, cssVars, visualViewport, winListeners, vvListeners } = createDomHarness(844);
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    useMobileGesturesAndViewport(dummyStore, true);
    expect(cssVars.get('--vvh')).toBe('844px');

    // Syncing CSS zoom to 125% dispatches OSMAT_WINDOW_ZOOM_EVENT and updates --vvh
    await syncDesktopWindowZoom(1.25);
    expect(cssVars.get('--vvh')).toBe(`${Math.round(844 / 1.25)}px`);
    expect(cssVars.get('--vvh')).toBe('675px');

    // Window resize re-syncs --vvh using current visualViewport height and active zoom
    visualViewport.height = 560;
    (win.dispatchEvent as (e: Event) => boolean)(new Event('resize'));
    expect(cssVars.get('--vvh')).toBe(`${Math.round(560 / 1.25)}px`);

    // Invalid style.zoom falls back to 1
    style.zoom = 'invalid';
    visualViewport.height = 844;
    visualViewport.dispatchEvent(new Event('resize'));
    expect(cssVars.get('--vvh')).toBe('844px');

    // Cleanup removes all three listeners and clears --vvh
    while (effectCleanups.length > 0) {
      effectCleanups.pop()?.();
    }
    expect(vvListeners.get('resize')?.size ?? 0).toBe(0);
    expect(winListeners.get('resize')?.size ?? 0).toBe(0);
    expect(winListeners.get(OSMAT_WINDOW_ZOOM_EVENT)?.size ?? 0).toBe(0);
    expect(cssVars.has('--vvh')).toBe(false);
  });

  it('removes --vvh when isMobile is false', () => {
    const { win, doc, cssVars } = createDomHarness(844);
    cssVars.set('--vvh', '675px');
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    useMobileGesturesAndViewport(dummyStore, false);
    expect(cssVars.has('--vvh')).toBe(false);
  });

  it('keeps 110% desktop zoom on narrow or coarse-pointer Tauri and desktop hosts while resetting on Android and mobile browsers', async () => {
    const { win, doc } = createDomHarness(680);
    const invoke = vi.fn(async (cmd: string) => cmd === 'osmat_window_set_zoom');
    win.__TAURI_INTERNALS__ = { invoke };
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    // Tauri desktop host with isMobile === true (e.g. coarse-pointer <= 700px height at 110% zoom)
    const tauriZoom = resolveEffectiveDesktopZoom('windows', 'server-hub', true, 110);
    expect(tauriZoom).toBe(1.1);
    await syncDesktopWindowZoom(tauriZoom);
    expect(invoke).toHaveBeenCalledWith('osmat_window_set_zoom', { factor: 1.1 });

    // Non-Tauri desktop OS browser with narrow viewport still preserves desktop zoom
    delete win.__TAURI_INTERNALS__;
    expect(resolveEffectiveDesktopZoom('windows', 'server-hub', true, 110)).toBe(1.1);
    expect(resolveEffectiveDesktopZoom('linux', 'server-hub', true, 90)).toBe(0.9);

    // Android host and mobile browser still reset zoom to 1
    expect(resolveEffectiveDesktopZoom('android', 'android-standalone', false, 110)).toBe(1);
    expect(resolveEffectiveDesktopZoom('android', 'android-standalone', true, 110)).toBe(1);
    expect(resolveEffectiveDesktopZoom('browser', 'browser-local', true, 110)).toBe(1);
  });

  it('keeps previous native zoom without stacking CSS zoom when a subsequent native set_zoom fails', async () => {
    const { win, doc, style, cssVars, dispatchedZoomEvents } = createDomHarness();
    let nativeZoom = 1;
    let mode: 'succeed' | 'false' | 'throw' = 'succeed';
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== 'osmat_window_set_zoom') return false;
      if (mode === 'throw') throw new Error('webview busy');
      if (mode === 'false') return false;
      nativeZoom = Number(args?.factor ?? 1);
      return true;
    });
    win.__TAURI_INTERNALS__ = { invoke };
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    // 1. Native 110% succeeds
    await syncDesktopWindowZoom(1.1);
    expect(nativeZoom).toBe(1.1);
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(getActiveCssZoom()).toBe(1);
    expect(nativeZoom * getActiveCssZoom()).toBeCloseTo(1.1, 6);

    // 2. Subsequent 90% returns false: must not stack CSS 0.9 on top of native 1.1 (no 0.99 combined scale)
    mode = 'false';
    await syncDesktopWindowZoom(0.9);
    expect(nativeZoom).toBe(1.1);
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(getActiveCssZoom()).toBe(1);
    expect(nativeZoom * getActiveCssZoom()).toBeCloseTo(1.1, 6);
    expect(dispatchedZoomEvents).toEqual([]);

    // 3. Subsequent 90% throws: also keeps consistent native 1.1 state without misleading event
    mode = 'throw';
    await syncDesktopWindowZoom(0.9);
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(getActiveCssZoom()).toBe(1);
    expect(dispatchedZoomEvents).toEqual([]);

    // 4. After native resets to 100%, a later native 90% failure can safely fall back to CSS zoom 0.9
    mode = 'succeed';
    await syncDesktopWindowZoom(1);
    expect(nativeZoom).toBe(1);

    mode = 'false';
    await syncDesktopWindowZoom(0.9);
    expect(style.zoom).toBe('0.9');
    expect(cssVars.get('--osmat-css-zoom')).toBe('0.9');
    expect(getActiveCssZoom()).toBe(0.9);
    expect(nativeZoom * getActiveCssZoom()).toBeCloseTo(0.9, 6);
    expect(dispatchedZoomEvents).toEqual([{ zoom: 0.9 }]);
  });

  it('serializes rapid consecutive zoom updates per host and reads confirmed native zoom after await', async () => {
    const { win, doc, style, cssVars, dispatchedZoomEvents } = createDomHarness();
    let nativeZoom = 1;
    const startedFactors: number[] = [];
    const pending: Array<{ factor: number; resolve: (ok: boolean) => void }> = [];

    const invoke = vi.fn(
      (cmd: string, args?: Record<string, unknown>) =>
        new Promise<boolean>((resolve) => {
          if (cmd !== 'osmat_window_set_zoom') {
            resolve(false);
            return;
          }
          const factor = Number(args?.factor ?? 1);
          startedFactors.push(factor);
          pending.push({
            factor,
            resolve: (ok: boolean) => {
              if (ok) nativeZoom = factor;
              resolve(ok);
            },
          });
        }),
    );
    win.__TAURI_INTERNALS__ = { invoke };
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    // 1. From default 1x, fire A=1.1 and immediately fire B=0.9 before A settles.
    const reqA = syncDesktopWindowZoom(1.1);
    const reqB = syncDesktopWindowZoom(0.9);

    // B must wait for A to settle rather than racing concurrently against A.
    expect(startedFactors).toEqual([1.1]);
    expect(pending).toHaveLength(1);

    // A succeeds -> native becomes 1.1; then B starts and fails (returns false).
    pending.shift()!.resolve(true);
    await reqA;

    expect(startedFactors).toEqual([1.1, 0.9]);
    expect(pending).toHaveLength(1);
    pending.shift()!.resolve(false);
    await reqB;

    // B must read post-await confirmed native zoom (1.1), NOT stack CSS 0.9 (no 0.99),
    // and NOT dispatch a misleading zoom: 0.9 event.
    expect(nativeZoom).toBe(1.1);
    expect(style.zoom).toBe('');
    expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    expect(getActiveCssZoom()).toBe(1);
    expect(nativeZoom * getActiveCssZoom()).toBeCloseTo(1.1, 6);
    expect(dispatchedZoomEvents).toEqual([]);

    // 2. Rapid A=1.0 then B=0.9 both succeed in FIFO order without an earlier receipt overwriting B.
    const reqC = syncDesktopWindowZoom(1);
    const reqD = syncDesktopWindowZoom(0.9);
    await Promise.resolve();
    expect(startedFactors).toEqual([1.1, 0.9, 1]);

    pending.shift()!.resolve(true);
    await reqC;
    expect(startedFactors).toEqual([1.1, 0.9, 1, 0.9]);
    pending.shift()!.resolve(true);
    await reqD;

    expect(nativeZoom).toBe(0.9);
    expect(style.zoom).toBe('');
    expect(getActiveCssZoom()).toBe(1);
    expect(dispatchedZoomEvents).toEqual([]);
  });

  function installMockMutationObserver() {
    const original = (globalThis as { MutationObserver?: unknown }).MutationObserver;
    const observers: Array<{
      callback: MutationCallback;
      observe: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      connected: boolean;
    }> = [];

    class MockMutationObserver {
      callback: MutationCallback;
      connected = false;
      observe = vi.fn(() => { this.connected = true; });
      disconnect = vi.fn(() => { this.connected = false; });
      takeRecords = vi.fn(() => []);
      constructor(cb: MutationCallback) {
        this.callback = cb;
        observers.push(this);
      }
    }

    (globalThis as { MutationObserver?: unknown }).MutationObserver = MockMutationObserver;
    return {
      observers,
      notifyStyleMutation: () => {
        for (const obs of observers) {
          if (obs.connected) obs.callback([], obs as unknown as MutationObserver);
        }
      },
      restore: () => {
        if (original === undefined) delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
        else (globalThis as { MutationObserver?: unknown }).MutationObserver = original;
      },
    };
  }

  it('syncs --vvh and --osmat-css-zoom on external style.zoom mutations (1 -> 1.25 -> 1) without re-entrant loops and disconnects on unmount', () => {
    const mo = installMockMutationObserver();
    try {
      const { win, doc, style, cssVars } = createDomHarness(844);
      // Simulate a real browser MutationObserver firing whenever style properties are mutated
      style.setProperty.mockImplementation((name: string, value: string) => {
        cssVars.set(name, value);
        mo.notifyStyleMutation();
      });
      style.removeProperty.mockImplementation((name: string) => {
        cssVars.delete(name);
        mo.notifyStyleMutation();
      });

      (globalThis as { window?: unknown }).window = win;
      (globalThis as { document?: unknown }).document = doc;

      useMobileGesturesAndViewport(dummyStore, true);
      expect(mo.observers).toHaveLength(1);
      expect(mo.observers[0]!.observe).toHaveBeenCalledWith(doc.documentElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
      expect(cssVars.get('--vvh')).toBe('844px');
      expect(cssVars.has('--osmat-css-zoom')).toBe(false);
      expect(style.setProperty).toHaveBeenCalledTimes(1);

      // External zoom 1 -> 1.25 without dispatching OSMAT_WINDOW_ZOOM_EVENT
      style.setProperty.mockClear();
      style.removeProperty.mockClear();
      style.zoom = '1.25';
      mo.notifyStyleMutation();

      expect(cssVars.get('--vvh')).toBe('675px');
      expect(cssVars.get('--osmat-css-zoom')).toBe('1.25');
      // Only 1 write for --osmat-css-zoom and 1 write for --vvh (no re-entrant loop)
      expect(style.setProperty).toHaveBeenCalledTimes(2);
      expect(style.removeProperty).toHaveBeenCalledTimes(0);

      // Spurious duplicate style mutation at same zoom/height performs zero DOM writes
      mo.notifyStyleMutation();
      expect(style.setProperty).toHaveBeenCalledTimes(2);
      expect(style.removeProperty).toHaveBeenCalledTimes(0);

      // External zoom 1.25 -> 1 removes --osmat-css-zoom and restores --vvh
      style.setProperty.mockClear();
      style.removeProperty.mockClear();
      style.zoom = '1';
      mo.notifyStyleMutation();

      expect(cssVars.get('--vvh')).toBe('844px');
      expect(cssVars.has('--osmat-css-zoom')).toBe(false);
      expect(style.removeProperty).toHaveBeenCalledTimes(1);
      expect(style.setProperty).toHaveBeenCalledTimes(1);

      // Unmount disconnects observer and clears --vvh
      while (effectCleanups.length > 0) {
        effectCleanups.pop()?.();
      }
      expect(mo.observers[0]!.disconnect).toHaveBeenCalledTimes(1);
      expect(cssVars.has('--vvh')).toBe(false);

      // Mutations after unmount do nothing
      style.setProperty.mockClear();
      style.zoom = '1.25';
      mo.notifyStyleMutation();
      expect(style.setProperty).toHaveBeenCalledTimes(0);
      expect(cssVars.has('--vvh')).toBe(false);
      expect(cssVars.has('--osmat-css-zoom')).toBe(false);
    } finally {
      mo.restore();
    }
  });

  it('keeps --osmat-css-zoom in sync on desktop (isMobile = false) while keeping --vvh unset', () => {
    const mo = installMockMutationObserver();
    try {
      const { win, doc, style, cssVars } = createDomHarness(800);
      cssVars.set('--vvh', '675px');
      (globalThis as { window?: unknown }).window = win;
      (globalThis as { document?: unknown }).document = doc;

      useMobileGesturesAndViewport(dummyStore, false);
      expect(cssVars.has('--vvh')).toBe(false);

      style.zoom = '1.25';
      mo.notifyStyleMutation();
      expect(cssVars.get('--osmat-css-zoom')).toBe('1.25');
      expect(cssVars.has('--vvh')).toBe(false);

      while (effectCleanups.length > 0) {
        effectCleanups.pop()?.();
      }
      expect(mo.observers[0]!.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      mo.restore();
    }
  });
});
