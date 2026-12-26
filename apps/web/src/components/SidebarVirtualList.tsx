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
    pinnedBeforeIndex,
    pinnedAfterIndex,
    pinnedBeforeSpacerHeight,
    pinnedAfterSpacerHeight,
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
    if (typeof Node !== 'undefined' && relatedTarget instanceof Node && currentTarget.contains(relatedTarget)) return;
    setFocusedKey((prev) => (prev === key ? null : prev));
  }, []);

  if (!windowed) {
    return (
      <>
        {items.map((item, idx) => renderItem(item, itemKeys[idx]!))}
      </>
    );
  }

  const renderVirtualRow = (item: T, key: string) => (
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

  const nodes: ReactNode[] = [];
  if (pinnedBeforeSpacerHeight > 0) {
    nodes.push(
      <div
        key="__virtual_spacer_pinned_before__"
        className="ah-sb-virtual-spacer"
        data-virtual-spacer="pinned-before"
        aria-hidden="true"
        style={{ height: pinnedBeforeSpacerHeight, flexShrink: 0 }}
      />,
    );
  }
  if (pinnedBeforeIndex >= 0 && pinnedBeforeIndex < items.length) {
    nodes.push(renderVirtualRow(items[pinnedBeforeIndex]!, itemKeys[pinnedBeforeIndex]!));
  }
  if (topSpacerHeight > 0) {
    nodes.push(
      <div
        key="__virtual_spacer_top__"
        className="ah-sb-virtual-spacer"
        data-virtual-spacer="top"
        aria-hidden="true"
        style={{ height: topSpacerHeight, flexShrink: 0 }}
      />,
    );
  }
  for (let i = startIndex; i < endIndex; i += 1) {
    nodes.push(renderVirtualRow(items[i]!, itemKeys[i]!));
  }
  if (bottomSpacerHeight > 0) {
    nodes.push(
      <div
        key="__virtual_spacer_bottom__"
        className="ah-sb-virtual-spacer"
        data-virtual-spacer="bottom"
        aria-hidden="true"
        style={{ height: bottomSpacerHeight, flexShrink: 0 }}
      />,
    );
  }
  if (pinnedAfterIndex >= 0 && pinnedAfterIndex < items.length) {
    nodes.push(renderVirtualRow(items[pinnedAfterIndex]!, itemKeys[pinnedAfterIndex]!));
  }
  if (pinnedAfterSpacerHeight > 0) {
    nodes.push(
      <div
        key="__virtual_spacer_pinned_after__"
        className="ah-sb-virtual-spacer"
        data-virtual-spacer="pinned-after"
        aria-hidden="true"
        style={{ height: pinnedAfterSpacerHeight, flexShrink: 0 }}
      />,
    );
  }

  return <>{nodes}</>;
}
