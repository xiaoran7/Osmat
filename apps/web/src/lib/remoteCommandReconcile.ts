/**
 * Osmat — Pure Remote v3 Command Reconciliation, Turn-Start & Steer Retry Helpers (`remoteCommandReconcile.ts`).
 * Extracted from `remoteCommandRetry.ts` to keep every file well below the 800-line ceiling while
 * isolating pure receipt/turn/steer reconciliation logic.
 * Author: Tanner
 */
import type { RemoteCommandRecord, RemoteSessionDetail } from './agenthubRemoteClient';
import { formatRemoteErrorCode, type RemoteSessionInfo } from './agenthubRemoteFold';
import { remotePermissionSettings } from './composerPermissions';
import type { OptimisticRemotePrompt } from '../state/agentHubFsm';
import { resolveEffectiveBindingStateAtMs } from '../state/sessionStateFence';

export type RemoteCommandRetryDecision =
  | { action: 'reconcile'; reason: 'in_flight' | 'committed'; status: string; turnId?: string }
  | { action: 'resend'; reason: 'detail_unavailable' | 'not_found' | 'terminal_failure' | 'indeterminate'; status?: string; errorCode?: string };

const TERMINAL_TURN_MISMATCH_CODES = new Set(['turn_changed', 'turn_not_active']);

export function isUnknownOutcomeError(errorCode?: string): boolean {
  return errorCode === 'command_outcome_unknown' || errorCode === 'indeterminate';
}

export function isTerminalTurnMismatchResult(result: {
  ok: boolean;
  status: number;
  errorCode?: string;
}): boolean {
  if (result.ok || result.status !== 409) return false;
  return TERMINAL_TURN_MISMATCH_CODES.has((result.errorCode ?? '').trim().toLowerCase());
}

export function retainUnreconciled(prompts: OptimisticRemotePrompt[], excludeId?: string): OptimisticRemotePrompt[] {
  return prompts.filter(
    (prompt, index) =>
      prompt.id !== excludeId && (index >= prompts.length - 15 || prompt.status !== 'sent' || !prompt.turnId),
  );
}

export function getSendPromptBlockReason(
  executionState: string | undefined,
  hostGen: string,
  sessionLocked: boolean,
): string | null {
  if (executionState === 'releasing_control') {
    return '会话正在释放控制权，请稍候重试';
  }
  if (!hostGen) {
    return '该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步';
  }
  if (sessionLocked) {
    return '当前会话正在发送指令，请稍候重试';
  }
  return null;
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

export function canInterruptAfterStart(
  session: RemoteSessionInfo | undefined,
  generation: string,
  _requestedAt: number,
  started: {
    ok: boolean;
    status: number;
    data: { receipt?: { result?: { turn?: { id?: string } } } } | null;
  },
): boolean {
  if (!session) return started.ok;
  if (session.hostGeneration && session.hostGeneration !== generation) return false;
  if (session.executionState === 'releasing_control') return false;
  if (!started.ok) return Boolean(session.currentTurnId?.trim());
  const turnId = started.data?.receipt?.result?.turn?.id;
  if (started.status === 202 && !turnId) return true;
  const liveTurnId = session.currentTurnId?.trim();
  if (liveTurnId) return liveTurnId === turnId;
  return true;
}

export function hasPendingAsyncStart(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'executionState'>,
  prompts: ReadonlyArray<Pick<OptimisticRemotePrompt, 'runnerId' | 'hubSessionId' | 'status' | 'turnId'>>,
): boolean {
  if (session.executionState === 'releasing_control') return false;
  return prompts.some(
    (p) =>
      p.runnerId === session.runnerId &&
      p.hubSessionId === session.hubSessionId &&
      p.status === 'sent' &&
      (!p.turnId || session.executionState === 'connecting'),
  );
}

/**
 * Returns true when an optimistic prompt is still eligible for HTTP outcome reconciliation:
 * either still `sending`, or flipped to turnless `sent` by an early SSE receipt (no confirmed `turnId`).
 * Prompts with a confirmed `turnId` are never overwritten.
 */
export function canReconcileOptimisticPrompt(
  item: Pick<OptimisticRemotePrompt, 'status' | 'turnId' | 'clientCmdId'>,
  clientCmdId?: string,
): boolean {
  if (item.status === 'sent' && Boolean(item.turnId)) return false;
  if (item.status !== 'sending' && item.status !== 'sent') return false;
  if (clientCmdId && item.clientCmdId && item.clientCmdId !== clientCmdId) return false;
  return true;
}

export function applyDispatchOutcomeToOptimisticPrompt(
  prompts: OptimisticRemotePrompt[],
  match: (item: OptimisticRemotePrompt) => boolean,
  result: {
    ok: boolean;
    status: number;
    data: { receipt?: { result?: { turn?: { id?: string } } } } | null;
    errorCode?: string;
    errorMessage?: string;
    clientCmdId?: string;
  },
  retryCommandIfUnknown: OptimisticRemotePrompt['retryCommand'],
  fallbackErrorMessage?: string,
): OptimisticRemotePrompt[] {
  return prompts.map((item) => {
    if (!match(item) || !canReconcileOptimisticPrompt(item, result.clientCmdId)) return item;
    if (result.ok) {
      return {
        ...item,
        status: 'sent',
        turnId: result.data?.receipt?.result?.turn?.id ?? item.turnId,
        errorCode: undefined,
        errorMessage: undefined,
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

export function applyAcceptedTurnStartToSessions(
  sessions: RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
  hostGen: string,
  startedAt: number,
  turnId: string | undefined,
  canApply: (session: RemoteSessionInfo, generation: string, startedAt: number, turnId?: string) => boolean,
): RemoteSessionInfo[] {
  return sessions.map((s) => {
    if (s.runnerId !== runnerId || s.hubSessionId !== hubSessionId || !canApply(s, hostGen, startedAt, turnId)) {
      return s;
    }
    const nextTurn = Boolean(turnId && !s.currentTurnId);
    const shouldStamp = !s.controlConnected || Boolean(turnId);
    const nextBindingStateAtMs = shouldStamp
      ? Math.max(resolveEffectiveBindingStateAtMs(s), Date.now())
      : s.bindingStateAtMs;
    return {
      ...s,
      controlConnected: true,
      ...(nextTurn ? { executionState: 'running', currentTurnId: turnId } : {}),
      ...(nextBindingStateAtMs !== undefined ? { bindingStateAtMs: nextBindingStateAtMs } : {}),
      ...(shouldStamp ? { bindingCursor: undefined } : {}),
    };
  });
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

export function resolveRetryPromptOptions(
  prompt: Pick<
    OptimisticRemotePrompt,
    'acquireControl' | 'expectedTurnId' | 'permissionMode' | 'model' | 'effort' | 'attachments'
  >,
  liveSession?: Pick<RemoteSessionInfo, 'currentTurnId'> | null,
): {
  acquireControl: boolean;
  expectedTurnId?: string;
  permissionMode?: OptimisticRemotePrompt['permissionMode'];
  model?: string;
  effort?: string;
  attachments?: OptimisticRemotePrompt['attachments'];
} {
  const expectedTurnId = prompt.expectedTurnId?.trim() || undefined;
  const liveTurnId = liveSession?.currentTurnId?.trim() || undefined;
  const staleExpectedTurn = Boolean(expectedTurnId && expectedTurnId !== liveTurnId);
  return {
    acquireControl: staleExpectedTurn ? true : (prompt.acquireControl ?? true),
    expectedTurnId: staleExpectedTurn ? undefined : expectedTurnId,
    ...(prompt.permissionMode ? { permissionMode: prompt.permissionMode } : {}),
    ...(prompt.model ? { model: prompt.model } : {}),
    ...(prompt.effort ? { effort: prompt.effort } : {}),
    ...(prompt.attachments && prompt.attachments.length > 0 ? { attachments: prompt.attachments } : {}),
  };
}

export function refreshSteerRetryCommand(
  prompt: Pick<
    OptimisticRemotePrompt,
    'text' | 'rawText' | 'acquireControl' | 'expectedTurnId' | 'permissionMode' | 'model' | 'effort' | 'attachments'
  >,
  command: Record<string, unknown>,
  liveTurnId?: string | null,
): Record<string, unknown> {
  if (command.action !== 'send_prompt') return command;
  const cmdExpectedTurn = typeof command.expected_turn_id === 'string' ? command.expected_turn_id.trim() : '';
  const expectedTurnId = prompt.expectedTurnId?.trim() || cmdExpectedTurn || undefined;
  if (!expectedTurnId) return command;
  const retryOpts = resolveRetryPromptOptions(
    {
      ...prompt,
      expectedTurnId,
      acquireControl: prompt.acquireControl ?? (typeof command.acquire_control === 'boolean' ? command.acquire_control : false),
    },
    { currentTurnId: liveTurnId ?? null },
  );
  if (retryOpts.expectedTurnId) return command;
  const text = typeof command.text === 'string' ? command.text : (prompt.rawText ?? prompt.text);
  const existingPermissionMode = typeof command.permission_mode === 'string' ? command.permission_mode : undefined;
  const permissionMode = existingPermissionMode ?? remotePermissionSettings(retryOpts.permissionMode).permission_mode;
  const attachments = Array.isArray(command.attachments) ? command.attachments : retryOpts.attachments;
  return buildSendPromptCommand({
    text,
    acquireControl: retryOpts.acquireControl,
    permissionMode,
    model: retryOpts.model ?? (typeof command.model === 'string' ? command.model : undefined),
    effort: retryOpts.effort ?? (typeof command.effort === 'string' ? command.effort : undefined),
    attachments,
  });
}

export function promptWithReceipt(
  item: OptimisticRemotePrompt,
  receipt: NonNullable<RemoteCommandRecord['receipt']>,
): OptimisticRemotePrompt {
  const status = receipt.status.trim().toLowerCase();
  if (status === 'accepted' || status === 'running' || status === 'succeeded') {
    const turnId = item.turnId || receipt.result?.turn?.id;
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
    (record) =>
      record?.command?.client_cmd_id === clientCmdId &&
      (!hubSessionId || !record.command.hub_session_id || record.command.hub_session_id === hubSessionId),
  );
  if (!match) {
    return { action: 'resend', reason: 'not_found' };
  }
  if (!match.receipt) {
    return { action: 'reconcile', reason: 'in_flight', status: 'running' };
  }
  const status = typeof match.receipt.status === 'string' ? match.receipt.status.trim().toLowerCase() : '';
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
