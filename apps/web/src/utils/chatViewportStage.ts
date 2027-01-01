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

const programmaticScrollTopByHost = new WeakMap<EventTarget, number>();

export function markProgrammaticScrollTop(host: EventTarget | null | undefined, top: number): void {
  if (!host || !Number.isFinite(top)) return;
  programmaticScrollTopByHost.set(host, top);
}

export function consumeProgrammaticScrollTop(host: EventTarget | null | undefined): number | undefined {
  if (!host) return undefined;
  const top = programmaticScrollTopByHost.get(host);
  if (top !== undefined) programmaticScrollTopByHost.delete(host);
  return top;
}

export function clearProgrammaticScrollTop(host: EventTarget | null | undefined): void {
  if (!host) return;
  programmaticScrollTopByHost.delete(host);
}

export const DETAIL_CLICK_SELECTOR =
  'summary, button[aria-expanded]:not([aria-haspopup]), .ah-activity-unified [role="tab"], .msg-branch-pager button, .ah-activity-progressive-btn, .ah-diff-more-row button, button[data-code-preview-toggle], .ah-tool-output-reveal-btn, .compare-expand-btn, .compare-layout-btn, .compare-mobile-tab, .compare-fold-btn, .compare-promote-btn';

export const DETAIL_SCROLL_SELECTOR =
  '.ah-activity-unified, .ah-tool-card, .cds-thinking, .md-code-card, .remote-bg-tasks-block, .remote-md-table-wrapper, .ah-swarm-board-list, .ah-swarm-body, .approval-details, .ah-output-pre, .ah-code-pre, .compare-card-body';

export const EXTERNAL_DETAIL_SCOPE_SELECTOR = '.ah-swarm-panel, .ah-interventions';

export interface InnerScrollMetrics {
  scrollHeight: number;
  clientHeight: number;
}

export function resolveBottomEpsilon(zoom = 1): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return BOTTOM_EPSILON_PX;
  return Math.max(BOTTOM_EPSILON_PX, Math.ceil(2 / zoom));
}

// Only inline disclosure controls, code preview toggles, tool activity tabs, and branch pagers pause live follow on click;
// popup menu triggers (aria-haspopup) and non-disclosure actions (Copy, Wrap, Quote, inert text) inside cards keep following.
export function shouldPauseFollowForClick(target: Pick<Element, 'closest'> | null | undefined): boolean {
  return Boolean(target?.closest(DETAIL_CLICK_SELECTOR));
}

export function isInExternalDetailScope(target: Pick<Element, 'closest'> | null | undefined): boolean {
  return Boolean(target?.closest(EXTERNAL_DETAIL_SCOPE_SELECTOR));
}

// Compensate scrollTop when a sibling above the scroll host (e.g. AgentHubSwarmPanel) shifts host.top.
// Downward shifts are clamped so the top visible anchor card never scrolls above host.top.
export function compensateHostTopShift(
  savedTop: number,
  maxTop: number,
  hostTopDelta: number,
  anchorOffset?: number,
): number {
  if (!Number.isFinite(hostTopDelta) || hostTopDelta === 0) return savedTop;
  const shift = hostTopDelta > 0 && anchorOffset !== undefined && Number.isFinite(anchorOffset)
    ? Math.min(hostTopDelta, Math.max(0, anchorOffset))
    : hostTopDelta;
  return Math.max(0, Math.min(Math.max(0, maxTop), savedTop + shift));
}

// Vertically overflowing tool/thinking/code blocks pause follow even at the live edge;
// ignore pure horizontal scrolls on blocks without vertical overflow.
export function shouldPauseFollowForInnerScroll(target: InnerScrollMetrics): boolean {
  return target.scrollHeight > target.clientHeight + 1;
}

export function isBrowserShrinkClamp(
  previousTop: number,
  top: number,
  maxTop: number,
  epsilon = BOTTOM_EPSILON_PX,
): boolean {
  return top < previousTop && previousTop > maxTop && maxTop - top <= epsilon;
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
    return isBrowserShrinkClamp(previousTop, top, maxTop, epsilon) ? saved : top;
  }
  if (maxTop - top <= epsilon) return null;
  return saved === null ? null : top;
}

export const MOBILE_COMPOSER_UNFOLD_DIST_PX = 48;
// Exceeds unfold threshold (48px) + mobile dock collapse delta (~96px) to prevent fold/unfold bounce.
export const MOBILE_COMPOSER_FOLD_DIST_PX = 160;
export const MOBILE_COMPOSER_FOLD_SCROLL_UP_PX = 16;
export const MOBILE_COMPOSER_FOLD_MIN_TOP_PX = 40;
export const MOBILE_COMPOSER_UNFOLD_SCROLL_DOWN_PX = 20;

export interface MobileComposerFoldInput {
  folded: boolean;
  prevTop: number;
  curTop: number;
  distToBottom: number;
  promptFocused: boolean;
}

export function resolveMobileComposerFolded(input: MobileComposerFoldInput): boolean {
  const { folded, prevTop, curTop, distToBottom, promptFocused } = input;
  if (curTop > prevTop) {
    if (
      distToBottom <= MOBILE_COMPOSER_UNFOLD_DIST_PX ||
      curTop > prevTop + MOBILE_COMPOSER_UNFOLD_SCROLL_DOWN_PX
    ) {
      return false;
    }
    return folded;
  }
  if (
    curTop < prevTop - MOBILE_COMPOSER_FOLD_SCROLL_UP_PX &&
    curTop > MOBILE_COMPOSER_FOLD_MIN_TOP_PX &&
    distToBottom >= MOBILE_COMPOSER_FOLD_DIST_PX &&
    !promptFocused
  ) {
    return true;
  }
  return folded;
}