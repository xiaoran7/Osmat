/**
 * Osmat — Timeline Message Actions & Isolated 60Hz `LiveStreamingTurn` (`TimelineMessageActions.tsx`).
 * Split from `TimelineToolGroupCard.tsx` for strict single-file hygiene (< 650 lines).
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TodoChecklistItem } from '@osmat/protocol';
import { useI18n, type OsmatLocale } from '../i18n/messages';
import { normalizePlanStepStatus, type LiveToolSnapshot, type PlanStepEntry } from '../lib/liveTurnProgress';
import { buildExportFilename, deliverSessionExport, type SessionExportSource } from '../lib/sessionExport';
import { buildSingleTurnExportDocument } from '../lib/sessionVisualExport';
import { useStreamingDeltaForSession } from '../state/ephemeralStores';
import type { BranchSiblingInfo } from '../state/productSessionTree';
import type { ActiveStreamingRun } from '../types/product';
import { labelDagCategory, labelDagStatus } from '../utils/copyLabels';
import { isElementFocused, recordPendingBranchPagerFocus } from '../utils/readingControlFocus';
import {
  getActiveSpeechEntryId,
  isSpeechPlaybackSupported,
  normalizeReadableText,
  stopMessageSpeech,
  subscribeSpeechPlayback,
  toggleMessageSpeech,
} from '../utils/speechPlayback';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { isImeComposingEvent } from '../utils/useAccessibleOverlay';
import {
  getPreferredTranslateLanguage,
  TRANSLATE_LANGUAGES,
  type TranslateLanguageOption,
} from '../state/messageTranslationStore';
import {
  IconArrowDown,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconCpu,
  IconEdit,
  IconGlobe,
  IconImage,
  IconLanguages,
  IconMoreHorizontal,
  IconQuote,
  IconRefresh,
  IconRestore,
  IconStop,
  IconVolume,
} from './Icons';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { LiveTurnProgress } from './LiveTurnProgress';
import { MarkdownView } from './MarkdownView';
import { formatEntryTime, ThinkingBlock } from './TimelineToolGroupCard';

function mapLiveTodosToPlanSteps(todos: ReadonlyArray<TodoChecklistItem>): PlanStepEntry[] {
  return todos.map((it) => ({ step: it.title, status: normalizePlanStepStatus(it.status) }));
}

export function JumpToLatest({ isEn, running, onClick }: { isEn: boolean; running: boolean; onClick: () => void }) {
  const label = isEn ? 'Jump to latest' : '回到底部';
  return (
    <button type="button" className="remote-scroll-bottom-btn" onClick={onClick} aria-label={label} title={label}>
      {running ? <span className="remote-scroll-bottom-live-dot" aria-hidden="true" /> : <IconArrowDown size={15} />}
      {label}
    </button>
  );
}

function messageMenuStyle(anchor: DOMRect, align: 'start' | 'end') {
  const zoom = getActiveCssZoom();
  const viewportWidth = window.innerWidth / zoom;
  const width = Math.min(210, viewportWidth - 24);
  const left = align === 'end' ? anchor.right / zoom - width : anchor.left / zoom;
  const spaceAbove = anchor.top / zoom;
  const spaceBelow = (window.innerHeight - anchor.bottom) / zoom;
  return {
    width,
    left: Math.max(12, Math.min(viewportWidth - width - 12, left)),
    ...(spaceAbove > spaceBelow ? { bottom: (window.innerHeight - anchor.top) / zoom + 6 } : { top: anchor.bottom / zoom + 6 }),
    maxHeight: Math.max(spaceAbove, spaceBelow) - 18,
  };
}

export interface RetryModelOption {
  id: string;
  displayName?: string;
}

export function MessageMoreMenu({
  isEn, align, buttonClass, timestamp, timestampLabel, modelLabel, quote, quoteLabel, edit, editDisabled, branch, branchDisabled, branchLabel, restore, restoreDisabled, restoreLabel, retry, retryDisabled, retryModels, onRetryWithModel, onTranslate, translateLanguages = TRANSLATE_LANGUAGES, exportPng, exportHtml, exportPngLabel, exportHtmlLabel, children,
}: {
  isEn: boolean; align: 'start' | 'end'; buttonClass: string; timestamp?: string | number; timestampLabel?: string; modelLabel?: string;
  quote?: () => void; quoteLabel?: string;
  edit?: () => void; editDisabled?: boolean;
  branch?: () => void; branchDisabled?: boolean; branchLabel?: string;
  restore?: () => void; restoreDisabled?: boolean; restoreLabel?: string;
  retry?: () => void; retryDisabled?: boolean;
  retryModels?: ReadonlyArray<RetryModelOption>;
  onRetryWithModel?: (modelId: string) => void;
  onTranslate?: (targetLanguage: string) => void;
  translateLanguages?: ReadonlyArray<TranslateLanguageOption>;
  exportPng?: () => void;
  exportHtml?: () => void;
  exportPngLabel?: string;
  exportHtmlLabel?: string;
  children?: ReactNode;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showTranslatePicker, setShowTranslatePicker] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const canRetryWithModel = Boolean(onRetryWithModel && retryModels && retryModels.length >= 2);
  const preferredTranslateLang = anchor && onTranslate ? getPreferredTranslateLanguage() : '';
  const resolvedTimestampLabel = anchor ? (timestampLabel || (timestamp ? formatEntryTime(timestamp) : '')) : '';
  useEffect(() => {
    if (!anchor) {
      setShowModelPicker(false);
      setShowTranslatePicker(false);
      return;
    }
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = () => setAnchor(null);
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposingEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('scroll', outside, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('scroll', outside, true);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);
  return (
    <div className="msg-more-wrap">
      <button ref={button} type="button" className={`${buttonClass}${anchor ? ' is-active' : ''}`}
        aria-label={isEn ? 'More message actions' : '更多消息操作'} aria-expanded={Boolean(anchor)}
        onClick={event => setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect())}>
        <IconMoreHorizontal size={17} />
      </button>
      {anchor && createPortal(
        <div ref={menu} className="msg-more-menu" role="group" aria-label={isEn ? 'Message actions' : '消息操作'}
          onKeyDown={event => {
            if (event.key !== 'Escape' || isImeComposingEvent(event)) return;
            event.preventDefault();
            event.stopPropagation();
            setAnchor(null);
            button.current?.focus({ preventScroll: true });
          }}
          onBlur={event => {
            const next = event.relatedTarget;
            if (next !== button.current && !(next instanceof Node && event.currentTarget.contains(next))) setAnchor(null);
          }}
          style={messageMenuStyle(anchor, align)}>
          {resolvedTimestampLabel || modelLabel ? (
            <div className="msg-more-meta">
              {resolvedTimestampLabel ? <span className="tabular">{resolvedTimestampLabel}</span> : null}
              {modelLabel ? <span>{modelLabel}</span> : null}
            </div>
          ) : null}
          {children}
          {quote ? (
            <button type="button" className="msg-more-item" onClick={() => { setAnchor(null); quote(); }}>
              <IconQuote size={13} /><span>{quoteLabel ?? (isEn ? 'Quote' : '引用')}</span>
            </button>
          ) : null}
          {edit ? (
            <button type="button" className="msg-more-item" disabled={editDisabled} onClick={() => { setAnchor(null); edit(); }}>
              <IconEdit size={13} /><span>{isEn ? 'Edit' : '编辑'}</span>
            </button>
          ) : null}
          {branch ? (
            <button type="button" className="msg-more-item" disabled={branchDisabled} onClick={() => { setAnchor(null); branch(); }}>
              <IconBranch size={13} /><span>{branchLabel ?? (isEn ? 'Branch here' : '从此处分支')}</span>
            </button>
          ) : null}
          {restore ? (
            <button type="button" className="msg-more-item" disabled={restoreDisabled} onClick={() => { setAnchor(null); restore(); }}>
              <IconRestore size={13} /><span>{restoreLabel ?? (isEn ? 'Restore' : '恢复到此步')}</span>
            </button>
          ) : null}
          {retry ? (
            <button type="button" className="msg-more-item" disabled={retryDisabled} onClick={() => { setAnchor(null); retry(); }}>
              <IconRefresh size={13} /><span>{isEn ? 'Retry' : '重试'}</span>
            </button>
          ) : null}
          {onTranslate ? (
            <>
              <button
                type="button"
                className={`msg-more-item msg-more-subtrigger${showTranslatePicker ? ' is-open' : ''}`}
                aria-expanded={showTranslatePicker}
                onClick={() => setShowTranslatePicker((open) => !open)}
              >
                <IconLanguages size={13} />
                <span className="msg-more-item-label">{isEn ? 'Translate…' : '翻译…'}</span>
                <span className="msg-more-chevron" aria-hidden="true">
                  {showTranslatePicker ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                </span>
              </button>
              {showTranslatePicker ? (
                <div className="msg-more-model-list" role="group" aria-label={isEn ? 'Choose translation language' : '选择目标语言'}>
                  {translateLanguages.map((lang) => (
                    <button
                      key={lang.code}
                      type="button"
                      className="msg-more-item msg-more-model-item"
                      onClick={() => {
                        setAnchor(null);
                        setShowTranslatePicker(false);
                        onTranslate(lang.code);
                      }}
                    >
                      <span className="msg-more-item-label">{isEn ? lang.labelEn : lang.labelZh}</span>
                      {preferredTranslateLang === lang.code ? (
                        <span className="msg-more-lang-check" aria-hidden="true"><IconCheck size={12} /></span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
          {exportPng ? (
            <button type="button" className="msg-more-item" onClick={() => { setAnchor(null); exportPng(); }}>
              <IconImage size={13} /><span>{exportPngLabel ?? (isEn ? 'Export message as PNG' : '导出此条 PNG')}</span>
            </button>
          ) : null}
          {exportHtml ? (
            <button type="button" className="msg-more-item" onClick={() => { setAnchor(null); exportHtml(); }}>
              <IconGlobe size={13} /><span>{exportHtmlLabel ?? (isEn ? 'Export message as HTML' : '导出此条 HTML')}</span>
            </button>
          ) : null}
          {canRetryWithModel && retryModels && onRetryWithModel ? (
            <>
              <button
                type="button"
                className={`msg-more-item msg-more-subtrigger${showModelPicker ? ' is-open' : ''}`}
                disabled={retryDisabled}
                aria-expanded={showModelPicker}
                onClick={() => setShowModelPicker((open) => !open)}
              >
                <IconCpu size={13} />
                <span className="msg-more-item-label">{isEn ? 'Retry with model…' : '换模型重试…'}</span>
                <span className="msg-more-chevron" aria-hidden="true">
                  {showModelPicker ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                </span>
              </button>
              {showModelPicker ? (
                <div className="msg-more-model-list" role="group" aria-label={isEn ? 'Choose model to retry' : '选择重试模型'}>
                  {retryModels.map((model) => {
                    const label = model.displayName?.trim() || model.id;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        className="msg-more-item msg-more-model-item"
                        disabled={retryDisabled}
                        title={model.id}
                        onClick={() => {
                          setAnchor(null);
                          setShowModelPicker(false);
                          onRetryWithModel(model.id);
                        }}
                      >
                        <span className="msg-more-item-label">{label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : null}
        </div>, document.body)}
    </div>
  );
}

interface MessageActionRowProps {
  content: string;
  quoteLabel: string;
  entryId: string;
  onQuote?: (label: string, text: string) => void;
  onBranchEntry?: (entryId: string) => void;
  onRestoreEntry?: (entryId: string) => void;
  onSendToDovet?: () => Promise<boolean>;
  onRegenerate?: () => void;
  onEditResend?: (entryId: string, content: string) => void;
  onRetry?: () => void;
  onRetryEntry?: (entryId: string, content: string) => void;
  retryModels?: ReadonlyArray<RetryModelOption>;
  onRetryWithModel?: (entryId: string, modelId: string) => void;
  branchSiblingInfo?: BranchSiblingInfo | null;
  onSwitchBranch?: (leafId: string, forkEntryId?: string, targetEntryId?: string) => void;
  align?: 'start' | 'end';
  compact?: boolean;
  timestamp?: string | number;
  timestampLabel?: string;
  modelLabel?: string;
  retryDisabled?: boolean;
  isEn?: boolean;
  copyAriaLabel?: string;
  exportSource?: SessionExportSource;
  thinking?: string;
  onExportMessage?: (format: 'png' | 'html') => void | Promise<void>;
  onTranslate?: (entryId: string, content: string, targetLanguage: string) => void;
}

function sameRenderedBranchInfo(a?: BranchSiblingInfo | null, b?: BranchSiblingInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.index === b.index && a.total === b.total && a.prevLeafId === b.prevLeafId && a.nextLeafId === b.nextLeafId;
}

function areMessageActionRowPropsEqual(prev: MessageActionRowProps, next: MessageActionRowProps): boolean {
  return (
    prev.content === next.content &&
    prev.quoteLabel === next.quoteLabel &&
    prev.entryId === next.entryId &&
    prev.onQuote === next.onQuote &&
    prev.onBranchEntry === next.onBranchEntry &&
    prev.onRestoreEntry === next.onRestoreEntry &&
    prev.onSendToDovet === next.onSendToDovet &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onEditResend === next.onEditResend &&
    prev.onRetry === next.onRetry &&
    prev.onRetryEntry === next.onRetryEntry &&
    prev.retryModels === next.retryModels &&
    prev.onRetryWithModel === next.onRetryWithModel &&
    prev.onSwitchBranch === next.onSwitchBranch &&
    prev.align === next.align &&
    prev.compact === next.compact &&
    prev.timestamp === next.timestamp &&
    prev.timestampLabel === next.timestampLabel &&
    prev.modelLabel === next.modelLabel &&
    prev.retryDisabled === next.retryDisabled &&
    prev.isEn === next.isEn &&
    prev.copyAriaLabel === next.copyAriaLabel &&
    prev.exportSource === next.exportSource &&
    prev.thinking === next.thinking &&
    prev.onExportMessage === next.onExportMessage &&
    prev.onTranslate === next.onTranslate &&
    sameRenderedBranchInfo(prev.branchSiblingInfo, next.branchSiblingInfo)
  );
}

const MessageSpeechButton = memo(function MessageSpeechButton({
  entryId,
  content,
  locale,
  isEn,
  compact,
}: {
  entryId: string;
  content: string;
  locale: OsmatLocale;
  isEn: boolean;
  compact: boolean;
}) {
  const activeEntryId = useSyncExternalStore(subscribeSpeechPlayback, getActiveSpeechEntryId, getActiveSpeechEntryId);
  const readableText = useMemo(() => normalizeReadableText(content), [content]);
  if (!isSpeechPlaybackSupported() || !readableText) return null;
  const isSpeaking = activeEntryId === entryId;
  const label = isSpeaking
    ? (isEn ? 'Stop reading' : '停止朗读')
    : (isEn ? 'Read aloud' : '朗读');
  return (
    <button
      type="button"
      className={compact ? `msg-more-item${isSpeaking ? ' is-active' : ''}` : `msg-action-btn is-icon-only${isSpeaking ? ' is-active' : ''}`}
      aria-label={label}
      aria-pressed={isSpeaking}
      title={label}
      onClick={() => { toggleMessageSpeech(entryId, content, locale); }}
    >
      {isSpeaking ? <IconStop size={15} /> : <IconVolume size={15} />}
      {compact && label}
    </button>
  );
});

export const MessageActionRow = memo(function MessageActionRow({
  content, quoteLabel, entryId, onQuote, onBranchEntry, onRestoreEntry,
  onSendToDovet: _onSendToDovet, onRegenerate, onEditResend, onRetry, onRetryEntry, retryModels, onRetryWithModel,
  branchSiblingInfo, onSwitchBranch, align = 'start', timestamp, timestampLabel, modelLabel, retryDisabled = false, compact = false,
  isEn: isEnProp, copyAriaLabel, exportSource = 'local', thinking, onExportMessage, onTranslate,
}: MessageActionRowProps) {
  const { locale, t } = useI18n();
  const isEn = isEnProp ?? (locale === 'en');
  const copyBtnText = isEnProp === undefined ? t.copyBtn : (isEn ? 'Copy' : '复制');
  const copiedBtnText = isEnProp === undefined ? t.copiedBtn : (isEn ? 'Copied' : '已复制');
  const branchBtnText = isEnProp === undefined ? t.branchBtn : (isEn ? 'Branch here' : '从此处分支');
  const exportPngText = isEnProp === undefined ? t.exportMessagePng : (isEn ? 'Export message as PNG' : '导出此条 PNG');
  const exportHtmlText = isEnProp === undefined ? t.exportMessageHtml : (isEn ? 'Export message as HTML' : '导出此条 HTML');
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
  useEffect(() => () => {
    stopMessageSpeech(entryId);
  }, [entryId]);

  const hasContent = /\S/.test(content);
  const quoteHandler = useMemo(() => {
    if (!onQuote || !hasContent) return undefined;
    return () => {
      onQuote(quoteLabel, content);
    };
  }, [onQuote, hasContent, quoteLabel, content]);
  const editDisabled = retryDisabled || !hasContent;
  const branchDisabled = retryDisabled || !hasContent;
  const quoteActionLabel = isEn ? 'Quote' : '引用';
  const editLabel = isEn ? 'Edit' : '编辑';
  const editHandler = useMemo(() => {
    if (!onEditResend) return undefined;
    return () => {
      if (!editDisabled) onEditResend(entryId, content);
    };
  }, [onEditResend, editDisabled, entryId, content]);
  const branchHandler = useMemo(() => {
    if (!onBranchEntry) return undefined;
    return () => {
      if (!branchDisabled) onBranchEntry(entryId);
    };
  }, [onBranchEntry, branchDisabled, entryId]);
  const restoreHandler = useMemo(() => {
    if (!onRestoreEntry) return undefined;
    return () => {
      if (!retryDisabled) onRestoreEntry(entryId);
    };
  }, [onRestoreEntry, retryDisabled, entryId]);
  const retryHandler = useMemo(() => {
    if (onRetryEntry) return () => onRetryEntry(entryId, content);
    return onRetry ?? onRegenerate;
  }, [onRetryEntry, onRetry, onRegenerate, entryId, content]);
  const retryWithModelHandler = useMemo(() => {
    if (!onRetryWithModel) return undefined;
    return (modelId: string) => onRetryWithModel(entryId, modelId);
  }, [onRetryWithModel, entryId]);
  const triggerSingleTurnExport = useMemo(() => {
    if (!hasContent) return undefined;
    return (format: 'png' | 'html') => {
      if (onExportMessage) {
        void onExportMessage(format);
        return;
      }
      const prefix = exportSource === 'remote' ? 'agenthub' : 'osmat';
      const doc = buildSingleTurnExportDocument({
        entryId,
        role: align === 'end' ? 'user' : 'assistant',
        content,
        thinking,
        modelLabel,
        timestamp,
        source: exportSource,
        title: quoteLabel,
      });
      void deliverSessionExport(format, {
        markdown: content,
        json: '',
        mdFilename: buildExportFilename(prefix, quoteLabel, entryId, 'md'),
        jsonFilename: buildExportFilename(prefix, quoteLabel, entryId, 'json'),
        htmlFilename: buildExportFilename(prefix, quoteLabel, entryId, 'html'),
        pngFilename: buildExportFilename(prefix, quoteLabel, entryId, 'png'),
        document: doc,
      });
    };
  }, [hasContent, onExportMessage, exportSource, entryId, align, content, thinking, modelLabel, timestamp, quoteLabel]);
  const exportPngHandler = useMemo(
    () => (triggerSingleTurnExport ? () => triggerSingleTurnExport('png') : undefined),
    [triggerSingleTurnExport],
  );
  const exportHtmlHandler = useMemo(
    () => (triggerSingleTurnExport ? () => triggerSingleTurnExport('html') : undefined),
    [triggerSingleTurnExport],
  );
  const translateHandler = useMemo(
    () => (onTranslate && hasContent ? (targetLanguage: string) => onTranslate(entryId, content, targetLanguage) : undefined),
    [onTranslate, hasContent, entryId, content],
  );
  const hasMeta = Boolean(timestampLabel || timestamp || modelLabel);
  const showMoreMenu = Boolean(
    retryHandler || (retryWithModelHandler && retryModels && retryModels.length >= 2) || branchHandler || restoreHandler || (compact && editHandler) || translateHandler || exportPngHandler || exportHtmlHandler || hasMeta || compact,
  );
  const actions = (
    <>
      {branchSiblingInfo && branchSiblingInfo.total > 1 && onSwitchBranch ? (
        <span
          className="msg-branch-pager tabular"
          aria-label={isEn ? 'Switch conversation branch' : '切换会话分支'}
        >
          <button
            type="button"
            className="msg-action-btn is-icon-only"
            data-branch-dir="prev"
            disabled={!branchSiblingInfo.prevLeafId}
            aria-label={isEn ? 'Previous branch' : '上一个分支'}
            onClick={(event) => {
              if (branchSiblingInfo.prevLeafId) {
                const targetEntryId = branchSiblingInfo.siblings[branchSiblingInfo.index - 1]?.entryId;
                if (targetEntryId && isElementFocused(event?.currentTarget)) {
                  recordPendingBranchPagerFocus({ targetEntryId, direction: 'prev' });
                }
                onSwitchBranch(branchSiblingInfo.prevLeafId, entryId, targetEntryId);
              }
            }}
          >
            &lt;
          </button>
          <span className="msg-branch-count">
            {branchSiblingInfo.index + 1}/{branchSiblingInfo.total}
          </span>
          <button
            type="button"
            className="msg-action-btn is-icon-only"
            data-branch-dir="next"
            disabled={!branchSiblingInfo.nextLeafId}
            aria-label={isEn ? 'Next branch' : '下一个分支'}
            onClick={(event) => {
              if (branchSiblingInfo.nextLeafId) {
                const targetEntryId = branchSiblingInfo.siblings[branchSiblingInfo.index + 1]?.entryId;
                if (targetEntryId && isElementFocused(event?.currentTarget)) {
                  recordPendingBranchPagerFocus({ targetEntryId, direction: 'next' });
                }
                onSwitchBranch(branchSiblingInfo.nextLeafId, entryId, targetEntryId);
              }
            }}
          >
            &gt;
          </button>
        </span>
      ) : null}
      {hasContent ? (
        <button
          type="button"
          className={compact ? 'msg-more-item' : `msg-action-btn is-icon-only${copied ? ' is-copied' : ''}`}
          aria-label={copied ? copiedBtnText : (copyAriaLabel ?? copyBtnText)}
          title={copied ? copiedBtnText : copyBtnText}
          onClick={() => { void copyCtrlRef.current?.copy(content, quoteLabel); }}
        >
          {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
          {compact && (copied ? copiedBtnText : copyBtnText)}
        </button>
      ) : null}
      <MessageSpeechButton
        entryId={entryId}
        content={content}
        locale={isEn ? 'en' : 'zh'}
        isEn={isEn}
        compact={compact}
      />
      {!compact && quoteHandler ? (
        <button
          type="button"
          className="msg-action-btn is-icon-only"
          aria-label={quoteActionLabel}
          title={quoteActionLabel}
          onClick={quoteHandler}
        >
          <IconQuote size={15} />
        </button>
      ) : null}
      {!compact && editHandler ? (
        <button
          type="button"
          className="msg-action-btn is-icon-only"
          disabled={editDisabled}
          aria-label={editLabel}
          title={editLabel}
          onClick={editHandler}
        >
          <IconEdit size={15} />
        </button>
      ) : null}
    </>
  );
  return (
    <div className={`msg-action-row${align === 'end' ? ' is-align-end' : ''}`}>
      {!compact && actions}
      {showMoreMenu ? (
        <MessageMoreMenu
          isEn={isEn}
          align={align}
          buttonClass="msg-action-btn is-icon-only"
          timestamp={timestamp}
          timestampLabel={timestampLabel}
          modelLabel={modelLabel}
          quote={compact ? quoteHandler : undefined}
          quoteLabel={quoteActionLabel}
          edit={compact ? editHandler : undefined}
          editDisabled={editDisabled}
          branch={branchHandler}
          branchDisabled={branchDisabled}
          branchLabel={branchBtnText}
          restore={restoreHandler}
          restoreDisabled={retryDisabled}
          retry={retryHandler}
          retryDisabled={retryDisabled}
          retryModels={retryModels}
          onRetryWithModel={retryWithModelHandler}
          onTranslate={translateHandler}
          exportPng={exportPngHandler}
          exportHtml={exportHtmlHandler}
          exportPngLabel={exportPngText}
          exportHtmlLabel={exportHtmlText}
        >
          {compact && actions}
        </MessageMoreMenu>
      ) : null}
    </div>
  );
}, areMessageActionRowPropsEqual);

export function buildLiveToolSnapshots(
  activeTools: ActiveStreamingRun['activeTools'],
  showToolActivity: boolean,
  toolSummaries?: Readonly<Record<string, string>>,
): LiveToolSnapshot[] {
  return (showToolActivity ? activeTools : []).map((tool) => ({
    id: tool.id,
    kind: 'tool',
    title: tool.name,
    command: tool.summary || undefined,
    output: tool.status === 'running' ? toolSummaries?.[tool.id] : undefined,
    status: tool.status,
  }));
}

/** Isolated 60Hz leaf subscriber: streams thinking/assistant deltas with ZERO parent or historical-message re-renders. */
export const LiveStreamingTurn = memo(function LiveStreamingTurn({
  sessionId, liveRun, showReasoning, showToolActivity, findQuery, onStreamingFrame,
}: {
  sessionId: string; liveRun: ActiveStreamingRun; showReasoning: boolean;
  showToolActivity: boolean; findQuery: string; onStreamingFrame: () => void;
}) {
  const { locale } = useI18n();
  const delta = useStreamingDeltaForSession(sessionId);
  const thinkingText = delta?.thinkingText ?? liveRun.thinkingText;
  const assistantText = delta?.assistantText ?? liveRun.assistantText;
  const toolSummaries = delta && delta.runId === liveRun.runId ? delta.toolSummaries : undefined;
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (findQuery || rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      onStreamingFrame();
    });
  }, [assistantText, thinkingText, liveRun.activeTools.length, findQuery, onStreamingFrame]);

  useEffect(() => () => {
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
  }, []);

  const liveToolItems = useMemo<LiveToolSnapshot[]>(
    () => buildLiveToolSnapshots(liveRun.activeTools, showToolActivity, toolSummaries),
    [liveRun.activeTools, showToolActivity, toolSummaries],
  );
  const livePlanSteps = useMemo(() => mapLiveTodosToPlanSteps(liveRun.todos), [liveRun.todos]);

  return (
    <div data-message-id={liveRun.runId} style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-live="polite">
      {showReasoning && thinkingText.trim() ? (
        <ThinkingBlock title={locale === 'en' ? 'Thinking' : '正在思考'} text={thinkingText} isLive />
      ) : null}
      {assistantText.trim() ? (
        <article className="remote-message assistant">
          <div className="remote-message-body">
            <MarkdownView content={assistantText} findQuery={findQuery} keyPrefix="live" isStreaming />
          </div>
        </article>
      ) : null}
      {liveRun.liveDagNodes && liveRun.liveDagNodes.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} aria-label={locale === 'en' ? 'Multi-model orchestration' : '多模型并行编排进度'}>
          {liveRun.liveDagNodes.map((node) => (
            <span key={node.id} className={`pill${node.status === 'failed' ? ' pill-danger' : node.status === 'completed' ? ' pill-ok' : ''}`}>
              {labelDagCategory(node.category)} · {node.title} · {labelDagStatus(node.status)}
            </span>
          ))}
        </div>
      ) : null}
      <LiveTurnProgress
        items={liveToolItems}
        eventPlanSteps={livePlanSteps}
        activeTurnKey={liveRun.runId}
        startedAtMs={liveRun.startedAtMs}
        isTurnExecuting
        isStreamingAssistant={Boolean(assistantText.trim())}
      />
    </div>
  );
});
