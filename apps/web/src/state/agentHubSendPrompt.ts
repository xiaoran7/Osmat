import { dispatchRemoteCommand, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { buildTakeControlCommand, isCodexNativeThreadId, isLiveWaitingExecutionState, sameProviderSessionId } from '../lib/agenthubSessionTree';
import { readIdleCodex } from '../lib/codexTakeover';
import { remotePermissionSettings } from '../lib/composerPermissions';
import { matchesPromptReceipt } from '../lib/remoteCommandReconcile';
import {
  buildOptimisticSendPromptEntry, buildSendPromptCommand, extractRemoteCommandReceipt, findRemoteSession, retainUnreconciled,
} from '../lib/remoteCommandRetry';
import { acquireDirectPromptCmdId, clearDirectPromptCmdId } from '../lib/remoteInFlightJournal';
import type { SendRemotePromptOptions, UseAgentHubActionsParams } from './agentHubActionTypes';
import { remoteUserKey, type OptimisticRemotePrompt } from './agentHubFsm';
import { rememberSentImages } from './remotePromptImages';

interface PromptDispatch extends Pick<UseAgentHubActionsParams, 'setOptimisticPrompts' | 'canonicalItems' | 'sessionsRef' | 'setSessions'> {
  target: RemoteSessionInfo;
  hostGen: string;
  localDirect: boolean;
  text: string;
  options: SendRemotePromptOptions;
  optId: string;
  selected: boolean;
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
    if (params.sameConnection() && (res.ok || res.outcome === 'not_delivered' || rejected)) {
      clearDirectPromptCmdId(runnerId, hubSessionId, clientCmdId);
    }
    return { res, command, acquireControl, startedAt, rejection: rejected ? receipt.code : undefined };
  };
  const first = params.recovery ? undefined : await send(options.expectedTurnId);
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
    confirmed = await readIdleCodex(target, AbortSignal.timeout(10_000), params.localDirect, unbound);
  } catch {
    return first;
  }
  const { runner, binding } = confirmed;
  const current = findRemoteSession(params.sessionsRef.current, runnerId, hubSessionId);
  if (!params.isCurrent() || (unbound && !runner.connectInitialPrompt) || !current?.online ||
      current.hostGeneration !== hostGen || binding.hubSessionId !== hubSessionId ||
      !sameProviderSessionId(current.providerSessionId, target.providerSessionId) || current.desktopActive ||
      (current.currentTurnId && current.currentTurnId !== options.expectedTurnId) ||
      current.executionState === 'releasing_control' || isLiveWaitingExecutionState(current.executionState) || binding.controlConnected) return first;
  params.setSessions(prev => prev.map(item => item !== current ? item : {
    ...item, currentTurnId: null, controlConnected: false, executionState: binding.executionState, bindingStateAtMs: confirmed.snapshotStartedAt,
  }));
  if (!unbound) return send();
  return send(undefined, {
    ...buildTakeControlCommand(binding, runner), ...permissions,
    ...(options.model ? { model: options.model } : {}),
    initial_prompt: { text, permission_mode: permissions.permission_mode, model: options.model, effort: options.effort || undefined, attachments: options.attachments },
  });
}
