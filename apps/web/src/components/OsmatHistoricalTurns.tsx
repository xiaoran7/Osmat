/**
 * Osmat — Memoized Historical Turns for Native Timeline (`OsmatHistoricalTurns.tsx`).
 * Extracted from `OsmatRemoteTimeline.tsx` so per-token `streamingRun` deltas never
 * re-render historical native turns or inline `RemoteMessageImages`.
 * Author: Tanner
 */
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { classifyRunError, isModelSettingsRecoverableError } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { toCachedWireImages } from '../lib/remoteImageWireCache';
import { startMessageTranslation } from '../state/messageTranslationStore';
import { isMissingModelErrorText } from '../state/productRunStreamProcessor';
import type { BranchSiblingInfo } from '../state/productSessionTree';
import type { OsmatProductStore, SearchJumpTarget } from '../types/product';
import { labelDagCategory, labelDagStatus } from '../utils/copyLabels';
import type { TimelineFindMatch } from '../utils/timelineFindIndex';
import type { AnchorCaptureSpec } from '../utils/useChatViewportStage';
import { IconAlertFence, IconChevronRight, IconLayers, IconRefresh, IconSliders } from './Icons';
import { TurnDuration } from './LiveTurnProgress';
import { MarkdownView } from './MarkdownView';
import { MessageTranslationBlock } from './MessageTranslationBlock';
import {
  getCompareShellAnchorId,
  MultiModelCompareGroup,
  type HistoricalCompareGroup,
} from './MultiModelCompareGroup';
import { RemoteMessageImages } from './RemoteMessageImages';
import { SearchHitBadge } from './SearchHitBadge';
import {
  buildContextualFollowups,
  formatEntryTime,
  highlightMatch,
  isAssistantEntryVisible,
  MessageActionRow,
  ThinkingBlock,
  ToolGroupCard,
  type TimelineBlock,
  type ToolGroupRevealTarget,
} from './TimelineToolGroupCard';

export interface NativeTurnSlice {
  turnIndex: number;
  key: string;
  isUserTurn: boolean;
  items: TimelineBlock[];
}

export interface OsmatHistoricalTurnsProps {
  turns: readonly NativeTurnSlice[];
  deferredHeights?: readonly number[];
  sessionModelId?: string;
  models: OsmatProductStore['models'];
  modelById: ReadonlyMap<string, OsmatProductStore['models'][number]>;
  siblingBranches: ReadonlyMap<string, BranchSiblingInfo>;
  compareSiblingMap?: ReadonlyMap<string, HistoricalCompareGroup>;
  onPromoteCompareEntry?: (entryId: string) => void;
  onRetryCompareTarget?: (modelId: string, userEntryId: string, compareGroupId?: string) => void;
  onKeepAnchorPosition?: (spec?: AnchorCaptureSpec) => void;
  onStreamingFrame?: () => void;
  isStreamingSession: boolean;
  isAnySessionStreaming: boolean;
  isMobile: boolean;
  showReasoning: boolean;
  showToolActivity: boolean;
  mergeAdjacentTools: boolean;
  showTimestamps: boolean;
  showSuggestedReplies: boolean;
  lastAssistantEntryId: string;
  activeJumpTarget: SearchJumpTarget | null;
  findQuery: string;
  matchingBlockIds: ReadonlySet<string>;
  activeFindMatch: TimelineFindMatch | null;
  revealToken: number;
  editingEntryId: string | null;
  editingDraft: string;
  onEditingDraftChange: (value: string) => void;
  onCancelEditEntry: () => void;
  onSubmitInlineEdit: (entryId: string, rawDraft: string) => Promise<void>;
  onAddQuote: OsmatProductStore['addQuote'];
  onSendPrompt: OsmatProductStore['sendPrompt'];
  onClearSearchJumpTarget?: OsmatProductStore['clearSearchJumpTarget'];
  onOpenModelSettings?: () => void;
  onSwitchBranch?: (leafId: string, forkEntryId?: string, targetEntryId?: string) => void;
  onBranchEntry?: (entryId: string) => void;
  onRestoreEntry?: (entryId: string) => void;
  onStartEditEntry?: (entryId: string, content: string) => void;
  onUserRetryEntry?: (entryId: string, content: string) => void;
  onAssistantRegenerateEntry?: (entryId: string) => void;
  onAssistantRegenerateWithModel?: (entryId: string, modelId: string) => void;
  onRetryLastTurn?: () => void;
}

const EMPTY_MATCHING_BLOCK_IDS: ReadonlySet<string> = new Set();

function turnHasEntryId(turn: NativeTurnSlice, entryId: string): boolean {
  for (let i = 0; i < turn.items.length; i += 1) {
    const block = turn.items[i];
    if (block?.kind === 'entry' && block.entry.id === entryId) return true;
  }
  return false;
}

function turnHasBlockId(turn: NativeTurnSlice, blockId: string): boolean {
  for (let i = 0; i < turn.items.length; i += 1) {
    const block = turn.items[i];
    if (!block) continue;
    if ((block.kind === 'entry' ? block.entry.id : block.id) === blockId) return true;
  }
  return false;
}

function turnHasJumpTarget(turn: NativeTurnSlice, entryId: string): boolean {
  for (let i = 0; i < turn.items.length; i += 1) {
    const block = turn.items[i];
    if (!block) continue;
    if (block.kind === 'entry') {
      if (block.entry.id === entryId) return true;
    } else if (block.items.some((item) => item.id === entryId)) {
      return true;
    }
  }
  return false;
}

function turnHasMatchingBlock(turn: NativeTurnSlice, matchingBlockIds: ReadonlySet<string>): boolean {
  for (let i = 0; i < turn.items.length; i += 1) {
    const block = turn.items[i];
    if (!block) continue;
    if (matchingBlockIds.has(block.kind === 'entry' ? block.entry.id : block.id)) return true;
  }
  return false;
}

export interface OsmatHistoricalTurnItemProps extends Pick<
  OsmatHistoricalTurnsProps,
  'compareSiblingMap' | 'onPromoteCompareEntry' | 'onRetryCompareTarget' | 'onKeepAnchorPosition' | 'onStreamingFrame'
> {
  turn: NativeTurnSlice;
  sessionModelId?: string;
  models: OsmatProductStore['models'];
  modelById: ReadonlyMap<string, OsmatProductStore['models'][number]>;
  siblingBranches: ReadonlyMap<string, BranchSiblingInfo>;
  isStreamingTail: boolean;
  isAnySessionStreaming: boolean;
  isMobile: boolean;
  showReasoning: boolean;
  showToolActivity: boolean;
  mergeAdjacentTools: boolean;
  showTimestamps: boolean;
  showSuggestedReplies: boolean;
  lastAssistantEntryId: string;
  activeJumpTarget: SearchJumpTarget | null;
  findQuery: string;
  isFinding: boolean;
  matchingBlockIds: ReadonlySet<string>;
  activeFindMatch: TimelineFindMatch | null;
  revealToken: number;
  editingEntryId: string | null;
  editingDraft: string;
  onEditingDraftChange: (value: string) => void;
  onCancelEditEntry: () => void;
  onSubmitInlineEdit: (entryId: string, rawDraft: string) => Promise<void>;
  onAddQuote: OsmatProductStore['addQuote'];
  onSendPrompt: OsmatProductStore['sendPrompt'];
  onClearSearchJumpTarget?: OsmatProductStore['clearSearchJumpTarget'];
  onOpenModelSettings?: () => void;
  onSwitchBranch?: (leafId: string, forkEntryId?: string, targetEntryId?: string) => void;
  onBranchEntry?: (entryId: string) => void;
  onRestoreEntry?: (entryId: string) => void;
  onStartEditEntry?: (entryId: string, content: string) => void;
  onUserRetryEntry?: (entryId: string, content: string) => void;
  onAssistantRegenerateEntry?: (entryId: string) => void;
  onAssistantRegenerateWithModel?: (entryId: string, modelId: string) => void;
  onRetryLastTurn?: () => void;
}

export const OsmatHistoricalTurnItem = memo(function OsmatHistoricalTurnItem({
  turn,
  sessionModelId,
  models,
  modelById,
  siblingBranches,
  compareSiblingMap,
  onPromoteCompareEntry,
  onRetryCompareTarget,
  onKeepAnchorPosition,
  onStreamingFrame,
  isStreamingTail,
  isAnySessionStreaming,
  isMobile,
  showReasoning,
  showToolActivity,
  mergeAdjacentTools,
  showTimestamps,
  showSuggestedReplies,
  lastAssistantEntryId,
  activeJumpTarget,
  findQuery,
  isFinding,
  matchingBlockIds,
  activeFindMatch,
  revealToken,
  editingEntryId,
  editingDraft,
  onEditingDraftChange,
  onCancelEditEntry,
  onSubmitInlineEdit,
  onAddQuote,
  onSendPrompt,
  onClearSearchJumpTarget,
  onOpenModelSettings,
  onSwitchBranch,
  onBranchEntry,
  onRestoreEntry,
  onStartEditEntry,
  onUserRetryEntry,
  onAssistantRegenerateEntry,
  onAssistantRegenerateWithModel,
  onRetryLastTurn,
}: OsmatHistoricalTurnItemProps) {
  const { locale, t } = useI18n();
  const [compareModeByUser, setCompareModeByUser] = useState<Record<string, 'expanded' | 'folded'>>({});
  const prevCompareModeRef = useRef(compareModeByUser);
  useLayoutEffect(() => {
    if (prevCompareModeRef.current === compareModeByUser) return;
    prevCompareModeRef.current = compareModeByUser;
    onStreamingFrame?.();
  }, [compareModeByUser, onStreamingFrame]);
  const activeRevealBlockId = activeFindMatch && revealToken > 0 ? activeFindMatch.blockId : '';
  const activeRevealToolItemId = activeFindMatch?.toolItemId;
  const localOccurrenceIndex = activeFindMatch?.localOccurrenceIndex;
  const activeRevealInThinking = Boolean(activeFindMatch?.inThinking);
  const activeGroupRevealTarget = useMemo<ToolGroupRevealTarget | undefined>(
    () => (activeRevealBlockId && revealToken > 0
      ? { token: revealToken, toolItemId: activeRevealToolItemId, inThinking: activeRevealInThinking, localOccurrenceIndex }
      : undefined),
    [activeRevealBlockId, revealToken, activeRevealToolItemId, activeRevealInThinking, localOccurrenceIndex],
  );

  const renderSearchHitBadge = () => (
    <SearchHitBadge isEn={locale === 'en'} onDismiss={onClearSearchJumpTarget} />
  );

  const renderBlock = (block: TimelineBlock, showActions: boolean, durationMs?: number, turnUserTimestamp?: string) => {
    if (block.kind === 'tool_group') {
      const matchedToolHit = activeJumpTarget && block.items.some((i) => i.id === activeJumpTarget.entryId);
      const groupHasFindMatch = Boolean(findQuery && matchingBlockIds.has(block.id));
      const groupRevealTarget = block.id === activeRevealBlockId ? activeGroupRevealTarget : undefined;
      const card = (
        <ToolGroupCard
          key={block.id}
          blockId={block.id}
          anchorId={block.id}
          items={block.items}
          thinkingSegments={block.thinkingSegments}
          showReasoning={showReasoning}
          showToolActivity={showToolActivity}
          unwrapSingle={!mergeAdjacentTools}
          findQuery={groupHasFindMatch ? findQuery : ''}
          revealTarget={groupRevealTarget}
          onQuote={onAddQuote}
        />
      );
      if (matchedToolHit) {
        return (
          <div key={block.id} data-message-id={activeJumpTarget.entryId} className="search-hit-target search-hit-tool-wrap">
            {card}
            {renderSearchHitBadge()}
          </div>
        );
      }
      return card;
    }

    const entry = block.entry;
    const isJumpHit = activeJumpTarget?.entryId === entry.id;
    const entryHasFindMatch = Boolean(findQuery && matchingBlockIds.has(entry.id));
    const entryHighlightQuery = entryHasFindMatch
      ? findQuery
      : (isJumpHit ? (activeJumpTarget?.query || '') : '');
    const thinkingRevealToken =
      activeFindMatch && activeFindMatch.blockId === entry.id && activeFindMatch.inThinking && revealToken > 0
        ? revealToken
        : undefined;
    const timeText = showTimestamps ? formatEntryTime(entry.timestamp) : '';

    if (entry.kind === 'user') {
      const text = entry.content ?? '';
      const isEditing = editingEntryId === entry.id;
      const wireImages = toCachedWireImages(entry.images);
      return (
        <div key={entry.id} data-message-id={entry.id} className="remote-user-row">
          {timeText ? <div className="user-msg-time tabular">{timeText}</div> : null}
          {wireImages ? (
            <div className="user-msg-media-row">
              <RemoteMessageImages images={wireImages} align="user" isEn={locale === 'en'} />
            </div>
          ) : null}
          {isEditing || Boolean(text.trim()) || isJumpHit ? (
            <article className={`remote-message user${isJumpHit ? ' search-hit-target' : ''}`}>
              {isEditing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
                  <textarea
                    className="field-textarea"
                    rows={3}
                    value={editingDraft}
                    onChange={(e) => onEditingDraftChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        onCancelEditEntry();
                      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isAnySessionStreaming && editingDraft.trim()) {
                        e.preventDefault();
                        void onSubmitInlineEdit(entry.id, editingDraft);
                      }
                    }}
                    aria-label={locale === 'en' ? 'Edit message' : '编辑消息'}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="btn btn-compact btn-subtle" onClick={onCancelEditEntry}>
                      {t.cancelBtn}
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      disabled={isAnySessionStreaming || !editingDraft.trim()}
                      onClick={() => {
                        void onSubmitInlineEdit(entry.id, editingDraft);
                      }}
                    >
                      {locale === 'en' ? 'Save & Resend' : '保存并重发'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {Boolean(text.trim()) ? (
                    <div className="remote-message-body" style={{ whiteSpace: 'pre-wrap' }}>{highlightMatch(text, entryHighlightQuery)}</div>
                  ) : null}
                  {isJumpHit ? renderSearchHitBadge() : null}
                </>
              )}
            </article>
          ) : null}
          {!isEditing ? (
            <MessageActionRow
              content={text}
              quoteLabel={locale === 'en' ? 'User' : '用户消息'}
              entryId={entry.id}
              onQuote={onAddQuote}
              align="end"
              compact={isMobile || siblingBranches.has(entry.id)}
              timestamp={entry.timestamp}
              timestampLabel={timeText || undefined}
              retryDisabled={isAnySessionStreaming}
              branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
              onSwitchBranch={onSwitchBranch}
              onEditResend={onStartEditEntry}
              onBranchEntry={onBranchEntry}
              onRestoreEntry={onRestoreEntry}
              onRetryEntry={text.trim() ? onUserRetryEntry : undefined}
              exportSource="local"
            />
          ) : null}
        </div>
      );
    }

    if (entry.kind === 'compaction') {
      const c = entry.compaction;
      const detail = c
        ? `${locale === 'en' ? 'Goal' : '阶段目标'}：${c.goal}\n${locale === 'en' ? 'Done' : '已完成'}：${c.done.join('；')}\n${locale === 'en' ? 'Next' : '下一步'}：${c.nextSteps.join('；')}`
        : (entry.content ?? (locale === 'en' ? 'Earlier context safely compacted.' : '早期工具回执与长上下文已安全折叠为结构化摘要。'));
      return (
        <details key={entry.id} data-message-id={entry.id} className="compaction-checkpoint">
          <summary>
            <span>{locale === 'en' ? 'Context compacted automatically' : '上下文已自动折叠压缩'}</span>
            {c ? <span className="pill tabular">{c.tokensBefore} -&gt; {c.tokensAfter} tok</span> : <IconChevronRight size={13} />}
          </summary>
          <div style={{ padding: '8px 12px 10px', borderTop: '1px solid var(--remote-line)', fontSize: 12.5, color: 'var(--remote-secondary)', whiteSpace: 'pre-wrap' }}>{detail}</div>
        </details>
      );
    }

    if (entry.kind === 'system_delta' || entry.kind === 'mode_handoff' || entry.kind === 'context_edit') return null;

    const modelObj = modelById.get(entry.modelId ?? sessionModelId ?? '') ?? models[0];
    const modelName = modelObj?.displayName ?? entry.modelId ?? 'Osmat Agent';
    const bodyText = entry.content ?? '';
    const isLatestAssistant = !isStreamingTail && entry.id === lastAssistantEntryId;
    const isFailedEntry = Boolean(
      entry.isError || entry.toolStatus === 'failed' || isMissingModelErrorText(bodyText),
    );
    const resolvedErrorCode = isFailedEntry
      ? classifyRunError({ code: entry.errorCode, message: bodyText })
      : null;
    const diagnosis = resolvedErrorCode ? t.runErrorDiagnosis[resolvedErrorCode] : null;
    const inlineRetry = onAssistantRegenerateEntry
      ? () => onAssistantRegenerateEntry(entry.id)
      : isLatestAssistant && onRetryLastTurn
        ? onRetryLastTurn
        : undefined;
    const showModelSettings = Boolean(
      onOpenModelSettings && resolvedErrorCode && isModelSettingsRecoverableError(resolvedErrorCode),
    );

    const showInlineThinking = showReasoning && !block.omitThinking && Boolean(entry.thinking?.trim());
    if (!isAssistantEntryVisible(entry, { showInlineThinking, isFailedEntry })) {
      return null;
    }

    const compareGroup = compareSiblingMap?.get(entry.id);
    const compareViewMode = compareGroup
      ? (compareModeByUser[compareGroup.userEntryId] ?? (compareGroup.hasExplicitCompareGroup ? 'expanded' : 'folded'))
      : 'folded';
    if (compareGroup && compareViewMode === 'expanded') {
      const compareShellAnchorId = getCompareShellAnchorId(compareGroup.compareGroupId, compareGroup.userEntryId);
      return (
        <MultiModelCompareGroup
          key={`cmp_${compareGroup.userEntryId}`}
          mode="historical"
          historicalGroup={compareGroup}
          userTimestamp={turnUserTimestamp}
          activeEntryId={entry.id}
          modelById={modelById}
          isMobile={isMobile}
          showReasoning={showReasoning}
          findQuery={entryHighlightQuery}
          onPromoteEntry={onPromoteCompareEntry}
          onRetryTarget={isAnySessionStreaming ? undefined : onRetryCompareTarget}
          onKeepAnchorPosition={onKeepAnchorPosition}
          onStreamingFrame={onStreamingFrame}
          onFoldToPager={() => {
            onKeepAnchorPosition?.({
              preferredId: entry.id,
              sourceId: compareShellAnchorId ?? entry.id,
              targetId: entry.id,
            });
            setCompareModeByUser((prev) => ({ ...prev, [compareGroup.userEntryId]: 'folded' }));
          }}
        />
      );
    }

    return (
      <article key={entry.id} data-message-id={entry.id} className={`remote-message assistant${isJumpHit ? ' search-hit-target' : ''}`}>
        {timeText ? (
          <div className="remote-turn-tag tabular">{modelName} · {timeText}</div>
        ) : null}
        <div className="remote-message-body">
          {showInlineThinking && entry.thinking ? (
            <ThinkingBlock
              title={locale === 'en' ? 'Reasoning' : '思考过程'}
              text={entry.thinking}
              findQuery={entryHasFindMatch ? findQuery : ''}
              revealToken={thinkingRevealToken}
            />
          ) : null}
          {bodyText.trim() ? <MarkdownView content={bodyText} findQuery={entryHighlightQuery} keyPrefix={entry.id} /> : null}
          {diagnosis && resolvedErrorCode ? (
            <div className="run-error-recovery" data-error-code={resolvedErrorCode} role="status">
              <div className="run-error-diagnosis">
                <span className="run-error-title">
                  <IconAlertFence size={14} className="run-error-icon" />
                  <span>{diagnosis.label}</span>
                </span>
                <span className="run-error-hint">{diagnosis.hint}</span>
              </div>
              {inlineRetry || showModelSettings ? (
                <div className="run-error-actions">
                  {inlineRetry ? (
                    <button
                      type="button"
                      className={`btn btn-compact ${showModelSettings && resolvedErrorCode === 'no_model' ? 'btn-subtle' : 'btn-primary'}`}
                      disabled={isAnySessionStreaming}
                      onClick={inlineRetry}
                    >
                      <IconRefresh size={13} />
                      <span>{t.runErrorRetryAction}</span>
                    </button>
                  ) : null}
                  {showModelSettings && onOpenModelSettings ? (
                    <button
                      type="button"
                      className={`btn btn-compact ${resolvedErrorCode === 'no_model' || !inlineRetry ? 'btn-primary' : 'btn-subtle'}`}
                      onClick={onOpenModelSettings}
                    >
                      <IconSliders size={13} />
                      <span>{t.openModelSettingsAction}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {entry.dagSnapshot && entry.dagSnapshot.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {entry.dagSnapshot.map((node) => <span key={node.id} className="pill">{labelDagCategory(node.category)} · {node.title} · {labelDagStatus(node.status)}</span>)}
            </div>
          ) : null}
          {entry.receiptCheck?.passed ? (
            <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--remote-green)' }}>
              {locale === 'en' ? 'Changes verified automatically' : '修改已通过自动核验'}
            </div>
          ) : null}
          {(showActions || isJumpHit) && <footer className="message-footer">
            {showActions ? (
              <MessageActionRow
                content={bodyText}
                quoteLabel={modelName}
                entryId={entry.id}
                onQuote={onAddQuote}
                compact={isMobile}
                timestamp={entry.timestamp}
                timestampLabel={timeText || undefined}
                modelLabel={modelName}
                retryDisabled={isAnySessionStreaming}
                branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
                onSwitchBranch={onSwitchBranch}
                onBranchEntry={onBranchEntry}
                onRestoreEntry={onRestoreEntry}
                onRetryEntry={onAssistantRegenerateEntry}
                retryModels={models}
                onRetryWithModel={onAssistantRegenerateWithModel}
                onRetry={!onAssistantRegenerateEntry && isLatestAssistant ? onRetryLastTurn : undefined}
                exportSource="local"
                thinking={entry.thinking}
                onTranslate={startMessageTranslation}
              />
            ) : siblingBranches.has(entry.id) ? (
              <MessageActionRow
                content={bodyText}
                quoteLabel={modelName}
                entryId={entry.id}
                onQuote={onAddQuote}
                compact
                timestamp={entry.timestamp}
                timestampLabel={timeText || undefined}
                modelLabel={modelName}
                retryDisabled={isAnySessionStreaming}
                branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
                onSwitchBranch={onSwitchBranch}
                exportSource="local"
                thinking={entry.thinking}
                onTranslate={startMessageTranslation}
              />
            ) : null}
            {durationMs !== undefined && showActions ? <TurnDuration durationMs={durationMs} isEn={locale === 'en'} /> : null}
            {compareGroup && compareViewMode === 'folded' ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle compare-expand-btn"
                onClick={() => {
                  onKeepAnchorPosition?.({ preferredId: entry.id, sourceId: entry.id, targetId: entry.id });
                  setCompareModeByUser((prev) => ({ ...prev, [compareGroup.userEntryId]: 'expanded' }));
                }}
              >
                <IconLayers size={12} />
                <span>{locale === 'en' ? `Compare (${compareGroup.siblings.length})` : `并排对比 (${compareGroup.siblings.length})`}</span>
              </button>
            ) : null}
            {isJumpHit ? renderSearchHitBadge() : null}
          </footer>}
          {bodyText.trim() ? (
            <MessageTranslationBlock messageId={entry.id} sourceText={bodyText} isEn={locale === 'en'} />
          ) : null}
          {showSuggestedReplies && isLatestAssistant && !isFailedEntry && !isFinding ? (
            <div className="timeline-followup-row">
              {buildContextualFollowups(bodyText, locale, t.suggestedFollowups).map((chip) => (
                <button key={chip} type="button" className="timeline-followup-chip" onClick={() => void onSendPrompt(chip)}>
                  {chip}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </article>
    );
  };

  const start = turn.items[0];
  const turnUserTimestamp = start?.kind === 'entry' && start.entry.kind === 'user' ? start.entry.timestamp : undefined;
  const answer = turn.items.findLast((block) => block.kind === 'entry' && block.entry.kind === 'assistant');
  const durationMs = !isFinding && !isStreamingTail &&
    start?.kind === 'entry' && start.entry.kind === 'user' && answer?.kind === 'entry'
    ? Date.parse(answer.entry.timestamp) - Date.parse(start.entry.timestamp) : undefined;

  return (
    <div className="osmat-turn-group" data-turn-index={turn.turnIndex}>
      {turn.items.map((block) => renderBlock(block, block === answer && !isStreamingTail, durationMs, turnUserTimestamp))}
    </div>
  );
});

export const OsmatHistoricalTurns = memo(function OsmatHistoricalTurns({
  turns,
  deferredHeights,
  sessionModelId,
  models,
  modelById,
  siblingBranches,
  compareSiblingMap,
  onPromoteCompareEntry,
  onRetryCompareTarget,
  onKeepAnchorPosition,
  onStreamingFrame,
  isStreamingSession,
  isAnySessionStreaming,
  isMobile,
  showReasoning,
  showToolActivity,
  mergeAdjacentTools,
  showTimestamps,
  showSuggestedReplies,
  lastAssistantEntryId,
  activeJumpTarget,
  findQuery,
  matchingBlockIds,
  activeFindMatch,
  revealToken,
  editingEntryId,
  editingDraft,
  onEditingDraftChange,
  onCancelEditEntry,
  onSubmitInlineEdit,
  onAddQuote,
  onSendPrompt,
  onClearSearchJumpTarget,
  onOpenModelSettings,
  onSwitchBranch,
  onBranchEntry,
  onRestoreEntry,
  onStartEditEntry,
  onUserRetryEntry,
  onAssistantRegenerateEntry,
  onAssistantRegenerateWithModel,
  onRetryLastTurn,
}: OsmatHistoricalTurnsProps) {
  if (turns.length === 0) return null;

  const isFinding = Boolean(findQuery);
  const activeLastAssistantEntryId = isStreamingSession ? '' : lastAssistantEntryId;
  const hasFindMatches = isFinding && matchingBlockIds.size > 0;

  return (
    <>
      {turns.map((turn, turnIdx) => {
        const start = turn.items[0];
        const turnKey = start?.kind === 'entry' ? start.entry.id : start?.id ?? turn.key;
        const height = deferredHeights?.[turnIdx];
        if (height) return <div key={turnKey} className="osmat-turn-group" data-turn-index={turn.turnIndex} data-turn-gap={turnIdx} aria-hidden="true" style={{ height }} />;
        const isLastTurn = turnIdx === turns.length - 1;
        const hasComparison = compareSiblingMap?.size && turn.items.some((block) => block.kind === 'entry' && compareSiblingMap.has(block.entry.id));
        const turnEditing = Boolean(editingEntryId && turnHasEntryId(turn, editingEntryId));
        const turnActiveFindMatch = activeFindMatch && turnHasBlockId(turn, activeFindMatch.blockId) ? activeFindMatch : null;
        const turnJumpTarget = activeJumpTarget && turnHasJumpTarget(turn, activeJumpTarget.entryId) ? activeJumpTarget : null;
        const turnHasFindMatch = hasFindMatches && turnHasMatchingBlock(turn, matchingBlockIds);
        const turnLastAssistantEntryId = activeLastAssistantEntryId && turnHasEntryId(turn, activeLastAssistantEntryId)
          ? activeLastAssistantEntryId
          : '';
        return (
          <OsmatHistoricalTurnItem
            key={turnKey}
            turn={turn}
            sessionModelId={sessionModelId}
            models={models}
            modelById={modelById}
            siblingBranches={siblingBranches}
            compareSiblingMap={hasComparison ? compareSiblingMap : undefined}
            onPromoteCompareEntry={hasComparison ? onPromoteCompareEntry : undefined}
            onRetryCompareTarget={hasComparison ? onRetryCompareTarget : undefined}
            onKeepAnchorPosition={hasComparison ? onKeepAnchorPosition : undefined}
            onStreamingFrame={hasComparison ? onStreamingFrame : undefined}
            isStreamingTail={isLastTurn && isStreamingSession}
            isAnySessionStreaming={isAnySessionStreaming}
            isMobile={isMobile}
            showReasoning={showReasoning}
            showToolActivity={showToolActivity}
            mergeAdjacentTools={mergeAdjacentTools}
            showTimestamps={showTimestamps}
            showSuggestedReplies={showSuggestedReplies}
            lastAssistantEntryId={turnLastAssistantEntryId}
            activeJumpTarget={turnJumpTarget}
            findQuery={turnHasFindMatch ? findQuery : ''}
            isFinding={isFinding}
            matchingBlockIds={turnHasFindMatch ? matchingBlockIds : EMPTY_MATCHING_BLOCK_IDS}
            activeFindMatch={turnActiveFindMatch}
            revealToken={turnActiveFindMatch ? revealToken : 0}
            editingEntryId={turnEditing ? editingEntryId : null}
            editingDraft={turnEditing ? editingDraft : ''}
            onEditingDraftChange={onEditingDraftChange}
            onCancelEditEntry={onCancelEditEntry}
            onSubmitInlineEdit={onSubmitInlineEdit}
            onAddQuote={onAddQuote}
            onSendPrompt={onSendPrompt}
            onClearSearchJumpTarget={onClearSearchJumpTarget}
            onOpenModelSettings={onOpenModelSettings}
            onSwitchBranch={onSwitchBranch}
            onBranchEntry={onBranchEntry}
            onRestoreEntry={onRestoreEntry}
            onStartEditEntry={onStartEditEntry}
            onUserRetryEntry={onUserRetryEntry}
            onAssistantRegenerateEntry={onAssistantRegenerateEntry}
            onAssistantRegenerateWithModel={onAssistantRegenerateWithModel}
            onRetryLastTurn={onRetryLastTurn}
          />
        );
      })}
    </>
  );
});
