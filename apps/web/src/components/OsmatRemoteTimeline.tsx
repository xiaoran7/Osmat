/**
 * Osmat v2.4.0 — Hermes-Twin + AgentHub Timeline (`OsmatRemoteTimeline.tsx`).
 * Respects `OsmatChatUiPrefs` (`showReasoning`, `showToolActivity`, `showTimestamps`, `suggestedReplies`)
 * and full `zh` / `en` bilingual chrome.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MagpieSessionRouteResponse } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildSiblingBranchIndex, getSessionActiveBranchEntries } from '../state/productSessionTree';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';
import { labelDagCategory, labelDagStatus } from '../utils/copyLabels';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { IconChevronRight, IconClose } from './Icons';
import { LiveTurnProgress, TurnDuration } from './LiveTurnProgress';
import { MarkdownView } from './MarkdownView';
import { RemoteMessageImages } from './RemoteMessageImages';
import { JumpToLatest } from './TimelineMessageActions';
import {
  buildContextualFollowups,
  buildTimelineBlocks,
  formatEntryTime,
  highlightMatch,
  LiveStreamingTurn,
  mapTodosToPlanSteps,
  MessageActionRow,
  ThinkingBlock,
  ToolGroupCard,
  type TimelineBlock,
} from './TimelineToolGroupCard';

const INITIAL_WINDOW_BLOCKS = 48;

export const OsmatRemoteTimeline = memo(function OsmatRemoteTimeline({
  store,
  magpiePlugin,
  dovetPlugin: _dovetPlugin,
  isMobile,
  chatPrefs,
  jumpSlot,
}: {
  store: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  jumpSlot?: HTMLDivElement | null;
}) {
  const { locale, t } = useI18n();
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [sessionRoute, setSessionRoute] = useState<MagpieSessionRouteResponse | null>(null);
  const [windowLimit, setWindowLimit] = useState<number>(INITIAL_WINDOW_BLOCKS);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;
  const showTimestamps = Boolean(chatPrefs?.showTimestamps);
  const showSuggestedReplies = Boolean(chatPrefs?.suggestedReplies);

  const session = store.activeSession;
  const sessionId = session?.sessionId ?? '';
  const allEntries = session?.entries ?? [];
  const siblingBranches = useMemo(() => buildSiblingBranchIndex(allEntries), [allEntries]);
  const entries = useMemo(
    () => getSessionActiveBranchEntries(allEntries, session?.activeLeafId),
    [allEntries, session?.activeLeafId],
  );
  const liveRun = session && store.streamingRun?.sessionId === session.sessionId ? store.streamingRun : null;
  const isStreamingSession = liveRun !== null;
  const activeTodos = liveRun && liveRun.todos.length > 0 ? liveRun.todos : (session?.todos ?? []);

  useEffect(() => {
    setWindowLimit(INITIAL_WINDOW_BLOCKS);
    setExpandClicks(0);
    setEditingEntryId(null);
    setEditingDraft('');
  }, [sessionId]);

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
  const blocks = useMemo(
    () => buildTimelineBlocks(entries, isStreamingSession, mergeAdjacentTools),
    [entries, isStreamingSession, mergeAdjacentTools],
  );
  const modelById = useMemo(() => new Map(store.models.map((m) => [m.id, m])), [store.models]);
  const findQuery = store.findInChatOpen ? store.findInChatQuery.trim() : '';
  const visibleBlocks = useMemo(() => {
    const filteredByPref: TimelineBlock[] = blocks.flatMap((b): TimelineBlock[] => {
      if (b.kind !== 'tool_group') return [b];
      const nextItems = showToolActivity ? b.items : [];
      const nextThinking = showReasoning ? (b.thinkingSegments ?? []) : [];
      if (nextItems.length === 0 && nextThinking.length === 0) return [];
      return [{ ...b, items: nextItems, thinkingSegments: nextThinking }];
    });
    if (!findQuery) return filteredByPref;
    const q = findQuery.toLowerCase();
    return filteredByPref.filter((b) =>
      b.kind === 'tool_group'
        ? b.items.some((i) => `${i.toolName} ${i.argSummary} ${i.outputText}`.toLowerCase().includes(q)) ||
          (b.thinkingSegments ?? []).some((seg) => seg.toLowerCase().includes(q))
        : `${b.entry.content ?? ''} ${showReasoning ? (b.entry.thinking ?? '') : ''} ${b.entry.title ?? ''}`.toLowerCase().includes(q),
    );
  }, [blocks, findQuery, showReasoning, showToolActivity]);

  const lastAssistantEntryId = useMemo(() => {
    for (let i = visibleBlocks.length - 1; i >= 0; i -= 1) {
      const b = visibleBlocks[i];
      if (b && b.kind === 'entry' && b.entry.kind === 'assistant') return b.entry.id;
    }
    return '';
  }, [visibleBlocks]);

  const hiddenEarlierCount = findQuery ? 0 : Math.max(0, visibleBlocks.length - windowLimit);
  const { turns, latestUserTurnIndex } = useMemo(
    () => groupVisibleIntoTurns(visibleBlocks, hiddenEarlierCount, (block) => block.kind === 'entry' && block.entry.kind === 'user'),
    [visibleBlocks, hiddenEarlierCount],
  );

  const sessionScopeKey = session ? `local:${session.sessionId}` : '';

  const getScrollContainer = useCallback((): HTMLElement | null => {
    const el = timelineRef.current;
    if (!el) return null;
    return (el.closest('.remote-scroll-area') as HTMLElement | null) ?? el.parentElement ?? el;
  }, []);

  const contentVersion = entries.length * 1000 + activeTodos.length * 10 + (isStreamingSession ? 1 : 0);

  const viewportStage = useOsmatChatViewportStage({
    getScrollHost: getScrollContainer,
    sessionScopeKey,
    isMobile,
    hasItems: turns.length > 0 || isStreamingSession,
    isLoading: store.sessionHistory === 'loading' && !entries.length,
    isStreaming: isStreamingSession,
    isSearchActive: Boolean(findQuery),
    contentVersion,
    latestUserTurnIndex,
    promptSelector: '.remote-message.user',
    autoAnchorOnNewUserTurn: true,
  });

  useEffect(() => {
    const host = getScrollContainer();
    if (!host) return;
    const onScroll = () => viewportStage.handleHostScroll(host);
    host.addEventListener('scroll', onScroll, { passive: true });
    return () => host.removeEventListener('scroll', onScroll);
  }, [getScrollContainer, sessionScopeKey, viewportStage.handleHostScroll]);

  if (!session) return null;

  const renderBlock = (block: TimelineBlock, isSettledTurn: boolean, durationMs?: number) => {
    if (block.kind === 'tool_group') {
      return (
        <ToolGroupCard
          key={block.id}
          items={block.items}
          thinkingSegments={block.thinkingSegments}
          showReasoning={showReasoning}
          showToolActivity={showToolActivity}
          settled={isSettledTurn}
          onQuote={store.addQuote}
        />
      );
    }
    const entry = block.entry;
    const timeText = showTimestamps ? formatEntryTime(entry.timestamp) : '';

    if (entry.kind === 'user') {
      const text = entry.content ?? '';
      const isEditing = editingEntryId === entry.id;
      const images = entry.images ?? [];
      const wireImages = images.length > 0
        ? images.map((img) => ({ media_type: img.mediaType, data: img.dataBase64, name: img.name }))
        : undefined;
      return (
        <div key={entry.id} className={`remote-user-row${isSettledTurn ? ' is-settled-turn' : ''}`}>
          {wireImages ? (
            <div className="user-msg-media-row">
              <RemoteMessageImages images={wireImages} align="user" isEn={locale === 'en'} />
            </div>
          ) : null}
          {isEditing || Boolean(text.trim()) ? (
            <article className={`remote-message user${isSettledTurn ? ' is-settled-turn' : ''}`}>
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
                      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isStreamingSession && editingDraft.trim()) {
                        e.preventDefault();
                        const nextText = editingDraft.trim();
                        setEditingEntryId(null);
                        void store.editUserEntryAndRerun?.(entry.id, nextText);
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
                      disabled={isStreamingSession || !editingDraft.trim()}
                      onClick={() => {
                        const nextText = editingDraft.trim();
                        setEditingEntryId(null);
                        if (nextText) void store.editUserEntryAndRerun?.(entry.id, nextText);
                      }}
                    >
                      {locale === 'en' ? 'Save & Resend' : '保存并重发'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="remote-message-body" style={{ whiteSpace: 'pre-wrap' }}>{highlightMatch(text, findQuery)}</div>
              )}
            </article>
          ) : null}
          {!isEditing ? (
            <MessageActionRow
              content={text}
              quoteLabel={locale === 'en' ? 'User' : '用户消息'}
              entryId={entry.id}
              align="end"
              compact={isMobile || siblingBranches.has(entry.id)}
              timestampLabel={formatEntryTime(entry.timestamp)}
              retryDisabled={isStreamingSession}
              branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
              onSwitchBranch={store.switchSessionBranchLeaf ? (leafId) => void store.switchSessionBranchLeaf?.(session.sessionId, leafId) : undefined}
              onRetry={store.editUserEntryAndRerun && text.trim() ? () => void store.editUserEntryAndRerun?.(entry.id, text) : undefined}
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
        <details key={entry.id} className="compaction-checkpoint">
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
    const isSettledOffscreenCandidate = isSettledTurn && !isLatestAssistant;

    const showInlineThinking = showReasoning && !block.omitThinking && Boolean(entry.thinking?.trim());
    if (!bodyText.trim() && !showInlineThinking && !(entry.dagSnapshot && entry.dagSnapshot.length > 0)) {
      return null;
    }

    return (
      <article key={entry.id} className={`remote-message assistant${isSettledOffscreenCandidate ? ' is-settled-turn' : ''}`}>
        {timeText ? (
          <div className="remote-turn-tag">{modelName} · {timeText}</div>
        ) : null}
        <div className="remote-message-body">
          {showInlineThinking && entry.thinking ? (
            <ThinkingBlock title={locale === 'en' ? 'Reasoning' : '思考过程'} text={entry.thinking} />
          ) : null}
          {bodyText.trim() ? <MarkdownView content={bodyText} findQuery={findQuery} keyPrefix={entry.id} /> : null}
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
          <footer className="message-footer">
            <MessageActionRow
              content={bodyText}
              quoteLabel={modelName}
              entryId={entry.id}
              timestampLabel={formatEntryTime(entry.timestamp)}
              modelLabel={modelName}
              retryDisabled={isStreamingSession}
              branchSiblingInfo={siblingBranches.get(entry.id) ?? null}
              onSwitchBranch={store.switchSessionBranchLeaf ? (leafId) => void store.switchSessionBranchLeaf?.(session.sessionId, leafId) : undefined}
              onRetry={
                store.regenerateFromEntry
                  ? () => void store.regenerateFromEntry?.(entry.id)
                  : isLatestAssistant && store.retryLastTurn
                    ? () => void store.retryLastTurn?.()
                    : undefined
              }
            />
            {durationMs !== undefined ? <TurnDuration durationMs={durationMs} isEn={locale === 'en'} /> : null}
          </footer>
          {showSuggestedReplies && isLatestAssistant && !findQuery ? (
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
      <div ref={timelineRef} className="remote-timeline" aria-label="Timeline">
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
        {store.findInChatOpen ? (
          <div className="timeline-find-bar" role="search" aria-label={t.findInChat}>
            <input
              type="search" autoFocus placeholder={locale === 'en' ? 'Find in conversation…' : '在当前对话中搜索关键词…'} aria-label={t.findInChat}
              value={store.findInChatQuery} onChange={(e) => store.setFindInChatQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); store.setFindInChatOpen(false); store.setFindInChatQuery(''); } }}
            />
            {findQuery ? <span className="pill tabular">{visibleBlocks.length}</span> : null}
            {store.findInChatQuery ? <button type="button" className="remote-search-clear" aria-label={t.cancelBtn} onClick={() => store.setFindInChatQuery('')}><IconClose size={12} /></button> : null}
            <button type="button" className="btn btn-compact" style={{ minHeight: 28, padding: '0 9px' }} onClick={() => { store.setFindInChatOpen(false); store.setFindInChatQuery(''); }}>{t.closeMenu}</button>
          </div>
        ) : null}

        {findQuery && visibleBlocks.length === 0 ? (
          <div className="remote-notice">
            <span>{locale === 'en' ? `No matches for "${findQuery}"` : `未在当前对话中找到与 "${findQuery}" 匹配的内容`}</span>
            <button type="button" onClick={() => store.setFindInChatQuery('')}>{t.cancelBtn}</button>
          </div>
        ) : null}

        {hiddenEarlierCount > 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8, padding: '4px 0 8px' }}>
            {expandClicks >= 2 || hiddenEarlierCount <= INITIAL_WINDOW_BLOCKS ? (
              <button type="button" className="btn btn-compact" onClick={() => setWindowLimit(visibleBlocks.length)}>
                {locale === 'en' ? `Expand all (${hiddenEarlierCount})` : `全部展开 (${hiddenEarlierCount})`}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-compact"
                  onClick={() => {
                    setWindowLimit((n) => n + INITIAL_WINDOW_BLOCKS);
                    setExpandClicks((c) => c + 1);
                  }}
                >
                  {locale === 'en' ? `Load ${Math.min(INITIAL_WINDOW_BLOCKS, hiddenEarlierCount)} earlier messages (${hiddenEarlierCount} hidden)` : `展开更早 ${Math.min(INITIAL_WINDOW_BLOCKS, hiddenEarlierCount)} 条消息（已折叠 ${hiddenEarlierCount} 条）`}
                </button>
                <button type="button" className="btn btn-compact" onClick={() => setWindowLimit(visibleBlocks.length)}>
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
          const isSettledTurn = turns.length > 3 && turnIdx < turns.length - 2;
          const isStageActive =
            !findQuery && turn.isUserTurn &&
            viewportStage.activeStageTurnIndex !== null &&
            turn.turnIndex === viewportStage.activeStageTurnIndex;
          return (
            <div key={turn.key} className={`osmat-turn-group${isStageActive ? ' is-stage-active' : ''}`} data-turn-index={turn.turnIndex}>
              {turn.items.map((block) => renderBlock(block, isSettledTurn, block === answer ? durationMs : undefined))}
              {isLastTurn ? renderTurnTail() : null}
            </div>
          );
        })}
        {turns.length === 0 ? renderTurnTail() : null}
      </div>

      {turns.length > 0 || isStreamingSession ? (
        <div className={`chat-bottom-cushion${viewportStage.useInitialScrollTarget ? ' is-initial-scroll-target' : ''}`} aria-hidden="true" />
      ) : null}

      {jumpSlot && viewportStage.showScrollToBottom && entries.length > 0 ? createPortal(
        <JumpToLatest isEn={locale === 'en'} running={isStreamingSession} onClick={viewportStage.scrollToBottom} />,
        jumpSlot,
      ) : null}
    </>
  );
});
