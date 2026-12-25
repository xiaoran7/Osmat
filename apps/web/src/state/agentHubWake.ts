/**
 * AgentHub foreground & online wake controller (`agentHubWake.ts`).
 * Forces immediate SSE revival (`staleThresholdMs = 0`) on `online` or after hiding >= 3 s,
 * and coalesces rapid bursts with a 1 s leading-plus-trailing window.
 * Author: Tanner
 */
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';

export const WAKE_COOLDOWN_MS = 1_000;
export const DEFAULT_WAKE_STALE_THRESHOLD_MS = 20_000;
export const MIN_HIDDEN_FORCE_REVIVE_MS = 3_000;

export type WakeTriggerReason = 'visibility' | 'online' | 'power-resumed';

export interface WakeExecutionContext {
  reason: WakeTriggerReason;
  forceRevive: boolean;
  staleThresholdMs: number;
  hiddenDurationMs: number | null;
}

export interface AgentHubWakeOptions {
  isHidden: () => boolean;
  onWake: (ctx: WakeExecutionContext) => void;
  cooldownMs?: number;
  staleThresholdMs?: number;
  minHiddenForceReviveMs?: number;
  now?: () => number;
}

export function createAgentHubWakeController(options: AgentHubWakeOptions) {
  const {
    isHidden, onWake,
    cooldownMs = WAKE_COOLDOWN_MS,
    staleThresholdMs = DEFAULT_WAKE_STALE_THRESHOLD_MS,
    minHiddenForceReviveMs = MIN_HIDDEN_FORCE_REVIVE_MS,
    now = () => Date.now(),
  } = options;
  let hiddenAtMs: number | null = isHidden() ? now() : null;
  let latchedForceRevive = false;
  let lastWakeAtMs: number | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pending: { reason: WakeTriggerReason; forceRevive: boolean; hiddenDurationMs: number | null } | null = null;
  let disposed = false;

  const cancelPending = () => {
    if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
    pending = null;
  };
  const executeWake = (reason: WakeTriggerReason, forceRevive: boolean, hiddenDurationMs: number | null) => {
    lastWakeAtMs = now();
    latchedForceRevive = false;
    pending = null;
    onWake({ reason, forceRevive, staleThresholdMs: forceRevive ? 0 : staleThresholdMs, hiddenDurationMs });
  };
  const isForceReviveReason = (reason: WakeTriggerReason) => reason === 'online' || reason === 'power-resumed';
  const trigger = (reason: WakeTriggerReason) => {
    if (disposed) return;
    if (isHidden()) {
      if (isForceReviveReason(reason) || pending?.forceRevive) latchedForceRevive = true;
      hiddenAtMs ??= now();
      cancelPending();
      return;
    }
    const currentNow = now();
    const hiddenDurationMs = hiddenAtMs !== null ? Math.max(0, currentNow - hiddenAtMs) : null;
    hiddenAtMs = null;
    const forceRevive = isForceReviveReason(reason) || latchedForceRevive || (hiddenDurationMs !== null && hiddenDurationMs >= minHiddenForceReviveMs);
    if (lastWakeAtMs === null || currentNow - lastWakeAtMs >= cooldownMs) {
      cancelPending();
      executeWake(reason, forceRevive, hiddenDurationMs);
      return;
    }
    pending = {
      reason,
      forceRevive: (pending?.forceRevive ?? false) || forceRevive,
      hiddenDurationMs: hiddenDurationMs ?? pending?.hiddenDurationMs ?? null,
    };
    if (pendingTimer !== null) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (disposed) return;
      if (isHidden()) {
        if (pending?.forceRevive) latchedForceRevive = true;
        hiddenAtMs ??= now();
        pending = null;
        return;
      }
      if (pending) executeWake(pending.reason, pending.forceRevive, pending.hiddenDurationMs);
    }, Math.max(0, cooldownMs - (currentNow - lastWakeAtMs)));
  };

  const handleVisibilityChange = () => trigger('visibility');
  const handleOnline = () => trigger('online');
  const handlePowerResumed = () => {
    if (!isBrowserOnline()) return;
    trigger('power-resumed');
  };
  const dispose = () => { disposed = true; latchedForceRevive = false; cancelPending(); };
  const attach = (
    doc: Pick<Document, 'addEventListener' | 'removeEventListener'> | null = typeof document !== 'undefined' ? document : null,
    win: Pick<Window, 'addEventListener' | 'removeEventListener'> | null = typeof window !== 'undefined' ? window : null,
  ) => {
    doc?.addEventListener('visibilitychange', handleVisibilityChange);
    win?.addEventListener('online', handleOnline);
    win?.addEventListener(OSMAT_POWER_RESUMED_EVENT, handlePowerResumed);
    return () => {
      doc?.removeEventListener('visibilitychange', handleVisibilityChange);
      win?.removeEventListener('online', handleOnline);
      win?.removeEventListener(OSMAT_POWER_RESUMED_EVENT, handlePowerResumed);
      dispose();
    };
  };
  return { handleVisibilityChange, handleOnline, handlePowerResumed, hasPendingTrailingWake: () => pendingTimer !== null, dispose, attach };
}
