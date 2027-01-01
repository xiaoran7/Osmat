/**
 * Pure, DOM-free selector and control-phase sync helpers for Codex sessions (`codexControlView.ts`).
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import { sameProviderSessionId } from './agenthubSessionTree';
import { idleCodexBinding, isIdleState } from './codexTakeover';
import { getSendPromptBlockReason } from './remoteCommandReconcile';
import { transitionControlFsm, type AgentHubControlPhase, type OptimisticRemotePrompt } from '../state/agentHubFsm';
import {
  isActiveSessionState,
  resolveEffectiveBindingStateAtMs,
} from '../state/sessionStateFence';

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
  retryBlockedReason: string;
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

export function isSameActiveRemoteTarget(
  current: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'> | null | undefined,
  runnerId: string,
  hubSessionId: string,
): boolean {
  return Boolean(current && current.runnerId === runnerId && current.hubSessionId === hubSessionId);
}

export { sameProviderSessionId };

export type ConfirmedControlBinding = Pick<
  RemoteSessionInfo,
  'hubSessionId' | 'hostGeneration' | 'providerSessionId' | 'controlConnected' | 'executionState' | 'currentTurnId'
>;

export interface ReleaseBindingState {
  controlConnected: boolean;
  executionState?: string | null;
  currentTurnId?: string | null;
}

export const RELEASING_CONTROL_BLOCK_REASON_ZH = '会话正在释放控制权，请稍候重试';
export const ACQUIRING_CONTROL_BLOCK_REASON_ZH = '会话正在接管控制权，请稍候重试';
export const DESKTOP_OCCUPIED_BLOCK_REASON_ZH = 'Codex 桌面端正在占用此会话，请先在桌面端关闭或释放后再发送';

export function getControlTransitionBlockReason(
  inFlightControlMode?: SessionControlMode | null,
): string | null {
  if (inFlightControlMode === 'release') return RELEASING_CONTROL_BLOCK_REASON_ZH;
  if (inFlightControlMode === 'acquire') return ACQUIRING_CONTROL_BLOCK_REASON_ZH;
  return null;
}

export interface ControlTransitionToken {
  readonly key: string;
  readonly mode: SessionControlMode;
}

export interface ControlTransitionFence {
  getMode(runnerId: string, hubSessionId: string): SessionControlMode | undefined;
  begin(runnerId: string, hubSessionId: string, mode: SessionControlMode): ControlTransitionToken;
  end(token: ControlTransitionToken): void;
  clear(): void;
}

export function createControlTransitionFence(): ControlTransitionFence {
  const active = new Map<string, ControlTransitionToken>();
  const keyOf = (runnerId: string, hubSessionId: string) => `${runnerId}::${hubSessionId}`;
  return {
    getMode(runnerId, hubSessionId) {
      return active.get(keyOf(runnerId, hubSessionId))?.mode;
    },
    begin(runnerId, hubSessionId, mode) {
      const key = keyOf(runnerId, hubSessionId);
      const existing = active.get(key);
      if (existing) {
        throw Error(getControlTransitionBlockReason(existing.mode) ?? RELEASING_CONTROL_BLOCK_REASON_ZH);
      }
      const token: ControlTransitionToken = { key, mode };
      active.set(key, token);
      return token;
    },
    end(token) {
      if (active.get(token.key) === token) active.delete(token.key);
    },
    clear() {
      active.clear();
    },
  };
}

/**
 * Returns true only when a release binding has truly settled: control is disconnected,
 * execution state is non-empty and not transitional (`releasing_control`, `connecting`,
 * `starting`, `awaiting_*`), and no active execution state or `currentTurnId` remains.
 */
export function isSettledReleaseBinding(binding: ReleaseBindingState): boolean {
  if (binding.controlConnected !== false) return false;
  const state = binding.executionState?.trim().toLowerCase() ?? '';
  if (
    !state ||
    state === 'releasing_control' ||
    state === 'connecting' ||
    state === 'starting' ||
    state.startsWith('awaiting_')
  ) {
    return false;
  }
  return !isActiveSessionState({
    executionState: state,
    currentTurnId: binding.currentTurnId ?? null,
  });
}

export function isCodexDesktopOccupied(
  session:
    | Pick<
        RemoteSessionInfo,
        'agent' | 'controlConnected' | 'online' | 'executionState' | 'hostGeneration' | 'providerSessionId' | 'desktopActive'
      >
    | null
    | undefined,
  runner?: Pick<RemoteRunnerInfo, 'hostGeneration' | 'candidates'> | null,
): boolean {
  if (!session || session.agent !== 'codex' || session.controlConnected || !session.online) return false;
  if (session.executionState === 'releasing_control') return false;
  if (session.desktopActive) return true;
  const pid = session.providerSessionId?.trim().toLowerCase();
  if (!pid || !runner?.candidates?.length) return false;
  const sameGeneration =
    !runner.hostGeneration || !session.hostGeneration || runner.hostGeneration === session.hostGeneration;
  if (!sameGeneration) return false;
  return runner.candidates.some(
    (cand) =>
      cand.provider === 'codex' &&
      cand.providerSessionId.toLowerCase() === pid &&
      cand.desktopActive === true,
  );
}

export function getLiveSessionWriteBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
  runner?: Pick<RemoteRunnerInfo, 'hostGeneration' | 'candidates'> | null,
  inFlightControlMode?: SessionControlMode | null,
): string | null {
  const transitionReason = getControlTransitionBlockReason(inFlightControlMode);
  if (transitionReason) return transitionReason;
  const live = sessions.find((item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId);
  if (!live) return null;
  if (live.executionState === 'releasing_control') return RELEASING_CONTROL_BLOCK_REASON_ZH;
  if (isCodexDesktopOccupied(live, runner)) return DESKTOP_OCCUPIED_BLOCK_REASON_ZH;
  return null;
}

export function resolveLivePromptWriteGuard(
  sessions: readonly RemoteSessionInfo[],
  target: RemoteSessionInfo,
  runners: readonly RemoteRunnerInfo[],
  sessionLocked: boolean,
  inFlightControlMode?: SessionControlMode | null,
): {
  session: RemoteSessionInfo;
  runner: RemoteRunnerInfo | undefined;
  hostGen: string;
  blockReason: string | null;
} {
  const session =
    sessions.find((item) => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId) ??
    target;
  const runner = runners.find((item) => item.id === session.runnerId);
  const hostGen = runner?.hostGeneration || session.hostGeneration || '';
  const blockReason = getSendPromptBlockReason(
    session.executionState,
    hostGen,
    sessionLocked,
    isCodexDesktopOccupied(session, runner),
    inFlightControlMode,
  );
  return { session, runner, hostGen, blockReason };
}

export function getLiveSessionPromptBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  hubSessionId: string,
  runners: readonly RemoteRunnerInfo[],
  hostGen: string,
  sessionLocked: boolean,
  fallbackSession?: RemoteSessionInfo | null,
  inFlightControlMode?: SessionControlMode | null,
): string | null {
  const live =
    sessions.find((item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId) ??
    fallbackSession ??
    null;
  const runner = runners.find((item) => item.id === runnerId) ?? null;
  return getSendPromptBlockReason(
    live?.executionState,
    hostGen,
    sessionLocked,
    isCodexDesktopOccupied(live, runner),
    inFlightControlMode,
  );
}

function isFullRemoteSession(
  value: ConfirmedControlBinding | RemoteSessionInfo,
): value is RemoteSessionInfo {
  const candidate = value as Partial<RemoteSessionInfo>;
  return (
    typeof candidate.runnerId === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.agent === 'string' &&
    typeof candidate.workspacePath === 'string' &&
    typeof candidate.online === 'boolean'
  );
}

export function applyConfirmedControlToSessions(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  confirmed: ConfirmedControlBinding | RemoteSessionInfo,
  confirmedAt: number,
): RemoteSessionInfo[] {
  const confirmedState = confirmed.executionState?.trim().toLowerCase() ?? '';
  const isIntermediateRelease =
    !confirmed.controlConnected &&
    confirmedState === 'releasing_control' &&
    !confirmed.currentTurnId?.trim();
  if (!confirmed.controlConnected && !isSettledReleaseBinding(confirmed) && !isIntermediateRelease) {
    return sessions as RemoteSessionInfo[];
  }
  let matched = false;
  let changed = false;
  const next = sessions.map((item) => {
    if (item.runnerId !== runnerId || item.hubSessionId !== confirmed.hubSessionId) {
      return item;
    }
    matched = true;
    const itemState = item.executionState?.trim().toLowerCase() ?? '';
    const isIntermediateControlState = confirmed.controlConnected
      ? itemState === 'connecting'
      : itemState === 'releasing_control';
    const existingBindingAtMs = resolveEffectiveBindingStateAtMs(item);
    if (
      item.hostGeneration !== confirmed.hostGeneration ||
      !sameProviderSessionId(item.providerSessionId, confirmed.providerSessionId) ||
      item.currentTurnId ||
      (!isIntermediateControlState && existingBindingAtMs > confirmedAt) ||
      (!confirmed.controlConnected && (Boolean(item.desktopActive) || isActiveSessionState(item)))
    ) {
      return item;
    }
    changed = true;
    return {
      ...item,
      controlConnected: confirmed.controlConnected,
      executionState: confirmed.executionState,
      currentTurnId: confirmed.currentTurnId,
      bindingStateAtMs: Math.max(confirmedAt, existingBindingAtMs),
      ...(confirmed.controlConnected ? { desktopActive: false } : {}),
    };
  });
  if (matched) return changed ? next : (sessions as RemoteSessionInfo[]);
  if (!isFullRemoteSession(confirmed) || confirmed.runnerId !== runnerId) {
    return sessions as RemoteSessionInfo[];
  }
  return [
    ...sessions,
    {
      ...confirmed,
      bindingStateAtMs: confirmedAt,
      ...(confirmed.controlConnected ? { desktopActive: false } : {}),
    },
  ];
}

export function isAlreadyConvergedControl(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  confirmed: ConfirmedControlBinding | RemoteSessionInfo,
): boolean {
  const item = sessions.find(
    (entry) => entry.runnerId === runnerId && entry.hubSessionId === confirmed.hubSessionId,
  );
  if (
    !item ||
    item.hostGeneration !== confirmed.hostGeneration ||
    !sameProviderSessionId(item.providerSessionId, confirmed.providerSessionId) ||
    item.controlConnected !== confirmed.controlConnected ||
    Boolean(item.currentTurnId?.trim())
  ) {
    return false;
  }
  if (confirmed.controlConnected) {
    return isIdleState(item.executionState) && !item.desktopActive;
  }
  return isSettledReleaseBinding(confirmed) && isSettledReleaseBinding(item) && !item.desktopActive;
}

export interface ConfirmedControlApplication {
  sessions: RemoteSessionInfo[];
  accepted: boolean;
}

export function applyConfirmedControlWithOutcome(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  confirmed: ConfirmedControlBinding | RemoteSessionInfo,
  confirmedAt: number,
): ConfirmedControlApplication {
  const next = applyConfirmedControlToSessions(sessions, runnerId, confirmed, confirmedAt);
  return {
    sessions: next,
    accepted: next !== sessions || isAlreadyConvergedControl(sessions, runnerId, confirmed),
  };
}

export function commitConfirmedControl(
  sessionsRef: { current: RemoteSessionInfo[] },
  setSessions: (updater: (prev: RemoteSessionInfo[]) => RemoteSessionInfo[]) => void,
  runnerId: string,
  { confirmedAt, ...binding }: (ConfirmedControlBinding | RemoteSessionInfo) & { confirmedAt: number },
): boolean {
  const applied = applyConfirmedControlWithOutcome(sessionsRef.current, runnerId, binding, confirmedAt);
  if (applied.sessions !== sessionsRef.current) {
    sessionsRef.current = applied.sessions;
    setSessions((prev) => applyConfirmedControlToSessions(prev, runnerId, binding, confirmedAt));
  }
  return applied.accepted;
}

export function migrateNativeWriterBusyPrompts(
  prompts: readonly OptimisticRemotePrompt[],
  runnerId: string,
  fromHubSessionId: string,
  toHubSessionId: string,
): OptimisticRemotePrompt[] {
  return prompts.map((item) =>
    item.runnerId === runnerId &&
    item.hubSessionId === fromHubSessionId &&
    item.status === 'failed' &&
    item.errorCode === 'native_writer_busy'
      ? { ...item, hubSessionId: toHubSessionId }
      : item,
  );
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

export type SessionControlMode = 'acquire' | 'release';

export interface SessionControlEffectSnapshot {
  runnerId: string;
  hubSessionId: string;
  providerSessionId?: string;
  visible: boolean | undefined;
  generation: string | undefined;
  controlConnected: boolean;
  executionState?: string | null;
  currentTurnId: string | null | undefined;
  desktopActive: boolean | undefined;
}

export interface SessionControlTransition {
  abortActive: boolean;
  clearProgress: boolean;
  notice: 'keep' | 'clear' | 'restart';
  clearReleased: boolean;
  converged?: boolean;
}

export function resolveSessionControlTransition(
  prev: SessionControlEffectSnapshot | null,
  next: SessionControlEffectSnapshot,
  hasActiveRequest: boolean,
  activeMode: SessionControlMode | null = null,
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
  const nextExecutionState = next.executionState?.trim().toLowerCase() ?? '';
  const converged =
    hasActiveRequest &&
    ((activeMode === 'acquire' && next.controlConnected && nextExecutionState !== 'releasing_control') ||
      (activeMode === 'release' && isSettledReleaseBinding(next)));
  if (converged) {
    return { abortActive: true, clearProgress: true, notice: 'clear', clearReleased, converged: true };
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
  const desktopOccupied = !effectiveReleasing && isCodexDesktopOccupied(session, runner);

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
  const interventionsBlocked = controlPending || effectiveReleasing || desktopOccupied;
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
  const retryBlockedReason = !retryBlocked
    ? ''
    : writeBlockedReason
      ? writeBlockedReason
      : !browserOnline
        ? (isEn
          ? 'Browser is offline. Reconnect before retrying.'
          : '当前浏览器已离线，请恢复网络后再重试')
        : !session.online
          ? (isEn
            ? 'Workstation is offline. Retry once reconnected.'
            : '工作站当前离线，请恢复连接后再重试')
          : waiting
            ? (isEn
              ? 'Resolve the pending approval or question before retrying.'
              : '请先处理待审批或提问后再重试')
            : isRemoteRunning
              ? (isEn
                ? 'Wait for the current turn to finish before retrying so queued order is preserved.'
                : '请等待当前轮次结束后再重试，以保持队列发送顺序')
              : hasPendingOptimisticPrompt
                ? (isEn
                  ? 'Wait for the pending message to be accepted before retrying.'
                  : '请等待上一条消息受理完成后再重试')
                : !resolvedHostGen
                  ? (isEn
                    ? 'Workstation connection is still syncing. Retry in a moment.'
                    : '工作站连接尚未就绪，请稍后再重试')
                  : (isEn
                    ? 'Wait for the current action to finish before retrying.'
                    : '请等待当前操作完成后再重试');

  const idle = !waiting && !session.currentTurnId && !isRemoteRunning;
  const canRelease =
    isControlled &&
    !fromCache &&
    browserOnline &&
    session.online &&
    runner?.online !== false &&
    (!runner?.hostGeneration || runner.hostGeneration === session.hostGeneration) &&
    runner?.sessionRelease !== false &&
    idle &&
    !hasQueued &&
    !hasPendingOptimisticPrompt &&
    !(pendingCountForSession?.(session.runnerId, session.hubSessionId) ?? 0) &&
    isIdleState(session.executionState);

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
            ? (isEn ? 'Active in Codex Desktop' : isRemoteRunning ? 'Codex 桌面端运行中' : 'Codex 桌面端占用中')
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
    retryBlockedReason,
    canContinueStep,
    interventionsBlocked,
    writeBlockedReason,
    slimStatusNote,
    canRelease,
    canTakeoverIdleCodex,
    showContext,
  };
}
