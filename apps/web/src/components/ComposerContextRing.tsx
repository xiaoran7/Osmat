/**
 * Osmat v2.5.5 — Claude Desktop-Style Context Usage Ring & Breakdown Popover (`ComposerContextRing.tsx`).
 * - Shared context indicator aligned with the first input line.
 * - Hover shows compact `XXXk / XXXk · XX%` tooltip.
 * - Click opens a portaled stacked-bar breakdown chart with real session, prompt, memory & attachment token metrics.
 * Author: Tanner
 */
import { estimateDocumentsTokens, estimateEntryPayloadTokens } from '@osmat/harness/entry-tokens';
import type { ContextEditPayload, SessionTreeEntry, WireTokenUsage } from '@osmat/protocol';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ESTIMATED_TOKENS_PER_IMAGE, estimateTextTokens, parseContextPolicy } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { formatOptionalUsd } from '../lib/usageCost';
import { getSessionActiveBranchEntries } from '../state/productSessionTree';
import { getSessionRunUsage, getStreamingDeltaSnapshot, subscribeStreamingDelta } from '../state/ephemeralStores';
import { readStoredUiPrefs } from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { HoverTooltip, useHoverTooltip } from './HoverTooltip';
import { IconClose, IconCompress } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

export interface ContextBreakdownSegment {
  id: 'system' | 'memory' | 'messages' | 'tools' | 'attached';
  labelZh: string;
  labelEn: string;
  tokens: number;
  color: string;
}

export interface ContextUsageSummary {
  usedTokens: number;
  maxTokens: number;
  pct: number;
  freeTokens: number;
  segments: ContextBreakdownSegment[];
  modelLabel: string;
}

export function formatTokensCompactK(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return String(safe);
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1000)}k`;
  return `${(safe / 1_000_000).toFixed(2)}M`;
}

interface BaseSessionContextUsage {
  maxTokens: number;
  modelLabel: string;
  systemTokens: number;
  memoryTokens: number;
  messagesTokens: number;
  toolsTokens: number;
}

function computeBaseSessionContext(store: OsmatProductStore): BaseSessionContextUsage {
  const activeModel =
    store.models.find((m) => m.id === store.selectedModelId) ??
    store.models[0];
  const declaredWindow = activeModel?.contextWindow;
  const maxTokens = typeof declaredWindow === 'number' && Number.isFinite(declaredWindow) && declaredWindow >= 1
    ? declaredWindow
    : 200_000;
  const modelLabel = activeModel?.displayName || activeModel?.id || store.selectedModelId || 'Osmat';

  const memoryChars = (store.memory?.memoryChars ?? 0) + (store.memory?.userChars ?? 0);
  const autoLoadSkillsTokens = (store.skills ?? [])
    .filter((s) => s.enabled && s.autoLoad)
    .reduce((sum, s) => sum + (s.contentTokenEstimate ?? estimateTextTokens(s.content)), 0);
  const memoryTokens = Math.ceil(memoryChars / 3.0) + autoLoadSkillsTokens;

  const compiledTotal = store.compiledPrompt?.totalTokens ?? 0;
  const hasCompiledToolSchema =
    typeof store.compiledPrompt?.toolSchemaTokens === 'number' &&
    Number.isFinite(store.compiledPrompt.toolSchemaTokens);
  const toolSchemaTokens = hasCompiledToolSchema ? store.compiledPrompt!.toolSchemaTokens! : 0;
  const enabledSkillCount = (store.skills ?? []).filter((s) => s.enabled).length;
  const effectiveMemoryTokens = compiledTotal > 0 ? Math.min(memoryTokens, compiledTotal) : memoryTokens;
  const systemPromptTokens = compiledTotal > 0
    ? Math.max(0, compiledTotal - effectiveMemoryTokens)
    : Math.max(1_200, 1_400 + enabledSkillCount * 140);
  let systemTokens = systemPromptTokens + toolSchemaTokens;

  const entries = getSessionActiveBranchEntries(store.activeSession?.entries ?? [], store.activeSession?.activeLeafId);
  const hasValidTokensAfter = (entry: SessionTreeEntry): boolean => {
    const tokensAfter = entry.compaction?.tokensAfter;
    return typeof tokensAfter === 'number' && Number.isFinite(tokensAfter) && tokensAfter > 0;
  };
  let startIndex = 0;
  let keptRangeStart = -1;
  let compactedBaseTokens = 0;
  let latestFullCompactionIdx = -1;
  let meterCompactionIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.kind !== 'compaction') continue;
    if (entry.compaction?.foldOnly) {
      if (meterCompactionIdx === -1 && hasValidTokensAfter(entry)) {
        meterCompactionIdx = i;
      }
      continue;
    }
    latestFullCompactionIdx = i;
    if (meterCompactionIdx === -1 && hasValidTokensAfter(entry)) {
      meterCompactionIdx = i;
    }
    break;
  }

  if (latestFullCompactionIdx >= 0) {
    const fullCompactionEntry = entries[latestFullCompactionIdx]!;
    const firstKeptId = fullCompactionEntry.compaction?.firstKeptEntryId ?? null;
    const firstKeptIdx = firstKeptId ? entries.findIndex((item) => item.id === firstKeptId) : -1;

    if (meterCompactionIdx >= 0) {
      const meterEntry = entries[meterCompactionIdx]!;
      const recordedSchemaTokens =
        typeof meterEntry.compaction?.toolSchemaTokens === 'number' &&
        Number.isFinite(meterEntry.compaction.toolSchemaTokens) &&
        meterEntry.compaction.toolSchemaTokens > 0
          ? meterEntry.compaction.toolSchemaTokens
          : 0;
      if (!hasCompiledToolSchema && recordedSchemaTokens > 0) {
        systemTokens += recordedSchemaTokens;
      }
      const promptBaseTokens =
        (compiledTotal > 0 ? compiledTotal : systemPromptTokens + effectiveMemoryTokens) + recordedSchemaTokens;
      compactedBaseTokens = Math.max(0, meterEntry.compaction!.tokensAfter - promptBaseTokens);
      keptRangeStart =
        firstKeptIdx >= 0 && firstKeptIdx !== latestFullCompactionIdx
          ? firstKeptIdx
          : latestFullCompactionIdx + 1;
      startIndex = firstKeptIdx > meterCompactionIdx ? firstKeptIdx : meterCompactionIdx + 1;
    } else {
      compactedBaseTokens =
        typeof fullCompactionEntry.tokenEstimate === 'number' && fullCompactionEntry.tokenEstimate > 0
          ? fullCompactionEntry.tokenEstimate
          : estimateTextTokens(fullCompactionEntry.content);
      startIndex = firstKeptIdx >= 0 ? firstKeptIdx : latestFullCompactionIdx + 1;
    }
  } else {
    meterCompactionIdx = -1;
  }

  const editScanStart = keptRangeStart >= 0 ? Math.min(keptRangeStart, startIndex) : startIndex;
  let editsAtMeter: Map<string, ContextEditPayload> | null = null;
  let editsByTarget: Map<string, ContextEditPayload> | null = null;
  for (let i = editScanStart; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.kind === 'context_edit' && entry.contextEdit) {
      if (!editsByTarget) editsByTarget = new Map();
      editsByTarget.set(entry.contextEdit.targetEntryId, entry.contextEdit);
      if (meterCompactionIdx >= 0 && i < meterCompactionIdx) {
        if (!editsAtMeter) editsAtMeter = new Map();
        editsAtMeter.set(entry.contextEdit.targetEntryId, entry.contextEdit);
      }
    }
  }

  const estimateEntry = (entry: SessionTreeEntry): number => {
    const stamped = typeof entry.tokenEstimate === 'number' && entry.tokenEstimate > 0 ? entry.tokenEstimate : 0;
    const hasUnderstampedPayload =
      (entry.kind === 'assistant' &&
        Boolean(entry.thinkingBlocks?.length || entry.thinkingSignature || entry.redactedThinking || entry.toolCalls?.length)) ||
      (entry.kind === 'user' && Boolean(entry.documents?.length));
    if (stamped > 0 && !hasUnderstampedPayload) return stamped;
    const payloadTokens = estimateEntryPayloadTokens(entry);
    return stamped > 0 ? Math.max(stamped, payloadTokens) : payloadTokens;
  };

  const estimateActiveEntry = (
    entry: SessionTreeEntry,
    edits: Map<string, ContextEditPayload> | null = editsByTarget,
  ): number => {
    const edit = edits?.get(entry.id);
    if (edit?.action === 'omit') return 0;
    if (edit?.action === 'fold') {
      return edit.foldedSummary !== undefined
        ? estimateTextTokens(edit.foldedSummary)
        : edit.savedTokens > 0
          ? Math.max(16, estimateEntry(entry) - Math.max(0, edit.savedTokens))
          : estimateTextTokens('[context folded]');
    }
    return estimateEntry(entry);
  };

  let toolsTokens = 0;
  if (keptRangeStart >= 0 && meterCompactionIdx >= 0) {
    let postMeterSaved = 0;
    let keptToolsTokens = 0;
    for (let i = keptRangeStart; i < meterCompactionIdx; i += 1) {
      const entry = entries[i];
      if (!entry || entry.kind === 'context_edit' || entry.kind === 'compaction') continue;
      const currentTokens = estimateActiveEntry(entry, editsByTarget);
      if (editsByTarget) {
        const meterTokens = estimateActiveEntry(entry, editsAtMeter);
        if (meterTokens > currentTokens) {
          postMeterSaved += meterTokens - currentTokens;
        }
      }
      if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
        keptToolsTokens += currentTokens;
      }
    }
    if (postMeterSaved > 0) {
      compactedBaseTokens = Math.max(0, compactedBaseTokens - postMeterSaved);
    }
    const reallocatedTools = Math.min(compactedBaseTokens, keptToolsTokens);
    compactedBaseTokens -= reallocatedTools;
    toolsTokens += reallocatedTools;
  }

  let messagesTokens = compactedBaseTokens;
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.kind === 'context_edit' || entry.kind === 'compaction') continue;
    const est = estimateActiveEntry(entry);
    if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      toolsTokens += est;
    } else if (entry.kind === 'user' || entry.kind === 'assistant') {
      messagesTokens += est;
    }
  }

  return {
    maxTokens,
    modelLabel,
    systemTokens,
    memoryTokens: effectiveMemoryTokens,
    messagesTokens,
    toolsTokens,
  };
}

function finalizeContextUsageBreakdown(
  base: BaseSessionContextUsage,
  streamingTokens: number,
  attachedTokens: number,
): ContextUsageSummary {
  const segments: ContextBreakdownSegment[] = [
    { id: 'system', labelZh: '系统与工具定义', labelEn: 'System & Tools', tokens: base.systemTokens, color: '#c96a2b' },
    { id: 'memory', labelZh: '记忆与自动技能', labelEn: 'Memory & Skills', tokens: base.memoryTokens, color: '#0ea5e9' },
    { id: 'messages', labelZh: '对话历史消息', labelEn: 'Conversation', tokens: base.messagesTokens + streamingTokens, color: '#6366f1' },
    { id: 'tools', labelZh: '工具调用与输出', labelEn: 'Tool Outputs', tokens: base.toolsTokens, color: '#d97706' },
    { id: 'attached', labelZh: '已附文件与当前输入', labelEn: 'Attached & Draft', tokens: attachedTokens, color: '#ec4899' },
  ];

  const usedTokens = segments.reduce((sum, s) => sum + s.tokens, 0);
  const pct = Math.min(100, (usedTokens / base.maxTokens) * 100);
  const freeTokens = Math.max(0, base.maxTokens - usedTokens);

  return {
    usedTokens,
    maxTokens: base.maxTokens,
    pct,
    freeTokens,
    segments,
    modelLabel: base.modelLabel,
  };
}

export function computeContextUsageBreakdown(
  store: OsmatProductStore,
  composerDraft: string,
  liveStreaming?: { assistantText: string; thinkingText: string } | null,
): ContextUsageSummary {
  const base = computeBaseSessionContext(store);
  let streamingTokens = 0;
  const activeSid = store.activeSession?.sessionId;
  if (liveStreaming) {
    streamingTokens = estimateTextTokens(liveStreaming.assistantText) + estimateTextTokens(liveStreaming.thinkingText);
  } else if (activeSid && store.streamingRun && store.streamingRun.sessionId === activeSid) {
    const run = store.streamingRun;
    if (run.assistantText || run.thinkingText) {
      streamingTokens = estimateTextTokens(run.assistantText) + estimateTextTokens(run.thinkingText);
    } else {
      const snap = getStreamingDeltaSnapshot();
      if (snap && snap.sessionId === activeSid) {
        streamingTokens = estimateTextTokens(snap.assistantText) + estimateTextTokens(snap.thinkingText);
      }
    }
  }

  const quotesTokens = (store.quotes ?? []).reduce(
    (sum, q) => sum + estimateTextTokens(q.label) + estimateTextTokens(q.text),
    0,
  );
  const attachedTokens =
    quotesTokens +
    (store.attachedImages?.length ?? 0) * ESTIMATED_TOKENS_PER_IMAGE +
    estimateDocumentsTokens(store.attachedDocuments) +
    estimateTextTokens(composerDraft);
  return finalizeContextUsageBreakdown(base, streamingTokens, attachedTokens);
}

function useThrottledStreamingTokens(sessionId: string | undefined, isRunning: boolean): number {
  const [tokens, setTokens] = useState<number>(0);

  useEffect(() => {
    if (!sessionId || !isRunning) {
      setTokens(0);
      return;
    }
    let timer: number | null = null;
    const readNow = () => {
      const snap = getStreamingDeltaSnapshot();
      if (!snap || snap.sessionId !== sessionId) {
        setTokens(0);
        return;
      }
      const next = estimateTextTokens(snap.assistantText) + estimateTextTokens(snap.thinkingText);
      setTokens((prev) => (prev === next ? prev : next));
    };
    readNow();
    const unsub = subscribeStreamingDelta(() => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        readNow();
      }, 320);
    });
    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isRunning, sessionId]);

  return tokens;
}

export function ContextUsageButton({
  open, onToggle, isEn, isMobile, card, value, pct, model, icon, hasQuotes, footnote, footerActions, children,
}: {
  open: boolean;
  onToggle: () => void;
  isEn: boolean;
  isMobile: boolean;
  card: RefObject<HTMLElement | null>;
  value: string;
  pct: number | null;
  model?: string;
  icon?: ReactNode;
  hasQuotes?: boolean;
  footnote: string;
  footerActions?: ReactNode;
  children: ReactNode;
}) {
  const tooltip = useHoverTooltip({ disabled: open });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const style = useComposerPopoverStyle({
    open, anchorRef: isMobile ? triggerRef : card, composerCardRef: card, isMobile, desiredDesktopWidth: 352, align: 'end',
  });
  useComposerPopoverFocus({
    open,
    ready: Boolean(open && style),
    containerRef: panelRef,
    triggerRef,
    onEscape: onToggle,
  });
  const title = isEn ? 'Context window' : '上下文占用';
  const percentage = pct === null ? '' : `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
  return (
    <div className="ctx-ring-wrap">
      <button
        ref={triggerRef}
        type="button" className="ctx-ring-btn" data-composer-popover="context-trigger"
        aria-haspopup="dialog" aria-expanded={open} aria-label={[title, value, percentage].filter(Boolean).join(' · ')}
        {...tooltip.triggerProps}
        onClick={() => { tooltip.closeImmediately(); onToggle(); }}
      >
        <svg className="ctx-ring-svg" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
          <circle className="ctx-ring-track" cx="11" cy="11" r="7.5" fill="none" strokeWidth="2.3"
            pathLength="100" strokeDasharray={pct === null ? '5 5' : undefined} />
          {pct !== null && pct > 0 && (
            <circle className="ctx-ring-fill" cx="11" cy="11" r="7.5" fill="none"
              stroke={pct >= 85 ? 'var(--remote-red)' : pct >= 65 ? 'var(--remote-amber)' : 'var(--cds-clay)'}
              strokeWidth="2.3" strokeLinecap="round" pathLength="100" strokeDasharray="100"
              strokeDashoffset={100 - pct} transform="rotate(-90 11 11)" />
          )}
        </svg>
        {hasQuotes && <span className="ctx-ring-dot" aria-hidden="true" />}
      </button>
      <HoverTooltip open={tooltip.open} tooltipProps={tooltip.tooltipProps} className="ctx-ring-hover-tip tabular">
        {value}
        {percentage && <span className="ctx-ring-hover-pct">{percentage}</span>}
      </HoverTooltip>
      {open && style && createPortal(
        <div ref={panelRef} tabIndex={-1} data-composer-popover="context" role="dialog" aria-label={title}
          className="composer-model-popover is-portaled ctx-ring-popover" style={style}>
          <div className="ctx-ring-pop-head">
            <div className="ctx-ring-pop-title">
              <strong>{title}</strong>
              {model && <span className="ctx-ring-pop-model">
                {icon}
                <span className="ctx-ring-pop-model-text" title={model}>{model}</span>
              </span>}
            </div>
            <div className="ctx-ring-pop-total tabular">
              <strong>{value}</strong>
              {percentage && <span>{percentage}</span>}
            </div>
          </div>
          {children}
          <div className="ctx-ring-pop-foot">
            <span className="tabular">{footnote}</span>
            <div className="ctx-ring-pop-foot-actions">
              {footerActions}
              <button type="button" className="remote-card-mini-copy" onClick={onToggle}>{isEn ? 'Close' : '收起'}</button>
            </div>
          </div>
        </div>, document.body,
      )}
    </div>
  );
}

const DEFAULT_AUTO_COMPACT_THRESHOLD_PCT = 78;

export function formatContextFootnote(pct: number, thresholdPct: number, isEn: boolean): string {
  const thresholdLabel = thresholdPct > 0
    ? (isEn ? `Auto-compact at ${thresholdPct}%` : `自动压缩 ${thresholdPct}%`)
    : (isEn ? 'Auto-compact: Agent only' : '自动压缩：模型决定');
  if (thresholdPct > 0 && pct >= thresholdPct) {
    return isEn ? `Near limit · ${thresholdLabel}` : `接近上限 · ${thresholdLabel}`;
  }
  return isEn ? `Estimated · ${thresholdLabel}` : `估算值 · ${thresholdLabel}`;
}

export function ComposerContextRing({
  store,
  composerDraft,
  open,
  onToggle,
  isMobile,
  composerCardRef,
}: {
  store: OsmatProductStore;
  composerDraft: string;
  open: boolean;
  onToggle: () => void;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';

  const isStreamingActive = Boolean(
    store.streamingRun && store.activeSession && store.streamingRun.sessionId === store.activeSession.sessionId,
  );
  const baseUsage = useMemo(
    () => computeBaseSessionContext(store),
    [store.models, store.selectedModelId, store.compiledPrompt, store.memory, store.skills, store.activeSession],
  );
  const quotesTokens = useMemo(
    () => (store.quotes ?? []).reduce((sum, q) => sum + estimateTextTokens(q.label) + estimateTextTokens(q.text), 0),
    [store.quotes],
  );
  const liveStreamingTokens = useThrottledStreamingTokens(store.activeSession?.sessionId, isStreamingActive);
  const summary = useMemo(
    () =>
      finalizeContextUsageBreakdown(
        baseUsage,
        liveStreamingTokens,
        quotesTokens +
          (store.attachedImages?.length ?? 0) * ESTIMATED_TOKENS_PER_IMAGE +
          estimateDocumentsTokens(store.attachedDocuments) +
          estimateTextTokens(composerDraft),
      ),
    [baseUsage, liveStreamingTokens, quotesTokens, store.attachedImages, store.attachedDocuments, composerDraft],
  );

  const compactLabel = `${formatTokensCompactK(summary.usedTokens)} / ${formatTokensCompactK(summary.maxTokens)}`;

  const activeModel = useMemo(
    () => store.models.find((m) => m.id === store.selectedModelId) ?? store.models[0],
    [store.models, store.selectedModelId],
  );

  const hasConversationMessages = useMemo(() => {
    const branchEntries = getSessionActiveBranchEntries(
      store.activeSession?.entries ?? [],
      store.activeSession?.activeLeafId,
    );
    return branchEntries.some((entry) => entry.kind === 'user' || entry.kind === 'assistant');
  }, [store.activeSession?.entries, store.activeSession?.activeLeafId]);

  const contextPolicy = parseContextPolicy(readStoredUiPrefs().chat.contextPolicy);
  const thresholdPct = contextPolicy.thresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT;
  const footnote = formatContextFootnote(summary.pct, thresholdPct, isEn);

  const isLocalSession = store.connectionMode !== 'platform-gateway';
  const toggleDetails = () => {
    onToggle();
    if (!open && isLocalSession && !isStreamingActive && store.activeSessionPagination?.hasMoreOlder && !store.compiledPrompt) {
      void store.refreshCompiledPrompt(false);
    }
  };
  const compactDisabled = isStreamingActive || !hasConversationMessages;
  const footerActions = isLocalSession ? (
    <button
      type="button"
      className="remote-card-mini-copy"
      data-composer-popover="context-compact"
      disabled={compactDisabled}
      onClick={() => {
        onToggle();
        void store.sendPrompt('/compact');
      }}
    >
      <IconCompress size={12} />
      <span>{isEn ? 'Compact now' : '立即压缩'}</span>
    </button>
  ) : undefined;

  return (
    <ContextUsageButton open={open} onToggle={toggleDetails} isEn={isEn} isMobile={isMobile} card={composerCardRef}
      value={compactLabel} pct={summary.pct} hasQuotes={store.quotes.length > 0} footnote={footnote}
      footerActions={footerActions}
      model={summary.modelLabel} icon={<ModelVendorIcon modelId={activeModel?.id || store.selectedModelId}
        provider={activeModel?.provider} displayName={summary.modelLabel} size={13} />}>
      <ContextBreakdown store={store} summary={summary} isEn={isEn} />
    </ContextUsageButton>
  );
}

function safeTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function resolvePromptTokens(usage: WireTokenUsage | undefined): number {
  if (!usage) return 0;
  const totalInput = safeTokenCount(usage.totalInputTokens);
  if (totalInput > 0) return totalInput;
  const cacheInput = safeTokenCount(usage.cacheInputTokens);
  return cacheInput > 0 ? cacheInput : safeTokenCount(usage.inputTokens);
}

export function ContextBreakdown({ store, summary, isEn }: {
  store: OsmatProductStore;
  summary: ContextUsageSummary;
  isEn: boolean;
}) {
  const capacity = Math.max(summary.maxTokens, summary.usedTokens);
  const runUsage = getSessionRunUsage(store.activeSession?.sessionId);
  const lastTurn = runUsage?.lastTurnUsage?.reported !== false ? runUsage?.lastTurnUsage : undefined;
  const totalUsage = runUsage?.totalUsage;
  const lastTurnPrompt = resolvePromptTokens(lastTurn);
  const lastTurnCacheInput = safeTokenCount(lastTurn?.cacheInputTokens);
  const lastTurnCacheRead = safeTokenCount(lastTurn?.cacheReadTokens);
  const lastTurnCacheWrite = safeTokenCount(lastTurn?.cacheWriteTokens);
  const totalReported = totalUsage && totalUsage.reported !== false ? totalUsage : undefined;
  const totalInput = resolvePromptTokens(totalReported);
  const totalOutput = safeTokenCount(totalReported?.outputTokens);
  const legacyCacheInput = !lastTurn ? safeTokenCount(totalReported?.cacheInputTokens) : 0;
  const legacyCacheRead = !lastTurn ? safeTokenCount(totalReported?.cacheReadTokens) : 0;
  const legacyCacheWrite = !lastTurn ? safeTokenCount(totalReported?.cacheWriteTokens) : 0;
  const hasReportedRunUsage = Boolean((lastTurn && lastTurnPrompt > 0) || (totalReported && (totalInput > 0 || totalOutput > 0)));
  const showUnknownUsage = Boolean(!hasReportedRunUsage && totalUsage?.reported === false);
  const lastRunCostUsd = runUsage?.lastRunCostUsd ?? null;
  const sessionUsage = runUsage?.sessionUsage;
  const sessionCostUsd = sessionUsage?.totalCostUsd ?? null;
  const hasEstimatedCost = lastRunCostUsd !== null || sessionCostUsd !== null;
  const isPartialSessionCost = Boolean(sessionCostUsd !== null && sessionUsage?.hasUnpricedRuns);
  return (
    <>
      <div className="ctx-ring-bar" aria-hidden="true">
        {summary.segments.map(segment => segment.tokens > 0 && (
          <span key={segment.id} className="ctx-ring-bar-seg"
            style={{ width: `${segment.tokens / capacity * 100}%`, background: segment.color }}
            title={`${isEn ? segment.labelEn : segment.labelZh}: ${formatTokensCompactK(segment.tokens)}`} />
        ))}
      </div>
      <div className="ctx-ring-legend">
        {summary.segments.map(segment => {
          const sharePct = segment.tokens / summary.maxTokens * 100;
          return (
            <div key={segment.id} className="ctx-ring-legend-row">
              <span className="ctx-ring-legend-left">
                <span className="ctx-ring-swatch" style={{ background: segment.color }} aria-hidden="true" />
                <span>{isEn ? segment.labelEn : segment.labelZh}</span>
              </span>
              <span className="ctx-ring-legend-val tabular">
                <span>{formatTokensCompactK(segment.tokens)}</span>
                <small>{sharePct < 0.1 && segment.tokens > 0 ? '<0.1%' : `${sharePct.toFixed(1)}%`}</small>
              </span>
            </div>
          );
        })}
        <div className="ctx-ring-legend-row is-free">
          <span className="ctx-ring-legend-left">
            <span className="ctx-ring-swatch is-free" aria-hidden="true" />
            <span>{isEn ? 'Available' : '剩余可用空间'}</span>
          </span>
          <span className="ctx-ring-legend-val tabular">
            <span>{formatTokensCompactK(summary.freeTokens)}</span>
            <small>{(100 - summary.pct).toFixed(1)}%</small>
          </span>
        </div>
      </div>
      {hasReportedRunUsage && (
        <div className="ctx-ring-legend">
          <div className="ctx-ring-legend-row">
            <span>{isEn ? 'Estimated context' : '当前上下文估算'}</span>
            <span className="ctx-ring-legend-val tabular">
              <span>{formatTokensCompactK(summary.usedTokens)}</span>
              <small>{summary.pct.toFixed(1)}%</small>
            </span>
          </div>
          {lastTurn && lastTurnPrompt > 0 && (
            <>
              <div className="ctx-ring-legend-row">
                <span>{isEn ? 'Last turn · prompt' : '末轮请求 · 输入'}</span>
                <span className="ctx-ring-legend-val tabular">
                  <span>{formatTokensCompactK(lastTurnPrompt)}</span>
                  <small>{(lastTurnPrompt / summary.maxTokens * 100).toFixed(1)}%</small>
                </span>
              </div>
              {lastTurnCacheInput > 0 && lastTurnCacheRead <= lastTurnCacheInput && (
                <div className="ctx-ring-legend-row">
                  <span>{isEn ? 'Last turn · cache hits' : '末轮请求 · 缓存命中'}</span>
                  <span className="ctx-ring-legend-val tabular">
                    <span>{formatTokensCompactK(lastTurnCacheRead)} / {formatTokensCompactK(lastTurnCacheInput)}</span>
                    <small>{(lastTurnCacheRead * 100 / lastTurnCacheInput).toFixed(1)}%</small>
                  </span>
                </div>
              )}
              {lastTurnCacheWrite > 0 && (
                <div className="ctx-ring-legend-row">
                  <span>{isEn ? 'Last turn · cache writes' : '末轮请求 · 缓存写入'}</span>
                  <span className="tabular">{formatTokensCompactK(lastTurnCacheWrite)}</span>
                </div>
              )}
            </>
          )}
          {totalReported && (totalInput > 0 || totalOutput > 0) && (
            <>
              <div className="ctx-ring-legend-row">
                <span>{isEn ? 'Run total · billed' : '本轮累计 · 总计'}</span>
                <span className="ctx-ring-legend-val tabular">
                  <span>
                    {isEn
                      ? `${formatTokensCompactK(totalInput)} in / ${formatTokensCompactK(totalOutput)} out`
                      : `${formatTokensCompactK(totalInput)} 输入 / ${formatTokensCompactK(totalOutput)} 输出`}
                  </span>
                  <small>{formatTokensCompactK(totalInput + totalOutput)}</small>
                </span>
              </div>
              {legacyCacheInput > 0 && legacyCacheRead <= legacyCacheInput && (
                <div className="ctx-ring-legend-row">
                  <span>{isEn ? 'Last run · cache hits' : '上次运行 · 缓存命中'}</span>
                  <span className="ctx-ring-legend-val tabular">
                    <span>{formatTokensCompactK(legacyCacheRead)} / {formatTokensCompactK(legacyCacheInput)}</span>
                    <small>{(legacyCacheRead * 100 / legacyCacheInput).toFixed(1)}%</small>
                  </span>
                </div>
              )}
              {legacyCacheWrite > 0 && (
                <div className="ctx-ring-legend-row">
                  <span>{isEn ? 'Cache writes' : '缓存写入'}</span>
                  <span className="tabular">{formatTokensCompactK(legacyCacheWrite)}</span>
                </div>
              )}
            </>
          )}
          {hasEstimatedCost && (
            <>
              <div className="ctx-ring-legend-row">
                <span>{isEn ? 'Last run · est. cost' : '本轮预估费用'}</span>
                <span className="ctx-ring-legend-val tabular">
                  <span>{formatOptionalUsd(lastRunCostUsd)}</span>
                </span>
              </div>
              {sessionCostUsd !== null && (
                <div className="ctx-ring-legend-row">
                  <span>{isEn ? 'Session total · est. cost' : '本会话累计费用'}</span>
                  <span className="ctx-ring-legend-val tabular">
                    <span>{formatOptionalUsd(sessionCostUsd)}</span>
                    {isPartialSessionCost && <small>{isEn ? 'partial' : '部分'}</small>}
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {showUnknownUsage && (
        <div className="ctx-ring-legend">
          <div className="ctx-ring-legend-row">
            <span>{isEn ? 'Last run · provider usage' : '上次运行 · 服务商用量'}</span>
            <span className="ctx-ring-legend-val">
              <span>{isEn ? 'Unavailable' : '未提供'}</span>
            </span>
          </div>
          {sessionCostUsd !== null && (
            <div className="ctx-ring-legend-row">
              <span>{isEn ? 'Session total · est. cost' : '本会话累计费用'}</span>
              <span className="ctx-ring-legend-val tabular">
                <span>{formatOptionalUsd(sessionCostUsd)}</span>
                {isPartialSessionCost && <small>{isEn ? 'partial' : '部分'}</small>}
              </span>
            </div>
          )}
        </div>
      )}
      {store.quotes.length > 0 && (
        <>
          <div className="remote-attach-menu-divider" />
          <div className="composer-ctx-head">
            <span className="composer-tier-section-label" style={{ padding: 0 }}>
              {isEn ? `Attached (${store.quotes.length})` : `已附文件与引用（${store.quotes.length}）`}
            </span>
            <button type="button" className="remote-card-mini-copy" onClick={() => store.clearQuotes()}>
              {isEn ? 'Clear all' : '清空已附'}
            </button>
          </div>
          <div className="composer-ctx-quotes">
            {store.quotes.map(quote => (
              <div key={quote.id} className="composer-ctx-quote-row">
                <span className="composer-ctx-quote-label">{quote.label}</span>
                <button type="button" className="remote-search-clear"
                  aria-label={isEn ? `Remove ${quote.label}` : `移除${quote.label}`} onClick={() => store.removeQuote(quote.id)}>
                  <IconClose size={12} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
