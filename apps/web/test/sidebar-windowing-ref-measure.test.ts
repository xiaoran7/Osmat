/**
 * Regression tests for `useSidebarWindowing` ref measurement and RAF-coalesced
 * window/spacer recomputation when `ResizeObserver` reports the same height without scrolling.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  states: unknown[];
  refIdx: number;
  memoIdx: number;
  stateIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState];
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(effect, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (!prev || !deps || !prev.deps || !depsEqual(prev.deps, deps)) {
        effect();
        h.memos[idx] = { value: null, deps };
      }
    },
  };
});

import { computeSidebarWindowRange, useSidebarWindowing } from '../src/hooks/useSidebarWindowing';

function createHarness(): HookHarness {
  return { refs: [], memos: [], states: [], refIdx: 0, memoIdx: 0, stateIdx: 0 };
}

function runWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.stateIdx = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function installDomStubs() {
  const origRO = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const observers: Array<{ cb: ResizeObserverCallback }> = [];
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let rafScheduledCount = 0;

  globalThis.ResizeObserver = class StubResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      observers.push({ cb });
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafScheduledCount += 1;
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof cancelAnimationFrame;

  return {
    observers,
    getRafCount: () => rafScheduledCount,
    flushRaf: () => {
      const pending = [...rafQueue.values()];
      rafQueue.clear();
      for (const cb of pending) cb(16);
    },
    restore: () => {
      globalThis.ResizeObserver = origRO;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    },
  };
}

function makeRowEl(key: string, height: number): HTMLElement {
  return {
    dataset: { rowKey: key },
    getBoundingClientRect: () => ({ height }),
  } as unknown as HTMLElement;
}

describe('useSidebarWindowing ref measurement recomputation', () => {
  it('recomputes window range and spacers via coalesced RAF after initial ref write, same-value ResizeObserver, and remount without scrolling', () => {
    const stubs = installDomStubs();
    try {
      const itemKeys = Array.from({ length: 100 }, (_, i) => `k-${i}`);
      const scrollEl = {
        scrollTop: 0,
        clientHeight: 600,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLElement;
      const scrollContainerRef = { current: scrollEl };
      const hookHarness = createHarness();
      const renderHook = () => runWithHarness(hookHarness, () => useSidebarWindowing({ itemKeys, scrollContainerRef }));

      // Mount + settle viewportHeight effect
      renderHook();
      const initial = renderHook();
      expect(initial.endIndex).toBe(21);
      expect(initial.bottomSpacerHeight).toBe(3710);
      expect(stubs.getRafCount()).toBe(0);

      // 1. Initial ref write (44px estimate -> 300px actual) + default-height row (44px)
      const el0 = makeRowEl('k-0', 300);
      const el1 = makeRowEl('k-1', 44);
      initial.measureRowRef('k-0', el0);
      initial.measureRowRef('k-1', el1);
      expect(stubs.getRafCount()).toBe(1);

      // ResizeObserver reports the exact same 300px height -> skipped without extra RAF
      const rowObserver = stubs.observers[stubs.observers.length - 1]!;
      rowObserver.cb(
        [{ target: el0, contentRect: { height: 300 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(stubs.getRafCount()).toBe(1);

      // Flush RAF without scrolling -> window range and bottom spacer reflect measured 300px row
      stubs.flushRaf();
      const afterFirstMeasure = renderHook();
      expect(afterFirstMeasure.endIndex).toBe(16);
      expect(afterFirstMeasure.bottomSpacerHeight).toBe(3945);

      // 2. Remount overwrites cached height (300px -> 120px) + another row changes in same frame (44px -> 200px)
      const el0Remount = makeRowEl('k-0', 120);
      const el1Remount = makeRowEl('k-1', 200);
      afterFirstMeasure.measureRowRef('k-0', null);
      afterFirstMeasure.measureRowRef('k-0', el0Remount);
      afterFirstMeasure.measureRowRef('k-1', null);
      afterFirstMeasure.measureRowRef('k-1', el1Remount);
      expect(stubs.getRafCount()).toBe(2);

      // Same-value ResizeObserver on remounted element
      rowObserver.cb(
        [{ target: el0Remount, contentRect: { height: 120 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(stubs.getRafCount()).toBe(2);

      // Flush RAF without scrolling -> range matches measured heights
      stubs.flushRaf();
      const afterRemount = renderHook();
      const expected = computeSidebarWindowRange({
        itemKeys,
        heights: new Map([
          ['k-0', 120],
          ['k-1', 200],
        ]),
        scrollTop: 0,
        viewportHeight: 600,
      });
      expect(afterRemount.endIndex).toBe(expected.endIndex);
      expect(afterRemount.bottomSpacerHeight).toBe(expected.bottomSpacerHeight);
      expect(afterRemount.totalHeight).toBe(expected.totalHeight);
    } finally {
      stubs.restore();
    }
  });
});
