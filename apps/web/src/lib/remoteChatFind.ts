/**
 * Osmat — Non-Destructive Remote AgentHub Transcript Find Indexer (`remoteChatFind.ts`).
 * Reuses `#742`'s `TimelineFindIndex` / `TimelineFindMatch` contract so remote sessions share
 * `TimelineFindBar`, `useActiveFindMark`, stepping, disclosure expansion, and occurrence counting.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ConversationItem } from './agenthubRemoteFold';
import { splitThinkingContent } from './agenthubRemoteFold';
import type { TurnRenderBlock } from './agenthubTurnBlocks';
import { isCommandPreview } from './liveTurnProgress';
import {
  extractToolDiffStats,
  formatCleanToolHeader,
  isRedactedPathOnly,
} from '../components/AgentHubToolCard';
import { formatFindStatusAnnouncement, useActiveFindMark, type TimelineFindBarProps } from '../components/TimelineFindBar';
import type { ToolGroupRevealTarget } from '../components/TimelineToolGroupCard';
import { toolPreview } from '../components/ToolActivitySummary';
import {
  countCaseInsensitiveOccurrences,
  countMarkdownOccurrences,
  EMPTY_TIMELINE_FIND_INDEX,
  stepFindMatchIndex,
  type TimelineFindIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';

export interface RemoteChatFindOptions {
  showReasoning?: boolean;
  showToolActivity?: boolean;
}

function collectRemoteToolOccurrenceCount(item: ConversationItem, lowerQuery: string): number {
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
    count += countCaseInsensitiveOccurrences(preview, lowerQuery);
  }
  if (diffSource !== 'command' && command) {
    count += countCaseInsensitiveOccurrences(command, lowerQuery);
  }
  if (fullDetail) {
    count += countCaseInsensitiveOccurrences(fullDetail, lowerQuery);
  }
  if (description) {
    count += countCaseInsensitiveOccurrences(description, lowerQuery);
  }
  if (item.output?.trim() && diffSource !== 'output') {
    count += countCaseInsensitiveOccurrences(item.output, lowerQuery);
  }
  return count;
}

export function buildRemoteTimelineFindIndex(
  turns: ReadonlyArray<{ blocks: ReadonlyArray<TurnRenderBlock> }>,
  rawQuery: string,
  options: RemoteChatFindOptions = {},
): TimelineFindIndex {
  const query = rawQuery.trim();
  if (!query) return EMPTY_TIMELINE_FIND_INDEX;

  const showReasoning = options.showReasoning === true;
  const showToolActivity = options.showToolActivity !== false;
  const lowerQuery = query.toLowerCase();
  const matches: TimelineFindMatch[] = [];
  const matchingBlockIds = new Set<string>();
  const matchingToolItemIds = new Set<string>();

  const pushMatches = (
    count: number,
    meta: Omit<TimelineFindMatch, 'occurrenceIndex' | 'localOccurrenceIndex'>,
  ) => {
    if (count <= 0) return;
    matchingBlockIds.add(meta.blockId);
    if (meta.toolItemId) matchingToolItemIds.add(meta.toolItemId);
    for (let i = 0; i < count; i += 1) {
      matches.push({
        ...meta,
        occurrenceIndex: matches.length,
        localOccurrenceIndex: i,
      });
    }
  };

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex];
    if (!turn) continue;
    for (const block of turn.blocks) {
      if (block.kind === 'system') {
        pushMatches(countCaseInsensitiveOccurrences(block.text, lowerQuery), {
          blockId: block.id,
          blockIndex: turnIndex,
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
        const entryId = toolItems[0]?.id ?? block.key;
        if (thinkingSegments.length > 0) {
          const joinedThinking = thinkingSegments.join('\n\n---\n\n');
          pushMatches(countMarkdownOccurrences(joinedThinking, lowerQuery), {
            blockId: block.key,
            blockIndex: turnIndex,
            blockKind: 'tool_group',
            entryId,
            inThinking: true,
          });
        }
        for (const item of toolItems) {
          pushMatches(collectRemoteToolOccurrenceCount(item, lowerQuery), {
            blockId: block.key,
            blockIndex: turnIndex,
            blockKind: 'tool_group',
            entryId: item.id,
            toolItemId: item.id,
            inThinking: false,
          });
        }
        continue;
      }

      const raw = block.answerText !== undefined ? block.answerText : block.item.text;
      if (block.item.kind === 'user') {
        if (!raw.trim()) continue;
        pushMatches(countCaseInsensitiveOccurrences(raw, lowerQuery), {
          blockId: block.key,
          blockIndex: turnIndex,
          blockKind: 'entry',
          entryId: block.item.id,
          inThinking: false,
        });
        continue;
      }

      const parsed = splitThinkingContent(raw, false);
      const visibleThinking = showReasoning ? parsed.thinking?.trim() : '';
      if (visibleThinking) {
        pushMatches(countMarkdownOccurrences(visibleThinking, lowerQuery), {
          blockId: block.key,
          blockIndex: turnIndex,
          blockKind: 'entry',
          entryId: block.item.id,
          inThinking: true,
        });
      }
      if (parsed.cleanText.trim()) {
        pushMatches(countMarkdownOccurrences(parsed.cleanText, lowerQuery), {
          blockId: block.key,
          blockIndex: turnIndex,
          blockKind: 'entry',
          entryId: block.item.id,
          inThinking: false,
        });
      }
    }
  }

  return {
    query,
    matches,
    totalCount: matches.length,
    matchingBlockIds,
    matchingToolItemIds,
  };
}

export function useRemoteTimelineFind({
  turns,
  findInChatOpen,
  findInChatQuery,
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
  turns: ReadonlyArray<{ blocks: ReadonlyArray<TurnRenderBlock> }>;
  findInChatOpen: boolean;
  findInChatQuery: string;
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
  const [localFindQuery, setLocalFindQuery] = useState(findInChatQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState(() => (findInChatOpen ? findInChatQuery.trim() : ''));
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [revealToken, setRevealToken] = useState(() => (findInChatOpen && findInChatQuery.trim() ? 1 : 0));

  useEffect(() => {
    setLocalFindQuery(findInChatQuery);
  }, [findInChatQuery]);

  const rawFindQuery = findInChatOpen ? localFindQuery.trim() : '';
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);

  const findQuery = findInChatOpen ? debouncedFindQuery : '';
  const findIndex = useMemo(
    () => buildRemoteTimelineFindIndex(turns, findQuery, { showReasoning, showToolActivity }),
    [turns, findQuery, showReasoning, showToolActivity],
  );

  const prevFindQueryRef = useRef(findQuery);
  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    setActiveMatchIndex(0);
    if (findQuery) setRevealToken((tok) => tok + 1);
  }, [findQuery]);

  const prevScopeRef = useRef(sessionScopeKey);
  useEffect(() => {
    if (prevScopeRef.current === sessionScopeKey) return;
    prevScopeRef.current = sessionScopeKey;
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [sessionScopeKey]);

  const clampedMatchIndex = findIndex.totalCount > 0 ? Math.min(activeMatchIndex, findIndex.totalCount - 1) : 0;
  const activeFindMatch = findIndex.matches[clampedMatchIndex] ?? null;

  useEffect(() => {
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    const targetStart = Math.max(0, activeFindMatch.blockIndex - 2);
    viewportStage.keepHistoryPosition(targetStart);
    setWindowLimit(turns.length - targetStart);
  }, [activeFindMatch, hiddenEarlierCount, turns.length, viewportStage.keepHistoryPosition, setWindowLimit]);

  useActiveFindMark({
    timelineRef: stageInnerRef,
    activeFindMatch,
    findQuery,
    hiddenEarlierCount,
    revealToken,
    getScrollContainer: getScrollHost,
    jumpToMessage: viewportStage.jumpToMessage,
    keepAnchorPosition: viewportStage.keepAnchorPosition,
    notifyStreamingFrame: viewportStage.notifyStreamingFrame,
  });

  const handleQueryChange = useCallback(
    (next: string) => {
      setLocalFindQuery(next);
      onFindInChatQueryChange?.(next);
    },
    [onFindInChatQueryChange],
  );

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (findIndex.totalCount <= 0) return;
      setActiveMatchIndex((cur) => stepFindMatchIndex(cur, findIndex.totalCount, delta));
      setRevealToken((tok) => tok + 1);
    },
    [findIndex.totalCount],
  );

  const clearFindQuery = useCallback(() => {
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
    onFindInChatQueryChange?.('');
  }, [onFindInChatQueryChange]);

  const closeFindInChat = useCallback(() => {
    clearFindQuery();
    onFindInChatOpenChange?.(false);
  }, [clearFindQuery, onFindInChatOpenChange]);

  const findStatusAnnouncement = formatFindStatusAnnouncement(findQuery, findIndex.totalCount, locale);
  const [announcedFindStatus, setAnnouncedFindStatus] = useState(findStatusAnnouncement);
  useEffect(() => {
    if (!findStatusAnnouncement) {
      setAnnouncedFindStatus('');
      return;
    }
    const timer = globalThis.setTimeout(() => setAnnouncedFindStatus(findStatusAnnouncement), 250);
    return () => globalThis.clearTimeout(timer);
  }, [findStatusAnnouncement]);

  const findBarProps: TimelineFindBarProps = {
    query: localFindQuery,
    activeQuery: findQuery,
    currentIndex: clampedMatchIndex,
    totalCount: findIndex.totalCount,
    locale,
    findLabel,
    clearLabel,
    closeLabel,
    onQueryChange: handleQueryChange,
    onStep: stepFindMatch,
    onClear: clearFindQuery,
    onClose: closeFindInChat,
  };

  const getActivityRevealTarget = (blockKey: string): ToolGroupRevealTarget | undefined =>
    activeFindMatch && activeFindMatch.blockId === blockKey && revealToken > 0
      ? { token: revealToken, toolItemId: activeFindMatch.toolItemId, inThinking: activeFindMatch.inThinking }
      : undefined;

  const getThinkingRevealToken = (blockKey: string): number | undefined =>
    activeFindMatch && activeFindMatch.blockId === blockKey && activeFindMatch.inThinking && revealToken > 0
      ? revealToken
      : undefined;

  return {
    findQuery,
    findIndex,
    announcedFindStatus,
    findBarProps,
    getActivityRevealTarget,
    getThinkingRevealToken,
  };
}
