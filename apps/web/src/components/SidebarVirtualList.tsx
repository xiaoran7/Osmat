/**
 * Zero-dependency windowed list wrapper for `SidebarAgentHubPanel` (`SidebarVirtualList.tsx`).
 * Renders all rows directly below the windowing threshold (48 items) and switches to
 * top/bottom flow spacers with `ResizeObserver` row height caching when expanded beyond
 * the threshold, keeping focus, hover, subagent expansion, and batch selection intact.
 * Author: Tanner
 */
import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  SIDEBAR_WINDOW_OVERSCAN,
  SIDEBAR_WINDOW_THRESHOLD,
  useSidebarWindowing,
} from '../hooks/useSidebarWindowing';

export interface SidebarVirtualListProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  renderItem: (item: T, key: string) => ReactNode;
  scrollContainerRef: RefObject<HTMLElement | null>;
  threshold?: number;
  overscan?: number;
}

const VIRTUAL_ROW_STYLE = { minWidth: 0, maxWidth: '100%' } as const;

export function SidebarVirtualList<T>({
  items,
  getKey,
  renderItem,
  scrollContainerRef,
  threshold = SIDEBAR_WINDOW_THRESHOLD,
  overscan = SIDEBAR_WINDOW_OVERSCAN,
}: SidebarVirtualListProps<T>) {
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const rowRefCallbacks = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const itemKeys = useMemo(() => items.map(getKey), [items, getKey]);
  const pinnedIndex = useMemo(
    () => (focusedKey ? itemKeys.indexOf(focusedKey) : -1),
    [focusedKey, itemKeys],
  );

  const {
    windowed,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    measureRowRef,
  } = useSidebarWindowing({
    itemKeys,
    scrollContainerRef,
    threshold,
    overscan,
    pinnedIndex,
  });

  const getRowRef = useCallback(
    (key: string) => {
      let cb = rowRefCallbacks.current.get(key);
      if (!cb) {
        cb = (el: HTMLElement | null) => {
          measureRowRef(key, el);
          if (!el) rowRefCallbacks.current.delete(key);
        };
        rowRefCallbacks.current.set(key, cb);
      }
      return cb;
    },
    [measureRowRef],
  );

  const handleFocusCapture = useCallback((key: string) => {
    setFocusedKey((prev) => (prev === key ? prev : key));
  }, []);

  const handleBlurCapture = useCallback((key: string, currentTarget: HTMLElement, relatedTarget: EventTarget | null) => {
    if (relatedTarget instanceof Node && currentTarget.contains(relatedTarget)) return;
    setFocusedKey((prev) => (prev === key ? null : prev));
  }, []);

  if (!windowed) {
    return (
      <>
        {items.map((item, idx) => renderItem(item, itemKeys[idx]!))}
      </>
    );
  }

  const slice = items.slice(startIndex, endIndex);
  return (
    <>
      {topSpacerHeight > 0 ? (
        <div
          className="ah-sb-virtual-spacer"
          data-virtual-spacer="top"
          aria-hidden="true"
          style={{ height: topSpacerHeight, flexShrink: 0 }}
        />
      ) : null}
      {slice.map((item, offset) => {
        const key = itemKeys[startIndex + offset]!;
        return (
          <div
            key={key}
            className="ah-sb-virtual-row"
            data-row-key={key}
            style={VIRTUAL_ROW_STYLE}
            ref={getRowRef(key)}
            onFocusCapture={() => handleFocusCapture(key)}
            onBlurCapture={(e) => handleBlurCapture(key, e.currentTarget, e.relatedTarget)}
          >
            {renderItem(item, key)}
          </div>
        );
      })}
      {bottomSpacerHeight > 0 ? (
        <div
          className="ah-sb-virtual-spacer"
          data-virtual-spacer="bottom"
          aria-hidden="true"
          style={{ height: bottomSpacerHeight, flexShrink: 0 }}
        />
      ) : null}
    </>
  );
}
