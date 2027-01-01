/**
 * Osmat — AgentHub Remote v3 Command, Launch, Optimistic Prompt & Intervention Write Actions (`useAgentHubActions.ts`).
 * Extracted from `useAgentHubStore.ts` for clean separation of read/SSE synchronization and write-side command fencing.
 * - Track pending commands per session so a stop can follow its own start across navigation.
 * - Never resurrects already-resolved approvals on HTTP command error.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  dispatchRemoteCommand,
  makeClientCmdId,
  type RemoteDiscoveryCandidate,
  type RemotePendingApproval,
  type RemotePendingQuestion,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { releaseSessionControl, takeOverIdleCodex, type ConfirmedControlSession, type ControlProgress } from '../lib/codexTakeover';
import {
  commitConfirmedControl, createControlTransitionFence, getControlTransitionBlockReason,
  getLiveSessionPromptBlockReason, getLiveSessionWriteBlockReason, isSameActiveRemoteTarget,
  migrateNativeWriterBusyPrompts, resolveControlPhaseAfterCancel, resolveLivePromptWriteGuard,
} from '../lib/codexControlView';
import {
  applyLaunchDispatchOutcomeToOptimisticPrompt, buildLaunchWorkspaceCommands, canApplyTurnStart,
  canInterruptAfterStart, createUnknownOutcomeRetryCallbacks, createUnknownOutcomeRetryFences,
  executeUnknownOutcomeRetry, findRemoteSession, getOrCreateApprovalCmdId, hasPendingAsyncStart,
  isNonAtomicConnectOnlyRetry, isUnknownOutcomeError, resolveLiveRetryHostGeneration,
  resolveRetryPromptOptions, retainUnreconciled, settleApprovalDispatch,
} from '../lib/remoteCommandRetry';
import {
  createOptimisticCandidateSession, executeCandidateConnect, migrateCandidateHubWithDockHandoff,
  migrateRemoteHubIdentityState, prunePendingCandidateSessions, resolvePendingCandidatePlan,
  upsertCandidateSession, type PendingCandidateConnect,
} from '../lib/remoteCandidateConnect';
import { clearDirectPromptFromList } from '../lib/remoteInFlightJournal';
import { dispatchRemotePrompt, settleRemotePromptDispatch } from './agentHubSendPrompt';
import { createPromptCancelRegistry } from './remotePromptCancel';
import { resolveWireWorkspaceId } from '../lib/agenthubSessionTree';
import { findRemoteModel, resolveRemoteAgentModelOptions, resolveRemoteEffort } from '../lib/agenthubWorkspaceFormat';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { rememberSentImages } from './remotePromptImages';
import {
  applyBindingUpdatesToSessions, approvalAttemptKey, clearApprovalCommandAttempts, clearQuestionCommandAttempts,
  getApprovalDispatchBlockReason, getQuestionDispatchBlockReason, questionAttemptKey, rememberApprovalCommandAttempt,
  rememberQuestionCommandAttempt, removeApproval, removeQuestion, transitionControlFsm,
  type OptimisticRemotePrompt,
} from './agentHubFsm';
import { DEFAULT_PERMISSION, remotePermissionSettings } from '../lib/composerPermissions';
import { isLaunchWorkspaceOversized, REMOTE_PAYLOAD_TOO_LARGE_ZH } from '../lib/composerSubmitPreflight';
import { rememberedFolderLaunch, rememberRemoteSession } from './useRemoteComposerPreferences';
import { buildSessionDraftScopeKey } from './useSharedDraft';
import {
  clearAllQuestionDrafts, deleteQuestionDraft, getOrCreateQuestionCmdId, settleQuestionDispatch,
  type QuestionAnswerOutcome,
} from './questionDraftStore';
import type { ActiveRemoteTarget, LaunchWorkspaceOptions, SendRemotePromptOptions, UseAgentHubActionsParams } from './agentHubActionTypes';

export { canApplyTurnStart };
export type { ActiveRemoteTarget, LaunchWorkspaceOptions, SendRemotePromptOptions, UseAgentHubActionsParams };

interface PendingCommand extends ActiveRemoteTarget {
  startId?: string;
  request: ReturnType<typeof dispatchRemoteCommand>;
}

export function useAgentHubActions(params: UseAgentHubActionsParams) {
  const {
    runners, sessionsRef, navigationEpochRef, connectionEpochRef, activeTargetRef, activeSession, activeRunner,
    canonicalItems, optimisticPrompts, setOptimisticPrompts, setSessions, setActiveTarget, setControlPhase,
    setGlobalApprovals, setGlobalQuestions, refreshSnapshot, refreshActiveHistory, idempotencyRef, timersRef,
    onToastRef, migrateAttachments, draftScope, fallbackOsmatModels,
  } = params;

  const [launchingKey, setLaunchingKey] = useState<string | null>(null);
  const [commands, setCommands] = useState<PendingCommand[]>([]);
  const [resolvingIds, setResolvingIds] = useState<Set<string>>(() => new Set());
  const retryingPromptIdsRef = useRef<Set<string>>(new Set());
  const sendingPromptSessionsRef = useRef<Set<string>>(new Set());
  const controlTransitionRef = useRef(createControlTransitionFence());
  const queuedPrompt = useRef<{ id: string; runnerId: string; hubSessionId: string; epoch: number; connEpoch: number; hostGen: string } | null>(null);
  const promptCancelRef = useRef(createPromptCancelRegistry());
  const approvalCmdIdsRef = useRef<Map<string, string>>(new Map());
  const candidateCmdIdsRef = useRef<Map<string, PendingCandidateConnect>>(new Map());
  const latestStartCmdBySessionRef = useRef<Map<string, string>>(new Map());
  const optimisticPromptsRef = useRef(optimisticPrompts);
  optimisticPromptsRef.current = optimisticPrompts;
  const fallbackConnectionEpochRef = useRef<number>(0);
  const activeConnectionEpochRef = connectionEpochRef ?? fallbackConnectionEpochRef;
  const fallbackActiveTargetRef = useRef<ActiveRemoteTarget | null>(null);
  fallbackActiveTargetRef.current = activeSession ? { runnerId: activeSession.runnerId, hubSessionId: activeSession.hubSessionId } : null;
  const currentTargetRef = activeTargetRef ?? fallbackActiveTargetRef;
  const activeCommands = commands.filter(item =>
    item.runnerId === activeSession?.runnerId && item.hubSessionId === activeSession.hubSessionId);
  const start = activeCommands.find(item => item.startId);
  const resetActionState = useCallback(() => {
    setCommands((prev) => (prev.length === 0 ? prev : []));
    setResolvingIds((prev) => (prev.size === 0 ? prev : new Set()));
    setLaunchingKey(null);
    retryingPromptIdsRef.current.clear();
    sendingPromptSessionsRef.current.clear();
    controlTransitionRef.current.clear();
    queuedPrompt.current = null;
    promptCancelRef.current.clear();
    approvalCmdIdsRef.current.clear();
    latestStartCmdBySessionRef.current.clear();
    clearApprovalCommandAttempts();
    clearQuestionCommandAttempts();
    clearAllQuestionDrafts();
    if (candidateCmdIdsRef.current.size > 0) {
      sessionsRef.current = prunePendingCandidateSessions(sessionsRef.current, candidateCmdIdsRef.current);
      candidateCmdIdsRef.current.clear();
    }
  }, [sessionsRef]);
  const dispatch = useCallback((...args: Parameters<typeof dispatchRemoteCommand>) => {
    const [runnerId, hubSessionId, , command, id] = args;
    const epoch = activeConnectionEpochRef.current;
    const startsTurn = (command.action === 'connect' && command.initial_prompt) ||
      (command.action === 'send_prompt' && !command.expected_turn_id);
    if (startsTurn && id) {
      latestStartCmdBySessionRef.current.set(`${runnerId}::${hubSessionId}`, id);
    }
    const request = dispatchRemoteCommand(...args);
    const pending = { runnerId, hubSessionId, request, startId: startsTurn ? id : undefined };
    setCommands(prev => [...prev, pending]);
    return request.finally(() => {
      if (epoch === activeConnectionEpochRef.current) {
        setCommands(prev => prev.filter(item => item !== pending));
      }
    });
  }, [activeConnectionEpochRef]);

  const launchWorkspaceSession = useCallback(
    async (
      runner: RemoteRunnerInfo,
      workspacePath: string,
      label: string,
      opts: LaunchWorkspaceOptions | undefined = rememberedFolderLaunch(runner, workspacePath, fallbackOsmatModels),
    ) => {
      if (!runner.hostGeneration) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation）');
        return null;
      }
      const guardKey = `launch:${runner.id}:${workspacePath}:${opts?.agentType ?? ''}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return null;
      const connEpoch = activeConnectionEpochRef.current;
      const navEpoch = ++navigationEpochRef.current;
      const newHubId = `hub_${makeClientCmdId().replace(/-/g, '').slice(0, 12)}`;
      const launchCmdId = makeClientCmdId();
      const cleanPrompt = opts?.initialPrompt?.trim() ?? '';
      const attachments = opts?.attachments?.length ? opts.attachments : undefined;
      const cleanModel = opts?.model?.trim() ?? '';
      const cleanEffort = resolveRemoteEffort(runner, opts?.agentType, cleanModel, opts?.effort, fallbackOsmatModels);
      const cleanPerm = opts?.permissionMode ?? DEFAULT_PERMISSION;
      const permissions = remotePermissionSettings(cleanPerm);
      const supportsAtomicInitialPrompt = runner.connectInitialPrompt !== false;
      const explicitAgent = opts?.agentType && opts.agentType !== 'auto' ? opts.agentType : undefined;
      const resolvedWs = resolveWireWorkspaceId(workspacePath, runner);
      const { firstPrompt, command, initialPromptCommand } = buildLaunchWorkspaceCommands({
        workspacePath: resolvedWs,
        permissions,
        cleanPrompt,
        attachments,
        cleanModel,
        cleanEffort,
        explicitAgent,
        supportsAtomicInitialPrompt,
      });
      setLaunchingKey(runner.id);
      let succeeded = false;
      try {
        const hostGeneration = runner.hostGeneration;
        const firstId = supportsAtomicInitialPrompt ? launchCmdId : makeClientCmdId();
        if (isLaunchWorkspaceOversized({
          launchCmdId, firstId, hubSessionId: newHubId, hostGeneration,
          command, initialPromptCommand, supportsAtomicInitialPrompt, hasFirstPrompt: Boolean(firstPrompt),
        })) {
          triggerTactileFeedback('reject');
          onToastRef.current(REMOTE_PAYLOAD_TOO_LARGE_ZH);
          return null;
        }
        const open = () => {
          if (navEpoch !== navigationEpochRef.current) return;
          const custom = Boolean(cleanModel && explicitAgent &&
            !findRemoteModel(resolveRemoteAgentModelOptions(runner, explicitAgent, { fallbackOsmatModels }), cleanModel));
          rememberRemoteSession(runner.id, newHubId, { model: cleanModel, custom, effort: cleanEffort, permissionMode: cleanPerm });
          if (opts?.onOpen) opts.onOpen(runner.id, newHubId);
          else setActiveTarget({ runnerId: runner.id, hubSessionId: newHubId });
        };
        const showPrompt = () => {
          rememberSentImages(runner.id, newHubId, firstId, attachments);
          setOptimisticPrompts(prev => [...retainUnreconciled(prev), {
            id: `opt_${firstId}`, runnerId: runner.id, hubSessionId: newHubId,
            text: cleanPrompt, rawText: cleanPrompt, clientCmdId: firstId, createdAt: Date.now(),
            status: 'sending', acquireControl: true,
            retryCommand: { hostGeneration, command: initialPromptCommand },
            model: cleanModel, effort: cleanEffort, permissionMode: cleanPerm, attachments,
            launch: { workspacePath, label, agentType: explicitAgent },
          }]);
        };
        const openedEarly = Boolean(firstPrompt && supportsAtomicInitialPrompt && opts?.onOpen);
        let cleared = false;
        if (openedEarly) {
          showPrompt();
          open();
          opts?.onPromptDispatched?.();
          cleared = true;
        }
        const openedEpoch = navigationEpochRef.current;
        const created = await dispatch(runner.id, newHubId, hostGeneration, command, launchCmdId);
        if (connEpoch !== activeConnectionEpochRef.current) return null;
        succeeded = created.ok || isUnknownOutcomeError(created.errorCode);
        if (!openedEarly && !succeeded) {
          triggerTactileFeedback('reject');
          onToastRef.current(created.errorMessage ?? '远端新建会话失败');
          return null;
        }
        if (!openedEarly) {
          if (firstPrompt) showPrompt();
          open();
        }
        if (firstPrompt) {
          const separate = !supportsAtomicInitialPrompt && created.ok;
          const promptCommand = separate ? initialPromptCommand : command;
          if (!cleared && (separate || (supportsAtomicInitialPrompt && succeeded))) opts?.onPromptDispatched?.();
          const result = separate
            ? await dispatch(runner.id, newHubId, hostGeneration, promptCommand, firstId) : created;
          if (connEpoch !== activeConnectionEpochRef.current) return null;
          setOptimisticPrompts((prev) =>
            applyLaunchDispatchOutcomeToOptimisticPrompt(prev, {
              promptClientCmdId: firstId,
              launchClientCmdId: launchCmdId,
              supportsAtomicInitialPrompt,
              connectSucceeded: created.ok,
              hostGeneration,
              connectCommand: command,
              initialPromptCommand,
              launch: { workspacePath, label, agentType: explicitAgent },
              result,
            }),
          );
        } else if (!created.ok) {
          onToastRef.current(created.errorMessage ?? '未收到工作站回执');
        }
        triggerTactileFeedback(created.ok ? 'confirm' : 'reject');
        if (openedEarly && succeeded && openedEpoch === navigationEpochRef.current) {
          void refreshActiveHistory(true, { background: true });
        }
        timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 700);
        return newHubId;
      } catch (err) {
        if (connEpoch === activeConnectionEpochRef.current) {
          onToastRef.current(err instanceof Error ? err.message : '远端新建会话失败，请重试');
        }
        return null;
      } finally {
        if (connEpoch === activeConnectionEpochRef.current) {
          idempotencyRef.current.release(guardKey, succeeded);
          setLaunchingKey((prev) => (prev === runner.id ? null : prev));
        }
      }
    },
    [activeConnectionEpochRef, dispatch, fallbackOsmatModels, idempotencyRef, navigationEpochRef, onToastRef, refreshActiveHistory, refreshSnapshot, setActiveTarget, setOptimisticPrompts, timersRef],
  );

  const resumeCandidate = useCallback(
    async (
      runner: RemoteRunnerInfo,
      cand: RemoteDiscoveryCandidate,
      opts?: { onOptimisticOpen?: (runnerId: string, hubSessionId: string) => void },
    ) => {
      const { candPidLower, candCmdKey, pending, plan } = resolvePendingCandidatePlan({
        runner,
        cand,
        sessions: sessionsRef.current,
        pendingMap: candidateCmdIdsRef.current,
      });
      if (plan.kind === 'existing') {
        if (candCmdKey) candidateCmdIdsRef.current.delete(candCmdKey);
        if (!isSameActiveRemoteTarget(currentTargetRef.current, runner.id, plan.hubSessionId)) navigationEpochRef.current += 1;
        setActiveTarget({ runnerId: runner.id, hubSessionId: plan.hubSessionId });
        opts?.onOptimisticOpen?.(runner.id, plan.hubSessionId);
        return plan.hubSessionId;
      }
      if (!runner.hostGeneration) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
        return null;
      }
      const guardKey = `resume:${runner.id}:${cand.providerSessionId}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return null;
      const connEpoch = activeConnectionEpochRef.current;
      const targetHubId = plan.hubSessionId;
      const updateSessions = (fn: (prev: RemoteSessionInfo[]) => RemoteSessionInfo[]) => {
        sessionsRef.current = fn(sessionsRef.current);
        setSessions((prev) => {
          const next = fn(prev);
          sessionsRef.current = next;
          return next;
        });
      };
      const scheduleSnap = () => timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 700);
      setLaunchingKey(cand.providerSessionId);

      // Immediately switch main stage into loading state (zero sidebar "正在打开…" delay)
      const initialOptimisticSession = createOptimisticCandidateSession(runner, cand, targetHubId);
      updateSessions((prev) => upsertCandidateSession(prev, initialOptimisticSession, targetHubId, candPidLower));
      const prevEpoch = navigationEpochRef.current;
      setActiveTarget({ runnerId: runner.id, hubSessionId: targetHubId });
      opts?.onOptimisticOpen?.(runner.id, targetHubId);
      const navEpoch = navigationEpochRef.current === prevEpoch ? ++navigationEpochRef.current : navigationEpochRef.current;

      let succeeded = false;
      let readConnectedHistory = false;
      try {
        const outcome = await executeCandidateConnect({
          runner, cand, targetHubId, planCommand: plan.command, initialSession: initialOptimisticSession,
          candCmdKey, pending, pendingMap: candidateCmdIdsRef.current,
          isStaleConnection: () => connEpoch !== activeConnectionEpochRef.current,
          dispatchCommand: dispatch,
        });
        if (!outcome) return null;
        const stillSelected = navEpoch === navigationEpochRef.current || isSameActiveRemoteTarget(currentTargetRef.current, runner.id, targetHubId);
        if (outcome.status === 'connected') {
          succeeded = true;
          triggerTactileFeedback('confirm');
          updateSessions((prev) => upsertCandidateSession(prev, outcome.resolvedSession, targetHubId, candPidLower));
          migrateCandidateHubWithDockHandoff({
            runnerId: runner.id, fromHubSessionId: targetHubId, toHubSessionId: outcome.authoritativeHubId,
            draftScope, migrateAttachments,
          });
          scheduleSnap();
          if (!stillSelected) return null;
          readConnectedHistory = outcome.authoritativeHubId === targetHubId;
          if (!readConnectedHistory) {
            setActiveTarget({ runnerId: runner.id, hubSessionId: outcome.authoritativeHubId });
            opts?.onOptimisticOpen?.(runner.id, outcome.authoritativeHubId);
          }
          return outcome.authoritativeHubId;
        }
        if (outcome.status === 'unknown') {
          readConnectedHistory = stillSelected;
          scheduleSnap();
        } else {
          updateSessions((prev) => prev.filter((s) => !(s.runnerId === runner.id && s.hubSessionId === targetHubId)));
          if (stillSelected) {
            setActiveTarget((prev) => (prev && prev.runnerId === runner.id && prev.hubSessionId === targetHubId ? null : prev));
          }
        }
        triggerTactileFeedback('reject');
        onToastRef.current(outcome.errorMessage);
        return null;
      } finally {
        if (connEpoch === activeConnectionEpochRef.current) {
          idempotencyRef.current.release(guardKey, succeeded);
          if (readConnectedHistory) void refreshActiveHistory(false, { background: false });
          setLaunchingKey((prev) => (prev === cand.providerSessionId ? null : prev));
        }
      }
    },
    [activeConnectionEpochRef, currentTargetRef, dispatch, draftScope, idempotencyRef, migrateAttachments, navigationEpochRef, onToastRef, refreshActiveHistory, refreshSnapshot, sessionsRef, setActiveTarget, setSessions, timersRef],
  );

  const changeSessionControl = useCallback(async (
    mode: 'acquire' | 'release', signal: AbortSignal, progress: (phase: ControlProgress) => void, flushDraft?: () => void,
  ) => {
    if (!activeSession || !activeRunner?.online || activeRunner.hostGeneration !== activeSession.hostGeneration) {
      throw Error('工作站状态已变化，请刷新后重试');
    }
    const connEpoch = activeConnectionEpochRef.current;
    const epoch = navigationEpochRef.current;
    const { runnerId, hubSessionId } = activeSession;
    const fenceToken = controlTransitionRef.current.begin(runnerId, hubSessionId, mode);
    setControlPhase(p => transitionControlFsm(p, { type: mode === 'release' ? 'BEGIN_RELEASE' : 'BEGIN_ACQUIRE' }));
    try {
      const applyControl = (item: ConfirmedControlSession) => commitConfirmedControl(sessionsRef, setSessions, runnerId, item);
      const result = mode === 'release'
        ? await releaseSessionControl(activeSession, signal, progress, item => {
            if (connEpoch === activeConnectionEpochRef.current && epoch === navigationEpochRef.current && !signal.aborted) applyControl(item);
          })
        : await takeOverIdleCodex(activeSession, signal, progress, activeRunner.localDirect);
      signal.throwIfAborted();
      if (connEpoch !== activeConnectionEpochRef.current || epoch !== navigationEpochRef.current) return;
      if (!applyControl(result)) {
        setControlPhase(resolveControlPhaseAfterCancel(sessionsRef.current, runnerId, hubSessionId));
        return;
      }
      const ownerId = result.hubSessionId;
      if (ownerId !== hubSessionId) {
        migrateRemoteHubIdentityState({ runnerId, fromHubSessionId: hubSessionId, toHubSessionId: ownerId, draftScope, flushDraft, migrateAttachments, overwriteIfPresent: mode === 'acquire' });
        setOptimisticPrompts(prev => migrateNativeWriterBusyPrompts(prev, runnerId, hubSessionId, ownerId));
      }
      setControlPhase(p => transitionControlFsm(p, { type: 'CMD_OK', action: mode }));
      return ownerId;
    } catch (error) {
      if (connEpoch === activeConnectionEpochRef.current && epoch === navigationEpochRef.current) {
        setControlPhase(resolveControlPhaseAfterCancel(sessionsRef.current, runnerId, hubSessionId));
      }
      throw error;
    } finally {
      if (connEpoch === activeConnectionEpochRef.current) {
        controlTransitionRef.current.end(fenceToken);
        void refreshSnapshot({ silent: true, forceHello: true });
      }
    }
  }, [activeConnectionEpochRef, activeRunner, activeSession, draftScope, migrateAttachments, navigationEpochRef, refreshSnapshot, sessionsRef, setControlPhase, setOptimisticPrompts, setSessions]);

  const notifyWriteBlock = useCallback((reason: string | null): boolean => {
    if (!reason) return false;
    onToastRef.current(reason);
    return true;
  }, [onToastRef]);

  const sendSessionCommand = useCallback(
    async (command: Record<string, unknown>, label: string, hostGenOverride?: string) => {
      if (!activeSession) return false;
      const action = String(command.action ?? '');
      const { runnerId, hubSessionId, currentTurnId } = activeSession;
      const interrupt = action === 'interrupt';
      const liveSession = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId) ?? activeSession;
      const startingSent = hasPendingAsyncStart(liveSession, optimisticPrompts);
      if (interrupt) {
        const transitionBlock = getControlTransitionBlockReason(controlTransitionRef.current.getMode(runnerId, hubSessionId));
        if (notifyWriteBlock(transitionBlock) || liveSession.executionState === 'releasing_control') return false;
        const cancelledPrompt = promptCancelRef.current.abort(`${runnerId}::${hubSessionId}`);
        if (queuedPrompt.current?.runnerId === runnerId && queuedPrompt.current.hubSessionId === hubSessionId) {
          queuedPrompt.current = null;
        }
        if (cancelledPrompt && !start && !startingSent && !currentTurnId && !liveSession.currentTurnId) {
          setControlPhase(liveSession.controlConnected ? 'controlled' : 'readonly');
          return true;
        }
        if (!liveSession.controlConnected && !start && !startingSent) return false;
      }
      // Always prefer live runner host_generation over potentially stale bound session host_generation
      const hostGen = hostGenOverride || activeRunner?.hostGeneration || activeSession.hostGeneration || '';
      if (!hostGen) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
        return false;
      }
      const connEpoch = activeConnectionEpochRef.current;
      const epoch = navigationEpochRef.current;
      const turn = interrupt ? currentTurnId || start?.startId : '';
      const guardKey = `cmd:${runnerId}:${hubSessionId}:${action}:${turn ?? ''}`;
      if (action !== 'send_prompt' && !idempotencyRef.current.tryAcquire(guardKey)) return false;

      if (interrupt) {
        setControlPhase((p) => transitionControlFsm(p, { type: 'BEGIN_INTERRUPT' }));
      }

      let succeeded = false;
      try {
        if (interrupt && start && !currentTurnId) {
          const requestedAt = Date.now();
          const started = await start.request;
          if (connEpoch !== activeConnectionEpochRef.current) return false;
          const current = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
          const ownership = {
            startCmdId: start.startId,
            latestStartCmdId: latestStartCmdBySessionRef.current.get(`${runnerId}::${hubSessionId}`),
            sessionPrompts: optimisticPromptsRef.current.filter((p) => p.runnerId === runnerId && p.hubSessionId === hubSessionId),
          };
          if (!canInterruptAfterStart(current, hostGen, requestedAt, started, ownership)) {
            if (epoch === navigationEpochRef.current) setControlPhase(current?.controlConnected ? 'controlled' : 'readonly');
            return false;
          }
        }
        const res = await dispatch(runnerId, hubSessionId, hostGen, command);
        if (connEpoch !== activeConnectionEpochRef.current) return false;
        if (res.ok) {
          succeeded = true;
          triggerTactileFeedback('confirm');
          if (interrupt && epoch === navigationEpochRef.current) {
            setControlPhase((p) => transitionControlFsm(p, { type: 'CMD_OK', action: 'interrupt' }));
          }
          if (!interrupt) onToastRef.current(`已发送：${label}`);
          timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600);
          return true;
        }
        triggerTactileFeedback('reject');
        if (interrupt && isUnknownOutcomeError(res.errorCode)) {
          timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600);
          if (epoch === navigationEpochRef.current) void refreshActiveHistory(true, { background: true });
        }
        if (epoch === navigationEpochRef.current) {
          const current = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
          setControlPhase(p => transitionControlFsm(p, { type: 'CMD_FAIL', action: interrupt ? 'interrupt' : 'command', fallbackControlled: Boolean(current?.controlConnected) }));
        }
        onToastRef.current(res.errorMessage ?? `${label}失败`);
        return false;
      } finally {
        if (action !== 'send_prompt' && connEpoch === activeConnectionEpochRef.current) {
          idempotencyRef.current.release(guardKey, succeeded);
        }
      }
    },
    [activeConnectionEpochRef, activeRunner?.hostGeneration, activeSession, dispatch, idempotencyRef, navigationEpochRef, notifyWriteBlock, onToastRef, optimisticPrompts, refreshActiveHistory, refreshSnapshot, sessionsRef, setControlPhase, start, timersRef],
  );

  const sendOptimisticPrompt = useCallback(
    async (rawText: string, acquireOrOpts: boolean | SendRemotePromptOptions = true, target = activeSession, recovery?: OptimisticRemotePrompt) => {
      const opts: SendRemotePromptOptions =
        typeof acquireOrOpts === 'boolean' ? { acquireControl: acquireOrOpts } : acquireOrOpts;
      const text = rawText.trim();
      const hasAttachments = Boolean(opts.attachments && opts.attachments.length > 0);
      if ((!text && !hasAttachments) || !target) return false;
      const { runnerId, hubSessionId } = target;
      const sessionLockKey = `${runnerId}::${hubSessionId}`;
      const { session: liveTarget, runner, hostGen, blockReason } = resolveLivePromptWriteGuard(
        sessionsRef.current, target, runners, sendingPromptSessionsRef.current.has(sessionLockKey),
        controlTransitionRef.current.getMode(runnerId, hubSessionId),
      );
      if (notifyWriteBlock(blockReason)) return false;
      const connEpoch = activeConnectionEpochRef.current;
      sendingPromptSessionsRef.current.add(sessionLockKey);
      const cancelController = promptCancelRef.current.begin(sessionLockKey);
      try {
        const optId = recovery?.id ?? `opt_${makeClientCmdId().replace(/-/g, '').slice(0, 10)}`;
        const selected = activeSession?.runnerId === runnerId && activeSession.hubSessionId === hubSessionId;
        if (selected) queuedPrompt.current = null;
        const epoch = navigationEpochRef.current;
        const effort = recovery ? opts.effort : resolveRemoteEffort(runner, liveTarget.agent, opts.model || liveTarget.model, opts.effort, fallbackOsmatModels);
        if (!recovery && selected && !opts.expectedTurnId && opts.acquireControl !== false && !liveTarget.controlConnected) {
          setControlPhase((p) => transitionControlFsm(p, { type: 'BEGIN_ACQUIRE' }));
        }
        triggerTactileFeedback('tick');
        const sent = await dispatchRemotePrompt({
          target: liveTarget, hostGen, text, options: { ...opts, effort }, localDirect: !!runner?.localDirect,
          optId, selected, signal: cancelController.signal, setOptimisticPrompts, sessionsRef, setSessions, canonicalItems, dispatch, recovery,
          onQueued: id => { queuedPrompt.current = { id, runnerId, hubSessionId, epoch, connEpoch, hostGen }; },
          sameConnection: () => connEpoch === activeConnectionEpochRef.current,
          isCurrent: () => selected && epoch === navigationEpochRef.current && connEpoch === activeConnectionEpochRef.current &&
            (!recovery || optimisticPromptsRef.current.includes(recovery)),
        });
        if (!sent || connEpoch !== activeConnectionEpochRef.current) return false;
        return settleRemotePromptDispatch({
          sent, optId, runnerId, hubSessionId, hostGen, stillSelected: selected && epoch === navigationEpochRef.current,
          options: opts, setOptimisticPrompts, sessionsRef, setSessions, setControlPhase,
          refreshSnapshot, refreshActiveHistory, timersRef, onToastRef,
        });
      } finally {
        promptCancelRef.current.finish(sessionLockKey, cancelController);
        if (connEpoch === activeConnectionEpochRef.current) sendingPromptSessionsRef.current.delete(sessionLockKey);
      }
    },
    [activeConnectionEpochRef, canonicalItems, fallbackOsmatModels, notifyWriteBlock, runners, activeSession, dispatch, navigationEpochRef, onToastRef, refreshActiveHistory, refreshSnapshot, sessionsRef, setControlPhase, setOptimisticPrompts, setSessions, timersRef],
  );

  useEffect(() => {
    const queued = queuedPrompt.current;
    if (!queued) return;
    const prompt = optimisticPrompts.find(item => item.clientCmdId === queued.id);
    if (prompt?.retryCommand && !prompt.turnId && prompt.status !== 'failed') return;
    queuedPrompt.current = null;
    if (!prompt?.rejectedByRunner || prompt.status !== 'failed' || Date.now() - prompt.createdAt > 30_000 ||
        queued.epoch !== navigationEpochRef.current || queued.connEpoch !== activeConnectionEpochRef.current ||
        activeSession?.runnerId !== prompt.runnerId || activeSession.hubSessionId !== prompt.hubSessionId ||
        activeSession.hostGeneration !== queued.hostGen || activeSession.providerSessionId !== prompt.providerSessionId) return;
    void sendOptimisticPrompt(prompt.rawText ?? prompt.text, prompt, activeSession, prompt);
  }, [activeConnectionEpochRef, activeSession, navigationEpochRef, optimisticPrompts, sendOptimisticPrompt]);

  const dismissOptimisticPrompt = useCallback(
    (optimisticId: string) => {
      setOptimisticPrompts((prev) => clearDirectPromptFromList(prev, optimisticId));
    },
    [setOptimisticPrompts],
  );

  const retryOptimisticPrompt = useCallback(
    async (optimisticId: string) => {
      if (retryingPromptIdsRef.current.has(optimisticId)) return false;
      const found = optimisticPrompts.find((it) => it.id === optimisticId);
      if (!found || found.status !== 'failed' || found.hubSessionId !== activeSession?.hubSessionId ||
          found.runnerId !== activeSession.runnerId) return false;
      const liveSession = findRemoteSession(sessionsRef.current, found.runnerId, found.hubSessionId) ?? activeSession;
      if (isUnknownOutcomeError(found.errorCode) && found.clientCmdId) {
        const sessionLockKey = `${found.runnerId}::${found.hubSessionId}`;
        const hostGen = resolveLiveRetryHostGeneration(
          found.runnerId, runners, activeRunner, liveSession.hostGeneration, found.retryCommand?.hostGeneration,
        );
        const blockReason = getLiveSessionPromptBlockReason(
          sessionsRef.current, found.runnerId, found.hubSessionId, runners, hostGen,
          sendingPromptSessionsRef.current.has(sessionLockKey), liveSession,
          controlTransitionRef.current.getMode(found.runnerId, found.hubSessionId),
        );
        if (notifyWriteBlock(blockReason)) return false;
        const connEpoch = activeConnectionEpochRef.current;
        sendingPromptSessionsRef.current.add(sessionLockKey);
        const { isConnectionCurrent, canRefreshActiveHistory } = createUnknownOutcomeRetryFences({
          connectionEpochRef: activeConnectionEpochRef, navigationEpochRef, activeTargetRef: currentTargetRef, target: found,
        });
        let outcome: Awaited<ReturnType<typeof executeUnknownOutcomeRetry>>;
        try {
          const startedAt = Date.now();
          const { onResentAccepted, onReconciled } = createUnknownOutcomeRetryCallbacks({
            prompt: found, draftScopeKey: buildSessionDraftScopeKey(found, draftScope), hostGen, startedAt, runners,
            isConnectionCurrent, canRefreshActiveHistory, setSessions, setControlPhase,
            applyBindingUpdates: applyBindingUpdatesToSessions, transitionControl: transitionControlFsm,
            scheduleSnapshot: () => timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600),
          });
          outcome = await executeUnknownOutcomeRetry({
            prompt: found, currentHostGeneration: hostGen, inFlightIds: retryingPromptIdsRef.current, setOptimisticPrompts,
            refreshActiveHistory, isConnectionCurrent, canRefreshActiveHistory,
            getResendBlockReason: () => getLiveSessionPromptBlockReason(
              sessionsRef.current, found.runnerId, found.hubSessionId, runners, hostGen, false,
              undefined, controlTransitionRef.current.getMode(found.runnerId, found.hubSessionId),
            ),
            dispatchCommand: dispatch, onHaptic: triggerTactileFeedback,
            onToast: (message) => onToastRef.current(message), onResentAccepted, onReconciled,
          });
        } finally {
          if (connEpoch === activeConnectionEpochRef.current) sendingPromptSessionsRef.current.delete(sessionLockKey);
        }
        if (outcome === 'reconciled' || outcome === 'resent_ok') {
          if (isNonAtomicConnectOnlyRetry(found) && isConnectionCurrent()) {
            const latestSession = findRemoteSession(sessionsRef.current, found.runnerId, found.hubSessionId) ?? liveSession;
            return await sendOptimisticPrompt(found.rawText ?? found.text, {
              ...resolveRetryPromptOptions(found, latestSession),
              replaceOptimisticId: optimisticId,
            }, latestSession);
          }
          return true;
        }
        if (outcome === 'fallback' && isConnectionCurrent()) {
          if (canRefreshActiveHistory()) void refreshActiveHistory(true);
          onToastRef.current(found.errorMessage ?? '执行结果未知，请先核对对话，避免重复发送。');
        }
        return false;
      }
      retryingPromptIdsRef.current.add(optimisticId);
      try {
        if (found.launch && !activeSession.providerSessionId) {
          const runner = runners.find((item) => item.id === found.runnerId && item.online);
          if (!runner) return false;
          setOptimisticPrompts(prev => prev.map(item => item.id === found.id && item.status === 'failed'
            ? { ...item, status: 'sending', errorMessage: undefined } : item));
          const hubId = await launchWorkspaceSession(runner, found.launch.workspacePath, found.launch.label, {
            agentType: found.launch.agentType, initialPrompt: found.rawText, model: found.model,
            effort: found.effort, permissionMode: found.permissionMode, attachments: found.attachments,
          });
          if (hubId) dismissOptimisticPrompt(optimisticId);
          else setOptimisticPrompts(prev => prev.map(item => item.id === found.id && item.status === 'sending'
            ? { ...item, status: 'failed', errorCode: found.errorCode, errorMessage: found.errorMessage } : item));
          return Boolean(hubId);
        }
        return await sendOptimisticPrompt(found.rawText ?? found.text, {
          ...resolveRetryPromptOptions(found, liveSession),
          replaceOptimisticId: optimisticId,
        }, liveSession);
      } finally {
        retryingPromptIdsRef.current.delete(optimisticId);
      }
    },
    [activeConnectionEpochRef, activeRunner, activeSession, currentTargetRef, dispatch, dismissOptimisticPrompt, draftScope, launchWorkspaceSession,
      navigationEpochRef, notifyWriteBlock, onToastRef, optimisticPrompts, refreshActiveHistory, refreshSnapshot, runners, sendOptimisticPrompt,
      sessionsRef, setControlPhase, setOptimisticPrompts, setSessions, timersRef],
  );

  const resolveApproval = useCallback(
    async (approval: RemotePendingApproval, approved: boolean, runnerIdOverride?: string): Promise<'confirmed' | 'pending' | 'already_resolved' | false> => {
      const rid = runnerIdOverride || activeSession?.runnerId || '';
      const runner = runners.find((r) => r.id === rid);
      const hostGen = runner?.hostGeneration || approval.hostGeneration;
      if (!rid || !hostGen || (approval.hostGeneration && hostGen !== approval.hostGeneration)) {
        void refreshSnapshot({ silent: true, forceHello: true });
        return false;
      }
      if (notifyWriteBlock(getLiveSessionWriteBlockReason(
        sessionsRef.current, rid, approval.hubSessionId, runner, controlTransitionRef.current.getMode(rid, approval.hubSessionId),
      ))) return false;
      const key = approvalAttemptKey(rid, approval);
      const approvalBlock = getApprovalDispatchBlockReason(sessionsRef.current, rid, approval, approved);
      if (approvalBlock) {
        if (approvalBlock === 'stale') {
          setGlobalApprovals((prev) => removeApproval(prev, rid, approval.approvalId, (a) => approvalAttemptKey(rid, a) === key));
          void refreshSnapshot({ silent: true, forceHello: true });
          onToastRef.current('该审批已过期，已同步最新状态');
        }
        return false;
      }
      const guardKey = `approval:${key}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return false;

      const clientCmdId = getOrCreateApprovalCmdId(approvalCmdIdsRef.current, key, approved, makeClientCmdId);
      rememberApprovalCommandAttempt(clientCmdId, { runnerId: rid, hubSessionId: approval.hubSessionId, approvalId: approval.approvalId, hostGeneration: hostGen, turnId: approval.turnId });
      setResolvingIds((prev) => new Set(prev).add(key));
      const epoch = activeConnectionEpochRef.current;
      let succeeded = false;
      try {
        const res = await dispatch(rid, approval.hubSessionId, hostGen, {
          action: 'resolve_approval',
          approval_id: approval.approvalId,
          approved,
        }, clientCmdId);
        if (epoch !== activeConnectionEpochRef.current) return false;
        timersRef.current.schedule(`approval:${rid}`, () => {
          void refreshSnapshot({ silent: true, forceHello: true });
          void refreshActiveHistory(false, { background: true });
        }, 500);
        const settled = settleApprovalDispatch(approvalCmdIdsRef.current, key, approved, res);
        succeeded = settled.succeeded;
        triggerTactileFeedback(settled.tactile);
        if (settled.removeApproval) {
          setGlobalApprovals((prev) => removeApproval(prev, rid, approval.approvalId, (a) => approvalAttemptKey(rid, a) === key));
        }
        if (settled.toast) onToastRef.current(settled.toast);
        return settled.outcome;
      } finally {
        if (epoch === activeConnectionEpochRef.current) {
          idempotencyRef.current.release(guardKey, succeeded);
          setResolvingIds((prev) => { const next = new Set(prev); next.delete(key); return next; });
        }
      }
    },
    [activeConnectionEpochRef, activeSession, dispatch, idempotencyRef, notifyWriteBlock, onToastRef, refreshActiveHistory, refreshSnapshot, runners, sessionsRef, setGlobalApprovals, timersRef],
  );

  const answerQuestion = useCallback(
    async (question: RemotePendingQuestion, answer: string | string[], runnerIdOverride?: string): Promise<QuestionAnswerOutcome> => {
      const owner = 'runnerId' in question && typeof question.runnerId === 'string' ? question.runnerId : '';
      const rid = owner || runnerIdOverride || activeSession?.runnerId || '';
      const runner = runners.find((r) => r.id === rid);
      const hostGen = runner?.hostGeneration || question.hostGeneration;
      const guardKey = questionAttemptKey(rid, question);
      if (!rid || !question.hubSessionId || !hostGen || (runnerIdOverride && runnerIdOverride !== rid) ||
          (question.hostGeneration && hostGen !== question.hostGeneration)) {
        if (rid && question.hostGeneration && hostGen && hostGen !== question.hostGeneration) deleteQuestionDraft(guardKey);
        void refreshSnapshot({ silent: true, forceHello: true });
        onToastRef.current('缺少 Runner 上下文，请稍候自动同步');
        return 'failed';
      }
      if (notifyWriteBlock(getLiveSessionWriteBlockReason(
        sessionsRef.current, rid, question.hubSessionId, runner, controlTransitionRef.current.getMode(rid, question.hubSessionId),
      ))) return 'failed';
      if (getQuestionDispatchBlockReason(sessionsRef.current, rid, question)) {
        deleteQuestionDraft(guardKey);
        setGlobalQuestions(prev => removeQuestion(prev, rid, question.questionId, q => questionAttemptKey(rid, q) === guardKey));
        void refreshSnapshot({ silent: true, forceHello: true });
        onToastRef.current('该追问已过期，已同步最新状态');
        return 'failed';
      }
      if (!idempotencyRef.current.tryAcquire(guardKey)) return 'failed';

      const clientCmdId = getOrCreateQuestionCmdId(guardKey, answer, makeClientCmdId);
      rememberQuestionCommandAttempt(clientCmdId, { runnerId: rid, hubSessionId: question.hubSessionId, questionId: question.questionId, hostGeneration: hostGen, turnId: question.turnId });
      setResolvingIds((prev) => new Set(prev).add(guardKey));
      const epoch = activeConnectionEpochRef.current;
      let succeeded = false;
      try {
        const res = await dispatch(rid, question.hubSessionId, hostGen, {
          action: 'answer_question',
          question_id: question.questionId,
          answer,
        }, clientCmdId);
        if (epoch !== activeConnectionEpochRef.current) return 'failed';
        const settled = settleQuestionDispatch(guardKey, res);
        succeeded = settled.succeeded;
        if (settled.scheduleRefresh) {
          timersRef.current.schedule(`question:${rid}`, () => {
            void refreshSnapshot({ silent: true, forceHello: true });
            void refreshActiveHistory(false, { background: true });
          }, 500);
        }
        triggerTactileFeedback(settled.tactile);
        if (settled.removeQuestion) {
          setGlobalQuestions(prev => removeQuestion(prev, rid, question.questionId, q => questionAttemptKey(rid, q) === guardKey));
        }
        if (settled.toast) onToastRef.current(settled.toast);
        return settled.outcome;
      } finally {
        if (epoch === activeConnectionEpochRef.current) {
          idempotencyRef.current.release(guardKey, succeeded);
          setResolvingIds((prev) => { const next = new Set(prev); next.delete(guardKey); return next; });
        }
      }
    },
    [activeConnectionEpochRef, activeSession, dispatch, idempotencyRef, notifyWriteBlock, onToastRef, refreshActiveHistory, refreshSnapshot, runners, sessionsRef, setGlobalQuestions, timersRef],
  );

  const delegateOsmatToRunner = useCallback(
    async (
      runner: RemoteRunnerInfo, workspacePath: string, label: string, handoffPrompt: string,
      opts?: Pick<LaunchWorkspaceOptions, 'onPromptDispatched'>,
    ) => Boolean(await launchWorkspaceSession(runner, workspacePath, label, {
      initialPrompt: handoffPrompt.trim(), onPromptDispatched: opts?.onPromptDispatched,
    })),
    [launchWorkspaceSession],
  );

  return {
    launchingKey,
    cmdBusy: activeCommands.length > 0,
    startingTurn: !!start && activeCommands.length === 1,
    resolvingIds,
    resetActionState, launchWorkspaceSession, resumeCandidate, changeSessionControl,
    sendSessionCommand, sendOptimisticPrompt, retryOptimisticPrompt, dismissOptimisticPrompt,
    resolveApproval, answerQuestion, delegateOsmatToRunner,
  };
}
