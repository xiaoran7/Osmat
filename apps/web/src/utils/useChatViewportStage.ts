import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  computeAwayFromBottomState, prefersReducedMotion, resolveReadingTop, scrollToAsync,
} from './chatViewportStage';
import { readMessageAnchor, readScrollPosition, saveScrollPosition } from './experienceContinuity';

interface ChatViewportParams {
  getScrollHost: () => HTMLElement | null;
  sessionScopeKey: string;
  hasItems: boolean;
  isLoading: boolean;
  isSearchActive?: boolean;
  contentVersion: number;
  submission?: number | string;
  historyStart?: number;
  trackMessages?: boolean;
}

function visibleMessage(host: HTMLElement) {
  const top = host.getBoundingClientRect().top;
  for (const card of host.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > top) return { id: Number(card.dataset.messageId), offset: rect.top - top };
  }
}

export function useOsmatChatViewportStage({
  getScrollHost, sessionScopeKey, hasItems, isLoading, isSearchActive = false, contentVersion, submission, historyStart, trackMessages,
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
    // While following, trimming the first turn must not masquerade as an upward scroll.
    if (host) host.style.overflowAnchor = top === null ? 'none' : '';
    const anchor = trackMessages && host && top !== null ? visibleMessage(host) : undefined;
    saveScrollPosition(sessionScopeKey, top, firstBlock.current, anchor);
  }, [getScrollHost, sessionScopeKey, trackMessages]);

  const notifyStreamingFrame = useCallback(() => {
    if (!ready || animation.current) return;
    const host = getScrollHost();
    if (!host) return;
    // Layout and stream callbacks can run before the pending native scroll event.
    const top = host.scrollTop;
    const maxTop = host.scrollHeight - host.clientHeight;
    const saved = resolveReadingTop(readingTop.current, lastTop.current, top, maxTop);
    remember(saved);
    const target = saved === null ? maxTop : Math.min(saved, maxTop);
    if (Math.abs(top - target) > 1) host.scrollTop = target;
    lastTop.current = host.scrollTop;
    const distFromBottom = maxTop - lastTop.current;
    setShowScrollToBottom(wasAway => saved !== null && computeAwayFromBottomState({ distFromBottom, wasAway }));
  }, [getScrollHost, ready, remember]);

  useLayoutEffect(() => {
    const host = getScrollHost();
    if (!host || !ready) return;
    readingTop.current = readScrollPosition(sessionScopeKey);
    host.style.overflowAnchor = readingTop.current === null ? 'none' : '';
    const anchor = trackMessages && readMessageAnchor(sessionScopeKey);
    if (anchor) {
      const card = host.querySelector(`[data-message-id="${anchor.id}"]`);
      if (card) {
        const offset = card.getBoundingClientRect().top - host.getBoundingClientRect().top;
        readingTop.current = Math.max(0, host.scrollTop + offset - anchor.offset);
      }
    }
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
    host.addEventListener('scroll', notifyStreamingFrame, { passive: true });
    host.addEventListener('wheel', interrupt, { passive: true });
    host.addEventListener('pointerdown', interrupt, { passive: true });
    return () => {
      host.style.overflowAnchor = '';
      observer?.disconnect();
      host.removeEventListener('scroll', notifyStreamingFrame);
      host.removeEventListener('wheel', interrupt);
      host.removeEventListener('pointerdown', interrupt);
      interrupt();
    };
  }, [getScrollHost, notifyStreamingFrame, ready, remember, sessionScopeKey, trackMessages]);

  useLayoutEffect(() => {
    if (!ready) return;
    if (submission !== undefined && submission !== previousSubmission.current) {
      remember(null);
      lastTop.current = getScrollHost()?.scrollTop ?? 0;
    }
    previousSubmission.current = submission;
    notifyStreamingFrame();
  }, [contentVersion, getScrollHost, notifyStreamingFrame, ready, remember, submission]);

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

  return { showScrollToBottom: ready && showScrollToBottom, notifyStreamingFrame, scrollToBottom };
}
