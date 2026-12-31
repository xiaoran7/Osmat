/**
 * Zero-dependency sidebar scroll windowing hook (`useSidebarWindowing.ts`).
 * Computes visible row slices with top/bottom flow spacers, caches measured row heights
 * by `conversationSelectionKey` via `ResizeObserver`, and compensates `scrollTop` when
 * rows above the viewport anchor resize (e.g., expanding/collapsing subagent trees).
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

export const SIDEBAR_WINDOW_THRESHOLD = 48;
export const SIDEBAR_WINDOW_OVERSCAN = 8;
export const SIDEBAR_DEFAULT_ROW_HEIGHT = 44;
export const SIDEBAR_ROW_GAP = 3;
const FALLBACK_VIEWPORT_HEIGHT = 600;

export interface SidebarWindowRange {
  windowed: boolean;
  startIndex: number;
  endIndex: number;
  pinnedBeforeIndex: number;
  pinnedAfterIndex: number;
  pinnedBeforeSpacerHeight: number;
  pinnedAfterSpacerHeight: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
}

export interface ComputeSidebarWindowParams {
  itemKeys: readonly string[];
  heights: ReadonlyMap<string, number>;
  scrollTop: number;
  viewportHeight: number;
  threshold?: number;
  overscan?: number;
  defaultRowHeight?: number;
  gap?: number;
  pinnedIndex?: number;
}

function buildRowOffsets({
  itemKeys, heights, threshold = SIDEBAR_WINDOW_THRESHOLD,
  defaultRowHeight = SIDEBAR_DEFAULT_ROW_HEIGHT, gap = SIDEBAR_ROW_GAP,
}: Omit<ComputeSidebarWindowParams, 'scrollTop' | 'viewportHeight'>) {
  const count = itemKeys.length;
  if (count <= threshold) return null;
  const offsets = new Float64Array(count + 1);
  for (let index = 0; index < count; index += 1) {
    const height = heights.get(itemKeys[index]!) ?? defaultRowHeight;
    offsets[index + 1] = offsets[index]! + height + (index < count - 1 ? gap : 0);
  }
  return offsets;
}

export function computeSidebarWindowRange(
  params: ComputeSidebarWindowParams,
  offsets = buildRowOffsets(params),
): SidebarWindowRange {
  const { itemKeys, scrollTop, viewportHeight, overscan = SIDEBAR_WINDOW_OVERSCAN, pinnedIndex = -1 } = params;
  const count = itemKeys.length;
  if (!offsets) {
    return {
      windowed: false,
      startIndex: 0,
      endIndex: count,
      pinnedBeforeIndex: -1,
      pinnedAfterIndex: -1,
      pinnedBeforeSpacerHeight: 0,
      pinnedAfterSpacerHeight: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    };
  }

  const effectiveViewport = viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT_HEIGHT;
  const clampedScrollTop = Math.max(0, scrollTop);
  const viewportBottom = clampedScrollTop + effectiveViewport;

  const totalHeight = offsets[count]!;

  // Binary search for first row whose bottom >= clampedScrollTop
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! < clampedScrollTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVisible = lo;

  // Binary search for last row whose top <= viewportBottom
  lo = firstVisible;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! <= viewportBottom) lo = mid;
    else hi = mid - 1;
  }
  const lastVisible = lo;

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, lastVisible + 1 + overscan);

  let pinnedBeforeIndex = -1;
  let pinnedAfterIndex = -1;
  let pinnedBeforeSpacerHeight = 0;
  let pinnedAfterSpacerHeight = 0;
  let topSpacerHeight = Math.max(0, Math.round(offsets[startIndex]!));
  let bottomSpacerHeight = Math.max(0, Math.round(totalHeight - offsets[endIndex]!));

  if (pinnedIndex >= 0 && pinnedIndex < startIndex) {
    pinnedBeforeIndex = pinnedIndex;
    pinnedBeforeSpacerHeight = Math.max(0, Math.round(offsets[pinnedIndex]!));
    topSpacerHeight = Math.max(0, Math.round(offsets[startIndex]! - offsets[pinnedIndex + 1]!));
  } else if (pinnedIndex >= endIndex && pinnedIndex < count) {
    pinnedAfterIndex = pinnedIndex;
    bottomSpacerHeight = Math.max(0, Math.round(offsets[pinnedIndex]! - offsets[endIndex]!));
    pinnedAfterSpacerHeight = Math.max(0, Math.round(totalHeight - offsets[pinnedIndex + 1]!));
  }

  return {
    windowed: true,
    startIndex,
    endIndex,
    pinnedBeforeIndex,
    pinnedAfterIndex,
    pinnedBeforeSpacerHeight,
    pinnedAfterSpacerHeight,
    topSpacerHeight,
    bottomSpacerHeight,
    totalHeight: Math.round(totalHeight),
  };
}

/**
 * Computes the `scrollTop` delta required to keep the reading anchor stable when a row
 * changes height. Only rows completely above the current `scrollTop` (`rowTop + prevHeight <= scrollTop`)
 * shift the anchor; a partially visible row straddling `scrollTop` expands or collapses below its
 * visible header without jumping `scrollTop`.
 */
export function computeScrollAnchorAdjustment(
  rowTop: number,
  scrollTop: number,
  prevHeight: number,
  nextHeight: number,
): number {
  const delta = nextHeight - prevHeight;
  if (Math.abs(delta) < 0.5) return 0;
  return rowTop + prevHeight <= scrollTop ? delta : 0;
}

export interface UseSidebarWindowingParams {
  itemKeys: readonly string[];
  scrollContainerRef: RefObject<HTMLElement | null>;
  threshold?: number;
  overscan?: number;
  defaultRowHeight?: number;
  gap?: number;
  pinnedIndex?: number;
}

export interface UseSidebarWindowingResult extends SidebarWindowRange {
  measureRowRef: (key: string, el: HTMLElement | null) => void;
}

export function useSidebarWindowing(params: UseSidebarWindowingParams): UseSidebarWindowingResult {
  const {
    itemKeys,
    scrollContainerRef,
    threshold = SIDEBAR_WINDOW_THRESHOLD,
    overscan = SIDEBAR_WINDOW_OVERSCAN,
    defaultRowHeight = SIDEBAR_DEFAULT_ROW_HEIGHT,
    gap = SIDEBAR_ROW_GAP,
    pinnedIndex = -1,
  } = params;

  const isActive = itemKeys.length > threshold;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const heightCacheRef = useRef<Map<string, number>>(new Map());
  const mountedElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const measureRafRef = useRef<number | null>(null);
  const itemKeysRef = useRef(itemKeys);
  itemKeysRef.current = itemKeys;

  const scheduleMeasureBump = useCallback(() => {
    if (measureRafRef.current !== null || typeof requestAnimationFrame !== 'function') return;
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = null;
      setMeasureVersion((v) => v + 1);
    });
  }, []);

  useEffect(() => () => {
    if (measureRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(measureRafRef.current);
      measureRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;

    let scrollRaf: number | null = null;
    const syncScroll = () => {
      scrollRaf = null;
      const nextTop = scrollEl.scrollTop;
      setScrollTop((prev) => (Math.abs(prev - nextTop) >= 1 ? nextTop : prev));
    };
    const onScroll = () => {
      if (scrollRaf !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        scrollRaf = requestAnimationFrame(syncScroll);
      } else {
        syncScroll();
      }
    };

    const initialHeight = scrollEl.clientHeight;
    if (initialHeight > 0) setViewportHeight((prev) => (prev === initialHeight ? prev : initialHeight));
    setScrollTop(scrollEl.scrollTop);

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    let containerObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      containerObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        const nextHeight = Math.round(entry?.contentRect.height ?? scrollEl.clientHeight);
        if (nextHeight > 0) {
          setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
        }
      });
      containerObserver.observe(scrollEl);
    }

    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
      if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRaf);
      }
      containerObserver?.disconnect();
    };
  }, [isActive, scrollContainerRef]);

  useEffect(() => {
    if (!isActive || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const scrollEl = scrollContainerRef.current;
      let changed = false;
      let scrollDelta = 0;

      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.rowKey;
        if (!key) continue;
        const boxHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        const nextHeight = Math.round(boxHeight);
        if (nextHeight <= 0) continue;
        const prevHeight = heightCacheRef.current.get(key) ?? defaultRowHeight;
        if (Math.abs(nextHeight - prevHeight) < 0.5) continue;

        if (scrollEl && scrollEl.scrollTop > 0) {
          const keys = itemKeysRef.current;
          let rowTop = 0;
          for (let i = 0; i < keys.length; i += 1) {
            if (keys[i] === key) break;
            rowTop += (heightCacheRef.current.get(keys[i]!) ?? defaultRowHeight) + gap;
          }
          scrollDelta += computeScrollAnchorAdjustment(
            rowTop,
            scrollEl.scrollTop + scrollDelta,
            prevHeight,
            nextHeight,
          );
        }

        heightCacheRef.current.set(key, nextHeight);
        changed = true;
      }

      if (scrollEl && Math.abs(scrollDelta) >= 0.5) {
        scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + scrollDelta);
      }
      if (changed) scheduleMeasureBump();
    });

    rowObserverRef.current = observer;
    for (const el of mountedElsRef.current.values()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      if (rowObserverRef.current === observer) rowObserverRef.current = null;
    };
  }, [defaultRowHeight, gap, isActive, scheduleMeasureBump, scrollContainerRef]);

  const measureRowRef = useCallback((key: string, el: HTMLElement | null) => {
    const prevEl = mountedElsRef.current.get(key);
    if (prevEl === el) return;
    if (prevEl) {
      rowObserverRef.current?.unobserve(prevEl);
      mountedElsRef.current.delete(key);
    }
    if (el) {
      mountedElsRef.current.set(key, el);
      rowObserverRef.current?.observe(el);
      const measured = Math.round(el.getBoundingClientRect?.().height ?? 0);
      if (measured > 0) {
        const cachedHeight = heightCacheRef.current.get(key);
        const prevHeight = cachedHeight ?? defaultRowHeight;
        if (Math.abs(measured - prevHeight) >= 0.5) {
          heightCacheRef.current.set(key, measured);
          if (isActiveRef.current) {
            const scrollEl = scrollContainerRef.current;
            if (scrollEl && scrollEl.scrollTop > 0) {
              const keys = itemKeysRef.current;
              let rowTop = 0;
              for (let i = 0; i < keys.length; i += 1) {
                if (keys[i] === key) break;
                rowTop += (heightCacheRef.current.get(keys[i]!) ?? defaultRowHeight) + gap;
              }
              const delta = computeScrollAnchorAdjustment(rowTop, scrollEl.scrollTop, prevHeight, measured);
              if (Math.abs(delta) >= 0.5) scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
            }
            scheduleMeasureBump();
          }
        } else if (cachedHeight === undefined) {
          heightCacheRef.current.set(key, measured);
        }
      }
    }
  }, [defaultRowHeight, gap, scheduleMeasureBump, scrollContainerRef]);

  const offsets = useMemo(
    () => buildRowOffsets({ itemKeys, heights: heightCacheRef.current, threshold, defaultRowHeight, gap }),
    [itemKeys, threshold, defaultRowHeight, gap, measureVersion],
  );
  const range = computeSidebarWindowRange({
    itemKeys, heights: heightCacheRef.current, scrollTop, viewportHeight, overscan, pinnedIndex,
  }, offsets);

  return { ...range, measureRowRef };
}
