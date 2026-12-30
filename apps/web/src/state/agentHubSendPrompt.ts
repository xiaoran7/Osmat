import { dispatchRemoteCommand, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { buildTakeControlCommand, isCodexNativeThreadId, isLiveWaitingExecutionState, sameProviderSessionId } from '../lib/agenthubSessionTree';
import { readIdleCodex } from '../lib/codexTakeover';
import { remotePermissionSettings } from '../lib/composerPermissions';
import { matchesPromptReceipt } from '../lib/remoteCommandReconcile';
import {
  applyAcceptedTurnStartToSessions, applyDispatchOutcomeToOptimisticPrompt, buildOptimisticSendPromptEntry,
  buildSendPromptCommand, canApplyTurnStart, extractRemoteCommandReceipt, findRemoteSession, isUnknownOutcomeError,
  retainUnreconciled,
} from '../lib/remoteCommandRetry';
import { acquireDirectPromptCmdId, clearDirectPromptCmdId } from '../lib/remoteInFlightJournal';
import { rebindPendingRemoteSubmitDraft } from '../lib/remoteComposerDraftHandoff';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import type { SendRemotePromptOptions, UseAgentHubActionsParams } from './agentHubActionTypes';
import { remoteUserKey, transitionControlFsm, type OptimisticRemotePrompt } from './agentHubFsm';
import { settleCancelledOptimisticPrompt } from './remotePromptCancel';
import { rememberSentImages } from './remotePromptImages';

interface PromptDispatch extends Pick<UseAgentHubActionsParams, 'setOptimisticPrompts' | 'canonicalItems' | 'sessionsRef' | 'setSessions'> {
  target: RemoteSessionInfo;
  hostGen: string;
  localDirect: boolean;
  text: string;
  options: SendRemotePromptOptions;
  optId: string;
  selected: boolean;
  signal?: AbortSignal;
  sameConnection: () => boolean;
  isCurrent: () => boolean;
  dispatch: typeof dispatchRemoteCommand;
  recovery?: OptimisticRemotePrompt;
  onQueued: (clientCmdId: string) => void;
}

export async function dispatchRemotePrompt(params: PromptDispatch) {
  const { target, hostGen, text, options, optId, setOptimisticPrompts, selected, canonicalItems } = params;
  const { runnerId, hubSessionId } = target;
  const permissions = remotePermissionSettings(options.permissionMode);
  const send = async (expectedTurnId?: string, reconnect?: Record<string, unknown>) => {
    const acquireControl = !expectedTurnId && (options.acquireControl !== false || !!options.expectedTurnId);
    const command = reconnect ?? buildSendPromptCommand({
      text, acquireControl, expectedTurnId, permissionMode: permissions.permission_mode,
      model: options.model, effort: options.effort, attachments: options.attachments,
    });
    const clientCmdId = acquireDirectPromptCmdId(runnerId, hubSessionId, command);
    const startedAt = Date.now();
    rememberSentImages(runnerId, hubSessionId, clientCmdId, options.attachments);
    const entry = buildOptimisticSendPromptEntry({
      ...options, id: optId, runnerId, hubSessionId, text, clientCmdId, createdAt: startedAt,
      providerSessionId: target.providerSessionId, hostGeneration: hostGen, command, acquireControl, expectedTurnId,
      priorUserKeys: selected ? new Set(canonicalItems.filter(item => item.kind === 'user')
        .map(item => expectedTurnId ? item.id : remoteUserKey(item))) : undefined,
    });
    setOptimisticPrompts(prev => [...retainUnreconciled(prev, options.replaceOptimisticId).filter(item => item.id !== optId), entry]);
    const res = await params.dispatch(runnerId, hubSessionId, hostGen, command, clientCmdId);
    const receipt = extractRemoteCommandReceipt(res);
    const envelope = res.data ?? ('errorPayload' in res ? res.errorPayload : undefined);
    const rejected = res.outcome === 'failed' && receipt?.status === 'rejected' && receipt.client_cmd_id === clientCmdId &&
      (!envelope?.client_cmd_id || envelope.client_cmd_id === clientCmdId) &&
      (!envelope?.hub_session_id || envelope.hub_session_id === hubSessionId) && matchesPromptReceipt(entry, receipt);
    if (params.sameConnection() && (res.ok || res.outcome !== 'indeterminate')) {
      clearDirectPromptCmdId(runnerId, hubSessionId, clientCmdId);
    }
    return { res, command, acquireControl, startedAt, rejection: rejected ? receipt.code : undefined, cancelled: false };
  };
  const first = params.recovery ? undefined : await send(options.expectedTurnId);
  if (params.signal?.aborted) {
    if (first?.res.ok || isUnknownOutcomeError(first?.res.errorCode)) return first;
    return first ? { ...first, cancelled: true } : undefined;
  }
  if ((!options.expectedTurnId && options.acquireControl === false) || text.startsWith('/') ||
      !params.isCurrent() || !isCodexNativeThreadId(target.providerSessionId, target.agent) || target.parentProviderSessionId ||
      target.desktopActive || !target.online || target.hostGeneration !== hostGen) return first;
  const response = first?.res;
  if (response?.ok && response.status === 202 && response.data?.status === 'queued' &&
      response.data.client_cmd_id === response.clientCmdId && !response.data.receipt &&
      (!response.data.hub_session_id || response.data.hub_session_id === hubSessionId)) {
    params.onQueued(response.clientCmdId);
  }
  const rejection = first?.rejection ?? params.recovery?.errorCode;
  const unbound = rejection === 'session_not_bound';
  if (!unbound && !(rejection === 'session_control_lost' && options.expectedTurnId)) return first;
  let confirmed;
  try {
    const recoverySignal = params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000);
    confirmed = await readIdleCodex(target, recoverySignal, params.localDirect, unbound);
  } catch {
    return params.signal?.aborted ? (first ? { ...first, cancelled: true } : undefined) : first;
  }
  if (params.signal?.aborted) return first ? { ...first, cancelled: true } : undefined;
  const { runner, binding } = confirmed;
  const current = findRemoteSession(params.sessionsRef.current, runnerId, hubSessionId);
  if (!params.isCurrent() || (unbound && runner.connectInitialPrompt === false) || !current?.online ||
      current.hostGeneration !== hostGen || binding.hubSessionId !== hubSessionId ||
      !sameProviderSessionId(current.providerSessionId, target.providerSessionId) || current.desktopActive ||
      (current.currentTurnId && current.currentTurnId !== options.expectedTurnId) ||
      current.executionState === 'releasing_control' || isLiveWaitingExecutionState(current.executionState) || binding.controlConnected) return first;
  params.setSessions(prev => prev.map(item => item !== current ? item : {
    ...item, currentTurnId: null, controlConnected: false, executionState: binding.executionState, bindingStateAtMs: confirmed.snapshotStartedAt,
  }));
  if (!unbound) return send();
  const cleanModel = options.model?.trim() ?? '';
  return send(undefined, {
    ...buildTakeControlCommand(binding, runner), ...permissions,
    ...(cleanModel ? { model: cleanModel } : {}),
    initial_prompt: {
      text, permission_mode: permissions.permission_mode,
      ...(cleanModel ? { model: cleanModel } : {}),
      effort: options.effort || undefined, attachments: options.attachments,
    },
  });
}

type RemotePromptDispatchOutcome = NonNullable<Awaited<ReturnType<typeof dispatchRemotePrompt>>>;

export function settleRemotePromptDispatch(params: {
  sent: RemotePromptDispatchOutcome;
  optId: string;
  runnerId: string;
  hubSessionId: string;
  hostGen: string;
  stillSelected: boolean;
  options: SendRemotePromptOptions;
  setOptimisticPrompts: UseAgentHubActionsParams['setOptimisticPrompts'];
  sessionsRef: UseAgentHubActionsParams['sessionsRef'];
  setSessions: UseAgentHubActionsParams['setSessions'];
  setControlPhase: UseAgentHubActionsParams['setControlPhase'];
  refreshSnapshot: UseAgentHubActionsParams['refreshSnapshot'];
  refreshActiveHistory: UseAgentHubActionsParams['refreshActiveHistory'];
  timersRef: UseAgentHubActionsParams['timersRef'];
  onToastRef: UseAgentHubActionsParams['onToastRef'];
}): boolean {
  const {
    sent, optId, runnerId, hubSessionId, hostGen, stillSelected, options, setOptimisticPrompts,
    sessionsRef, setSessions, setControlPhase, refreshSnapshot, refreshActiveHistory, timersRef, onToastRef,
  } = params;
  const { res, command, acquireControl, startedAt, cancelled } = sent;
  if (cancelled) {
    setOptimisticPrompts((prev) => settleCancelledOptimisticPrompt(prev, optId, res.clientCmdId));
    if (stillSelected) {
      const current = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
      setControlPhase(p => transitionControlFsm(p, { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: Boolean(current?.controlConnected) }));
    }
    return false;
  }
  const errMsg = res.errorMessage ?? '发送远端指令失败';
  setOptimisticPrompts((prev) => applyDispatchOutcomeToOptimisticPrompt(prev, (it) => it.id === optId, res, { hostGeneration: hostGen, command }, errMsg));
  if (res.ok) {
    triggerTactileFeedback('confirm');
    const turnId = res.data?.receipt?.result?.turn?.id;
    if (stillSelected && acquireControl && res.status === 202) setControlPhase(phase => phase === 'acquiring' ? 'readonly' : phase);
    if (acquireControl && res.status !== 202) {
      if (stillSelected) setControlPhase(p => p === 'interrupting' ? p : transitionControlFsm(p, { type: 'CMD_OK', action: 'acquire' }));
      setSessions((prev) => applyAcceptedTurnStartToSessions(prev, runnerId, hubSessionId, hostGen, startedAt, turnId, canApplyTurnStart));
    }
    timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600);
    return true;
  }
  triggerTactileFeedback('reject');
  if (res.errorCode === 'session_control_lost' || res.errorCode === 'session_not_bound') {
    void refreshSnapshot({ silent: true, forceHello: true });
  }
  if (stillSelected && isUnknownOutcomeError(res.errorCode)) void refreshActiveHistory(true, { background: true });
  if (stillSelected) {
    const current = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
    setControlPhase(p => transitionControlFsm(p, { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: Boolean(current?.controlConnected) }));
  }
  onToastRef.current(errMsg);
  if (options.replaceOptimisticId) rebindPendingRemoteSubmitDraft(options.replaceOptimisticId, optId);
  options.onOptimisticFailed?.(optId);
  return false;
}
