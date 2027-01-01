import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  captureVisibleAnchors,
  chatComposerDock,
  chatReadingHeight,
  findMessageCard,
  measureCardOffset,
  measureComposerOverlap,
  resolveAnchorChain,
  type ViewportAnchorCandidate,
} from './chatViewportAnchors';
import {
  compensateHostTopShift,
  computeAwayFromBottomState,
  DETAIL_SCROLL_SELECTOR,
  isBrowserShrinkClamp,
  isInExternalDetailScope,
  markProgrammaticScrollTop,
  prefersReducedMotion,
  resolveBottomEpsilon,
  resolveReadingTop,
  scrollToAsync,
  shouldPauseFollowForClick,
  shouldPauseFollowForInnerScroll,
} from './chatViewportStage';
import { getActiveCssZoom } from './tauriHostBridge';
import { readMessageAnchor, readScrollPosition, saveScrollPosition } from './experienceContinuity';
import { isProgrammaticInnerScroll } from './toolOutputWindow';
import { handoffJumpToLatestFocus } from './readingControlFocus';

export interface AnchorCaptureSpec {
  preferredId?: string | null;
  sourceId?: string | null;
  targetId?: string | null;
}

interface ChatViewportParams {
  getScrollHost: () => HTMLElement | null;
  getExternalDetailContainer?: () => HTMLElement | null;
  sessionScopeKey: string;
  hasItems: boolean;
  isLoading: boolean;
  isSearchActive?: boolean;
  contentVersion: number | string;
  submission?: number | string;
  historyStart?: number;
}

function resolveCapturedAnchor(
  host: HTMLElement,
  zoom: number,
  spec?: AnchorCaptureSpec,
  fallbackPrimary?: ViewportAnchorCandidate,
): ViewportAnchorCandidate | undefined {
  if (spec?.preferredId) {
    const preferredCard = findMessageCard(host, spec.preferredId);
    if (preferredCard?.offsetHeight) {
      return { id: spec.preferredId, offset: measureCardOffset(host, preferredCard, zoom) };
    }
  }
  if (spec?.sourceId) {
    const sourceCard = findMessageCard(host, spec.sourceId);
    if (sourceCard?.offsetHeight) {
      return { id: spec.targetId || spec.sourceId, offset: measureCardOffset(host, sourceCard, zoom) };
    }
  }
  return fallbackPrimary;
}

export function useOsmatChatViewportStage({
  getScrollHost, getExternalDetailContainer, sessionScopeKey, hasItems, isLoading, isSearchActive = false, contentVersion, submission, historyStart,
}: ChatViewportParams) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const readingTop = useRef<number | null>(null);
  const fallbackAnchors = useRef<ViewportAnchorCandidate[]>([]);
  const firstBlock = useRef(historyStart);
  firstBlock.current = historyStart;
  const lastTop = useRef(0);
  const lastHostTop = useRef<number | null>(null);
  const previousSubmission = useRef(submission);
  const animation = useRef<Promise<unknown> | null>(null);
  const ready = Boolean(sessionScopeKey && hasItems && !isLoading && !isSearchActive);

  const remember = useCallback((top: number | null, force = false) => {
    if (!force && readingTop.current === top) return;
    readingTop.current = top;
    const host = getScrollHost();
    const chain = host && top !== null ? captureVisibleAnchors(host, getActiveCssZoom()) : [];
    fallbackAnchors.current = chain;
    saveScrollPosition(sessionScopeKey, top, firstBlock.current, chain[0]);
  }, [getScrollHost, sessionScopeKey]);

  const notifyStreamingFrame = useCallback(() => {
    if (!ready || animation.current) return;
    const host = getScrollHost();
    if (!host?.clientHeight) return;
    // Layout and stream callbacks can run before the pending native scroll event.
    const top = host.scrollTop;
    const maxTop = host.scrollHeight - host.clientHeight;
    const zoom = getActiveCssZoom();
    const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const rawHostTop = host.getBoundingClientRect().top;
    const currentHostTop = Number.isFinite(rawHostTop) ? rawHostTop / safeZoom : null;
    const prevHostTop = lastHostTop.current;
    const hostTopDelta = prevHostTop !== null && currentHostTop !== null ? currentHostTop - prevHostTop : 0;
    if (currentHostTop !== null) lastHostTop.current = currentHostTop;
    const epsilon = resolveBottomEpsilon(zoom);
    const shrinkClamped = isBrowserShrinkClamp(lastTop.current, top, maxTop, epsilon);
    let saved = resolveReadingTop(readingTop.current, lastTop.current, top, maxTop, epsilon);
    let resolvedFallback = false;
    let hostShifted = false;
    // A snapshot, width change, or shrink clamp can move a row without user scroll.
    if (saved !== null && (top === lastTop.current || shrinkClamped)) {
      const primaryAnchor = readMessageAnchor(sessionScopeKey);
      const resolved = resolveAnchorChain(host, primaryAnchor, fallbackAnchors.current);
      let anchorOffset: number | undefined;
      if (resolved) {
        resolvedFallback = !primaryAnchor || String(resolved.anchor.id) !== String(primaryAnchor.id);
        const { card, anchor } = resolved;
        const block = anchor.blockIndex !== undefined && typeof card.querySelectorAll === 'function'
          ? card.querySelectorAll<HTMLElement>('.remote-md-content > *')[anchor.blockIndex]
          : undefined;
        const useBlock = block?.offsetHeight && anchor.blockOffset !== undefined;
        const targetOffset = useBlock ? anchor.blockOffset! : anchor.offset;
        const offset = measureCardOffset(host, useBlock ? block : card, zoom);
        const restoredTop = Math.max(0, top + offset - targetOffset);
        saved = shrinkClamped ? Math.min(restoredTop, Math.max(0, maxTop)) : restoredTop;
        anchorOffset = targetOffset;
      } else if (shrinkClamped && saved > maxTop && host.querySelector('[data-message-id]')) {
        saved = Math.max(0, maxTop);
      }
      if (Math.abs(hostTopDelta) > 0.5) {
        const compensated = compensateHostTopShift(saved, maxTop, hostTopDelta, anchorOffset);
        if (compensated !== saved) {
          saved = compensated;
          hostShifted = true;
        }
      }
    }
    const target = saved === null ? maxTop : Math.min(saved, maxTop);
    const didWriteScrollTop = Math.abs(top - target) > epsilon;
    if (didWriteScrollTop) host.scrollTop = target;
    if (didWriteScrollTop || shrinkClamped) {
      markProgrammaticScrollTop(host, host.scrollTop);
    }
    remember(saved, resolvedFallback || hostShifted);
    if (saved !== null && saved <= maxTop + epsilon && fallbackAnchors.current.length === 0) {
      fallbackAnchors.current = captureVisibleAnchors(host, zoom);
    }
    lastTop.current = host.scrollTop;
    const distFromBottom = maxTop - lastTop.current;
    setShowScrollToBottom(wasAway => saved !== null && computeAwayFromBottomState({ distFromBottom, wasAway }));
  }, [getScrollHost, ready, remember, sessionScopeKey]);

  useLayoutEffect(() => {
    const host = getScrollHost();
    if (!host || !ready) return;
    readingTop.current = readScrollPosition(sessionScopeKey);
    fallbackAnchors.current = [];
    host.style.overflowAnchor = 'none';
    lastTop.current = host.scrollTop;
    const initZoom = getActiveCssZoom();
    const safeInitZoom = Number.isFinite(initZoom) && initZoom > 0 ? initZoom : 1;
    const initHostTop = host.getBoundingClientRect().top;
    lastHostTop.current = host.clientHeight > 0 && Number.isFinite(initHostTop) ? initHostTop / safeInitZoom : null;
    previousSubmission.current = submission;
    const dock = chatComposerDock(host);
    const measure = () => {
      const gutter = (host.offsetWidth - host.clientWidth) / 2;
      const overlap = dock && measureComposerOverlap(dock, getActiveCssZoom());
      host.style.setProperty('--chat-gutter', `${gutter}px`);
      if (overlap != null) host.style.setProperty('--composer-overlap', `${overlap}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      measure();
      notifyStreamingFrame();
    });
    observer?.observe(host);
    if (dock) {
      observer?.observe(dock, { box: 'border-box' });
      const card = typeof dock.querySelector === 'function'
        ? dock.querySelector<HTMLElement>('.remote-composer-card')
        : null;
      if (card) observer?.observe(card, { box: 'border-box' });
    }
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
      if (isProgrammaticInnerScroll(target)) return;
      // Scrolling vertically overflowing output pauses follow even at the live edge;
      // ignore pure horizontal scrolls on non-vertically-overflowing blocks.
      if (!shouldPauseFollowForInnerScroll(target)) return;
      pauseAtCurrentTop(event);
    };
    const isOutsideHostInExternalScope = (target: EventTarget | null): target is Element => {
      if (!(target instanceof Element) || target === host) return false;
      if (typeof host.contains === 'function' && host.contains(target)) return false;
      return isInExternalDetailScope(target);
    };
    const readExternalDetailsClick = (event: Event) => {
      const target = event.target;
      if (!isOutsideHostInExternalScope(target) || !shouldPauseFollowForClick(target)) return;
      pauseAtCurrentTop(event);
    };
    const readExternalDetailsScroll = (event: Event) => {
      const target = event.target;
      if (!isOutsideHostInExternalScope(target) || !target.closest(DETAIL_SCROLL_SELECTOR)) return;
      if (isProgrammaticInnerScroll(target) || !shouldPauseFollowForInnerScroll(target)) return;
      pauseAtCurrentTop(event);
    };
    const externalContainer = getExternalDetailContainer?.() ?? null;
    const attachExternal = externalContainer && externalContainer !== host ? externalContainer : null;
    host.addEventListener('click', readDetailsClick, true);
    host.addEventListener('scroll', readDetailsScroll, true);
    attachExternal?.addEventListener('click', readExternalDetailsClick, true);
    attachExternal?.addEventListener('scroll', readExternalDetailsScroll, true);
    host.addEventListener('scroll', notifyStreamingFrame, { passive: true });
    host.addEventListener('wheel', interrupt, { passive: true });
    host.addEventListener('pointerdown', interrupt, { passive: true });
    return () => {
      host.style.overflowAnchor = '';
      if (dock) host.style.removeProperty('--composer-overlap');
      observer?.disconnect();
      host.removeEventListener('click', readDetailsClick, true);
      host.removeEventListener('scroll', readDetailsScroll, true);
      attachExternal?.removeEventListener('click', readExternalDetailsClick, true);
      attachExternal?.removeEventListener('scroll', readExternalDetailsScroll, true);
      host.removeEventListener('scroll', notifyStreamingFrame);
      host.removeEventListener('wheel', interrupt);
      host.removeEventListener('pointerdown', interrupt);
      interrupt();
    };
  }, [getExternalDetailContainer, getScrollHost, notifyStreamingFrame, ready, remember, sessionScopeKey]);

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
    const zoom = getActiveCssZoom();
    const chain = captureVisibleAnchors(host, zoom);
    fallbackAnchors.current = chain;
    saveScrollPosition(
      sessionScopeKey,
      host.scrollTop,
      firstBlock.current,
      resolveCapturedAnchor(host, zoom, spec, chain[0]),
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
    if (targetRect.width === 0 && targetRect.height === 0) return false;
    const zoom = getActiveCssZoom();
    const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
    const targetTopInHost = host.scrollTop + (targetRect.top - hostRect.top) / zoom;
    const centeredTop = targetTopInHost - Math.max(0, (chatReadingHeight(host, zoom) - targetRect.height / zoom) / 2);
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
    handoffJumpToLatestFocus(host);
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
