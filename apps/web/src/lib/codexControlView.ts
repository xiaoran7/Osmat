/**
 * Pure, DOM-free selector and control-phase sync helpers for Codex sessions (`codexControlView.ts`).
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import { idleCodexBinding, isIdleState } from './codexTakeover';
import { transitionControlFsm, type AgentHubControlPhase } from '../state/agentHubFsm';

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

export interface CodexControlView {
  desktopOccupied: boolean;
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
export function stabilizeSessionBinding(
  old: RemoteSessionInfo | undefined,
  incoming: RemoteSessionInfo,
  snapshotStartedAt?: number,
): RemoteSessionInfo {
  if (
    snapshotStartedAt === undefined ||
    !old ||
    old.hostGeneration !== incoming.hostGeneration ||
    old.providerSessionId !== incoming.providerSessionId
  ) {
    return incoming;
  }
  if ((old.bindingStateAtMs ?? 0) > snapshotStartedAt) return old;
  const changed =
    old.controlConnected !== incoming.controlConnected ||
    old.executionState !== incoming.executionState ||
    (old.currentTurnId ?? null) !== (incoming.currentTurnId ?? null);
  if (!changed && old.bindingStateAtMs === undefined) return incoming;
  return {
    ...incoming,
    bindingStateAtMs: changed ? snapshotStartedAt : old.bindingStateAtMs,
  };
}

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
    !releasing &&
    (Boolean(session.desktopActive) || candidateDesktopActive);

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
        : releasing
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
    slimStatusNote,
    canRelease,
    canTakeoverIdleCodex,
    showContext,
  };
}
