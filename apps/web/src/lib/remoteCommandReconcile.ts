/**
 * Osmat — Pure Remote v3 Command Reconciliation, Turn-Start & Steer Retry Helpers (`remoteCommandReconcile.ts`).
 * Extracted from `remoteCommandRetry.ts` to keep every file well below the 800-line ceiling while
 * isolating pure receipt/turn/steer reconciliation logic.
 * Author: Tanner
 */
import type { RemoteCommandRecord, RemoteSessionDetail } from './agenthubRemoteClient';
import { formatRemoteErrorCode, type RemoteSessionInfo } from './agenthubRemoteFold';
import { sameProviderSessionId } from './agenthubSessionTree';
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

export function isTerminalFailureReceiptStatus(status?: string): boolean {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return (
    normalized === 'failed' ||
    normalized === 'rejected' ||
    normalized === 'cancelled' ||
    normalized === 'canceled'
  );
}

export function isTerminalTurnMismatchResult(result: {
  ok: boolean;
  status: number;
  errorCode?: string;
}): boolean {
  if (result.ok || (result.status !== 400 && result.status !== 409)) return false;
  return TERMINAL_TURN_MISMATCH_CODES.has((result.errorCode ?? '').trim().toLowerCase());
}

export function findRemoteSession(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
): RemoteSessionInfo | undefined {
  return sessions.find((s) => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
}

export function isNonAtomicConnectOnlyRetry(prompt: Pick<OptimisticRemotePrompt, 'retryCommand'>): boolean {
  return prompt.retryCommand?.command.action === 'connect' && !prompt.retryCommand.command.initial_prompt;
}

export function buildOptimisticSendPromptEntry(params: {
  id: string;
  runnerId: string;
  hubSessionId: string;
  providerSessionId?: string;
  text: string;
  clientCmdId: string;
  createdAt: number;
  hostGeneration: string;
  command: Record<string, unknown>;
  acquireControl: boolean;
  expectedTurnId?: string;
  priorUserKeys?: Set<string>;
  permissionMode?: OptimisticRemotePrompt['permissionMode'];
  model?: string;
  effort?: string;
  attachments?: OptimisticRemotePrompt['attachments'];
}): OptimisticRemotePrompt {
  return {
    id: params.id,
    runnerId: params.runnerId,
    hubSessionId: params.hubSessionId,
    providerSessionId: params.providerSessionId,
    text: params.text,
    rawText: params.text,
    clientCmdId: params.clientCmdId,
    createdAt: params.createdAt,
    status: 'sending',
    retryCommand: { hostGeneration: params.hostGeneration, command: params.command },
    acquireControl: params.acquireControl,
    expectedTurnId: params.expectedTurnId,
    priorUserKeys: params.priorUserKeys,
    ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.attachments?.length ? { attachments: params.attachments } : {}),
  };
}

export type ExtractedRemoteCommandReceipt = Omit<NonNullable<RemoteCommandRecord['receipt']>, 'result'> & {
  client_cmd_id?: string;
  hub_session_id?: string | null;
  result?: NonNullable<NonNullable<RemoteCommandRecord['receipt']>['result']> & {
    response_sent?: boolean;
    [key: string]: unknown;
  };
};

export interface RemoteCommandReceiptCarrier {
  data?: { receipt?: Partial<ExtractedRemoteCommandReceipt> | null } | null;
  errorPayload?: Record<string, unknown> | null;
}

export function extractRemoteCommandReceipt(
  result: RemoteCommandReceiptCarrier | null | undefined,
): ExtractedRemoteCommandReceipt | undefined {
  if (!result) return undefined;
  if (result.data?.receipt && typeof result.data.receipt === 'object') {
    return result.data.receipt as ExtractedRemoteCommandReceipt;
  }
  const raw = result.errorPayload?.receipt;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.status !== 'string') return undefined;
  return candidate as unknown as ExtractedRemoteCommandReceipt;
}

export function hasTerminalCommandReceipt(
  res: RemoteCommandReceiptCarrier | null | undefined,
  activeCmdId?: string,
): boolean {
  const receipt = extractRemoteCommandReceipt(res);
  if (!receipt) return false;
  if (receipt.client_cmd_id && activeCmdId && receipt.client_cmd_id !== activeCmdId) {
    return false;
  }
  return (
    isTerminalFailureReceiptStatus(receipt.status) ||
    (receipt.status?.trim().toLowerCase() === 'accepted' && receipt.result?.response_sent === false)
  );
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
  desktopOccupied = false,
  inFlightControlMode?: 'acquire' | 'release' | null,
): string | null {
  if (inFlightControlMode === 'release' || executionState === 'releasing_control') {
    return '会话正在释放控制权，请稍候重试';
  }
  if (inFlightControlMode === 'acquire') {
    return '会话正在接管控制权，请稍候重试';
  }
  if (desktopOccupied) {
    return 'Codex 桌面端正在占用此会话，请先在桌面端关闭或释放后再发送';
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
  if (turnId && turnId === session.failedTurnId) return false;
  if (session.currentTurnId) return session.currentTurnId === turnId;
  return (session.bindingStateAtMs ?? 0) <= startedAt;
}

export interface InterruptStartOwnership {
  startCmdId?: string;
  latestStartCmdId?: string;
  startTurnId?: string | null;
  sessionPrompts?: ReadonlyArray<Pick<OptimisticRemotePrompt, 'clientCmdId' | 'status' | 'turnId'>>;
}

function isIndeterminateStartResult(started: {
  ok: boolean;
  status: number;
  errorCode?: string;
  outcome?: string;
  data: { receipt?: { status?: string } } | null;
  errorPayload?: Record<string, unknown> | null;
}): boolean {
  if (started.ok) return false;
  if (started.outcome === 'indeterminate' || isUnknownOutcomeError(started.errorCode)) return true;
  if (started.outcome === 'failed' || started.outcome === 'not_delivered') return false;
  const receiptStatus = extractRemoteCommandReceipt(started)?.status;
  if (isTerminalFailureReceiptStatus(receiptStatus)) return false;
  return (
    started.status === 0 ||
    started.status === 408 ||
    started.status === 429 ||
    started.status === 499 ||
    (started.status >= 500 && started.status !== 501)
  );
}

function isStartSupersededByOwnership(
  liveTurnId: string | undefined,
  startedTurnId: string | undefined,
  ownership: InterruptStartOwnership | undefined,
): boolean {
  if (!ownership) return false;
  const startCmdId = ownership.startCmdId?.trim() || undefined;
  const latestStartCmdId = ownership.latestStartCmdId?.trim() || undefined;
  if (startCmdId && latestStartCmdId && latestStartCmdId !== startCmdId) return true;
  const ownPrompt = startCmdId ? ownership.sessionPrompts?.find((p) => p.clientCmdId === startCmdId) : undefined;
  const ownedTurnId = startedTurnId || ownership.startTurnId?.trim() || ownPrompt?.turnId?.trim() || undefined;
  if (ownedTurnId && liveTurnId && liveTurnId !== ownedTurnId) return true;
  if (startCmdId && ownership.sessionPrompts) {
    if (liveTurnId && ownership.sessionPrompts.some((p) => p.clientCmdId && p.clientCmdId !== startCmdId && p.turnId === liveTurnId)) {
      return true;
    }
    if (!liveTurnId && ownership.sessionPrompts.some((p) => p.clientCmdId && p.clientCmdId !== startCmdId && (p.status === 'sending' || Boolean(p.turnId)))) {
      return true;
    }
  }
  return false;
}

export function canInterruptAfterStart(
  session: RemoteSessionInfo | undefined,
  generation: string,
  _requestedAt: number,
  started: {
    ok: boolean;
    status: number;
    errorCode?: string;
    outcome?: string;
    data: { receipt?: { status?: string; result?: { turn?: { id?: string } } } } | null;
    errorPayload?: Record<string, unknown> | null;
  },
  ownership?: InterruptStartOwnership,
): boolean {
  if (!session) return started.ok;
  if (session.hostGeneration && session.hostGeneration !== generation) return false;
  if (session.executionState === 'releasing_control') return false;
  const liveTurnId = session.currentTurnId?.trim() || undefined;
  const turnId = started.data?.receipt?.result?.turn?.id?.trim() || undefined;
  if (!started.ok) {
    if (!isIndeterminateStartResult(started)) return false;
    if (!liveTurnId) return false;
    return !isStartSupersededByOwnership(liveTurnId, turnId, ownership);
  }
  if (isStartSupersededByOwnership(liveTurnId, turnId, ownership)) return false;
  if (started.status === 202 && !turnId) return true;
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

/**
 * Returns true when an active unknown-outcome retry is allowed to update an optimistic prompt:
 * permits normal `canReconcileOptimisticPrompt` states plus a prompt whose `status` was flipped
 * to `failed` by a delayed SSE receipt during the in-flight retry, provided `clientCmdId` matches
 * `activeClientCmdId` (never overwriting a confirmed `sent` prompt with a `turnId`).
 */
export function canReconcileActiveRetryPrompt(
  item: Pick<OptimisticRemotePrompt, 'status' | 'turnId' | 'clientCmdId'>,
  activeClientCmdId: string,
): boolean {
  if (canReconcileOptimisticPrompt(item, activeClientCmdId)) return true;
  if (item.status !== 'failed') return false;
  return Boolean(activeClientCmdId) && item.clientCmdId === activeClientCmdId;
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

/**
 * Reconciles the optimistic initial prompt after `launchWorkspaceSession` dispatches `connect`
 * (and optionally a separate `send_prompt` when `connectInitialPrompt === false`).
 * When a non-atomic `connect` (`launchClientCmdId`) returns an unknown outcome before `send_prompt`
 * (`promptClientCmdId`) ever runs, rebinds the optimistic prompt's `clientCmdId` to the `connect`
 * command with `launch` metadata preserved so `canReconcileOptimisticPrompt` accepts the transition
 * out of `sending` into `failed` and retry reconciles `connect` before sending the initial prompt.
 */
export function applyLaunchDispatchOutcomeToOptimisticPrompt(
  prompts: OptimisticRemotePrompt[],
  params: {
    promptClientCmdId: string;
    launchClientCmdId: string;
    supportsAtomicInitialPrompt: boolean;
    connectSucceeded: boolean;
    hostGeneration: string;
    connectCommand: Record<string, unknown>;
    initialPromptCommand: Record<string, unknown>;
    launch: NonNullable<OptimisticRemotePrompt['launch']>;
    result: {
      ok: boolean;
      status: number;
      data: { receipt?: { result?: { turn?: { id?: string } } } } | null;
      errorCode?: string;
      errorMessage?: string;
      clientCmdId?: string;
    };
    fallbackErrorMessage?: string;
  },
): OptimisticRemotePrompt[] {
  const {
    promptClientCmdId,
    launchClientCmdId,
    supportsAtomicInitialPrompt,
    connectSucceeded,
    hostGeneration,
    connectCommand,
    initialPromptCommand,
    launch,
    result,
    fallbackErrorMessage,
  } = params;
  const separate = !supportsAtomicInitialPrompt && connectSucceeded;
  if (separate || supportsAtomicInitialPrompt) {
    const promptCommand = separate ? initialPromptCommand : connectCommand;
    const next = applyDispatchOutcomeToOptimisticPrompt(
      prompts,
      (item) => item.clientCmdId === promptClientCmdId,
      result,
      { hostGeneration, command: promptCommand },
      fallbackErrorMessage,
    );
    if (!separate) return next;
    return next.map((item) =>
      item.clientCmdId === promptClientCmdId && item.launch ? { ...item, launch: undefined } : item,
    );
  }
  const reconciledCmdId = result.clientCmdId || launchClientCmdId;
  return prompts.map((item) => {
    if (item.clientCmdId !== promptClientCmdId) return item;
    if (!canReconcileOptimisticPrompt({ status: item.status, turnId: item.turnId, clientCmdId: reconciledCmdId }, result.clientCmdId)) {
      return item;
    }
    return {
      ...item,
      clientCmdId: reconciledCmdId,
      status: 'failed',
      errorCode: result.errorCode,
      errorMessage: result.errorMessage ?? fallbackErrorMessage,
      launch: item.launch ?? launch,
      retryCommand: isUnknownOutcomeError(result.errorCode) ? { hostGeneration, command: connectCommand } : undefined,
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
      ...(nextTurn ? { executionState: 'running', currentTurnId: turnId, failedTurnId: undefined } : {}),
      ...(nextBindingStateAtMs !== undefined ? { bindingStateAtMs: nextBindingStateAtMs } : {}),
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

export function matchesPromptReceipt(item: OptimisticRemotePrompt, receipt: ExtractedRemoteCommandReceipt) {
  const bound = receipt.result?.binding;
  return (!receipt.hub_session_id || receipt.hub_session_id === item.hubSessionId) &&
    (!receipt.client_cmd_id || !item.clientCmdId || receipt.client_cmd_id === item.clientCmdId) &&
    (!bound || (bound.hub_session_id === item.hubSessionId &&
      (!bound.host_generation || !item.retryCommand || bound.host_generation === item.retryCommand.hostGeneration) &&
      (!bound.provider_session_id || !item.providerSessionId || sameProviderSessionId(bound.provider_session_id, item.providerSessionId))));
}

export function promptWithReceipt(
  item: OptimisticRemotePrompt,
  receipt: ExtractedRemoteCommandReceipt,
): OptimisticRemotePrompt {
  if (!matchesPromptReceipt(item, receipt)) return item;
  const status = receipt.status.trim().toLowerCase();
  if (status === 'accepted' || status === 'running' || status === 'succeeded') {
    const turnId = item.turnId || receipt.result?.turn?.id;
    const nextRetry = status === 'running' ? item.retryCommand : undefined;
    return item.status === 'sent' && item.turnId === turnId && !item.errorCode && item.retryCommand === nextRetry ? item : {
      ...item, status: 'sent', turnId, errorCode: undefined, errorMessage: undefined, retryCommand: nextRetry, rejectedByRunner: undefined,
    };
  }
  const isTerminalFailure = isTerminalFailureReceiptStatus(status);
  const isIndeterminate = status === 'indeterminate';
  if (!isTerminalFailure && !isIndeterminate) return item;
  // Stale receipts from an earlier interrupted attempt must never overwrite a prompt already bound to a turn.
  if (item.status === 'sent' && Boolean(item.turnId)) return item;
  const isCancelled = status === 'cancelled' || status === 'canceled';
  const errorCode = isIndeterminate
    ? 'indeterminate'
    : isCancelled
      ? (receipt.code || 'command_cancelled')
      : (receipt.code ?? undefined);
  const nextRetry = isIndeterminate ? item.retryCommand : undefined;
  if (item.status === 'failed' && item.errorCode === errorCode && item.retryCommand === nextRetry) return item;
  return {
    ...item,
    status: 'failed',
    errorCode,
    rejectedByRunner: status === 'rejected' && item.status !== 'failed' && !!item.retryCommand &&
      (errorCode === 'session_not_bound' || (errorCode === 'session_control_lost' && !!item.expectedTurnId)),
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
  if (isTerminalFailureReceiptStatus(status)) {
    const isCancelled = status === 'cancelled' || status === 'canceled';
    const normalizedStatus = isCancelled ? 'cancelled' : status;
    const errorCode = match.receipt.code || (isCancelled ? 'command_cancelled' : undefined);
    return {
      action: 'resend',
      reason: 'terminal_failure',
      status: normalizedStatus,
      ...(errorCode ? { errorCode } : {}),
    };
  }
  return {
    action: 'resend',
    reason: 'indeterminate',
    status,
    errorCode: match.receipt.code ?? 'indeterminate',
  };
}
