/**
 * Osmat — Responsive Multi-Model Side-by-Side Comparison Cards (`MultiModelCompareGroup.tsx`).
 * Renders both live parallel streaming runs and persisted sibling assistant replies sharing a
 * user `parentId` (or `compareGroupId`).
 * - Desktop (1440x900): horizontal columns, 2x2 grid, or fold back to `< 1/N >` branch pager.
 * - Mobile (390x844): segmented tabs (`role="tablist"`) + single card (`role="tabpanel"`), zero overflow.
 * - Browse vs Promote: reading/scrolling/tab-switching NEVER mutates `activeLeafId`; explicit
 *   promote button sets `activeLeafId` to that model's entry for follow-up turns.
 * Author: Tanner
 */
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { classifyRunError, type ModelDescriptor, type SessionTreeEntry, type WireTokenUsage } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { ActiveCompareRun, CompareTargetLiveState } from '../types/product';
import { copyTextUniversal } from '../utils/clipboardCopy';
import { handleRovingTabKeyDown } from '../utils/useAccessibleOverlay';
import type { AnchorCaptureSpec } from '../utils/useChatViewportStage';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { IconAlertFence, IconCheck, IconCopy, IconLayers, IconRefresh, IconStop } from './Icons';
import { MarkdownView } from './MarkdownView';
import { ModelVendorIcon } from './ModelVendorIcon';
import { ThinkingBlock } from './TimelineToolGroupCard';
import '../styles/compare-cards.css';

export type CompareDesktopLayout = 'horizontal' | 'grid';

export function getCompareShellAnchorId(
  compareGroupId?: string | null,
  userEntryId?: string | null,
  fallbackKey?: string | null,
): string | undefined {
  const key = compareGroupId || userEntryId || fallbackKey;
  return key ? `compare:${key}` : undefined;
}

export interface HistoricalCompareGroup {
  userEntryId: string;
  compareGroupId?: string;
  siblings: SessionTreeEntry[];
  hasExplicitCompareGroup: boolean;
}

/**
 * Indexes groups of >= 2 sibling assistant entries sharing the same user `parentId`
 * (covering both `POST /v1/runs/compare` groups and legacy `Retry with model…` siblings).
 */
export function buildCompareSiblingMap(
  allEntries: ReadonlyArray<SessionTreeEntry>,
): Map<string, HistoricalCompareGroup> {
  const byAssistantId = new Map<string, HistoricalCompareGroup>();
  if (allEntries.length < 2) return byAssistantId;

  const entryById = new Map<string, SessionTreeEntry>();
  for (const e of allEntries) entryById.set(e.id, e);

  const resolveOwningUserId = (entry: SessionTreeEntry): string | null => {
    let cur: SessionTreeEntry | undefined = entry;
    const seen = new Set<string>();
    while (cur && cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = entryById.get(cur.parentId);
      if (!parent) return cur.parentId;
      if (parent.kind === 'user') return parent.id;
      cur = parent;
    }
    return entry.parentId ?? null;
  };

  const groupsByUser = new Map<string, SessionTreeEntry[]>();
  for (const entry of allEntries) {
    if (entry.kind !== 'assistant') continue;
    const ownerUserId = resolveOwningUserId(entry);
    if (!ownerUserId) continue;
    const list = groupsByUser.get(ownerUserId);
    if (list) list.push(entry);
    else groupsByUser.set(ownerUserId, [entry]);
  }

  for (const [userEntryId, siblings] of groupsByUser) {
    if (siblings.length < 2) continue;
    const explicitGroupId = siblings.find((s) => Boolean(s.compareGroupId))?.compareGroupId;
    const group: HistoricalCompareGroup = {
      userEntryId,
      ...(explicitGroupId ? { compareGroupId: explicitGroupId } : {}),
      siblings,
      hasExplicitCompareGroup: Boolean(explicitGroupId),
    };
    for (const s of siblings) {
      byAssistantId.set(s.id, group);
    }
  }
  return byAssistantId;
}

function formatNullableMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatNullableTokens(usage: WireTokenUsage | null | undefined): string | null {
  if (!usage || usage.reported === false) return null;
  const out = usage.outputTokens;
  if (!Number.isFinite(out) || out <= 0) return null;
  return `${out} tok`;
}

interface CompareCardItem {
  key: string;
  modelId: string;
  displayName: string;
  provider?: string;
  status: 'streaming' | 'completed' | 'failed' | 'aborted';
  runId?: string;
  entryId?: string | null;
  content: string;
  thinking?: string;
  errorMessage?: string;
  errorCode?: SessionTreeEntry['errorCode'];
  durationMs: number | null;
  ttftMs: number | null;
  usage: WireTokenUsage | null;
}

function liveTargetToCard(t: CompareTargetLiveState, modelById: ReadonlyMap<string, ModelDescriptor>): CompareCardItem {
  const m = modelById.get(t.modelId);
  return {
    key: t.runId,
    modelId: t.modelId,
    displayName: m?.displayName || t.resolvedModel || t.modelId,
    provider: m?.provider,
    status: t.status,
    runId: t.runId,
    entryId: t.entryId ?? null,
    content: t.assistantText,
    thinking: t.thinkingText || undefined,
    errorMessage: t.errorMessage,
    errorCode: t.errorCode,
    durationMs: t.durationMs,
    ttftMs: t.ttftMs,
    usage: t.usage,
  };
}

function historicalEntryToCard(
  entry: SessionTreeEntry,
  modelById: ReadonlyMap<string, ModelDescriptor>,
  userTimestampMs: number | null,
): CompareCardItem {
  const modelId = entry.modelId || 'unknown';
  const m = modelById.get(modelId);
  const entryTs = Date.parse(entry.timestamp);
  const durationMs =
    userTimestampMs !== null && Number.isFinite(entryTs) && entryTs >= userTimestampMs
      ? entryTs - userTimestampMs
      : null;
  return {
    key: entry.id,
    modelId,
    displayName: m?.displayName || modelId,
    provider: m?.provider,
    status: entry.isError ? 'failed' : 'completed',
    entryId: entry.id,
    content: entry.content ?? '',
    thinking: entry.thinking,
    errorMessage: entry.isError ? (entry.content || undefined) : undefined,
    errorCode: entry.errorCode,
    durationMs,
    ttftMs: typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs) && entry.ttftMs > 0 ? entry.ttftMs : null,
    usage: entry.usage ?? null,
  };
}

export interface CompareCardProps {
  cardKey: string;
  modelId: string;
  displayName: string;
  provider?: string;
  status: 'streaming' | 'completed' | 'failed' | 'aborted';
  runId?: string;
  entryId?: string | null;
  content: string;
  thinking?: string;
  errorMessage?: string;
  errorCode?: SessionTreeEntry['errorCode'];
  durationMs: number | null;
  ttftMs: number | null;
  usage: WireTokenUsage | null;
  isPromoted: boolean;
  showReasoning: boolean;
  findQuery: string;
  mode: 'live' | 'historical';
  userEntryId: string;
  compareGroupId?: string;
  onStopTarget?: (runId: string) => void;
  onRetryTarget?: (modelId: string, userEntryId: string, compareGroupId?: string) => void;
  onPromoteEntry?: (entryId: string) => void;
}

export const CompareCard = memo(function CompareCard({
  cardKey,
  modelId,
  displayName,
  provider,
  status,
  runId,
  entryId,
  content,
  thinking,
  errorMessage,
  errorCode,
  durationMs,
  ttftMs,
  usage,
  isPromoted,
  showReasoning,
  findQuery,
  mode,
  userEntryId,
  compareGroupId,
  onStopTarget,
  onRetryTarget,
  onPromoteEntry,
}: CompareCardProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [copied, setCopied] = useState(false);
  const copyControllerRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);

  useEffect(() => {
    const ctrl = createCopyFeedbackController(setCopied, copyTextUniversal, 1500);
    copyControllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (copyControllerRef.current === ctrl) copyControllerRef.current = null;
    };
  }, []);

  const isFailed = status === 'failed';
  const isAborted = status === 'aborted';
  const isStreaming = status === 'streaming';
  const resolvedErrCode = isFailed
    ? classifyRunError({ code: errorCode, message: errorMessage || content })
    : null;
  const diagnosis = resolvedErrCode ? t.runErrorDiagnosis?.[resolvedErrCode] ?? null : null;
  const durText = formatNullableMs(durationMs);
  const ttftText = formatNullableMs(ttftMs);
  const tokText = formatNullableTokens(usage);

  const handleCopy = () => {
    if (!content.trim()) return;
    const ctrl = copyControllerRef.current;
    if (ctrl) {
      void ctrl.copy(content, displayName);
    } else {
      void copyTextUniversal(content, displayName);
    }
  };

  return (
    <article
      className={`compare-card${isPromoted ? ' is-promoted' : ''}${isFailed ? ' is-failed' : ''}`}
      data-message-id={entryId || undefined}
      data-compare-model={modelId}
      data-compare-entry-id={entryId ?? undefined}
    >
      <header className="compare-card-header">
        <div className="compare-card-model">
          <ModelVendorIcon modelId={modelId} provider={provider} size={15} />
          <span className="compare-card-model-name" title={modelId}>{displayName}</span>
          {isStreaming ? (
            <span className="compare-status-pill is-streaming">
              {isEn ? 'Streaming' : '输出中'}
            </span>
          ) : isAborted ? (
            <span className="compare-status-pill is-aborted">
              {isEn ? 'Stopped' : '已停止'}
            </span>
          ) : isFailed ? (
            <span className="compare-status-pill is-failed">
              {isEn ? 'Error' : '失败'}
            </span>
          ) : null}
        </div>
        <div className="compare-card-metrics tabular">
          {ttftText ? <span title={isEn ? 'Time to first token' : '首字延迟'}>TTFT {ttftText}</span> : null}
          {durText ? <span title={isEn ? 'Duration' : '耗时'}>{durText}</span> : null}
          {tokText ? <span title={isEn ? 'Output tokens' : '输出 Token'}>{tokText}</span> : null}
        </div>
      </header>

      <div className="compare-card-body">
        {showReasoning && thinking?.trim() ? (
          <ThinkingBlock
            title={isEn ? 'Reasoning' : '思考过程'}
            text={thinking}
            findQuery={findQuery}
          />
        ) : null}

        {content.trim() && !(isFailed && diagnosis && resolvedErrCode && errorMessage && content.trim() === errorMessage.trim()) ? (
          <MarkdownView content={content} findQuery={findQuery} keyPrefix={cardKey} isStreaming={isStreaming} />
        ) : isStreaming ? (
          <div className="compare-card-waiting">
            <span className="osmat-text-shimmer is-inline">
              {isEn ? 'Waiting for response…' : '正在等待模型响应…'}
            </span>
          </div>
        ) : null}

        {isFailed && diagnosis && resolvedErrCode ? (
          <div className="run-error-recovery compare-card-error" data-error-code={resolvedErrCode} role="status">
            <div className="run-error-diagnosis">
              <span className="run-error-title">
                <IconAlertFence size={14} className="run-error-icon" />
                <span>{diagnosis.label}</span>
              </span>
              <span className="run-error-hint">{errorMessage || diagnosis.hint}</span>
            </div>
          </div>
        ) : isAborted && !content.trim() ? (
          <div className="compare-card-aborted-note">
            {isEn ? 'Stopped before producing a reply.' : '已在输出前停止。'}
          </div>
        ) : null}
      </div>

      <footer className="compare-card-footer">
        <div className="compare-card-actions-left">
          {isStreaming && runId && onStopTarget ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => onStopTarget(runId)}
            >
              <IconStop size={12} />
              <span>{isEn ? 'Stop' : '停止'}</span>
            </button>
          ) : null}

          {!isStreaming && onRetryTarget && userEntryId && (mode === 'historical' || Boolean(compareGroupId)) ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => onRetryTarget(modelId, userEntryId, compareGroupId)}
            >
              <IconRefresh size={12} />
              <span>{isEn ? 'Retry' : '重试'}</span>
            </button>
          ) : null}

          {content.trim() ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={handleCopy}
              aria-label={isEn ? 'Copy reply' : '复制回复'}
            >
              {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span>{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
            </button>
          ) : null}
        </div>

        <div className="compare-card-actions-right">
          {entryId && onPromoteEntry ? (
            isPromoted ? (
              <span className="compare-promoted-badge">
                <IconCheck size={12} />
                <span>{isEn ? 'Active branch' : '当前分支'}</span>
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-compact btn-primary compare-promote-btn"
                onClick={() => onPromoteEntry(entryId)}
              >
                <span>{isEn ? 'Use as active' : '设为当前分支'}</span>
              </button>
            )
          ) : null}
        </div>
      </footer>
    </article>
  );
});

export interface MultiModelCompareGroupProps {
  mode: 'live' | 'historical';
  liveRun?: ActiveCompareRun;
  historicalGroup?: HistoricalCompareGroup;
  userTimestamp?: string;
  activeEntryId?: string | null;
  modelById: ReadonlyMap<string, ModelDescriptor>;
  isMobile: boolean;
  showReasoning: boolean;
  findQuery?: string;
  onPromoteEntry?: (entryId: string) => void;
  onStopTarget?: (runId: string) => void;
  onStopAll?: (compareGroupId: string) => void;
  onRetryTarget?: (modelId: string, userEntryId: string, compareGroupId?: string) => void;
  onFoldToPager?: () => void;
  onStreamingFrame?: () => void;
  onKeepAnchorPosition?: (spec?: AnchorCaptureSpec) => void;
}

export const MultiModelCompareGroup = memo(function MultiModelCompareGroup({
  mode,
  liveRun,
  historicalGroup,
  userTimestamp,
  activeEntryId,
  modelById,
  isMobile,
  showReasoning,
  findQuery = '',
  onPromoteEntry,
  onStopTarget,
  onStopAll,
  onRetryTarget,
  onFoldToPager,
  onStreamingFrame,
  onKeepAnchorPosition,
}: MultiModelCompareGroupProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const tabIdPrefix = useId();

  const cards = useMemo<CompareCardItem[]>(() => {
    if (mode === 'live' && liveRun) {
      return liveRun.targets.map((target) => liveTargetToCard(target, modelById));
    }
    if (historicalGroup) {
      const parsedUserTs = userTimestamp ? Date.parse(userTimestamp) : NaN;
      const userTsMs = Number.isFinite(parsedUserTs) ? parsedUserTs : null;
      return historicalGroup.siblings.map((entry) => historicalEntryToCard(entry, modelById, userTsMs));
    }
    return [];
  }, [mode, liveRun, historicalGroup, modelById, userTimestamp]);

  const [desktopLayout, setDesktopLayout] = useState<CompareDesktopLayout>(() => (cards.length >= 4 ? 'grid' : 'horizontal'));
  // Local browse tab index on mobile — intentionally isolated from `activeLeafId`!
  const [browsedIndex, setBrowsedIndex] = useState<number>(() => {
    if (!activeEntryId) return 0;
    const idx = cards.findIndex((c) => c.entryId === activeEntryId);
    return idx >= 0 ? idx : 0;
  });

  useLayoutEffect(() => {
    if (mode !== 'live' || !liveRun || findQuery) return;
    onStreamingFrame?.();
  }, [mode, liveRun, findQuery, onStreamingFrame]);

  const prevDesktopLayoutRef = useRef(desktopLayout);
  useLayoutEffect(() => {
    if (prevDesktopLayoutRef.current === desktopLayout) return;
    prevDesktopLayoutRef.current = desktopLayout;
    onStreamingFrame?.();
  }, [desktopLayout, onStreamingFrame]);

  if (cards.length === 0) return null;

  const safeTabIndex = Math.max(0, Math.min(browsedIndex, cards.length - 1));
  const mobileTabKeys = cards.map((_, idx) => String(idx));
  const mobilePanelId = `${tabIdPrefix}-compare-panel`;
  const activeMobileTabId = `${tabIdPrefix}-compare-tab-${safeTabIndex}`;
  const streamingCount = cards.filter((c) => c.status === 'streaming').length;
  const userEntryId = mode === 'live' ? (liveRun?.userEntryId ?? '') : (historicalGroup?.userEntryId ?? '');
  const compareGroupId = mode === 'live' ? liveRun?.compareGroupId : historicalGroup?.compareGroupId;
  const shellAnchorId = getCompareShellAnchorId(compareGroupId, userEntryId, cards[0]?.key);

  const handleDesktopLayoutChange = (nextLayout: CompareDesktopLayout) => {
    if (nextLayout === desktopLayout) return;
    onKeepAnchorPosition?.(
      shellAnchorId ? { preferredId: shellAnchorId, sourceId: shellAnchorId, targetId: shellAnchorId } : undefined,
    );
    setDesktopLayout(nextLayout);
  };

  const renderCard = (card: CompareCardItem) => (
    <CompareCard
      key={card.key}
      cardKey={card.key}
      modelId={card.modelId}
      displayName={card.displayName}
      provider={card.provider}
      status={card.status}
      runId={card.runId}
      entryId={card.entryId}
      content={card.content}
      thinking={card.thinking}
      errorMessage={card.errorMessage}
      errorCode={card.errorCode}
      durationMs={card.durationMs}
      ttftMs={card.ttftMs}
      usage={card.usage}
      isPromoted={Boolean(activeEntryId && card.entryId && card.entryId === activeEntryId)}
      showReasoning={showReasoning}
      findQuery={findQuery}
      mode={mode}
      userEntryId={userEntryId}
      compareGroupId={compareGroupId}
      onStopTarget={onStopTarget}
      onRetryTarget={onRetryTarget}
      onPromoteEntry={onPromoteEntry}
    />
  );

  return (
    <section
      className="compare-group-shell"
      data-message-id={shellAnchorId}
      data-compare-layout={isMobile ? 'tabs' : desktopLayout}
      aria-label={isEn ? 'Parallel model comparison' : '多模型并行对比'}
    >
      <div className="compare-group-toolbar">
        <div className="compare-group-meta">
          <IconLayers size={14} />
          <span className="compare-group-title">
            {isEn ? `Comparing ${cards.length} models` : `并行对比 ${cards.length} 个模型`}
          </span>
          {streamingCount > 0 ? (
            <span className="compare-group-progress tabular">
              {isEn ? `${streamingCount} streaming` : `${streamingCount} 个输出中`}
            </span>
          ) : null}
        </div>

        <div className="compare-group-controls">
          {streamingCount > 0 && compareGroupId && onStopAll ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle compare-stop-all-btn"
              onClick={() => onStopAll(compareGroupId)}
            >
              <IconStop size={12} />
              <span>{isEn ? 'Stop all' : '全部停止'}</span>
            </button>
          ) : null}

          {!isMobile ? (
            <div className="compare-layout-switch" role="group" aria-label={isEn ? 'Comparison layout' : '对比视图布局'}>
              <button
                type="button"
                className={`compare-layout-btn${desktopLayout === 'horizontal' ? ' is-active' : ''}`}
                aria-pressed={desktopLayout === 'horizontal'}
                onClick={() => handleDesktopLayoutChange('horizontal')}
              >
                {isEn ? 'Columns' : '横排'}
              </button>
              <button
                type="button"
                className={`compare-layout-btn${desktopLayout === 'grid' ? ' is-active' : ''}`}
                aria-pressed={desktopLayout === 'grid'}
                onClick={() => handleDesktopLayoutChange('grid')}
              >
                {isEn ? '2×2 Grid' : '网格'}
              </button>
            </div>
          ) : null}

          {onFoldToPager && mode === 'historical' ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle compare-fold-btn"
              onClick={onFoldToPager}
            >
              {isEn ? 'Fold (< 1/N >)' : '折叠为分页'}
            </button>
          ) : null}
        </div>
      </div>

      {isMobile ? (
        <div className="compare-mobile-tabs-wrap">
          <div
            className="compare-mobile-tablist"
            role="tablist"
            aria-label={isEn ? 'Model replies' : '模型回复切换'}
            onKeyDown={(event) => {
              handleRovingTabKeyDown(event, mobileTabKeys, String(safeTabIndex), (next) => {
                setBrowsedIndex(Number(next));
              });
            }}
          >
            {cards.map((card, idx) => {
              const selected = idx === safeTabIndex;
              const isPromoted = Boolean(activeEntryId && card.entryId && card.entryId === activeEntryId);
              const tabId = `${tabIdPrefix}-compare-tab-${idx}`;
              return (
                <button
                  key={card.key}
                  id={tabId}
                  type="button"
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls={mobilePanelId}
                  className={`compare-mobile-tab${selected ? ' is-active' : ''}${isPromoted ? ' is-promoted' : ''}`}
                  onClick={() => setBrowsedIndex(idx)}
                >
                  <ModelVendorIcon modelId={card.modelId} provider={card.provider} size={13} />
                  <span className="compare-mobile-tab-name">{card.displayName}</span>
                  {card.status === 'streaming' ? <span className="compare-tab-dot is-streaming" aria-hidden="true" /> : null}
                  {card.status === 'failed' ? <span className="compare-tab-dot is-failed" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
          <div
            id={mobilePanelId}
            role="tabpanel"
            aria-labelledby={activeMobileTabId}
            className="compare-mobile-tabpanel"
          >
            {renderCard(cards[safeTabIndex]!)}
          </div>
        </div>
      ) : (
        <div
          className={`compare-cards-grid is-${desktopLayout}`}
          style={
            desktopLayout === 'horizontal'
              ? { gridTemplateColumns: `repeat(${Math.min(cards.length, 4)}, minmax(0, 1fr))` }
              : undefined
          }
        >
          {cards.map(renderCard)}
        </div>
      )}
    </section>
  );
});
