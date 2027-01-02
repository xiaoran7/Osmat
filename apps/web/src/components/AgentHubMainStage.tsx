import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { isQuotaExhausted } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { stabilizeLiveProgressItems } from '../lib/remoteFoldLineage';
import { buildTurnRenderBlocks } from '../lib/agenthubTurnBlocks';
import { buildIncrementalAgentHubTurns, createAgentHubTurnCache, type AgentHubTurnCache } from '../lib/agenthubTurnCache';
import { useRemoteTimelineFind } from '../lib/remoteChatFind';
import { isLiveWaitingExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { AgentHubControlStrip, useSessionControl } from './AgentHubControlStrip';
import { resolveCodexControlView } from '../lib/codexControlView';
import { resolveAnchoredRemoteTurnStart, setRemoteTurnAnchorObserved } from '../lib/liveTurnProgress';
import { reconnectLabel } from '../lib/remoteTurnRetry';
import {
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
  resolveRemoteAgentModelOptions,
} from '../lib/agenthubWorkspaceFormat';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import { clearActiveRemoteControl, setActiveRemoteControl } from '../state/activeRemoteControlBridge';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { buildSessionDraftScopeKey } from '../state/useSharedDraft';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import { readHistoryStart } from '../utils/experienceContinuity';
import { useRemoteInterventionFocusHandoff } from '../utils/interventionFocus';
import { approvalAttemptKey, questionAttemptKey, type MergedRemoteTranscriptItem } from '../state/agentHubFsm';
import { setQuestionDraft, useQuestionDrafts } from '../state/questionDraftStore';
import { localPageUrl } from '../utils/externalLinks';
import { resolveHubApiUrl } from '../state/productApiClient';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { useTurnLayout } from '../utils/turnLayout';
import type { AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { AgentHubComposerDock, type ComposerDraftHandoff, type RemoteDispatchOutcome } from './AgentHubComposerDock';
import { AgentHubSwarmPanel } from './AgentHubSwarmPanel';
import { AgentHubApprovalCard } from './AgentHubApprovalCard';
import { AgentHubQuestionCard } from './AgentHubQuestionCard';
import { AgentHubTurnList } from './AgentHubTurnList';
import { LiveTurnProgress } from './LiveTurnProgress';
import { RemoteLinkContext } from './MarkdownCodeAndBlocks';
import { RemotePageDialog } from './RemotePageDialog';
import { TimelineFindBar, type TimelineFindTargetItem } from './TimelineFindBar';
import { JumpToLatest } from './TimelineMessageActions';

export interface AgentHubMainStageProps {
  agentHub: AgentHubGlobalStore;
  stageVisible?: boolean;
  session: RemoteSessionInfo;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  textSize?: string;
  findInChatOpen?: boolean;
  findInChatQuery?: string;
  findInChatTarget?: TimelineFindTargetItem | null;
  onFindInChatOpenChange?: (open: boolean) => void;
  onFindInChatQueryChange?: (query: string) => void;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop'];
  onOpenLibrary?: () => void;
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

const INITIAL_WINDOW_TURNS = 24;

export { buildTurnRenderBlocks };

export const AgentHubMainStage = memo(function AgentHubMainStage({
  agentHub,
  stageVisible,
  session,
  isMobile,
  chatPrefs,
  textSize,
  findInChatOpen = false,
  findInChatQuery = '',
  findInChatTarget = null,
  onFindInChatOpenChange,
  onFindInChatQueryChange,
  onOpenDesktop,
  onOpenLibrary,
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
  const [revealHiddenTools, setRevealHiddenTools] = useState(false);
  useEffect(() => {
    setRevealHiddenTools(false);
  }, [sessionScopeKey]);
  useEffect(() => {
    if (!findInChatOpen || showToolActivity) setRevealHiddenTools(false);
  }, [findInChatOpen, showToolActivity]);
  const effectiveShowToolActivity = showToolActivity || revealHiddenTools;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;
  const showTimestamps = Boolean(chatPrefs?.showTimestamps);
  const showSuggestedReplies = Boolean(chatPrefs?.suggestedReplies);

  const hasQueued = (agentHub.queue?.items.length ?? 0) > 0;
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [submission, setSubmission] = useState(0);
  const stageRootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stageInnerRef = useRef<HTMLDivElement | null>(null);
  const turnCacheRef = useRef<AgentHubTurnCache | null>(null);
  if (turnCacheRef.current === null) {
    turnCacheRef.current = createAgentHubTurnCache();
  }

  const {
    activeItems,
    activePendingApprovals,
    activePendingQuestions,
    loadingHistory,
    controlPhase,
    resolvingIds,
  } = agentHub;

  const isControlled = session.controlConnected;
  const childPreview = Boolean(session.parentProviderSessionId && !isControlled);
  const isRemoteRunning = isRemoteSessionRunning(session);

  const liveProgressItemsRef = useRef<readonly MergedRemoteTranscriptItem[] | null>(null);
  const liveProgressItems = useMemo(() => {
    const filtered = effectiveShowToolActivity ? activeItems : activeItems.filter((it) => it.kind !== 'tool');
    const stabilized = stabilizeLiveProgressItems(liveProgressItemsRef.current, filtered);
    liveProgressItemsRef.current = stabilized;
    return stabilized;
  }, [activeItems, effectiveShowToolActivity]);

  const allTurns = useMemo(
    () =>
      buildIncrementalAgentHubTurns(turnCacheRef.current!, {
        activeItems,
        agent: session.agent,
        mergeAdjacentTools,
        showReasoning,
        showToolActivity: effectiveShowToolActivity,
        isRemoteRunning,
      }),
    [activeItems, session.agent, mergeAdjacentTools, showReasoning, effectiveShowToolActivity, isRemoteRunning],
  );
  const restoredStart = readHistoryStart(sessionScopeKey) ?? allTurns.length;
  const [windowLimit, setWindowLimit] = useState(Math.max(INITIAL_WINDOW_TURNS, allTurns.length - restoredStart));
  const hiddenEarlierCount = Math.min(
    restoredStart,
    Math.max(0, allTurns.length - windowLimit),
  );
  const turns = useMemo(
    () => (hiddenEarlierCount > 0 ? allTurns.slice(hiddenEarlierCount) : allTurns),
    [allTurns, hiddenEarlierCount],
  );
  const waiting = isLiveWaitingExecutionState(session.executionState) || activePendingApprovals.length > 0 || activePendingQuestions.length > 0;
  const { composerDockRef, interventionsRef } = useRemoteInterventionFocusHandoff(session.runnerId, activePendingApprovals, activePendingQuestions);
  const getScrollHost = useCallback(() => scrollRef.current, []);
  const getExternalDetailContainer = useCallback(() => stageRootRef.current, []);
  const activeTurnKey = session.currentTurnId || '';
  const remoteTurnStartedAtMs = useMemo(
    () => resolveAnchoredRemoteTurnStart(sessionScopeKey, activeTurnKey, isRemoteRunning, session.lastActivityAtMs, undefined, { isWaiting: waiting }),
    [activeTurnKey, isRemoteRunning, session.lastActivityAtMs, sessionScopeKey, waiting],
  );
  useEffect(() => {
    setRemoteTurnAnchorObserved(sessionScopeKey, true);
    return () => {
      setRemoteTurnAnchorObserved(sessionScopeKey, false);
    };
  }, [sessionScopeKey]);

  const lastItemLen = (activeItems.at(-1)?.text.length ?? 0) + (activeItems.at(-1)?.output?.length ?? 0);
  const contentVersion = `${activeItems.length}:${activePendingApprovals.length}:${activePendingQuestions.length}:${isRemoteRunning ? 1 : 0}:${effectiveShowToolActivity ? 1 : 0}:${showReasoning ? 1 : 0}:${mergeAdjacentTools ? 1 : 0}:${showTimestamps ? 1 : 0}:${textSize ?? ''}`;

  const viewportStage = useOsmatChatViewportStage({
    getScrollHost,
    getExternalDetailContainer,
    sessionScopeKey,
    hasItems: allTurns.length > 0,
    isLoading: loadingHistory && allTurns.length === 0,
    contentVersion,
    submission,
    historyStart: hiddenEarlierCount,
  });

  const isTargetHiddenTool = useMemo(
    () => Boolean(
      !effectiveShowToolActivity
        && findInChatOpen
        && findInChatTarget?.itemId
        && activeItems.some((it) => it.id === findInChatTarget.itemId && it.kind === 'tool'),
    ),
    [activeItems, effectiveShowToolActivity, findInChatOpen, findInChatTarget?.itemId],
  );
  const handleRevealHiddenTools = useCallback(() => setRevealHiddenTools(true), []);

  const find = useRemoteTimelineFind({
    turns: allTurns, findInChatOpen, findInChatQuery, findInChatTarget,
    targetHidden: isTargetHiddenTool, onRevealHiddenTools: handleRevealHiddenTools,
    showReasoning, showToolActivity: effectiveShowToolActivity, locale,
    findLabel: t.findInChat, clearLabel: isEn ? 'Clear search' : '清空搜索', closeLabel: isEn ? 'Done' : '完成',
    sessionScopeKey, hiddenEarlierCount, stageInnerRef, getScrollHost, viewportStage,
    setWindowLimit, onFindInChatOpenChange, onFindInChatQueryChange,
  });
  const lastActiveItem = activeItems.at(-1);
  const waitingForReply = lastActiveItem?.optimisticStatus === 'sent';
  const deferredHeights = useTurnLayout(getScrollHost, isRemoteRunning ? undefined : activeItems,
    sessionScopeKey, `${contentVersion}:${hiddenEarlierCount}:${isMobile}:${locale}:${chatPrefs?.wrapCode}:${chatPrefs?.zoomPct}:${showSuggestedReplies}`, turns.length, {
      matchTurn: find.activeFindMatch ? find.activeFindMatch.blockIndex - hiddenEarlierCount : -1,
      keepTail: waiting || waitingForReply || agentHub.hasPendingOptimisticPrompt,
      finding: findInChatOpen,
    });

  const notifyStreamingFrame = viewportStage.notifyStreamingFrame;
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' && lastItemLen > 0) notifyStreamingFrame();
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
    retryBlockedReason,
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
    controlPending: control.pending,
    canDeliverNow,
    retryBlocked,
  });
  latestActionRef.current = {
    agentHub,
    currentTurnId: session.currentTurnId,
    draftScopeKey,
    desktopOccupied,
    releasing,
    controlPending: control.pending,
    canDeliverNow,
    retryBlocked,
  };

  const dispatchPayload = useCallback(
    async (payload: AgentHubComposerSubmitPayload, steer = false): Promise<RemoteDispatchOutcome> => {
      const {
        agentHub: hub,
        currentTurnId,
        desktopOccupied: occupied,
        releasing: isReleasing,
        controlPending: isControlPending,
      } = latestActionRef.current;
      if (occupied || isReleasing || isControlPending) return false;
      setSubmission(count => count + 1);
      let optimisticFailed = false;
      let failedOptimisticId: string | undefined;
      const accepted = await hub.sendOptimisticPrompt(payload.prompt, {
        acquireControl: !steer,
        expectedTurnId: steer ? currentTurnId ?? undefined : undefined,
        model: payload.model,
        permissionMode: payload.permissionMode,
        effort: payload.effort,
        attachments: payload.attachments,
        onOptimisticFailed: (optId) => {
          optimisticFailed = true;
          failedOptimisticId = optId;
        },
      });
      if (accepted) return true;
      if (!optimisticFailed) return false;
      return failedOptimisticId
        ? { status: 'failed_optimistic', optimisticId: failedOptimisticId }
        : 'failed_optimistic';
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
        composerDraftHandoffRef.current?.clearIfMatches?.(promptText, originScopeKey, attachments, optId);
      }
    });
  }, []);
  const handleDismissOptimistic = useCallback((optId: string) => {
    latestActionRef.current.agentHub.dismissOptimisticPrompt(optId);
  }, []);
  const handleQuote = useCallback((label: string, text: string) => {
    composerDraftHandoffRef.current?.addQuote?.(label, text);
  }, []);
  const handleDispatchFollowup = useCallback((prompt: string) => {
    if (latestActionRef.current.canDeliverNow) void dispatchPayload({ prompt });
  }, [dispatchPayload]);
  const continuingStepRef = useRef(false);
  const handleContinueStep = useCallback(() => {
    if (!latestActionRef.current.canDeliverNow || continuingStepRef.current) return;
    continuingStepRef.current = true;
    void dispatchPayload({
      prompt: isEn ? 'Continue from the last interrupted step.' : '继续上一步未完成的工作。',
    }).catch(() => undefined).finally(() => {
      continuingStepRef.current = false;
    });
  }, [dispatchPayload, isEn]);

  const runnerLabel = useMemo(
    () =>
      buildRunnerDeviceLabelMap(
        [...(agentHub.runners ?? []), ...(resolvedRunner?.id === session.runnerId ? [resolvedRunner] : [])],
        isEn,
        agentHub.verifiedLocalRunnerId,
      ).get(session.runnerId) || session.runnerId,
    [agentHub.runners, agentHub.verifiedLocalRunnerId, isEn, resolvedRunner, session.runnerId],
  );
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
        fallbackOsmatModels: agentHub.fallbackOsmatModels,
      }),
    [agentHub.fallbackOsmatModels, isEn, resolvedRunner, session.agent, session.model],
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
    if (last.kind === 'system' && (/中断|interrupt|abort|cancel|失败|error/i.test(last.text) ||
        (last.id.startsWith('err:') && isQuotaExhausted(last.text)))) return true;
    if (last.kind === 'tool' && last.status === 'failed') return true;
    return /error|failed|interrupt|abort|stopped/i.test(session.executionState);
  }, [activeItems, canContinueStep, session.executionState]);

  const isSessionLaunching = Boolean(
    session.providerSessionId && agentHub.launchingKey === session.providerSessionId,
  );
  const isRenderingEmpty = !turns.length && (loadingHistory || isSessionLaunching ||
    (isRemoteRunning && !agentHub.historyFailed && !activeItems.length && !agentHub.activePlanSteps.length));
  const isLastItemOptimisticSent = Boolean(
    lastActiveItem?.optimisticStatus === 'sent' &&
    (!lastActiveItem.turnId || session.executionState === 'connecting'),
  );
  const lastItemIsAssistant = lastActiveItem?.kind === 'assistant';
  const localOnline = resolvedRunner?.localDirect && resolvedRunner.online;
  const controlConnected = agentHub.streamState === 'connected' || Boolean(localOnline);
  const controlOffline = !agentHub.browserOnline || !session.online;
  const bridgeSessionKey = `${session.runnerId}::${session.hubSessionId}`;
  useEffect(() => {
    if (stageVisible === false || childPreview) {
      clearActiveRemoteControl(bridgeSessionKey);
      return;
    }
    setActiveRemoteControl({
      sessionKey: bridgeSessionKey,
      workspace: readableWsPath,
      connected: controlConnected,
      offline: controlOffline,
      statusNote: slimStatusNote,
      canRelease,
      canAcquire: canTakeoverIdleCodex,
      busy: cmdBusy,
      pending: control.pending,
      released: control.released,
      label: control.label,
      takeoverLabel: control.takeoverLabel,
      stopLabel: control.stopLabel,
      onAcquire: () => { void recoveryRef.current.start('acquire'); },
      onRelease: () => { void recoveryRef.current.start('release'); },
      onStop: () => { recoveryRef.current.stop(); },
    });
    return () => clearActiveRemoteControl(bridgeSessionKey);
  }, [
    bridgeSessionKey, stageVisible, childPreview, readableWsPath, controlConnected, controlOffline,
    slimStatusNote, canRelease, canTakeoverIdleCodex, cmdBusy, control.pending, control.released,
    control.label, control.takeoverLabel, control.stopLabel,
  ]);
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
    <div ref={stageRootRef} className="ah-stage-root">
      {pageUrl && stageVisible !== false && <RemotePageDialog url={pageUrl} runnerId={session.runnerId}
        deviceName={runnerLabel} online={session.online && agentHub.browserOnline}
        onView={viewDesktop} onClose={() => setPageUrl('')} />}
      <div className="remote-session-view">
        {showContext && !childPreview && (control.pending || Boolean(control.notice)) && <AgentHubControlStrip control={control} canRelease={canRelease} canAcquire={canTakeoverIdleCodex}
          busy={cmdBusy} statusNote={slimStatusNote} workspace={readableWsPath} isEn={isEn}
          connected={controlConnected} offline={controlOffline} />}
        <AgentHubSwarmPanel
          sessions={agentHub.sessions}
          selectRemoteSession={agentHub.selectRemoteSession}
          resumeCandidate={agentHub.resumeCandidate}
          session={session}
          runner={resolvedRunner}
          isRemoteRunning={isRemoteRunning}
          isEn={isEn}
        />
        <RemoteLinkContext.Provider value={remoteLinks}>
        <div ref={scrollRef} className="remote-scroll-area ah-stage-scroll" onScroll={onScroll}>
          {findInChatOpen ? <TimelineFindBar {...find.findBarProps} /> : null}
          <div ref={stageInnerRef} className="ah-stage-inner" id="osmat-stage-heading" tabIndex={-1} role="region" aria-label={readableWsPath}>
            <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">{find.announcedFindStatus}</div>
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
              ) : isRemoteRunning || waiting ? renderProgress(false) : session.parentProviderSessionId ? (
                <div className="ah-rendering-stage" role="status">
                  <span>{isEn ? 'No visible subagent activity yet.' : '子代理暂时没有可显示的记录'}</span>
                </div>
              ) : (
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
                <AgentHubTurnList
                  isSubagent={Boolean(session.parentProviderSessionId)}
                  turns={turns}
                  deferredHeights={deferredHeights}
                  isRemoteRunning={isRemoteRunning}
                  waiting={waiting}
                  waitingForReply={waitingForReply}
                  lastItemIsAssistant={lastItemIsAssistant}
                  retryingText={retryingText}
                  canOfferContinue={!childPreview && canOfferContinue}
                  canContinueStep={!childPreview && canContinueStep}
                  showSuggestedReplies={!childPreview && showSuggestedReplies && !agentHub.hasActivePromptSuggestion}
                  agent={session.agent}
                  runnerLabel={runnerLabel}
                  isMobile={isMobile}
                  isEn={isEn}
                  locale={locale}
                  suggestedFollowups={t.suggestedFollowups}
                  showReasoning={showReasoning}
                  showToolActivity={effectiveShowToolActivity}
                  mergeAdjacentTools={mergeAdjacentTools}
                  showTimestamps={showTimestamps}
                  findQuery={find.findQuery}
                  matchingBlockIds={find.findIndex.matchingBlockIds}
                  getActivityRevealTarget={find.getActivityRevealTarget}
                  getThinkingRevealToken={find.getThinkingRevealToken}
                  writerStatusText={writerStatusText}
                  writerRecoveryAction={writerRecoveryAction}
                  retryBlocked={childPreview || retryBlocked}
                  canDeliverNow={!childPreview && canDeliverNow}
                  onRetryOptimistic={handleRetryOptimistic}
                  onDismissOptimistic={handleDismissOptimistic}
                  onRetryPrompt={handleRetryPrompt}
                  onQuote={childPreview ? undefined : handleQuote}
                  onDispatchFollowup={handleDispatchFollowup}
                  onContinueStep={handleContinueStep}
                  renderProgress={renderProgress}
                />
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
                busy={resolvingIds.has(attemptKey)}
                controlBlocked={interventionsBlocked}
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
        {childPreview ? <div className="ah-preview-footer">
          <span>{isEn ? 'Subagent · Read only' : '子代理 · 只读'}</span>
          <button type="button" className="btn btn-subtle" disabled={loadingHistory}
            onClick={() => void agentHub.refreshActiveHistory(true)}>{isEn ? 'Refresh' : '刷新记录'}</button>
        </div> : <AgentHubComposerDock
          key={`${agentHub.endpointKey ?? '0'}:${draftScopeKey}`}
          queue={agentHub.queue}
          startingTurn={agentHub.startingTurn}
          controlPhase={controlPhase}
          hasPendingOptimisticPrompt={agentHub.hasPendingOptimisticPrompt}
          activePromptSuggestion={agentHub.activePromptSuggestion}
          onDismissPromptSuggestion={agentHub.dismissPromptSuggestion}
          isLastItemOptimisticSent={isLastItemOptimisticSent}
          pushToast={agentHub.pushToast}
          sendSessionCommand={agentHub.sendSessionCommand}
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
          onOpenLibrary={onOpenLibrary}
          isMobile={isMobile}
          isEn={isEn}
          isRemoteRunning={isRemoteRunning}
          cmdBusy={cmdBusy}
          controlPending={control.pending || releasing}
          browserOnline={agentHub.browserOnline}
          desktopOccupied={desktopOccupied}
          canDeliverNow={canDeliverNow}
          canRetryQueueHeadNow={!retryBlocked}
          retryBlockedReason={retryBlockedReason}
          canEnqueuePrompt={canEnqueuePrompt}
          writeBlockedReason={writeBlockedReason}
          canSteer={canSteer}
          runningSend={chatPrefs?.runningSend}
          suggestedReplies={showSuggestedReplies}
          syncDrafts={chatPrefs?.syncDrafts === true}
          onDispatchPayload={dispatchPayload}
        />}
      </div>
    </div>
  );
});
