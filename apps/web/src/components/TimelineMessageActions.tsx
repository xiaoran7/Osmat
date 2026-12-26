/**
 * Osmat — Timeline Message Actions & Isolated 60Hz `LiveStreamingTurn` (`TimelineMessageActions.tsx`).
 * Split from `TimelineToolGroupCard.tsx` for strict single-file hygiene (< 650 lines).
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TodoChecklistItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { normalizePlanStepStatus, type LiveToolSnapshot, type PlanStepEntry } from '../lib/liveTurnProgress';
import { useStreamingDeltaForSession } from '../state/ephemeralStores';
import type { BranchSiblingInfo } from '../state/productSessionTree';
import type { ActiveStreamingRun } from '../types/product';
import { labelDagCategory, labelDagStatus } from '../utils/copyLabels';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import {
  IconArrowDown,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconCpu,
  IconEdit,
  IconMoreHorizontal,
  IconQuote,
  IconRefresh,
} from './Icons';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { LiveTurnProgress } from './LiveTurnProgress';
import { MarkdownView } from './MarkdownView';
import { ThinkingBlock } from './TimelineToolGroupCard';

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
  isEn, align, buttonClass, timestampLabel, modelLabel, quote, quoteLabel, edit, editDisabled, branch, branchDisabled, branchLabel, retry, retryDisabled, retryModels, onRetryWithModel, children,
}: {
  isEn: boolean; align: 'start' | 'end'; buttonClass: string; timestampLabel?: string; modelLabel?: string;
  quote?: () => void; quoteLabel?: string;
  edit?: () => void; editDisabled?: boolean;
  branch?: () => void; branchDisabled?: boolean; branchLabel?: string;
  retry?: () => void; retryDisabled?: boolean;
  retryModels?: ReadonlyArray<RetryModelOption>;
  onRetryWithModel?: (modelId: string) => void;
  children?: ReactNode;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const canRetryWithModel = Boolean(onRetryWithModel && retryModels && retryModels.length >= 2);
  useEffect(() => {
    if (!anchor) {
      setShowModelPicker(false);
      return;
    }
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = () => setAnchor(null);
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        button.current?.focus();
      }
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
          onBlur={event => {
            const next = event.relatedTarget;
            if (next !== button.current && !(next instanceof Node && event.currentTarget.contains(next))) setAnchor(null);
          }}
          style={messageMenuStyle(anchor, align)}>
          {timestampLabel || modelLabel ? (
            <div className="msg-more-meta">
              {timestampLabel ? <span className="tabular">{timestampLabel}</span> : null}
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
          {retry ? (
            <button type="button" className="msg-more-item" disabled={retryDisabled} onClick={() => { setAnchor(null); retry(); }}>
              <IconRefresh size={13} /><span>{isEn ? 'Retry' : '重试'}</span>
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
  timestampLabel?: string;
  modelLabel?: string;
  retryDisabled?: boolean;
  isEn?: boolean;
  copyAriaLabel?: string;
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
    prev.timestampLabel === next.timestampLabel &&
    prev.modelLabel === next.modelLabel &&
    prev.retryDisabled === next.retryDisabled &&
    prev.isEn === next.isEn &&
    prev.copyAriaLabel === next.copyAriaLabel &&
    sameRenderedBranchInfo(prev.branchSiblingInfo, next.branchSiblingInfo)
  );
}

export const MessageActionRow = memo(function MessageActionRow({
  content, quoteLabel, entryId, onQuote, onBranchEntry,
  onSendToDovet: _onSendToDovet, onRegenerate, onEditResend, onRetry, onRetryEntry, retryModels, onRetryWithModel,
  branchSiblingInfo, onSwitchBranch, align = 'start', timestampLabel, modelLabel, retryDisabled = false, compact = false,
  isEn: isEnProp, copyAriaLabel,
}: MessageActionRowProps) {
  const { locale, t } = useI18n();
  const isEn = isEnProp ?? (locale === 'en');
  const copyBtnText = isEnProp === undefined ? t.copyBtn : (isEn ? 'Copy' : '复制');
  const copiedBtnText = isEnProp === undefined ? t.copiedBtn : (isEn ? 'Copied' : '已复制');
  const branchBtnText = isEnProp === undefined ? t.branchBtn : (isEn ? 'Branch here' : '从此处分支');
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
  const retryHandler = useMemo(() => {
    if (onRetryEntry) return () => onRetryEntry(entryId, content);
    return onRetry ?? onRegenerate;
  }, [onRetryEntry, onRetry, onRegenerate, entryId, content]);
  const retryWithModelHandler = useMemo(() => {
    if (!onRetryWithModel) return undefined;
    return (modelId: string) => onRetryWithModel(entryId, modelId);
  }, [onRetryWithModel, entryId]);
  const hasMeta = Boolean(timestampLabel || modelLabel);
  const showMoreMenu = Boolean(
    retryHandler || (retryWithModelHandler && retryModels && retryModels.length >= 2) || branchHandler || (compact && editHandler) || hasMeta || compact,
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
            disabled={!branchSiblingInfo.prevLeafId}
            aria-label={isEn ? 'Previous branch' : '上一个分支'}
            onClick={() => {
              if (branchSiblingInfo.prevLeafId) {
                const targetEntryId = branchSiblingInfo.siblings[branchSiblingInfo.index - 1]?.entryId;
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
            disabled={!branchSiblingInfo.nextLeafId}
            aria-label={isEn ? 'Next branch' : '下一个分支'}
            onClick={() => {
              if (branchSiblingInfo.nextLeafId) {
                const targetEntryId = branchSiblingInfo.siblings[branchSiblingInfo.index + 1]?.entryId;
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
          timestampLabel={timestampLabel}
          modelLabel={modelLabel}
          quote={compact ? quoteHandler : undefined}
          quoteLabel={quoteActionLabel}
          edit={compact ? editHandler : undefined}
          editDisabled={editDisabled}
          branch={branchHandler}
          branchDisabled={branchDisabled}
          branchLabel={branchBtnText}
          retry={retryHandler}
          retryDisabled={retryDisabled}
          retryModels={retryModels}
          onRetryWithModel={retryWithModelHandler}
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
    command: ((tool.status === 'running' ? toolSummaries?.[tool.id] : undefined) ?? tool.summary) || undefined,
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
