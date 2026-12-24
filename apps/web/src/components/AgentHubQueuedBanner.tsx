/**
 * Osmat — Remote Prompt Queue Status Banner (`AgentHubQueuedBanner.tsx`).
 * Displays queued/sending/failed prompt status, formatted delivery errors,
 * head-paused FIFO state when inspecting later items, one-click retry, and draft-safe edit.
 * Author: Tanner
 */
import { memo } from 'react';
import { formatRemoteQueueError, isIndeterminateRemoteQueueError } from '../state/useRemotePromptQueue';
import { IconChevronDown } from './Icons';

export interface AgentHubQueuedBannerProps {
  isEn: boolean;
  queuedPrompt: string;
  queuedAttachmentCount: number;
  queuedState?: 'waiting' | 'sending' | 'failed';
  queuedError?: string;
  queueHeadPaused?: boolean;
  queueLength: number;
  queueIndex: number;
  sendingQueued: boolean;
  canSend: boolean;
  canSteer: boolean;
  retryDisabled?: boolean;
  retryDisabledReason?: string;
  onQueueIndexChange?: (index: number) => void;
  onRetryQueued?: () => void;
  onFlushQueuedNow: () => void;
  onEditQueued: () => void;
  onCancelQueued: () => void;
}

export const AgentHubQueuedBanner = memo(function AgentHubQueuedBanner({
  isEn,
  queuedPrompt,
  queuedAttachmentCount,
  queuedState,
  queuedError,
  queueHeadPaused = false,
  queueLength,
  queueIndex,
  sendingQueued,
  canSend,
  canSteer,
  retryDisabled = false,
  retryDisabledReason,
  onQueueIndexChange,
  onRetryQueued,
  onFlushQueuedNow,
  onEditQueued,
  onCancelQueued,
}: AgentHubQueuedBannerProps) {
  if (!queuedPrompt && queuedAttachmentCount <= 0) return null;

  const isFailed = queuedState === 'failed';
  const isIndeterminate = isFailed && isIndeterminateRemoteQueueError(queuedError);
  const showHeadPaused = !isFailed && queueHeadPaused;
  const formattedError = isFailed && queuedError?.trim()
    ? formatRemoteQueueError(queuedError, isEn)
    : '';
  const bannerClassName = isFailed
    ? 'ah-queued-banner is-failed'
    : showHeadPaused
      ? 'ah-queued-banner is-head-paused'
      : 'ah-queued-banner';
  const statusLabel = isFailed
    ? (isEn ? 'Paused · delivery failed ' : '未送达 · 队列暂停 ')
    : queuedState === 'sending'
      ? (isEn ? 'Sending ' : '发送中 ')
      : showHeadPaused
        ? (isEn ? `Queued (${queueLength}) · Head paused ` : `队列（${queueLength}）· 队首暂停 `)
        : (isEn ? `Queued (${queueLength}) ` : `队列（${queueLength}）`);
  const editTooltip = canSend
    ? (isEn ? 'Append to current draft' : '追加到当前草稿')
    : undefined;

  return (
    <div className={bannerClassName} role="status" aria-live="polite">
      <div className="ah-queued-body">
        <span className="ah-queued-text">
          <strong className="ah-queued-label">{statusLabel}</strong>
          {queuedPrompt}
          {queuedAttachmentCount > 0 ? (
            <span className="ah-queued-attach-tag">
              {isEn ? ` (+${queuedAttachmentCount} file${queuedAttachmentCount > 1 ? 's' : ''})` : `（+${queuedAttachmentCount} 附件）`}
            </span>
          ) : null}
        </span>
        {formattedError ? (
          <span className="ah-queued-error">{formattedError}</span>
        ) : null}
      </div>
      <div className="ah-queued-actions">
        {queueLength > 1 && onQueueIndexChange ? (
          <button
            type="button"
            className="remote-card-mini-copy"
            aria-label={`${isEn ? 'Next queued message' : '查看下一条排队消息'} · ${queueIndex + 1}/${queueLength}`}
            onClick={() => onQueueIndexChange((queueIndex + 1) % queueLength)}
          >
            {queueIndex + 1}/{queueLength} <IconChevronDown size={12} />
          </button>
        ) : null}
        {isFailed && !isIndeterminate && onRetryQueued ? (
          <button
            type="button"
            disabled={sendingQueued || retryDisabled || Boolean(retryDisabledReason)}
            title={retryDisabledReason || undefined}
            className="remote-card-mini-copy is-retry"
            onClick={onRetryQueued}
          >
            <span>{isEn ? 'Retry' : '重试'}</span>
          </button>
        ) : null}
        {canSteer && !isFailed && !queuedPrompt.startsWith('/') && !sendingQueued ? (
          <button type="button" className="remote-card-mini-copy" onClick={onFlushQueuedNow}>
            <span>{isEn ? 'Send Now' : '立即发送'}</span>
          </button>
        ) : null}
        <button
          type="button"
          disabled={sendingQueued}
          title={editTooltip}
          className="remote-card-mini-copy"
          onClick={onEditQueued}
        >
          <span>{isEn ? 'Edit' : '编辑'}</span>
        </button>
        <button type="button" disabled={sendingQueued} className="remote-card-mini-copy" onClick={onCancelQueued}>
          <span>{isEn ? 'Cancel' : '取消'}</span>
        </button>
      </div>
    </div>
  );
});
