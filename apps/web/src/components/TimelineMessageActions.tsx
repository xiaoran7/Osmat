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
  IconCheck,
  IconCopy,
  IconMoreHorizontal,
  IconRefresh,
} from './Icons';
import { LiveTurnProgress } from './LiveTurnProgress';
import { MarkdownView, copyTextUniversal } from './MarkdownView';
import { ThinkingBlock } from './TimelineToolGroupCard';

function mapLiveTodosToPlanSteps(todos: ReadonlyArray<TodoChecklistItem>): PlanStepEntry[] {
  return todos.map((it) => ({ step: it.title, status: normalizePlanStepStatus(it.status) }));
}

export function JumpToLatest({ isEn, running, onClick }: { isEn: boolean; running: boolean; onClick: () => void }) {
  const label = isEn ? 'Jump to latest' : '回到底部';
  return (
    <button type="button" className="remote-scroll-bottom-btn" onClick={onClick} aria-label={label} title={label}>
      <IconArrowDown size={18} />
      {running ? <span className="remote-scroll-bottom-live-dot" aria-hidden="true" /> : null}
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

export function MessageMoreMenu({ isEn, align, buttonClass, timestampLabel, modelLabel, retry, retryDisabled, children }: {
  isEn: boolean; align: 'start' | 'end'; buttonClass: string; timestampLabel?: string; modelLabel?: string;
  retry?: () => void; retryDisabled?: boolean;
  children?: ReactNode;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!anchor) return;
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
          {retry ? (
            <button type="button" className="msg-more-item" disabled={retryDisabled} onClick={() => { setAnchor(null); retry(); }}>
              <IconRefresh size={13} /><span>{isEn ? 'Retry' : '重试'}</span>
            </button>
          ) : null}
        </div>, document.body)}
    </div>
  );
}

export const MessageActionRow = memo(function MessageActionRow({
  content, quoteLabel: _quoteLabel, entryId: _entryId, onQuote: _onQuote, onBranchEntry: _onBranchEntry,
  onSendToDovet: _onSendToDovet, onRegenerate, onEditResend: _onEditResend, onRetry,
  branchSiblingInfo, onSwitchBranch, align = 'start', timestampLabel, modelLabel, retryDisabled = false, compact = false,
}: {
  content: string; quoteLabel: string; entryId: string;
  onQuote?: (label: string, text: string) => void;
  onBranchEntry?: (entryId: string) => void;
  onSendToDovet?: () => Promise<boolean>;
  onRegenerate?: () => void;
  onEditResend?: () => void;
  onRetry?: () => void;
  branchSiblingInfo?: BranchSiblingInfo | null;
  onSwitchBranch?: (leafId: string) => void;
  align?: 'start' | 'end';
  compact?: boolean;
  timestampLabel?: string;
  modelLabel?: string;
  retryDisabled?: boolean;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [copied, setCopied] = useState(false);

  const hasContent = /\S/.test(content);
  const retryHandler = onRetry ?? onRegenerate;
  const hasMeta = Boolean(timestampLabel || modelLabel);
  const showMoreMenu = Boolean(retryHandler || hasMeta || compact);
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
            onClick={() => { if (branchSiblingInfo.prevLeafId) onSwitchBranch(branchSiblingInfo.prevLeafId); }}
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
            onClick={() => { if (branchSiblingInfo.nextLeafId) onSwitchBranch(branchSiblingInfo.nextLeafId); }}
          >
            &gt;
          </button>
        </span>
      ) : null}
      {hasContent ? (
        <button
          type="button"
          className={compact ? 'msg-more-item' : `msg-action-btn is-icon-only${copied ? ' is-copied' : ''}`}
          aria-label={copied ? t.copiedBtn : t.copyBtn}
          title={copied ? t.copiedBtn : t.copyBtn}
          onClick={() => void copyTextUniversal(content).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } })}
        >
          {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
          {compact && (copied ? t.copiedBtn : t.copyBtn)}
        </button>
      ) : null}
    </>
  );
  return (
    <div className={`msg-action-row${align === 'end' ? ' is-align-end' : ''}`}>
      {!compact && actions}
      {showMoreMenu ? (
        <MessageMoreMenu isEn={isEn} align={align} buttonClass="msg-action-btn is-icon-only"
          timestampLabel={timestampLabel} modelLabel={modelLabel} retry={retryHandler} retryDisabled={retryDisabled}>
          {compact && actions}
        </MessageMoreMenu>
      ) : null}
    </div>
  );
});

const OVERLAY_HINT_DISMISSED_KEY = 'osmat.android.overlayHintDismissed.v1';

function AndroidOverlayPermissionHint({ isEn }: { isEn: boolean }) {
  const [visible, setVisible] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      if (window.localStorage.getItem(OVERLAY_HINT_DISMISSED_KEY) === '1') return false;
    } catch { /* ignore */ }
    const bridge = (window as unknown as {
      OsmatAndroidBridge?: {
        canDrawOverlays?: () => boolean;
        isWorkOverlayEnabled?: () => boolean;
        requestOverlayPermission?: () => boolean;
      };
    }).OsmatAndroidBridge;
    if (!bridge?.canDrawOverlays || !bridge.requestOverlayPermission) return false;
    const enabled = bridge.isWorkOverlayEnabled ? Boolean(bridge.isWorkOverlayEnabled()) : true;
    return enabled && !bridge.canDrawOverlays();
  });

  useEffect(() => {
    if (!visible || typeof window === 'undefined') return;
    const recheck = () => {
      const bridge = (window as unknown as { OsmatAndroidBridge?: { canDrawOverlays?: () => boolean } }).OsmatAndroidBridge;
      if (bridge?.canDrawOverlays?.()) setVisible(false);
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [visible]);

  if (!visible) return null;
  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <button
        type="button"
        className="ah-activity-progressive-btn is-primary"
        onClick={() => {
          const bridge = (window as unknown as { OsmatAndroidBridge?: { requestOverlayPermission?: () => boolean } }).OsmatAndroidBridge;
          bridge?.requestOverlayPermission?.();
        }}
      >
        {isEn ? 'Enable floating overlay to watch progress while switching apps' : '开启工作悬浮窗 · 切屏可实时看进度'}
      </button>
      <button
        type="button"
        className="ah-activity-progressive-btn"
        aria-label={isEn ? 'Dismiss hint' : '暂不提示'}
        onClick={() => {
          setVisible(false);
          try { window.localStorage.setItem(OVERLAY_HINT_DISMISSED_KEY, '1'); } catch { /* ignore */ }
        }}
      >
        {isEn ? 'Not now' : '暂不'}
      </button>
    </div>
  );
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
    () =>
      (showToolActivity ? liveRun.activeTools : []).map((tool) => ({
        id: tool.id, kind: 'tool', title: tool.name,
        command: tool.summary || undefined, status: tool.status,
      })),
    [liveRun.activeTools, showToolActivity],
  );
  const livePlanSteps = useMemo(() => mapLiveTodosToPlanSteps(liveRun.todos), [liveRun.todos]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-live="polite">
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
        isStreamingAssistant={Boolean(assistantText.trim()) || Boolean(showReasoning && thinkingText.trim())}
      />
      <AndroidOverlayPermissionHint isEn={locale === 'en'} />
    </div>
  );
});
