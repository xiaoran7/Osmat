/**
 * Osmat — Pure Remote Queued-Retry Handoff Guard & Blocked-Reason Helpers (`remoteQueuedRetryGuard.ts`).
 * Evaluates live occupancy, release, controlPending, cmdBusy, steer/direct eligibility,
 * and localized blocked reasons for retrying failed remote queued prompts.
 * Author: Tanner
 */
import { isCodexGoalCommand } from './agentSlashCommands';
import { remotePermissionToComposer } from './composerPermissions';
import { canSteerRemoteDraft } from './composerSubmitPreflight';
import { runningSendIntent } from './sendIntent';
import type { OptimisticRemoteAttachment } from '../state/agentHubFsm';
import type { RunningSendMode } from '../state/uiPreferences';

export interface QueuedRetryCommandLike {
  text: string;
  attachments?: OptimisticRemoteAttachment[];
  model?: string;
  effort?: string;
  permission_mode?: string;
}

export function buildQueuedRetryPayload(command: QueuedRetryCommandLike) {
  const { text, attachments, model, effort, permission_mode } = command;
  return {
    prompt: text,
    attachments,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permission_mode ? { permissionMode: remotePermissionToComposer(permission_mode) } : {}),
  };
}

export interface QueuedRetryGuardInput {
  prompt: string;
  isHead: boolean;
  desktopOccupied: boolean;
  releasing: boolean;
  controlPending: boolean;
  cmdBusy: boolean;
  canSendGoalNow: boolean;
  canSteer: boolean;
  runningSend?: RunningSendMode;
  canRetryQueueHeadNow: boolean;
  canEnqueuePrompt: boolean;
  hasRemainingQueuedItems?: boolean;
}

export interface QueuedRetryGuardResult {
  goal: boolean;
  allowSteerNow: boolean;
  canDirectNow: boolean;
  blockedByFifo: boolean;
  blocked: boolean;
}

export function evaluateQueuedRetryGuard(input: QueuedRetryGuardInput): QueuedRetryGuardResult {
  const goal = input.canSendGoalNow && isCodexGoalCommand(input.prompt);
  const allowSteerNow = input.isHead && canSteerRemoteDraft({
    canSteer: input.canSteer,
    prompt: input.prompt,
    isGoal: goal,
    queueIntent: runningSendIntent(input.runningSend) === 'queue',
  });
  const canDirectNow = goal || (input.isHead && input.canRetryQueueHeadNow) || allowSteerNow;
  const blockedByFifo = !canDirectNow && Boolean(input.hasRemainingQueuedItems);
  const blocked =
    input.desktopOccupied ||
    input.releasing ||
    input.controlPending ||
    input.cmdBusy ||
    blockedByFifo ||
    (!canDirectNow && !input.canEnqueuePrompt);
  return { goal, allowSteerNow, canDirectNow, blockedByFifo, blocked };
}

export interface QueuedRetryBlockedReasonInput {
  writeBlockedReason?: string;
  retryBlockedReason?: string;
  browserOnline: boolean;
  sessionOnline: boolean;
  isRemoteRunning: boolean;
  selectedIndex: number;
  isEn: boolean;
}

export function resolveQueuedRetryBlockedReasons(
  input: QueuedRetryBlockedReasonInput,
): { head: string; fifo: string } {
  const {
    writeBlockedReason,
    retryBlockedReason,
    browserOnline,
    sessionOnline,
    isRemoteRunning,
    selectedIndex,
    isEn,
  } = input;
  const head = writeBlockedReason
    || retryBlockedReason
    || (!browserOnline
      ? (isEn
        ? 'Browser is offline. Reconnect before retrying.'
        : '当前浏览器已离线，请恢复网络后再重试')
      : !sessionOnline
        ? (isEn
          ? 'Workstation is offline. Retry once reconnected.'
          : '工作站当前离线，请恢复连接后再重试')
        : isRemoteRunning
          ? (isEn
            ? 'Wait for the current turn to finish before retrying so queued order is preserved.'
            : '请等待当前轮次结束后再重试，以保持队列发送顺序')
          : (isEn
            ? 'Wait for the session to be ready before retrying so queued order is preserved.'
            : '请等待会话就绪后再重试，以保持队列发送顺序'));
  const fifo = selectedIndex > 0
    ? (isEn
      ? 'Retry or clear earlier queued messages first so queued order is preserved.'
      : '请先处理前面的排队消息再重试，以保持队列发送顺序')
    : head;
  return { head, fifo };
}
