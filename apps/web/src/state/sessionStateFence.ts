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
 * Returns true when a session involves Osmat ownership (`controlConnected`), a concrete active turn
 * (`currentTurnId`), or an in-flight `releasing_control` transition. Only owned/turn-bearing/releasing
 * transitions receive client-clock `bindingStateAtMs` stamps; unowned idle and desktop-preview
 * sessions stay unstamped across disconnect/wake cycles so `desktopActive` indicators recover.
 */
export function isOwnedOrTurnBearingSession(
  session: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId' | 'controlConnected'>,
): boolean {
  return (
    session.controlConnected ||
    Boolean(session.currentTurnId?.trim()) ||
    session.executionState === 'releasing_control'
  );
}

/**
 * Returns true when both sides represent an unowned desktop preview transition (no control, no turn,
 * unstamped, and at least one side marked `desktopActive`), which must remain unstamped so
 * single-clock workstation timestamps govern settlement.
 */
function isUnownedDesktopPreviewTransition(
  old: Pick<RemoteSessionInfo, 'controlConnected' | 'currentTurnId' | 'bindingStateAtMs' | 'desktopActive'>,
  next: Pick<RemoteSessionInfo, 'controlConnected' | 'currentTurnId' | 'desktopActive'>,
): boolean {
  return (
    !old.controlConnected &&
    !next.controlConnected &&
    !old.currentTurnId?.trim() &&
    !next.currentTurnId?.trim() &&
    old.bindingStateAtMs === undefined &&
    (Boolean(old.desktopActive) || Boolean(next.desktopActive))
  );
}

/**
 * Returns true when a state transition should stamp client-clock `bindingStateAtMs`:
 * owned (`controlConnected`), turn-bearing (`currentTurnId`), `releasing_control`, or a live
 * non-preview gateway execution state settling to idle. Unowned idle disconnect/wake transitions
 * and unowned desktop previews stay unstamped so `desktopActive` badges recover immediately.
 */
export function isFenceableStateTransition(
  old: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId' | 'controlConnected' | 'bindingStateAtMs' | 'desktopActive'>,
  next: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId' | 'controlConnected' | 'desktopActive'>,
): boolean {
  if (isUnownedDesktopPreviewTransition(old, next)) return false;
  if (isOwnedOrTurnBearingSession(old) || isOwnedOrTurnBearingSession(next)) return true;
  return isActiveSessionState(old) && !isActiveSessionState(next);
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

export function normalizePositiveCursor(cursor: number | null | undefined): number | undefined {
  return typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined;
}

export function resolveEffectiveBindingCursor(
  session: Pick<RemoteSessionInfo, 'bindingCursor'> | null | undefined,
): number | undefined {
  return session ? normalizePositiveCursor(session.bindingCursor) : undefined;
}

export function maxPositiveCursor(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

export function clearSessionBindingCursor(session: RemoteSessionInfo): RemoteSessionInfo {
  if (session.bindingCursor === undefined) return session;
  const { bindingCursor: _dropped, ...rest } = session;
  return rest;
}

function isPassiveDowngrade(
  cur: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId'>,
  next: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId'>,
): boolean {
  return (
    isActiveSessionState(cur) &&
    !isActiveSessionState(next) &&
    next.executionState !== 'releasing_control'
  );
}

function isStaleControlFlip(
  cur: Partial<Pick<RemoteSessionInfo, 'controlConnected'>>,
  next: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId'> & Partial<Pick<RemoteSessionInfo, 'controlConnected'>>,
): boolean {
  return (
    cur.controlConnected !== undefined &&
    next.controlConnected !== undefined &&
    cur.controlConnected !== next.controlConnected &&
    !isActiveSessionState(next) &&
    next.executionState !== 'releasing_control'
  );
}

/**
 * Decides whether a same-identity SSE or history binding update should be rejected as stale.
 * When causal gateway cursors exist, delayed passive downgrades (`running` -> `idle`/`unknown`)
 * whose cursor does not strictly advance past `cur.bindingCursor` — or whose cursor is missing
 * while a cursor-tracked active turn is running — are rejected before touching client timestamps.
 */
export function shouldRejectBindingUpdate(
  cur: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId' | 'bindingStateAtMs' | 'bindingCursor'> &
    Partial<Pick<RemoteSessionInfo, 'controlConnected'>>,
  next: Pick<RemoteSessionInfo, 'executionState' | 'currentTurnId'> &
    Partial<Pick<RemoteSessionInfo, 'controlConnected'>>,
  observedAtMs: number | undefined,
  incomingCursor: number | undefined,
): boolean {
  const curCursor = resolveEffectiveBindingCursor(cur);
  const curBindingAt = resolveEffectiveBindingStateAtMs(cur);
  const passiveDowngrade = isPassiveDowngrade(cur, next);

  if (curCursor !== undefined && incomingCursor !== undefined) {
    if (incomingCursor < curCursor) return true;
    if (incomingCursor === curCursor) {
      if (passiveDowngrade || isStaleControlFlip(cur, next)) return true;
      return observedAtMs !== undefined && curBindingAt > observedAtMs;
    }
    return observedAtMs !== undefined && curBindingAt > observedAtMs && isStaleControlFlip(cur, next);
  }
  if (curCursor !== undefined && incomingCursor === undefined && passiveDowngrade) {
    return true;
  }
  return observedAtMs !== undefined && curBindingAt > observedAtMs;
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
 * stale snapshots using causal gateway `bindingCursor` order when both cursors exist and falling
 * back to client-clock `bindingStateAtMs`, while keeping unowned idle and desktop-preview
 * sessions unstamped across disconnect/wake cycles.
 */
export function reconcileSessionSnapshot(
  old: RemoteSessionInfo | undefined,
  incoming: RemoteSessionInfo,
  snapshotStartedAt?: number,
  snapshotCursor?: number,
  cursorReset = false,
  retained = false,
  allowCursorlessDowngrade = false,
): RemoteSessionInfo {
  if (retained) {
    if (old && old.online && incoming.online) return old;
    return reconcileSessionSnapshot(old, incoming, snapshotStartedAt, undefined, cursorReset, false);
  }
  const snapCursor = normalizePositiveCursor(snapshotCursor);
  if (snapshotStartedAt === undefined && snapCursor === undefined) return incoming;
  if (
    old &&
    old.hostGeneration === incoming.hostGeneration &&
    (sameProviderSessionId(old.providerSessionId, incoming.providerSessionId) || !incoming.providerSessionId?.trim())
  ) {
    const oldAtMs = resolveEffectiveBindingStateAtMs(old);
    const oldCursor = cursorReset ? undefined : resolveEffectiveBindingCursor(old);
    const goingOffline = old.online && !incoming.online;
    if (!goingOffline) {
      const passiveDowngrade = isPassiveDowngrade(old, incoming);
      if (oldCursor !== undefined && snapCursor !== undefined) {
        if (snapCursor < oldCursor) return old;
        if (snapCursor === oldCursor) {
          if (passiveDowngrade) return old;
          if (snapshotStartedAt !== undefined && oldAtMs > snapshotStartedAt) return old;
        } else if (
          snapshotStartedAt !== undefined &&
          oldAtMs > snapshotStartedAt &&
          (passiveDowngrade || isStaleControlFlip(old, incoming))
        ) {
          return old;
        }
      } else if (oldCursor !== undefined && snapCursor === undefined && passiveDowngrade && !allowCursorlessDowngrade) {
        return old;
      } else if (snapshotStartedAt !== undefined && oldAtMs > snapshotStartedAt) {
        return old;
      }
    }
    const changed =
      old.online !== incoming.online ||
      old.controlConnected !== incoming.controlConnected ||
      old.executionState !== incoming.executionState ||
      (old.currentTurnId ?? null) !== (incoming.currentTurnId ?? null);
    const fenceableTransition = isFenceableStateTransition(old, incoming);
    const clearStaleCloudCursor = allowCursorlessDowngrade && snapCursor === undefined && changed;
    const restampRecoveredCloudCursor =
      oldCursor === undefined && snapCursor !== undefined && isOwnedOrTurnBearingSession(incoming);
    const nextBindingCursor =
      clearStaleCloudCursor
        ? undefined
        : fenceableTransition || oldCursor !== undefined
          ? (changed || isFenceableActiveSession(incoming) || restampRecoveredCloudCursor
              ? maxPositiveCursor(oldCursor, snapCursor)
              : oldCursor)
          : undefined;
    const base = nextBindingCursor === undefined ? clearSessionBindingCursor(incoming) : incoming;
    if (old.bindingStateAtMs !== undefined || (changed && fenceableTransition)) {
      const nextAtMs =
        changed && snapshotStartedAt !== undefined
          ? Math.max(snapshotStartedAt, oldAtMs)
          : old.bindingStateAtMs;
      return {
        ...base,
        ...(nextAtMs !== undefined ? { bindingStateAtMs: nextAtMs } : {}),
        ...(nextBindingCursor !== undefined ? { bindingCursor: nextBindingCursor } : {}),
        ...(incoming.controlConnected ? { desktopActive: false } : {}),
      };
    }
    const stamped = stampActiveSessionTimestamp(base, snapshotStartedAt);
    return nextBindingCursor !== undefined && stamped.bindingCursor !== nextBindingCursor
      ? { ...stamped, bindingCursor: nextBindingCursor }
      : stamped;
  }
  const stamped = stampActiveSessionTimestamp(incoming, snapshotStartedAt);
  if (snapCursor !== undefined && isOwnedOrTurnBearingSession(incoming)) {
    return { ...stamped, bindingCursor: snapCursor };
  }
  return stamped;
}
