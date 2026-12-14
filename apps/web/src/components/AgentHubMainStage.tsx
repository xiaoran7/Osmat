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
import { buildTakeControlCommand, isLiveRunningExecutionState } from '../lib/agenthubSessionTree';
import { resolveAnchoredRemoteTurnStart } from '../lib/liveTurnProgress';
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
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { AgentHubActivityGroup } from './AgentHubActivityGroup';
import {
  AgentHubComposer,
  MAX_REMOTE_ATTACHMENTS,
  type AgentHubComposerSubmitPayload,
  type RemoteAttachmentPayload,
} from './AgentHubComposer';
import { AgentHubMessageCard } from './AgentHubMessageCard';
import { AgentHubSwarmPanel } from './AgentHubSwarmPanel';
import { AgentHubApprovalCard } from './AgentHubApprovalCard';
import { IconAlertFence, IconPlay } from './Icons';
import { LiveTurnProgress } from './LiveTurnProgress';

export interface AgentHubMainStageProps {
  agentHub: AgentHubGlobalStore;
  session: RemoteSessionInfo;
  isMobile: boolean;
  chatPrefs?: OsmatChatUiPrefs;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop'];
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

export { buildTurnRenderBlocks };

export const AgentHubMainStage = memo(function AgentHubMainStage({
  agentHub,
  session,
  isMobile,
  chatPrefs,
  onOpenDesktop,
  onScroll,
}: AgentHubMainStageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const sessionScopeKey = `ah:${session.runnerId}::${session.hubSessionId}`;

  const showReasoning = chatPrefs?.showReasoning === true;
  const showToolActivity = chatPrefs?.showToolActivity !== false;
  const mergeAdjacentTools = chatPrefs?.mergeAdjacentTools !== false;

  const [promptDraft, setPromptDraft] = useState<string>(() => readSessionDraft(sessionScopeKey));
  const [bufferedPayload, setBufferedPayload] = useState<AgentHubComposerSubmitPayload | null>(null);
  const bufferedPayloadRef = useRef<AgentHubComposerSubmitPayload | null>(null);
  bufferedPayloadRef.current = bufferedPayload;
  const [restoredAttachments, setRestoredAttachments] = useState<{ items: RemoteAttachmentPayload[]; seq: number } | null>(null);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string[]>>({});
  const [questionCustom, setQuestionCustom] = useState<Record<string, string>>({});
  const [promptAnchorEpoch, setPromptAnchorEpoch] = useState<number>(0);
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
  const isRemoteRunning = Boolean(
    session.online &&
      (isLiveRunningExecutionState(session.executionState) || Boolean(session.desktopActive && !isControlled)),
  );

  const liveProgressItems = useMemo(
    () => (showToolActivity ? activeItems : activeItems.filter((it) => it.kind !== 'tool')),
    [activeItems, showToolActivity],
  );

  const { turns, latestUserTurnIndex } = useMemo(
    () => {
      const items = session.agent === 'codex' ? activeItems.map(codexDisplayItem) : activeItems;
      const grouped = groupVisibleIntoTurns(items, 0, (item) => item.kind === 'user');
      const turns = grouped.turns.map(turn => ({
        ...turn, blocks: buildTurnRenderBlocks(turn.items, { mergeAdjacentTools, showReasoning, showToolActivity }),
      })).filter(turn => turn.blocks.length > 0);
      return { turns, latestUserTurnIndex: grouped.latestUserTurnIndex };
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
    isMobile,
    hasItems: turns.length > 0,
    isLoading: loadingHistory && turns.length === 0,
    isStreaming: isRemoteRunning || agentHub.hasPendingOptimisticPrompt,
    contentVersion,
    latestUserTurnIndex,
    promptAnchorEpoch,
    promptSelector: '.ah-msg-row.is-user',
  });

  useEffect(() => {
    const timer = window.setTimeout(() => writeSessionDraft(sessionScopeKey, promptDraft), 180);
    return () => window.clearTimeout(timer);
  }, [promptDraft, sessionScopeKey]);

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
  const canDeliverNow = canSendToRunner && !isRemoteRunning && !releasing && !agentHub.hasPendingOptimisticPrompt;
  const canSendGoalNow = codexGoal && session.controlConnected && canSendToRunner;

  const dispatchPayload = useCallback(
    async (payload: AgentHubComposerSubmitPayload) => {
      setPromptAnchorEpoch((n) => n + 1);
      await agentHub.sendOptimisticPrompt(payload.prompt, {
        acquireControl: true,
        model: payload.model,
        permissionMode: payload.permissionMode,
        effort: payload.effort,
        attachments: payload.attachments,
      });
    },
    [agentHub],
  );

  useEffect(() => {
    if (!bufferedPayload || !canDeliverNow) return;
    const next = bufferedPayload;
    setBufferedPayload(null);
    void dispatchPayload(next);
  }, [bufferedPayload, canDeliverNow, dispatchPayload]);

  const handleStageScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      viewportStage.handleHostScroll(event.currentTarget);
      onScroll?.(event);
    },
    [onScroll, viewportStage.handleHostScroll],
  );

  const handleComposerSubmit = useCallback(
    async (payload: AgentHubComposerSubmitPayload) => {
      setPromptDraft('');
      writeSessionDraft(sessionScopeKey, '');
      if (canSendGoalNow && isCodexGoalCommand(payload.prompt)) {
        await dispatchPayload(payload);
        return;
      }
      if (!canDeliverNow) {
        const hadQueued = Boolean(bufferedPayloadRef.current);
        setBufferedPayload((prev) => {
          if (!prev) return payload;
          const nextPrompt = [prev.prompt.trim(), payload.prompt.trim()].filter(Boolean).join('\n\n');
          const mergedAttachments = [
            ...(prev.attachments ?? []),
            ...(payload.attachments ?? []),
          ].slice(0, MAX_REMOTE_ATTACHMENTS);
          return {
            prompt: nextPrompt,
            model: payload.model ?? prev.model,
            permissionMode: payload.permissionMode ?? prev.permissionMode,
            effort: payload.effort ?? prev.effort,
            attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
          };
        });
        if (hadQueued) {
          agentHub.pushToast?.(isEn ? 'Appended to pending queue' : '已追加合并到待发区');
        }
        triggerTactileFeedback('tick');
        return;
      }
      await dispatchPayload(payload);
    },
    [agentHub, canDeliverNow, canSendGoalNow, dispatchPayload, isEn, sessionScopeKey],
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
  const canRelease = isControlled && resolvedRunner?.sessionRelease !== false &&
    !isRemoteRunning && !session.currentTurnId && !activePendingApprovals.length && !activePendingQuestions.length;
  const release = () => void agentHub.sendSessionCommand({ action: 'release_control' }, isEn ? 'Release control' : '释放控制权');
  const writerRecovery = () => {
    if (releasing || !canSendToRunner || isRemoteRunning) return undefined;
    if (canRelease) return { label: isEn ? 'Release' : '释放控制权', run: release };
    if (!resolvedRunner?.localDirect && onOpenDesktop) {
      return { label: isEn ? 'Open desktop' : '去远控释放', run: () => onOpenDesktop({
        deviceKey: session.runnerId, runnerId: session.runnerId, deviceName: runnerLabel,
        online: session.online, runningTaskCount: agentHub.sessions.filter(item =>
          item.runnerId === session.runnerId && isLiveRunningExecutionState(item.executionState)).length,
      }) };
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
  const renderProgress = (streamingAnswer: boolean) => (
    <LiveTurnProgress
      items={liveProgressItems}
      eventPlanSteps={agentHub.activePlanSteps}
      activeTurnKey={activeTurnKey}
      startedAtMs={remoteTurnStartedAtMs}
      isTurnExecuting={isRemoteRunning || waitingForReply}
      awaitingPromptDelivery={!isRemoteRunning && !waitingForReply && agentHub.hasPendingOptimisticPrompt}
      isolateEmptyTurn={agentHub.hasPendingOptimisticPrompt}
      hasPendingInterventions={activePendingApprovals.length > 0 || activePendingQuestions.length > 0}
      isStreamingAssistant={streamingAnswer}
      retryingText={!agentHub.browserOnline
        ? (isEn ? 'Offline · waiting for network…' : '网络离线 · 等待重连…')
        : disconnected && !localOnline ? (isEn ? 'Reconnecting…' : '正在重连实时流…') : null}
      fallbackLabel={disconnected && localOnline ? (isEn ? 'Live syncing locally…' : '本机实时同步中…') : null}
    />
  );

  return (
    <div className="ah-stage-root">
      <div className="remote-session-view">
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
              ) : isRemoteRunning ? renderProgress(false) : (
                <div className="ah-idle-empty-hint" role="status">
                  <span>{isEn ? 'Send a message below to start.' : '输入指令开始对话'}</span>
                </div>
              )
            ) : (
              <div className="ah-timeline-list" role="log" aria-live="polite">
                {turns.map((turn, turnIdx) => {
                  const isLastTurn = turnIdx === turns.length - 1;
                  const isSettledTurn = turns.length > 3 && turnIdx < turns.length - 2;
                  const isStageActive =
                    turn.isUserTurn &&
                    viewportStage.activeStageTurnIndex !== null &&
                    turn.turnIndex === viewportStage.activeStageTurnIndex;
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
                  const isStreamingAssistant =
                    isLastTurn && isRemoteRunning && lastBlock?.kind === 'message' &&
                    lastBlock.item.kind === 'assistant' && lastBlock.optimisticMeta?.phase !== 'commentary' &&
                    activeItems.at(-1)?.kind === 'assistant' &&
                    Boolean(splitThinkingContent(lastBlock.answerText ?? lastBlock.item.text, true).cleanText.trim());

                  return (
                    <div
                      key={turn.key}
                      className={`ah-turn-group${isStageActive ? ' is-stage-active' : ''}`}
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
                        const settled = isSettledTurn && !meta?.optimisticStatus;
                        const hasRunningTurnTool = turn.items.some((it) => it.kind === 'tool' && it.status === 'running');
                        const hasLivePlanStep = agentHub.activePlanSteps.some((s) => s.status === 'in_progress');
                        const isStreamingLast =
                          isRemoteRunning &&
                          isLastTurn &&
                          blockIdx === turnBlocks.length - 1 &&
                          !hasRunningTurnTool &&
                          !hasLivePlanStep;
                        const turnPromptText =
                          turn.items.find((it) => it.kind === 'user')?.text.trim() ?? '';
                        const isContinuationAssistant =
                          block.item.kind === 'assistant' &&
                          firstAssistantBlockIdx >= 0 &&
                          blockIdx > firstAssistantBlockIdx;
                        return (
                          <AgentHubMessageCard
                            key={block.key}
                            item={block.item}
                            missingImageCount={meta?.missingImageCount}
                            answerTextOverride={block.answerText}
                            agent={session.agent}
                            runnerLabel={runnerLabel}
                            isStreaming={isStreamingLast}
                            settled={settled}
                            isEn={isEn}
                            showReasoning={showReasoning}
                            isContinuation={isContinuationAssistant}
                            showFooterActions={isContinuationAssistant && blockIdx === lastAssistantBlockIdx && !(isLastTurn && isRemoteRunning)}
                            optimisticStatus={meta?.optimisticStatus}
                            optimisticId={meta?.optimisticId}
                            optimisticError={meta?.optimisticError}
                            durationMs={meta?.durationMs}
                            recoveryAction={meta?.optimisticErrorCode === 'native_writer_busy' ? writerRecovery() : undefined}
                            onRetryOptimistic={(optId) => {
                              setPromptAnchorEpoch((n) => n + 1);
                              void agentHub.retryOptimisticPrompt(optId);
                            }}
                            onDismissOptimistic={(optId) => agentHub.dismissOptimisticPrompt(optId)}
                            onRetryPrompt={
                              block.item.kind === 'assistant' && turnPromptText
                                ? () => void handleComposerSubmit({ prompt: turnPromptText })
                                : undefined
                            }
                            retryDisabled={!canSendToRunner || isRemoteRunning || releasing}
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

          {turns.length > 0 ? (
            <div
              className={`chat-bottom-cushion${viewportStage.useInitialScrollTarget ? ' is-initial-scroll-target' : ''}`}
              aria-hidden="true"
            />
          ) : null}
        </div>

        {viewportStage.showScrollToBottom && activeItems.length > 0 ? (
          <button
            type="button"
            className="remote-scroll-bottom-btn"
            onClick={viewportStage.scrollToBottom}
          >
            {isRemoteRunning ? <span className="remote-scroll-bottom-live-dot" aria-hidden="true" /> : null}
            <span>{isEn ? 'Jump to latest' : '回到底部'}</span>
          </button>
        ) : null}
      </div>

      <div className="remote-composer-dock ah-composer-dock">
        <div className="ah-interventions">
          {activePendingApprovals.map(approval => (
            <AgentHubApprovalCard key={approval.approvalId} approval={approval} session={session} agentHub={agentHub} isEn={isEn} />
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
        <AgentHubComposer
          session={session}
          runnerLabel={runnerLabel}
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
          promptDraft={promptDraft}
          queuedPrompt={bufferedPayload?.prompt ?? ''}
          queuedAttachmentCount={bufferedPayload?.attachments?.length ?? 0}
          restoredAttachments={restoredAttachments}
          onPromptDraftChange={setPromptDraft}
          onSubmitPrompt={handleComposerSubmit}
          onInterrupt={() => void agentHub.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')}
          onFlushQueuedNow={() => {
            if (!bufferedPayload) return;
            setBufferedPayload(null);
            void dispatchPayload(bufferedPayload);
          }}
          onEditQueued={() => {
            if (!bufferedPayload) return;
            setPromptDraft(bufferedPayload.prompt);
            const attachments = bufferedPayload.attachments;
            if (attachments?.length) {
              setRestoredAttachments(prev => ({ items: attachments, seq: (prev?.seq ?? 0) + 1 }));
            }
            setBufferedPayload(null);
          }}
          onCancelQueued={() => setBufferedPayload(null)}
          onToast={(msg) => agentHub.pushToast?.(msg)}
        />
      </div>
    </div>
  );
});
