/**
 * Osmat v2.4.0 — Hermes-Twin + AgentHub Timeline (`OsmatRemoteTimeline.tsx`).
 * Respects `OsmatChatUiPrefs` (`showReasoning`, `showToolActivity`, `showTimestamps`, `suggestedReplies`)
 * and full `zh` / `en` bilingual chrome.
 * Author: Tanner
 */
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MagpieSessionRouteResponse } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildSiblingBranchIndex, getSessionActiveBranchEntries, type BranchSiblingInfo } from '../state/productSessionTree';
import { buildCachedNativeTurns, createNativeTurnCache, type NativeTurnCache } from '../lib/nativeTurnCache';
import { DEFAULT_SESSION_PAGE_LIMIT, mergeSiblingBranchDescriptors } from '../state/productSessionPagination';
import { hasNativePromptSuggestion } from '../lib/promptSuggestion';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import { isMagpieModeBlocked, type MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { countChatFindMatches } from '../utils/chatFindMatch';
import { EMPTY_NATIVE_WINDOW_PIN, resolveStableHistoryStart, type NativeWindowPinState } from '../utils/chatViewportAnchors';
import { readHistoryStart } from '../utils/experienceContinuity';
import { useBranchPagerFocusRestore } from '../utils/readingControlFocus';
import { useTurnLayout } from '../utils/turnLayout';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { LiveTurnProgress } from './LiveTurnProgress';
import { IconClose } from './Icons';
import { buildCompareSiblingMap, MultiModelCompareGroup } from './MultiModelCompareGroup';
import { OsmatHistoricalTurns } from './OsmatHistoricalTurns';
import type { TimelineFindHiddenTargetNotice } from './TimelineFindBar';
import type { TimelineFindActiveState } from './TimelineFindController';
import { JumpToLatest } from './TimelineMessageActions';
import { TurnRestoreDialog } from './TurnRestoreDialog';
import {
  buildTimelineBlocks,
  LiveStreamingTurn,
  mapTodosToPlanSteps,
  type MergedToolItem,
  type TimelineBlock,
} from './TimelineToolGroupCard';

const INITIAL_WINDOW_BLOCKS = 48;
const EMPTY_TOOL_ITEMS: MergedToolItem[] = [];
const EMPTY_THINKING_SEGMENTS: string[] = [];
const EMPTY_FIND_MATCH_IDS: ReadonlySet<string> = new Set();
const EMPTY_FIND_STATE: TimelineFindActiveState = {
  findQuery: '',
  matchingBlockIds: EMPTY_FIND_MATCH_IDS,
  activeFindMatch: null,
  revealToken: 0,
  announcedFindStatus: '',
};
const LazyTimelineFindController = lazy(() =>
  import('./TimelineFindController').then((m) => ({ default: m.TimelineFindController })),
);

export { SearchHitBadge } from './SearchHitBadge';

export const OsmatRemoteTimeline = memo(function OsmatRemoteTimeline({
  store,
  magpiePlugin,
  dovetPlugin: _dovetPlugin,
  isMobile,
  chatPrefs,
  textSize,
  onOpenModelSettings,
}: {
  store: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  textSize?: string;
  onOpenModelSettings?: () => void;
}) {
  const { locale, t } = useI18n();
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [sessionRoute, setSessionRoute] = useState<MagpieSessionRouteResponse | null>(null);
  const [windowLimit, setWindowLimit] = useState<number>(INITIAL_WINDOW_BLOCKS);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [restoreTarget, setRestoreTarget] = useState<{ entryId: string; label?: string } | null>(null);
  const [findState, setFindState] = useState<TimelineFindActiveState>(EMPTY_FIND_STATE);
  useEffect(() => {
    if (!store.findInChatOpen) setFindState(EMPTY_FIND_STATE);
  }, [store.findInChatOpen]);

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;
  const showTimestamps = Boolean(chatPrefs?.showTimestamps);
  const showSuggestedReplies = Boolean(chatPrefs?.suggestedReplies);
  const hasModelSuggestion = hasNativePromptSuggestion(store.activeSession, store.promptSuggestion);

  const session = store.activeSession;
  const sessionId = session?.sessionId ?? '';
  const activeJumpTarget = store.searchJumpTarget?.sessionId === sessionId ? store.searchJumpTarget : null;
  const activeJumpKey = activeJumpTarget ? `${activeJumpTarget.sessionId}:${activeJumpTarget.entryId}` : '';
  const [revealedToolJumpKey, setRevealedToolJumpKey] = useState('');
  const effectiveShowToolActivity = showToolActivity || (Boolean(activeJumpKey) && revealedToolJumpKey === activeJumpKey);
  const allEntries = session?.entries ?? [];
  const prevSiblingBranchesRef = useRef<Map<string, BranchSiblingInfo>>(new Map());
  const serverSiblingBranches = store.activeSessionPagination?.siblingBranches;
  const siblingBranches = useMemo(() => {
    const local = buildSiblingBranchIndex(allEntries, prevSiblingBranchesRef.current);
    const next = mergeSiblingBranchDescriptors(local, serverSiblingBranches, allEntries, prevSiblingBranchesRef.current);
    prevSiblingBranchesRef.current = next;
    return next;
  }, [allEntries, serverSiblingBranches]);
  const compareSiblingMap = useMemo(() => buildCompareSiblingMap(allEntries), [allEntries]);
  const entries = useMemo(
    () => getSessionActiveBranchEntries(allEntries, session?.activeLeafId),
    [allEntries, session?.activeLeafId],
  );
  const liveRun = session && store.streamingRun?.sessionId === session.sessionId ? store.streamingRun : null;
  const liveCompareRun = session && store.activeCompareRun?.sessionId === session.sessionId ? store.activeCompareRun : null;
  const isStreamingSession = liveRun !== null || liveCompareRun !== null;
  const isAnySessionStreaming = store.streamingRun !== null || store.activeCompareRun != null;
  const activeTodos = liveRun && liveRun.todos.length > 0 ? liveRun.todos : (session?.todos ?? []);

  const magpieEnabled = Boolean(magpiePlugin?.config.enabled);
  const magpieEffectiveBaseUrl = magpiePlugin?.config.effectiveBaseUrl?.trim() ?? '';
  const magpieRouteAvailable = Boolean(
    magpieEnabled && magpieEffectiveBaseUrl && !isMagpieModeBlocked(store.connectionMode),
  );
  const fetchMagpieRoute = magpiePlugin?.fetchSessionRoute;
  useEffect(() => {
    if (!magpieRouteAvailable || !fetchMagpieRoute || !sessionId || isStreamingSession || entries.length === 0) {
      if (!magpieRouteAvailable) setSessionRoute(null);
      return;
    }
    let cancelled = false;
    void fetchMagpieRoute(sessionId).then((r) => {
      if (!cancelled) setSessionRoute(r);
    });
    return () => { cancelled = true; };
  }, [magpieRouteAvailable, magpieEffectiveBaseUrl, store.connectionMode, fetchMagpieRoute, sessionId, isStreamingSession, entries.length]);

  // Use boolean `isStreamingSession` instead of `liveRun` object so historical timeline never rebuilds per SSE token!
  const prevBlocksRef = useRef<TimelineBlock[]>([]);
  const blocks = useMemo(() => {
    const next = buildTimelineBlocks(entries, isStreamingSession, mergeAdjacentTools, prevBlocksRef.current);
    prevBlocksRef.current = next;
    return next;
  }, [entries, isStreamingSession, mergeAdjacentTools]);
  const isJumpTargetHiddenTool = useMemo(
    () => Boolean(
      !effectiveShowToolActivity
        && activeJumpTarget
        && blocks.some((b) => b.kind === 'tool_group' && b.items.some((i) => i.id === activeJumpTarget.entryId)),
    ),
    [activeJumpTarget, blocks, effectiveShowToolActivity],
  );
  const localHiddenToolNotice = useMemo<TimelineFindHiddenTargetNotice | null>(
    () => (isJumpTargetHiddenTool
      ? {
          message: locale === 'en' ? 'Matched tool activity is hidden by display settings.' : '命中的工具活动已按显示偏好隐藏。',
          actionLabel: locale === 'en' ? 'Show tool activity' : '显示工具活动',
          onAction: () => setRevealedToolJumpKey(activeJumpKey),
          ...(store.clearSearchJumpTarget
            ? {
                dismissLabel: locale === 'en' ? 'Dismiss' : '关闭',
                onDismiss: store.clearSearchJumpTarget,
              }
            : {}),
        }
      : null),
    [activeJumpKey, isJumpTargetHiddenTool, locale, store.clearSearchJumpTarget],
  );
  const modelById = useMemo(() => new Map(store.models.map((m) => [m.id, m])), [store.models]);
  const prevVisibleToolGroupsRef = useRef<Map<string, Extract<TimelineBlock, { kind: 'tool_group' }>>>(new Map());
  const visibleBlocks = useMemo(() => {
    const prevGroups = prevVisibleToolGroupsRef.current;
    const nextGroups = new Map<string, Extract<TimelineBlock, { kind: 'tool_group' }>>();
    const next: TimelineBlock[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i]!;
      if (b.kind !== 'tool_group') {
        next.push(b);
        continue;
      }
      const nextItems = effectiveShowToolActivity || b.items.length === 0 ? b.items : EMPTY_TOOL_ITEMS;
      const nextThinking = showReasoning || !b.thinkingSegments || b.thinkingSegments.length === 0
        ? b.thinkingSegments
        : EMPTY_THINKING_SEGMENTS;
      const hasThinking = Boolean(nextThinking && nextThinking.length > 0);
      if (nextItems.length === 0 && !hasThinking) continue;
      if (nextItems === b.items && nextThinking === b.thinkingSegments) {
        next.push(b);
        nextGroups.set(b.id, b);
        continue;
      }
      const prev = prevGroups.get(b.id);
      const filtered = prev && prev.items === nextItems && prev.thinkingSegments === nextThinking
        ? prev
        : { ...b, items: nextItems, thinkingSegments: nextThinking };
      next.push(filtered);
      nextGroups.set(b.id, filtered);
    }
    prevVisibleToolGroupsRef.current = nextGroups;
    return next;
  }, [blocks, showReasoning, effectiveShowToolActivity]);

  const rawFindQuery = store.findInChatOpen ? store.findInChatQuery.trim() : '';
  const findQuery = store.findInChatOpen ? (findState.findQuery || rawFindQuery) : '';
  const ssrFindSummary = typeof window === 'undefined' && store.findInChatOpen && findQuery && findState.findQuery !== findQuery
    ? (() => {
        const ids = new Set<string>();
        let total = 0;
        for (const b of visibleBlocks) {
          if (b.kind !== 'entry') continue;
          const c = countChatFindMatches(b.entry.content ?? '', findQuery)
            + (showReasoning ? countChatFindMatches(b.entry.thinking ?? '', findQuery) : 0);
          if (c > 0) {
            ids.add(b.entry.id);
            total += c;
          }
        }
        return { ids, total };
      })()
    : null;
  const matchingBlockIds = store.findInChatOpen
    ? (findState.findQuery === findQuery
      ? findState.matchingBlockIds
      : (ssrFindSummary ? ssrFindSummary.ids : EMPTY_FIND_MATCH_IDS))
    : EMPTY_FIND_MATCH_IDS;
  const activeFindMatch = store.findInChatOpen ? findState.activeFindMatch : null;
  const revealToken = store.findInChatOpen ? findState.revealToken : 0;
  const announcedFindStatus = store.findInChatOpen
    ? (findState.announcedFindStatus || (ssrFindSummary
      ? (ssrFindSummary.total === 0
        ? (locale === 'en' ? `No matches for "${findQuery}"` : `未找到与 "${findQuery}" 匹配的内容`)
        : (locale === 'en'
          ? `${ssrFindSummary.total} ${ssrFindSummary.total === 1 ? 'match' : 'matches'} for "${findQuery}"`
          : `找到 ${ssrFindSummary.total} 处 "${findQuery}" 匹配`))
      : ''))
    : '';

  const lastAssistantEntryId = useMemo(() => {
    for (let i = visibleBlocks.length - 1; i >= 0; i -= 1) {
      const b = visibleBlocks[i];
      if (b && b.kind === 'entry' && b.entry.kind === 'assistant') return b.entry.id;
    }
    return '';
  }, [visibleBlocks]);

  const sessionScopeKey = session ? `local:${session.sessionId}` : '';
  const windowPinRef = useRef<NativeWindowPinState>(EMPTY_NATIVE_WINDOW_PIN);
  // While reading, keep the first rendered block fixed as new turns arrive or display prefs toggle.
  const defaultHiddenEarlierCount = activeJumpTarget ? 0 : Math.min(
    readHistoryStart(sessionScopeKey) ?? visibleBlocks.length,
    Math.max(0, visibleBlocks.length - windowLimit),
  );
  const windowPrefKey = `${effectiveShowToolActivity ? 1 : 0}:${showReasoning ? 1 : 0}:${mergeAdjacentTools ? 1 : 0}`;
  const resolvedHistoryWindow = resolveStableHistoryStart({
    blocks: visibleBlocks,
    defaultHidden: defaultHiddenEarlierCount,
    scopeKey: sessionScopeKey,
    prefKey: windowPrefKey,
    activeJumpTarget: Boolean(activeJumpTarget),
    pinState: windowPinRef.current,
  });
  windowPinRef.current = resolvedHistoryWindow.nextPinState;
  const hiddenEarlierCount = resolvedHistoryWindow.hiddenEarlierCount;
  const nativeTurnCacheRef = useRef<NativeTurnCache | null>(null);
  if (!nativeTurnCacheRef.current) {
    nativeTurnCacheRef.current = createNativeTurnCache();
  }
  const turns = useMemo(
    () => buildCachedNativeTurns(nativeTurnCacheRef.current!, visibleBlocks, hiddenEarlierCount),
    [visibleBlocks, hiddenEarlierCount],
  );

  const getScrollContainer = useCallback((): HTMLElement | null => {
    const el = timelineRef.current;
    if (!el) return null;
    return (el.closest('.remote-scroll-area') as HTMLElement | null) ?? el.parentElement ?? el;
  }, []);

  const liveCompareSubmission = liveCompareRun
    ? (liveCompareRun.compareGroupId || liveCompareRun.userEntryId || `compare:${liveCompareRun.startedAtMs}`)
    : undefined;
  const liveCompareStatusKey = liveCompareRun
    ? `${liveCompareRun.compareGroupId}:${liveCompareRun.targets.map((t) => t.status).join(',')}`
    : '';
  const contentVersion = `${entries.length}:${activeTodos.length}:${isStreamingSession ? 1 : 0}:${liveCompareStatusKey}:${session?.activeLeafId ?? ''}:${windowPrefKey}:${showTimestamps ? 1 : 0}:${textSize ?? ''}`;

  const deferredHeights = useTurnLayout(getScrollContainer, store.findInChatOpen || activeJumpTarget || editingEntryId ? undefined : allEntries,
    sessionScopeKey, `${contentVersion}:${hiddenEarlierCount}:${isMobile}:${locale}:${chatPrefs?.wrapCode}:${chatPrefs?.zoomPct}:${showSuggestedReplies}`, turns.length);
  const viewportStage = useOsmatChatViewportStage({
    getScrollHost: getScrollContainer,
    sessionScopeKey,
    hasItems: turns.length > 0 || isStreamingSession,
    isLoading: store.sessionHistory === 'loading' && !entries.length,
    contentVersion,
    submission: liveRun?.submissionToken ?? liveCompareSubmission,
    historyStart: hiddenEarlierCount,
  });
  useBranchPagerFocusRestore(timelineRef, sessionId, session?.activeLeafId);

  useEffect(() => {
    if (!activeJumpTarget) return;
    setWindowLimit((prev) => (prev < visibleBlocks.length ? visibleBlocks.length : prev));
  }, [activeJumpTarget, visibleBlocks.length]);

  const expandHistoryForMatch = useCallback((targetStart: number) => {
    windowPinRef.current = EMPTY_NATIVE_WINDOW_PIN;
    viewportStage.keepHistoryPosition(targetStart);
    setWindowLimit(visibleBlocks.length - targetStart);
  }, [visibleBlocks.length, viewportStage.keepHistoryPosition]);

  const closeFindInChat = useCallback(() => {
    setFindState(EMPTY_FIND_STATE);
    store.setFindInChatOpen(false);
  }, [store]);

  const scrolledJumpKeyRef = useRef<string>('');
  useEffect(() => {
    if (!activeJumpTarget) {
      scrolledJumpKeyRef.current = '';
      return;
    }
    const jumpKey = `${activeJumpTarget.sessionId}:${activeJumpTarget.entryId}`;
    if (scrolledJumpKeyRef.current === jumpKey) return;
    if (viewportStage.jumpToMessage(activeJumpTarget.entryId, 0)) {
      scrolledJumpKeyRef.current = jumpKey;
    }
  }, [activeJumpTarget, effectiveShowToolActivity, entries.length, visibleBlocks.length, viewportStage.jumpToMessage]);
  const expandHistory = (start: number) => {
    windowPinRef.current = EMPTY_NATIVE_WINDOW_PIN;
    viewportStage.keepHistoryPosition(start);
    setWindowLimit(visibleBlocks.length - start);
    setExpandClicks(count => count + 1);
  };
  const hasMoreOlder = Boolean(store.activeSessionPagination?.hasMoreOlder && store.loadOlderHistory);
  const unloadedOlderCount = store.activeSessionPagination?.loadedOffset ?? 0;
  const loadingOlder = Boolean(store.activeSessionPagination?.loadingOlder);
  const olderHistoryError = store.activeSessionPagination?.olderHistoryError ?? null;
  const loadOlderHistory = store.loadOlderHistory;
  const loadFullHistory = store.loadFullHistory;
  const keepHistoryPosition = viewportStage.keepHistoryPosition;
  const visibleBlocksLengthRef = useRef(visibleBlocks.length);
  visibleBlocksLengthRef.current = visibleBlocks.length;
  const handleLoadOlderHistory = useCallback(async () => {
    if (!sessionId || !loadOlderHistory || loadingOlder) return;
    windowPinRef.current = EMPTY_NATIVE_WINDOW_PIN;
    keepHistoryPosition(0);
    const loaded = await loadOlderHistory(sessionId);
    if (!loaded) return;
    setWindowLimit((prev) => Math.max(prev, visibleBlocksLengthRef.current) + DEFAULT_SESSION_PAGE_LIMIT);
  }, [keepHistoryPosition, loadOlderHistory, loadingOlder, sessionId]);
  const handleLoadFullHistory = useCallback(async (): Promise<boolean> => {
    if (!sessionId || !loadFullHistory || loadingOlder) return false;
    windowPinRef.current = EMPTY_NATIVE_WINDOW_PIN;
    keepHistoryPosition(hiddenEarlierCount);
    const loaded = await loadFullHistory(sessionId);
    if (!loaded) return false;
    if (hiddenEarlierCount === 0) {
      setWindowLimit((prev) => Math.max(prev, loaded.entries.length));
    }
    return true;
  }, [hiddenEarlierCount, keepHistoryPosition, loadFullHistory, loadingOlder, sessionId]);

  const switchSessionBranchLeaf = store.switchSessionBranchLeaf;
  const branchFromEntry = store.branchFromEntry;
  const editUserEntryAndRerun = store.editUserEntryAndRerun;
  const regenerateFromEntry = store.regenerateFromEntry;
  const retryLastTurn = store.retryLastTurn;

  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    setEditingEntryId(null);
    setEditingDraft('');
    setRestoreTarget(null);
    setFindState(EMPTY_FIND_STATE);
  }, [sessionId]);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const keepAnchorPosition = viewportStage.keepAnchorPosition;
  const handleSwitchBranch = useCallback(
    (leafId: string, forkEntryId?: string, targetEntryId?: string) => {
      if (!sessionId) return;
      const forkEntry = forkEntryId ? entriesRef.current.find((e) => e.id === forkEntryId) : undefined;
      const resolvedTargetId = targetEntryId
        ?? (forkEntryId
          ? prevSiblingBranchesRef.current.get(forkEntryId)?.siblings.find((s) => s.leafId === leafId)?.entryId
          : undefined);
      keepAnchorPosition({
        preferredId: forkEntry?.parentId ?? null,
        sourceId: forkEntryId ?? null,
        targetId: resolvedTargetId ?? null,
      });
      void switchSessionBranchLeaf?.(sessionId, leafId);
    },
    [keepAnchorPosition, sessionId, switchSessionBranchLeaf],
  );
  const stableSwitchBranch = switchSessionBranchLeaf ? handleSwitchBranch : undefined;

  const handleBranchEntry = useCallback(
    (entryId: string) => {
      if (sessionId) void branchFromEntry?.(sessionId, entryId);
    },
    [sessionId, branchFromEntry],
  );
  const stableBranchEntry = typeof branchFromEntry === 'function' ? handleBranchEntry : undefined;

  const canRestoreTurn = Boolean(store.restoreTurn && store.previewTurnRestore && store.connectionMode === 'server-hub');
  const handleRestoreEntry = useCallback((entryId: string) => {
    const target = entriesRef.current.find((e) => e.id === entryId);
    const label = target?.content?.replace(/\s+/g, ' ').trim().slice(0, 72) || undefined;
    setRestoreTarget({ entryId, label });
  }, []);
  const stableRestoreEntry = canRestoreTurn ? handleRestoreEntry : undefined;

  const handleStartEditEntry = useCallback((entryId: string, content: string) => {
    setEditingEntryId(entryId);
    setEditingDraft(content);
  }, []);
  const stableStartEditEntry = editUserEntryAndRerun ? handleStartEditEntry : undefined;
  const handleCancelEditEntry = useCallback(() => {
    setEditingEntryId(null);
  }, []);

  const submitInlineEdit = useCallback(async (entryId: string, rawDraft: string) => {
    const nextText = rawDraft.trim();
    if (!nextText) return;
    const started = await editUserEntryAndRerun?.(entryId, nextText);
    if (started !== false) {
      setEditingEntryId((cur) => (cur === entryId ? null : cur));
    }
  }, [editUserEntryAndRerun]);

  const handleUserRetryEntry = useCallback(
    (entryId: string, content: string) => {
      void editUserEntryAndRerun?.(entryId, content);
    },
    [editUserEntryAndRerun],
  );
  const stableUserRetryEntry = editUserEntryAndRerun ? handleUserRetryEntry : undefined;

  const handleAssistantRegenerateEntry = useCallback(
    (entryId: string) => {
      void regenerateFromEntry?.(entryId);
    },
    [regenerateFromEntry],
  );
  const stableAssistantRegenerateEntry = regenerateFromEntry ? handleAssistantRegenerateEntry : undefined;

  const handleAssistantRegenerateWithModel = useCallback(
    (entryId: string, modelId: string) => {
      void regenerateFromEntry?.(entryId, { modelId });
    },
    [regenerateFromEntry],
  );
  const stableAssistantRegenerateWithModel = regenerateFromEntry ? handleAssistantRegenerateWithModel : undefined;

  const handleRetryLastTurn = useCallback(() => {
    void retryLastTurn?.();
  }, [retryLastTurn]);
  const stableRetryLastTurn = retryLastTurn ? handleRetryLastTurn : undefined;

  const { retryCompareTarget, abortCompareTarget, abortCompareGroup } = store;
  const handlePromoteCompareEntry = useCallback(
    (entryId: string) => {
      if (!sessionId || !switchSessionBranchLeaf) return;
      const sib = siblingBranches.get(entryId);
      const targetLeafId = sib?.siblings.find((s) => s.entryId === entryId)?.leafId ?? entryId;
      void switchSessionBranchLeaf(sessionId, targetLeafId);
    },
    [sessionId, siblingBranches, switchSessionBranchLeaf],
  );
  const handleRetryCompareTarget = useCallback(
    (modelId: string, userEntryId: string, compareGroupId?: string) => {
      if (!sessionId || !retryCompareTarget) return;
      void retryCompareTarget({ sessionId, userEntryId, modelId, compareGroupId });
    },
    [sessionId, retryCompareTarget],
  );
  const handleStopCompareTarget = useCallback(
    (runId: string) => {
      void abortCompareTarget?.(runId);
    },
    [abortCompareTarget],
  );
  const stableStopCompareTarget = abortCompareTarget ? handleStopCompareTarget : undefined;
  const handleStopCompareAll = useCallback(
    (compareGroupId: string) => {
      void abortCompareGroup?.(compareGroupId);
    },
    [abortCompareGroup],
  );
  const stableStopCompareAll = abortCompareGroup ? handleStopCompareAll : undefined;

  if (!session) return null;

  const renderTurnTail = () => (
    <>
      {!liveRun && activeTodos.length > 0 ? (
        <LiveTurnProgress items={[]} eventPlanSteps={mapTodosToPlanSteps(activeTodos)} isTurnExecuting={false} />
      ) : null}
      {magpiePlugin && magpieRouteAvailable && !liveRun && (sessionRoute?.provider || sessionRoute?.account || magpiePlugin.config.pinnedAccount) ? (
        <div style={{ display: 'flex', justifyContent: 'flex-start', paddingTop: 2 }}>
          <button
            type="button" className="mp-header-pill tabular" style={{ maxWidth: '100%', height: 28, fontSize: 11.5 }}
            onClick={() => magpiePlugin.setSheetOpen(true)} title="查看 Magpie 实时路由与配额"
          >
            <span>Magpie 路由：</span>
            <span className="mp-header-pill-text mono">
              {[sessionRoute?.provider, sessionRoute?.account || (magpiePlugin.config.pinnedAccount ? `pin:${magpiePlugin.config.pinnedAccount}` : ''), sessionRoute?.model].filter(Boolean).join(' · ')}
            </span>
            {sessionRoute?.sticky ? <span className="pill pill-ok" style={{ fontSize: 10, padding: '0 5px' }}>粘滞</span> : null}
          </button>
        </div>
      ) : null}
      {liveRun ? (
        <LiveStreamingTurn
          sessionId={session.sessionId} liveRun={liveRun} showReasoning={showReasoning}
          showToolActivity={effectiveShowToolActivity} findQuery={findQuery} onStreamingFrame={viewportStage.notifyStreamingFrame}
        />
      ) : null}
      {liveCompareRun ? (
        <MultiModelCompareGroup
          mode="live"
          liveRun={liveCompareRun}
          activeEntryId={session.activeLeafId}
          modelById={modelById}
          isMobile={isMobile}
          showReasoning={showReasoning}
          findQuery={findQuery}
          onPromoteEntry={handlePromoteCompareEntry}
          onStopTarget={stableStopCompareTarget}
          onStopAll={stableStopCompareAll}
          onRetryTarget={handleRetryCompareTarget}
          onStreamingFrame={viewportStage.notifyStreamingFrame}
          onKeepAnchorPosition={viewportStage.keepAnchorPosition}
        />
      ) : null}
    </>
  );

  const renderHiddenToolNotice = (notice: TimelineFindHiddenTargetNotice) => (
    <div className="timeline-find-notice" role="status">
      <span>{notice.message}</span>
      <button
        type="button"
        className="btn btn-compact timeline-find-notice-btn"
        onClick={notice.onAction}
      >
        {notice.actionLabel}
      </button>
      {notice.onDismiss ? (
        <button
          type="button"
          className="remote-search-clear"
          aria-label={notice.dismissLabel ?? (locale === 'en' ? 'Dismiss' : '关闭')}
          onClick={notice.onDismiss}
        >
          <IconClose size={12} />
        </button>
      ) : null}
    </div>
  );

  const ssrFindFallback = ssrFindSummary ? (
    <div className="chat-find-bar-slot">
      <div className="chat-find-bar" role="search" aria-label={t.findInChat}>
        <span className="pill tabular timeline-find-count" aria-hidden="true">
          {ssrFindSummary.total > 0 ? `1 / ${ssrFindSummary.total}` : '0 / 0'}
        </span>
        <button type="button" disabled={ssrFindSummary.total === 0} aria-label={locale === 'en' ? 'Previous match' : '上一个匹配'} />
        <button type="button" disabled={ssrFindSummary.total === 0} aria-label={locale === 'en' ? 'Next match' : '下一个匹配'} />
      </div>
      {localHiddenToolNotice ? renderHiddenToolNotice(localHiddenToolNotice) : null}
    </div>
  ) : localHiddenToolNotice ? (
    <div className="timeline-find-bar-slot">
      {renderHiddenToolNotice(localHiddenToolNotice)}
    </div>
  ) : null;

  return (
    <>
      {store.findInChatOpen ? (
        <Suspense fallback={ssrFindFallback}>
          <LazyTimelineFindController
            visibleBlocks={visibleBlocks}
            optionsKey={windowPrefKey}
            showReasoning={showReasoning}
            storeFindQuery={store.findInChatQuery}
            sessionId={sessionId}
            locale={locale}
            findLabel={t.findInChat}
            clearLabel={locale === 'en' ? 'Clear search' : '清空搜索'}
            closeLabel={locale === 'en' ? 'Done' : '完成'}
            timelineRef={timelineRef}
            hiddenEarlierCount={hiddenEarlierCount}
            getScrollContainer={getScrollContainer}
            jumpToMessage={viewportStage.jumpToMessage}
            keepAnchorPosition={viewportStage.keepAnchorPosition}
            notifyStreamingFrame={viewportStage.notifyStreamingFrame}
            onExpandHistoryForMatch={expandHistoryForMatch}
            onFindStateChange={setFindState}
            hasMoreOlder={Boolean(store.activeSessionPagination?.hasMoreOlder)}
            unloadedOlderCount={unloadedOlderCount}
            loadingOlderHistory={loadingOlder}
            olderHistoryError={olderHistoryError}
            onLoadFullHistory={loadFullHistory ? handleLoadFullHistory : undefined}
            onClose={closeFindInChat}
            hiddenTargetNotice={localHiddenToolNotice}
          />
        </Suspense>
      ) : localHiddenToolNotice ? (
        <div className="timeline-find-bar-slot">
          {renderHiddenToolNotice(localHiddenToolNotice)}
        </div>
      ) : null}
      <div ref={timelineRef} className="remote-timeline" tabIndex={-1} aria-label="Timeline">
        <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">{announcedFindStatus}</div>
        {!entries.length && !liveRun && store.sessionHistory === 'loading' ? (
          <div className="ah-rendering-stage" role="status" aria-busy="true">
            <span className="osmat-text-shimmer is-inline">{locale === 'en' ? 'Loading conversation…' : '正在加载对话…'}</span>
          </div>
        ) : null}
        {!liveRun && store.sessionHistory === 'failed' ? (
          <div className="ah-rendering-stage" role="alert">
            <span>{locale === 'en' ? 'Could not load the conversation.' : '对话加载失败'}</span>
            <button type="button" className="btn btn-subtle" onClick={() => store.selectSession(sessionId)}>
              {locale === 'en' ? 'Retry' : '重新加载'}
            </button>
          </div>
        ) : null}

        {hiddenEarlierCount > 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8, padding: '4px 0 8px' }}>
            {expandClicks >= 2 || hiddenEarlierCount <= INITIAL_WINDOW_BLOCKS ? (
              <button type="button" className="btn btn-compact" onClick={() => expandHistory(0)}>
                {locale === 'en' ? `Expand all (${hiddenEarlierCount})` : `全部展开 (${hiddenEarlierCount})`}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-compact"
                  onClick={() => expandHistory(hiddenEarlierCount - INITIAL_WINDOW_BLOCKS)}
                >
                  {locale === 'en' ? `Load ${Math.min(INITIAL_WINDOW_BLOCKS, hiddenEarlierCount)} earlier messages (${hiddenEarlierCount} hidden)` : `展开更早 ${Math.min(INITIAL_WINDOW_BLOCKS, hiddenEarlierCount)} 条消息（已折叠 ${hiddenEarlierCount} 条）`}
                </button>
                <button type="button" className="btn btn-compact" onClick={() => expandHistory(0)}>
                  {locale === 'en' ? 'Expand all' : '全部展开'}
                </button>
              </>
            )}
          </div>
        ) : hasMoreOlder ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 8, padding: '4px 0 8px' }}>
            {olderHistoryError ? (
              <span className="timeline-find-history-status is-error" role="alert">
                {locale === 'en' ? 'Could not load earlier messages.' : '更早消息加载失败'}
              </span>
            ) : null}
            <button
              type="button"
              className="btn btn-compact"
              disabled={loadingOlder}
              aria-busy={loadingOlder ? 'true' : undefined}
              onClick={() => { void handleLoadOlderHistory(); }}
            >
              {loadingOlder
                ? (locale === 'en' ? 'Loading earlier messages…' : '正在加载更早消息…')
                : olderHistoryError
                  ? (locale === 'en' ? 'Retry loading earlier messages' : '重试加载更早消息')
                  : (locale === 'en' ? 'Load earlier messages' : '加载更早消息')}
            </button>
          </div>
        ) : null}

        <OsmatHistoricalTurns
          turns={turns}
          deferredHeights={deferredHeights}
          sessionModelId={session.modelId}
          models={store.models}
          modelById={modelById}
          siblingBranches={siblingBranches}
          compareSiblingMap={compareSiblingMap}
          onPromoteCompareEntry={handlePromoteCompareEntry}
          onRetryCompareTarget={retryCompareTarget ? handleRetryCompareTarget : undefined}
          onKeepAnchorPosition={viewportStage.keepAnchorPosition}
          onStreamingFrame={viewportStage.notifyStreamingFrame}
          isStreamingSession={isStreamingSession}
          isAnySessionStreaming={isAnySessionStreaming}
          isMobile={isMobile}
          showReasoning={showReasoning}
          showToolActivity={effectiveShowToolActivity}
          mergeAdjacentTools={mergeAdjacentTools}
          showTimestamps={showTimestamps}
          showSuggestedReplies={showSuggestedReplies && !hasModelSuggestion}
          lastAssistantEntryId={lastAssistantEntryId}
          activeJumpTarget={activeJumpTarget}
          findQuery={findQuery}
          matchingBlockIds={matchingBlockIds}
          activeFindMatch={activeFindMatch}
          revealToken={revealToken}
          editingEntryId={editingEntryId}
          editingDraft={editingDraft}
          onEditingDraftChange={setEditingDraft}
          onCancelEditEntry={handleCancelEditEntry}
          onSubmitInlineEdit={submitInlineEdit}
          onAddQuote={store.addQuote}
          onSendPrompt={store.sendPrompt}
          onClearSearchJumpTarget={store.clearSearchJumpTarget}
          onOpenModelSettings={onOpenModelSettings}
          onSwitchBranch={stableSwitchBranch}
          onBranchEntry={stableBranchEntry}
          onRestoreEntry={stableRestoreEntry}
          onStartEditEntry={stableStartEditEntry}
          onUserRetryEntry={stableUserRetryEntry}
          onAssistantRegenerateEntry={stableAssistantRegenerateEntry}
          onAssistantRegenerateWithModel={stableAssistantRegenerateWithModel}
          onRetryLastTurn={stableRetryLastTurn}
        />
        {renderTurnTail()}
      </div>

      {viewportStage.showScrollToBottom && entries.length > 0 ? (
        <JumpToLatest isEn={locale === 'en'} running={isStreamingSession} onClick={viewportStage.scrollToBottom} />
      ) : null}

      {sessionId && restoreTarget ? (
        <TurnRestoreDialog
          open
          sessionId={sessionId}
          turnId={restoreTarget.entryId}
          turnLabel={restoreTarget.label}
          isStreaming={isAnySessionStreaming}
          store={store}
          onClose={() => setRestoreTarget(null)}
        />
      ) : null}
    </>
  );
});
