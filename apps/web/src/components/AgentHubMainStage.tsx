/**
 * Osmat v2.6.4 — First-Class Full-Screen AgentHub Workstation Stage (`AgentHubMainStage.tsx`).
 * Upgrades:
 * - Fixes single-tool rendering bug & merges adjacent/sticky tool blocks within a turn into ONE quiet activity group
 * - Respects `chatPrefs.showReasoning`, `chatPrefs.showToolActivity`, and `chatPrefs.mergeAdjacentTools`
 * - Accurate `isStreamingAssistant` calculation for `LiveTurnProgress` (no duplicate shimmer rows)
 * - Replaces bulky 2-row fencing card with slim status strip + full-parity `AgentHubComposer` & "继续这一步" chip
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { isCodexGoalCommand } from '../lib/agentSlashCommands';
import { codexDisplayItem } from '../lib/codexTranscript';
import {
  type RemotePendingQuestion,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { splitThinkingContent } from '../lib/agenthubRemoteFold';
import { buildTurnRenderBlocks } from '../lib/agenthubTurnBlocks';
import { buildTakeControlCommand, isLiveWaitingExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { resolveAnchoredRemoteTurnStart } from '../lib/liveTurnProgress';
import { reconnectLabel } from '../lib/remoteTurnRetry';
import {
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
  resolveRemoteAgentModelOptions,
} from '../lib/agenthubWorkspaceFormat';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { useSharedDraft } from '../state/useSharedDraft';
import type { MergedRemoteTranscriptItem } from '../state/agentHubFsm';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { localPageUrl } from '../utils/externalLinks';
import { resolveHubApiUrl } from '../state/productApiClient';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { AgentHubActivityGroup } from './AgentHubActivityGroup';
import {
  AgentHubComposer,
  type AgentHubComposerSubmitPayload,
} from './AgentHubComposer';
import { AgentHubMessageCard } from './AgentHubMessageCard';
import { AgentHubSwarmPanel } from './AgentHubSwarmPanel';
import { AgentHubApprovalCard } from './AgentHubApprovalCard';
import { IconAlertFence, IconPlay } from './Icons';
import { LiveTurnProgress } from './LiveTurnProgress';
import { RemoteLinkContext } from './MarkdownCodeAndBlocks';
import { RemotePageDialog } from './RemotePageDialog';
import { JumpToLatest } from './TimelineMessageActions';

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
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop'];
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

export { buildTurnRenderBlocks };

export const AgentHubMainStage = memo(function AgentHubMainStage({
  agentHub,
  stageVisible,
  session,
  isMobile,
  chatPrefs,
  onOpenDesktop,
  onScroll,
}: AgentHubMainStageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const sessionScopeKey = `ah:${session.runnerId}::${session.hubSessionId}`;
  const [pageUrl, setPageUrl] = useState('');
  useEffect(() => setPageUrl(''), [sessionScopeKey, stageVisible]);

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;

  const [promptDraft, setPromptDraft] = useState<string>(() => readSessionDraft(sessionScopeKey));
  const queued = agentHub.queue?.items ?? [];
  const [queueIndex, setQueueIndex] = useState(0);
  const selectedIndex = Math.max(0, Math.min(queueIndex, queued.length - 1));
  const bufferedPayload = queued[selectedIndex];
  const draftRef = useRef(promptDraft);
  draftRef.current = promptDraft;
  const sharedDraft = useSharedDraft(session, chatPrefs?.syncDrafts === true, promptDraft, setPromptDraft);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string[]>>({});
  const [questionCustom, setQuestionCustom] = useState<Record<string, string>>({});
  const [submission, setSubmission] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const {
    activeItems,
    activePendingApprovals,
    activePendingQuestions,
    cmdBusy,
    loadingHistory,
    controlPhase,
    resolvingIds,
  } = agentHub;

  const isControlled = session.controlConnected;
  const isRemoteRunning = isRemoteSessionRunning(session);

  const liveProgressItems = useMemo(
    () => (showToolActivity ? activeItems : activeItems.filter((it) => it.kind !== 'tool')),
    [activeItems, showToolActivity],
  );

  const turns = useMemo(
    () => {
      const items = session.agent === 'codex' ? activeItems.map(codexDisplayItem) : activeItems;
      const grouped = groupVisibleIntoTurns(items, 0, (item) => item.kind === 'user');
      return grouped.turns.map(turn => ({
        ...turn, blocks: buildTurnRenderBlocks(turn.items, { mergeAdjacentTools, showReasoning, showToolActivity }),
      })).filter(turn => turn.blocks.length > 0);
    },
    [activeItems, session.agent, mergeAdjacentTools, showReasoning, showToolActivity],
  );
  const activeTurnKey = session.currentTurnId || '';
  const remoteTurnStartedAtMs = useMemo(
    () => resolveAnchoredRemoteTurnStart(sessionScopeKey, activeTurnKey, isRemoteRunning, session.lastActivityAtMs),
    [activeTurnKey, isRemoteRunning, session.lastActivityAtMs, sessionScopeKey],
  );

  const getScrollHost = useCallback(() => scrollRef.current, []);
  const lastItemLen = activeItems.at(-1)?.text.length ?? 0;
  const contentVersion =
    activeItems.length * 100000 +
    lastItemLen +
    activePendingApprovals.length * 10 +
    activePendingQuestions.length * 10 +
    (isRemoteRunning ? 1 : 0);

  const viewportStage = useOsmatChatViewportStage({
    getScrollHost,
    sessionScopeKey,
    hasItems: turns.length > 0,
    isLoading: loadingHistory && turns.length === 0,
    contentVersion,
    submission,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => writeSessionDraft(sessionScopeKey, promptDraft), 180);
    return () => window.clearTimeout(timer);
  }, [promptDraft, sessionScopeKey]);
  useEffect(() => () => writeSessionDraft(sessionScopeKey, draftRef.current), [sessionScopeKey]);

  const resolvedRunner =
    agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === session.runnerId) ?? null;
  const resolvedHostGen = resolvedRunner?.hostGeneration || session.hostGeneration || '';
  const codexGoal = Boolean(resolvedRunner?.codexGoal && session.agent === 'codex');
  const canSendToRunner = Boolean(
    agentHub.browserOnline &&
      session.online &&
      resolvedHostGen &&
      !cmdBusy,
  );
  const releasing = session.executionState === 'releasing_control' || (cmdBusy && controlPhase === 'releasing');
  const waiting = isLiveWaitingExecutionState(session.executionState) || activePendingApprovals.length > 0 || activePendingQuestions.length > 0;
  const canDeliverNow = !queued.length && canSendToRunner && !isRemoteRunning && !waiting && !releasing && !agentHub.hasPendingOptimisticPrompt;
  const canSteer = Boolean(resolvedRunner?.codexTurnSteer && canSendToRunner && isRemoteRunning && !waiting && isControlled &&
    session.agent === 'codex' && session.currentTurnId);
  const canSendGoalNow = codexGoal && session.controlConnected && canSendToRunner;

  const dispatchPayload = useCallback(
    async (payload: AgentHubComposerSubmitPayload, steer = false) => {
      setSubmission(count => count + 1);
      return agentHub.sendOptimisticPrompt(payload.prompt, {
        acquireControl: !steer,
        expectedTurnId: steer ? session.currentTurnId ?? undefined : undefined,
        model: payload.model,
        permissionMode: payload.permissionMode,
        effort: payload.effort,
        attachments: payload.attachments,
      });
    },
    [agentHub, session.currentTurnId],
  );

  const handleStageScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      viewportStage.handleHostScroll(event.currentTarget);
      onScroll?.(event);
    },
    [onScroll, viewportStage.handleHostScroll],
  );

  const handleComposerSubmit = useCallback(
    async (payload: AgentHubComposerSubmitPayload, queue = true) => {
      const original = draftRef.current;
      const goal = canSendGoalNow && isCodexGoalCommand(payload.prompt);
      const defer = !goal && !canDeliverNow && (!canSteer || queue || payload.prompt.startsWith('/'));
      const accepted = defer ? await agentHub.queue.enqueue(payload) : await dispatchPayload(payload, !goal && canSteer);
      if (!accepted) return;
      if (defer) triggerTactileFeedback('confirm');
      if (draftRef.current === original) {
        draftRef.current = '';
        setPromptDraft('');
        if (readSessionDraft(sessionScopeKey) === original) writeSessionDraft(sessionScopeKey, '');
        sharedDraft.clear();
      }
      if (payload.attachments) agentHub.queue.setAttachments(files => files.filter(file => !payload.attachments?.includes(file)));
    },
    [agentHub, canDeliverNow, canSendGoalNow, canSteer, dispatchPayload, sessionScopeKey, sharedDraft],
  );

  const toggleQuestionOption = (q: RemotePendingQuestion, label: string) => {
    triggerTactileFeedback('tick');
    setQuestionDrafts((prev) => {
      const cur = prev[q.questionId] ?? [];
      if (!q.multiSelect) return { ...prev, [q.questionId]: [label] };
      return {
        ...prev,
        [q.questionId]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label],
      };
    });
  };

  const submitQuestion = async (q: RemotePendingQuestion) => {
    const picked = questionDrafts[q.questionId] ?? [];
    const custom = (questionCustom[q.questionId] ?? '').trim();
    const answer: string | string[] = q.multiSelect
      ? [...picked, ...(custom ? [custom] : [])]
      : (custom || picked[0] || '');
    if (Array.isArray(answer) ? answer.length === 0 : !answer) return;
    const ok = await agentHub.answerQuestion(q, answer, session.runnerId);
    if (ok) setQuestionCustom((prev) => ({ ...prev, [q.questionId]: '' }));
  };

  const runnerLabel = resolvedRunner?.deviceName || session.runnerId;
  const sameDevice = resolvedRunner?.localDirect && typeof window !== 'undefined' &&
    localPageUrl(new URL(resolveHubApiUrl('/'), window.location.href).href);
  const viewDesktop = onOpenDesktop && (() => onOpenDesktop({
    deviceKey: session.runnerId, runnerId: session.runnerId, deviceName: runnerLabel,
    online: session.online, runningTaskCount: agentHub.sessions.filter(item =>
      item.runnerId === session.runnerId && isRemoteSessionRunning(item)).length,
  }));
  const canRelease = isControlled && resolvedRunner?.sessionRelease !== false &&
    !isRemoteRunning && !session.currentTurnId && !activePendingApprovals.length && !activePendingQuestions.length;
  const release = () => void agentHub.sendSessionCommand({ action: 'release_control' }, isEn ? 'Release control' : '释放控制权');
  const writerRecovery = () => {
    if (releasing || !canSendToRunner || isRemoteRunning) return undefined;
    if (canRelease) return { label: isEn ? 'Release' : '释放控制权', run: release };
    if (!resolvedRunner?.localDirect && viewDesktop) {
      return { label: isEn ? 'Open desktop' : '去远控释放', run: viewDesktop };
    }
    if (!session.providerSessionId) return undefined;
    return { label: isEn ? 'Take control' : '尝试接管', run: () => void agentHub.sendSessionCommand(
      buildTakeControlCommand(session, resolvedRunner), isEn ? 'Take control' : '接管会话') };
  };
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
    if (isRemoteRunning || cmdBusy || activeItems.length === 0) return false;
    const last = activeItems.at(-1);
    if (!last) return false;
    if (last.kind === 'system' && /中断|interrupt|abort|cancel|失败|error/i.test(last.text)) return true;
    if (last.kind === 'tool' && last.status === 'failed') return true;
    return /error|interrupt|abort|stopped/i.test(session.executionState);
  }, [activeItems, cmdBusy, isRemoteRunning, session.executionState]);

  const slimStatusNote = !agentHub.browserOnline
    ? (isEn ? 'Offline' : '离线')
    : !session.online
      ? (isEn ? 'Workstation offline' : '工作站离线')
      : controlPhase === 'interrupting'
        ? (isEn ? 'Stopping…' : '中断中…')
        : releasing ? (isEn ? 'Releasing…' : '正在释放…') : '';
  const isSessionLaunching = Boolean(
    session.providerSessionId && agentHub.launchingKey === session.providerSessionId,
  );
  const isRenderingEmpty = !turns.length && (loadingHistory || isSessionLaunching ||
    (isRemoteRunning && !agentHub.historyFailed && !activeItems.length && !agentHub.activePlanSteps.length));
  const waitingForReply = activeItems.at(-1)?.optimisticStatus === 'sent';
  const showContext = session.agent !== 'codex' || Boolean(slimStatusNote) || canRelease;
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
        <RemoteLinkContext.Provider value={sameDevice ? null : setPageUrl}>
        <div ref={scrollRef} className="remote-scroll-area ah-stage-scroll" onScroll={handleStageScroll}>
          <div className="ah-stage-inner" id="osmat-stage-heading" tabIndex={-1} role="region" aria-label={readableWsPath}>
            {showContext ? <div className="ah-context-strip is-unified">
              <div className="ah-context-strip-meta">
                <span
                  className={`remote-status-dot ${agentHub.streamState === 'connected' || localOnline ? 'online' : ''}`}
                />
                <span className="ah-workspace-path" title={readableWsPath}>{readableWsPath}</span>
              </div>
              <div className="ah-context-strip-actions">
                {slimStatusNote ? (
                  <span className={`pill ${!agentHub.browserOnline || !session.online ? 'pill-danger' : 'pill-muted'}`}>
                    {slimStatusNote}
                  </span>
                ) : null}
                {canRelease && !slimStatusNote ? (
                  <button type="button" className="btn btn-compact btn-subtle ah-strip-action-btn" disabled={cmdBusy} onClick={release}>
                    {isEn ? 'Release control' : '释放控制权'}
                  </button>
                ) : null}
              </div>
            </div> : null}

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
                  <span>{isEn ? 'Could not load this conversation.' : '会话加载失败'}</span>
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
                {turns.map((turn, turnIdx) => {
                  const isLastTurn = turnIdx === turns.length - 1;
                  const isSettledTurn = turns.length > 3 && turnIdx < turns.length - 2;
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
                  const retry = !active && !continued ? retryPayload(turnPrompt) : undefined;
                  const streaming = isLastTurn && isRemoteRunning && !retryingText &&
                    !turn.items.some(item => item.kind === 'tool' && item.status === 'running') &&
                    !agentHub.activePlanSteps.some(step => step.status === 'in_progress');
                  const isStreamingAssistant =
                    isLastTurn && isRemoteRunning && lastBlock?.kind === 'message' &&
                    lastBlock.item.kind === 'assistant' && lastBlock.optimisticMeta?.phase === 'final_answer' &&
                    activeItems.at(-1)?.kind === 'assistant' &&
                    Boolean(splitThinkingContent(lastBlock.answerText ?? lastBlock.item.text, true).cleanText.trim());

                  return (
                    <div
                      key={turn.key}
                      className="ah-turn-group"
                      data-turn-index={turn.turnIndex}
                    >
                      {turnBlocks.map((block, blockIdx) => {
                        if (block.kind === 'system') {
                          return (
                            <div key={block.id} className={`ah-system-notice${block.informational ? ' is-info' : ''}`}>
                              <IconAlertFence size={15} />
                              <span>{block.text}</span>
                            </div>
                          );
                        }
                        if (block.kind === 'activity') {
                          return (
                            <AgentHubActivityGroup
                              key={block.key}
                              entries={block.entries}
                              isEn={isEn}
                              showReasoning={showReasoning}
                              showToolActivity={showToolActivity}
                            />
                          );
                        }
                        const meta = block.optimisticMeta;
                        const progress = Boolean(continued) || meta?.phase === 'commentary' || blockIdx !== lastAssistantBlockIdx ||
                          (active && meta?.phase !== 'final_answer');
                        const settled = isSettledTurn && !meta?.optimisticStatus;
                        const isContinuationAssistant =
                          block.item.kind === 'assistant' &&
                          firstAssistantBlockIdx >= 0 &&
                          blockIdx > firstAssistantBlockIdx;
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
                            isStreaming={streaming && block === lastBlock}
                            settled={settled}
                            isEn={isEn}
                            showReasoning={showReasoning}
                            isContinuation={isContinuationAssistant}
                            showFooterActions={!progress && !active}
                            optimisticStatus={meta?.optimisticStatus}
                            optimisticId={meta?.optimisticId}
                            optimisticError={meta?.optimisticError}
                            indeterminate={meta?.optimisticErrorCode === 'indeterminate'}
                            durationMs={meta?.durationMs}
                            recoveryAction={meta?.optimisticErrorCode === 'native_writer_busy' ? writerRecovery() : undefined}
                            onRetryOptimistic={(optId) => {
                              setSubmission(count => count + 1);
                              void agentHub.retryOptimisticPrompt(optId);
                            }}
                            onDismissOptimistic={(optId) => agentHub.dismissOptimisticPrompt(optId)}
                            onRetryPrompt={retry ? () => void dispatchPayload(retry) : undefined}
                            retryDisabled={meta?.optimisticStatus ? !canSendToRunner || isRemoteRunning || releasing : !canDeliverNow}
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
                                disabled={cmdBusy || !agentHub.browserOnline}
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

      <div className="remote-composer-dock ah-composer-dock">
        <div className="ah-interventions">
          {activePendingApprovals.map(approval => (
            <AgentHubApprovalCard key={`${approval.hostGeneration}:${approval.turnId}:${approval.approvalId}`}
              approval={approval} session={session} agentHub={agentHub} isEn={isEn} />
          ))}

          {activePendingQuestions.map((q) => {
            const picked = questionDrafts[q.questionId] ?? [];
            const busy = cmdBusy || resolvingIds.has(q.questionId);
            return (
              <section key={q.questionId} className="ah-question-card" aria-label="远端提问">
                <strong className="ah-question-title">{q.header || (isEn ? 'PC Agent asks for input' : '电脑端 Agent 需要你确认')}</strong>
                <p className="ah-question-prompt">{q.prompt}</p>
                {q.options.length > 0 ? (
                  <div className="ah-question-chips">
                    {q.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          className={`btn btn-compact ${active ? 'btn-primary' : 'btn-subtle'}`}
                          onClick={() => toggleQuestionOption(q, opt.label)}
                        >
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <div className="ah-question-input-row">
                  <input
                    type="text"
                    className="field-input"
                    placeholder={isEn ? 'Add details or type your answer…' : '补充说明或直接输入回答…'}
                    value={questionCustom[q.questionId] ?? ''}
                    onChange={(e) => setQuestionCustom((prev) => ({ ...prev, [q.questionId]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="btn btn-primary ah-touch-btn"
                    disabled={busy}
                    onClick={() => void submitQuestion(q)}
                  >
                    <span>{busy ? (isEn ? 'Sending…' : '提交中…') : (isEn ? 'Submit' : '提交')}</span>
                  </button>
                </div>
              </section>
            );
          })}
        </div>
        {sharedDraft.conflict && (
          <div className="ah-queued-banner" role="status">
            <span className="ah-queued-text">{isEn ? 'Other draft' : '另一端的草稿'} · {sharedDraft.conflict.text || (isEn ? 'Cleared' : '已清空')}</span>
            <div className="ah-queued-actions">
              <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.keepLocal}>{isEn ? 'Keep mine' : '保留本机'}</button>
              <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.useRemote}>{isEn ? 'Use other' : '使用另一端'}</button>
            </div>
          </div>
        )}
        <AgentHubComposer
          session={session}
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
          browserOnline={agentHub.browserOnline}
          canDeliverNow={canDeliverNow}
          canSteer={canSteer}
          runningSend={chatPrefs?.runningSend}
          queueLength={queued.length}
          sendingQueued={agentHub.queue.busy || bufferedPayload?.state === 'sending'}
          queuedState={bufferedPayload?.state}
          queueIndex={selectedIndex}
          onQueueIndexChange={setQueueIndex}
          promptDraft={promptDraft}
          queuedPrompt={bufferedPayload?.command.text ?? ''}
          queuedAttachmentCount={bufferedPayload?.command.attachments?.length ?? 0}
          attachments={agentHub.queue.attachments}
          setAttachments={agentHub.queue.setAttachments}
          onPromptDraftChange={setPromptDraft}
          onSubmitPrompt={handleComposerSubmit}
          onInterrupt={() => void agentHub.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')}
          onFlushQueuedNow={() => {
            if (bufferedPayload && canSteer && session.currentTurnId) void agentHub.queue.steer(bufferedPayload.id, session.currentTurnId);
          }}
          onEditQueued={async () => {
            if (!bufferedPayload || !await agentHub.queue.remove(bufferedPayload.id)) return;
            const text = bufferedPayload.command.text;
            setPromptDraft(current => current ? `${current}\n${text}` : text);
            writeSessionDraft(sessionScopeKey, draftRef.current ? `${draftRef.current}\n${text}` : text);
            agentHub.queue.setAttachments(files => [...files, ...bufferedPayload.command.attachments ?? []]);
          }}
          onCancelQueued={() => bufferedPayload && void agentHub.queue.remove(bufferedPayload.id)}
          onToast={(msg) => agentHub.pushToast?.(msg)}
        />
      </div>
    </div>
  );
});
