/**
 * Osmat — AgentHub Foreground & Online Wake Orchestrator (`agentHubWake.ts`).
 * Tracks background transitions (`hiddenAtMs`) so short mobile suspends revive
 * half-open SSE streams immediately with zero stale threshold, and coalesces
 * rapid wake bursts with a leading-plus-trailing 1,000 ms window.
 * Author: Tanner
 */

export const WAKE_COOLDOWN_MS = 1_000;
export const DEFAULT_WAKE_STALE_THRESHOLD_MS = 20_000;

export type WakeTriggerReason = 'visibility' | 'online';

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
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AgentHubWakeController {
  handleVisibilityChange: () => void;
  handleOnline: () => void;
  getHiddenAtMs: () => number | null;
  hasPendingTrailingWake: () => boolean;
  dispose: () => void;
  attach: (
    doc?: Pick<Document, 'addEventListener' | 'removeEventListener'> | null,
    win?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null,
  ) => () => void;
}

export function createAgentHubWakeController(options: AgentHubWakeOptions): AgentHubWakeController {
  const {
    isHidden,
    onWake,
    cooldownMs = WAKE_COOLDOWN_MS,
    staleThresholdMs = DEFAULT_WAKE_STALE_THRESHOLD_MS,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  } = options;

  let hiddenAtMs: number | null = isHidden() ? now() : null;
  let lastWakeAtMs: number | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingForceRevive = false;
  let pendingReason: WakeTriggerReason = 'visibility';
  let disposed = false;

  const cancelPending = () => {
    if (pendingTimer !== null) {
      clearTimer(pendingTimer);
      pendingTimer = null;
    }
    pendingForceRevive = false;
  };

  const executeWake = (reason: WakeTriggerReason, forceRevive: boolean) => {
    const currentNow = now();
    const hiddenDurationMs = hiddenAtMs !== null ? Math.max(0, currentNow - hiddenAtMs) : null;
    hiddenAtMs = null;
    lastWakeAtMs = currentNow;
    pendingForceRevive = false;
    onWake({
      reason,
      forceRevive,
      staleThresholdMs: forceRevive ? 0 : staleThresholdMs,
      hiddenDurationMs,
    });
  };

  const trigger = (reason: WakeTriggerReason) => {
    if (disposed) return;
    if (isHidden()) {
      hiddenAtMs ??= now();
      cancelPending();
      return;
    }
    const forceRevive = reason === 'online' || hiddenAtMs !== null;
    const currentNow = now();
    if (lastWakeAtMs === null || currentNow - lastWakeAtMs >= cooldownMs) {
      cancelPending();
      executeWake(reason, forceRevive);
      return;
    }
    pendingReason = reason;
    pendingForceRevive = pendingForceRevive || forceRevive;
    if (pendingTimer !== null) return;
    const remainingMs = Math.max(0, cooldownMs - (currentNow - lastWakeAtMs));
    pendingTimer = setTimer(() => {
      pendingTimer = null;
      if (disposed) return;
      if (isHidden()) {
        hiddenAtMs ??= now();
        pendingForceRevive = false;
        return;
      }
      executeWake(pendingReason, pendingForceRevive || hiddenAtMs !== null);
    }, remainingMs);
  };

  const handleVisibilityChange = () => trigger('visibility');
  const handleOnline = () => trigger('online');

  const dispose = () => {
    disposed = true;
    cancelPending();
  };

  const attach: AgentHubWakeController['attach'] = (
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
  ) => {
    doc?.addEventListener('visibilitychange', handleVisibilityChange);
    win?.addEventListener('online', handleOnline);
    return () => {
      doc?.removeEventListener('visibilitychange', handleVisibilityChange);
      win?.removeEventListener('online', handleOnline);
      dispose();
    };
  };

  return {
    handleVisibilityChange,
    handleOnline,
    getHiddenAtMs: () => hiddenAtMs,
    hasPendingTrailingWake: () => pendingTimer !== null,
    dispose,
    attach,
  };
}
