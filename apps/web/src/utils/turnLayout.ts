import { useLayoutEffect } from 'react';
import { getActiveCssZoom } from './desktopZoom';

interface MeasuredTurns {
  layout: string;
  width: number;
  heights: number[];
}

const measuredTurns = new WeakMap<readonly unknown[], MeasuredTurns>();

export function useTurnLayout(
  getScrollHost: () => HTMLElement | null,
  source: readonly unknown[] | undefined,
  layoutKey: string,
  count: number,
) {
  useLayoutEffect(() => {
    if (!source || count <= 24 || typeof ResizeObserver === 'undefined' ||
        !globalThis.CSS?.supports?.('contain-intrinsic-block-size', 'auto 1px')) return;
    const list = getScrollHost()?.querySelector<HTMLElement>('.remote-timeline, .ah-timeline-list');
    if (!list) return;
    return measureTurnLayout(list, source, layoutKey);
  }, [getScrollHost, source, layoutKey, count]);
}

export function measureTurnLayout(list: HTMLElement, source: readonly unknown[], layoutKey: string) {
  const rows = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-turn-index]'));
  rows.pop();
  let zoom = getActiveCssZoom();
  const saved = measuredTurns.get(source);
  const applied: HTMLElement[] = [];
  const clear = () => {
    for (const row of applied) {
      row.style.removeProperty('content-visibility');
      row.style.removeProperty('contain-intrinsic-block-size');
    }
    applied.length = 0;
  };
  let width = 0;
  if (saved?.layout === `${layoutKey}:${zoom}` && saved.heights.length === rows.length) {
    for (const [index, row] of rows.entries()) {
      const height = saved.heights[index];
      if (!height) continue;
      row.style.containIntrinsicBlockSize = `auto ${height}px`;
      row.style.contentVisibility = 'auto';
      applied.push(row);
    }
    if (list.getBoundingClientRect().width === saved.width) width = saved.width;
    else clear();
  }
  const observer = new ResizeObserver(() => {
    const nextWidth = list.getBoundingClientRect().width;
    const nextZoom = getActiveCssZoom();
    if (!nextWidth || (nextWidth === width && nextZoom === zoom)) return;
    clear();
    width = nextWidth;
    zoom = nextZoom;
    const heights = rows.map(row => row.querySelector(
      'img:not(.ah-brand-svg), iframe, textarea, [aria-expanded="true"], details[open], [data-code-preview-toggle]',
    ) ? 0 : row.getBoundingClientRect().height / zoom);
    measuredTurns.set(source, { layout: `${layoutKey}:${zoom}`, width, heights });
  });
  observer.observe(list);
  return () => {
    observer.disconnect();
    clear();
  };
}
