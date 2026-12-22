import type { RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { isAnyLiveExecutionState } from '../lib/agenthubSessionTree';

/**
 * Returns true when a remote session represents active execution (`running`, waiting states,
 * or a non-empty `currentTurnId`), rather than a passive `idle` / terminal record.
 */
export function isActiveSessionState(
  session: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId'>,
): boolean {
  return isAnyLiveExecutionState(session.executionState) || Boolean(session.currentTurnId?.trim());
}

/**
 * Resolves the effective timestamp used to fence out stale snapshots and history bindings.
 * Falls back to `lastActivityAtMs` only for active sessions when `bindingStateAtMs` is absent,
 * so passive `idle` sessions remain unstamped for unowned Codex preview detection.
 */
export function resolveEffectiveBindingStateAtMs(
  session: Pick<
    RemoteSessionInfo,
    'bindingStateAtMs' | 'lastActivityAtMs' | 'executionState' | 'currentTurnId'
  > | null | undefined,
): number {
  if (!session) return 0;
  if (typeof session.bindingStateAtMs === 'number' && Number.isFinite(session.bindingStateAtMs)) {
    return session.bindingStateAtMs;
  }
  if (
    isActiveSessionState(session) &&
    typeof session.lastActivityAtMs === 'number' &&
    Number.isFinite(session.lastActivityAtMs)
  ) {
    return session.lastActivityAtMs;
  }
  return 0;
}

/**
 * Stamps `bindingStateAtMs` on newly discovered active sessions when `snapshotStartedAt` is provided,
 * while leaving passive `idle` sessions unstamped.
 */
export function stampActiveSessionTimestamp(
  session: RemoteSessionInfo,
  snapshotStartedAt?: number,
): RemoteSessionInfo {
  if (snapshotStartedAt === undefined || session.bindingStateAtMs !== undefined) return session;
  if (!isActiveSessionState(session)) return session;
  return { ...session, bindingStateAtMs: snapshotStartedAt };
}

/**
 * Reconciles an incoming snapshot session against the previously stored record, fencing out
 * stale snapshots that predate active state while preserving legitimate transitions to `idle`.
 */
export function reconcileSessionSnapshot(
  old: RemoteSessionInfo | undefined,
  incoming: RemoteSessionInfo,
  snapshotStartedAt?: number,
): RemoteSessionInfo {
  if (snapshotStartedAt === undefined) return incoming;
  if (
    old &&
    old.hostGeneration === incoming.hostGeneration &&
    old.providerSessionId === incoming.providerSessionId
  ) {
    const changed =
      old.controlConnected !== incoming.controlConnected ||
      old.executionState !== incoming.executionState ||
      (old.currentTurnId ?? null) !== (incoming.currentTurnId ?? null);
    if (resolveEffectiveBindingStateAtMs(old) > snapshotStartedAt) {
      return old;
    }
    if (changed || old.bindingStateAtMs !== undefined) {
      return {
        ...incoming,
        bindingStateAtMs: changed ? snapshotStartedAt : old.bindingStateAtMs,
        desktopActive: false,
      };
    }
    return stampActiveSessionTimestamp(incoming, snapshotStartedAt);
  }
  return stampActiveSessionTimestamp(incoming, snapshotStartedAt);
}
