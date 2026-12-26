/**
 * Osmat — Shared In-Chat Find Bar (`TimelineFindBar.tsx`).
 * Mounted by both native `OsmatRemoteTimeline` and remote `AgentHubMainStage`.
 * Exposes optional navigation/count slots so richer match-stepping flows compose cleanly.
 * Author: Tanner
 */
import {
  memo,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useI18n } from '../i18n/messages';
import { IconClose, IconSearch } from './Icons';

export interface TimelineFindBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  onQueryChange: (next: string) => void;
  onClose: () => void;
  countLabel?: string;
  statusMessage?: string;
  emptyMessage?: string;
  navigationSlot?: ReactNode;
  inputRef?: RefObject<HTMLInputElement | null>;
  onInputKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
}

export function buildFindStatusAnnouncement(
  query: string,
  matchCount: number,
  locale: 'zh' | 'en',
): string {
  const trimmed = query.trim();
  if (!trimmed) return '';
  if (matchCount === 0) {
    return locale === 'en'
      ? `No matches for "${trimmed}"`
      : `未在当前对话中找到与 "${trimmed}" 匹配的内容`;
  }
  return locale === 'en'
    ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'} for "${trimmed}"`
    : `找到 ${matchCount} 条与 "${trimmed}" 匹配的内容`;
}

export const TimelineFindBar = memo(function TimelineFindBar({
  open,
  query,
  matchCount,
  onQueryChange,
  onClose,
  countLabel,
  statusMessage,
  emptyMessage,
  navigationSlot,
  inputRef,
  onInputKeyDown,
}: TimelineFindBarProps) {
  const { locale, t } = useI18n();
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedInputRef = inputRef ?? internalInputRef;

  const trimmedQuery = open ? query.trim() : '';
  const resolvedStatus = statusMessage ?? buildFindStatusAnnouncement(trimmedQuery, matchCount, locale);
  const [announcedStatus, setAnnouncedStatus] = useState(resolvedStatus);

  useEffect(() => {
    if (!resolvedStatus) {
      setAnnouncedStatus('');
      return;
    }
    const timer = globalThis.setTimeout(() => setAnnouncedStatus(resolvedStatus), 250);
    return () => globalThis.clearTimeout(timer);
  }, [resolvedStatus]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => resolvedInputRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(raf);
  }, [open, resolvedInputRef]);

  const resolvedEmptyMessage =
    emptyMessage ??
    (locale === 'en'
      ? `No matches for "${trimmedQuery}"`
      : `未在当前对话中找到与 "${trimmedQuery}" 匹配的内容`);

  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">
        {announcedStatus}
      </div>
      {open ? (
        <div className="timeline-find-bar" role="search" aria-label={t.findInChat}>
          <IconSearch size={14} aria-hidden="true" style={{ color: 'var(--remote-muted)', flexShrink: 0 }} />
          <input
            ref={resolvedInputRef}
            type="search"
            autoFocus
            placeholder={locale === 'en' ? 'Find in conversation…' : '在当前对话中搜索关键词…'}
            aria-label={t.findInChat}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              onInputKeyDown?.(e);
              if (!e.defaultPrevented && e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
          />
          {trimmedQuery ? (
            <span className="pill tabular" aria-hidden="true">{countLabel ?? matchCount}</span>
          ) : null}
          {navigationSlot}
          {query ? (
            <button
              type="button"
              className="remote-search-clear"
              aria-label={t.cancelBtn}
              onClick={() => {
                onQueryChange('');
                resolvedInputRef.current?.focus({ preventScroll: true });
              }}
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
            {t.closeMenu}
          </button>
        </div>
      ) : null}
      {trimmedQuery && matchCount === 0 ? (
        <div className="remote-notice">
          <span>{resolvedEmptyMessage}</span>
          <button type="button" onClick={() => onQueryChange('')}>{t.cancelBtn}</button>
        </div>
      ) : null}
    </>
  );
});
