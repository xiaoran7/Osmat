/**
 * Osmat — Chat Viewport Stage & Scroll Geometry (`chatViewportStage.ts`).
 * Consumes `@xiaoran7/agenthub-remote-core/chat-ux` as the single source of truth.
 * Author: Tanner
 */
export {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  DESKTOP_REST_CUSHION_PX,
  FOLLOW_REENGAGE_PX,
  MOBILE_REST_CUSHION_PX,
  computeAwayFromBottomState,
  computeChatViewportStageMetrics,
  computePromptAnchorScrollTop,
  groupVisibleIntoTurns,
  prefersReducedMotion,
  resolveScrollModeAfterUserScroll,
  scrollToAsync,
  type ChatScrollMode,
  type ChatViewportStageMetrics,
  type GroupedTurnsResult,
  type PromptAnchorScrollInput,
  type TurnGroupSlice,
} from '@xiaoran7/agenthub-remote-core/chat-ux';
