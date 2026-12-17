export type ChatScrollMode = "follow" | "anchored" | "paused";

export interface ChatViewportStageMetrics {
  viewportHeight: number;
  anchorTop: number;
  restCushion: number;
  stageMinHeight: number;
}

export interface PromptAnchorScrollInput {
  viewportHeight: number;
  promptOffsetTop: number;
  promptHeight: number;
  maxScrollTop: number;
  isMobile: boolean;
}

export interface TurnGroupSlice<T> {
  turnIndex: number;
  key: string;
  isUserTurn: boolean;
  items: T[];
}

export interface GroupedTurnsResult<T> {
  turns: TurnGroupSlice<T>[];
  latestUserTurnIndex: number | null;
}

export const DESKTOP_REST_CUSHION_PX = 88;
export const MOBILE_REST_CUSHION_PX = 76;
export const AWAY_ENTER_PX = 120;
export const AWAY_EXIT_PX = 44;
export const FOLLOW_REENGAGE_PX = 36;

export function computeChatViewportStageMetrics(
  viewportHeight: number,
  isMobile: boolean,
): ChatViewportStageMetrics {
  const safeViewport = Number.isFinite(viewportHeight)
    ? Math.max(0, Math.round(viewportHeight))
    : 0;
  const restCushion = isMobile
    ? MOBILE_REST_CUSHION_PX
    : DESKTOP_REST_CUSHION_PX;
  if (safeViewport <= 0) {
    return {
      viewportHeight: 0,
      anchorTop: 48,
      restCushion,
      stageMinHeight: 0,
    };
  }
  const anchorTop = Math.round(Math.min(148, Math.max(48, safeViewport * 0.2)));
  const stageMinHeight = Math.max(0, safeViewport - anchorTop - restCushion);
  return {
    viewportHeight: safeViewport,
    anchorTop,
    restCushion,
    stageMinHeight,
  };
}

export function computePromptAnchorScrollTop({
  viewportHeight,
  promptOffsetTop,
  promptHeight,
  maxScrollTop,
  isMobile,
}: PromptAnchorScrollInput): number {
  const safeMax = Math.max(0, Math.round(maxScrollTop));
  if (safeMax === 0 || viewportHeight <= 0) return 0;

  const { anchorTop } = computeChatViewportStageMetrics(
    viewportHeight,
    isMobile,
  );
  const safePromptHeight = Math.max(0, promptHeight);

  let rawTarget: number;
  if (safePromptHeight > viewportHeight * 0.72) {
    const promptBottom = promptOffsetTop + safePromptHeight;
    rawTarget = promptBottom - Math.round(viewportHeight * 0.35);
  } else if (safePromptHeight > viewportHeight * 0.28) {
    const compactAnchorTop = Math.max(
      20,
      Math.min(anchorTop, Math.round(viewportHeight * 0.08)),
    );
    rawTarget = promptOffsetTop - compactAnchorTop;
  } else {
    rawTarget = promptOffsetTop - anchorTop;
  }

  return Math.min(safeMax, Math.max(0, Math.round(rawTarget)));
}

export function computeAwayFromBottomState(params: {
  distFromBottom: number;
  wasAway: boolean;
  enterPx?: number;
  exitPx?: number;
}): boolean {
  const enterPx = params.enterPx ?? AWAY_ENTER_PX;
  const exitPx = params.exitPx ?? AWAY_EXIT_PX;
  const dist = Math.max(0, params.distFromBottom);
  if (params.wasAway) {
    return dist > exitPx;
  }
  return dist > enterPx;
}

export function resolveScrollModeAfterUserScroll(params: {
  currentMode: ChatScrollMode;
  distFromBottom: number;
  scrollTop: number;
  anchoredScrollTop: number | null;
  deltaY: number;
}): ChatScrollMode {
  const dist = Math.max(0, params.distFromBottom);
  if (params.deltaY < -2) {
    return dist <= FOLLOW_REENGAGE_PX ? params.currentMode : "paused";
  }
  if (params.deltaY > 2) {
    if (params.currentMode === "anchored") {
      const scrolledPastAnchor =
        params.anchoredScrollTop !== null &&
        params.scrollTop > params.anchoredScrollTop + 24;
      if (scrolledPastAnchor && dist <= FOLLOW_REENGAGE_PX) {
        return "follow";
      }
      return "anchored";
    }
    if (dist <= FOLLOW_REENGAGE_PX) {
      return "follow";
    }
  }
  return params.currentMode;
}

export function groupVisibleIntoTurns<T>(
  allItems: readonly T[],
  hiddenCount: number,
  isUserItem: (item: T) => boolean,
): GroupedTurnsResult<T> {
  const safeHidden = Math.max(0, Math.min(hiddenCount, allItems.length));
  let precedingUserCount = 0;
  for (let i = 0; i < safeHidden; i += 1) {
    if (isUserItem(allItems[i]!)) {
      precedingUserCount += 1;
    }
  }

  const visibleItems = safeHidden > 0 ? allItems.slice(safeHidden) : allItems;
  const turns: TurnGroupSlice<T>[] = [];
  let currentTurn: TurnGroupSlice<T> | null = null;
  let nextUserTurnIndex = precedingUserCount;
  let latestUserTurnIndex: number | null =
    precedingUserCount > 0 ? precedingUserCount - 1 : null;

  for (let i = 0; i < visibleItems.length; i += 1) {
    const item = visibleItems[i]!;
    if (isUserItem(item)) {
      const turnIndex = nextUserTurnIndex;
      nextUserTurnIndex += 1;
      latestUserTurnIndex = turnIndex;
      currentTurn = {
        turnIndex,
        key: `turn-${turnIndex}`,
        isUserTurn: true,
        items: [item],
      };
      turns.push(currentTurn);
    } else if (currentTurn !== null) {
      currentTurn.items.push(item);
    } else {
      const preambleIndex = precedingUserCount - 1;
      currentTurn = {
        turnIndex: preambleIndex,
        key:
          preambleIndex >= 0 ? `turn-tail-${preambleIndex}` : "turn-preamble",
        isUserTurn: false,
        items: [item],
      };
      turns.push(currentTurn);
    }
  }

  return { turns, latestUserTurnIndex };
}

export function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Progressive-enhancement async scroll helper (`scroll-completion-effects`):
 * awaits the native Promise returned by `scrollTo()` when available, falling back
 * to `scrollend` + idle timer on engines where `scrollTo()` returns `undefined`.
 */
export function scrollToAsync(
  scroller: HTMLElement,
  options: ScrollToOptions,
): Promise<void> {
  const maybePromise = scroller.scrollTo(options) as unknown;
  if (maybePromise instanceof Promise) {
    return maybePromise.then(() => undefined);
  }
  if (options.behavior !== "smooth") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let timerId: number | undefined;
    const finish = () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      scroller.removeEventListener("scrollend", finish);
      scroller.removeEventListener("scroll", onScroll);
      resolve();
    };
    const onScroll = () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      timerId = window.setTimeout(finish, 110);
    };
    scroller.addEventListener("scrollend", finish, { once: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    timerId = window.setTimeout(finish, 140);
  });
}
