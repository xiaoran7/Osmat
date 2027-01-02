import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { findMessageCard } from './chatViewportAnchors';
import { getActiveCssZoom } from './desktopZoom';
import { readMessageAnchor, readScrollPosition } from './experienceContinuity';

interface MeasuredTurns {
  layout: string;
  width: number;
  zoom: number;
  viewport: number;
  rows: { top: number; height: number }[];
}

const measuredTurns = new WeakMap<readonly unknown[], MeasuredTurns>();
const MIN_TURNS = 25;
const REVEAL_DISTANCE = 0.5;

function deferredTurnHeights(saved: MeasuredTurns, top: number) {
  const start = top - saved.viewport * REVEAL_DISTANCE;
  const end = top + saved.viewport * (1 + REVEAL_DISTANCE);
  return saved.rows.map(row => row.top + row.height < start || row.top > end ? row.height : 0);
}

function takeNearbyGaps(gaps: HTMLElement[], { top, bottom, height }: DOMRect) {
  let start = 0;
  let end = gaps.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (gaps[mid]!.getBoundingClientRect().bottom < top - height * REVEAL_DISTANCE) start = mid + 1;
    else end = mid;
  }
  if (start === gaps.length || gaps[start]!.getBoundingClientRect().top > bottom + height * REVEAL_DISTANCE) return;
  while (start && gaps[start - 1]!.getBoundingClientRect().bottom >= top - height) start--;
  end = start;
  while (end < gaps.length && gaps[end]!.getBoundingClientRect().top <= bottom + height) end++;
  return gaps.slice(start, end).map(row => Number(row.dataset.turnGap));
}

function revealTurns(plan: { source: readonly unknown[]; saved: MeasuredTurns; heights: number[] }, indices: number[]) {
  const heights = plan.heights.slice();
  for (const index of indices) heights[index] = 0;
  if (heights.some(Boolean)) return { ...plan, heights };
}

export function useTurnLayout(
  getScrollHost: () => HTMLElement | null,
  source: readonly unknown[] | undefined,
  scope: string,
  layoutKey: string,
  count: number,
  { matchTurn = -1, keepTail = false, finding = false } = {},
) {
  const layout = `${scope}:${layoutKey}`;
  const [plan, setPlan] = useState(() => {
    if (!source || count < MIN_TURNS) return;
    const saved = measuredTurns.get(source);
    if (!saved || saved.layout !== layout || saved.rows.length !== count || saved.zoom !== getActiveCssZoom()) return;
    const top = readScrollPosition(scope);
    if (top === null) return;
    const heights = deferredTurnHeights(saved, top);
    if (keepTail) heights[count - 1] = 0;
    if (heights.some(Boolean)) return { source, saved, heights };
  });
  const reset = plan && (plan.source !== source || plan.saved.layout !== layout || plan.heights.length !== count);
  if (reset) setPlan(undefined);
  else if (plan?.heights[matchTurn]) setPlan(revealTurns(plan, [matchTurn]));
  const measure = !plan && !finding;
  useLayoutEffect(() => {
    if (!source || count < MIN_TURNS || typeof ResizeObserver === 'undefined') return;
    const host = getScrollHost();
    const list = host?.querySelector<HTMLElement>('.remote-timeline, .ah-timeline-list');
    if (!host || !list) return;
    if (measure) return measureTurnLayout(host, list, source, layout);
    if (!plan) return;
    const saved = plan.saved;
    const sizeChanged = () => list.getBoundingClientRect().width !== saved.width || getActiveCssZoom() !== saved.zoom;
    const anchor = readMessageAnchor(scope);
    if (sizeChanged() || (anchor && !findMessageCard(host, anchor.id))) {
      setPlan(undefined);
      return;
    }
    const gaps = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-turn-gap]'));
    const reveal = (event?: Event) => {
      if (event && event.target !== host) return;
      const visible = takeNearbyGaps(gaps, host.getBoundingClientRect());
      if (!visible) return;
      flushSync(() => setPlan(revealTurns(plan, visible)));
    };
    const observer = new ResizeObserver(() => {
      if (sizeChanged()) setPlan(undefined);
      else reveal();
    });
    observer.observe(list);
    observer.observe(host);
    host.addEventListener('scroll', reveal, { passive: true, capture: true });
    return () => {
      observer.disconnect();
      host.removeEventListener('scroll', reveal, true);
    };
  }, [getScrollHost, source, scope, layout, count, plan, measure]);
  return reset ? undefined : plan?.heights;
}

function measureTurnLayout(host: HTMLElement, list: HTMLElement, source: readonly unknown[], layout: string) {
  let width = 0;
  let zoom = 0;
  const observer = new ResizeObserver(() => {
    const nextWidth = list.getBoundingClientRect().width;
    const nextZoom = getActiveCssZoom();
    if (!nextWidth || (nextWidth === width && nextZoom === zoom)) return;
    width = nextWidth;
    zoom = nextZoom;
    const origin = host.getBoundingClientRect().top - host.scrollTop * zoom;
    const nodes = list.querySelectorAll<HTMLElement>(':scope > [data-turn-index]');
    const rows = Array.from(nodes, row => {
      if (row.querySelector(
        'img:not(.ah-brand-svg), iframe, textarea, [aria-expanded="true"], details[open], [data-code-preview-toggle]',
      )) return { top: 0, height: 0 };
      const bounds = row.getBoundingClientRect();
      return { top: (bounds.top - origin) / zoom, height: bounds.height / zoom };
    });
    measuredTurns.set(source, { layout, width, zoom, viewport: host.clientHeight, rows });
  });
  observer.observe(list);
  return () => observer.disconnect();
}
