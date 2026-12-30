/**
 * Zero-dependency windowed list wrapper for `SidebarAgentHubPanel` (`SidebarVirtualList.tsx`).
 * Always wraps rows in uniform keyed `div.ah-sb-virtual-row` containers across all item counts
 * and activates top/bottom flow spacers with `ResizeObserver` row height caching beyond the
 * threshold (48 items), keeping focus, menus, rename state, subagent expansion, and batch selection intact.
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

  return useMemo(() => {
    const nodes: ReactNode[] = [];
    const addRow = (index: number) => {
      const key = itemKeys[index]!;
      nodes.push(
        <div
          key={key}
          className="ah-sb-virtual-row"
          data-row-key={key}
          style={VIRTUAL_ROW_STYLE}
          ref={getRowRef(key)}
          onFocusCapture={() => handleFocusCapture(key)}
          onBlurCapture={(event) => handleBlurCapture(key, event.currentTarget, event.relatedTarget)}
        >
          {renderItem(items[index]!, key)}
        </div>,
      );
    };
    const addSpacer = (position: string, height: number) => {
      if (height > 0) nodes.push(
        <div
          key={`__virtual_spacer_${position}__`}
          className="ah-sb-virtual-spacer"
          data-virtual-spacer={position}
          aria-hidden="true"
          style={{ height, flexShrink: 0 }}
        />,
      );
    };
    addSpacer('pinned-before', pinnedBeforeSpacerHeight);
    if (pinnedBeforeIndex >= 0) addRow(pinnedBeforeIndex);
    addSpacer('top', topSpacerHeight);
    for (let index = startIndex; index < endIndex; index += 1) addRow(index);
    addSpacer('bottom', bottomSpacerHeight);
    if (pinnedAfterIndex >= 0) addRow(pinnedAfterIndex);
    addSpacer('pinned-after', pinnedAfterSpacerHeight);
    return <>{nodes}</>;
  }, [
    items, itemKeys, renderItem, getRowRef, handleFocusCapture, handleBlurCapture, startIndex, endIndex,
    pinnedBeforeIndex, pinnedAfterIndex, pinnedBeforeSpacerHeight, pinnedAfterSpacerHeight, topSpacerHeight, bottomSpacerHeight,
  ]);
}
