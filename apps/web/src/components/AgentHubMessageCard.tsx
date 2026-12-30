/**
 * Osmat v2.6.3 — AgentHub Latest Message Card (`AgentHubMessageCard.tsx`).
 * Direct faithful port of AgentHub Web v2.8.67 `RemoteMessageCard.tsx`:
 * - Splits `<thinking>` / `<thought>` blocks via `@xiaoran7/agenthub-remote-core/fold` (`splitThinkingContent`)
 *   into collapsible `AgentHubThinkingAccordion` — never leaks raw `<thinking>` tags.
 * - Renders authentic provider brand icon (`AgentHubBrandIcon`), Markdown body, images, and copy action.
 * Author: Tanner
 */
import { memo, useMemo } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { splitThinkingContent, type ConversationItem } from '../lib/agenthubRemoteFold';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { startMessageTranslation } from '../state/messageTranslationStore';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import type { AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { MessageTranslationBlock } from './MessageTranslationBlock';
import { MessageActionRow } from './TimelineMessageActions';
import { highlightFind } from './MarkdownCodeAndBlocks';
import { copyTextUniversal, MarkdownView } from './MarkdownView';
import { TurnDuration } from './LiveTurnProgress';
import { RemoteMessageImages } from './RemoteMessageImages';

export function createCopyFeedbackController(
  onChange: (copied: boolean) => void,
  copyFn: (text: string, label: string) => Promise<boolean> = copyTextUniversal,
  resetMs = 1500,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    async copy(text: string, label: string): Promise<boolean> {
      if (!text || disposed) return false;
      const ok = await copyFn(text, label);
      if (!ok || disposed) return false;
      onChange(true);
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!disposed) onChange(false);
      }, resetMs);
      return true;
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}

export interface AgentHubMessageCardProps {
  item: ConversationItem;
  missingImageCount?: number;
  imageNames?: string[];
  progress?: boolean;
  answerTextOverride?: string;
  agent: string;
  runnerLabel: string;
  timestamp?: string | number;
  timestampLabel?: string;
  showTimestamp?: boolean;
  isStreaming?: boolean;
  isMobile?: boolean;
  isEn?: boolean;
  showReasoning?: boolean;
  findQuery?: string;
  thinkingRevealToken?: number;
  isContinuation?: boolean;
  showFooterActions?: boolean;
  optimisticStatus?: 'sending' | 'sent' | 'failed';
  optimisticId?: string;
  optimisticError?: string;
  indeterminate?: boolean;
  durationMs?: number;
  recoveryStatus?: string;
  recoveryAction?: { label: string; run: () => void };
  onRetryOptimistic?: (optimisticId: string) => void;
  onDismissOptimistic?: (optimisticId: string) => void;
  retryPayload?: AgentHubComposerSubmitPayload;
  onRetryPrompt?: (payload?: AgentHubComposerSubmitPayload) => void;
  retryDisabled?: boolean;
  onQuote?: (label: string, text: string) => void;
}

export const AgentHubMessageCard = memo(function AgentHubMessageCard({
  item,
  missingImageCount = 0,
  imageNames,
  progress = false,
  answerTextOverride,
  agent,
  runnerLabel: _runnerLabel,
  timestamp,
  timestampLabel,
  showTimestamp = true,
  isStreaming = false,
  isMobile = false,
  isEn = false,
  showReasoning = true,
  findQuery,
  thinkingRevealToken,
  isContinuation = false,
  showFooterActions = false,
  optimisticStatus,
  optimisticId,
  optimisticError,
  indeterminate,
  durationMs,
  recoveryStatus,
  recoveryAction,
  onRetryOptimistic,
  onDismissOptimistic,
  retryPayload,
  onRetryPrompt,
  retryDisabled = false,
  onQuote,
}: AgentHubMessageCardProps) {
  const parsed = useMemo(() => {
    const raw = answerTextOverride !== undefined ? answerTextOverride : item.text;
    if (item.kind !== 'assistant') {
      return { thinking: null as string | null, cleanText: raw, isThinkingLive: false };
    }
    return splitThinkingContent(raw, isStreaming);
  }, [answerTextOverride, isStreaming, item.kind, item.text]);

  const handleRetryPrompt = useMemo(
    () => (onRetryPrompt ? () => onRetryPrompt(retryPayload) : undefined),
    [onRetryPrompt, retryPayload],
  );

  if (item.kind === 'user') {
    const hasImages = Boolean(item.images && item.images.length > 0);
    const hasText = Boolean(parsed.cleanText.trim());
    const showStatus = optimisticStatus === 'sending' || optimisticStatus === 'failed';
    const unavailable = imageNames?.filter(name => !item.images?.some(image => image.name === name));
    return (
      <div className="ah-msg-row is-user" data-message-id={item.id}>
        {showTimestamp && timestampLabel ? <div className="user-msg-time tabular">{timestampLabel}</div> : null}
        {hasImages ? (
          <div className="user-msg-media-row">
            <RemoteMessageImages images={item.images} align="user" isEn={isEn} />
          </div>
        ) : null}
        {hasText || missingImageCount > 0 || showStatus ? (
          <div className={`ah-user-bubble${showStatus && !recoveryStatus ? ` is-opt-${optimisticStatus}` : ''}`}>
            {missingImageCount > 0 ? (
              <div className="ah-image-notice">
                <ImageIcon size={15} aria-hidden="true" />
                {unavailable?.length === missingImageCount ? unavailable.join(' · ')
                  : isEn ? `${missingImageCount} images without previews` : `${missingImageCount} 张图片暂无预览`}
              </div>
            ) : null}
            {hasText ? (
              <div className="ah-user-text">
                {findQuery ? highlightFind(parsed.cleanText, findQuery, `ahu-${item.id}`) : parsed.cleanText}
              </div>
            ) : null}
            {showStatus ? (
              <div className="ah-opt-status-row">
                {optimisticStatus === 'sending' ? (
                  <span className="osmat-text-shimmer is-inline">{isEn ? 'Sending to PC…' : '正在送达工作站…'}</span>
                ) : (
                  <>
                    <span className={recoveryStatus ? 'ah-opt-recovery' : 'ah-opt-failed'}>{recoveryStatus || (indeterminate
                      ? (optimisticError || (isEn ? 'Delivery unconfirmed. Check the conversation before resending.' : '执行结果未知，请核对对话后再决定是否重发。'))
                      : optimisticError || (isEn ? 'Delivery failed' : '发送失败'))}</span>
                    {optimisticId ? (
                      <span className="ah-opt-actions">
                        {recoveryAction ? (
                          <button type="button" className="btn btn-compact btn-subtle" onClick={recoveryAction.run}>
                            {recoveryAction.label}
                          </button>
                        ) : null}
                        {(!recoveryStatus || !retryDisabled) && (
                          <button type="button" className="btn btn-compact btn-subtle" disabled={retryDisabled} onClick={() => onRetryOptimistic?.(optimisticId)}>
                            {indeterminate ? (isEn ? 'Check & retry' : '核对并重试') : (isEn ? 'Retry' : '重试')}
                          </button>
                        )}
                        <button type="button" className="btn btn-compact btn-subtle" onClick={() => onDismissOptimistic?.(optimisticId)}>
                          {isEn ? 'Dismiss' : '移除'}
                        </button>
                      </span>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
        {!showStatus ? (
          <MessageActionRow
            content={parsed.cleanText}
            quoteLabel={isEn ? 'User' : '用户消息'}
            entryId={item.id}
            align="end"
            compact={isMobile}
            isEn={isEn}
            timestamp={timestamp}
            timestampLabel={timestampLabel || undefined}
            onQuote={onQuote}
            onRetry={handleRetryPrompt}
            retryDisabled={retryDisabled}
            exportSource="remote"
          />
        ) : null}
      </div>
    );
  }

  const visibleThinking = showReasoning ? parsed.thinking : null;
  const hasVisibleBody = Boolean(visibleThinking || parsed.cleanText.trim() || (item.images && item.images.length > 0));
  if (!hasVisibleBody) return null;

  const brand = getAgentBrandMeta(agent);

  const actionButtons = (
    <MessageActionRow
      content={parsed.cleanText}
      quoteLabel={isEn ? 'Reply' : '回复'}
      copyAriaLabel={isEn ? 'Copy reply' : '复制回复'}
      entryId={item.id}
      compact={isMobile}
      isEn={isEn}
      timestamp={timestamp}
      timestampLabel={timestampLabel || undefined}
      modelLabel={brand.label}
      onQuote={onQuote}
      onRetry={handleRetryPrompt}
      retryDisabled={retryDisabled}
      exportSource="remote"
      thinking={parsed.thinking ?? undefined}
      onTranslate={startMessageTranslation}
    />
  );

  return (
    <article data-message-id={item.id} className={`ah-msg-row is-assistant${progress ? ' is-progress' : ''}${isContinuation ? ' is-continuation' : ''}`}>
      {!isContinuation ? (
        <div className="ah-assistant-head">
          <AgentHubBrandIcon agent={agent} size={14} />
          <strong>{brand.label}</strong>
          {showTimestamp && timestampLabel ? <span className="tabular">{timestampLabel}</span> : null}
        </div>
      ) : showTimestamp && timestampLabel ? (
        <div className="ah-assistant-continuation-time tabular">{timestampLabel}</div>
      ) : null}

      <div className="ah-assistant-body">
        {visibleThinking ? (
          <AgentHubThinkingAccordion
            text={visibleThinking}
            isLive={parsed.isThinkingLive}
            isEn={isEn}
            findQuery={findQuery}
            revealToken={thinkingRevealToken}
          />
        ) : null}
        {parsed.cleanText.trim() ? (
          <MarkdownView
            content={parsed.cleanText}
            findQuery={findQuery}
            keyPrefix={item.id}
            isStreaming={isStreaming && !parsed.isThinkingLive}
          />
        ) : null}
        <RemoteMessageImages images={item.images} align="assistant" isEn={isEn} />
        {showFooterActions && !progress && !isStreaming ? (
          <footer className="message-footer">
            {actionButtons}
            {durationMs !== undefined ? <TurnDuration durationMs={durationMs} isEn={isEn} /> : null}
          </footer>
        ) : null}
        {parsed.cleanText.trim() ? (
          <MessageTranslationBlock messageId={item.id} sourceText={parsed.cleanText} isEn={isEn} />
        ) : null}
      </div>
    </article>
  );
});
