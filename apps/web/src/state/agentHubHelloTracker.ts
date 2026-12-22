/**
 * Pure per-runner `/hello` TTL, burst throttle, and latest-wins in-flight tracker.
 * Separates `lastSuccessAt` from `lastAttemptAt` so failed or timed-out wake calls
 * never poison `HELLO_TTL_MS` or block immediate retry.
 * Author: Tanner
 */

export const HELLO_READY_THROTTLE_MS = 1_500;
export const HELLO_TTL_MS = 20_000;

export type HelloAttemptDecision =
  | { allowed: true; token: number }
  | { allowed: false; retryAfterMs: number };

export interface RunnerHelloTracker {
  isStale(runnerId: string, now?: number): boolean;
  beginAttempt(runnerId: string, now?: number, force?: boolean): HelloAttemptDecision;
  finishAttempt(runnerId: string, token: number, succeeded: boolean, now?: number): boolean;
  clear(): void;
}

export function createRunnerHelloTracker(
  throttleMs = HELLO_READY_THROTTLE_MS,
  ttlMs = HELLO_TTL_MS,
): RunnerHelloTracker {
  const lastSuccessAt = new Map<string, number>();
  const lastAttemptAt = new Map<string, number>();
  const inFlightToken = new Map<string, number>();
  let nextToken = 0;

  return {
    isStale(runnerId: string, now = Date.now()): boolean {
      const lastOk = lastSuccessAt.get(runnerId) ?? 0;
      return now - lastOk >= ttlMs;
    },

    beginAttempt(runnerId: string, now = Date.now(), force = false): HelloAttemptDecision {
      if (!force) {
        const lastAt = lastAttemptAt.get(runnerId) ?? 0;
        const elapsed = now - lastAt;
        if (elapsed < throttleMs) {
          return {
            allowed: false,
            retryAfterMs: Math.max(200, throttleMs - elapsed + 50),
          };
        }
      }
      const token = ++nextToken;
      lastAttemptAt.set(runnerId, now);
      inFlightToken.set(runnerId, token);
      return { allowed: true, token };
    },

    finishAttempt(runnerId: string, token: number, succeeded: boolean, now = Date.now()): boolean {
      if (inFlightToken.get(runnerId) !== token) return false;
      inFlightToken.delete(runnerId);
      if (succeeded) {
        lastSuccessAt.set(runnerId, now);
      } else {
        lastAttemptAt.delete(runnerId);
      }
      return true;
    },

    clear(): void {
      lastSuccessAt.clear();
      lastAttemptAt.clear();
      inFlightToken.clear();
    },
  };
}
