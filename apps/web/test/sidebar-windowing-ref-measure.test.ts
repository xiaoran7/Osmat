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
    useDeferredValue<T>(value: T): T {
      const h = harnessBox.current;
      if (!h) return actual.useDeferredValue(value);
      return value;
    },
  };
});

import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersistentChatSession } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import {
  computeScrollAnchorAdjustment,
  computeSidebarWindowRange,
  SIDEBAR_WINDOW_THRESHOLD,
  useSidebarWindowing,
} from '../src/hooks/useSidebarWindowing';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import type { SidebarAgentHubSlice, SidebarProductSlice } from '../src/state/sidebarStoreSlice';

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
  const observers: Array<{ cb: ResizeObserverCallback; observed: Element[] }> = [];
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let rafScheduledCount = 0;

  globalThis.ResizeObserver = class StubResizeObserver {
    private readonly record: { cb: ResizeObserverCallback; observed: Element[] };
    constructor(cb: ResizeObserverCallback) {
      this.record = { cb, observed: [] };
      observers.push(this.record);
    }
    observe(el: Element) {
      this.record.observed.push(el);
    }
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
      const getKey = (item: { id: string }) => item.id;
      const renderItem = (item: { id: string }, key: string) => createElement('div', { key }, item.id);
      const renderList = () =>
        runWithHarness(listHarness, () =>
          SidebarVirtualList({
            items,
            getKey,
            renderItem,
            scrollContainerRef,
          }),
        ) as ReactElement<{ children?: ReactNode }>;

      // Initial mount at top + settle viewportHeight effect
      renderList();
      const topTree = renderList();
      scrollEl.scrollTop = 1;
      scrollListener!();
      stubs.flushRaf();
      expect(renderList()).toBe(topTree);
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
      rowObserver.cb([
        { target: elRow2, contentRect: { height: 64 } },
        { target: elRow4, contentRect: { height: 144 } },
      ] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
      expect(scrollEl.scrollTop).toBe(218);
      stubs.flushRaf();
      renderHook();
      rowObserver.cb([
        { target: elRow4, contentRect: { height: 44 } },
        { target: elRow2, contentRect: { height: 44 } },
      ] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
      expect(scrollEl.scrollTop).toBe(198);
    } finally {
      stubs.restore();
    }
  });

  it('keeps uniform row wrappers, zero row unmounts, focusedKey tracking, and rename state across 48->49->48 transitions', () => {
    const stubs = installDomStubs();
    try {
      const scrollEl = {
        scrollTop: 0,
        clientHeight: 600,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLElement;
      const scrollContainerRef = { current: scrollEl };
      const listHarness = createHarness();

      type RowEl = ReactElement<{
        className?: string;
        'data-row-key'?: string;
        'data-virtual-spacer'?: string;
        ref?: unknown;
        onFocusCapture?: () => void;
        children?: ReactElement<{ isRenaming?: boolean; draftTitle?: string }>;
      }>;

      const makeItems = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `row-${i}` }));
      const renderList = (items: Array<{ id: string }>, renamingKey: string | null) =>
        runWithHarness(listHarness, () =>
          SidebarVirtualList({
            items,
            getKey: (it) => it.id,
            renderItem: (it, key) =>
              createElement('article', {
                key,
                isRenaming: renamingKey === key,
                draftTitle: renamingKey === key ? 'Draft rename' : undefined,
              }),
            scrollContainerRef,
          }),
        ) as ReactElement<{ children?: RowEl[] }>;

      const getChildren = (tree: ReactElement<{ children?: RowEl[] }>) =>
        (Array.isArray(tree.props.children) ? tree.props.children : []) as RowEl[];

      const countWrapperRemounts = (prev: RowEl[], next: RowEl[]): number => {
        const prevByKey = new Map<string, RowEl>();
        for (const el of prev) {
          if (el.key != null) prevByKey.set(String(el.key), el);
        }
        let remounts = 0;
        for (const el of next) {
          if (el.key == null) continue;
          const before = prevByKey.get(String(el.key));
          if (!before) continue;
          if (before.type !== el.type || before.props.className !== el.props.className) {
            remounts += 1;
          }
        }
        return remounts;
      };

      // 1. Mount at exactly threshold (48 items): uniform div.ah-sb-virtual-row wrappers, zero spacers
      const items48 = makeItems(SIDEBAR_WINDOW_THRESHOLD);
      const tree48 = renderList(items48, 'row-0');
      const children48 = getChildren(tree48);
      expect(children48).toHaveLength(SIDEBAR_WINDOW_THRESHOLD);
      expect(children48.every((el) => el.type === 'div' && el.props.className === 'ah-sb-virtual-row')).toBe(true);
      expect(children48.some((el) => Boolean(el.props['data-virtual-spacer']))).toBe(false);

      // Focus the last row (row-47) while still at 48 items (non-windowed)
      const row47At48 = children48.find((el) => el.props['data-row-key'] === 'row-47');
      expect(row47At48).toBeDefined();
      const row0RefAt48 = children48[0]?.props.ref;
      const row47RefAt48 = row47At48!.props.ref;
      row47At48!.props.onFocusCapture?.();

      // 2. Cross threshold 48 -> 49 items: zero remounts for kept rows, focused row-47 pinned, row-0 rename intact
      const items49 = makeItems(SIDEBAR_WINDOW_THRESHOLD + 1);
      renderList(items49, 'row-0');
      const tree49 = renderList(items49, 'row-0');
      const children49 = getChildren(tree49);
      const rows49 = children49.filter((el) => Boolean(el.props['data-row-key']));
      expect(countWrapperRemounts(children48, rows49)).toBe(0);
      expect(rows49.every((el) => el.type === 'div' && el.props.className === 'ah-sb-virtual-row')).toBe(true);
      // row-47 was focused before crossing 48 -> 49, so it stays pinned and keeps its exact wrapper key & ref
      const row47At49 = rows49.find((el) => el.props['data-row-key'] === 'row-47');
      expect(row47At49).toBeDefined();
      expect(row47At49!.key).toBe('row-47');
      expect(Object.is(row47At49!.props.ref, row47RefAt48)).toBe(true);
      // row-0 keeps its wrapper key, ref, and rename state
      const row0At49 = rows49.find((el) => el.props['data-row-key'] === 'row-0');
      expect(row0At49?.key).toBe('row-0');
      expect(Object.is(row0At49?.props.ref, row0RefAt48)).toBe(true);
      expect(row0At49?.props.children?.props.isRenaming).toBe(true);
      expect(row0At49?.props.children?.props.draftTitle).toBe('Draft rename');

      // 3. Cross back 49 -> 48 items: zero remounts, zero spacers, row-0 rename & row-47 ref still intact
      const treeBack48 = renderList(items48, 'row-0');
      const childrenBack48 = getChildren(treeBack48);
      expect(childrenBack48).toHaveLength(SIDEBAR_WINDOW_THRESHOLD);
      expect(childrenBack48.some((el) => Boolean(el.props['data-virtual-spacer']))).toBe(false);
      expect(countWrapperRemounts(rows49, childrenBack48)).toBe(0);
      expect(Object.is(childrenBack48[0]?.props.ref, row0RefAt48)).toBe(true);
      expect(Object.is(childrenBack48[47]?.props.ref, row47RefAt48)).toBe(true);
      expect(childrenBack48[0]?.props.children?.props.isRenaming).toBe(true);

      // 4. SidebarAgentHubPanel always mounts SidebarVirtualList across 48 -> 49 -> 48 without swapping list root type
      const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
      const panelHarness = createHarness();
      const makeLocalSessions = (count: number): PersistentChatSession[] =>
        Array.from({ length: count }, (_, i) => ({
          sessionId: `loc-${i}`,
          title: `Local ${i}`,
          createdAt: new Date(1_700_000_000_000 - i * 1_000).toISOString(),
          updatedAt: new Date(1_700_000_000_000 - i * 1_000).toISOString(),
          entries: [],
          archived: false,
          pinned: false,
        })) as unknown as PersistentChatSession[];
      const makeSlices = (count: number): { productSlice: SidebarProductSlice; agentHubSlice: SidebarAgentHubSlice } => ({
        productSlice: {
          sessions: makeLocalSessions(count),
          activeSessionId: 'loc-0',
          streamingSessionIds: new Set<string>(),
          connectionMode: 'server-hub',
          sessionSearchQuery: '',
          setSessionSearchQuery: vi.fn(),
          sessionFilter: 'all',
          setSessionFilter: vi.fn(),
          searchJumpEntryId: null,
          workspaceCwd: '/repo',
          gatewayBaseUrl: 'http://127.0.0.1:4390',
          runningSessionIds: new Set<string>(),
          hasSessionsLoaded: true,
          openSession: vi.fn(),
          openSessionEntry: vi.fn(),
          renameSession: vi.fn(async () => true),
          deleteSession: vi.fn(async () => true),
          setSessionPinned: vi.fn(async () => true),
          setSessionArchived: vi.fn(async () => true),
        } as unknown as SidebarProductSlice,
        agentHubSlice: {
          enabled: false,
          onlineRunners: [],
          runners: [],
          sessions: [],
          activeTarget: null,
          activeSessionProviderId: null,
          activeSessionAgent: null,
          hasActiveRetry: false,
          verifiedLocalRunnerId: null,
          endpointKey: 'ep-1',
          bannerError: null,
          refreshSessions: vi.fn(async () => {}),
          openRemoteSession: vi.fn(),
          closeRemoteSession: vi.fn(),
        } as unknown as SidebarAgentHubSlice,
      });

      const renderPanel = (count: number) => {
        let tree: ReactNode = null;
        const slices = makeSlices(count);
        function Capture() {
          tree = runWithHarness(panelHarness, () => PanelInner(slices));
          return null;
        }
        renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }));
        return tree;
      };

      const findByType = (node: ReactNode, target: unknown): ReactElement<Record<string, unknown>> | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findByType(child, target);
            if (hit) return hit;
          }
          return null;
        }
        const el = node as ReactElement<Record<string, unknown>>;
        if (el.type === target) return el;
        return findByType(el.props?.children as ReactNode, target);
      };

      const findButtonByClass = (node: ReactNode, cls: string): ReactElement<{ onClick?: () => void }> | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findButtonByClass(child, cls);
            if (hit) return hit;
          }
          return null;
        }
        const el = node as ReactElement<{ className?: string; onClick?: () => void; children?: ReactNode }>;
        if (el.type === 'button' && el.props?.className === cls) return el;
        return findButtonByClass(el.props?.children, cls);
      };

      // Expand visibleCount so all 48 -> 49 -> 48 items are rendered
      let panelTree = renderPanel(SIDEBAR_WINDOW_THRESHOLD);
      findButtonByClass(panelTree, 'ah-sb-more-btn')?.props.onClick?.();
      panelTree = renderPanel(SIDEBAR_WINDOW_THRESHOLD);
      const vlAt48 = findByType(panelTree, SidebarVirtualList);
      expect(vlAt48).not.toBeNull();
      expect((vlAt48!.props.items as unknown[]).length).toBe(SIDEBAR_WINDOW_THRESHOLD);

      // Start renaming loc-0 before crossing 48 -> 49
      const renderItemAt48 = vlAt48!.props.renderItem as (item: unknown) => ReactElement<{
        isRenaming?: boolean;
        onStartRename?: (id: string) => void;
      }>;
      renderItemAt48((vlAt48!.props.items as unknown[])[0]!).props.onStartRename?.('loc-0');

      // Re-render with 49 items (expand all to show all 49)
      let panelTree49 = renderPanel(SIDEBAR_WINDOW_THRESHOLD + 1);
      findButtonByClass(panelTree49, 'ah-sb-more-btn')?.props.onClick?.();
      panelTree49 = renderPanel(SIDEBAR_WINDOW_THRESHOLD + 1);
      const vlAt49 = findByType(panelTree49, SidebarVirtualList);
      expect(vlAt49).not.toBeNull();
      expect((vlAt49!.props.items as unknown[]).length).toBe(SIDEBAR_WINDOW_THRESHOLD + 1);
      const renderItemAt49 = vlAt49!.props.renderItem as (item: unknown) => ReactElement<{ isRenaming?: boolean }>;
      const items49Panel = vlAt49!.props.items as Array<{ key: string }>;
      const loc0At49 = items49Panel.find((it) => it.key === 'local:loc-0');
      expect(loc0At49).toBeDefined();
      expect(renderItemAt49(loc0At49!).props.isRenaming).toBe(true);

      // Transition back to 48 items
      const panelTreeBack48 = renderPanel(SIDEBAR_WINDOW_THRESHOLD);
      const vlBack48 = findByType(panelTreeBack48, SidebarVirtualList);
      expect(vlBack48).not.toBeNull();
      expect((vlBack48!.props.items as unknown[]).length).toBe(SIDEBAR_WINDOW_THRESHOLD);
      const renderItemBack48 = vlBack48!.props.renderItem as (item: unknown) => ReactElement<{ isRenaming?: boolean }>;
      const loc0Back48 = (vlBack48!.props.items as Array<{ key: string }>).find((it) => it.key === 'local:loc-0');
      expect(loc0Back48).toBeDefined();
      expect(renderItemBack48(loc0Back48!).props.isRenaming).toBe(true);
    } finally {
      stubs.restore();
    }
  });

  it('skips scrollTop mutation and RAF bumps while windowing is inactive (<= 48 items) while warming height cache and mounted nodes for 48->49->48', () => {
    const stubs = installDomStubs();
    try {
      const scrollEl = {
        scrollTop: 200,
        clientHeight: 600,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLElement;
      const scrollContainerRef = { current: scrollEl };
      const hookHarness = createHarness();
      let currentKeys = Array.from({ length: SIDEBAR_WINDOW_THRESHOLD }, (_, i) => `k-${i}`);
      const renderHook = () => runWithHarness(hookHarness, () => useSidebarWindowing({ itemKeys: currentKeys, scrollContainerRef }));

      const res48 = renderHook();
      expect(res48.windowed).toBe(false);
      expect(stubs.observers).toHaveLength(0);

      // Mount rows above scrollTop=200 while inactive: heights differ from 44px default
      const el0 = makeRowEl('k-0', 120);
      const el1 = makeRowEl('k-1', 96);
      const el2 = makeRowEl('k-2', 44);
      res48.measureRowRef('k-0', el0);
      res48.measureRowRef('k-1', el1);
      res48.measureRowRef('k-2', el2);

      // Inactive windowing must not mutate scrollTop or schedule measureVersion RAFs
      expect(scrollEl.scrollTop).toBe(200);
      expect(stubs.getRafCount()).toBe(0);

      // Transition 48 -> 49: windowing activates with warmed heights & mounted nodes, stable measureRowRef
      currentKeys = Array.from({ length: SIDEBAR_WINDOW_THRESHOLD + 1 }, (_, i) => `k-${i}`);
      const res49 = renderHook();
      expect(res49.windowed).toBe(true);
      expect(Object.is(res49.measureRowRef, res48.measureRowRef)).toBe(true);
      // Warmed heightCacheRef: 49*44 + 48*3 = 2300 base + (120-44) + (96-44) = 2428
      expect(res49.totalHeight).toBe(2428);
      const rowObserver = stubs.observers[stubs.observers.length - 1]!;
      expect(rowObserver.observed).toContain(el0);
      expect(rowObserver.observed).toContain(el1);
      expect(rowObserver.observed).toContain(el2);

      // While active (49 items) with scrollTop=200, mounting a taller row above scrollTop compensates scrollTop and schedules RAF
      // k-0 ends at 120, k-1 ends at 120+3+96=219; k-0 is strictly above scrollTop=200 (rowTop=0, prevHeight=120 -> 140, delta=+20)
      res49.measureRowRef('k-0', makeRowEl('k-0', 140));
      expect(scrollEl.scrollTop).toBe(220);
      expect(stubs.getRafCount()).toBe(1);
      stubs.flushRaf();

      // Transition 49 -> 48: isActiveRef becomes false, measureRowRef stays stable, further mounts skip scrollTop & RAF
      currentKeys = Array.from({ length: SIDEBAR_WINDOW_THRESHOLD }, (_, i) => `k-${i}`);
      const resBack48 = renderHook();
      expect(resBack48.windowed).toBe(false);
      expect(Object.is(resBack48.measureRowRef, res48.measureRowRef)).toBe(true);
      resBack48.measureRowRef('k-0', makeRowEl('k-0', 180));
      expect(scrollEl.scrollTop).toBe(220);
      expect(stubs.getRafCount()).toBe(1);
    } finally {
      stubs.restore();
    }
  });
});
