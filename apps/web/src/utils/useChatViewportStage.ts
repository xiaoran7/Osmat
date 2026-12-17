import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  computeAwayFromBottomState, prefersReducedMotion, resolveScrollModeAfterUserScroll, scrollToAsync,
  type ChatScrollMode,
} from './chatViewportStage';
import { readScrollPosition, saveScrollPosition } from './experienceContinuity';

interface ChatViewportParams {
  getScrollHost: () => HTMLElement | null;
  sessionScopeKey: string;
  hasItems: boolean;
  isLoading: boolean;
  isSearchActive?: boolean;
  contentVersion: number;
  submission?: number;
}

export function useOsmatChatViewportStage({
  getScrollHost, sessionScopeKey, hasItems, isLoading, isSearchActive = false, contentVersion, submission = 0,
}: ChatViewportParams) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const mode = useRef<ChatScrollMode>('follow');
  const lastTop = useRef(0);
  const previousSubmission = useRef(submission);
  const animation = useRef<Promise<unknown> | null>(null);
  const ready = Boolean(sessionScopeKey && hasItems && !isLoading && !isSearchActive);

  const follow = useCallback((host: HTMLElement) => {
    mode.current = 'follow';
    host.scrollTop = host.scrollHeight;
    lastTop.current = host.scrollTop;
    setShowScrollToBottom(false);
  }, []);

  const notifyStreamingFrame = useCallback(() => {
    if (!ready || animation.current) return;
    const host = getScrollHost();
    if (!host) return;
    if (mode.current === 'follow') {
      follow(host);
    } else {
      const distFromBottom = host.scrollHeight - host.clientHeight - host.scrollTop;
      setShowScrollToBottom(wasAway => computeAwayFromBottomState({ distFromBottom, wasAway }));
    }
  }, [follow, getScrollHost, ready]);

  useLayoutEffect(() => {
    const host = getScrollHost();
    if (!host || !ready) return;
    const saved = readScrollPosition(sessionScopeKey);
    previousSubmission.current = submission;
    const measure = () => host.style.setProperty('--chat-gutter', `${(host.offsetWidth - host.clientWidth) / 2}px`);
    measure();
    if (saved !== null && host.scrollHeight - host.clientHeight - saved > 96) {
      mode.current = 'paused';
      host.scrollTop = saved;
      lastTop.current = host.scrollTop;
      setShowScrollToBottom(true);
    } else {
      follow(host);
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      measure();
      notifyStreamingFrame();
    });
    observer?.observe(host);
    const timeline = host.querySelector('.ah-stage-inner, .remote-timeline');
    if (timeline) observer?.observe(timeline);
    const interrupt = () => {
      if (!animation.current) return;
      animation.current = null;
      host.scrollTo({ top: host.scrollTop, behavior: 'instant' });
    };
    host.addEventListener('wheel', interrupt, { passive: true });
    host.addEventListener('pointerdown', interrupt, { passive: true });
    return () => {
      observer?.disconnect();
      host.removeEventListener('wheel', interrupt);
      host.removeEventListener('pointerdown', interrupt);
      interrupt();
    };
  }, [follow, getScrollHost, notifyStreamingFrame, ready, sessionScopeKey]);

  useLayoutEffect(() => {
    if (!ready) return;
    if (submission !== previousSubmission.current) {
      previousSubmission.current = submission;
      mode.current = 'follow';
    }
    notifyStreamingFrame();
  }, [contentVersion, notifyStreamingFrame, ready, submission]);

  const handleHostScroll = useCallback((host: HTMLElement) => {
    if (!ready || animation.current) return;
    const scrollTop = host.scrollTop;
    const distFromBottom = Math.max(0, host.scrollHeight - host.clientHeight - scrollTop);
    mode.current = resolveScrollModeAfterUserScroll({
      currentMode: mode.current, distFromBottom, scrollTop, anchoredScrollTop: null, deltaY: scrollTop - lastTop.current,
    });
    lastTop.current = scrollTop;
    saveScrollPosition(sessionScopeKey, mode.current === 'paused' ? scrollTop : null);
    setShowScrollToBottom(wasAway => mode.current === 'paused' && computeAwayFromBottomState({ distFromBottom, wasAway }));
  }, [ready, sessionScopeKey]);

  const scrollToBottom = useCallback(() => {
    const host = getScrollHost();
    if (!host) return;
    mode.current = 'follow';
    saveScrollPosition(sessionScopeKey, null);
    setShowScrollToBottom(false);
    const scroll = scrollToAsync(host, { top: host.scrollHeight, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    animation.current = scroll;
    void scroll.then(() => {
      if (animation.current !== scroll) return;
      animation.current = null;
      follow(host);
    });
  }, [follow, getScrollHost, sessionScopeKey]);

  return { showScrollToBottom: ready && showScrollToBottom, handleHostScroll, notifyStreamingFrame, scrollToBottom };
}
