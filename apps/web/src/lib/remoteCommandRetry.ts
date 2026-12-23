/**
 * Osmat — Remote v3 Command Status Check, Receipt Transition & Idempotent Retry Coordinator (`remoteCommandRetry.ts`).
 * Resolves unknown-outcome (`command_outcome_unknown` / `indeterminate`) prompt and launch retries
 * by querying server command state by `clientCmdId` before replaying, with a per-prompt in-flight lock.
 * Author: Tanner
 */
import {
  dispatchRemoteCommand,
  fetchRemoteSessionDetail,
  formatRemoteErrorCode,
  type RemoteCommandRecord,
  type RemoteDiscoveryCandidate,
  type RemoteRunnerInfo,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from './agenthubRemoteClient';
import { resolveWireWorkspaceId } from './agenthubSessionTree';
import type { OptimisticRemotePrompt } from '../state/agentHubFsm';

export type RemoteCommandRetryDecision =
  | { action: 'reconcile'; reason: 'in_flight' | 'committed'; status: string; turnId?: string }
  | { action: 'resend'; reason: 'detail_unavailable' | 'not_found' | 'terminal_failure' | 'indeterminate'; status?: string; errorCode?: string };

export function retainUnreconciled(prompts: OptimisticRemotePrompt[]): OptimisticRemotePrompt[] {
  return prompts.filter((prompt, index) => index >= prompts.length - 15 || prompt.status !== 'sent' || !prompt.turnId);
}

export function canApplyTurnStart(
  session: RemoteSessionInfo,
  generation: string,
  startedAt: number,
  turnId?: string,
): boolean {
  if (session.hostGeneration && session.hostGeneration !== generation) return false;
  if (session.currentTurnId) return session.currentTurnId === turnId;
  return (session.bindingStateAtMs ?? 0) <= startedAt;
}

export function applyDispatchOutcomeToOptimisticPrompt(
  prompts: OptimisticRemotePrompt[],
  match: (item: OptimisticRemotePrompt) => boolean,
  result: Pick<Awaited<ReturnType<typeof dispatchRemoteCommand>>, 'ok' | 'status' | 'data' | 'errorCode' | 'errorMessage'>,
  retryCommandIfUnknown: OptimisticRemotePrompt['retryCommand'],
  fallbackErrorMessage?: string,
): OptimisticRemotePrompt[] {
  return prompts.map((item) => {
    if (!match(item) || item.status !== 'sending') return item;
    if (result.ok) {
      return {
        ...item,
        status: 'sent',
        turnId: result.data?.receipt?.result?.turn?.id ?? item.turnId,
        retryCommand: result.status === 202 ? item.retryCommand : undefined,
      };
    }
    return {
      ...item,
      status: 'failed',
      errorCode: result.errorCode,
      errorMessage: result.errorMessage ?? fallbackErrorMessage,
      retryCommand: isUnknownOutcomeError(result.errorCode) ? retryCommandIfUnknown : undefined,
    };
  });
}

export function createOptimisticCandidateSession(
  runner: RemoteRunnerInfo,
  cand: RemoteDiscoveryCandidate,
  targetHubId: string,
): RemoteSessionInfo {
  return {
    hubSessionId: targetHubId,
    runnerId: runner.id,
    title: cand.title || targetHubId,
    agent: cand.provider || 'agent',
    workspacePath: resolveWireWorkspaceId(cand.workspacePath, runner),
    executionState: cand.executionState || 'idle',
    controlConnected: false,
    hostGeneration: runner.hostGeneration || '',
    online: runner.online,
    providerSessionId: cand.providerSessionId,
    model: cand.model,
    totalTokens: cand.totalTokens,
    lastActivityAtMs: cand.lastActivityAtMs ?? Date.now(),
    desktopActive: Boolean(cand.desktopActive),
    subagents: cand.subagents,
  };
}

export function upsertCandidateSession(
  sessions: RemoteSessionInfo[],
  session: RemoteSessionInfo,
  targetHubId: string,
  candPidLower: string,
): RemoteSessionInfo[] {
  const cleaned = sessions.filter(
    (s) =>
      !(
        s.runnerId === session.runnerId &&
        (s.hubSessionId === targetHubId ||
          s.hubSessionId === session.hubSessionId ||
          (candPidLower && s.providerSessionId?.trim().toLowerCase() === candPidLower))
      ),
  );
  return [session, ...cleaned];
}

export function applyAcceptedTurnStartToSessions(
  sessions: RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
  hostGen: string,
  startedAt: number,
  turnId: string | undefined,
  canApply: (session: RemoteSessionInfo, generation: string, startedAt: number, turnId?: string) => boolean,
): RemoteSessionInfo[] {
  return sessions.map((s) =>
    s.runnerId === runnerId && s.hubSessionId === hubSessionId && canApply(s, hostGen, startedAt, turnId)
      ? {
          ...s,
          controlConnected: true,
          ...(turnId && !s.currentTurnId ? { executionState: 'running', currentTurnId: turnId, bindingStateAtMs: Date.now() } : {}),
        }
      : s,
  );
}

export function buildLaunchWorkspaceCommands(opts: {
  workspacePath: string;
  permissions: Record<string, unknown> & { permission_mode: string };
  cleanPrompt: string;
  attachments?: unknown[];
  cleanModel: string;
  cleanEffort?: string;
  explicitAgent?: string;
  supportsAtomicInitialPrompt: boolean;
}) {
  const firstPrompt =
    opts.cleanPrompt || opts.attachments
      ? {
          text: opts.cleanPrompt,
          ...(opts.attachments ? { attachments: opts.attachments } : {}),
          ...(opts.cleanModel ? { model: opts.cleanModel } : {}),
          ...(opts.cleanEffort ? { effort: opts.cleanEffort } : {}),
          permission_mode: opts.permissions.permission_mode,
        }
      : undefined;
  const command: Record<string, unknown> = {
    action: 'connect',
    mode: 'create',
    workspace_path: opts.workspacePath,
    ...opts.permissions,
    ...(opts.cleanModel ? { model: opts.cleanModel } : {}),
    ...(opts.explicitAgent ? { agent_type: opts.explicitAgent } : {}),
    ...(opts.supportsAtomicInitialPrompt && firstPrompt ? { initial_prompt: firstPrompt } : {}),
  };
  const initialPromptCommand: Record<string, unknown> = !opts.supportsAtomicInitialPrompt && firstPrompt
    ? { action: 'send_prompt', acquire_control: true, ...firstPrompt }
    : command;
  return { firstPrompt, command, initialPromptCommand };
}

export function buildSendPromptCommand(opts: {
  text: string;
  acquireControl: boolean;
  expectedTurnId?: string;
  permissionMode: string;
  model?: string;
  effort?: string;
  attachments?: unknown[];
}): Record<string, unknown> {
  return {
    action: 'send_prompt',
    text: opts.text,
    acquire_control: opts.acquireControl,
    ...(opts.expectedTurnId
      ? { expected_turn_id: opts.expectedTurnId }
      : {
          permission_mode: opts.permissionMode,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
        }),
    ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
  };
}

export function isUnknownOutcomeError(errorCode?: string): boolean {
  return errorCode === 'command_outcome_unknown' || errorCode === 'indeterminate';
}

type ApprovalDispatchOutcome = 'confirmed' | 'pending' | 'already_resolved' | false;

function approvalDecisionKey(key: string, approved: boolean): string {
  return `${key}:${approved ? 'allow' : 'decline'}`;
}

export function getOrCreateApprovalCmdId(
  cmdIds: Map<string, string>,
  key: string,
  approved: boolean,
  createId: () => string,
): string {
  const decisionKey = approvalDecisionKey(key, approved);
  const existing = cmdIds.get(decisionKey);
  if (existing) return existing;
  const created = createId();
  cmdIds.set(decisionKey, created);
  return created;
}

function clearApprovalCmdIds(cmdIds: Map<string, string>, key: string, approved?: boolean): void {
  if (approved === undefined) {
    cmdIds.delete(approvalDecisionKey(key, true));
    cmdIds.delete(approvalDecisionKey(key, false));
    return;
  }
  cmdIds.delete(approvalDecisionKey(key, approved));
}

interface ApprovalSettlement {
  outcome: ApprovalDispatchOutcome;
  succeeded: boolean;
  tactile: 'tick' | 'light' | 'confirm' | 'reject';
  removeApproval: boolean;
  toast?: string;
}

function classifyApprovalDispatchResult(
  res: Pick<Awaited<ReturnType<typeof dispatchRemoteCommand>>, 'ok' | 'data' | 'errorCode'>,
): ApprovalDispatchOutcome {
  if (res.errorCode === 'approval_not_pending') return 'already_resolved';
  if (res.ok) return res.data?.receipt?.status === 'accepted' ? 'confirmed' : 'pending';
  if (isUnknownOutcomeError(res.errorCode)) return 'pending';
  return false;
}

export function settleApprovalDispatch(
  cmdIds: Map<string, string>,
  key: string,
  approved: boolean,
  res: Pick<Awaited<ReturnType<typeof dispatchRemoteCommand>>, 'ok' | 'data' | 'errorCode'>,
): ApprovalSettlement {
  const outcome = classifyApprovalDispatchResult(res);
  if (outcome === 'pending') {
    return { outcome, succeeded: true, tactile: 'tick', removeApproval: false };
  }
  if (outcome === 'already_resolved') {
    clearApprovalCmdIds(cmdIds, key);
    return { outcome, succeeded: true, tactile: 'light', removeApproval: true, toast: '该审批已在其他端处理或已失效' };
  }
  if (outcome === 'confirmed') {
    clearApprovalCmdIds(cmdIds, key);
    return { outcome, succeeded: true, tactile: approved ? 'confirm' : 'light', removeApproval: true };
  }
  clearApprovalCmdIds(cmdIds, key, approved);
  return { outcome: false, succeeded: false, tactile: 'reject', removeApproval: false };
}

export function promptWithReceipt(
  item: OptimisticRemotePrompt,
  receipt: NonNullable<RemoteCommandRecord['receipt']>,
): OptimisticRemotePrompt {
  const status = receipt.status.trim().toLowerCase();
  if (status === 'accepted' || status === 'running' || status === 'succeeded') {
    const turnId = receipt.result?.turn?.id ?? item.turnId;
    const nextRetry = status === 'running' ? item.retryCommand : undefined;
    return item.status === 'sent' && item.turnId === turnId && !item.errorCode && item.retryCommand === nextRetry ? item : {
      ...item, status: 'sent', turnId, errorCode: undefined, errorMessage: undefined, retryCommand: nextRetry,
    };
  }
  if (!['failed', 'rejected', 'indeterminate'].includes(status)) return item;
  // Stale receipts from an earlier interrupted attempt must never overwrite a prompt already bound to a turn.
  if (item.status === 'sent' && Boolean(item.turnId)) return item;
  const isIndeterminate = status === 'indeterminate';
  const errorCode = isIndeterminate ? 'indeterminate' : receipt.code ?? undefined;
  const nextRetry = isIndeterminate ? item.retryCommand : undefined;
  if (item.status === 'failed' && item.errorCode === errorCode && item.retryCommand === nextRetry) return item;
  return {
    ...item,
    status: 'failed',
    errorCode,
    retryCommand: nextRetry,
    errorMessage: formatRemoteErrorCode(errorCode, '远端工作站拒绝了消息'),
  };
}

export function resolveRemoteCommandRetryStatus(
  detail: Pick<RemoteSessionDetail, 'commands'> | null | undefined,
  clientCmdId: string,
  hubSessionId?: string,
): RemoteCommandRetryDecision {
  if (!detail || !Array.isArray(detail.commands)) {
    return { action: 'resend', reason: 'detail_unavailable' };
  }
  const match = detail.commands.find(
    ({ command }) =>
      command.client_cmd_id === clientCmdId &&
      (!hubSessionId || !command.hub_session_id || command.hub_session_id === hubSessionId),
  );
  if (!match) {
    return { action: 'resend', reason: 'not_found' };
  }
  if (!match.receipt) {
    return { action: 'reconcile', reason: 'in_flight', status: 'running' };
  }
  const status = match.receipt.status.trim().toLowerCase();
  const turnId = match.receipt.result?.turn?.id;
  if (status === 'accepted' || status === 'running' || status === 'succeeded' || Boolean(turnId)) {
    return { action: 'reconcile', reason: 'committed', status, ...(turnId ? { turnId } : {}) };
  }
  if (status === 'failed' || status === 'rejected') {
    return {
      action: 'resend',
      reason: 'terminal_failure',
      status,
      ...(match.receipt.code ? { errorCode: match.receipt.code } : {}),
    };
  }
  return {
    action: 'resend',
    reason: 'indeterminate',
    status,
    errorCode: match.receipt.code ?? 'indeterminate',
  };
}

export interface ExecuteUnknownOutcomeRetryParams {
  prompt: OptimisticRemotePrompt;
  inFlightIds: Set<string>;
  setOptimisticPrompts: (updater: (prev: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[]) => void;
  refreshActiveHistory: (forceFull?: boolean) => Promise<void>;
  onHaptic?: (kind: 'confirm' | 'reject') => void;
  onToast?: (message: string) => void;
  onResentAccepted?: (turnId?: string) => void;
  fetchDetail?: typeof fetchRemoteSessionDetail;
  dispatchCommand?: typeof dispatchRemoteCommand;
}

export type UnknownOutcomeRetryResult = 'reconciled' | 'resent_ok' | 'resent_failed' | 'fallback' | 'locked';

export async function executeUnknownOutcomeRetry(
  params: ExecuteUnknownOutcomeRetryParams,
): Promise<UnknownOutcomeRetryResult> {
  const {
    prompt,
    inFlightIds,
    setOptimisticPrompts,
    refreshActiveHistory,
    onHaptic,
    onToast,
    onResentAccepted,
    fetchDetail = fetchRemoteSessionDetail,
    dispatchCommand = dispatchRemoteCommand,
  } = params;
  if (!prompt.clientCmdId || inFlightIds.has(prompt.id)) return 'locked';

  inFlightIds.add(prompt.id);
  setOptimisticPrompts((prev) =>
    prev.map((item) =>
      item.id === prompt.id && item.status === 'failed'
        ? { ...item, status: 'sending', errorCode: undefined, errorMessage: undefined }
        : item,
    ),
  );

  try {
    const detail = await fetchDetail(prompt.runnerId, prompt.hubSessionId, undefined, true).catch(() => ({
      ok: false as const,
      status: 0,
      data: null,
    }));
    const decision = resolveRemoteCommandRetryStatus(detail.ok ? detail.data : null, prompt.clientCmdId, prompt.hubSessionId);
    if (decision.action === 'reconcile') {
      setOptimisticPrompts((prev) =>
        prev.map((item) =>
          item.id === prompt.id && item.status === 'sending'
            ? {
                ...item,
                status: 'sent',
                turnId: decision.turnId ?? item.turnId,
                errorCode: undefined,
                errorMessage: undefined,
                retryCommand: decision.reason === 'in_flight' ? item.retryCommand : undefined,
              }
            : item,
        ),
      );
      onHaptic?.('confirm');
      await refreshActiveHistory(true);
      return 'reconciled';
    }

    if (!prompt.retryCommand) {
      setOptimisticPrompts((prev) =>
        prev.map((item) =>
          item.id === prompt.id && item.status === 'sending'
            ? { ...item, status: 'failed', errorCode: prompt.errorCode, errorMessage: prompt.errorMessage }
            : item,
        ),
      );
      return 'fallback';
    }

    const { hostGeneration, command } = prompt.retryCommand;
    const result = await dispatchCommand(prompt.runnerId, prompt.hubSessionId, hostGeneration, command, prompt.clientCmdId);
    const turnId = result.data?.receipt?.result?.turn?.id;
    setOptimisticPrompts((prev) =>
      prev.map((item) => {
        if (item.id !== prompt.id || item.status !== 'sending') return item;
        if (result.ok) {
          return {
            ...item,
            status: 'sent',
            turnId: turnId ?? item.turnId,
            errorCode: undefined,
            errorMessage: undefined,
            retryCommand: result.status === 202 ? item.retryCommand : undefined,
          };
        }
        return {
          ...item,
          status: 'failed',
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          retryCommand: isUnknownOutcomeError(result.errorCode) ? prompt.retryCommand : undefined,
        };
      }),
    );
    onHaptic?.(result.ok ? 'confirm' : 'reject');
    if (result.ok) {
      if (result.status !== 202) onResentAccepted?.(turnId);
    } else {
      onToast?.(result.errorMessage ?? '发送远端指令失败');
    }
    await refreshActiveHistory(true);
    return result.ok ? 'resent_ok' : 'resent_failed';
  } catch (err) {
    setOptimisticPrompts((prev) =>
      prev.map((item) =>
        item.id === prompt.id && item.status === 'sending'
          ? {
              ...item,
              status: 'failed',
              errorCode: prompt.errorCode,
              errorMessage: prompt.errorMessage,
              retryCommand: prompt.retryCommand,
            }
          : item,
      ),
    );
    onHaptic?.('reject');
    onToast?.(err instanceof Error && err.message ? err.message : (prompt.errorMessage ?? '发送远端指令失败'));
    return 'resent_failed';
  } finally {
    inFlightIds.delete(prompt.id);
  }
}
