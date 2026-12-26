/**
 * Deferred Find-in-Chat controller (`TimelineFindController.tsx`).
 * Lazy-loaded by `OsmatRemoteTimeline.tsx` only when Find-in-Chat opens so
 * `TimelineFindBar` and `timelineFindIndex` stay out of the initial entry chunk.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  buildTimelineFindIndex,
  stepFindMatchIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import {
  formatFindStatusAnnouncement,
  TimelineFindBar,
  useActiveFindMark,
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
  onClose: () => void;
}

export const TimelineFindController = memo(function TimelineFindController({
  visibleBlocks,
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
  onClose,
}: TimelineFindControllerProps) {
  const [localFindQuery, setLocalFindQuery] = useState<string>(() => storeFindQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState<string>(() => storeFindQuery.trim());
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [revealToken, setRevealToken] = useState<number>(0);
  const lastStoreFindQueryRef = useRef(storeFindQuery);

  useEffect(() => {
    if (lastStoreFindQueryRef.current !== storeFindQuery) {
      lastStoreFindQueryRef.current = storeFindQuery;
      setLocalFindQuery(storeFindQuery);
      setDebouncedFindQuery(storeFindQuery.trim());
    }
  }, [storeFindQuery]);

  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [sessionId]);

  const rawFindQuery = localFindQuery.trim();
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);

  const findQuery = debouncedFindQuery;
  const findIndex = useMemo(
    () => buildTimelineFindIndex(visibleBlocks, findQuery, showReasoning),
    [visibleBlocks, findQuery, showReasoning],
  );

  const prevFindQueryRef = useRef(findQuery);
  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    setActiveMatchIndex(0);
    if (findQuery) setRevealToken((tok) => tok + 1);
  }, [findQuery]);

  const clampedMatchIndex = findIndex.totalCount > 0 ? Math.min(activeMatchIndex, findIndex.totalCount - 1) : 0;
  const activeFindMatch = findIndex.matches[clampedMatchIndex] ?? null;

  useEffect(() => {
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    onExpandHistoryForMatch(Math.max(0, activeFindMatch.blockIndex - 2));
  }, [activeFindMatch, hiddenEarlierCount, onExpandHistoryForMatch]);

  useActiveFindMark({
    timelineRef,
    activeFindMatch,
    findQuery,
    hiddenEarlierCount,
    revealToken,
    getScrollContainer,
    jumpToMessage,
    keepAnchorPosition,
    notifyStreamingFrame,
  });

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

  const stepFindMatch = useCallback((delta: 1 | -1) => {
    if (findIndex.totalCount <= 0) return;
    setActiveMatchIndex((cur) => stepFindMatchIndex(cur, findIndex.totalCount, delta));
    setRevealToken((tok) => tok + 1);
  }, [findIndex.totalCount]);

  const handleClear = useCallback(() => {
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, []);

  const handleClose = useCallback(() => {
    handleClear();
    onClose();
  }, [handleClear, onClose]);

  return (
    <TimelineFindBar
      query={localFindQuery}
      activeQuery={findQuery}
      currentIndex={clampedMatchIndex}
      totalCount={findIndex.totalCount}
      locale={locale}
      findLabel={findLabel}
      clearLabel={clearLabel}
      closeLabel={closeLabel}
      onQueryChange={setLocalFindQuery}
      onStep={stepFindMatch}
      onClear={handleClear}
      onClose={handleClose}
    />
  );
});
