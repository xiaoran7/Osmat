/**
 * Osmat — Chat Viewport Stage & Scroll Geometry (`chatViewportStage.ts`).
 * Shared turn geometry and Osmat's per-session reading position.
 * Author: Tanner
 */
export {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  computeAwayFromBottomState,
  groupVisibleIntoTurns,
  prefersReducedMotion,
  scrollToAsync,
} from '@xiaoran7/agenthub-remote-core/chat-ux';

export const BOTTOM_EPSILON_PX = 2;

export const DETAIL_CLICK_SELECTOR =
  'summary, button[aria-expanded], .ah-activity-unified, .cds-thinking, .md-code-card, .remote-bg-tasks-block';

export const DETAIL_SCROLL_SELECTOR =
  '.ah-activity-unified, .cds-thinking, .md-code-card, .remote-bg-tasks-block';

export interface ScrollBoxMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function resolveBottomEpsilon(zoom = 1): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return BOTTOM_EPSILON_PX;
  return Math.max(BOTTOM_EPSILON_PX, Math.ceil(2 / zoom));
}

export function shouldPauseFollowForInnerScroll(
  host: ScrollBoxMetrics,
  target: Pick<ScrollBoxMetrics, 'scrollHeight' | 'clientHeight'>,
  epsilon = BOTTOM_EPSILON_PX,
): boolean {
  if (target.scrollHeight <= target.clientHeight + 1) return false;
  const maxTop = host.scrollHeight - host.clientHeight;
  return maxTop - host.scrollTop > epsilon;
}

// null follows output. A shorter snapshot can clamp scrollTop to its bottom
// without the reader scrolling down. Keep the original target in that case.
export function resolveReadingTop(
  saved: number | null,
  previousTop: number,
  top: number,
  maxTop: number,
  epsilon = BOTTOM_EPSILON_PX,
): number | null {
  if (top === previousTop) return saved;
  if (top < previousTop) {
    const clamped = previousTop > maxTop && maxTop - top <= epsilon;
    return clamped ? saved : top;
  }
  if (maxTop - top <= epsilon) return null;
  return saved === null ? null : top;
}
