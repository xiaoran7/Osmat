/**
 * Osmat — Shared Collapsible Inline Message Translation Panel (`MessageTranslationBlock.tsx`).
 * Rendered beneath both native `OsmatHistoricalTurns` and remote `AgentHubMessageCard` assistant replies.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState } from 'react';
import {
  closeMessageTranslation,
  resolveTranslateLanguageOption,
  retryMessageTranslation,
  startMessageTranslation,
  stopMessageTranslation,
  toggleMessageTranslationCollapsed,
  TRANSLATE_LANGUAGES,
  useMessageTranslation,
} from '../state/messageTranslationStore';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import {
  IconAlertFence,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconLanguages,
  IconRefresh,
  IconStop,
} from './Icons';
import { MarkdownView } from './MarkdownView';
import '../styles/message-translation.css';

export interface MessageTranslationBlockProps {
  messageId: string;
  sourceText: string;
  isEn?: boolean;
  modelId?: string;
}

function formatTranslationErrorMessage(errorCode: string | undefined, error: string | undefined, isEn: boolean): string {
  if (errorCode === 'missing_model') {
    return isEn
      ? 'No default model is configured. Configure a model in Settings, then retry.'
      : '尚未配置默认模型，请先在设置中配置模型后重试。';
  }
  if (errorCode === 'incomplete_stream') {
    return isEn
      ? 'Translation stream ended early. Showing partial text; retry to complete.'
      : '翻译流提前中断，当前仅显示部分译文，可点击重试重新翻译。';
  }
  if (error && error.trim() && error !== errorCode) {
    return error;
  }
  return isEn ? 'Translation failed. Check the Hub and model, then retry.' : '翻译未成功，请检查 Hub 与模型配置后重试。';
}

export const MessageTranslationBlock = memo(function MessageTranslationBlock({
  messageId,
  sourceText,
  isEn = false,
  modelId,
}: MessageTranslationBlockProps) {
  const state = useMessageTranslation(messageId, sourceText);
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

  if (!state || !state.open) return null;

  const langOption = resolveTranslateLanguageOption(state.targetLanguage);
  const langLabel = isEn ? langOption.labelEn : langOption.labelZh;
  const isStreaming = state.status === 'streaming';
  const hasText = Boolean(state.text.trim());
  const copyLabel = copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制');
  const stopLabel = isEn ? 'Stop' : '停止';
  const retryLabel = isEn ? 'Retry' : '重试';
  const closeLabel = isEn ? 'Close' : '关闭';

  return (
    <section
      className={`msg-translation-panel${state.collapsed ? ' is-collapsed' : ''}`}
      data-translation-message-id={messageId}
      data-translation-status={state.status}
      aria-label={isEn ? `Translation (${langLabel})` : `译文（${langLabel}）`}
    >
      <div className="msg-translation-head">
        <button
          type="button"
          className="msg-translation-toggle"
          aria-expanded={!state.collapsed}
          onClick={() => toggleMessageTranslationCollapsed(messageId)}
        >
          {state.collapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
          <IconLanguages size={14} />
          <span>{isEn ? `Translation · ${langLabel}` : `译文 · ${langLabel}`}</span>
          {isStreaming ? (
            <span className="msg-translation-status osmat-text-shimmer is-inline">
              {isEn ? 'Translating…' : '翻译中…'}
            </span>
          ) : state.status === 'stopped' ? (
            <span className="msg-translation-status">{isEn ? 'Stopped' : '已停止'}</span>
          ) : null}
        </button>

        <div className="msg-translation-controls">
          <select
            className="msg-translation-lang-select"
            aria-label={isEn ? 'Target language' : '目标语言'}
            value={state.targetLanguage}
            onChange={(event) => {
              void startMessageTranslation(messageId, sourceText, event.target.value, { modelId });
            }}
          >
            {TRANSLATE_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {isEn ? lang.labelEn : lang.labelZh}
              </option>
            ))}
          </select>

          {isStreaming ? (
            <button
              type="button"
              className="msg-translation-btn is-danger"
              aria-label={stopLabel}
              title={stopLabel}
              onClick={() => stopMessageTranslation(messageId)}
            >
              <IconStop size={13} />
              <span>{stopLabel}</span>
            </button>
          ) : null}

          {!isStreaming && hasText ? (
            <button
              type="button"
              className={`msg-translation-btn${copied ? ' is-copied' : ''}`}
              aria-label={copyLabel}
              title={copyLabel}
              onClick={() => {
                void copyCtrlRef.current?.copy(state.text, isEn ? 'Translation' : '译文');
              }}
            >
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
              <span>{copyLabel}</span>
            </button>
          ) : null}

          {!isStreaming ? (
            <button
              type="button"
              className="msg-translation-btn"
              aria-label={retryLabel}
              title={retryLabel}
              onClick={() => {
                void retryMessageTranslation(messageId, sourceText, { modelId });
              }}
            >
              <IconRefresh size={13} />
              <span>{retryLabel}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="msg-translation-btn"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={() => closeMessageTranslation(messageId)}
          >
            <IconClose size={13} />
            <span>{closeLabel}</span>
          </button>
        </div>
      </div>

      {!state.collapsed ? (
        <div className="msg-translation-body">
          {state.status === 'error' ? (
            <div className="msg-translation-error" role="alert">
              <span className="msg-translation-error-text">
                <IconAlertFence size={14} />
                <span>{formatTranslationErrorMessage(state.errorCode, state.error, isEn)}</span>
              </span>
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                onClick={() => {
                  void retryMessageTranslation(messageId, sourceText, { modelId });
                }}
              >
                <IconRefresh size={13} />
                <span>{retryLabel}</span>
              </button>
            </div>
          ) : null}

          {hasText ? (
            <MarkdownView
              content={state.text}
              keyPrefix={`tr-${messageId}-${state.targetLanguage}`}
              isStreaming={isStreaming}
            />
          ) : isStreaming ? (
            <span className="osmat-text-shimmer is-inline">
              {isEn ? 'Translating…' : '正在翻译…'}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});
