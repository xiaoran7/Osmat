/**
 * Osmat — Remote Prompt Queue Status Banner (`AgentHubQueuedBanner.tsx`).
 * Displays queued/sending/failed prompt status, formatted delivery errors,
 * head-paused FIFO state when inspecting later items, one-click retry, and draft-safe edit.
 * Author: Tanner
 */
import { memo } from 'react';
import { formatRemoteQueueError, isIndeterminateRemoteQueueError } from '../state/useRemotePromptQueue';
import { ComposerQueueStrip } from './ComposerQueueStrip';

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
  canSteer: boolean;
  canFlushQueuedNow?: boolean;
  retryDisabled?: boolean;
  retryDisabledReason?: string;
  onQueueIndexChange?: (index: number) => void;
  onRetryQueued?: () => void;
  onFlushQueuedNow: () => void;
  onEditQueued: () => boolean | Promise<boolean | void> | void;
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
  canSteer,
  canFlushQueuedNow,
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
  const statusLabel = isIndeterminate
    ? (isEn ? 'Delivery unconfirmed' : '送达待确认')
    : isFailed ? (isEn ? 'Paused · delivery failed' : '未送达 · 队列暂停')
    : queuedState === 'sending'
      ? (isEn ? 'Sending' : '发送中')
      : showHeadPaused
        ? (isEn ? 'Head paused' : '队首暂停')
        : undefined;
  const canGuide = canFlushQueuedNow ?? (canSteer && queueIndex === 0 && !isFailed && !showHeadPaused &&
    queuedState !== 'sending' && !sendingQueued && !queuedPrompt.trimStart().startsWith('/'));
  const retry = isFailed && !isIndeterminate && onRetryQueued;

  return (
    <ComposerQueueStrip isEn={isEn} text={queuedPrompt} attachments={queuedAttachmentCount}
      index={queueIndex} count={queueLength} busy={sendingQueued || queuedState === 'sending'}
      status={statusLabel} error={formattedError} paused={isFailed || showHeadPaused} retry={Boolean(retry)}
      disabledReason={retry && retryDisabled ? retryDisabledReason || (isEn ? 'Retry unavailable' : '暂不可重试') : undefined}
      actionLabel={retry ? (isEn ? 'Retry' : '重试') : undefined}
      onNext={onQueueIndexChange && (() => onQueueIndexChange((queueIndex + 1) % queueLength))}
      onSend={retry || (canGuide ? onFlushQueuedNow : undefined)} onRemove={onCancelQueued} onEdit={onEditQueued} />
  );
});
