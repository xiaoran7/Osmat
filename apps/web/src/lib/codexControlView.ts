/**
 * Pure, DOM-free selector and control-phase sync helpers for Codex sessions (`codexControlView.ts`).
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import { idleCodexBinding, isIdleState } from './codexTakeover';
import { transitionControlFsm, type AgentHubControlPhase } from '../state/agentHubFsm';
import { reconcileSessionSnapshot } from '../state/sessionStateFence';

export interface CodexControlViewInput {
  session: RemoteSessionInfo;
  runner: RemoteRunnerInfo | null;
  sessions: readonly RemoteSessionInfo[];
  controlPhase: AgentHubControlPhase;
  browserOnline: boolean;
  fromCache: boolean;
  stageVisible?: boolean;
  isEn: boolean;
  waiting: boolean;
  isRemoteRunning: boolean;
  releasing: boolean;
  hasQueued: boolean;
  hasPendingOptimisticPrompt: boolean;
  cmdBusy: boolean;
  launchingKey?: string | null;
  pendingCountForSession?: (runnerId: string, hubSessionId: string) => number;
  controlPending: boolean;
  controlNotice: string;
  controlReleased: boolean;
}

export interface CodexWriterGate {
  desktopOccupied: boolean;
  canDeliverNow: boolean;
  canEnqueuePrompt: boolean;
  retryBlocked: boolean;
  canContinueStep: boolean;
  interventionsBlocked: boolean;
  writeBlockedReason: string;
}

export interface CodexControlView extends CodexWriterGate {
  slimStatusNote: string;
  canRelease: boolean;
  canTakeoverIdleCodex: boolean;
  showContext: boolean;
}

export function sessionControlKey(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'> | null | undefined,
): string | null {
  return session ? `${session.runnerId}::${session.hubSessionId}` : null;
}

/**
 * Syncs the active session's control FSM phase on host snapshots or session switches.
 * Resets cleanly when switching session identity; otherwise delegates to `transitionControlFsm`
 * with `SYNC_HOST` so `acquiring`, `releasing`, and `interrupting` phases are preserved.
 */
export function syncControlPhaseForSession(
  currentPhase: AgentHubControlPhase,
  previousSessionKey: string | null,
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'controlConnected' | 'executionState'> | null | undefined,
): AgentHubControlPhase {
  if (!session) return 'readonly';
  const nextKey = sessionControlKey(session);
  const releasingControl = session.executionState === 'releasing_control';
  if (previousSessionKey !== nextKey) {
    if (releasingControl && !session.controlConnected) return 'releasing';
    return session.controlConnected ? 'controlled' : 'readonly';
  }
  return transitionControlFsm(currentPhase, {
    type: 'SYNC_HOST',
    controlConnected: session.controlConnected,
    releasingControl,
  });
}

/**
 * Preserves binding timestamp fencing while keeping `incoming.desktopActive` intact
 * for snapshots taken at or after the last observed binding state update.
 */
export const stabilizeSessionBinding = reconcileSessionSnapshot;

/**
 * Pure selector deriving Codex desktop occupancy, control strip status note,
 * release/takeover eligibility, and strip visibility from normalized session state.
 */
export function resolveCodexControlView(input: CodexControlViewInput): CodexControlView {
  const {
    session,
    runner,
    sessions,
    controlPhase,
    browserOnline,
    fromCache,
    stageVisible,
    isEn,
    waiting,
    isRemoteRunning,
    releasing,
    hasQueued,
    hasPendingOptimisticPrompt,
    cmdBusy,
    launchingKey,
    pendingCountForSession,
    controlPending,
    controlNotice,
    controlReleased,
  } = input;

  const effectiveReleasing = releasing || session.executionState === 'releasing_control';
  const effectiveCmdBusy = cmdBusy || controlPending;
  const resolvedHostGen = runner?.hostGeneration || session.hostGeneration || '';
  const canSendToRunner = Boolean(
    browserOnline &&
      session.online &&
      resolvedHostGen &&
      !effectiveCmdBusy,
  );

  const isControlled = session.controlConnected;
  const pid = session.providerSessionId?.trim().toLowerCase();
  const sameGeneration = !runner?.hostGeneration || !session.hostGeneration || runner.hostGeneration === session.hostGeneration;
  const candidateDesktopActive = Boolean(
    pid &&
      sameGeneration &&
      runner?.candidates?.some(
        (cand) =>
          cand.provider === 'codex' &&
          cand.providerSessionId.toLowerCase() === pid &&
          cand.desktopActive === true,
      ),
  );
  const desktopOccupied =
    session.agent === 'codex' &&
    !isControlled &&
    session.online &&
    !effectiveReleasing &&
    (Boolean(session.desktopActive) || candidateDesktopActive);

  const canDeliverNow =
    !desktopOccupied &&
    !hasQueued &&
    canSendToRunner &&
    !isRemoteRunning &&
    !waiting &&
    !effectiveReleasing &&
    !hasPendingOptimisticPrompt;
  const canEnqueuePrompt = !desktopOccupied && !effectiveReleasing && !controlPending;
  const retryBlocked =
    desktopOccupied ||
    !canSendToRunner ||
    isRemoteRunning ||
    effectiveReleasing ||
    waiting ||
    hasPendingOptimisticPrompt;
  const canContinueStep =
    canDeliverNow &&
    !desktopOccupied &&
    session.online &&
    !waiting &&
    !hasQueued &&
    !hasPendingOptimisticPrompt &&
    !isRemoteRunning &&
    !effectiveReleasing &&
    !effectiveCmdBusy;
  const interventionsBlocked = effectiveCmdBusy || effectiveReleasing || desktopOccupied;
  const writeBlockedReason = desktopOccupied
    ? (isEn
      ? 'Active in Codex Desktop. Close or release it on desktop before sending.'
      : 'Codex 桌面端正在占用此会话，请先在桌面端关闭或释放后再发送')
    : effectiveReleasing
      ? (isEn
        ? 'Releasing session control. Wait until release finishes.'
        : '正在释放控制权，请等待释放完成后再发送')
      : controlPending
        ? (isEn
          ? 'Wait for session control to finish before sending.'
          : '请等控制权切换完成后再发送')
        : '';

  const idle = !waiting && !session.currentTurnId && !isRemoteRunning;
  const canRelease =
    isControlled &&
    session.online &&
    runner?.sessionRelease !== false &&
    idle &&
    !hasQueued &&
    !hasPendingOptimisticPrompt &&
    !(pendingCountForSession?.(session.runnerId, session.hubSessionId) ?? 0) &&
    (session.agent !== 'codex' || isIdleState(session.executionState));

  const canTakeoverIdleCodex =
    !isControlled &&
    !desktopOccupied &&
    idle &&
    !fromCache &&
    browserOnline &&
    launchingKey !== session.providerSessionId &&
    controlPhase !== 'interrupting' &&
    controlPhase !== 'releasing' &&
    !effectiveReleasing &&
    !hasQueued &&
    !hasPendingOptimisticPrompt &&
    !cmdBusy &&
    stageVisible !== false &&
    Boolean(idleCodexBinding(session, runner, sessions, pendingCountForSession));

  const slimStatusNote = !browserOnline
    ? (isEn ? 'Offline' : '离线')
    : !session.online
      ? (isEn ? 'Workstation offline' : '工作站离线')
      : controlPhase === 'interrupting'
        ? (isEn ? 'Stopping…' : '中断中…')
        : effectiveReleasing
          ? (isEn ? 'Releasing…' : '正在释放…')
          : desktopOccupied
            ? (isEn ? 'Active in Codex Desktop' : 'Codex 桌面端运行中')
            : '';

  const showContext =
    controlPending ||
    Boolean(controlNotice) ||
    controlReleased ||
    session.agent !== 'codex' ||
    Boolean(slimStatusNote) ||
    canRelease ||
    canTakeoverIdleCodex ||
    desktopOccupied;

  return {
    desktopOccupied,
    canDeliverNow,
    canEnqueuePrompt,
    retryBlocked,
    canContinueStep,
    interventionsBlocked,
    writeBlockedReason,
    slimStatusNote,
    canRelease,
    canTakeoverIdleCodex,
    showContext,
  };
}
