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
  makeClientCmdId,
  type RemoteCommandRecord,
  type RemoteRunnerInfo,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from './agenthubRemoteClient';
import type { AgentHubControlPhase, ControlFsmEvent, OptimisticRemotePrompt } from '../state/agentHubFsm';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { clearDirectPromptCmdId, recordDirectPromptCmdId } from './remoteInFlightJournal';
import {
  applyAcceptedTurnStartToSessions,
  applyDispatchOutcomeToOptimisticPrompt,
  applyLaunchDispatchOutcomeToOptimisticPrompt,
  buildOptimisticSendPromptEntry,
  buildSendPromptCommand,
  canApplyTurnStart,
  canInterruptAfterStart,
  canReconcileActiveRetryPrompt,
  canReconcileOptimisticPrompt,
  extractRemoteCommandReceipt,
  findRemoteSession,
  getSendPromptBlockReason,
  hasPendingAsyncStart,
  hasTerminalCommandReceipt,
  isNonAtomicConnectOnlyRetry,
  isTerminalFailureReceiptStatus,
  isTerminalTurnMismatchResult,
  isUnknownOutcomeError,
  promptWithReceipt,
  refreshSteerRetryCommand,
  resolveRemoteCommandRetryStatus,
  resolveRetryPromptOptions,
  retainUnreconciled,
  type InterruptStartOwnership,
  type RemoteCommandRetryDecision,
} from './remoteCommandReconcile';

export {
  applyAcceptedTurnStartToSessions,
  applyDispatchOutcomeToOptimisticPrompt,
  applyLaunchDispatchOutcomeToOptimisticPrompt,
  buildOptimisticSendPromptEntry,
  buildSendPromptCommand,
  canApplyTurnStart,
  canInterruptAfterStart,
  canReconcileActiveRetryPrompt,
  canReconcileOptimisticPrompt,
  extractRemoteCommandReceipt,
  findRemoteSession,
  getSendPromptBlockReason,
  hasPendingAsyncStart,
  hasTerminalCommandReceipt,
  isNonAtomicConnectOnlyRetry,
  isTerminalFailureReceiptStatus,
  isTerminalTurnMismatchResult,
  isUnknownOutcomeError,
  promptWithReceipt,
  refreshSteerRetryCommand,
  resolveRemoteCommandRetryStatus,
  resolveRetryPromptOptions,
  retainUnreconciled,
  type InterruptStartOwnership,
  type RemoteCommandRetryDecision,
};

export type RemoteCommandDeliveryOutcome = 'executed' | 'not_delivered' | 'indeterminate' | 'failed';

const PRE_DELIVERY_5XX_CODES = new Set([
  'runner_offline',
  'agenthub_not_configured',
  'daemon_starting',
  'host_queue_timeout',
  'host_queue_full',
  'host_not_running',
  'host_unreachable',
  'runner_not_running',
  'local_runner_unavailable',
]);

export function isPreDelivery503(
  status: number | undefined,
  codes: readonly (string | null | undefined)[],
  payload?: unknown,
): boolean {
  if (status !== 503) return false;
  if (payload && typeof payload === 'object' && (payload as Record<string, unknown>).pre_delivery === true) {
    return true;
  }
  return codes.some((code) => typeof code === 'string' && PRE_DELIVERY_5XX_CODES.has(code.trim().toLowerCase()));
}
export const UNKNOWN_OUTCOME_MESSAGE = '未收到工作站回执，请核对会话。重试将沿用原指令。';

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
  queued?: boolean;
  session?: unknown;
  command?: unknown;
  raw?: string;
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
    if (isPreDelivery503(result.status, [result.errorCode], result.errorPayload)) {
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
  const receiptStatus = receipt?.status?.trim().toLowerCase();
  if (isTerminalFailureReceiptStatus(receiptStatus) ||
      ((command.action === 'resolve_approval' || command.action === 'answer_question') && receipt?.result?.response_sent === false)) {
    const defaultCode = receiptStatus === 'cancelled' || receiptStatus === 'canceled' ? 'command_cancelled' : 'command_rejected';
    const errorCode = receipt?.code || defaultCode;
    return { ...result, ok: false, errorCode, errorMessage: formatRemoteErrorCode(errorCode), outcome: 'failed', clientCmdId };
  }
  const dataRecord = result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null;
  const hasValidReceipt = Boolean(receipt && typeof receipt.status === 'string' && receipt.status.trim().length > 0);
  const hasRawText = typeof dataRecord?.raw === 'string';
  const hasStructuredAck =
    hasValidReceipt ||
    (typeof dataRecord?.status === 'string' && dataRecord.status.trim().length > 0) ||
    dataRecord?.queued === true ||
    (dataRecord?.session !== undefined && dataRecord.session !== null) ||
    (dataRecord?.command !== undefined && dataRecord.command !== null);
  if (!dataRecord || (hasRawText && !hasValidReceipt) || (result.status !== 202 && !hasStructuredAck)) {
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

export function resolveLiveRetryHostGeneration(
  runnerId: string,
  runners: readonly RemoteRunnerInfo[],
  activeRunner: RemoteRunnerInfo | null | undefined,
  sessionHostGeneration?: string,
  savedHostGeneration?: string,
): string {
  const onlineRunner =
    runners.find((item) => item.id === runnerId && item.online) ??
    (activeRunner?.id === runnerId && activeRunner.online ? activeRunner : undefined);
  return onlineRunner?.hostGeneration || sessionHostGeneration || savedHostGeneration || '';
}

export function clearMatchingSessionDraft(scopeKey: string, submittedText?: string): boolean {
  const expected = submittedText?.trim();
  if (!expected) return false;
  if (readSessionDraft(scopeKey).trim() !== expected) return false;
  writeSessionDraft(scopeKey, '');
  return true;
}

type ApprovalDispatchOutcome = 'confirmed' | 'pending' | 'already_resolved' | false;

type ApprovalDispatchResult = Pick<
  Awaited<ReturnType<typeof dispatchRemoteCommand>>,
  'ok' | 'data' | 'errorCode'
> & {
  errorPayload?: Record<string, unknown> | null;
};

const pendingApprovalCmdIds = new WeakMap<Map<string, string>, Map<string, string>>();

function approvalDecisionKey(key: string, approved: boolean): string {
  return `${key}:${approved ? 'allow' : 'decline'}`;
}

function recordPendingApprovalCmdId(cmdIds: Map<string, string>, decisionKey: string, clientCmdId: string): void {
  let pending = pendingApprovalCmdIds.get(cmdIds);
  if (!pending) {
    pending = new Map<string, string>();
    pendingApprovalCmdIds.set(cmdIds, pending);
  }
  pending.set(decisionKey, clientCmdId);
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
  pendingApprovalCmdIds.get(cmdIds)?.delete(decisionKey);
  const created = createId();
  cmdIds.set(decisionKey, created);
  return created;
}

function clearApprovalCmdIds(cmdIds: Map<string, string>, key: string, approved?: boolean): void {
  const pending = pendingApprovalCmdIds.get(cmdIds);
  if (approved === undefined) {
    const allowKey = approvalDecisionKey(key, true);
    const declineKey = approvalDecisionKey(key, false);
    cmdIds.delete(allowKey);
    cmdIds.delete(declineKey);
    pending?.delete(allowKey);
    pending?.delete(declineKey);
    return;
  }
  const decisionKey = approvalDecisionKey(key, approved);
  cmdIds.delete(decisionKey);
  pending?.delete(decisionKey);
}

interface ApprovalSettlement {
  outcome: ApprovalDispatchOutcome;
  succeeded: boolean;
  tactile: 'tick' | 'light' | 'confirm' | 'reject';
  removeApproval: boolean;
  toast?: string;
}

function classifyApprovalDispatchResult(res: ApprovalDispatchResult): ApprovalDispatchOutcome {
  if (res.errorCode === 'approval_not_pending') return 'already_resolved';
  if (res.ok) return res.data?.receipt?.status === 'accepted' ? 'confirmed' : 'pending';
  if (isUnknownOutcomeError(res.errorCode)) return 'pending';
  return false;
}

export function settleApprovalDispatch(
  cmdIds: Map<string, string>,
  key: string,
  approved: boolean,
  res: ApprovalDispatchResult,
): ApprovalSettlement {
  const decisionKey = approvalDecisionKey(key, approved);
  const activeCmdId = cmdIds.get(decisionKey);
  const outcome = classifyApprovalDispatchResult(res);
  if (outcome === 'pending') {
    if (activeCmdId) recordPendingApprovalCmdId(cmdIds, decisionKey, activeCmdId);
    return { outcome, succeeded: false, tactile: 'tick', removeApproval: false };
  }
  if (outcome === 'already_resolved') {
    clearApprovalCmdIds(cmdIds, key);
    return { outcome, succeeded: true, tactile: 'light', removeApproval: true, toast: '该审批已在其他端处理或已失效' };
  }
  if (outcome === 'confirmed') {
    clearApprovalCmdIds(cmdIds, key);
    return { outcome, succeeded: true, tactile: approved ? 'confirm' : 'light', removeApproval: true };
  }
  const hasPendingAttempt = Boolean(activeCmdId && pendingApprovalCmdIds.get(cmdIds)?.get(decisionKey) === activeCmdId);
  if (!hasPendingAttempt || hasTerminalCommandReceipt(res, activeCmdId)) {
    clearApprovalCmdIds(cmdIds, key, approved);
  }
  return { outcome: false, succeeded: false, tactile: 'reject', removeApproval: false };
}

export interface ExecuteUnknownOutcomeRetryParams {
  prompt: OptimisticRemotePrompt;
  currentHostGeneration?: string;
  inFlightIds: Set<string>;
  setOptimisticPrompts: (updater: (prev: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[]) => void;
  refreshActiveHistory: (forceFull?: boolean) => Promise<void>;
  isConnectionCurrent?: () => boolean;
  canRefreshActiveHistory?: () => boolean;
  getResendBlockReason?: () => string | null;
  onHaptic?: (kind: 'confirm' | 'reject') => void;
  onToast?: (message: string) => void;
  onResentAccepted?: (turnId?: string, acquiredControl?: boolean) => void;
  onReconciled?: (turnId?: string, binding?: RemoteSessionDetail['binding'], status?: string, cursor?: number) => void;
  fetchDetail?: typeof fetchRemoteSessionDetail;
  dispatchCommand?: typeof dispatchRemoteCommand;
  makeCmdId?: () => string;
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
    currentHostGeneration,
    inFlightIds,
    setOptimisticPrompts,
    refreshActiveHistory,
    isConnectionCurrent = () => true,
    canRefreshActiveHistory = () => true,
    getResendBlockReason,
    onHaptic,
    onToast,
    onResentAccepted,
    onReconciled,
    fetchDetail = fetchRemoteSessionDetail,
    dispatchCommand = dispatchRemoteCommand,
    makeCmdId = makeClientCmdId,
  } = params;
  if (!prompt.clientCmdId || inFlightIds.has(prompt.id)) return 'locked';
  if (!isConnectionCurrent()) return 'resent_failed';
  if (isBrowserOffline()) {
    onHaptic?.('reject');
    onToast?.(formatRemoteErrorCode('network_offline'));
    return 'resent_failed';
  }

  let activeClientCmdId = prompt.clientCmdId;
  let nextRetryCommand = prompt.retryCommand;
  let refreshedSteer = false;
  inFlightIds.add(prompt.id);
  setOptimisticPrompts((prev) =>
    prev.map((item) =>
      item.id === prompt.id && item.status === 'failed'
        ? { ...item, status: 'sending', errorCode: undefined, errorMessage: undefined }
        : item,
    ),
  );

  try {
    const detail = await fetchDetail(prompt.runnerId, prompt.hubSessionId, undefined, false).catch(() => ({
      ok: false as const,
      status: 0,
      data: null,
    }));
    if (!isConnectionCurrent()) return 'resent_failed';
    const decision = resolveRemoteCommandRetryStatus(detail.ok ? detail.data : null, prompt.clientCmdId, prompt.hubSessionId);
    if (decision.action === 'reconcile') {
      clearDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.clientCmdId);
      setOptimisticPrompts((prev) =>
        prev.map((item) =>
          item.id === prompt.id && canReconcileActiveRetryPrompt(item, activeClientCmdId)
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
      const binding = detail.ok ? detail.data?.binding : undefined;
      const cursor = detail.ok ? detail.data?.cursor : undefined;
      onReconciled?.(decision.turnId, binding, decision.status, cursor);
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

    const resendBlockReason =
      getResendBlockReason?.() ??
      (detail.ok && detail.data?.binding?.execution_state === 'releasing_control'
        ? getSendPromptBlockReason('releasing_control', 'ok', false)
        : null);
    if (resendBlockReason) {
      setOptimisticPrompts((prev) =>
        prev.map((item) =>
          item.id === prompt.id && item.status === 'sending'
            ? { ...item, status: 'failed', errorCode: prompt.errorCode, errorMessage: prompt.errorMessage }
            : item,
        ),
      );
      onHaptic?.('reject');
      onToast?.(resendBlockReason);
      return 'resent_failed';
    }

    const unreconciledPriorAttempt =
      decision.reason === 'detail_unavailable' ||
      decision.reason === 'indeterminate' ||
      decision.reason === 'not_found';
    if (decision.reason === 'terminal_failure') {
      clearDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.clientCmdId);
      activeClientCmdId = makeCmdId();
      setOptimisticPrompts((prev) =>
        prev.map((item) =>
          item.id === prompt.id && item.clientCmdId === prompt.clientCmdId && item.status !== 'sent'
            ? {
                ...item,
                status: 'sending',
                clientCmdId: activeClientCmdId,
                errorCode: undefined,
                errorMessage: undefined,
              }
            : item,
        ),
      );
    }

    const hostGeneration = currentHostGeneration || prompt.retryCommand.hostGeneration;
    const shouldRefreshSteer = decision.reason === 'not_found' || decision.reason === 'terminal_failure';
    const command = shouldRefreshSteer
      ? refreshSteerRetryCommand(prompt, prompt.retryCommand.command, detail.ok ? detail.data?.binding?.current_turn_id : undefined)
      : prompt.retryCommand.command;
    refreshedSteer = command !== prompt.retryCommand.command;
    nextRetryCommand = { hostGeneration, command };
    recordDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, command, activeClientCmdId);
    const result = await dispatchCommand(prompt.runnerId, prompt.hubSessionId, hostGeneration, command, activeClientCmdId);
    if (!isConnectionCurrent()) return 'resent_failed';
    const turnId = result.data?.receipt?.result?.turn?.id;
    const receipt = extractRemoteCommandReceipt(result);
    const hasTerminalReceipt =
      isTerminalFailureReceiptStatus(receipt?.status) &&
      (!receipt?.client_cmd_id || receipt.client_cmd_id === activeClientCmdId);
    const hasTerminalTurnMismatch = isTerminalTurnMismatchResult(result);
    const preserveUnknownOutcome =
      isUnknownOutcomeError(result.errorCode) ||
      (unreconciledPriorAttempt && !hasTerminalReceipt && !hasTerminalTurnMismatch);
    if (result.ok || !preserveUnknownOutcome) {
      clearDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, activeClientCmdId);
    }
    setOptimisticPrompts((prev) =>
      prev.map((item) => {
        if (item.id !== prompt.id || !canReconcileActiveRetryPrompt(item, activeClientCmdId)) return item;
        const steerFields = refreshedSteer ? { expectedTurnId: undefined, acquireControl: true } : {};
        if (result.ok) {
          return {
            ...item,
            ...steerFields,
            clientCmdId: activeClientCmdId,
            status: 'sent',
            turnId: turnId ?? item.turnId,
            errorCode: undefined,
            errorMessage: undefined,
            retryCommand: result.status === 202 ? nextRetryCommand : undefined,
          };
        }
        return {
          ...item,
          ...steerFields,
          clientCmdId: activeClientCmdId,
          status: 'failed',
          errorCode: isUnknownOutcomeError(result.errorCode)
            ? result.errorCode
            : preserveUnknownOutcome
              ? (prompt.errorCode ?? 'command_outcome_unknown')
              : result.errorCode,
          errorMessage: result.errorMessage,
          retryCommand: preserveUnknownOutcome ? nextRetryCommand : undefined,
        };
      }),
    );
    onHaptic?.(result.ok ? 'confirm' : 'reject');
    if (result.ok) {
      if (result.status !== 202) {
        const promotedAcquireControl = refreshedSteer || (prompt.acquireControl === false && command.acquire_control === true);
        if (promotedAcquireControl) onResentAccepted?.(turnId, true);
        else onResentAccepted?.(turnId);
      }
    } else {
      onToast?.(result.errorMessage ?? '发送远端指令失败');
    }
    if (isConnectionCurrent() && canRefreshActiveHistory()) {
      await refreshActiveHistory(true);
    }
    return result.ok ? 'resent_ok' : 'resent_failed';
  } catch (err) {
    if (!isConnectionCurrent()) return 'resent_failed';
    const steerFields = refreshedSteer ? { expectedTurnId: undefined, acquireControl: true } : {};
    setOptimisticPrompts((prev) =>
      prev.map((item) =>
        item.id === prompt.id && canReconcileActiveRetryPrompt(item, activeClientCmdId)
          ? {
              ...item,
              ...steerFields,
              clientCmdId: activeClientCmdId,
              status: 'failed',
              errorCode: prompt.errorCode ?? 'command_outcome_unknown',
              errorMessage: prompt.errorMessage,
              retryCommand: nextRetryCommand,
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

export interface UnknownOutcomeRetryCallbacksParams {
  prompt: Pick<OptimisticRemotePrompt, 'runnerId' | 'hubSessionId' | 'acquireControl' | 'rawText' | 'text'>;
  draftScopeKey: string;
  hostGen: string;
  startedAt: number;
  runners: readonly RemoteRunnerInfo[];
  isConnectionCurrent: () => boolean;
  canRefreshActiveHistory: () => boolean;
  setSessions: (updater: (prev: RemoteSessionInfo[]) => RemoteSessionInfo[]) => void;
  setControlPhase: (updater: (prev: AgentHubControlPhase) => AgentHubControlPhase) => void;
  applyBindingUpdates: (
    prev: RemoteSessionInfo[],
    updates: ReadonlyArray<{ runnerId: string; binding: NonNullable<RemoteSessionDetail['binding']>; cursor?: number }>,
    runners: readonly RemoteRunnerInfo[],
    observedAtMs: number,
  ) => RemoteSessionInfo[];
  transitionControl: (current: AgentHubControlPhase, event: ControlFsmEvent) => AgentHubControlPhase;
  scheduleSnapshot: () => void;
}

export function createUnknownOutcomeRetryCallbacks(params: UnknownOutcomeRetryCallbacksParams): {
  onResentAccepted: (turnId?: string, acquiredControl?: boolean) => void;
  onReconciled: (turnId?: string, binding?: RemoteSessionDetail['binding'], status?: string, cursor?: number) => void;
} {
  const {
    prompt, draftScopeKey, hostGen, startedAt, runners, isConnectionCurrent,
    canRefreshActiveHistory, setSessions, setControlPhase, applyBindingUpdates, transitionControl, scheduleSnapshot,
  } = params;
  const applyTurnStartFallback = (turnId?: string, acquiredControl?: boolean) => {
    if (!(acquiredControl ?? Boolean(prompt.acquireControl))) return;
    if (canRefreshActiveHistory()) {
      setControlPhase((p) => (p === 'interrupting' ? p : transitionControl(p, { type: 'CMD_OK', action: 'acquire' })));
    }
    setSessions((prev) => applyAcceptedTurnStartToSessions(prev, prompt.runnerId, prompt.hubSessionId, hostGen, startedAt, turnId, canApplyTurnStart));
  };
  return {
    onResentAccepted: (turnId?: string, acquiredControl?: boolean) => {
      if (!isConnectionCurrent()) return;
      clearMatchingSessionDraft(draftScopeKey, prompt.rawText ?? prompt.text);
      applyTurnStartFallback(turnId, acquiredControl);
      scheduleSnapshot();
    },
    onReconciled: (turnId?: string, binding?: RemoteSessionDetail['binding'], status?: string, cursor?: number) => {
      if (!isConnectionCurrent()) return;
      clearMatchingSessionDraft(draftScopeKey, prompt.rawText ?? prompt.text);
      if (binding) {
        setSessions((prev) => applyBindingUpdates(prev, [{ runnerId: prompt.runnerId, binding, ...(cursor !== undefined ? { cursor } : {}) }], runners, Date.now()));
        if (canRefreshActiveHistory()) {
          setControlPhase((p) => (
            p === 'interrupting'
              ? p
              : transitionControl(p, {
                  type: 'SYNC_HOST',
                  controlConnected: Boolean(binding.control_connected),
                  releasingControl: binding.execution_state === 'releasing_control',
                })
          ));
        }
      } else if (status !== 'succeeded') {
        applyTurnStartFallback(turnId);
      }
      scheduleSnapshot();
    },
  };
}

