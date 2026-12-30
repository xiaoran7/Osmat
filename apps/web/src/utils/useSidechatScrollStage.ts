/**
 * Osmat — Sidechat Scroll Stage (`useSidechatScrollStage.ts`).
 * Component-scoped reading position guard and Jump-to-Latest controller for `.sidechat-log`.
 * Author: Tanner
 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  computeAwayFromBottomState,
  DETAIL_SCROLL_SELECTOR,
  isBrowserShrinkClamp,
  prefersReducedMotion,
  resolveBottomEpsilon,
  resolveReadingTop,
  scrollToAsync,
  shouldPauseFollowForClick,
  shouldPauseFollowForInnerScroll,
} from './chatViewportStage';
import { handoffJumpToLatestFocus } from './readingControlFocus';
import { getActiveCssZoom } from './tauriHostBridge';
import { isProgrammaticInnerScroll } from './toolOutputWindow';

interface SidechatScrollStageParams {
  logRef: RefObject<HTMLDivElement | null>;
  host: HTMLDivElement | null;
  hasContent: boolean;
  contentVersion: string;
}

export function useSidechatScrollStage({
  logRef,
  host,
  hasContent,
  contentVersion,
}: SidechatScrollStageParams) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const readingTopRef = useRef<number | null>(null);
  const lastTopRef = useRef(0);
  const animationRef = useRef<Promise<unknown> | null>(null);
  const hasContentRef = useRef(hasContent);
  hasContentRef.current = hasContent;

  const syncViewport = useCallback(() => {
    if (animationRef.current) return;
    const el = logRef.current;
    if (!el) return;
    if (!hasContentRef.current) {
      readingTopRef.current = null;
      lastTopRef.current = 0;
      setShowScrollToBottom(false);
      return;
    }
    if (!el.clientHeight) return;
    const top = el.scrollTop;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const epsilon = resolveBottomEpsilon(getActiveCssZoom());
    const shrinkClamped = isBrowserShrinkClamp(lastTopRef.current, top, maxTop, epsilon);
    const saved = resolveReadingTop(readingTopRef.current, lastTopRef.current, top, maxTop, epsilon);
    readingTopRef.current = saved;
    const target = saved === null ? maxTop : Math.min(saved, maxTop);
    if (!shrinkClamped && Math.abs(top - target) > epsilon) {
      el.scrollTop = target;
    }
    lastTopRef.current = el.scrollTop;
    const distFromBottom = Math.max(0, maxTop - lastTopRef.current);
    setShowScrollToBottom((wasAway) => saved !== null && computeAwayFromBottomState({ distFromBottom, wasAway }));
  }, [logRef]);

  useLayoutEffect(() => {
    const el = logRef.current;
    if (!host || !el) return;
    el.style.overflowAnchor = 'none';
    if (!hasContentRef.current) {
      readingTopRef.current = null;
      lastTopRef.current = 0;
      setShowScrollToBottom(false);
    } else if (el.clientHeight > 0) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const target = readingTopRef.current === null ? maxTop : Math.min(readingTopRef.current, maxTop);
      el.scrollTop = target;
      lastTopRef.current = el.scrollTop;
      const distFromBottom = Math.max(0, maxTop - lastTopRef.current);
      setShowScrollToBottom((wasAway) => readingTopRef.current !== null && computeAwayFromBottomState({ distFromBottom, wasAway }));
    } else {
      lastTopRef.current = el.scrollTop;
    }

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      syncViewport();
    });
    observer?.observe(el);

    const interrupt = (event?: Event) => {
      if (!animationRef.current) return;
      animationRef.current = null;
      el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
      if (!event) return;
      lastTopRef.current = el.scrollTop;
      readingTopRef.current = el.scrollTop;
      syncViewport();
    };
    const pauseAtCurrentTop = (event: Event) => {
      interrupt(event);
      lastTopRef.current = el.scrollTop;
      readingTopRef.current = el.scrollTop;
    };
    const onDetailsClick = (event: Event) => {
      const target = event.target;
      if (target === el || !(target instanceof Element) || !shouldPauseFollowForClick(target)) return;
      pauseAtCurrentTop(event);
    };
    const onDetailsScroll = (event: Event) => {
      const target = event.target;
      if (target === el || !(target instanceof Element) || !target.closest(DETAIL_SCROLL_SELECTOR)) return;
      if (isProgrammaticInnerScroll(target) || !shouldPauseFollowForInnerScroll(target)) return;
      pauseAtCurrentTop(event);
    };

    el.addEventListener('click', onDetailsClick, true);
    el.addEventListener('scroll', onDetailsScroll, true);
    el.addEventListener('scroll', syncViewport, { passive: true });
    el.addEventListener('wheel', interrupt, { passive: true });
    el.addEventListener('pointerdown', interrupt, { passive: true });

    return () => {
      el.style.overflowAnchor = '';
      observer?.disconnect();
      el.removeEventListener('click', onDetailsClick, true);
      el.removeEventListener('scroll', onDetailsScroll, true);
      el.removeEventListener('scroll', syncViewport);
      el.removeEventListener('wheel', interrupt);
      el.removeEventListener('pointerdown', interrupt);
      interrupt();
      lastTopRef.current = 0;
    };
  }, [host, logRef, syncViewport]);

  useLayoutEffect(() => {
    if (!hasContent) {
      animationRef.current = null;
      readingTopRef.current = null;
      lastTopRef.current = 0;
      setShowScrollToBottom(false);
      return;
    }
    if (!host) return;
    syncViewport();
  }, [contentVersion, hasContent, host, syncViewport]);

  const scrollToBottom = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    handoffJumpToLatestFocus(el);
    readingTopRef.current = null;
    setShowScrollToBottom(false);
    const scroll = scrollToAsync(el, { top: el.scrollHeight, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    animationRef.current = scroll;
    void scroll.then(() => {
      if (animationRef.current !== scroll) return;
      animationRef.current = null;
      lastTopRef.current = el.scrollTop;
      syncViewport();
    });
  }, [logRef, syncViewport]);

  return {
    showScrollToBottom: hasContent && showScrollToBottom,
    scrollToBottom,
  };
}
