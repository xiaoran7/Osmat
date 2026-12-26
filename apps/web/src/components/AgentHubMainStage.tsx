import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { codexDisplayItem } from '../lib/codexTranscript';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { splitThinkingContent } from '../lib/agenthubRemoteFold';
import { stabilizeLiveProgressItems } from '../lib/remoteFoldLineage';
import { buildTurnRenderBlocks, isStreamingTailAssistantBlock, type TurnRenderBlock } from '../lib/agenthubTurnBlocks';
import { useRemoteTimelineFind } from '../lib/remoteChatFind';
import { isLiveWaitingExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { AgentHubControlStrip, useSessionControl } from './AgentHubControlStrip';
import { resolveCodexControlView } from '../lib/codexControlView';
import { resolveAnchoredRemoteTurnStart } from '../lib/liveTurnProgress';
import { isUnknownOutcomeError } from '../lib/remoteCommandRetry';
import { reconnectLabel } from '../lib/remoteTurnRetry';
import {
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
  resolveRemoteAgentModelOptions,
} from '../lib/agenthubWorkspaceFormat';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { buildSessionDraftScopeKey } from '../state/useSharedDraft';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';
import { readHistoryStart } from '../utils/experienceContinuity';
import { useRemoteInterventionFocusHandoff } from '../utils/interventionFocus';
import { approvalAttemptKey, questionAttemptKey, type MergedRemoteTranscriptItem } from '../state/agentHubFsm';
import { setQuestionDraft, useQuestionDrafts } from '../state/questionDraftStore';
import { localPageUrl } from '../utils/externalLinks';
import { resolveHubApiUrl } from '../state/productApiClient';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { AgentHubActivityGroup } from './AgentHubActivityGroup';
import type { AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { AgentHubComposerDock, type ComposerDraftHandoff } from './AgentHubComposerDock';
import { AgentHubMessageCard } from './AgentHubMessageCard';
import { AgentHubSwarmPanel } from './AgentHubSwarmPanel';
import { AgentHubApprovalCard } from './AgentHubApprovalCard';
import { AgentHubQuestionCard } from './AgentHubQuestionCard';
import { IconAlertFence, IconPlay } from './Icons';
import { LiveTurnProgress } from './LiveTurnProgress';
import { RemoteLinkContext, highlightFind } from './MarkdownCodeAndBlocks';
import { RemotePageDialog } from './RemotePageDialog';
import { TimelineFindBar } from './TimelineFindBar';
import { JumpToLatest } from './TimelineMessageActions';
import { buildContextualFollowups, formatEntryTime } from './TimelineToolGroupCard';

function retryPayload(prompt?: MergedRemoteTranscriptItem): AgentHubComposerSubmitPayload | undefined {
  if (!prompt || prompt.missingImageCount || prompt.text.startsWith('[附件: ')) return;
  const text = prompt.text.trim();
  if (!text && !prompt.images?.length) return;
  return {
    prompt: text,
    attachments: prompt.images?.map((image, index) => ({
      ...image, name: image.name || `image-${index + 1}.${image.media_type.split('/')[1]}`, encoding: 'base64',
    })),
  };
}

export interface AgentHubMainStageProps {
  agentHub: AgentHubGlobalStore;
  stageVisible?: boolean;
  session: RemoteSessionInfo;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  findInChatOpen?: boolean;
  findInChatQuery?: string;
  onFindInChatOpenChange?: (open: boolean) => void;
  onFindInChatQueryChange?: (query: string) => void;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop'];
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

const INITIAL_WINDOW_TURNS = 24;
const codexDisplayCache = new WeakMap<MergedRemoteTranscriptItem, MergedRemoteTranscriptItem>();
function getCachedCodexDisplayItem(item: MergedRemoteTranscriptItem): MergedRemoteTranscriptItem {
  const hit = codexDisplayCache.get(item);
  if (hit) return hit;
  const next = codexDisplayItem(item);
  codexDisplayCache.set(item, next);
  return next;
}

export { buildTurnRenderBlocks };

export const AgentHubMainStage = memo(function AgentHubMainStage({
  agentHub,
  stageVisible,
  session,
  isMobile,
  chatPrefs,
  findInChatOpen = false,
  findInChatQuery = '',
  onFindInChatOpenChange,
  onFindInChatQueryChange,
  onOpenDesktop,
  onScroll,
}: AgentHubMainStageProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const sessionScopeKey = `ah:${session.runnerId}::${session.hubSessionId}`;
  const draftScopeKey = buildSessionDraftScopeKey(session, agentHub.draftScope);
  const [pageUrl, setPageUrl] = useState('');
  useEffect(() => setPageUrl(''), [sessionScopeKey, stageVisible]);
  const questionDrafts = useQuestionDrafts();

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;
  const showTimestamps = Boolean(chatPrefs?.showTimestamps);
  const showSuggestedReplies = Boolean(chatPrefs?.suggestedReplies);

  const hasQueued = (agentHub.queue?.items.length ?? 0) > 0;
  const [windowLimit, setWindowLimit] = useState<number>(INITIAL_WINDOW_TURNS);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [submission, setSubmission] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stageInnerRef = useRef<HTMLDivElement | null>(null);
  const turnBlocksCacheRef = useRef<Map<string, {
    items: readonly MergedRemoteTranscriptItem[];
    optsKey: string;
    blocks: TurnRenderBlock[];
    retryPayload?: AgentHubComposerSubmitPayload;
  }>>(new Map());

  const {
    activeItems,
    activePendingApprovals,
    activePendingQuestions,
    loadingHistory,
    controlPhase,
    resolvingIds,
  } = agentHub;

  const isControlled = session.controlConnected;
  const isRemoteRunning = isRemoteSessionRunning(session);

  const liveProgressItemsRef = useRef<readonly MergedRemoteTranscriptItem[] | null>(null);
  const liveProgressItems = useMemo(() => {
    const filtered = showToolActivity ? activeItems : activeItems.filter((it) => it.kind !== 'tool');
    const stabilized = stabilizeLiveProgressItems(liveProgressItemsRef.current, filtered);
    liveProgressItemsRef.current = stabilized;
    return stabilized;
  }, [activeItems, showToolActivity]);

  const allTurns = useMemo(
    () => {
      const items = session.agent === 'codex' ? activeItems.map(getCachedCodexDisplayItem) : activeItems;
      const grouped = groupVisibleIntoTurns(items, 0, (item) => item.kind === 'user');
      const baseOptsKey = `${mergeAdjacentTools ? 1 : 0}${showReasoning ? 1 : 0}${showToolActivity ? 1 : 0}`;
      const prevCache = turnBlocksCacheRef.current;
      const nextCache = new Map<string, {
        items: readonly MergedRemoteTranscriptItem[];
        optsKey: string;
        blocks: TurnRenderBlock[];
        retryPayload?: AgentHubComposerSubmitPayload;
      }>();
      const built = grouped.turns.map((turn, turnIdx) => {
        const isTailStreaming = turnIdx === grouped.turns.length - 1 && isRemoteRunning;
        const optsKey = `${baseOptsKey}${isTailStreaming ? 1 : 0}`;
        const hit = prevCache.get(turn.key);
        const sameItems = Boolean(
          hit &&
          hit.items.length === turn.items.length &&
          hit.items.every((it, i) => it === turn.items[i]),
        );
        const blocks = sameItems && hit!.optsKey === optsKey
          ? hit!.blocks
          : buildTurnRenderBlocks(turn.items, {
              mergeAdjacentTools,
              showReasoning,
              showToolActivity,
              isStreaming: isTailStreaming,
              previousBlocks: hit?.blocks,
            });
        const cachedRetry = sameItems
          ? hit!.retryPayload
          : retryPayload(turn.items.find(item => item.kind === 'user'));
        nextCache.set(turn.key, { items: turn.items, optsKey, blocks, retryPayload: cachedRetry });
        return { ...turn, blocks, retryPayload: cachedRetry };
      }).filter(turn => turn.blocks.length > 0);
      turnBlocksCacheRef.current = nextCache;
      return built;
    },
    [activeItems, session.agent, mergeAdjacentTools, showReasoning, showToolActivity, isRemoteRunning],
  );
  const hiddenEarlierCount = Math.min(
    readHistoryStart(sessionScopeKey) ?? allTurns.length,
    Math.max(0, allTurns.length - windowLimit),
  );
  const turns = useMemo(
    () => (hiddenEarlierCount > 0 ? allTurns.slice(hiddenEarlierCount) : allTurns),
    [allTurns, hiddenEarlierCount],
  );
  const waiting = isLiveWaitingExecutionState(session.executionState) || activePendingApprovals.length > 0 || activePendingQuestions.length > 0;
  const { composerDockRef, interventionsRef } = useRemoteInterventionFocusHandoff(session.runnerId, activePendingApprovals, activePendingQuestions);
  const activeTurnKey = session.currentTurnId || '';
  const remoteTurnStartedAtMs = useMemo(
    () => resolveAnchoredRemoteTurnStart(sessionScopeKey, activeTurnKey, isRemoteRunning, session.lastActivityAtMs, undefined, { isWaiting: waiting }),
    [activeTurnKey, isRemoteRunning, session.lastActivityAtMs, sessionScopeKey, waiting],
  );

  const getScrollHost = useCallback(() => scrollRef.current, []);
  const lastItemLen = activeItems.at(-1)?.text.length ?? 0;
  const contentVersion =
    activeItems.length * 100000 +
    activePendingApprovals.length * 10 +
    activePendingQuestions.length * 10 +
    (isRemoteRunning ? 1 : 0);

  const viewportStage = useOsmatChatViewportStage({
    getScrollHost,
    sessionScopeKey,
    hasItems: allTurns.length > 0,
    isLoading: loadingHistory && allTurns.length === 0,
    contentVersion,
    submission,
    historyStart: hiddenEarlierCount,
  });

  const find = useRemoteTimelineFind({
    turns: allTurns, findInChatOpen, findInChatQuery, showReasoning, showToolActivity, locale,
    findLabel: t.findInChat, clearLabel: t.cancelBtn, closeLabel: t.closeMenu,
    sessionScopeKey, hiddenEarlierCount, stageInnerRef, getScrollHost, viewportStage,
    setWindowLimit, onFindInChatOpenChange, onFindInChatQueryChange,
  });

  const streamingRafRef = useRef<number | null>(null);
  const notifyStreamingFrame = viewportStage.notifyStreamingFrame;
  const cancelStreamingRaf = useCallback(() => {
    if (streamingRafRef.current !== null) {
      if (typeof window !== 'undefined') window.cancelAnimationFrame(streamingRafRef.current);
      streamingRafRef.current = null;
    }
  }, []);
  useEffect(() => cancelStreamingRaf, [sessionScopeKey, notifyStreamingFrame, cancelStreamingRaf]);
  useEffect(() => {
    if (lastItemLen === 0 || streamingRafRef.current !== null || typeof window === 'undefined') return;
    streamingRafRef.current = window.requestAnimationFrame(() => {
      streamingRafRef.current = null;
      notifyStreamingFrame();
    });
  }, [lastItemLen, notifyStreamingFrame]);

  const expandHistory = (start: number) => {
    viewportStage.keepHistoryPosition(start);
    setWindowLimit(allTurns.length - start);
    setExpandClicks(count => count + 1);
  };

  const resolvedRunner =
    agentHub.activeRunner ?? agentHub.runners?.find((r) => r.id === session.runnerId) ?? null;
  const composerDraftHandoffRef = useRef<ComposerDraftHandoff | null>(null);
  const control = useSessionControl(agentHub, session, stageVisible, isEn, composerDraftHandoffRef);
  const cmdBusy = agentHub.cmdBusy || control.pending;
  const resolvedHostGen = resolvedRunner?.hostGeneration || session.hostGeneration || '';
  const codexGoal = Boolean(resolvedRunner?.codexGoal && session.agent === 'codex');
  const canSendToRunner = Boolean(
    agentHub.browserOnline &&
      session.online &&
      resolvedHostGen &&
      !cmdBusy,
  );
  const releasing = session.executionState === 'releasing_control' || (control.pending && controlPhase === 'releasing');
  const {
    desktopOccupied,
    canDeliverNow,
    canEnqueuePrompt,
    retryBlocked,
    canContinueStep,
    interventionsBlocked,
    writeBlockedReason,
    slimStatusNote,
    canRelease,
    canTakeoverIdleCodex,
    showContext,
  } = resolveCodexControlView({
    session,
    runner: resolvedRunner,
    sessions: agentHub.sessions,
    controlPhase,
    browserOnline: agentHub.browserOnline,
    fromCache: agentHub.fromCache,
    stageVisible,
    isEn,
    waiting,
    isRemoteRunning,
    releasing,
    hasQueued,
    hasPendingOptimisticPrompt: agentHub.hasPendingOptimisticPrompt,
    cmdBusy: agentHub.cmdBusy,
    launchingKey: agentHub.launchingKey,
    pendingCountForSession: agentHub.pendingCountForSession,
    controlPending: control.pending,
    controlNotice: control.notice,
    controlReleased: control.released,
  });
  const canSteer = Boolean(resolvedRunner?.codexTurnSteer && canSendToRunner && isRemoteRunning && !waiting && !releasing && !desktopOccupied && isControlled &&
    session.agent === 'codex' && session.currentTurnId);
  const canSendGoalNow = codexGoal && session.controlConnected && canSendToRunner && !releasing && !desktopOccupied;

  const latestActionRef = useRef({
    agentHub,
    currentTurnId: session.currentTurnId,
    draftScopeKey,
    desktopOccupied,
    releasing,
    canDeliverNow,
    retryBlocked,
  });
  latestActionRef.current = {
    agentHub,
    currentTurnId: session.currentTurnId,
    draftScopeKey,
    desktopOccupied,
    releasing,
    canDeliverNow,
    retryBlocked,
  };

  const dispatchPayload = useCallback(
    async (payload: AgentHubComposerSubmitPayload, steer = false) => {
      const { agentHub: hub, currentTurnId, desktopOccupied: occupied, releasing: isReleasing } = latestActionRef.current;
      if (occupied || isReleasing) return false;
      setSubmission(count => count + 1);
      return hub.sendOptimisticPrompt(payload.prompt, {
        acquireControl: !steer,
        expectedTurnId: steer ? currentTurnId ?? undefined : undefined,
        model: payload.model,
        permissionMode: payload.permissionMode,
        effort: payload.effort,
        attachments: payload.attachments,
      });
    },
    [],
  );

  const handleRetryPrompt = useCallback((payload?: AgentHubComposerSubmitPayload) => {
    if (payload && latestActionRef.current.canDeliverNow) void dispatchPayload(payload);
  }, [dispatchPayload]);

  const handleRetryOptimistic = useCallback((optId: string) => {
    if (latestActionRef.current.retryBlocked) return;
    setSubmission(count => count + 1);
    const { agentHub: hub, draftScopeKey: originScopeKey } = latestActionRef.current;
    const optItem = hub.activeItems.find((item) => item.optimisticId === optId);
    const promptText = optItem?.optimisticRawText ?? optItem?.text ?? '';
    const attachments = optItem?.optimisticAttachments;
    void hub.retryOptimisticPrompt(optId).then((accepted) => {
      if (accepted && (promptText || attachments?.length)) {
        composerDraftHandoffRef.current?.clearIfMatches?.(promptText, originScopeKey, attachments);
      }
    });
  }, []);
  const handleDismissOptimistic = useCallback((optId: string) => {
    latestActionRef.current.agentHub.dismissOptimisticPrompt(optId);
  }, []);
  const handleQuote = useCallback((label: string, text: string) => {
    composerDraftHandoffRef.current?.addQuote?.(label, text);
  }, []);

  const runnerLabel = buildRunnerDeviceLabelMap([...(agentHub.runners ?? []), ...(resolvedRunner?.id === session.runnerId ? [resolvedRunner] : [])],
    isEn, agentHub.verifiedLocalRunnerId).get(session.runnerId) || session.runnerId;
  const sameDevice = resolvedRunner?.id === session.runnerId && resolvedRunner.localDirect && typeof window !== 'undefined' &&
    localPageUrl(new URL(resolveHubApiUrl('/'), window.location.href).href);
  const remoteLinks = useMemo(() => sameDevice ? null : { runnerId: session.runnerId, showPage: setPageUrl },
    [sameDevice, session.runnerId]);
  const recoveryRef = useRef({
    stop: control.stop,
    start: control.start,
    onOpenDesktop,
    runnerId: session.runnerId,
    runnerLabel,
    online: session.online,
    sessions: agentHub.sessions,
  });
  recoveryRef.current = {
    stop: control.stop,
    start: control.start,
    onOpenDesktop,
    runnerId: session.runnerId,
    runnerLabel,
    online: session.online,
    sessions: agentHub.sessions,
  };
  const handleStopControl = useCallback(() => {
    recoveryRef.current.stop();
  }, []);
  const handleTakeoverControl = useCallback(() => {
    void recoveryRef.current.start('acquire');
  }, []);
  const handleOpenDesktop = useCallback(() => {
    const { onOpenDesktop: open, runnerId, runnerLabel: deviceName, online, sessions } = recoveryRef.current;
    open?.({
      deviceKey: runnerId,
      runnerId,
      deviceName,
      online,
      runningTaskCount: sessions.filter(item =>
        item.runnerId === runnerId && isRemoteSessionRunning(item)).length,
    });
  }, []);
  const viewDesktop = onOpenDesktop ? handleOpenDesktop : undefined;
  const writerStatusText = control.writerStatus
    || (control.notice ? (isEn ? 'Message unsent.' : '这条消息尚未发送。')
      : releasing ? (isEn ? 'Releasing control…' : '正在释放控制权…')
        : !isControlled ? undefined
          : retryBlocked ? (isEn ? 'Message unsent. Wait for the session to be idle.' : '消息尚未发送，等待会话空闲。')
            : (isEn ? 'Control acquired. Retry to send this message.' : '已接管，点重试发送这条消息。'));
  const writerRecoveryAction = useMemo(() => {
    if (control.pending) return { label: control.stopLabel, run: handleStopControl };
    if (isControlled || !agentHub.browserOnline || (!desktopOccupied && retryBlocked)) return undefined;
    if (canTakeoverIdleCodex) return { label: control.takeoverLabel, run: handleTakeoverControl };
    if (!resolvedRunner?.localDirect && viewDesktop) {
      return { label: isEn ? 'Open desktop' : '去远控释放', run: viewDesktop };
    }
    return undefined;
  }, [
    agentHub.browserOnline,
    canTakeoverIdleCodex,
    control.pending,
    control.stopLabel,
    control.takeoverLabel,
    desktopOccupied,
    handleStopControl,
    handleTakeoverControl,
    isControlled,
    isEn,
    resolvedRunner?.localDirect,
    retryBlocked,
    viewDesktop,
  ]);
  const sessionModelOptions = useMemo(
    () =>
      resolveRemoteAgentModelOptions(resolvedRunner, session.agent, {
        isEn,
        currentModelId: session.model,
      }),
    [isEn, resolvedRunner, session.agent, session.model],
  );
  const readableWsPath = useMemo(() => {
    const mapped = resolvedRunner?.workspaceLabels?.[session.workspacePath] || session.workspacePath || '.';
    const norm = normalizeReadableWorkspacePath(mapped);
    return norm && !isOpaqueWorkspaceId(norm) ? norm : '.';
  }, [resolvedRunner?.workspaceLabels, session.workspacePath]);

  const canOfferContinue = useMemo(() => {
    if (!canContinueStep || activeItems.length === 0) return false;
    const last = activeItems.at(-1);
    if (!last) return false;
    if (last.kind === 'system' && /中断|interrupt|abort|cancel|失败|error/i.test(last.text)) return true;
    if (last.kind === 'tool' && last.status === 'failed') return true;
    return /error|interrupt|abort|stopped/i.test(session.executionState);
  }, [activeItems, canContinueStep, session.executionState]);

  const isSessionLaunching = Boolean(
    session.providerSessionId && agentHub.launchingKey === session.providerSessionId,
  );
  const isRenderingEmpty = !turns.length && (loadingHistory || isSessionLaunching ||
    (isRemoteRunning && !agentHub.historyFailed && !activeItems.length && !agentHub.activePlanSteps.length));
  const waitingForReply = activeItems.at(-1)?.optimisticStatus === 'sent';
  const localOnline = resolvedRunner?.localDirect && resolvedRunner.online;
  const disconnected = agentHub.streamState === 'disconnected' && isRemoteRunning;
  const retryingText = isRemoteRunning && !waiting ? reconnectLabel(agentHub, isEn) : null;
  const renderProgress = (streamingAnswer: boolean) => (
    waiting && !activePendingApprovals.length && !activePendingQuestions.length ? (
      <div role="status" className="remote-live-status-plain">
        {session.executionState === 'awaiting_input' || session.executionState === 'waiting_input'
          ? (isEn ? 'Waiting for your reply' : '等待你回复') : (isEn ? 'Waiting for approval' : '等待你确认')}
      </div>
    ) : <LiveTurnProgress
      items={liveProgressItems}
      eventPlanSteps={agentHub.activePlanSteps}
      activeTurnKey={activeTurnKey}
      startedAtMs={remoteTurnStartedAtMs && remoteTurnStartedAtMs + (agentHub.activeRetry?.pausedMs ?? 0)}
      isTurnExecuting={isRemoteRunning || waitingForReply}
      awaitingPromptDelivery={!isRemoteRunning && !waitingForReply && agentHub.hasPendingOptimisticPrompt}
      isolateEmptyTurn={agentHub.hasPendingOptimisticPrompt}
      hasPendingInterventions={activePendingApprovals.length > 0 || activePendingQuestions.length > 0}
      isStreamingAssistant={streamingAnswer}
      retryingText={retryingText}
      fallbackLabel={disconnected && localOnline ? (isEn ? 'Live syncing locally…' : '本机实时同步中…') : null}
    />
  );

  return (
    <div className="ah-stage-root">
      {pageUrl && stageVisible !== false && <RemotePageDialog url={pageUrl} runnerId={session.runnerId}
        deviceName={runnerLabel} online={session.online && agentHub.browserOnline}
        onView={viewDesktop} onClose={() => setPageUrl('')} />}
      <div className="remote-session-view">
        {showContext && <AgentHubControlStrip control={control} canRelease={canRelease} canAcquire={canTakeoverIdleCodex}
          busy={cmdBusy} statusNote={slimStatusNote} workspace={readableWsPath} isEn={isEn}
          connected={agentHub.streamState === 'connected' || !!localOnline} offline={!agentHub.browserOnline || !session.online} />}
        <RemoteLinkContext.Provider value={remoteLinks}>
        <div ref={scrollRef} className="remote-scroll-area ah-stage-scroll" onScroll={onScroll}>
          {findInChatOpen ? <TimelineFindBar {...find.findBarProps} /> : null}
          <div ref={stageInnerRef} className="ah-stage-inner" id="osmat-stage-heading" tabIndex={-1} role="region" aria-label={readableWsPath}>
            <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">{find.announcedFindStatus}</div>
            <AgentHubSwarmPanel
              agentHub={agentHub}
              session={session}
              runner={resolvedRunner}
              isRemoteRunning={isRemoteRunning}
              isEn={isEn}
            />

            {turns.length === 0 ? (
              isRenderingEmpty ? (
                <div className="ah-rendering-stage" role="status" aria-busy="true">
                  <span className="osmat-text-shimmer is-inline">
                    {isEn ? 'Loading session…' : '正在加载会话…'}
                  </span>
                </div>
              ) : agentHub.historyFailed ? (
                <div className="ah-rendering-stage" role="alert">
                  <span>
                    {!agentHub.browserOnline
                      ? (isEn ? 'You are offline. Reconnect and retry.' : '当前处于离线状态，恢复网络后重试')
                      : !session.online
                        ? (isEn ? 'Workstation is offline.' : '工作站已离线，无法加载会话')
                        : agentHub.historyError || (isEn ? 'Could not load this conversation.' : '会话加载失败')}
                  </span>
                  <button type="button" className="btn btn-subtle ah-touch-btn" onClick={() => void agentHub.refreshActiveHistory(true)}>
                    {isEn ? 'Retry' : '重新加载'}
                  </button>
                </div>
              ) : isRemoteRunning || waiting ? renderProgress(false) : (
                <div className="ah-idle-empty-hint" role="status">
                  <span>{isEn ? 'Send a message below to start.' : '输入指令开始对话'}</span>
                </div>
              )
            ) : (
              <div className="ah-timeline-list" role="log" aria-live="polite">
                {hiddenEarlierCount > 0 ? (
                  <div style={{ display: 'flex', justifyContent: 'center', gap: 8, padding: '4px 0 8px' }}>
                    {expandClicks >= 2 || hiddenEarlierCount <= INITIAL_WINDOW_TURNS ? (
                      <button type="button" className="btn btn-compact" onClick={() => expandHistory(0)}>
                        {isEn ? `Expand all (${hiddenEarlierCount})` : `全部展开 (${hiddenEarlierCount})`}
                      </button>
                    ) : (
                      <>
                        <button type="button" className="btn btn-compact" onClick={() => expandHistory(hiddenEarlierCount - INITIAL_WINDOW_TURNS)}>
                          {isEn ? `Load ${Math.min(INITIAL_WINDOW_TURNS, hiddenEarlierCount)} earlier turns (${hiddenEarlierCount} hidden)` : `展开更早 ${Math.min(INITIAL_WINDOW_TURNS, hiddenEarlierCount)} 轮对话（已折叠 ${hiddenEarlierCount} 轮）`}
                        </button>
                        <button type="button" className="btn btn-compact" onClick={() => expandHistory(0)}>
                          {isEn ? 'Expand all' : '全部展开'}
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
                {turns.map((turn, turnIdx) => {
                  const isLastTurn = turnIdx === turns.length - 1;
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
                  const active = isLastTurn && (isRemoteRunning || waiting || waitingForReply);
                  const turnPrompt = turn.items.find(item => item.kind === 'user');
                  const continued = turnPrompt?.turnId && turnPrompt.turnId === turns[turnIdx + 1]?.items[0]?.turnId;
                  const retry = !active && !continued ? turn.retryPayload : undefined;
                  const hasStreamingTailAssistant = isStreamingTailAssistantBlock(lastBlock, turnBlocks, {
                    isLastTurn,
                    isRemoteRunning,
                    retryingText,
                  });
                  const isStreamingAssistant =
                    isLastTurn && isRemoteRunning && lastBlock?.kind === 'message' &&
                    lastBlock.item.kind === 'assistant' && lastBlock.optimisticMeta?.phase === 'final_answer' &&
                    activeItems.at(-1)?.kind === 'assistant' &&
                    Boolean(splitThinkingContent(lastBlock.answerText ?? lastBlock.item.text, true).cleanText.trim());
                  const lastAssistantBlock = lastAssistantBlockIdx >= 0 ? turnBlocks[lastAssistantBlockIdx] : undefined;
                  const followupBodyText =
                    showSuggestedReplies &&
                    !find.findQuery &&
                    isLastTurn &&
                    !active &&
                    !hasStreamingTailAssistant &&
                    !canOfferContinue &&
                    lastAssistantBlock?.kind === 'message' &&
                    lastAssistantBlock.item.kind === 'assistant' &&
                    lastAssistantBlock.optimisticMeta?.phase !== 'commentary'
                      ? splitThinkingContent(lastAssistantBlock.answerText ?? lastAssistantBlock.item.text, false).cleanText.trim()
                      : '';

                  return (
                    <div
                      key={turnPrompt?.id ?? turn.key}
                      className="ah-turn-group"
                      data-turn-index={turn.turnIndex}
                    >
                      {turnBlocks.map((block, blockIdx) => {
                        if (block.kind === 'system') {
                          const systemHasFindMatch = Boolean(find.findQuery && find.findIndex.matchingBlockIds.has(block.id));
                          return (
                            <div key={block.id} data-message-id={block.id} className={`ah-system-notice${block.informational ? ' is-info' : ''}`}>
                              <IconAlertFence size={15} />
                              <span>{systemHasFindMatch ? highlightFind(block.text, find.findQuery, `ahs-${block.id}`) : block.text}</span>
                            </div>
                          );
                        }
                        if (block.kind === 'activity') {
                          const activityHasFindMatch = Boolean(find.findQuery && find.findIndex.matchingBlockIds.has(block.key));
                          return (
                            <AgentHubActivityGroup
                              key={block.key}
                              anchorId={block.key}
                              blockId={block.key}
                              entries={block.entries}
                              isEn={isEn}
                              showReasoning={showReasoning}
                              showToolActivity={showToolActivity}
                              unwrapSingle={!mergeAdjacentTools}
                              isTurnActive={isLastTurn && isRemoteRunning && block === lastBlock}
                              findQuery={activityHasFindMatch ? find.findQuery : ''}
                              revealTarget={find.getActivityRevealTarget(block.key)}
                              onQuote={handleQuote}
                            />
                          );
                        }
                        const meta = block.optimisticMeta;
                        const timestampLabel = formatEntryTime(meta?.timestamp);
                        const progress = Boolean(continued) || meta?.phase === 'commentary' || blockIdx !== lastAssistantBlockIdx ||
                          (active && meta?.phase !== 'final_answer');
                        const isContinuationAssistant =
                          block.item.kind === 'assistant' &&
                          firstAssistantBlockIdx >= 0 &&
                          blockIdx > firstAssistantBlockIdx;
                        const msgHasFindMatch = Boolean(find.findQuery && find.findIndex.matchingBlockIds.has(block.key));
                        return (
                          <AgentHubMessageCard
                            key={block.key}
                            item={block.item}
                            missingImageCount={meta?.missingImageCount}
                            imageNames={meta?.imageNames}
                            progress={progress}
                            answerTextOverride={block.answerText}
                            agent={session.agent}
                            runnerLabel={runnerLabel}
                            timestampLabel={timestampLabel || undefined}
                            showTimestamp={showTimestamps}
                            isStreaming={isStreamingTailAssistantBlock(block, turnBlocks, {
                              isLastTurn,
                              isRemoteRunning,
                              retryingText,
                            })}
                            isMobile={isMobile}
                            isEn={isEn}
                            showReasoning={showReasoning}
                            findQuery={msgHasFindMatch ? find.findQuery : undefined}
                            thinkingRevealToken={find.getThinkingRevealToken(block.key)}
                            isContinuation={isContinuationAssistant}
                            showFooterActions={!progress && !active}
                            optimisticStatus={meta?.optimisticStatus}
                            optimisticId={meta?.optimisticId}
                            optimisticError={meta?.optimisticError}
                            indeterminate={isUnknownOutcomeError(meta?.optimisticErrorCode)}
                            durationMs={meta?.durationMs}
                            recoveryStatus={meta?.optimisticErrorCode === 'native_writer_busy' ? writerStatusText : undefined}
                            recoveryAction={meta?.optimisticErrorCode === 'native_writer_busy' ? writerRecoveryAction : undefined}
                            onRetryOptimistic={handleRetryOptimistic}
                            onDismissOptimistic={handleDismissOptimistic}
                            retryPayload={retry}
                            onRetryPrompt={retry ? handleRetryPrompt : undefined}
                            retryDisabled={meta?.optimisticStatus ? retryBlocked : !canDeliverNow}
                            onQuote={handleQuote}
                          />
                        );
                      })}
                      {isLastTurn ? (
                        <>
                          {renderProgress(isStreamingAssistant)}
                          {canOfferContinue ? (
                            <div className="ah-continue-chip-row">
                              <button
                                type="button"
                                className="ah-continue-chip"
                                disabled={!canContinueStep}
                                onClick={() =>
                                  void dispatchPayload({
                                    prompt: isEn ? 'Continue from the last interrupted step.' : '继续上一步未完成的工作。',
                                  })
                                }
                              >
                                <IconPlay size={12} />
                                <span>{isEn ? 'Continue this step' : '继续这一步'}</span>
                              </button>
                            </div>
                          ) : null}
                          {followupBodyText ? (
                            <div className="timeline-followup-row">
                              {buildContextualFollowups(followupBodyText, locale, t.suggestedFollowups).map((chip) => (
                                <button
                                  key={chip}
                                  type="button"
                                  className="timeline-followup-chip"
                                  disabled={!canDeliverNow}
                                  onClick={() => {
                                    if (latestActionRef.current.canDeliverNow) void dispatchPayload({ prompt: chip });
                                  }}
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
                })}
              </div>
            )}

          </div>

        </div>
        </RemoteLinkContext.Provider>
        {viewportStage.showScrollToBottom && activeItems.length > 0 && (
          <JumpToLatest isEn={isEn} running={isRemoteRunning} onClick={viewportStage.scrollToBottom} />
        )}
      </div>

      <div ref={composerDockRef} className="remote-composer-dock ah-composer-dock">
        <div ref={interventionsRef} className="ah-interventions">
          {activePendingApprovals.map(approval => (
            <AgentHubApprovalCard key={approvalAttemptKey(session.runnerId, approval)}
              approval={approval} session={session} agentHub={agentHub} isEn={isEn} busy={interventionsBlocked} />
          ))}

          {activePendingQuestions.map(question => {
            const attemptKey = questionAttemptKey(session.runnerId, question);
            return (
              <AgentHubQuestionCard
                key={attemptKey}
                question={question}
                session={session}
                busy={interventionsBlocked || resolvingIds.has(attemptKey)}
                offline={!agentHub.browserOnline || !session.online}
                isEn={isEn}
                draft={questionDrafts.get(attemptKey)}
                onDraftChange={next => setQuestionDraft(attemptKey, next)}
                refreshSnapshot={agentHub.refreshSnapshot}
                refreshActiveHistory={agentHub.refreshActiveHistory}
                onAnswer={answer => agentHub.answerQuestion(question, answer, session.runnerId)}
              />
            );
          })}
        </div>
        <AgentHubComposerDock
          key={`${agentHub.endpointKey ?? '0'}:${draftScopeKey}`}
          agentHub={agentHub}
          session={session}
          sessionScopeKey={draftScopeKey}
          draftScope={agentHub.draftScope}
          draftHandoffRef={composerDraftHandoffRef}
          stageVisible={stageVisible}
          runnerLabel={runnerLabel}
          contextUsage={agentHub.activeContext}
          modelOptions={sessionModelOptions}
          codexGoal={codexGoal}
          canSendGoalNow={canSendGoalNow}
          nativeCommands={agentHub.activeNativeCommands}
          isMobile={isMobile}
          isEn={isEn}
          isRemoteRunning={isRemoteRunning}
          cmdBusy={cmdBusy}
          controlPending={control.pending || releasing}
          browserOnline={agentHub.browserOnline}
          desktopOccupied={desktopOccupied}
          canDeliverNow={canDeliverNow}
          canRetryQueueHeadNow={!retryBlocked}
          canEnqueuePrompt={canEnqueuePrompt}
          writeBlockedReason={writeBlockedReason}
          canSteer={canSteer}
          runningSend={chatPrefs?.runningSend}
          syncDrafts={chatPrefs?.syncDrafts === true}
          onDispatchPayload={dispatchPayload}
        />
      </div>
    </div>
  );
});
