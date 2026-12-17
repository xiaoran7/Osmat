/**
 * Osmat — Chat Viewport Stage & Scroll Geometry (`chatViewportStage.ts`).
 * Consumes `@xiaoran7/agenthub-remote-core/chat-ux` as the single source of truth.
 * Author: Tanner
 */
export {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  computeAwayFromBottomState,
  groupVisibleIntoTurns,
  prefersReducedMotion,
  resolveScrollModeAfterUserScroll,
  scrollToAsync,
  type ChatScrollMode,
} from '@xiaoran7/agenthub-remote-core/chat-ux';
