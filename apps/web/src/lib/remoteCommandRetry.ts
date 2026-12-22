/**
 * Osmat — Remote v3 Command Status Check & Idempotent Retry Coordinator (`remoteCommandRetry.ts`).
 * Resolves unknown-outcome (`command_outcome_unknown` / `indeterminate`) prompt and launch retries
 * by querying server command state by `clientCmdId` before replaying, with a per-prompt in-flight lock.
 * Author: Tanner
 */
import {
  dispatchRemoteCommand,
  fetchRemoteSessionDetail,
  type RemoteSessionDetail,
} from './agenthubRemoteClient';
import type { OptimisticRemotePrompt } from '../state/agentHubFsm';

export type RemoteCommandRetryDecision =
  | { action: 'reconcile'; reason: 'in_flight' | 'committed'; status: string; turnId?: string }
  | { action: 'resend'; reason: 'detail_unavailable' | 'not_found' | 'terminal_failure' | 'indeterminate'; status?: string; errorCode?: string };

export function isUnknownOutcomeError(errorCode?: string): boolean {
  return errorCode === 'command_outcome_unknown' || errorCode === 'indeterminate';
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
    setOptimisticPrompts((prev) =>
      prev.map((item) => {
        if (item.id !== prompt.id || item.status !== 'sending') return item;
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
          errorMessage: result.errorMessage,
          retryCommand: isUnknownOutcomeError(result.errorCode) ? prompt.retryCommand : undefined,
        };
      }),
    );
    onHaptic?.(result.ok ? 'confirm' : 'reject');
    await refreshActiveHistory(true);
    return result.ok ? 'resent_ok' : 'resent_failed';
  } catch {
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
    return 'resent_failed';
  } finally {
    inFlightIds.delete(prompt.id);
  }
}
