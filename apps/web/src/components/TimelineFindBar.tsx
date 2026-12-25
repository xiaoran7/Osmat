/**
 * Non-destructive Find-in-Chat sticky overlay bar (`TimelineFindBar.tsx`).
 * Renders in a zero-flow-height sticky slot so opening/closing produces 0px layout shift.
 * Author: Tanner
 */
import { memo, useEffect, useRef, type RefObject } from 'react';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { isImeComposingEvent } from '../utils/useAccessibleOverlay';
import {
  locateActiveFindMark,
  resolveMatchAnchorMessageId,
  revealCollapsedDetailsAncestors,
  scrollFindMarkIntoHost,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import { IconArrowDown, IconArrowUp, IconClose } from './Icons';

export function useActiveFindMark({
  timelineRef,
  activeFindMatch,
  findQuery,
  hiddenEarlierCount,
  revealToken,
  getScrollContainer,
  jumpToMessage,
  keepAnchorPosition,
  notifyStreamingFrame,
}: {
  timelineRef: RefObject<HTMLDivElement | null>;
  activeFindMatch: TimelineFindMatch | null;
  findQuery: string;
  hiddenEarlierCount: number;
  revealToken: number;
  getScrollContainer: () => HTMLElement | null;
  jumpToMessage: (messageId: string, historyStart?: number) => boolean;
  keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
  notifyStreamingFrame: () => void;
}) {
  const activeMarkRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (activeMarkRef.current) {
      activeMarkRef.current.classList.remove('is-active');
      activeMarkRef.current = null;
    }
    if (!activeFindMatch || !findQuery || activeFindMatch.blockIndex < hiddenEarlierCount) return;
    let cancelled = false;
    let rafId: number | null = null;
    const applyActiveMark = (allowRetry: boolean) => {
      if (cancelled) return;
      const root = timelineRef.current;
      if (!root) return;
      const mark = locateActiveFindMark(root, activeFindMatch);
      if (!mark) {
        if (allowRetry && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          rafId = window.requestAnimationFrame(() => applyActiveMark(false));
        }
        return;
      }
      revealCollapsedDetailsAncestors(mark, root);
      mark.classList.add('is-active');
      activeMarkRef.current = mark;
      const host = getScrollContainer();
      if (!host || !host.clientHeight) return;
      if (scrollFindMarkIntoHost(mark, host, getActiveCssZoom())) {
        keepAnchorPosition({ preferredId: resolveMatchAnchorMessageId(activeFindMatch) }, hiddenEarlierCount);
        notifyStreamingFrame();
      } else {
        jumpToMessage(resolveMatchAnchorMessageId(activeFindMatch), hiddenEarlierCount);
      }
    };
    applyActiveMark(true);
    return () => {
      cancelled = true;
      if (rafId !== null && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      if (activeMarkRef.current) {
        activeMarkRef.current.classList.remove('is-active');
        activeMarkRef.current = null;
      }
    };
  }, [
    activeFindMatch,
    findQuery,
    getScrollContainer,
    hiddenEarlierCount,
    jumpToMessage,
    keepAnchorPosition,
    notifyStreamingFrame,
    revealToken,
    timelineRef,
  ]);
}

export function formatFindStatusAnnouncement(
  findQuery: string,
  totalCount: number,
  locale: 'zh' | 'en',
): string {
  if (!findQuery) return '';
  if (totalCount === 0) {
    return locale === 'en'
      ? `No matches for "${findQuery}"`
      : `未在当前对话中找到与 "${findQuery}" 匹配的内容`;
  }
  return locale === 'en'
    ? `${totalCount} ${totalCount === 1 ? 'match' : 'matches'} for "${findQuery}"`
    : `找到 ${totalCount} 处与 "${findQuery}" 匹配的内容`;
}

export function SearchHitBadge({
  isEn,
  onDismiss,
}: {
  isEn: boolean;
  onDismiss?: () => void;
}) {
  return (
    <span className="search-hit-badge">
      <span>{isEn ? 'Search match' : '搜索定位结果'}</span>
      {onDismiss ? (
        <button
          type="button"
          className="search-hit-dismiss"
          aria-label={isEn ? 'Clear search highlight' : '清除搜索定位'}
          onClick={onDismiss}
        >
          <IconClose size={11} />
        </button>
      ) : null}
    </span>
  );
}

export interface TimelineFindBarProps {
  query: string;
  activeQuery: string;
  currentIndex: number;
  totalCount: number;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  onQueryChange: (value: string) => void;
  onStep: (delta: 1 | -1) => void;
  onClear: () => void;
  onClose: () => void;
}

export const TimelineFindBar = memo(function TimelineFindBar({
  query,
  activeQuery,
  currentIndex,
  totalCount,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  onQueryChange,
  onStep,
  onClear,
  onClose,
}: TimelineFindBarProps) {
  return (
    <div className="timeline-find-bar-slot">
      <div className="timeline-find-bar" role="search" aria-label={findLabel}>
        <input
          type="search"
          autoFocus
          placeholder={locale === 'en' ? 'Find in conversation…' : '在当前对话中搜索关键词…'}
          aria-label={findLabel}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onStep(e.shiftKey ? -1 : 1);
            }
          }}
        />
        {activeQuery ? (
          <span className="pill tabular timeline-find-count" aria-hidden="true">
            {totalCount > 0 ? `${currentIndex + 1} / ${totalCount}` : '0 / 0'}
          </span>
        ) : null}
        <button
          type="button"
          className="timeline-find-nav-btn"
          disabled={totalCount === 0}
          aria-label={locale === 'en' ? 'Previous match' : '上一处匹配'}
          onClick={() => onStep(-1)}
        >
          <IconArrowUp size={14} />
        </button>
        <button
          type="button"
          className="timeline-find-nav-btn"
          disabled={totalCount === 0}
          aria-label={locale === 'en' ? 'Next match' : '下一处匹配'}
          onClick={() => onStep(1)}
        >
          <IconArrowDown size={14} />
        </button>
        {query ? (
          <button
            type="button"
            className="remote-search-clear"
            aria-label={clearLabel}
            onClick={onClear}
          >
            <IconClose size={12} />
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-compact"
          style={{ minHeight: 28, padding: '0 9px' }}
          onClick={onClose}
        >
          {closeLabel}
        </button>
      </div>
    </div>
  );
});
