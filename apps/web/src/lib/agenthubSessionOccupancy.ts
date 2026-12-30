/**
 * Pure, DOM-free session occupancy and candidate freshness resolution helpers (`agenthubSessionOccupancy.ts`).
 * Extracted from `agenthubSessionTree.ts` to keep occupancy/release-fence logic cohesive and under the line ceiling.
 * Author: Tanner
 */
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from './agenthubRemoteFold';

const LIVE_RUNNING_STATE_RE = /^(?:running|active|streaming|executing|thinking|working|busy|in_progress)$/i;
const LIVE_WAITING_STATE_RE = /^(?:awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i;
const TERMINAL_EXECUTION_STATE_RE =
  /^(?:completed|done|failed|error|interrupted|stopped|cancelled|canceled|exited|terminated)$/iu;

export function isLiveRunningExecutionState(raw: string | undefined): boolean {
  return LIVE_RUNNING_STATE_RE.test((raw ?? '').trim());
}

export function isLiveWaitingExecutionState(raw: string | undefined): boolean {
  return LIVE_WAITING_STATE_RE.test((raw ?? '').trim());
}

export function isAnyLiveExecutionState(raw: string | undefined): boolean {
  return isLiveRunningExecutionState(raw) || isLiveWaitingExecutionState(raw);
}

export function isTerminalExecutionState(state: string | undefined): boolean {
  return TERMINAL_EXECUTION_STATE_RE.test((state ?? '').trim());
}

export interface SessionOccupancyInput {
  session: RemoteSessionInfo;
  runner?: RemoteRunnerInfo;
  candidate?: RemoteDiscoveryCandidate;
  hasControlledSibling: boolean;
}

export interface SessionOccupancyResult {
  controlConnected: boolean;
  currentTurnId: string | null;
  runnerOffline: boolean;
  resolvedState: string;
  resolvedDesktopActive: boolean;
  resolvedAgent: string;
  lastActivityAtMs: number | undefined;
  desktopSessionId: string | undefined;
}

/**
 * Resolves live execution state and desktop occupancy for a bound session against its runner's `/hello` candidate.
 * Avoids suppressing authoritative live `candidate.desktopActive === true` behind client wall-clock `bindingStateAtMs`
 * while preserving `releasing_control`, controlled-session, sibling-owner, and stale host-generation guards.
 */
export function resolveSessionOccupancy(input: SessionOccupancyInput): SessionOccupancyResult {
  const { session: sess, runner, candidate: cand, hasControlledSibling } = input;
  const pid = sess.providerSessionId;
  const staleBinding = Boolean(
    runner?.hostGeneration && sess.hostGeneration && runner.hostGeneration !== sess.hostGeneration,
  );
  const controlConnected = !staleBinding && sess.controlConnected;
  const currentTurnId = staleBinding ? null : (sess.currentTurnId ?? null);
  const rawState = staleBinding ? 'unknown' : sess.executionState.trim().toLowerCase();
  const candState = (cand?.executionState || '').trim().toLowerCase();
  const candidateAt = cand?.lastActivityAtMs;
  const codexTurnKnown = cand?.provider === 'codex' && typeof cand.desktopActive === 'boolean';
  const sessionActivityAt = staleBinding ? undefined : sess.lastActivityAtMs;
  const hasBindingFence = !staleBinding && sess.bindingStateAtMs !== undefined;
  const candCanDriveStatus =
    !controlConnected && !hasControlledSibling && !currentTurnId && rawState !== 'releasing_control';
  const candIsNewer = sessionActivityAt === undefined
    ? hasBindingFence
      ? candidateAt !== undefined && candidateAt > (sess.bindingStateAtMs ?? 0)
      : !isTerminalExecutionState(rawState) && !(codexTurnKnown && isAnyLiveExecutionState(rawState))
    : candidateAt !== undefined && (candidateAt > sessionActivityAt ||
      (codexTurnKnown && !hasBindingFence && candidateAt === sessionActivityAt && !isTerminalExecutionState(rawState)));
  const candIsTerminal = isTerminalExecutionState(candState);
  const candExplicitlySettled = candIsTerminal || cand?.desktopActive === false
    || (candState === 'idle' && cand?.desktopActive !== true && cand?.provider === 'antigravity');
  const candIsLive = !candExplicitlySettled && (isAnyLiveExecutionState(candState) || Boolean(cand?.desktopActive));
  const candNotNewerThanSession =
    sessionActivityAt !== undefined && candidateAt !== undefined && candidateAt <= sessionActivityAt;
  const candLiveDesktop =
    !staleBinding &&
    candCanDriveStatus &&
    !candExplicitlySettled &&
    cand?.desktopActive === true &&
    !candNotNewerThanSession &&
    !isTerminalExecutionState(rawState);
  const livePreview = candCanDriveStatus && candIsNewer && candIsLive;
  const runnerOffline = Boolean(runner ? !runner.online || (sess.gatewayHistory && !sess.online) : !sess.online);

  let resolvedState = staleBinding ? 'idle' : rawState || 'unknown';
  const finishedControlledTurn = controlConnected && !currentTurnId && rawState === 'running' &&
    codexTurnKnown && candState === 'idle' && cand?.desktopActive === false &&
    (candidateAt ?? 0) >= (sess.lastActivityAtMs ?? 0);
  // Codex reports unknown after closing a thread. Its catalog timestamp may predate the release.
  const idlePreview = rawState === 'unknown' && !controlConnected && !currentTurnId && !sess.desktopActive &&
    cand?.provider === 'codex' && cand.desktopActive === false &&
    (candState === '' || candState === 'idle' || candIsTerminal);
  if (finishedControlledTurn || idlePreview) {
    resolvedState = 'idle';
  } else if (candCanDriveStatus && candExplicitlySettled
      && (candIsNewer || (!codexTurnKnown && isAnyLiveExecutionState(rawState) && (candidateAt ?? 0) >= (sess.lastActivityAtMs ?? 0)))) {
    resolvedState = candIsTerminal ? candState : 'idle';
  } else if (livePreview) {
    resolvedState = isAnyLiveExecutionState(candState) ? candState : 'running';
  } else if (candLiveDesktop && (isAnyLiveExecutionState(candState) || rawState !== 'unknown')) {
    resolvedState = isAnyLiveExecutionState(candState) ? candState : 'running';
  }

  const resolvedDesktopActive = !runnerOffline && !controlConnected && (
    isAnyLiveExecutionState(resolvedState) ||
    candLiveDesktop ||
    (!staleBinding && !candExplicitlySettled && rawState === 'unknown' && sess.desktopActive === true)
  );

  const resolvedAgent =
    (!sess.agent || sess.agent === 'agent' || sess.agent === 'unknown') && cand?.provider
      ? cand.provider
      : sess.agent;

  const codexPreview = resolvedDesktopActive && !currentTurnId && resolvedAgent === 'codex';
  const resolvedLastActivityAtMs =
    typeof sess.lastActivityAtMs === 'number' && typeof cand?.lastActivityAtMs === 'number'
      ? Math.max(sess.lastActivityAtMs, cand.lastActivityAtMs)
      : (sess.lastActivityAtMs ?? cand?.lastActivityAtMs);

  return {
    controlConnected,
    currentTurnId,
    runnerOffline,
    resolvedState,
    resolvedDesktopActive,
    resolvedAgent,
    lastActivityAtMs: codexPreview && cand?.desktopActive && candidateAt ? candidateAt : resolvedLastActivityAtMs,
    desktopSessionId: livePreview || codexPreview || (candLiveDesktop && !runnerOffline) ? pid : undefined,
  };
}
