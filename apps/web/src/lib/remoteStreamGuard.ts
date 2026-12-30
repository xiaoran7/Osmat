/**
 * Osmat — Guarded Fetch Wrapper for Upstream `followContentStream` (`remoteStreamGuard.ts`).
 * Compensates for upstream `@xiaoran7/agenthub-remote-core` stream gaps without forking `vendor/agenthub`:
 * - Enforces a connect/header timeout cleared immediately once response headers arrive.
 * - Pauses 401/403 retry loops (both cookie-auth and token-auth) until `osmat:hub-token-ready` fires, auth headers change, or bounded wait elapses.
 * - Still reconciles over HTTP when a receipt or turn end carries no session ID, which upstream drops.
 * Author: Tanner
 */
import { parseRetryAfterMs } from '@osmat/plugins/http-resilience';
import { parseDirectSseBatch as parseCoreSseBatch, type DirectSseBatchResult, type StreamFrame } from '@xiaoran7/agenthub-remote-core/transport';
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';
import { computeHeaderlessRateLimitBackoffMs } from './rateLimitCooldown';
import { fetchWithLoopbackTokenRetry } from '../state/productSseReplayRecovery';

const STREAM_CONNECT_TIMEOUT_MS = 25_000;
const AUTH_RETRY_WAIT_MS = 45_000;
export const HUB_TOKEN_READY_EVENT = 'osmat:hub-token-ready';

type AuthWaitOutcome = 'abort' | 'token-ready' | 'timeout';

function hasNonEmptySessionId(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function endsUnknownSession(frame: StreamFrame, runnerId: string): boolean {
  if (
    !frame.data.includes('\\') &&
    !frame.data.includes('"turn/completed"') &&
    !frame.data.includes('"receipt"')
  ) {
    return false;
  }
  try {
    const parsed = JSON.parse(frame.data) as {
      runner_id?: unknown;
      payload?: {
        type?: unknown;
        hub_session_id?: unknown;
        event?: { kind?: unknown; hub_session_id?: unknown; binding?: { hub_session_id?: unknown } };
        receipt?: { hub_session_id?: unknown; result?: { binding?: { hub_session_id?: unknown } } };
      };
    } | null;
    if (!parsed || typeof parsed !== 'object' || parsed.runner_id !== runnerId) return false;
    const payload = parsed.payload;
    if (!payload || typeof payload !== 'object') return false;
    const isReceiptOrTurnEnd =
      payload.type === 'receipt' || (payload.type === 'event' && payload.event?.kind === 'turn/completed');
    if (!isReceiptOrTurnEnd) return false;
    return ![
      payload.hub_session_id,
      payload.event?.hub_session_id,
      payload.event?.binding?.hub_session_id,
      payload.receipt?.hub_session_id,
      payload.receipt?.result?.binding?.hub_session_id,
    ].some(hasNonEmptySessionId);
  } catch {
    return false;
  }
}

export function parseDirectSseBatch(
  frames: readonly StreamFrame[] | undefined, runnerId: string, hubSessionId: string,
): DirectSseBatchResult {
  const batch = parseCoreSseBatch(frames, runnerId, hubSessionId);
  if (batch.needsDetailReconcile || !frames?.some(frame => endsUnknownSession(frame, runnerId))) return batch;
  return { ...batch, relevant: true, needsDetailReconcile: true };
}

export interface AuthPauseGuard {
  isPaused: () => boolean;
  setPaused: (paused: boolean, opts?: { silent?: boolean }) => void;
  subscribe: (listener: () => void) => () => void;
  onUnpause: (listener: () => void) => () => void;
  bindTokenReady: (onResume: () => void) => () => void;
}

export function createAuthPauseGuard(): AuthPauseGuard {
  let paused = false;
  const listeners = new Set<() => void>();
  const unpauseListeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const notifyUnpause = () => {
    for (const listener of [...unpauseListeners]) listener();
  };
  return {
    isPaused: () => paused,
    setPaused(next: boolean, opts?: { silent?: boolean }) {
      if (paused === next) return;
      const wasPaused = paused;
      paused = next;
      if (wasPaused && !next && !opts?.silent) notifyUnpause();
      notify();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onUnpause(listener: () => void) {
      unpauseListeners.add(listener);
      return () => {
        unpauseListeners.delete(listener);
      };
    },
    bindTokenReady(onResume: () => void) {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {};
      }
      const onTokenReady = () => {
        if (!paused) return;
        paused = false;
        onResume();
        notifyUnpause();
        notify();
      };
      window.addEventListener(HUB_TOKEN_READY_EVENT, onTokenReady);
      return () => {
        window.removeEventListener(HUB_TOKEN_READY_EVENT, onTokenReady);
      };
    },
  };
}

export function subscribeAuthUnpause(guard: AuthPauseGuard, onResume: () => void): () => void {
  const unsubUnpause = guard.onUnpause(onResume);
  const unbindTokenReady = guard.bindTokenReady(() => {});
  return () => {
    unbindTokenReady();
    unsubUnpause();
  };
}

export function startAuthGuardedPoller(
  guard: AuthPauseGuard,
  opts: {
    getDelayMs: () => number;
    isBackground: () => boolean;
    onPoll: () => Promise<unknown>;
  },
): () => void {
  let disposed = false;
  let inFlight = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };
  const scheduleNext = () => {
    if (disposed || inFlight || pollTimer !== null || guard.isPaused()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (disposed || guard.isPaused()) return;
      if (opts.isBackground()) {
        scheduleNext();
        return;
      }
      inFlight = true;
      void opts.onPoll().finally(() => {
        inFlight = false;
        scheduleNext();
      });
    }, opts.getDelayMs());
  };
  const unsub = guard.subscribe(() => {
    if (guard.isPaused()) clearTimer();
    else scheduleNext();
  });
  scheduleNext();
  return () => {
    disposed = true;
    unsub();
    clearTimer();
  };
}

export function startAuthGuardedInterval(
  guard: AuthPauseGuard,
  intervalMs: number,
  onTick: () => void,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const sync = () => {
    if (guard.isPaused()) {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      return;
    }
    if (timer !== null) return;
    timer = setInterval(() => {
      if (!guard.isPaused()) onTick();
    }, intervalMs);
  };
  const unsub = guard.subscribe(sync);
  sync();
  return () => {
    unsub();
    if (timer !== null) clearInterval(timer);
  };
}

function createAbortError(signal?: AbortSignal | null, fallbackMessage = 'Stream aborted'): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException(fallbackMessage, 'AbortError');
}

function waitForAuthChangeOrAbort(signal?: AbortSignal | null, waitMs = AUTH_RETRY_WAIT_MS): Promise<AuthWaitOutcome> {
  if (signal?.aborted) return Promise.resolve('abort');
  return new Promise<AuthWaitOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: AuthWaitOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('osmat:hub-token-ready', onTokenReady);
      }
      resolve(outcome);
    };
    const onAbort = () => finish('abort');
    const onTokenReady = () => finish('token-ready');
    const timer = setTimeout(() => finish('timeout'), waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('osmat:hub-token-ready', onTokenReady, { once: true });
    }
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function authHeaderSignature(headers?: HeadersInit): string {
  if (!headers) return '\0';
  const h = new Headers(headers);
  return `${h.get('authorization') ?? ''}\0${h.get('x-osmat-token') ?? ''}`;
}

export interface GuardedStreamFetchOptions {
  onAuthStatus?: (paused: boolean) => void;
  onRateLimited?: (retryAfterMs?: number) => void;
  isAuthPaused?: () => boolean;
  getRateLimitRemainingMs?: () => number;
}

export type GuardedStreamFetch = typeof fetch & {
  resetAuthBlock: () => void;
};

export function createGuardedStreamFetch(
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
  options?: GuardedStreamFetchOptions,
): GuardedStreamFetch {
  const onAuthStatus = options?.onAuthStatus;
  const onRateLimited = options?.onRateLimited;
  const isAuthPaused = options?.isAuthPaused;
  const getRateLimitRemainingMs = options?.getRateLimitRemainingMs;
  let blockedAuthSig: string | null = null;
  let blockedAuthUntilMs = 0;
  let rateLimitUntilMs = 0;
  let rateLimitAuthSig: string | null = null;
  let rateLimitBackoffAttempt = 0;
  let lastAttemptAt = 0;
  let resetGen = 0;

  const guardedFetch = (async (input, init) => {
    const sig = authHeaderSignature(init?.headers);
    if (blockedAuthSig !== null && blockedAuthSig !== sig) {
      blockedAuthSig = null;
      blockedAuthUntilMs = 0;
      onAuthStatus?.(false);
    }
    let waitedAuthWindow = false;
    if (blockedAuthSig !== null && blockedAuthSig === sig) {
      const remainingMs = Math.max(0, blockedAuthUntilMs - Date.now());
      if (remainingMs > 0) {
        const outcome = await waitForAuthChangeOrAbort(init?.signal, remainingMs);
        if (outcome === 'abort') {
          throw createAbortError(init?.signal);
        }
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        if (outcome === 'token-ready') {
          onAuthStatus?.(false);
          throw init?.signal?.aborted ? createAbortError(init.signal) : new DOMException('Stream auth refreshed', 'AbortError');
        }
      } else {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
      }
      waitedAuthWindow = true;
    }
    if (rateLimitAuthSig !== null && rateLimitAuthSig !== sig) {
      rateLimitUntilMs = 0;
      rateLimitAuthSig = null;
      rateLimitBackoffAttempt = 0;
    }
    while (true) {
      if (init?.signal?.aborted) {
        throw createAbortError(init.signal);
      }
      if (!waitedAuthWindow && isAuthPaused?.()) {
        const outcome = await waitForAuthChangeOrAbort(init?.signal, AUTH_RETRY_WAIT_MS);
        if (outcome === 'abort' || init?.signal?.aborted) {
          throw createAbortError(init?.signal);
        }
        if (outcome === 'token-ready') {
          blockedAuthSig = null;
          blockedAuthUntilMs = 0;
          rateLimitUntilMs = 0;
          rateLimitAuthSig = null;
          rateLimitBackoffAttempt = 0;
          onAuthStatus?.(false);
          throw new DOMException('Stream auth refreshed', 'AbortError');
        }
        waitedAuthWindow = true;
        continue;
      }
      const nowMs = Date.now();
      if (rateLimitUntilMs > 0 && nowMs >= rateLimitUntilMs) {
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
      }
      const localRateLimitRemainingMs = rateLimitUntilMs > 0 ? Math.max(0, rateLimitUntilMs - nowMs) : 0;
      const rawExternalRateLimitRemainingMs = getRateLimitRemainingMs?.() ?? 0;
      const externalRateLimitRemainingMs =
        Number.isFinite(rawExternalRateLimitRemainingMs) && rawExternalRateLimitRemainingMs > 0
          ? rawExternalRateLimitRemainingMs
          : 0;
      const rateLimitRemainingMs = Math.max(localRateLimitRemainingMs, externalRateLimitRemainingMs);
      if (rateLimitRemainingMs <= 0) {
        break;
      }
      const outcome = await waitForAuthChangeOrAbort(init?.signal, rateLimitRemainingMs);
      if (outcome === 'abort' || init?.signal?.aborted) {
        throw createAbortError(init?.signal);
      }
      if (outcome === 'token-ready') {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
        rateLimitBackoffAttempt = 0;
        onAuthStatus?.(false);
        throw new DOMException('Stream auth refreshed', 'AbortError');
      }
    }
    if (init?.signal?.aborted) {
      throw createAbortError(init.signal);
    }
    const elapsed = Date.now() - lastAttemptAt;
    if (lastAttemptAt > 0 && elapsed < 20_000) {
      // Spread synchronized reconnects slightly (equal-jitter style) after a drop without altering upstream backoff table.
      const jitterMs = Math.round(Math.random() * 450);
      if (jitterMs > 0) {
        await sleepWithAbort(jitterMs, init?.signal);
        if (init?.signal?.aborted) {
          throw createAbortError(init.signal);
        }
      }
    }
    lastAttemptAt = Date.now();

    const connectCtrl = new AbortController();
    const connectTimer = setTimeout(() => {
      connectCtrl.abort(new DOMException('Stream connect timed out', 'TimeoutError'));
    }, STREAM_CONNECT_TIMEOUT_MS);
    const mergedSignal = init?.signal ? AbortSignal.any([init.signal, connectCtrl.signal]) : connectCtrl.signal;
    const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reqInit: RequestInit = { ...init, credentials: init?.credentials ?? 'same-origin', signal: mergedSignal };
    let effectiveSig = sig;
    const attemptGen = resetGen;
    try {
      const res = await fetchWithLoopbackTokenRetry(requestUrl, reqInit, (_targetUrl, attemptInit) => {
        effectiveSig = authHeaderSignature(attemptInit.headers);
        return baseFetch(input, attemptInit);
      });
      if (attemptGen !== resetGen || init?.signal?.aborted) {
        return res;
      }
      if (res.status === 401 || res.status === 403) {
        blockedAuthSig = effectiveSig;
        blockedAuthUntilMs = Date.now() + AUTH_RETRY_WAIT_MS;
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
        rateLimitBackoffAttempt = 0;
        onAuthStatus?.(true);
        if (res.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
      } else if (res.status === 429) {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        const nowMs = Date.now();
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        if (retryAfterMs !== null && retryAfterMs > 0) {
          rateLimitUntilMs = Math.max(rateLimitUntilMs, nowMs + retryAfterMs);
          rateLimitBackoffAttempt = 0;
          onRateLimited?.(retryAfterMs);
        } else {
          const fallbackMs = computeHeaderlessRateLimitBackoffMs(rateLimitBackoffAttempt);
          rateLimitBackoffAttempt += 1;
          if (fallbackMs > 0) {
            rateLimitUntilMs = Math.max(rateLimitUntilMs, nowMs + fallbackMs);
          }
          onRateLimited?.(undefined);
        }
        rateLimitAuthSig = effectiveSig;
      } else {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
        rateLimitBackoffAttempt = 0;
        if (res.ok) onAuthStatus?.(false);
      }
      return res;
    } finally {
      clearTimeout(connectTimer);
    }
  }) as GuardedStreamFetch;

  guardedFetch.resetAuthBlock = () => {
    resetGen += 1;
    blockedAuthSig = null;
    blockedAuthUntilMs = 0;
    rateLimitUntilMs = 0;
    rateLimitAuthSig = null;
    rateLimitBackoffAttempt = 0;
    lastAttemptAt = 0;
    onAuthStatus?.(false);
  };

  return guardedFetch;
}
