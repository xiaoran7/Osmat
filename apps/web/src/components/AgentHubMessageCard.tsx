/**
 * Osmat v2.6.3 — AgentHub Latest Message Card (`AgentHubMessageCard.tsx`).
 * Direct faithful port of AgentHub Web v2.8.67 `RemoteMessageCard.tsx`:
 * - Splits `<thinking>` / `<thought>` blocks via `@xiaoran7/agenthub-remote-core/fold` (`splitThinkingContent`)
 *   into collapsible `AgentHubThinkingAccordion` — never leaks raw `<thinking>` tags.
 * - Renders authentic provider brand icon (`AgentHubBrandIcon`), Markdown body, images, and copy action.
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { splitThinkingContent, type ConversationItem } from '../lib/agenthubRemoteFold';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import type { AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { IconCheck, IconCopy, IconQuote } from './Icons';
import { MessageMoreMenu } from './TimelineMessageActions';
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
  timestampLabel?: string;
  showTimestamp?: boolean;
  isStreaming?: boolean;
  isEn?: boolean;
  showReasoning?: boolean;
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
  timestampLabel,
  showTimestamp = true,
  isStreaming = false,
  isEn = false,
  showReasoning = true,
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
  const [copied, setCopied] = useState(false);
  const copyCtrlRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);
  useEffect(() => {
    const ctrl = createCopyFeedbackController(setCopied);
    copyCtrlRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (copyCtrlRef.current === ctrl) copyCtrlRef.current = null;
    };
  }, []);

  const parsed = useMemo(() => {
    const raw = answerTextOverride !== undefined ? answerTextOverride : item.text;
    if (item.kind !== 'assistant') {
      return { thinking: null as string | null, cleanText: raw, isThinkingLive: false };
    }
    return splitThinkingContent(raw, isStreaming);
  }, [answerTextOverride, isStreaming, item.kind, item.text]);

  if (item.kind === 'user') {
    const hasImages = Boolean(item.images && item.images.length > 0);
    const hasText = Boolean(parsed.cleanText.trim());
    const showStatus = optimisticStatus === 'sending' || optimisticStatus === 'failed';
    const unavailable = imageNames?.filter(name => !item.images?.some(image => image.name === name));
    return (
      <div className="ah-msg-row is-user" data-message-id={item.id}>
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
            {hasText ? <div className="ah-user-text">{parsed.cleanText}</div> : null}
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
      </div>
    );
  }

  const visibleThinking = showReasoning ? parsed.thinking : null;
  const hasVisibleBody = Boolean(visibleThinking || parsed.cleanText.trim() || (item.images && item.images.length > 0));
  if (!hasVisibleBody) return null;

  const brand = getAgentBrandMeta(agent);

  const handleCopy = () => {
    const copyText = parsed.cleanText.trim() || parsed.thinking || '';
    if (!copyText) return;
    void copyCtrlRef.current?.copy(copyText, isEn ? 'Reply' : '回复');
  };

  const actionButtons = (
    <div className="msg-action-row">
      {parsed.cleanText.trim() ? (
        <button
          type="button"
          className={`ah-msg-copy-btn${copied ? ' is-copied' : ''}`}
          aria-label={copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy reply' : '复制回复')}
          title={copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}
          onClick={handleCopy}
        >
          {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
        </button>
      ) : null}
      {parsed.cleanText.trim() && onQuote ? (
        <button
          type="button"
          className="ah-msg-copy-btn"
          aria-label={isEn ? 'Quote reply' : '引用回复'}
          title={isEn ? 'Quote' : '引用'}
          onClick={() => onQuote(brand.label, parsed.cleanText.trim())}
        >
          <IconQuote size={15} />
        </button>
      ) : null}
      {onRetryPrompt ? (
        <MessageMoreMenu isEn={isEn} align="start" buttonClass="ah-msg-copy-btn"
          timestampLabel={timestampLabel || undefined}
          modelLabel={brand.label}
          retry={() => onRetryPrompt(retryPayload)}
          retryDisabled={retryDisabled} />
      ) : null}
    </div>
  );

  return (
    <article data-message-id={item.id} className={`ah-msg-row is-assistant${progress ? ' is-progress' : ''}${isContinuation ? ' is-continuation' : ''}`}>
      {!isContinuation ? (
        <div className="ah-assistant-head">
          <AgentHubBrandIcon agent={agent} size={14} />
          <strong>{brand.label}</strong>
          {showTimestamp && timestampLabel ? <span className="tabular">{timestampLabel}</span> : null}
        </div>
      ) : null}

      <div className="ah-assistant-body">
        {visibleThinking ? (
          <AgentHubThinkingAccordion text={visibleThinking} isLive={parsed.isThinkingLive} isEn={isEn} />
        ) : null}
        {parsed.cleanText.trim() ? (
          <MarkdownView
            content={parsed.cleanText}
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
      </div>
    </article>
  );
});
