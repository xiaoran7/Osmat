import type { RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { isAnyLiveExecutionState, sameProviderSessionId } from '../lib/agenthubSessionTree';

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
 * Only sessions owned by Osmat (`controlConnected`) or tracking a concrete `currentTurnId`
 * receive client-clock fencing stamps; unowned desktop previews stay unstamped so discovery
 * timestamps remain on a single workstation clock and `desktopActive` badges are preserved.
 */
export function isFenceableActiveSession(
  session: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId' | 'controlConnected'>,
): boolean {
  return isActiveSessionState(session) && (session.controlConnected || Boolean(session.currentTurnId?.trim()));
}

/**
 * Resolves the client-clock timestamp used to fence out stale snapshots and history bindings.
 * Strictly reads client-assigned `bindingStateAtMs` and never falls back to server/workstation
 * `lastActivityAtMs` (which would cause cross-clock skew rejections when workstation clocks lead).
 */
export function resolveEffectiveBindingStateAtMs(
  session: Pick<RemoteSessionInfo, 'bindingStateAtMs'> | null | undefined,
): number {
  if (!session) return 0;
  return typeof session.bindingStateAtMs === 'number' && Number.isFinite(session.bindingStateAtMs)
    ? session.bindingStateAtMs
    : 0;
}

/**
 * Stamps client-clock `bindingStateAtMs` on newly discovered fenceable active sessions while
 * leaving passive `idle` and unowned desktop preview sessions unstamped.
 */
export function stampActiveSessionTimestamp(
  session: RemoteSessionInfo,
  snapshotStartedAt?: number,
): RemoteSessionInfo {
  if (snapshotStartedAt === undefined || session.bindingStateAtMs !== undefined) return session;
  if (!isFenceableActiveSession(session)) return session;
  return { ...session, bindingStateAtMs: snapshotStartedAt };
}

/**
 * Reconciles an incoming snapshot session against the previously stored record, fencing out
 * stale snapshots that predate client-observed state while preserving legitimate transitions
 * and unowned `desktopActive` indicators.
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
    (sameProviderSessionId(old.providerSessionId, incoming.providerSessionId) || !incoming.providerSessionId?.trim())
  ) {
    const oldAtMs = resolveEffectiveBindingStateAtMs(old);
    const goingOffline = old.online && !incoming.online;
    if (!goingOffline && oldAtMs > snapshotStartedAt) {
      return old;
    }
    const changed =
      old.online !== incoming.online ||
      old.controlConnected !== incoming.controlConnected ||
      old.executionState !== incoming.executionState ||
      (old.currentTurnId ?? null) !== (incoming.currentTurnId ?? null);
    const isUnownedDesktopPreview =
      !old.controlConnected &&
      !incoming.controlConnected &&
      !old.currentTurnId?.trim() &&
      !incoming.currentTurnId?.trim() &&
      old.bindingStateAtMs === undefined &&
      (Boolean(old.desktopActive) || Boolean(incoming.desktopActive));
    if (isUnownedDesktopPreview) {
      return incoming;
    }
    if (changed || old.bindingStateAtMs !== undefined) {
      return {
        ...incoming,
        bindingStateAtMs: changed ? Math.max(snapshotStartedAt, oldAtMs) : old.bindingStateAtMs,
        ...(incoming.controlConnected ? { desktopActive: false } : {}),
      };
    }
    return stampActiveSessionTimestamp(incoming, snapshotStartedAt);
  }
  return stampActiveSessionTimestamp(incoming, snapshotStartedAt);
}
