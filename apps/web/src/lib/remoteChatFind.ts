/**
 * Osmat — Non-Destructive Remote AgentHub Transcript Find Indexer (`remoteChatFind.ts`).
 * Reuses `#742`'s `TimelineFindIndex` / `TimelineFindMatch` contract so remote sessions share
 * `TimelineFindBar`, `useActiveFindMark`, stepping, disclosure expansion, and occurrence counting.
 * Author: Tanner
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ConversationItem } from './agenthubRemoteFold';
import { splitThinkingContent } from './agenthubRemoteFold';
import type { TurnRenderBlock } from './agenthubTurnBlocks';
import { isCommandPreview } from './liveTurnProgress';
import {
  extractToolDiffStats,
  formatCleanToolHeader,
  isRedactedPathOnly,
} from '../components/AgentHubToolCard';
import { useTimelineFindController, type TimelineFindTargetItem } from '../components/TimelineFindBar';
import type { ToolGroupRevealTarget } from '../components/TimelineToolGroupCard';
import { toolPreview } from '../components/ToolActivitySummary';
import {
  countCaseInsensitiveOccurrences,
  countMarkdownOccurrences,
  createFindMatchSlice,
  createTimelineFindAccumulator,
  EMPTY_TIMELINE_FIND_INDEX,
  type FindMatchTemplate,
  type TimelineFindIndex,
} from '../utils/timelineFindIndex';
import type { IncrementalFindIndexCache } from '../utils/timelineFindIncremental';

type FindTurn = { blocks: ReadonlyArray<TurnRenderBlock> };

export interface RemoteChatFindOptions {
  showReasoning?: boolean;
  showToolActivity?: boolean;
}

function collectRemoteToolOccurrenceCount(item: ConversationItem, query: string): number {
  const { label, detail } = formatCleanToolHeader(item);
  const diffExtracted = extractToolDiffStats(item);
  const diffStats = diffExtracted?.stats ?? null;
  const diffSource = diffExtracted?.source ?? null;
  const cleanDetail = detail || (diffStats && diffStats.filePath !== 'file' ? diffStats.filePath : '');
  const preview = cleanDetail ? toolPreview(label, cleanDetail) : '';
  const command = !isRedactedPathOnly(item.command) ? item.command : undefined;
  const description = !diffStats && item.description && !isRedactedPathOnly(item.description) &&
    !(command && isCommandPreview(item.description, command))
    ? item.description
    : undefined;
  const fullDetail = !diffStats && !command && cleanDetail !== description ? cleanDetail : '';

  let count = 0;
  if (preview) {
    count += countCaseInsensitiveOccurrences(preview, query);
  }
  if (diffSource !== 'command' && command) {
    count += countCaseInsensitiveOccurrences(command, query);
  }
  if (fullDetail) {
    count += countCaseInsensitiveOccurrences(fullDetail, query);
  }
  if (description) {
    count += countCaseInsensitiveOccurrences(description, query);
  }
  if (item.output?.trim() && diffSource !== 'output') {
    count += countCaseInsensitiveOccurrences(item.output, query);
  }
  return count;
}

export function scanRemoteTurnMatches(
  blocks: ReadonlyArray<TurnRenderBlock>,
  query: string,
  options: RemoteChatFindOptions = {},
): readonly FindMatchTemplate[] {
  const showReasoning = options.showReasoning === true;
  const showToolActivity = options.showToolActivity !== false;
  const { slice, pushMatches } = createFindMatchSlice();

  for (const block of blocks) {
    if (block.kind === 'system') {
      pushMatches(countCaseInsensitiveOccurrences(block.text, query), {
        blockId: block.id,
        blockKind: 'entry',
        entryId: block.id,
        inThinking: false,
      });
      continue;
    }

    if (block.kind === 'activity') {
      const thinkingSegments: string[] = [];
      const toolItems: ConversationItem[] = [];
      for (const entry of block.entries) {
        if (entry.type === 'thinking') {
          if (!showReasoning) continue;
          const clean = entry.text.trim();
          if (clean) thinkingSegments.push(clean);
        } else if (showToolActivity) {
          toolItems.push(entry.item);
        }
      }
      if (thinkingSegments.length > 0) {
        const joinedThinking = thinkingSegments.join('\n\n---\n\n');
        pushMatches(countMarkdownOccurrences(joinedThinking, query, `remote:a:${block.key}:thinking`), {
          blockId: block.key,
          blockKind: 'tool_group',
          entryId: toolItems[0]?.id ?? block.key,
          inThinking: true,
        });
      }
      for (const item of toolItems) {
        pushMatches(collectRemoteToolOccurrenceCount(item, query), {
          blockId: block.key,
          blockKind: 'tool_group',
          entryId: item.id,
          toolItemId: item.id,
          inThinking: false,
        });
      }
      continue;
    }

    const raw = block.answerText !== undefined ? block.answerText : block.item.text;
    const meta = { blockId: block.key, blockKind: 'entry' as const, entryId: block.item.id };
    if (block.item.kind === 'user') {
      if (raw.trim()) pushMatches(countCaseInsensitiveOccurrences(raw, query), { ...meta, inThinking: false });
      continue;
    }
    const parsed = splitThinkingContent(raw, false);
    const visibleThinking = showReasoning ? parsed.thinking?.trim() : '';
    if (visibleThinking) {
      pushMatches(countMarkdownOccurrences(visibleThinking, query, `remote:i:${block.item.id}:thinking`), {
        ...meta, inThinking: true,
      });
    }
    if (parsed.cleanText.trim()) {
      pushMatches(countMarkdownOccurrences(parsed.cleanText, query, `remote:i:${block.item.id}:body`), {
        ...meta, inThinking: false,
      });
    }
  }
  return slice;
}

export function buildRemoteTimelineFindIndex(
  turns: ReadonlyArray<FindTurn>,
  rawQuery: string,
  options: RemoteChatFindOptions = {},
): TimelineFindIndex {
  const query = rawQuery.trim();
  if (!query) return EMPTY_TIMELINE_FIND_INDEX;
  const accumulator = createTimelineFindAccumulator(query);
  for (const [turnIndex, turn] of turns.entries()) {
    accumulator.pushSlice(scanRemoteTurnMatches(turn.blocks, query, options), turnIndex);
  }
  return accumulator.build();
}

export function useRemoteTimelineFind({
  turns,
  findInChatOpen,
  findInChatQuery,
  findInChatTarget = null,
  targetHidden = false,
  onRevealHiddenTools,
  showReasoning,
  showToolActivity,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  sessionScopeKey,
  hiddenEarlierCount,
  stageInnerRef,
  getScrollHost,
  viewportStage,
  setWindowLimit,
  onFindInChatOpenChange,
  onFindInChatQueryChange,
}: {
  turns: ReadonlyArray<FindTurn>;
  findInChatOpen: boolean;
  findInChatQuery: string;
  findInChatTarget?: TimelineFindTargetItem | null;
  targetHidden?: boolean;
  onRevealHiddenTools?: () => void;
  showReasoning: boolean;
  showToolActivity: boolean;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  sessionScopeKey: string;
  hiddenEarlierCount: number;
  stageInnerRef: RefObject<HTMLDivElement | null>;
  getScrollHost: () => HTMLElement | null;
  viewportStage: {
    jumpToMessage: (messageId: string, historyStart?: number) => boolean;
    keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
    keepHistoryPosition: (historyStart: number) => void;
    notifyStreamingFrame: () => void;
  };
  setWindowLimit: Dispatch<SetStateAction<number>>;
  onFindInChatOpenChange?: (open: boolean) => void;
  onFindInChatQueryChange?: (query: string) => void;
}) {
  const optionsKey = `${Number(showReasoning)}${Number(showToolActivity)}`;
  const buildIndex = useCallback(
    (units: readonly FindTurn[], query: string, cache: IncrementalFindIndexCache<object>) =>
      cache.build(units, query, optionsKey, (turn) => turn.blocks, (turn, text) =>
        scanRemoteTurnMatches(turn.blocks, text, { showReasoning, showToolActivity })),
    [optionsKey, showReasoning, showToolActivity],
  );

  const handleExpandHistoryForMatch = useCallback(
    (targetStart: number) => {
      viewportStage.keepHistoryPosition(targetStart);
      setWindowLimit(turns.length - targetStart);
    },
    [viewportStage.keepHistoryPosition, setWindowLimit, turns.length],
  );

  const handleClose = useCallback(() => {
    onFindInChatOpenChange?.(false);
  }, [onFindInChatOpenChange]);

  const hiddenTargetNotice = targetHidden && onRevealHiddenTools
    ? {
        message: locale === 'en'
          ? 'Matched tool activity is hidden by display settings.'
          : '命中的工具活动已按显示偏好隐藏。',
        actionLabel: locale === 'en' ? 'Show tool activity' : '显示工具活动',
        onAction: onRevealHiddenTools,
      }
    : null;

  const {
    findQuery,
    findIndex,
    activeFindMatch,
    revealToken,
    announcedFindStatus,
    findBarProps,
  } = useTimelineFindController({
    isOpen: findInChatOpen,
    externalQuery: findInChatQuery,
    targetItem: findInChatTarget,
    targetHidden,
    hiddenTargetNotice,
    scopeKey: sessionScopeKey,
    locale,
    findLabel,
    clearLabel,
    closeLabel,
    timelineRef: stageInnerRef,
    hiddenEarlierCount,
    getScrollContainer: getScrollHost,
    jumpToMessage: viewportStage.jumpToMessage,
    keepAnchorPosition: viewportStage.keepAnchorPosition,
    notifyStreamingFrame: viewportStage.notifyStreamingFrame,
    units: turns,
    optionsKey,
    buildIndex,
    onExpandHistoryForMatch: handleExpandHistoryForMatch,
    onExternalQueryChange: onFindInChatQueryChange,
    onClose: handleClose,
  });

  const getActivityRevealTarget = useCallback(
    (blockKey: string): ToolGroupRevealTarget | undefined =>
      activeFindMatch && activeFindMatch.blockId === blockKey && revealToken > 0
        ? {
            token: revealToken,
            toolItemId: activeFindMatch.toolItemId,
            inThinking: activeFindMatch.inThinking,
            localOccurrenceIndex: activeFindMatch.localOccurrenceIndex,
          }
        : undefined,
    [activeFindMatch, revealToken],
  );

  const getThinkingRevealToken = useCallback(
    (blockKey: string): number | undefined =>
      activeFindMatch && activeFindMatch.blockId === blockKey && activeFindMatch.inThinking && revealToken > 0
        ? revealToken
        : undefined,
    [activeFindMatch, revealToken],
  );

  return {
    findQuery,
    findIndex,
    activeFindMatch,
    announcedFindStatus,
    findBarProps,
    getActivityRevealTarget,
    getThinkingRevealToken,
  };
}
