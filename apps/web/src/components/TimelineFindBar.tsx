/**
 * Non-destructive Find-in-Chat sticky overlay bar (`TimelineFindBar.tsx`).
 * Renders in a zero-flow-height sticky slot so opening/closing produces 0px layout shift.
 * Author: Tanner
 */
import { memo } from 'react';
import { IconArrowDown, IconArrowUp, IconClose } from './Icons';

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
