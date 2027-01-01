/**
 * Osmat — Memoized Remote AgentHub Turn List (`AgentHubTurnList.tsx`).
 * Extracted from `AgentHubMainStage.tsx` so historical turns skip reconciliation during
 * tail-token streaming whenever their turn wrapper, display flags, and find state stay unchanged.
 * Author: Tanner
 */
import { memo, type ReactNode } from 'react';
import { isQuotaExhausted } from '@osmat/protocol';
import { splitThinkingContent } from '../lib/agenthubRemoteFold';
import { hasVisibleReply } from '../lib/turnActivity';
import { isStreamingTailAssistantBlock } from '../lib/agenthubTurnBlocks';
import type { CachedAgentHubTurn } from '../lib/agenthubTurnCache';
import { isUnknownOutcomeError } from '../lib/remoteCommandRetry';
import { AgentHubActivityGroup } from './AgentHubActivityGroup';
import type { AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { AgentHubMessageCard } from './AgentHubMessageCard';
import { IconAlertFence, IconPlay } from './Icons';
import { highlightFind } from './MarkdownCodeAndBlocks';
import { buildContextualFollowups, formatEntryTime, type ToolGroupRevealTarget } from './TimelineToolGroupCard';

export interface AgentHubTurnItemProps {
  turn: CachedAgentHubTurn;
  expandActivity?: boolean;
  isLastTurn: boolean;
  continued: boolean;
  isActive: boolean;
  isTailRunning: boolean;
  lastItemIsAssistant: boolean;
  retryingText: string | null;
  canOfferContinue: boolean;
  canContinueStep: boolean;
  showSuggestedReplies: boolean;
  agent: string;
  runnerLabel: string;
  isMobile: boolean;
  isEn: boolean;
  locale: 'zh' | 'en';
  suggestedFollowups: readonly string[];
  showReasoning: boolean;
  showToolActivity: boolean;
  mergeAdjacentTools: boolean;
  showTimestamps: boolean;
  findQuery: string;
  matchingBlockIds: ReadonlySet<string>;
  getActivityRevealTarget: (blockKey: string) => ToolGroupRevealTarget | undefined;
  getThinkingRevealToken: (blockKey: string) => number | undefined;
  writerStatusText?: string;
  writerRecoveryAction?: { label: string; run: () => void };
  retryBlocked: boolean;
  canDeliverNow: boolean;
  onRetryOptimistic: (optId: string) => void;
  onDismissOptimistic: (optId: string) => void;
  onRetryPrompt: (payload?: AgentHubComposerSubmitPayload) => void;
  onQuote?: (label: string, text: string) => void;
  onDispatchFollowup: (prompt: string) => void;
  onContinueStep: () => void;
  renderProgress?: (streamingAnswer: boolean) => ReactNode;
}

export const AgentHubTurnItem = memo(function AgentHubTurnItem({
  turn,
  expandActivity,
  isLastTurn,
  continued,
  isActive,
  isTailRunning,
  lastItemIsAssistant,
  retryingText,
  canOfferContinue,
  canContinueStep,
  showSuggestedReplies,
  agent,
  runnerLabel,
  isMobile,
  isEn,
  locale,
  suggestedFollowups,
  showReasoning,
  showToolActivity,
  mergeAdjacentTools,
  showTimestamps,
  findQuery,
  matchingBlockIds,
  getActivityRevealTarget,
  getThinkingRevealToken,
  writerStatusText,
  writerRecoveryAction,
  retryBlocked,
  canDeliverNow,
  onRetryOptimistic,
  onDismissOptimistic,
  onRetryPrompt,
  onQuote,
  onDispatchFollowup,
  onContinueStep,
  renderProgress,
}: AgentHubTurnItemProps) {
  const turnBlocks = turn.blocks;
  let firstAssistantBlockIdx = -1;
  let lastAssistantBlockIdx = -1;
  for (let idx = 0; idx < turnBlocks.length; idx += 1) {
    const tb = turnBlocks[idx];
    if (tb?.kind === 'message' && tb.item.kind === 'assistant') {
      if (firstAssistantBlockIdx < 0) firstAssistantBlockIdx = idx;
      lastAssistantBlockIdx = idx;
    }
  }
  const lastBlock = turnBlocks.at(-1);
  const retry = !isActive && !continued ? turn.retryPayload : undefined;
  const hasStreamingTailAssistant = isStreamingTailAssistantBlock(lastBlock, turnBlocks, {
    isLastTurn,
    isRemoteRunning: isTailRunning,
    retryingText,
  });
  const isStreamingAssistant =
    hasStreamingTailAssistant &&
    lastBlock?.kind === 'message' &&
    lastBlock.item.kind === 'assistant' &&
    lastBlock.optimisticMeta?.phase !== 'commentary' &&
    lastItemIsAssistant &&
    hasVisibleReply(lastBlock.answerText ?? lastBlock.item.text);
  const lastAssistantBlock = lastAssistantBlockIdx >= 0 ? turnBlocks[lastAssistantBlockIdx] : undefined;
  const followupBodyText =
    showSuggestedReplies &&
    !findQuery &&
    isLastTurn &&
    !isActive &&
    !hasStreamingTailAssistant &&
    !canOfferContinue &&
    lastAssistantBlock?.kind === 'message' &&
    lastAssistantBlock.item.kind === 'assistant' &&
    lastAssistantBlock.optimisticMeta?.phase !== 'commentary'
      ? splitThinkingContent(lastAssistantBlock.answerText ?? lastAssistantBlock.item.text, false).cleanText.trim()
      : '';

  return (
    <div className="ah-turn-group" data-turn-index={turn.turnIndex}>
      {turnBlocks.map((block, blockIdx) => {
        if (block.kind === 'system') {
          const systemHasFindMatch = Boolean(findQuery && matchingBlockIds.has(block.id));
          const text = systemHasFindMatch ? highlightFind(block.text, findQuery, `ahs-${block.id}`) : block.text;
          return (
            <div key={block.id} data-message-id={block.id} className={`ah-system-notice${block.informational ? ' is-info' : ''}`}>
              <IconAlertFence size={15} />
              {block.id.startsWith('err:') && isQuotaExhausted(block.text) ? (
                <details open={systemHasFindMatch}>
                  <summary>{isEn ? 'Quota exhausted. This turn stopped. Continue when your quota resets.' : '额度已用尽，本轮已停止。额度恢复后可继续。'}</summary>
                  {text}
                </details>
              ) : <span>{text}</span>}
            </div>
          );
        }
        if (block.kind === 'activity') {
          const activityHasFindMatch = Boolean(findQuery && matchingBlockIds.has(block.key));
          return (
            <AgentHubActivityGroup
              key={block.key}
              anchorId={block.key}
              blockId={block.key}
              entries={block.entries}
              defaultExpanded={expandActivity && block === turnBlocks[0]}
              showFirstTool={expandActivity && block === turnBlocks[0]}
              isEn={isEn}
              showReasoning={showReasoning}
              showToolActivity={showToolActivity}
              unwrapSingle={!mergeAdjacentTools}
              isTurnActive={isLastTurn && isTailRunning && block === lastBlock}
              findQuery={activityHasFindMatch ? findQuery : ''}
              revealTarget={getActivityRevealTarget(block.key)}
              onQuote={onQuote}
            />
          );
        }
        const meta = block.optimisticMeta;
        const timestampLabel = showTimestamps ? (formatEntryTime(meta?.timestamp) || undefined) : undefined;
        const progress = Boolean(continued) || meta?.phase === 'commentary' || blockIdx !== lastAssistantBlockIdx ||
          (isActive && meta?.phase !== 'final_answer');
        const isContinuationAssistant =
          block.item.kind === 'assistant' &&
          firstAssistantBlockIdx >= 0 &&
          blockIdx > firstAssistantBlockIdx;
        const msgHasFindMatch = Boolean(findQuery && matchingBlockIds.has(block.key));
        return (
          <AgentHubMessageCard
            key={block.key}
            item={block.item}
            missingImageCount={meta?.missingImageCount}
            imageNames={meta?.imageNames}
            progress={progress}
            answerTextOverride={block.answerText}
            agent={agent}
            runnerLabel={runnerLabel}
            timestamp={meta?.timestamp}
            timestampLabel={timestampLabel}
            showTimestamp={showTimestamps}
            isStreaming={isStreamingTailAssistantBlock(block, turnBlocks, {
              isLastTurn,
              isRemoteRunning: isTailRunning,
              retryingText,
            })}
            isMobile={isMobile}
            isEn={isEn}
            showReasoning={showReasoning}
            findQuery={msgHasFindMatch ? findQuery : undefined}
            thinkingRevealToken={getThinkingRevealToken(block.key)}
            isContinuation={isContinuationAssistant}
            showFooterActions={!progress && !isActive}
            optimisticStatus={meta?.optimisticStatus}
            optimisticId={meta?.optimisticId}
            optimisticError={meta?.optimisticError}
            indeterminate={isUnknownOutcomeError(meta?.optimisticErrorCode)}
            durationMs={meta?.durationMs}
            recoveryStatus={meta?.optimisticErrorCode === 'native_writer_busy' ? writerStatusText : undefined}
            recoveryAction={meta?.optimisticErrorCode === 'native_writer_busy' ? writerRecoveryAction : undefined}
            onRetryOptimistic={onRetryOptimistic}
            onDismissOptimistic={onDismissOptimistic}
            retryPayload={retry}
            onRetryPrompt={retry ? onRetryPrompt : undefined}
            retryDisabled={meta?.optimisticStatus ? retryBlocked : !canDeliverNow}
            onQuote={onQuote}
          />
        );
      })}
      {isLastTurn ? (
        <>
          {renderProgress?.(isStreamingAssistant)}
          {canOfferContinue ? (
            <div className="ah-continue-chip-row">
              <button
                type="button"
                className="ah-continue-chip"
                disabled={!canContinueStep}
                onClick={onContinueStep}
              >
                <IconPlay size={12} />
                <span>{isEn ? 'Continue this step' : '继续这一步'}</span>
              </button>
            </div>
          ) : null}
          {followupBodyText ? (
            <div className="timeline-followup-row">
              {buildContextualFollowups(followupBodyText, locale, suggestedFollowups).map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="timeline-followup-chip"
                  disabled={!canDeliverNow}
                  onClick={() => onDispatchFollowup(chip)}
                >
                  {chip}
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
});

export interface AgentHubTurnListProps {
  turns: readonly CachedAgentHubTurn[];
  deferredHeights?: readonly number[];
  isSubagent?: boolean;
  isRemoteRunning: boolean;
  waiting: boolean;
  waitingForReply: boolean;
  lastItemIsAssistant: boolean;
  retryingText: string | null;
  canOfferContinue: boolean;
  canContinueStep: boolean;
  showSuggestedReplies: boolean;
  agent: string;
  runnerLabel: string;
  isMobile: boolean;
  isEn: boolean;
  locale: 'zh' | 'en';
  suggestedFollowups: readonly string[];
  showReasoning: boolean;
  showToolActivity: boolean;
  mergeAdjacentTools: boolean;
  showTimestamps: boolean;
  findQuery: string;
  matchingBlockIds: ReadonlySet<string>;
  getActivityRevealTarget: (blockKey: string) => ToolGroupRevealTarget | undefined;
  getThinkingRevealToken: (blockKey: string) => number | undefined;
  writerStatusText?: string;
  writerRecoveryAction?: { label: string; run: () => void };
  retryBlocked: boolean;
  canDeliverNow: boolean;
  onRetryOptimistic: (optId: string) => void;
  onDismissOptimistic: (optId: string) => void;
  onRetryPrompt: (payload?: AgentHubComposerSubmitPayload) => void;
  onQuote?: (label: string, text: string) => void;
  onDispatchFollowup: (prompt: string) => void;
  onContinueStep: () => void;
  renderProgress: (streamingAnswer: boolean) => ReactNode;
}

export const AgentHubTurnList = memo(function AgentHubTurnList({
  turns,
  deferredHeights,
  isSubagent,
  isRemoteRunning,
  waiting,
  waitingForReply,
  lastItemIsAssistant,
  retryingText,
  canOfferContinue,
  canContinueStep,
  showSuggestedReplies,
  agent,
  runnerLabel,
  isMobile,
  isEn,
  locale,
  suggestedFollowups,
  showReasoning,
  showToolActivity,
  mergeAdjacentTools,
  showTimestamps,
  findQuery,
  matchingBlockIds,
  getActivityRevealTarget,
  getThinkingRevealToken,
  writerStatusText,
  writerRecoveryAction,
  retryBlocked,
  canDeliverNow,
  onRetryOptimistic,
  onDismissOptimistic,
  onRetryPrompt,
  onQuote,
  onDispatchFollowup,
  onContinueStep,
  renderProgress,
}: AgentHubTurnListProps) {
  const lastIdx = turns.length - 1;
  return (
    <>
      {turns.map((turn, turnIdx) => {
        const isLastTurn = turnIdx === lastIdx;
        const turnPrompt = turn.items.find((item) => item.kind === 'user');
        const height = deferredHeights?.[turnIdx];
        if (height) return <div key={turnPrompt?.id ?? turn.key} className="ah-turn-group" data-turn-index={turn.turnIndex} data-turn-gap={turnIdx} aria-hidden="true" style={{ height }} />;
        const continued = Boolean(turnPrompt?.turnId && turnPrompt.turnId === turns[turnIdx + 1]?.items[0]?.turnId);
        return (
          <AgentHubTurnItem
            key={turnPrompt?.id ?? turn.key}
            turn={turn}
            expandActivity={isSubagent && turns.length === 1 && turn.blocks.every(block => block.kind === 'activity')}
            isLastTurn={isLastTurn}
            continued={continued}
            isActive={isLastTurn && (isRemoteRunning || waiting || waitingForReply)}
            isTailRunning={isLastTurn && isRemoteRunning}
            lastItemIsAssistant={isLastTurn && lastItemIsAssistant}
            retryingText={isLastTurn ? retryingText : null}
            canOfferContinue={isLastTurn && canOfferContinue}
            canContinueStep={isLastTurn && canContinueStep}
            showSuggestedReplies={isLastTurn && showSuggestedReplies}
            agent={agent}
            runnerLabel={runnerLabel}
            isMobile={isMobile}
            isEn={isEn}
            locale={locale}
            suggestedFollowups={suggestedFollowups}
            showReasoning={showReasoning}
            showToolActivity={showToolActivity}
            mergeAdjacentTools={mergeAdjacentTools}
            showTimestamps={showTimestamps}
            findQuery={findQuery}
            matchingBlockIds={matchingBlockIds}
            getActivityRevealTarget={getActivityRevealTarget}
            getThinkingRevealToken={getThinkingRevealToken}
            writerStatusText={writerStatusText}
            writerRecoveryAction={writerRecoveryAction}
            retryBlocked={retryBlocked}
            canDeliverNow={canDeliverNow}
            onRetryOptimistic={onRetryOptimistic}
            onDismissOptimistic={onDismissOptimistic}
            onRetryPrompt={onRetryPrompt}
            onQuote={onQuote}
            onDispatchFollowup={onDispatchFollowup}
            onContinueStep={onContinueStep}
            renderProgress={isLastTurn ? renderProgress : undefined}
          />
        );
      })}
    </>
  );
});
