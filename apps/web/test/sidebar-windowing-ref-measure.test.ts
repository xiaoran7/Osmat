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

import { createElement, type ReactElement, type ReactNode } from 'react';
import {
  computeScrollAnchorAdjustment,
  computeSidebarWindowRange,
  useSidebarWindowing,
} from '../src/hooks/useSidebarWindowing';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';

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

  it('keeps off-viewport focused row pinned separately without degenerating to full-list mount on 1,000 rows', () => {
    const itemKeys = Array.from({ length: 1_000 }, (_, i) => `row-${i}`);

    // 1. Pinned first row (index 0) while scrolled to the bottom of 1,000 rows
    const bottomRange = computeSidebarWindowRange({
      itemKeys,
      heights: new Map(),
      scrollTop: 46_400,
      viewportHeight: 600,
      pinnedIndex: 0,
    });
    expect(bottomRange.windowed).toBe(true);
    expect(bottomRange.pinnedBeforeIndex).toBe(0);
    expect(bottomRange.pinnedBeforeSpacerHeight).toBe(0);
    expect(bottomRange.pinnedAfterIndex).toBe(-1);
    expect(bottomRange.pinnedAfterSpacerHeight).toBe(0);
    expect(bottomRange.startIndex).toBeGreaterThan(970);
    expect(bottomRange.endIndex).toBe(1_000);
    expect(bottomRange.endIndex - bottomRange.startIndex).toBeLessThan(35);
    expect(bottomRange.topSpacerHeight).toBeGreaterThan(40_000);
    expect(bottomRange.bottomSpacerHeight).toBe(0);
    // Exact height conservation: row 0 (44 + 3) + topSpacer + visible rows (21 * 47 - 3) === totalHeight
    const visibleHeight = (bottomRange.endIndex - bottomRange.startIndex) * 47 - 3;
    expect(47 + bottomRange.topSpacerHeight + visibleHeight).toBe(bottomRange.totalHeight);

    // 2. Pinned non-zero off-viewport row above (index 5) splits top spacer accurately
    const offsetPinnedRange = computeSidebarWindowRange({
      itemKeys,
      heights: new Map(),
      scrollTop: 46_400,
      viewportHeight: 600,
      pinnedIndex: 5,
    });
    expect(offsetPinnedRange.pinnedBeforeIndex).toBe(5);
    expect(offsetPinnedRange.pinnedBeforeSpacerHeight).toBe(5 * 47);
    expect(offsetPinnedRange.pinnedBeforeSpacerHeight + 47 + offsetPinnedRange.topSpacerHeight + visibleHeight).toBe(
      offsetPinnedRange.totalHeight,
    );

    // 3. Symmetric case: pinned last row (index 999) while scrolled to top
    const topRange = computeSidebarWindowRange({
      itemKeys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 600,
      pinnedIndex: 999,
    });
    expect(topRange.startIndex).toBe(0);
    expect(topRange.endIndex).toBeLessThan(35);
    expect(topRange.pinnedBeforeIndex).toBe(-1);
    expect(topRange.pinnedAfterIndex).toBe(999);
    expect(topRange.pinnedAfterSpacerHeight).toBe(0);
    expect(topRange.bottomSpacerHeight).toBeGreaterThan(40_000);

    // 4. End-to-end SidebarVirtualList: focus row-0, scroll to bottom of 1,000 rows, verify bounded mount & flat array identity
    const stubs = installDomStubs();
    try {
      const items = itemKeys.map((id) => ({ id }));
      let scrollListener: (() => void) | null = null;
      const scrollEl = {
        scrollTop: 0,
        clientHeight: 600,
        addEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === 'scroll') scrollListener = fn;
        }),
        removeEventListener: vi.fn(),
      } as unknown as HTMLElement;
      const scrollContainerRef = { current: scrollEl };
      const listHarness = createHarness();
      const renderList = () =>
        runWithHarness(listHarness, () =>
          SidebarVirtualList({
            items,
            getKey: (it) => it.id,
            renderItem: (it, key) => createElement('div', { key }, it.id),
            scrollContainerRef,
          }),
        ) as ReactElement<{ children?: ReactNode }>;

      // Initial mount at top + settle viewportHeight effect
      renderList();
      const topTree = renderList();
      const topChildren = topTree.props.children as ReactElement<{
        'data-row-key'?: string;
        'data-virtual-spacer'?: string;
        onFocusCapture?: () => void;
        onBlurCapture?: (e: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => void;
      }>[];
      expect(Array.isArray(topChildren)).toBe(true);

      const firstRowEl = topChildren.find((el) => el.props['data-row-key'] === 'row-0');
      expect(firstRowEl).toBeDefined();

      // Retain keyboard focus on row-0
      firstRowEl!.props.onFocusCapture?.();

      // Scroll via wheel to the bottom of the 1,000-row list
      (scrollEl as { scrollTop: number }).scrollTop = 46_400;
      expect(scrollListener).not.toBeNull();
      scrollListener!();
      stubs.flushRaf();

      const bottomTree = renderList();
      const bottomChildren = bottomTree.props.children as ReactElement<{
        'data-row-key'?: string;
        'data-virtual-spacer'?: string;
        onBlurCapture?: (e: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => void;
      }>[];
      expect(Array.isArray(bottomChildren)).toBe(true);

      const mountedRows = bottomChildren.filter((el) => Boolean(el.props['data-row-key']));
      const mountedKeys = mountedRows.map((el) => el.props['data-row-key']);

      // Bounded mount: ~1 pinned + ~21 visible rows, never degenerating to 1,000
      expect(mountedRows.length).toBeGreaterThan(10);
      expect(mountedRows.length).toBeLessThan(35);
      // Focused first row stays mounted at slot 0 with the exact same React key
      expect(mountedKeys[0]).toBe('row-0');
      expect(bottomChildren[0]?.key).toBe('row-0');
      // Bottom viewport rows are mounted while middle rows stay unmounted
      expect(mountedKeys).toContain('row-999');
      expect(mountedKeys).not.toContain('row-500');
      // Top spacer sits between pinned row-0 and the bottom viewport slice
      expect(bottomChildren[1]?.props['data-virtual-spacer']).toBe('top');

      // Blurring row-0 unmounts the off-viewport row cleanly
      bottomChildren[0]!.props.onBlurCapture?.({
        currentTarget: { contains: () => false } as unknown as HTMLElement,
        relatedTarget: null,
      });
      const afterBlurTree = renderList();
      const afterBlurChildren = afterBlurTree.props.children as ReactElement<{ 'data-row-key'?: string }>[];
      const afterBlurKeys = afterBlurChildren
        .filter((el) => Boolean(el.props['data-row-key']))
        .map((el) => el.props['data-row-key']);
      expect(afterBlurKeys).not.toContain('row-0');
      expect(afterBlurKeys).toContain('row-999');
      expect(afterBlurKeys.length).toBeLessThan(35);
    } finally {
      stubs.restore();
    }
  });

  it('does not jump scrollTop when expanding or collapsing the first partially visible row, while still compensating rows completely above scrollTop', () => {
    // 1. Direct contract checks for computeScrollAnchorAdjustment
    // Partially visible row straddling scrollTop (10px clipped at top, 34px visible): expanding below header keeps anchor at 210
    expect(computeScrollAnchorAdjustment(200, 210, 44, 164)).toBe(0);
    // Partially visible expanded row collapsing back to 44px: keeps anchor at 210
    expect(computeScrollAnchorAdjustment(200, 210, 164, 44)).toBe(0);
    // Boundary case: row whose previous bottom sits exactly at scrollTop (200 + 44 === 244) is completely above viewport
    expect(computeScrollAnchorAdjustment(200, 244, 44, 164)).toBe(120);
    // Strictly above viewport (200 + 44 < 300): full delta applied on expand and collapse
    expect(computeScrollAnchorAdjustment(200, 300, 44, 164)).toBe(120);
    expect(computeScrollAnchorAdjustment(200, 420, 164, 44)).toBe(-120);
    // Inside/below viewport: 0 adjustment
    expect(computeScrollAnchorAdjustment(210, 210, 44, 164)).toBe(0);

    // 2. End-to-end useSidebarWindowing ResizeObserver check:
    // 100 rows (default 44px + 3px gap = 47px stride).
    // Row 4 sits at rowTop = 4 * 47 = 188, rowBottom = 232.
    // With scrollTop = 198 (row 4 clipped by 10px at top, partially visible in viewport):
    // expanding row 4 from 44 -> 164 must keep scrollTop at 198 (not 318).
    // Expanding row 2 (rowTop = 94, rowBottom = 138 <= 198, completely above viewport) from 44 -> 164
    // must shift scrollTop by +120 to 318.
    const stubs = installDomStubs();
    try {
      const itemKeys = Array.from({ length: 100 }, (_, i) => `k-${i}`);
      const scrollEl = {
        scrollTop: 198,
        clientHeight: 600,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLElement;
      const scrollContainerRef = { current: scrollEl };
      const hookHarness = createHarness();
      const renderHook = () => runWithHarness(hookHarness, () => useSidebarWindowing({ itemKeys, scrollContainerRef }));

      renderHook();
      const settled = renderHook();
      const elRow4 = makeRowEl('k-4', 44);
      const elRow2 = makeRowEl('k-2', 44);
      settled.measureRowRef('k-4', elRow4);
      settled.measureRowRef('k-2', elRow2);

      const rowObserver = stubs.observers[stubs.observers.length - 1]!;

      // Expand partially visible row 4 (44 -> 164): scrollTop stays anchored at 198
      rowObserver.cb(
        [{ target: elRow4, contentRect: { height: 164 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollEl.scrollTop).toBe(198);

      // Collapse partially visible row 4 (164 -> 44): scrollTop still stays at 198
      rowObserver.cb(
        [{ target: elRow4, contentRect: { height: 44 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollEl.scrollTop).toBe(198);

      // Expand row 2 completely above scrollTop (44 -> 164): scrollTop shifts by +120 to 318
      rowObserver.cb(
        [{ target: elRow2, contentRect: { height: 164 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollEl.scrollTop).toBe(318);
    } finally {
      stubs.restore();
    }
  });
});
