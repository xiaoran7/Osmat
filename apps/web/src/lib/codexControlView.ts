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

export function sameProviderSessionId(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return (a?.trim().toLowerCase() ?? '') === (b?.trim().toLowerCase() ?? '');
}

export type ConfirmedControlBinding = Pick<
  RemoteSessionInfo,
  'hubSessionId' | 'hostGeneration' | 'providerSessionId' | 'controlConnected' | 'executionState' | 'currentTurnId'
>;

export function applyConfirmedControlToSessions(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  confirmed: ConfirmedControlBinding,
  observedAt: number,
): RemoteSessionInfo[] {
  let changed = false;
  const next = sessions.map((item) => {
    if (
      item.runnerId !== runnerId ||
      item.hubSessionId !== confirmed.hubSessionId ||
      item.hostGeneration !== confirmed.hostGeneration ||
      !sameProviderSessionId(item.providerSessionId, confirmed.providerSessionId) ||
      item.currentTurnId
    ) {
      return item;
    }
    changed = true;
    return {
      ...item,
      controlConnected: confirmed.controlConnected,
      executionState: confirmed.executionState,
      currentTurnId: confirmed.currentTurnId,
      bindingStateAtMs: observedAt,
      desktopActive: false,
    };
  });
  return changed ? next : (sessions as RemoteSessionInfo[]);
}

export function resolveControlPhaseAfterCancel(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
): AgentHubControlPhase {
  const current = sessions.find(
    (s) => s.runnerId === runnerId && s.hubSessionId === hubSessionId,
  );
  return syncControlPhaseForSession('readonly', null, current);
}

export const WORKSTATION_RESTART_NOTICE_EN = 'Workstation restarted. Check control before retrying.';
export const WORKSTATION_RESTART_NOTICE_ZH = '工作站已重启，请核对控制权后重试';

export function workstationRestartNotice(isEn: boolean): string {
  return isEn ? WORKSTATION_RESTART_NOTICE_EN : WORKSTATION_RESTART_NOTICE_ZH;
}

export interface SessionControlEffectSnapshot {
  runnerId: string;
  hubSessionId: string;
  providerSessionId?: string;
  visible: boolean | undefined;
  generation: string | undefined;
  controlConnected: boolean;
  currentTurnId: string | null | undefined;
  desktopActive: boolean | undefined;
}

export interface SessionControlTransition {
  abortActive: boolean;
  clearProgress: boolean;
  notice: 'keep' | 'clear' | 'restart';
  clearReleased: boolean;
}

export function resolveSessionControlTransition(
  prev: SessionControlEffectSnapshot | null,
  next: SessionControlEffectSnapshot,
  hasActiveRequest: boolean,
): SessionControlTransition {
  if (!prev) {
    return { abortActive: false, clearProgress: false, notice: 'keep', clearReleased: false };
  }
  const sessionChanged =
    prev.runnerId !== next.runnerId ||
    prev.hubSessionId !== next.hubSessionId ||
    !sameProviderSessionId(prev.providerSessionId, next.providerSessionId) ||
    prev.visible !== next.visible;
  if (sessionChanged) {
    return { abortActive: hasActiveRequest, clearProgress: true, notice: 'clear', clearReleased: true };
  }
  const clearReleased = Boolean(next.controlConnected || next.currentTurnId || next.desktopActive);
  if (prev.generation !== next.generation && hasActiveRequest && next.visible !== false) {
    return { abortActive: true, clearProgress: true, notice: 'restart', clearReleased };
  }
  const controlStateChanged =
    prev.controlConnected !== next.controlConnected ||
    prev.currentTurnId !== next.currentTurnId ||
    prev.desktopActive !== next.desktopActive;
  if (controlStateChanged) {
    return { abortActive: false, clearProgress: false, notice: 'clear', clearReleased };
  }
  return { abortActive: false, clearProgress: false, notice: 'keep', clearReleased: false };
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
