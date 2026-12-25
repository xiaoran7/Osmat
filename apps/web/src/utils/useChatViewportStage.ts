import { useCallback, useLayoutEffect, useRef, useState } from 'react';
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
import { getActiveCssZoom } from './tauriHostBridge';
import { readMessageAnchor, readScrollPosition, saveScrollPosition } from './experienceContinuity';

export interface AnchorCaptureSpec {
  preferredId?: string | null;
  sourceId?: string | null;
  targetId?: string | null;
}

interface ChatViewportParams {
  getScrollHost: () => HTMLElement | null;
  sessionScopeKey: string;
  hasItems: boolean;
  isLoading: boolean;
  isSearchActive?: boolean;
  contentVersion: number | string;
  submission?: number | string;
  historyStart?: number;
}

function findMessageCard(host: HTMLElement, id: string | number): HTMLElement | null {
  const raw = String(id);
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(raw)
    : raw.replace(/["\\]/g, '\\$&');
  return host.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
}

function measureCardOffset(host: HTMLElement, card: HTMLElement): number {
  return (card.getBoundingClientRect().top - host.getBoundingClientRect().top) / getActiveCssZoom();
}

function visibleMessage(host: HTMLElement) {
  const { top, bottom } = host.getBoundingClientRect();
  for (const card of host.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = card.getBoundingClientRect();
    if (rect.height && rect.bottom > top && rect.top < bottom && card.dataset.messageId) {
      return { id: card.dataset.messageId, offset: (rect.top - top) / getActiveCssZoom() };
    }
  }
}

function resolveCapturedAnchor(host: HTMLElement, spec?: AnchorCaptureSpec) {
  if (spec?.preferredId) {
    const preferredCard = findMessageCard(host, spec.preferredId);
    if (preferredCard?.offsetHeight) {
      return { id: spec.preferredId, offset: measureCardOffset(host, preferredCard) };
    }
  }
  if (spec?.sourceId) {
    const sourceCard = findMessageCard(host, spec.sourceId);
    if (sourceCard?.offsetHeight) {
      return { id: spec.targetId || spec.sourceId, offset: measureCardOffset(host, sourceCard) };
    }
  }
  return visibleMessage(host);
}

export function useOsmatChatViewportStage({
  getScrollHost, sessionScopeKey, hasItems, isLoading, isSearchActive = false, contentVersion, submission, historyStart,
}: ChatViewportParams) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const readingTop = useRef<number | null>(null);
  const firstBlock = useRef(historyStart);
  firstBlock.current = historyStart;
  const lastTop = useRef(0);
  const previousSubmission = useRef(submission);
  const animation = useRef<Promise<unknown> | null>(null);
  const ready = Boolean(sessionScopeKey && hasItems && !isLoading && !isSearchActive);

  const remember = useCallback((top: number | null) => {
    if (readingTop.current === top) return;
    readingTop.current = top;
    const host = getScrollHost();
    const anchor = host && top !== null ? visibleMessage(host) : undefined;
    saveScrollPosition(sessionScopeKey, top, firstBlock.current, anchor);
  }, [getScrollHost, sessionScopeKey]);

  const notifyStreamingFrame = useCallback(() => {
    if (!ready || animation.current) return;
    const host = getScrollHost();
    if (!host?.clientHeight) return;
    // Layout and stream callbacks can run before the pending native scroll event.
    const top = host.scrollTop;
    const maxTop = host.scrollHeight - host.clientHeight;
    const zoom = getActiveCssZoom();
    const epsilon = resolveBottomEpsilon(zoom);
    const shrinkClamped = isBrowserShrinkClamp(lastTop.current, top, maxTop, epsilon);
    let saved = resolveReadingTop(readingTop.current, lastTop.current, top, maxTop, epsilon);
    // A snapshot, width change, or shrink clamp can move a row without user scroll.
    if (saved !== null && (top === lastTop.current || shrinkClamped)) {
      const anchor = readMessageAnchor(sessionScopeKey);
      const card = anchor && findMessageCard(host, anchor.id);
      if (anchor && card?.offsetHeight) {
        const offset = card.getBoundingClientRect().top - host.getBoundingClientRect().top;
        const restoredTop = Math.max(0, top + offset / zoom - anchor.offset);
        saved = shrinkClamped && restoredTop >= maxTop - epsilon ? null : restoredTop;
      } else if (shrinkClamped && saved > maxTop && host.querySelector('[data-message-id]')) {
        saved = null;
      }
    }
    const target = saved === null ? maxTop : Math.min(saved, maxTop);
    if (Math.abs(top - target) > epsilon) host.scrollTop = target;
    remember(saved);
    lastTop.current = host.scrollTop;
    const distFromBottom = maxTop - lastTop.current;
    setShowScrollToBottom(wasAway => saved !== null && computeAwayFromBottomState({ distFromBottom, wasAway }));
  }, [getScrollHost, ready, remember, sessionScopeKey]);

  useLayoutEffect(() => {
    const host = getScrollHost();
    if (!host || !ready) return;
    readingTop.current = readScrollPosition(sessionScopeKey);
    host.style.overflowAnchor = 'none';
    lastTop.current = host.scrollTop;
    previousSubmission.current = submission;
    const measure = () => host.style.setProperty('--chat-gutter', `${(host.offsetWidth - host.clientWidth) / 2}px`);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      measure();
      notifyStreamingFrame();
    });
    observer?.observe(host);
    const timeline = host.querySelector('.ah-stage-inner, .remote-timeline, .dovet-stream-body');
    if (timeline) observer?.observe(timeline);
    const interrupt = (event?: Event) => {
      if (!animation.current) return;
      animation.current = null;
      host.scrollTo({ top: host.scrollTop, behavior: 'instant' });
      if (!event) return;
      lastTop.current = host.scrollTop;
      remember(lastTop.current);
      notifyStreamingFrame();
    };
    const pauseAtCurrentTop = (event: Event) => {
      interrupt(event);
      lastTop.current = host.scrollTop;
      remember(host.scrollTop);
    };
    const readDetailsClick = (event: Event) => {
      const target = event.target;
      if (target === host || !(target instanceof Element) || !shouldPauseFollowForClick(target)) return;
      // Reading a disclosure pauses follow even at the live edge.
      pauseAtCurrentTop(event);
    };
    const readDetailsScroll = (event: Event) => {
      const target = event.target;
      if (target === host || !(target instanceof Element) || !target.closest(DETAIL_SCROLL_SELECTOR)) return;
      // Scrolling vertically overflowing output pauses follow even at the live edge;
      // ignore pure horizontal scrolls on non-vertically-overflowing blocks.
      if (!shouldPauseFollowForInnerScroll(target)) return;
      pauseAtCurrentTop(event);
    };
    host.addEventListener('click', readDetailsClick, true);
    host.addEventListener('scroll', readDetailsScroll, true);
    host.addEventListener('scroll', notifyStreamingFrame, { passive: true });
    host.addEventListener('wheel', interrupt, { passive: true });
    host.addEventListener('pointerdown', interrupt, { passive: true });
    return () => {
      host.style.overflowAnchor = '';
      observer?.disconnect();
      host.removeEventListener('click', readDetailsClick, true);
      host.removeEventListener('scroll', readDetailsScroll, true);
      host.removeEventListener('scroll', notifyStreamingFrame);
      host.removeEventListener('wheel', interrupt);
      host.removeEventListener('pointerdown', interrupt);
      interrupt();
    };
  }, [getScrollHost, notifyStreamingFrame, ready, remember, sessionScopeKey]);

  useLayoutEffect(() => {
    if (!ready) return;
    if (submission !== undefined && submission !== previousSubmission.current) {
      animation.current = null;
      remember(null);
      lastTop.current = getScrollHost()?.scrollTop ?? 0;
    }
    previousSubmission.current = submission;
    notifyStreamingFrame();
  }, [contentVersion, getScrollHost, historyStart, notifyStreamingFrame, ready, remember, sessionScopeKey, submission]);

  // Capture a surviving row (or the first visible row) before mounting earlier turns or switching branches.
  const keepAnchorPosition = useCallback((spec?: AnchorCaptureSpec, start?: number) => {
    const host = getScrollHost();
    if (!host) return;
    if (start !== undefined) firstBlock.current = start;
    animation.current = null;
    lastTop.current = host.scrollTop;
    readingTop.current = host.scrollTop;
    saveScrollPosition(
      sessionScopeKey,
      host.scrollTop,
      firstBlock.current,
      resolveCapturedAnchor(host, spec),
    );
  }, [getScrollHost, sessionScopeKey]);

  const keepHistoryPosition = useCallback((start?: number) => {
    keepAnchorPosition(undefined, start);
  }, [keepAnchorPosition]);

  const jumpToMessage = useCallback((entryId: string, historyStart?: number): boolean => {
    const host = getScrollHost();
    if (!host || !host.clientHeight || !ready || !entryId) return false;
    const targetEl = findMessageCard(host, entryId);
    if (!targetEl) return false;
    const hostRect = host.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const zoom = getActiveCssZoom();
    const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
    const targetTopInHost = host.scrollTop + (targetRect.top - hostRect.top) / zoom;
    const centeredTop = targetTopInHost - Math.max(0, (host.clientHeight - targetRect.height / zoom) / 2);
    const targetTop = Math.max(0, Math.min(Math.round(centeredTop), maxTop));
    const scroll = scrollToAsync(host, { top: targetTop, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    animation.current = scroll;
    void scroll.then(() => {
      if (animation.current !== scroll) return;
      animation.current = null;
      keepHistoryPosition(historyStart);
      const distFromBottom = Math.max(0, host.scrollHeight - host.clientHeight - host.scrollTop);
      setShowScrollToBottom(wasAway => computeAwayFromBottomState({ distFromBottom, wasAway }));
    });
    return true;
  }, [getScrollHost, keepHistoryPosition, ready]);

  const scrollToBottom = useCallback(() => {
    const host = getScrollHost();
    if (!host) return;
    remember(null);
    setShowScrollToBottom(false);
    const scroll = scrollToAsync(host, { top: host.scrollHeight, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    animation.current = scroll;
    void scroll.then(() => {
      if (animation.current !== scroll) return;
      animation.current = null;
      lastTop.current = host.scrollTop;
      notifyStreamingFrame();
    });
  }, [getScrollHost, notifyStreamingFrame, remember]);

  return {
    showScrollToBottom: ready && showScrollToBottom,
    notifyStreamingFrame,
    scrollToBottom,
    keepHistoryPosition,
    keepAnchorPosition,
    jumpToMessage,
  };
}
