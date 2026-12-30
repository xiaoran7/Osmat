/**
 * Auxiliary rows for `TimelineFindBar`:
 * - `TimelineFindHistoryRow`: prompts/retries loading earlier paginated history
 * - `TimelineFindHiddenNotice`: prompts revealing hidden target (e.g. tool activity)
 * Extracted from `TimelineFindBar.tsx` to keep each UI module under 800 lines.
 * Author: Tanner
 */
import { IconClose } from './Icons';

export interface TimelineFindHiddenTargetNotice {
  message: string;
  actionLabel: string;
  dismissLabel?: string;
  onAction: () => void;
  onDismiss?: () => void;
}

export interface TimelineFindHistoryRowProps {
  locale: 'zh' | 'en';
  unloadedOlderCount: number;
  loadingOlderHistory?: boolean;
  olderHistoryError?: string | null;
  onLoadFullHistory: () => void;
}

export function TimelineFindHistoryRow({
  locale,
  unloadedOlderCount,
  loadingOlderHistory,
  olderHistoryError,
  onLoadFullHistory,
}: TimelineFindHistoryRowProps) {
  return (
    <div className="timeline-find-history-row">
      {olderHistoryError ? (
        <>
          <span className="timeline-find-history-status is-error" role="alert">
            {locale === 'en' ? 'Could not load earlier history.' : '更早历史加载失败'}
          </span>
          <button
            type="button"
            className="btn btn-compact timeline-find-history-btn"
            disabled={Boolean(loadingOlderHistory)}
            onClick={onLoadFullHistory}
          >
            {locale === 'en' ? 'Retry' : '重试'}
          </button>
        </>
      ) : loadingOlderHistory ? (
        <>
          <span className="timeline-find-history-status" aria-busy="true">
            {locale === 'en' ? 'Loading full history…' : '正在加载完整历史…'}
          </span>
          <button
            type="button"
            className="btn btn-compact timeline-find-history-btn"
            disabled
            aria-busy="true"
          >
            {locale === 'en' ? 'Loading…' : '加载中…'}
          </button>
        </>
      ) : (
        <>
          <span className="timeline-find-history-status">
            {unloadedOlderCount > 0
              ? (locale === 'en'
                ? `${unloadedOlderCount} earlier ${unloadedOlderCount === 1 ? 'entry' : 'entries'} not loaded`
                : `另有 ${unloadedOlderCount} 条更早记录未加载`)
              : (locale === 'en' ? 'Earlier history not loaded' : '尚有更早历史未加载')}
          </span>
          <button
            type="button"
            className="btn btn-compact timeline-find-history-btn"
            onClick={onLoadFullHistory}
          >
            {locale === 'en' ? 'Load full history' : '加载完整历史'}
          </button>
        </>
      )}
    </div>
  );
}

export function TimelineFindHiddenNotice({
  notice,
  locale,
}: {
  notice: TimelineFindHiddenTargetNotice;
  locale: 'zh' | 'en';
}) {
  return (
    <div className="timeline-find-notice" role="status">
      <span>{notice.message}</span>
      <button
        type="button"
        className="btn btn-compact timeline-find-notice-btn"
        onClick={notice.onAction}
      >
        {notice.actionLabel}
      </button>
      {notice.onDismiss ? (
        <button
          type="button"
          className="remote-search-clear"
          aria-label={notice.dismissLabel ?? (locale === 'en' ? 'Dismiss' : '关闭')}
          onClick={notice.onDismiss}
        >
          <IconClose size={12} />
        </button>
      ) : null}
    </div>
  );
}
