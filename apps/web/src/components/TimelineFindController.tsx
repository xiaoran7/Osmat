/**
 * Deferred Find-in-Chat controller (`TimelineFindController.tsx`).
 * Lazy-loaded by `OsmatRemoteTimeline.tsx` only when Find-in-Chat opens so
 * `TimelineFindBar` and `timelineFindIndex` stay out of the initial entry chunk.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, type RefObject } from 'react';
import {
  scanTimelineBlockMatches,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import type { IncrementalFindIndexCache } from '../utils/timelineFindIncremental';
import {
  TimelineFindBar,
  useTimelineFindController,
  type TimelineFindHiddenTargetNotice,
} from './TimelineFindBar';
import type { TimelineBlock } from './TimelineToolGroupCard';

export interface TimelineFindActiveState {
  findQuery: string;
  matchingBlockIds: ReadonlySet<string>;
  activeFindMatch: TimelineFindMatch | null;
  revealToken: number;
  announcedFindStatus: string;
}

export const EMPTY_TIMELINE_FIND_STATE: TimelineFindActiveState = {
  findQuery: '',
  matchingBlockIds: new Set<string>(),
  activeFindMatch: null,
  revealToken: 0,
  announcedFindStatus: '',
};

export interface TimelineFindControllerProps {
  visibleBlocks: ReadonlyArray<TimelineBlock>;
  optionsKey: string;
  showReasoning: boolean;
  storeFindQuery: string;
  sessionId: string;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  timelineRef: RefObject<HTMLDivElement | null>;
  hiddenEarlierCount: number;
  getScrollContainer: () => HTMLElement | null;
  jumpToMessage: (messageId: string, historyStart?: number) => boolean;
  keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
  notifyStreamingFrame: () => void;
  onExpandHistoryForMatch: (targetStart: number) => void;
  onFindStateChange: (next: TimelineFindActiveState) => void;
  hasMoreOlder?: boolean;
  unloadedOlderCount?: number;
  loadingOlderHistory?: boolean;
  olderHistoryError?: string | null;
  onLoadFullHistory?: () => Promise<boolean> | boolean | void;
  onClose: () => void;
  hiddenTargetNotice?: TimelineFindHiddenTargetNotice | null;
}

export const TimelineFindController = memo(function TimelineFindController({
  visibleBlocks,
  optionsKey,
  showReasoning,
  storeFindQuery,
  sessionId,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  timelineRef,
  hiddenEarlierCount,
  getScrollContainer,
  jumpToMessage,
  keepAnchorPosition,
  notifyStreamingFrame,
  onExpandHistoryForMatch,
  onFindStateChange,
  hasMoreOlder,
  unloadedOlderCount,
  loadingOlderHistory,
  olderHistoryError,
  onLoadFullHistory,
  onClose,
  hiddenTargetNotice = null,
}: TimelineFindControllerProps) {
  const buildIndex = useCallback(
    (blocks: readonly TimelineBlock[], query: string, cache: IncrementalFindIndexCache<object>) =>
      cache.build(
        blocks, query, optionsKey,
        (block) => block.kind === 'entry' ? block.entry : block,
        (block, text) => scanTimelineBlockMatches(block, text, showReasoning),
        (block) => block.kind === 'entry' && Boolean(block.omitThinking),
      ),
    [optionsKey, showReasoning],
  );

  const {
    findQuery,
    findIndex,
    activeFindMatch,
    revealToken,
    announcedFindStatus,
    findBarProps,
  } = useTimelineFindController({
    externalQuery: storeFindQuery,
    scopeKey: sessionId,
    locale,
    findLabel,
    clearLabel,
    closeLabel,
    timelineRef,
    hiddenEarlierCount,
    getScrollContainer,
    jumpToMessage,
    keepAnchorPosition,
    notifyStreamingFrame,
    units: visibleBlocks,
    optionsKey,
    buildIndex,
    onExpandHistoryForMatch,
    hasMoreOlder,
    unloadedOlderCount,
    loadingOlderHistory,
    olderHistoryError,
    onLoadFullHistory,
    onClose,
  });

  useEffect(() => {
    onFindStateChange({
      findQuery,
      matchingBlockIds: findIndex.matchingBlockIds,
      activeFindMatch,
      revealToken,
      announcedFindStatus,
    });
  }, [activeFindMatch, announcedFindStatus, findIndex.matchingBlockIds, findQuery, onFindStateChange, revealToken]);

  useEffect(() => () => {
    onFindStateChange(EMPTY_TIMELINE_FIND_STATE);
  }, [onFindStateChange]);

  return <TimelineFindBar {...findBarProps} hiddenTargetNotice={hiddenTargetNotice ?? findBarProps.hiddenTargetNotice} />;
});
