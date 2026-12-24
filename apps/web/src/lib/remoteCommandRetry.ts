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

export type RemoteCommandDeliveryOutcome = 'executed' | 'not_delivered' | 'indeterminate' | 'failed';

const PRE_DELIVERY_5XX_CODES = new Set(['runner_offline', 'agenthub_not_configured']);
const UNKNOWN_OUTCOME_MESSAGE = '未收到工作站回执，请核对会话。重试将沿用原指令。';

export function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export interface RemoteCommandDispatchResult<TData = {
  receipt?: RemoteCommandRecord['receipt'];
  hub_session_id?: string;
  status?: string;
  client_cmd_id?: string;
  indeterminate?: boolean;
  error?: string;
}> {
  ok: boolean;
  status: number;
  data: TData | null;
  errorCode?: string;
  errorMessage?: string;
  errorPayload?: Record<string, unknown>;
  outcome: RemoteCommandDeliveryOutcome;
  clientCmdId: string;
}

export function classifyRemoteCommandResult<TData extends {
  receipt?: {
    status: string;
    code?: string | null;
    client_cmd_id?: string;
    result?: { binding?: RemoteSessionDetail['binding']; turn?: { id: string }; response_sent?: boolean; [key: string]: unknown };
  };
  hub_session_id?: string;
  status?: string;
  client_cmd_id?: string;
  indeterminate?: boolean;
  error?: string;
}>(params: {
  result: { ok: boolean; status: number; data: TData | null; errorCode?: string; errorMessage?: string; errorPayload?: Record<string, unknown> } | null;
  command: Record<string, unknown>;
  hubSessionId: string;
  clientCmdId: string;
  deliveredQuestionId: (status: unknown, result?: Record<string, unknown>) => string | undefined;
}): RemoteCommandDispatchResult<TData> {
  const { result, command, hubSessionId, clientCmdId, deliveredQuestionId } = params;
  // Once POST has been issued, a null result (mid-flight offline, abort, timeout, or transport error)
  // cannot prove non-delivery; it must be treated as indeterminate so callers reconcile by clientCmdId.
  if (!result) {
    return {
      ok: false,
      status: 0,
      data: null,
      errorCode: 'command_outcome_unknown',
      errorMessage: UNKNOWN_OUTCOME_MESSAGE,
      outcome: 'indeterminate',
      clientCmdId,
    };
  }
  if (!result.ok) {
    const lowerCode = (result.errorCode ?? '').trim().toLowerCase();
    if (result.status === 503 && PRE_DELIVERY_5XX_CODES.has(lowerCode)) {
      return { ...result, ok: false, outcome: 'not_delivered', clientCmdId };
    }
    if (result.status === 501) {
      return { ...result, ok: false, outcome: 'failed', clientCmdId };
    }
    if (result.status >= 500 || result.status === 408 || result.status === 429 || result.status === 499 || result.status < 400) {
      return {
        ok: false,
        status: result.status,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: UNKNOWN_OUTCOME_MESSAGE,
        outcome: 'indeterminate',
        clientCmdId,
      };
    }
    return { ...result, ok: false, outcome: result.status === 413 ? 'not_delivered' : 'failed', clientCmdId };
  }
  const receipt = result.data?.receipt;
  if ((receipt?.client_cmd_id && receipt.client_cmd_id !== clientCmdId) ||
      (result.data?.client_cmd_id && result.data.client_cmd_id !== clientCmdId)) {
    return {
      ok: false,
      status: result.status,
      data: null,
      errorCode: 'command_outcome_unknown',
      errorMessage: UNKNOWN_OUTCOME_MESSAGE,
      outcome: 'indeterminate',
      clientCmdId,
    };
  }
  if (receipt?.status === 'indeterminate' || result.data?.indeterminate === true || result.data?.error === 'indeterminate') {
    return { ...result, ok: false, errorCode: 'indeterminate', errorMessage: formatRemoteErrorCode('indeterminate'), outcome: 'indeterminate', clientCmdId };
  }
  if (receipt?.status === 'rejected' || receipt?.status === 'failed' ||
      (command.action === 'resolve_approval' && receipt?.result?.response_sent === false)) {
    const errorCode = receipt?.code || 'command_rejected';
    return { ...result, ok: false, errorCode, errorMessage: formatRemoteErrorCode(errorCode), outcome: 'failed', clientCmdId };
  }
  if (command.action === 'resolve_approval' &&
      ((result.data?.hub_session_id && result.data.hub_session_id !== hubSessionId) ||
       (receipt?.status === 'accepted' && (!command.approval_id || receipt.result?.approval_id !== command.approval_id)))) {
    return { ...result, ok: false, data: null, errorCode: 'approval_unconfirmed', errorMessage: '工作站尚未确认审批送达', outcome: 'failed', clientCmdId };
  }
  if (command.action === 'answer_question' &&
      (!command.question_id || deliveredQuestionId(receipt?.status, receipt?.result) !== command.question_id ||
       (result.data?.hub_session_id && result.data.hub_session_id !== hubSessionId))) {
    return { ...result, ok: false, errorCode: 'question_unconfirmed', errorMessage: '工作站尚未确认回复送达', outcome: 'failed', clientCmdId };
  }
  return { ...result, ok: true, outcome: 'executed', clientCmdId };
}

export function resolveCandidateConnectCommand(
  planCommand: Record<string, unknown> | undefined,
  cand: RemoteDiscoveryCandidate,
  runner: RemoteRunnerInfo,
): Record<string, unknown> {
  return planCommand ?? {
    action: 'connect',
    mode: 'preview',
    workspace_path: resolveWireWorkspaceId(cand.workspacePath, runner),
    provider_session_id: cand.providerSessionId,
    sandbox: 'read-only',
    approval_policy: 'untrusted',
  };
}

export function buildResolvedCandidateSession(params: {
  initial: RemoteSessionInfo;
  runner: RemoteRunnerInfo;
  cand: RemoteDiscoveryCandidate;
  targetHubId: string;
  receiptBinding?: NonNullable<RemoteSessionDetail['binding']> | null;
  responseHubSessionId?: string;
}): { authoritativeHubId: string; resolvedSession: RemoteSessionInfo } {
  const { initial, runner, cand, targetHubId, receiptBinding, responseHubSessionId } = params;
  const authoritativeHubId =
    (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
    (typeof responseHubSessionId === 'string' && responseHubSessionId) ||
    targetHubId;
  return {
    authoritativeHubId,
    resolvedSession: {
      ...initial,
      hubSessionId: authoritativeHubId,
      workspacePath: resolveWireWorkspaceId(receiptBinding?.workspace_path || cand.workspacePath, runner),
      executionState: receiptBinding?.execution_state || cand.executionState || 'idle',
      controlConnected: Boolean(receiptBinding?.control_connected),
    },
  };
}

export async function reconcileUnknownCandidateConnect(params: {
  runnerId: string;
  hubSessionId: string;
  clientCmdId: string;
  fetchDetail?: typeof fetchRemoteSessionDetail;
}): Promise<
  | { status: 'reconciled'; binding: NonNullable<RemoteSessionDetail['binding']> | null; decision: RemoteCommandRetryDecision }
  | { status: 'failed'; errorCode?: string }
  | { status: 'unknown' }
> {
  const { runnerId, hubSessionId, clientCmdId, fetchDetail = fetchRemoteSessionDetail } = params;
  if (isBrowserOffline()) return { status: 'unknown' };
  const detail = await fetchDetail(runnerId, hubSessionId, undefined, true).catch(() => ({
    ok: false as const,
    status: 0,
    data: null,
  }));
  if (!detail.ok || !detail.data) return { status: 'unknown' };
  const decision = resolveRemoteCommandRetryStatus(detail.data, clientCmdId, hubSessionId);
  if (decision.action === 'reconcile' || detail.data.binding) {
    return { status: 'reconciled', binding: detail.data.binding ?? null, decision };
  }
  if (decision.reason === 'terminal_failure') {
    return { status: 'failed', errorCode: decision.errorCode };
  }
  return { status: 'unknown' };
}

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

export function canInterruptAfterStart(
  session: RemoteSessionInfo | undefined,
  generation: string,
  requestedAt: number,
  started: Pick<Awaited<ReturnType<typeof dispatchRemoteCommand>>, 'ok' | 'status' | 'data'>,
): boolean {
  if (!session) return started.ok;
  if (session.hostGeneration && session.hostGeneration !== generation) return false;
  if (session.executionState === 'releasing_control') return false;
  if (!started.ok) return Boolean(session.currentTurnId?.trim());
  const turnId = started.data?.receipt?.result?.turn?.id;
  if (started.status === 202 && !turnId) return true;
  return canApplyTurnStart(session, generation, requestedAt, turnId);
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
  isConnectionCurrent?: () => boolean;
  canRefreshActiveHistory?: () => boolean;
  onHaptic?: (kind: 'confirm' | 'reject') => void;
  onToast?: (message: string) => void;
  onResentAccepted?: (turnId?: string) => void;
  onReconciled?: (turnId?: string, binding?: RemoteSessionDetail['binding']) => void;
  fetchDetail?: typeof fetchRemoteSessionDetail;
  dispatchCommand?: typeof dispatchRemoteCommand;
}

export function createUnknownOutcomeRetryFences(params: {
  connectionEpochRef: { current: number };
  navigationEpochRef: { current: number };
  activeTargetRef: { current: { runnerId: string; hubSessionId: string } | null };
  target: { runnerId: string; hubSessionId: string };
}): {
  isConnectionCurrent: () => boolean;
  canRefreshActiveHistory: () => boolean;
} {
  const connEpoch = params.connectionEpochRef.current;
  const navEpoch = params.navigationEpochRef.current;
  return {
    isConnectionCurrent: () => connEpoch === params.connectionEpochRef.current,
    canRefreshActiveHistory: () =>
      navEpoch === params.navigationEpochRef.current &&
      params.activeTargetRef.current?.runnerId === params.target.runnerId &&
      params.activeTargetRef.current?.hubSessionId === params.target.hubSessionId,
  };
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
    isConnectionCurrent = () => true,
    canRefreshActiveHistory = () => true,
    onHaptic,
    onToast,
    onResentAccepted,
    onReconciled,
    fetchDetail = fetchRemoteSessionDetail,
    dispatchCommand = dispatchRemoteCommand,
  } = params;
  if (!prompt.clientCmdId || inFlightIds.has(prompt.id)) return 'locked';
  if (!isConnectionCurrent()) return 'resent_failed';
  if (isBrowserOffline()) {
    onHaptic?.('reject');
    onToast?.(formatRemoteErrorCode('network_offline'));
    return 'resent_failed';
  }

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
    if (!isConnectionCurrent()) return 'resent_failed';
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
      onReconciled?.(decision.turnId, detail.ok ? detail.data?.binding : undefined);
      if (isConnectionCurrent() && canRefreshActiveHistory()) {
        await refreshActiveHistory(true);
      }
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
    if (!isConnectionCurrent()) return 'resent_failed';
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
    if (isConnectionCurrent() && canRefreshActiveHistory()) {
      await refreshActiveHistory(true);
    }
    return result.ok ? 'resent_ok' : 'resent_failed';
  } catch (err) {
    if (!isConnectionCurrent()) return 'resent_failed';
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
