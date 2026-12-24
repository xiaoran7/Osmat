/**
 * Pure per-runner `/hello` TTL, burst throttle, and latest-wins in-flight tracker.
 * Separates `lastSuccessAt` from `lastAttemptAt` so failed or timed-out wake calls
 * never poison `HELLO_TTL_MS` while still preserving 1.5s burst throttling on rapid 500s.
 * Author: Tanner
 */

export const HELLO_READY_THROTTLE_MS = 1_500;
export const HELLO_TTL_MS = 20_000;

export type HelloAttemptDecision =
  | { allowed: true; token: number }
  | { allowed: false; retryAfterMs: number };

const EMPTY_ACTIVE_IDS: ReadonlySet<string> = new Set();

export interface RunnerHelloTracker {
  isStale(runnerId: string, now?: number): boolean;
  activeRunnerIds(): ReadonlySet<string>;
  beginAttempt(runnerId: string, now?: number, force?: boolean): HelloAttemptDecision;
  finishAttempt(runnerId: string, token: number, succeeded: boolean, now?: number): boolean;
  clear(): void;
}

export function createRunnerHelloTracker(
  throttleMs = HELLO_READY_THROTTLE_MS,
  ttlMs = HELLO_TTL_MS,
  onActiveChange?: (activeIds: ReadonlySet<string>) => void,
): RunnerHelloTracker {
  const lastSuccessAt = new Map<string, number>();
  const lastAttemptAt = new Map<string, number>();
  const inFlightToken = new Map<string, number>();
  let activeSnapshot: ReadonlySet<string> = EMPTY_ACTIVE_IDS;
  let nextToken = 0;

  const publishActive = () => {
    activeSnapshot = inFlightToken.size === 0 ? EMPTY_ACTIVE_IDS : new Set(inFlightToken.keys());
    onActiveChange?.(activeSnapshot);
  };

  return {
    isStale(runnerId: string, now = Date.now()): boolean {
      const lastOk = lastSuccessAt.get(runnerId) ?? 0;
      return now - lastOk >= ttlMs;
    },

    activeRunnerIds(): ReadonlySet<string> {
      return activeSnapshot;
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
      const wasActive = inFlightToken.has(runnerId);
      const token = ++nextToken;
      lastAttemptAt.set(runnerId, now);
      inFlightToken.set(runnerId, token);
      if (!wasActive) publishActive();
      return { allowed: true, token };
    },

    finishAttempt(runnerId: string, token: number, succeeded: boolean, now = Date.now()): boolean {
      if (inFlightToken.get(runnerId) !== token) return false;
      inFlightToken.delete(runnerId);
      if (succeeded) {
        lastSuccessAt.set(runnerId, now);
      }
      publishActive();
      return true;
    },

    clear(): void {
      const hadActive = inFlightToken.size > 0;
      lastSuccessAt.clear();
      lastAttemptAt.clear();
      inFlightToken.clear();
      if (hadActive) publishActive();
    },
  };
}
