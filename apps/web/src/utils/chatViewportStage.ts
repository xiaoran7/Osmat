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

// null follows output. A shorter snapshot can clamp scrollTop to its bottom
// without the reader scrolling down. Keep the original target in that case.
export function resolveReadingTop(
  saved: number | null, previousTop: number, top: number, maxTop: number,
): number | null {
  if (top === previousTop) return saved;
  if (top < previousTop) {
    const clamped = previousTop > maxTop && maxTop - top <= 1;
    return clamped ? saved : top;
  }
  if (maxTop - top <= 1) return null;
  return saved === null ? null : top;
}
