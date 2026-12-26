/**
 * Osmat v2.4.0 — Hermes-Twin + AgentHub Timeline (`OsmatRemoteTimeline.tsx`).
 * Respects `OsmatChatUiPrefs` (`showReasoning`, `showToolActivity`, `showTimestamps`, `suggestedReplies`)
 * and full `zh` / `en` bilingual chrome.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { classifyRunError, isModelSettingsRecoverableError, type MagpieSessionRouteResponse } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildSiblingBranchIndex, getSessionActiveBranchEntries, type BranchSiblingInfo } from '../state/productSessionTree';
import { isMissingModelErrorText } from '../state/productRunStreamProcessor';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';
import { readHistoryStart } from '../utils/experienceContinuity';
import { labelDagCategory, labelDagStatus } from '../utils/copyLabels';
import { buildTimelineFindIndex, stepFindMatchIndex } from '../utils/timelineFindIndex';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { IconAlertFence, IconChevronRight, IconRefresh, IconSliders } from './Icons';
import { LiveTurnProgress, TurnDuration } from './LiveTurnProgress';
import { MarkdownView } from './MarkdownView';
import { RemoteMessageImages } from './RemoteMessageImages';
import { formatFindStatusAnnouncement, SearchHitBadge, TimelineFindBar, useActiveFindMark } from './TimelineFindBar';
import { JumpToLatest } from './TimelineMessageActions';
import {
  buildContextualFollowups,
  buildTimelineBlocks,
  formatEntryTime,
  highlightMatch,
  isAssistantEntryVisible,
  LiveStreamingTurn,
  mapTodosToPlanSteps,
  MessageActionRow,
  ThinkingBlock,
  ToolGroupCard,
  type MergedToolItem,
  type TimelineBlock,
  type ToolGroupRevealTarget,
} from './TimelineToolGroupCard';

const INITIAL_WINDOW_BLOCKS = 48;
const EMPTY_TOOL_ITEMS: MergedToolItem[] = [];
const EMPTY_THINKING_SEGMENTS: string[] = [];

export { SearchHitBadge } from './TimelineFindBar';

export const OsmatRemoteTimeline = memo(function OsmatRemoteTimeline({
  store,
  magpiePlugin,
  dovetPlugin: _dovetPlugin,
  isMobile,
  chatPrefs,
  onOpenModelSettings,
}: {
  store: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  onOpenModelSettings?: () => void;
}) {
  const { locale, t } = useI18n();
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [sessionRoute, setSessionRoute] = useState<MagpieSessionRouteResponse | null>(null);
  const [windowLimit, setWindowLimit] = useState<number>(INITIAL_WINDOW_BLOCKS);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [localFindQuery, setLocalFindQuery] = useState<string>(() => store.findInChatQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState<string>(() => (store.findInChatOpen ? store.findInChatQuery.trim() : ''));
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [revealToken, setRevealToken] = useState<number>(0);
  const lastStoreFindQueryRef = useRef(store.findInChatQuery);
  const wasFindOpenRef = useRef(store.findInChatOpen);
  useEffect(() => {
    if (lastStoreFindQueryRef.current !== store.findInChatQuery) {
      lastStoreFindQueryRef.current = store.findInChatQuery;
      setLocalFindQuery(store.findInChatQuery);
      setDebouncedFindQuery(store.findInChatOpen ? store.findInChatQuery.trim() : '');
    }
  }, [store.findInChatOpen, store.findInChatQuery]);
  useEffect(() => {
    if (wasFindOpenRef.current && !store.findInChatOpen) {
      setLocalFindQuery('');
      setDebouncedFindQuery('');
      setActiveMatchIndex(0);
      setRevealToken(0);
    }
    wasFindOpenRef.current = store.findInChatOpen;
  }, [store.findInChatOpen]);

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;
  const showTimestamps = Boolean(chatPrefs?.showTimestamps);
  const showSuggestedReplies = Boolean(chatPrefs?.suggestedReplies);

  const session = store.activeSession;
  const sessionId = session?.sessionId ?? '';
  const allEntries = session?.entries ?? [];
  const prevSiblingBranchesRef = useRef<Map<string, BranchSiblingInfo>>(new Map());
  const siblingBranches = useMemo(() => {
    const next = buildSiblingBranchIndex(allEntries, prevSiblingBranchesRef.current);
    prevSiblingBranchesRef.current = next;
    return next;
  }, [allEntries]);
  const entries = useMemo(
    () => getSessionActiveBranchEntries(allEntries, session?.activeLeafId),
    [allEntries, session?.activeLeafId],
  );
  const liveRun = session && store.streamingRun?.sessionId === session.sessionId ? store.streamingRun : null;
  const isStreamingSession = liveRun !== null;
  const isAnySessionStreaming = store.streamingRun !== null;
  const activeTodos = liveRun && liveRun.todos.length > 0 ? liveRun.todos : (session?.todos ?? []);

  const magpieEnabled = Boolean(magpiePlugin?.config.enabled);
  const fetchMagpieRoute = magpiePlugin?.fetchSessionRoute;
  useEffect(() => {
    if (!magpieEnabled || !fetchMagpieRoute || !sessionId || isStreamingSession || entries.length === 0) {
      if (!magpieEnabled) setSessionRoute(null);
      return;
    }
    let cancelled = false;
    void fetchMagpieRoute(sessionId).then((r) => {
      if (!cancelled) setSessionRoute(r);
    });
    return () => { cancelled = true; };
  }, [magpieEnabled, fetchMagpieRoute, sessionId, isStreamingSession, entries.length]);

  // Use boolean `isStreamingSession` instead of `liveRun` object so historical timeline never rebuilds per SSE token!
  const prevBlocksRef = useRef<TimelineBlock[]>([]);
  const blocks = useMemo(() => {
    const next = buildTimelineBlocks(entries, isStreamingSession, mergeAdjacentTools, prevBlocksRef.current);
    prevBlocksRef.current = next;
    return next;
  }, [entries, isStreamingSession, mergeAdjacentTools]);
  const modelById = useMemo(() => new Map(store.models.map((m) => [m.id, m])), [store.models]);
  const rawFindQuery = store.findInChatOpen ? localFindQuery.trim() : '';
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);
  const findQuery = store.findInChatOpen ? debouncedFindQuery : '';
  const visibleBlocks = useMemo(() => {
    return blocks.flatMap((b): TimelineBlock[] => {
      if (b.kind !== 'tool_group') return [b];
      const nextItems = showToolActivity || b.items.length === 0 ? b.items : EMPTY_TOOL_ITEMS;
      const nextThinking = showReasoning || !b.thinkingSegments || b.thinkingSegments.length === 0
        ? b.thinkingSegments
        : EMPTY_THINKING_SEGMENTS;
      const hasThinking = Boolean(nextThinking && nextThinking.length > 0);
      if (nextItems.length === 0 && !hasThinking) return [];
      if (nextItems === b.items && nextThinking === b.thinkingSegments) return [b];
      return [{ ...b, items: nextItems, thinkingSegments: nextThinking }];
    });
  }, [blocks, showReasoning, showToolActivity]);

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

  const lastAssistantEntryId = useMemo(() => {
    for (let i = visibleBlocks.length - 1; i >= 0; i -= 1) {
      const b = visibleBlocks[i];
      if (b && b.kind === 'entry' && b.entry.kind === 'assistant') return b.entry.id;
    }
    return '';
  }, [visibleBlocks]);

  const sessionScopeKey = session ? `local:${session.sessionId}` : '';
  const activeJumpTarget = store.searchJumpTarget?.sessionId === sessionId ? store.searchJumpTarget : null;
  // While reading, keep the first rendered block fixed as new turns arrive.
  const hiddenEarlierCount = activeJumpTarget ? 0 : Math.min(
    readHistoryStart(sessionScopeKey) ?? visibleBlocks.length,
    Math.max(0, visibleBlocks.length - windowLimit),
  );
  const { turns } = useMemo(
    () => groupVisibleIntoTurns(visibleBlocks, hiddenEarlierCount, (block) => block.kind === 'entry' && block.entry.kind === 'user'),
    [visibleBlocks, hiddenEarlierCount],
  );

  const getScrollContainer = useCallback((): HTMLElement | null => {
    const el = timelineRef.current;
    if (!el) return null;
    return (el.closest('.remote-scroll-area') as HTMLElement | null) ?? el.parentElement ?? el;
  }, []);

  const contentVersion = `${entries.length}:${activeTodos.length}:${isStreamingSession ? 1 : 0}:${session?.activeLeafId ?? ''}`;

  const viewportStage = useOsmatChatViewportStage({
    getScrollHost: getScrollContainer,
    sessionScopeKey,
    hasItems: turns.length > 0 || isStreamingSession,
    isLoading: store.sessionHistory === 'loading' && !entries.length,
    contentVersion,
    submission: liveRun?.submittedEntryId,
    historyStart: hiddenEarlierCount,
  });

  useEffect(() => {
    if (!activeJumpTarget) return;
    setWindowLimit((prev) => (prev < visibleBlocks.length ? visibleBlocks.length : prev));
  }, [activeJumpTarget, visibleBlocks.length]);

  useEffect(() => {
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    const targetStart = Math.max(0, activeFindMatch.blockIndex - 2);
    viewportStage.keepHistoryPosition(targetStart);
    setWindowLimit(visibleBlocks.length - targetStart);
  }, [activeFindMatch, hiddenEarlierCount, visibleBlocks.length, viewportStage.keepHistoryPosition]);

  useActiveFindMark({
    timelineRef,
    activeFindMatch,
    findQuery,
    hiddenEarlierCount,
    revealToken,
    getScrollContainer,
    jumpToMessage: viewportStage.jumpToMessage,
    keepAnchorPosition: viewportStage.keepAnchorPosition,
    notifyStreamingFrame: viewportStage.notifyStreamingFrame,
  });

  const stepFindMatch = useCallback((delta: 1 | -1) => {
    if (findIndex.totalCount <= 0) return;
    setActiveMatchIndex((cur) => stepFindMatchIndex(cur, findIndex.totalCount, delta));
    setRevealToken((tok) => tok + 1);
  }, [findIndex.totalCount]);

  const closeFindInChat = useCallback(() => {
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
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
  }, [activeJumpTarget, entries.length, visibleBlocks.length, viewportStage.jumpToMessage]);
  const expandHistory = (start: number) => {
    viewportStage.keepHistoryPosition(start);
    setWindowLimit(visibleBlocks.length - start);
    setExpandClicks(count => count + 1);
  };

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
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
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

  const handleStartEditEntry = useCallback((entryId: string, content: string) => {
    setEditingEntryId(entryId);
    setEditingDraft(content);
  }, []);
  const stableStartEditEntry = editUserEntryAndRerun ? handleStartEditEntry : undefined;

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

  if (!session) return null;

  const renderSearchHitBadge = () => (
    <SearchHitBadge
      isEn={locale === 'en'}
      onDismiss={store.clearSearchJumpTarget}
    />
  );

  const renderBlock = (block: TimelineBlock, showActions: boolean, durationMs?: number) => {
    if (block.kind === 'tool_group') {
      const matchedToolHit = activeJumpTarget && block.items.some((i) => i.id === activeJumpTarget.entryId);
      const groupHasFindMatch = Boolean(findQuery && findIndex.matchingBlockIds.has(block.id));
      const groupRevealTarget: ToolGroupRevealTarget | undefined =
        activeFindMatch && activeFindMatch.blockId === block.id && revealToken > 0
          ? { token: revealToken, toolItemId: activeFindMatch.toolItemId, inThinking: activeFindMatch.inThinking }
          : undefined;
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
          onQuote={store.addQuote}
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
    const entryHasFindMatch = Boolean(findQuery && findIndex.matchingBlockIds.has(entry.id));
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
      const images = entry.images ?? [];
      const wireImages = images.length > 0
        ? images.map((img) => ({ media_type: img.mediaType, data: img.dataBase64, name: img.name }))
        : undefined;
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
                    onChange={(e) => setEditingDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingEntryId(null);
                      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isAnySessionStreaming && editingDraft.trim()) {
                        e.preventDefault();
                        void submitInlineEdit(entry.id, editingDraft);
                      }
                    }}
                    aria-label={locale === 'en' ? 'Edit message' : '编辑消息'}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="btn btn-compact btn-subtle" onClick={() => setEditingEntryId(null)}>
                      {t.cancelBtn}
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      disabled={isAnySessionStreaming || !editingDraft.trim()}
                      onClick={() => {
                        void submitInlineEdit(entry.id, editingDraft);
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
              onQuote={store.addQuote}
              align="end"
              compact={isMobile || siblingBranches.has(entry.id)}
              timestampLabel={formatEntryTime(entry.timestamp)}
              retryDisabled={isAnySessionStreaming}
              branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
              onSwitchBranch={stableSwitchBranch}
              onEditResend={stableStartEditEntry}
              onBranchEntry={stableBranchEntry}
              onRetryEntry={text.trim() ? stableUserRetryEntry : undefined}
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

    const modelObj = modelById.get(entry.modelId ?? session.modelId) ?? store.models[0];
    const modelName = modelObj?.displayName ?? entry.modelId ?? 'Osmat Agent';
    const bodyText = entry.content ?? '';
    const isLatestAssistant = !isStreamingSession && entry.id === lastAssistantEntryId;
    const isFailedEntry = Boolean(
      entry.isError || entry.toolStatus === 'failed' || isMissingModelErrorText(bodyText),
    );
    const resolvedErrorCode = isFailedEntry
      ? classifyRunError({ code: entry.errorCode, message: bodyText })
      : null;
    const diagnosis = resolvedErrorCode ? t.runErrorDiagnosis[resolvedErrorCode] : null;
    const inlineRetry = stableAssistantRegenerateEntry
      ? () => stableAssistantRegenerateEntry(entry.id)
      : isLatestAssistant && stableRetryLastTurn
        ? stableRetryLastTurn
        : undefined;
    const showModelSettings = Boolean(
      onOpenModelSettings && resolvedErrorCode && isModelSettingsRecoverableError(resolvedErrorCode),
    );

    const showInlineThinking = showReasoning && !block.omitThinking && Boolean(entry.thinking?.trim());
    if (!isAssistantEntryVisible(entry, { showInlineThinking, isFailedEntry })) {
      return null;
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
                onQuote={store.addQuote}
                compact={isMobile}
                timestampLabel={formatEntryTime(entry.timestamp)}
                modelLabel={modelName}
                retryDisabled={isAnySessionStreaming}
                branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
                onSwitchBranch={stableSwitchBranch}
                onBranchEntry={stableBranchEntry}
                onRetryEntry={stableAssistantRegenerateEntry}
                retryModels={store.models}
                onRetryWithModel={stableAssistantRegenerateWithModel}
                onRetry={!stableAssistantRegenerateEntry && isLatestAssistant ? stableRetryLastTurn : undefined}
              />
            ) : siblingBranches.has(entry.id) ? (
              <MessageActionRow
                content={bodyText}
                quoteLabel={modelName}
                entryId={entry.id}
                onQuote={store.addQuote}
                compact
                timestampLabel={formatEntryTime(entry.timestamp)}
                modelLabel={modelName}
                retryDisabled={isAnySessionStreaming}
                branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
                onSwitchBranch={stableSwitchBranch}
              />
            ) : null}
            {durationMs !== undefined && showActions ? <TurnDuration durationMs={durationMs} isEn={locale === 'en'} /> : null}
            {isJumpHit ? renderSearchHitBadge() : null}
          </footer>}
          {showSuggestedReplies && isLatestAssistant && !isFailedEntry && !findQuery ? (
            <div className="timeline-followup-row">
              {buildContextualFollowups(bodyText, locale, t.suggestedFollowups).map((chip) => (
                <button key={chip} type="button" className="timeline-followup-chip" onClick={() => void store.sendPrompt(chip)}>
                  {chip}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </article>
    );
  };

  const renderTurnTail = () => (
    <>
      {!liveRun && activeTodos.length > 0 ? (
        <LiveTurnProgress items={[]} eventPlanSteps={mapTodosToPlanSteps(activeTodos)} isTurnExecuting={false} />
      ) : null}
      {magpiePlugin?.config.enabled && !liveRun && (sessionRoute?.provider || sessionRoute?.account || magpiePlugin.config.pinnedAccount) ? (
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
          showToolActivity={showToolActivity} findQuery={findQuery} onStreamingFrame={viewportStage.notifyStreamingFrame}
        />
      ) : null}
    </>
  );

  return (
    <>
      {store.findInChatOpen ? (
        <TimelineFindBar
          query={localFindQuery}
          activeQuery={findQuery}
          currentIndex={clampedMatchIndex}
          totalCount={findIndex.totalCount}
          locale={locale}
          findLabel={t.findInChat}
          clearLabel={t.cancelBtn}
          closeLabel={t.closeMenu}
          onQueryChange={setLocalFindQuery}
          onStep={stepFindMatch}
          onClear={() => { setLocalFindQuery(''); setDebouncedFindQuery(''); setActiveMatchIndex(0); setRevealToken(0); }}
          onClose={closeFindInChat}
        />
      ) : null}
      <div ref={timelineRef} className="remote-timeline" aria-label="Timeline">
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
        ) : null}

        {turns.map((turn, turnIdx) => {
          const isLastTurn = turnIdx === turns.length - 1;
          const start = turn.items[0];
          const answer = turn.items.findLast(block => block.kind === 'entry' && block.entry.kind === 'assistant');
          const durationMs = !findQuery && !(isLastTurn && isStreamingSession) &&
            start?.kind === 'entry' && start.entry.kind === 'user' && answer?.kind === 'entry'
            ? Date.parse(answer.entry.timestamp) - Date.parse(start.entry.timestamp) : undefined;
          return (
            <div key={start?.kind === 'entry' ? start.entry.id : start?.id ?? turn.key} className="osmat-turn-group" data-turn-index={turn.turnIndex}>
              {turn.items.map(block => renderBlock(block, block === answer && !(isLastTurn && isStreamingSession), durationMs))}
              {isLastTurn ? renderTurnTail() : null}
            </div>
          );
        })}
        {turns.length === 0 ? renderTurnTail() : null}
      </div>

      {viewportStage.showScrollToBottom && entries.length > 0 ? (
        <JumpToLatest isEn={locale === 'en'} running={isStreamingSession} onClick={viewportStage.scrollToBottom} />
      ) : null}
    </>
  );
});
