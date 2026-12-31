/**
 * Per-endpoint HTTP 429 `Retry-After` cooldown tracker (`rateLimitCooldown.ts`).
 * Computes cooldown deadlines strictly on the local host clock (`Date.now() + clampedMs`),
 * gates background polling / preloader resyncs until expiry, and resets immediately on endpoint/auth changes.
 * Author: Tanner
 */
import { DEFAULT_RETRY_AFTER_CAP_MS, parseRetryAfterMs } from '@osmat/plugins/http-resilience';

export const DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS = DEFAULT_RETRY_AFTER_CAP_MS;
export const DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS = 5_000;

export function computeHeaderlessRateLimitBackoffMs(
  attempt: number,
  maxMs = DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS,
): number {
  const cap = Number.isFinite(maxMs) ? Math.max(0, Math.round(maxMs)) : DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS;
  if (cap <= 0) return 0;
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.min(10, Math.floor(attempt))) : 0;
  return Math.min(cap, DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS * (2 ** safeAttempt));
}

export interface RateLimitCooldownTracker {
  record: (endpointKey: string, retryAfterMs: number | null | undefined, nowMs?: number) => number | null;
  recordFallback: (endpointKey: string, nowMs?: number) => number | null;
  recordHeader: (endpointKey: string, retryAfterHeader: string | null | undefined, nowMs?: number) => number | null;
  getRetryUntilMs: (endpointKey: string, nowMs?: number) => number | null;
  getRemainingMs: (endpointKey: string, nowMs?: number) => number;
  isCoolingDown: (endpointKey: string, nowMs?: number) => boolean;
  clear: (endpointKey?: string) => void;
}

export function createRateLimitCooldownTracker(
  maxMs = DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS,
): RateLimitCooldownTracker {
  const cap = Number.isFinite(maxMs) ? Math.max(0, Math.round(maxMs)) : DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS;
  const deadlines = new Map<string, number>();
  const fallbackAttempts = new Map<string, number>();

  const getRetryUntilMs = (endpointKey: string, nowMs = Date.now()): number | null => {
    const until = deadlines.get(endpointKey);
    if (until === undefined) return null;
    if (until <= nowMs) {
      deadlines.delete(endpointKey);
      return null;
    }
    return until;
  };

  const record = (endpointKey: string, retryAfterMs: number | null | undefined, nowMs = Date.now()): number | null => {
    if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
      return getRetryUntilMs(endpointKey, nowMs);
    }
    const clamped = Math.min(cap, Math.round(retryAfterMs));
    if (clamped <= 0) {
      return getRetryUntilMs(endpointKey, nowMs);
    }
    fallbackAttempts.delete(endpointKey);
    const existingUntil = getRetryUntilMs(endpointKey, nowMs) ?? 0;
    const until = Math.max(existingUntil, nowMs + clamped);
    deadlines.set(endpointKey, until);
    return until;
  };

  const recordFallback = (endpointKey: string, nowMs = Date.now()): number | null => {
    const attempt = fallbackAttempts.get(endpointKey) ?? 0;
    const fallbackMs = computeHeaderlessRateLimitBackoffMs(attempt, cap);
    fallbackAttempts.set(endpointKey, attempt + 1);
    if (fallbackMs <= 0) {
      return getRetryUntilMs(endpointKey, nowMs);
    }
    const existingUntil = getRetryUntilMs(endpointKey, nowMs) ?? 0;
    const until = Math.max(existingUntil, nowMs + fallbackMs);
    deadlines.set(endpointKey, until);
    return until;
  };

  return {
    record,
    recordFallback,
    recordHeader(endpointKey, retryAfterHeader, nowMs = Date.now()) {
      return record(endpointKey, parseRetryAfterMs(retryAfterHeader, cap, nowMs), nowMs);
    },
    getRetryUntilMs,
    getRemainingMs(endpointKey, nowMs = Date.now()) {
      const until = getRetryUntilMs(endpointKey, nowMs);
      return until === null ? 0 : Math.max(0, until - nowMs);
    },
    isCoolingDown(endpointKey, nowMs = Date.now()) {
      return getRetryUntilMs(endpointKey, nowMs) !== null;
    },
    clear(endpointKey?: string) {
      if (endpointKey === undefined) {
        deadlines.clear();
        fallbackAttempts.clear();
      } else {
        deadlines.delete(endpointKey);
        fallbackAttempts.delete(endpointKey);
      }
    },
  };
}

export function syncRateLimitFromFeedback(
  tracker: RateLimitCooldownTracker,
  endpointKey: string,
  feedback: { pending: boolean; offline: boolean; retryAfterMs?: number; rateLimited?: boolean },
  nowMs?: number,
): void {
  if (feedback.offline && typeof feedback.retryAfterMs === 'number' && feedback.retryAfterMs > 0) {
    tracker.record(endpointKey, feedback.retryAfterMs, nowMs);
  } else if (feedback.offline && feedback.rateLimited) {
    tracker.recordFallback(endpointKey, nowMs);
  } else if (!feedback.pending && !feedback.offline) {
    tracker.clear(endpointKey);
  }
}

export function resolveRateLimitedPollDelayMs(
  tracker: RateLimitCooldownTracker,
  endpointKey: string,
  baseDelayMs: number,
  nowMs = Date.now(),
): number {
  const remainingMs = tracker.getRemainingMs(endpointKey, nowMs);
  return remainingMs > 0 ? Math.max(baseDelayMs, remainingMs) : baseDelayMs;
}

export interface BoundRateLimitCooldown {
  isCoolingDown: () => boolean;
  onRateLimited: (retryAfterMs?: number) => number | null;
  onHeaderlessRateLimited: () => number | null;
}

export function bindRateLimitCooldown(
  tracker: RateLimitCooldownTracker,
  endpointKey: string,
): BoundRateLimitCooldown {
  return {
    isCoolingDown: () => tracker.isCoolingDown(endpointKey),
    onRateLimited: (retryAfterMs?: number) =>
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? tracker.record(endpointKey, retryAfterMs)
        : tracker.recordFallback(endpointKey),
    onHeaderlessRateLimited: () => tracker.recordFallback(endpointKey),
  };
}
