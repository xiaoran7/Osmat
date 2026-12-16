/**
 * Osmat — Shared Chat Viewport Stage React Hook (`useChatViewportStage.ts`).
 * Powers both Local Chat (`OsmatRemoteTimeline`) and Embedded AgentHub (`AgentHubMainStage`).
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  computeAwayFromBottomState,
  computeChatViewportStageMetrics,
  computePromptAnchorScrollTop,
  prefersReducedMotion,
  resolveScrollModeAfterUserScroll,
  scrollToAsync,
  type ChatScrollMode,
} from './chatViewportStage';
import { readScrollPosition, saveScrollPosition } from './experienceContinuity';

export interface UseOsmatChatViewportStageParams {
  getScrollHost: () => HTMLElement | null;
  sessionScopeKey: string;
  isMobile: boolean;
  hasItems: boolean;
  isLoading: boolean;
  isStreaming: boolean;
  isSearchActive?: boolean;
  contentVersion: number;
  latestUserTurnIndex: number | null;
  promptAnchorEpoch?: number;
  promptSelector: string;
  /** When true, automatically anchors whenever latestUserTurnIndex grows on an already-hydrated session. */
  autoAnchorOnNewUserTurn?: boolean;
}

export interface OsmatChatViewportStageHandle {
  scrollMode: ChatScrollMode;
  activeStageTurnIndex: number | null;
  showScrollToBottom: boolean;
  useInitialScrollTarget: boolean;
  handleHostScroll: (host: HTMLElement) => void;
  notifyStreamingFrame: () => void;
  scrollToBottom: () => void;
}

export function useOsmatChatViewportStage({
  getScrollHost,
  sessionScopeKey,
  isMobile,
  hasItems,
  isLoading,
  isStreaming,
  isSearchActive = false,
  contentVersion,
  latestUserTurnIndex,
  promptAnchorEpoch = 0,
  promptSelector,
  autoAnchorOnNewUserTurn = false,
}: UseOsmatChatViewportStageParams): OsmatChatViewportStageHandle {
  const [scrollMode, setScrollMode] = useState<ChatScrollMode>('follow');
  const [activeStageTurnIndex, setActiveStageTurnIndex] = useState<number | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [useInitialScrollTarget, setUseInitialScrollTarget] = useState(true);

  const scrollModeRef = useRef<ChatScrollMode>('follow');
  scrollModeRef.current = scrollMode;
  const activeStageRef = useRef<number | null>(null);
  activeStageRef.current = activeStageTurnIndex;

  const prevScrollTopRef = useRef(0);
  const awayFromBottomRef = useRef(false);
  const anchoredScrollTopRef = useRef<number | null>(null);
  const programmaticTokenRef = useRef(0);
  const isProgrammaticRef = useRef(false);
  const settledScopeRef = useRef<string>('');
  const hydratedScopeRef = useRef<string>('');
  const prevLatestTurnRef = useRef<number | null>(null);
  const preSendTurnRef = useRef<number>(-1);
  const waitingForNewTurnRef = useRef(false);
  const pendingAnchorScrollRef = useRef(false);
  const lastHandledEpochRef = useRef<number>(promptAnchorEpoch);
  const userInteractedRef = useRef(false);

  const syncStageCssVars = useCallback(
    (host: HTMLElement | null) => {
      if (!host) return;
      const metrics = computeChatViewportStageMetrics(host.clientHeight, isMobile);
      host.style.setProperty('--chat-stage-min-h', `${metrics.stageMinHeight}px`);
      host.style.setProperty('--chat-rest-cushion', `${isStreaming ? metrics.restCushion : 24}px`);
      host.style.setProperty('--chat-gutter', `${(host.offsetWidth - host.clientWidth) / 2}px`);
    },
    [isMobile, isStreaming],
  );

  // Sync live viewport height into CSS vars directly on the scroll host (zero React re-renders on resize).
  useEffect(() => {
    const host = getScrollHost();
    if (!host) return;
    syncStageCssVars(host);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncStageCssVars(host);
      if (!isSearchActive && scrollModeRef.current === 'follow' && !isProgrammaticRef.current && !userInteractedRef.current) {
        host.scrollTop = host.scrollHeight;
      }
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, [getScrollHost, sessionScopeKey, syncStageCssVars, isSearchActive]);

  // User wheel/touch/pointer gesture immediately cancels any programmatic scroll lock.
  useEffect(() => {
    const host = getScrollHost();
    if (!host) return;
    const yieldProgrammatic = () => {
      userInteractedRef.current = true;
      if (isProgrammaticRef.current) {
        programmaticTokenRef.current += 1;
        isProgrammaticRef.current = false;
      }
      setUseInitialScrollTarget(false);
    };
    host.addEventListener('wheel', yieldProgrammatic, { passive: true });
    host.addEventListener('touchstart', yieldProgrammatic, { passive: true });
    host.addEventListener('pointerdown', yieldProgrammatic, { passive: true });
    return () => {
      host.removeEventListener('wheel', yieldProgrammatic);
      host.removeEventListener('touchstart', yieldProgrammatic);
      host.removeEventListener('pointerdown', yieldProgrammatic);
    };
  }, [getScrollHost, sessionScopeKey]);

  // Reset per-session scroll & stage state when switching conversations.
  useEffect(() => {
    settledScopeRef.current = '';
    hydratedScopeRef.current = '';
    userInteractedRef.current = false;
    waitingForNewTurnRef.current = false;
    pendingAnchorScrollRef.current = false;
    prevLatestTurnRef.current = null;
    preSendTurnRef.current = -1;
    anchoredScrollTopRef.current = null;
    awayFromBottomRef.current = false;
    prevScrollTopRef.current = 0;
    isProgrammaticRef.current = false;
    programmaticTokenRef.current += 1;
    lastHandledEpochRef.current = promptAnchorEpoch;
    scrollModeRef.current = 'follow';
    activeStageRef.current = null;
    setScrollMode('follow');
    setActiveStageTurnIndex(null);
    setShowScrollToBottom(false);
    setUseInitialScrollTarget(true);
  }, [sessionScopeKey]);

  const armStageForTurn = useCallback((turnIndex: number) => {
    userInteractedRef.current = false;
    waitingForNewTurnRef.current = false;
    pendingAnchorScrollRef.current = true;
    scrollModeRef.current = 'anchored';
    activeStageRef.current = turnIndex;
    setScrollMode('anchored');
    setActiveStageTurnIndex(turnIndex);
    setShowScrollToBottom(false);
    setUseInitialScrollTarget(false);
  }, []);

  // Explicit prompt submission signal (used by AgentHubMainStage).
  useEffect(() => {
    if (promptAnchorEpoch === lastHandledEpochRef.current) return;
    lastHandledEpochRef.current = promptAnchorEpoch;
    userInteractedRef.current = false;
    scrollModeRef.current = 'anchored';
    setScrollMode('anchored');
    setShowScrollToBottom(false);
    setUseInitialScrollTarget(false);

    const priorTurn = prevLatestTurnRef.current ?? -1;
    preSendTurnRef.current = priorTurn;
    if (latestUserTurnIndex !== null && latestUserTurnIndex > priorTurn) {
      armStageForTurn(latestUserTurnIndex);
    } else {
      waitingForNewTurnRef.current = true;
      pendingAnchorScrollRef.current = false;
    }
  }, [promptAnchorEpoch, latestUserTurnIndex, armStageForTurn]);

  // Auto-detect new user turn in hydrated local sessions, or complete deferred arming / rollback cleanup.
  useEffect(() => {
    if (!sessionScopeKey) return;

    if (
      waitingForNewTurnRef.current &&
      latestUserTurnIndex !== null &&
      latestUserTurnIndex > preSendTurnRef.current
    ) {
      armStageForTurn(latestUserTurnIndex);
      prevLatestTurnRef.current = latestUserTurnIndex;
      return;
    }

    if (
      activeStageRef.current !== null &&
      (latestUserTurnIndex === null || latestUserTurnIndex < activeStageRef.current)
    ) {
      activeStageRef.current = null;
      setActiveStageTurnIndex(null);
      pendingAnchorScrollRef.current = false;
      waitingForNewTurnRef.current = false;
      prevLatestTurnRef.current = latestUserTurnIndex;
      return;
    }

    if (autoAnchorOnNewUserTurn && !isSearchActive) {
      if (hydratedScopeRef.current !== sessionScopeKey) {
        if (!isLoading) {
          hydratedScopeRef.current = sessionScopeKey;
          // Brand-new 1-turn session streaming right from Welcome screen: anchor cleanly at top.
          if (latestUserTurnIndex === 0 && isStreaming) {
            armStageForTurn(0);
          }
          prevLatestTurnRef.current = latestUserTurnIndex;
        }
        return;
      }
      const prevTurn = prevLatestTurnRef.current ?? -1;
      if (latestUserTurnIndex !== null && latestUserTurnIndex > prevTurn) {
        armStageForTurn(latestUserTurnIndex);
      }
    }

    prevLatestTurnRef.current = latestUserTurnIndex;
  }, [
    sessionScopeKey,
    latestUserTurnIndex,
    isLoading,
    isStreaming,
    isSearchActive,
    autoAnchorOnNewUserTurn,
    armStageForTurn,
  ]);

  useLayoutEffect(() => {
    if (isStreaming || activeStageTurnIndex === null) return;
    activeStageRef.current = null;
    pendingAnchorScrollRef.current = false;
    anchoredScrollTopRef.current = null;
    setActiveStageTurnIndex(null);
    if (scrollModeRef.current === 'anchored' && !userInteractedRef.current) {
      scrollModeRef.current = 'follow';
      setScrollMode('follow');
      awayFromBottomRef.current = false;
      setShowScrollToBottom(false);
    }
  }, [isStreaming, activeStageTurnIndex]);

  // Smoothly glide newly submitted prompt to upper ~20% anchor with ~80% open live stage below.
  useLayoutEffect(() => {
    if (!pendingAnchorScrollRef.current || activeStageTurnIndex === null || isSearchActive) return;
    const host = getScrollHost();
    if (!host) return;
    const turnNode = host.querySelector<HTMLElement>(`[data-turn-index="${activeStageTurnIndex}"]`);
    if (!turnNode) return;

    pendingAnchorScrollRef.current = false;
    syncStageCssVars(host);

    const promptNode = turnNode.querySelector<HTMLElement>(promptSelector) ?? turnNode;
    const hostRect = host.getBoundingClientRect();
    const promptRect = promptNode.getBoundingClientRect();
    const promptOffsetTop = promptRect.top - hostRect.top + host.scrollTop;
    const maxScrollTop = Math.max(0, host.scrollHeight - host.clientHeight);
    const targetTop = computePromptAnchorScrollTop({
      viewportHeight: host.clientHeight,
      promptOffsetTop,
      promptHeight: promptRect.height,
      maxScrollTop,
      isMobile,
    });

    anchoredScrollTopRef.current = targetTop;
    if (Math.abs(targetTop - host.scrollTop) <= 2) {
      prevScrollTopRef.current = host.scrollTop;
      return;
    }

    const token = ++programmaticTokenRef.current;
    isProgrammaticRef.current = true;
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'instant' : 'smooth';
    void scrollToAsync(host, { top: targetTop, behavior }).then(() => {
      if (programmaticTokenRef.current !== token) return;
      isProgrammaticRef.current = false;
      prevScrollTopRef.current = host.scrollTop;
      if (sessionScopeKey) saveScrollPosition(sessionScopeKey, host.scrollTop);
      const dist = Math.max(0, host.scrollHeight - host.scrollTop - host.clientHeight);
      const nextAway = computeAwayFromBottomState({
        distFromBottom: dist,
        wasAway: awayFromBottomRef.current,
      });
      awayFromBottomRef.current = nextAway;
      setShowScrollToBottom(nextAway);
    });
  }, [
    activeStageTurnIndex,
    contentVersion,
    getScrollHost,
    isMobile,
    isSearchActive,
    promptSelector,
    sessionScopeKey,
    syncStageCssVars,
  ]);

  // Initial load of a settled conversation ("长对话刚解析完"):
  // restore mid-thread saved position if user left scrolled up; otherwise snap cleanly to bottom.
  useEffect(() => {
    if (!sessionScopeKey || !hasItems || isLoading || isSearchActive) return;
    if (settledScopeRef.current === sessionScopeKey) return;
    const host = getScrollHost();
    if (!host) return;
    settledScopeRef.current = sessionScopeKey;
    syncStageCssVars(host);

    if (scrollModeRef.current !== 'follow' || userInteractedRef.current) return;

    const saved = readScrollPosition(sessionScopeKey);
    const savedDist = saved !== null ? host.scrollHeight - saved - host.clientHeight : 0;
    if (saved !== null && savedDist > 96) {
      host.scrollTop = saved;
      prevScrollTopRef.current = saved;
      scrollModeRef.current = 'paused';
      awayFromBottomRef.current = true;
      setScrollMode('paused');
      setShowScrollToBottom(true);
      setUseInitialScrollTarget(false);
      return;
    }

    const snapBottom = () => {
      const el = getScrollHost();
      if (!el || scrollModeRef.current !== 'follow' || userInteractedRef.current) return;
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      awayFromBottomRef.current = false;
      setShowScrollToBottom(false);
    };

    snapBottom();
    const raf = window.requestAnimationFrame(snapBottom);
    const timer = window.setTimeout(snapBottom, 180);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [sessionScopeKey, hasItems, isLoading, isSearchActive, getScrollHost, syncStageCssVars]);

  const notifyStreamingFrame = useCallback(() => {
    if (isSearchActive || isProgrammaticRef.current) return;
    const host = getScrollHost();
    if (!host) return;
    if (scrollModeRef.current === 'follow') {
      host.scrollTop = host.scrollHeight;
      prevScrollTopRef.current = host.scrollTop;
      if (awayFromBottomRef.current) {
        awayFromBottomRef.current = false;
        setShowScrollToBottom(false);
      }
    } else if (scrollModeRef.current === 'anchored') {
      const dist = Math.max(0, host.scrollHeight - host.scrollTop - host.clientHeight);
      const nextAway = computeAwayFromBottomState({
        distFromBottom: dist,
        wasAway: awayFromBottomRef.current,
      });
      if (nextAway !== awayFromBottomRef.current) {
        awayFromBottomRef.current = nextAway;
        setShowScrollToBottom(nextAway);
      }
    }
  }, [getScrollHost, isSearchActive]);

  // Content growth follow/overflow check for non-ephemeral item additions.
  useEffect(() => {
    if (!hasItems || isSearchActive) return;
    const raf = window.requestAnimationFrame(notifyStreamingFrame);
    return () => window.cancelAnimationFrame(raf);
  }, [contentVersion, isStreaming, hasItems, isSearchActive, notifyStreamingFrame]);

  const handleHostScroll = useCallback(
    (host: HTMLElement) => {
      const currentTop = host.scrollTop;
      const deltaY = currentTop - prevScrollTopRef.current;
      prevScrollTopRef.current = currentTop;

      if (sessionScopeKey && host.scrollHeight > host.clientHeight + 4) {
        saveScrollPosition(sessionScopeKey, currentTop);
      }
      if (isProgrammaticRef.current) return;

      const dist = Math.max(0, host.scrollHeight - currentTop - host.clientHeight);
      const nextMode = resolveScrollModeAfterUserScroll({
        currentMode: scrollModeRef.current,
        distFromBottom: dist,
        scrollTop: currentTop,
        anchoredScrollTop: anchoredScrollTopRef.current,
        deltaY,
      });
      if (nextMode !== scrollModeRef.current) {
        scrollModeRef.current = nextMode;
        setScrollMode(nextMode);
      }

      const nextAway =
        nextMode === 'follow'
          ? false
          : computeAwayFromBottomState({
              distFromBottom: dist,
              wasAway: awayFromBottomRef.current,
            });
      if (nextAway !== awayFromBottomRef.current) {
        awayFromBottomRef.current = nextAway;
        setShowScrollToBottom(nextAway);
      }
    },
    [sessionScopeKey],
  );

  const scrollToBottom = useCallback(() => {
    const host = getScrollHost();
    if (!host) return;
    userInteractedRef.current = false;
    scrollModeRef.current = 'follow';
    awayFromBottomRef.current = false;
    setScrollMode('follow');
    setShowScrollToBottom(false);
    setUseInitialScrollTarget(false);

    const token = ++programmaticTokenRef.current;
    isProgrammaticRef.current = true;
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'instant' : 'smooth';
    void scrollToAsync(host, { top: host.scrollHeight, behavior }).then(() => {
      if (programmaticTokenRef.current !== token) return;
      host.scrollTop = host.scrollHeight;
      isProgrammaticRef.current = false;
      prevScrollTopRef.current = host.scrollTop;
      if (sessionScopeKey) saveScrollPosition(sessionScopeKey, host.scrollTop);
    });
  }, [getScrollHost, sessionScopeKey]);

  return {
    scrollMode,
    activeStageTurnIndex,
    showScrollToBottom,
    useInitialScrollTarget,
    handleHostScroll,
    notifyStreamingFrame,
    scrollToBottom,
  };
}
