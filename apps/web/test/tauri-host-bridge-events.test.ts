import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const effectCleanups: Array<() => void> = [];
const stateSetters: Array<(val: unknown) => void> = [];

vi.mock('react', () => ({
  useState: <T,>(initial: T) => {
    let value = initial;
    const setter = vi.fn((next: T | ((prev: T) => T)) => {
      value = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
    });
    stateSetters.push(setter as (val: unknown) => void);
    return [value, setter] as const;
  },
  useEffect: (fn: () => void | (() => void)) => {
    const cleanup = fn();
    if (typeof cleanup === 'function') {
      effectCleanups.push(cleanup);
    }
  },
}));

import {
  OSMAT_WINDOW_DPI_EVENT,
  OSMAT_WINDOW_MAXIMIZED_EVENT,
  OSMAT_WINDOW_ZOOM_EVENT,
  broadcastDesktopMaximized,
  handleDesktopDragMouseDown,
  resolveActiveCaptionPayload,
  useDesktopWindowMaximized,
  useTauriDesktopLifecycle,
} from '../src/utils/tauriHostBridge';

interface MockMediaQueryList {
  media: string;
  matches: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  trigger: () => void;
}

function createWindowHarness(initialDpr = 1) {
  const listeners = new Map<string, Set<EventListener>>();
  const mediaQueries: MockMediaQueryList[] = [];
  let rafId = 0;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let dpr = initialDpr;

  const invoke = vi.fn(async (cmd: string) => {
    if (cmd === 'osmat_window_is_maximized') return false;
    if (cmd === 'osmat_window_toggle_maximize') return true;
    return true;
  });

  const win = {
    __TAURI_INTERNALS__: { invoke },
    get devicePixelRatio() {
      return dpr;
    },
    set devicePixelRatio(next: number) {
      dpr = next;
    },
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatchEvent: (event: Event) => {
      for (const fn of [...(listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return true;
    },
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms) as unknown as number,
    clearTimeout: (id: number) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
      rafId += 1;
      rafQueue.set(rafId, cb);
      return rafId;
    }),
    cancelAnimationFrame: vi.fn((id: number) => {
      rafQueue.delete(id);
    }),
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
    matchMedia: vi.fn((query: string) => {
      const mqlListeners = new Set<() => void>();
      const mql: MockMediaQueryList = {
        media: query,
        matches: true,
        addEventListener: vi.fn((_type: string, fn: () => void) => {
          mqlListeners.add(fn);
        }),
        removeEventListener: vi.fn((_type: string, fn: () => void) => {
          mqlListeners.delete(fn);
        }),
        trigger: () => {
          for (const fn of [...mqlListeners]) fn();
        },
      };
      mediaQueries.push(mql);
      return mql;
    }),
  };

  const flushRaf = () => {
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of callbacks) cb(0);
  };

  return { win, invoke, listeners, mediaQueries, flushRaf };
}

function createCaptionDocumentHarness() {
  const button = {
    getBoundingClientRect: () => ({ x: 900, y: 8, width: 32, height: 32 }),
  };
  const topbar = {
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 1200, height: 52 }),
    querySelectorAll: () => [button],
  };
  const doc = {
    documentElement: { dataset: { theme: 'light' } as Record<string, string> },
    body: {},
    querySelector: (selector: string) => {
      if (selector === '.remote-main > header' || selector === '.topbar') return topbar;
      return null;
    },
  };
  return { doc, topbar };
}

describe('tauriHostBridge host DPI, zoom, and maximize events', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  const originalMutationObserver = (globalThis as { MutationObserver?: unknown }).MutationObserver;
  const originalElement = (globalThis as { Element?: unknown }).Element;

  beforeEach(() => {
    vi.useFakeTimers();
    effectCleanups.length = 0;
    stateSetters.length = 0;
    broadcastDesktopMaximized(false);
  });

  afterEach(() => {
    while (effectCleanups.length > 0) {
      effectCleanups.pop()?.();
    }
    broadcastDesktopMaximized(false);
    vi.useRealTimers();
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
    if (originalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    } else {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalResizeObserver;
    }
    if (originalMutationObserver === undefined) {
      delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
    } else {
      (globalThis as { MutationObserver?: unknown }).MutationObserver = originalMutationObserver;
    }
    if (originalElement === undefined) {
      delete (globalThis as { Element?: unknown }).Element;
    } else {
      (globalThis as { Element?: unknown }).Element = originalElement;
    }
  });

  it('broadcasts resolved maximize state on title-bar double-click', async () => {
    const { win, invoke } = createWindowHarness(1);
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { Element?: unknown }).Element = class MockElement {};

    useDesktopWindowMaximized(true);
    const setMaximized = stateSetters[0];
    await vi.advanceTimersByTimeAsync(0);

    invoke.mockImplementationOnce(async () => true);
    handleDesktopDragMouseDown({ button: 0, detail: 2, target: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(invoke).toHaveBeenCalledWith('osmat_window_toggle_maximize', {});
    expect(setMaximized).toHaveBeenCalledWith(true);

    invoke.mockImplementationOnce(async () => false);
    handleDesktopDragMouseDown({ button: 0, detail: 2, target: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(setMaximized).toHaveBeenCalledWith(false);
  });

  it('updates useDesktopWindowMaximized immediately on host event and keeps 120ms resize fallback', async () => {
    const { win, invoke, listeners } = createWindowHarness(1);
    (globalThis as { window?: unknown }).window = win;

    useDesktopWindowMaximized(true);
    const setMaximized = stateSetters[0];
    await vi.advanceTimersByTimeAsync(0);
    invoke.mockClear();

    // Host event updates immediately without waiting for 120ms resize timer
    win.dispatchEvent(new Event('resize'));
    win.dispatchEvent(
      new CustomEvent(OSMAT_WINDOW_MAXIMIZED_EVENT, { detail: { maximized: true } }),
    );
    expect(setMaximized).toHaveBeenCalledWith(true);

    // Pending resize timer was cancelled by the fresh host event
    await vi.advanceTimersByTimeAsync(150);
    expect(invoke).not.toHaveBeenCalledWith('osmat_window_is_maximized', {});

    // Fallback: resize without host event still polls after 120ms
    invoke.mockImplementationOnce(async () => false);
    win.dispatchEvent(new Event('resize'));
    await vi.advanceTimersByTimeAsync(120);
    expect(invoke).toHaveBeenCalledWith('osmat_window_is_maximized', {});
    expect(setMaximized).toHaveBeenCalledWith(false);

    // Cleanup removes host listener
    effectCleanups.pop()?.();
    expect(listeners.get(OSMAT_WINDOW_MAXIMIZED_EVENT)?.size ?? 0).toBe(0);
  });

  it('re-syncs caption hit rects on host DPI/zoom events and recursive DPR matchMedia changes even with unchanged CSS rects', () => {
    const { win, invoke, mediaQueries, flushRaf, listeners } = createWindowHarness(1);
    const { doc } = createCaptionDocumentHarness();
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as { MutationObserver?: unknown }).MutationObserver = class {
      observe() {}
      disconnect() {}
    };

    useTauriDesktopLifecycle('default');
    const captionCalls = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === 'osmat_update_caption_hit_rects');

    expect(captionCalls()).toHaveLength(1);
    expect(mediaQueries).toHaveLength(1);
    expect(mediaQueries[0].media).toBe('(resolution: 1dppx)');

    // Plain resize with unchanged CSS rects and unchanged DPR is deduplicated
    win.dispatchEvent(new Event('resize'));
    flushRaf();
    expect(captionCalls()).toHaveLength(1);

    // Host DPI event forces a fresh caption rect push even with identical CSS rects
    win.dispatchEvent(new CustomEvent(OSMAT_WINDOW_DPI_EVENT, { detail: { dpi: 144, scaleFactor: 1.5 } }));
    flushRaf();
    expect(captionCalls()).toHaveLength(2);

    // Host zoom event forces a fresh caption rect push even with identical CSS rects
    win.dispatchEvent(new CustomEvent(OSMAT_WINDOW_ZOOM_EVENT, { detail: { zoom: 1.15 } }));
    flushRaf();
    expect(captionCalls()).toHaveLength(3);

    // Recursive matchMedia DPR transition 1 -> 1.5 -> 2
    win.devicePixelRatio = 1.5;
    mediaQueries[0].trigger();
    flushRaf();
    expect(captionCalls()).toHaveLength(4);
    expect(mediaQueries).toHaveLength(2);
    expect(mediaQueries[1].media).toBe('(resolution: 1.5dppx)');

    win.devicePixelRatio = 2;
    mediaQueries[1].trigger();
    flushRaf();
    expect(captionCalls()).toHaveLength(5);
    expect(mediaQueries).toHaveLength(3);
    expect(mediaQueries[2].media).toBe('(resolution: 2dppx)');

    // Cleanup unbinds DPI, zoom, and active matchMedia listeners
    while (effectCleanups.length > 0) {
      effectCleanups.pop()?.();
    }
    expect(mediaQueries[2].removeEventListener).toHaveBeenCalledTimes(1);
    expect(listeners.get(OSMAT_WINDOW_DPI_EVENT)?.size ?? 0).toBe(0);
    expect(listeners.get(OSMAT_WINDOW_ZOOM_EVENT)?.size ?? 0).toBe(0);
  });

  it('re-syncs caption hit rects when .remote-drawer-backdrop toggles .open or mounts/unmounts', () => {
    const { win, invoke, flushRaf } = createWindowHarness(1);
    const { doc, topbar } = createCaptionDocumentHarness();
    let drawerBackdropOpen = false;
    doc.querySelector = (selector: string) => {
      if (selector === '.remote-main > header' || selector === '.topbar') return topbar;
      if (selector.includes('.remote-drawer-backdrop.open')) {
        return drawerBackdropOpen ? ({ nodeName: 'DIV' } as never) : null;
      }
      return null;
    };

    const observerCallbacks: Array<{ target: unknown; cb: MutationCallback }> = [];
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as { MutationObserver?: unknown }).MutationObserver = class {
      private readonly cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.cb = cb;
      }
      observe(target: unknown) {
        observerCallbacks.push({ target, cb: this.cb });
      }
      disconnect() {}
    };

    useTauriDesktopLifecycle('default');
    const bodyObs = observerCallbacks.find((entry) => entry.target === doc.body);
    expect(bodyObs).toBeDefined();

    const captionCalls = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === 'osmat_update_caption_hit_rects');

    expect(captionCalls()).toHaveLength(1);
    expect(captionCalls()[0]?.[1]).toEqual({
      topBarHeight: 52,
      rects: [{ x: 900, y: 8, width: 32, height: 32 }],
    });

    const backdropNode = {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      firstElementChild: null,
      classList: { contains: (cls: string) => cls === 'remote-drawer-backdrop' || (drawerBackdropOpen && cls === 'open') },
      querySelector: () => null,
    };

    // 1. Class toggle on persistent .remote-drawer-backdrop (OsmatRemoteSidebar)
    drawerBackdropOpen = true;
    bodyObs!.cb(
      [{ type: 'attributes', attributeName: 'class', target: backdropNode } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expect(captionCalls()).toHaveLength(2);
    expect(captionCalls()[1]?.[1]).toEqual({ topBarHeight: 0, rects: [] });

    drawerBackdropOpen = false;
    bodyObs!.cb(
      [{ type: 'attributes', attributeName: 'class', target: backdropNode } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expect(captionCalls()).toHaveLength(3);
    expect(captionCalls()[2]?.[1]).toEqual({
      topBarHeight: 52,
      rects: [{ x: 900, y: 8, width: 32, height: 32 }],
    });

    // 2. Dynamic mount/unmount of .remote-drawer-backdrop.open (OsmatContextSidebar)
    drawerBackdropOpen = true;
    bodyObs!.cb(
      [{
        type: 'childList',
        target: doc.body,
        addedNodes: [backdropNode],
        removedNodes: [],
      } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expect(captionCalls()).toHaveLength(4);
    expect(captionCalls()[3]?.[1]).toEqual({ topBarHeight: 0, rects: [] });

    drawerBackdropOpen = false;
    bodyObs!.cb(
      [{
        type: 'childList',
        target: doc.body,
        addedNodes: [],
        removedNodes: [backdropNode],
      } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expect(captionCalls()).toHaveLength(5);
    expect(captionCalls()[4]?.[1]).toEqual({
      topBarHeight: 52,
      rects: [{ x: 900, y: 8, width: 32, height: 32 }],
    });
  });

  it('suppresses caption payload for .ws-sheet-backdrop and .osmat-lazy-modal-backdrop and restores on removal', () => {
    const { win } = createWindowHarness(1);
    const { doc, topbar } = createCaptionDocumentHarness();
    const activeSelectors = new Set<string>();
    doc.querySelector = (selector: string) => {
      if (selector === '.remote-main > header' || selector === '.topbar') return topbar;
      const parts = selector.split(',').map((part) => part.trim());
      if (parts.some((part) => activeSelectors.has(part))) {
        return { nodeName: 'DIV' } as never;
      }
      return null;
    };

    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;

    const normalPayload = {
      barHeight: 52,
      interactiveRects: [{ x: 900, y: 8, width: 32, height: 32 }],
    };

    expect(resolveActiveCaptionPayload(topbar as unknown as HTMLElement)).toEqual(normalPayload);

    for (const overlaySelector of ['.ws-sheet-backdrop', '.osmat-lazy-modal-backdrop']) {
      activeSelectors.add(overlaySelector);
      expect(resolveActiveCaptionPayload(topbar as unknown as HTMLElement)).toEqual({
        barHeight: 0,
        interactiveRects: [],
      });

      activeSelectors.delete(overlaySelector);
      expect(resolveActiveCaptionPayload(topbar as unknown as HTMLElement)).toEqual(normalPayload);
    }

    // Non-suppressing backdrops and closed overlays must keep normal caption rects
    for (const ignored of ['.osmat-dynamic-backdrop', '.dovet-drop-overlay', 'dialog', '.remote-drawer-backdrop']) {
      activeSelectors.add(ignored);
    }
    expect(resolveActiveCaptionPayload(topbar as unknown as HTMLElement)).toEqual(normalPayload);
  });

  it('re-syncs caption hit rects via bodyObserver when .ws-sheet-backdrop or .osmat-lazy-modal-backdrop mounts and unmounts (direct and wrapped)', () => {
    const { win, invoke, flushRaf } = createWindowHarness(1);
    const { doc, topbar } = createCaptionDocumentHarness();
    const activeSelectors = new Set<string>();
    doc.querySelector = (selector: string) => {
      if (selector === '.remote-main > header' || selector === '.topbar') return topbar;
      const parts = selector.split(',').map((part) => part.trim());
      if (parts.some((part) => activeSelectors.has(part))) {
        return { nodeName: 'DIV' } as never;
      }
      return null;
    };

    const observerCallbacks: Array<{ target: unknown; cb: MutationCallback }> = [];
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as { MutationObserver?: unknown }).MutationObserver = class {
      private readonly cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.cb = cb;
      }
      observe(target: unknown) {
        observerCallbacks.push({ target, cb: this.cb });
      }
      disconnect() {}
    };

    useTauriDesktopLifecycle('default');
    const bodyObs = observerCallbacks.find((entry) => entry.target === doc.body);
    expect(bodyObs).toBeDefined();

    const captionCalls = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === 'osmat_update_caption_hit_rects');
    const normalRects = {
      topBarHeight: 52,
      rects: [{ x: 900, y: 8, width: 32, height: 32 }],
    };

    expect(captionCalls()).toHaveLength(1);
    expect(captionCalls()[0]?.[1]).toEqual(normalRects);

    const makeDirectNode = (cls: string) => ({
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      firstElementChild: null,
      classList: { contains: (name: string) => name === cls },
      querySelector: () => null,
    });

    const makeWrappedNode = (cls: string) => {
      const child = makeDirectNode(cls);
      return {
        nodeType: 1,
        nodeName: 'DIV',
        tagName: 'DIV',
        firstElementChild: child,
        classList: { contains: () => false },
        querySelector: (selector: string) =>
          selector.split(',').map((part) => part.trim()).includes(`.${cls}`) ? child : null,
      };
    };

    let expectedCount = 1;
    for (const cls of ['ws-sheet-backdrop', 'osmat-lazy-modal-backdrop']) {
      for (const node of [makeDirectNode(cls), makeWrappedNode(cls)]) {
        activeSelectors.add(`.${cls}`);
        bodyObs!.cb(
          [{
            type: 'childList',
            target: doc.body,
            addedNodes: [node],
            removedNodes: [],
          } as unknown as MutationRecord],
          {} as MutationObserver,
        );
        flushRaf();
        expectedCount += 1;
        expect(captionCalls()).toHaveLength(expectedCount);
        expect(captionCalls()[expectedCount - 1]?.[1]).toEqual({ topBarHeight: 0, rects: [] });

        activeSelectors.delete(`.${cls}`);
        bodyObs!.cb(
          [{
            type: 'childList',
            target: doc.body,
            addedNodes: [],
            removedNodes: [node],
          } as unknown as MutationRecord],
          {} as MutationObserver,
        );
        flushRaf();
        expectedCount += 1;
        expect(captionCalls()).toHaveLength(expectedCount);
        expect(captionCalls()[expectedCount - 1]?.[1]).toEqual(normalRects);
      }
    }

    // Preserve overlayActive guard when unmounting nested modal inside .remote-md-content / .ah-timeline-list
    const timelineTarget = {
      nodeType: 1,
      closest: (sel: string) => (sel.includes('.ah-timeline-list') ? {} : null),
    };
    const nestedModalWrapper = makeWrappedNode('osmat-lazy-modal-backdrop');
    activeSelectors.add('.osmat-lazy-modal-backdrop');
    bodyObs!.cb(
      [{
        type: 'childList',
        target: doc.body,
        addedNodes: [nestedModalWrapper],
        removedNodes: [],
      } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expectedCount += 1;
    expect(captionCalls()).toHaveLength(expectedCount);
    expect(captionCalls()[expectedCount - 1]?.[1]).toEqual({ topBarHeight: 0, rects: [] });

    activeSelectors.delete('.osmat-lazy-modal-backdrop');
    bodyObs!.cb(
      [{
        type: 'childList',
        target: timelineTarget,
        addedNodes: [],
        removedNodes: [nestedModalWrapper],
      } as unknown as MutationRecord],
      {} as MutationObserver,
    );
    flushRaf();
    expectedCount += 1;
    expect(captionCalls()).toHaveLength(expectedCount);
    expect(captionCalls()[expectedCount - 1]?.[1]).toEqual(normalRects);
  });
});
