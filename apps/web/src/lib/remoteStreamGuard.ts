/**
 * Osmat — Guarded Fetch Wrapper for Upstream `followContentStream` (`remoteStreamGuard.ts`).
 * Compensates for upstream `@xiaoran7/agenthub-remote-core` stream gaps without forking `vendor/agenthub`:
 * - Enforces a connect/header timeout cleared immediately once response headers arrive.
 * - Pauses 401/403 retry loops (both cookie-auth and token-auth) until `osmat:hub-token-ready` fires, auth headers change, or bounded wait elapses.
 * - Still reconciles over HTTP when a receipt or turn end carries no session ID, which upstream drops.
 * Author: Tanner
 */
import { parseRetryAfterMs } from '@osmat/plugins';
import { parseDirectSseBatch as parseCoreSseBatch, type DirectSseBatchResult, type StreamFrame } from '@xiaoran7/agenthub-remote-core/transport';
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';

const STREAM_CONNECT_TIMEOUT_MS = 25_000;
const AUTH_RETRY_WAIT_MS = 45_000;
export const HUB_TOKEN_READY_EVENT = 'osmat:hub-token-ready';

type AuthWaitOutcome = 'abort' | 'token-ready' | 'timeout';

function endsUnknownSession(frame: StreamFrame, runnerId: string): boolean {
  if (/"hub_session_id"\s*:\s*"[^"]/.test(frame.data)) return false;
  try {
    const { runner_id, payload } = JSON.parse(frame.data);
    return runner_id === runnerId &&
      (payload?.type === 'receipt' || (payload?.type === 'event' && payload.event?.kind === 'turn/completed'));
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
  setPaused: (paused: boolean) => void;
  subscribe: (listener: () => void) => () => void;
  bindTokenReady: (onResume: () => void) => () => void;
}

export function createAuthPauseGuard(): AuthPauseGuard {
  let paused = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    isPaused: () => paused,
    setPaused(next: boolean) {
      if (paused === next) return;
      paused = next;
      notify();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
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
        notify();
      };
      window.addEventListener(HUB_TOKEN_READY_EVENT, onTokenReady);
      return () => {
        window.removeEventListener(HUB_TOKEN_READY_EVENT, onTokenReady);
      };
    },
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

export type GuardedStreamFetch = typeof fetch & {
  resetAuthBlock: () => void;
};

export function createGuardedStreamFetch(
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): GuardedStreamFetch {
  let blockedAuthSig: string | null = null;
  let blockedAuthUntilMs = 0;
  let rateLimitUntilMs = 0;
  let rateLimitAuthSig: string | null = null;
  let lastAttemptAt = 0;

  const guardedFetch = (async (input, init) => {
    const sig = authHeaderSignature(init?.headers);
    if (blockedAuthSig !== null && blockedAuthSig !== sig) {
      blockedAuthSig = null;
      blockedAuthUntilMs = 0;
    }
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
          throw init?.signal?.aborted ? createAbortError(init.signal) : new DOMException('Stream auth refreshed', 'AbortError');
        }
      } else {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
      }
    }
    if (rateLimitAuthSig !== null && rateLimitAuthSig !== sig) {
      rateLimitUntilMs = 0;
      rateLimitAuthSig = null;
    }
    if (rateLimitUntilMs > 0) {
      const remainingMs = rateLimitUntilMs - Date.now();
      if (remainingMs > 0) {
        const outcome = await waitForAuthChangeOrAbort(init?.signal, remainingMs);
        if (outcome === 'abort') {
          throw createAbortError(init?.signal);
        }
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
        if (outcome === 'token-ready') {
          throw init?.signal?.aborted ? createAbortError(init.signal) : new DOMException('Stream auth refreshed', 'AbortError');
        }
      } else {
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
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
    try {
      const res = await baseFetch(input, { ...init, credentials: init?.credentials ?? 'same-origin', signal: mergedSignal });
      if (res.status === 401 || res.status === 403) {
        blockedAuthSig = sig;
        blockedAuthUntilMs = Date.now() + AUTH_RETRY_WAIT_MS;
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
        if (res.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
      } else if (res.status === 429) {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        if (retryAfterMs !== null && retryAfterMs > 0) {
          rateLimitUntilMs = Date.now() + retryAfterMs;
          rateLimitAuthSig = sig;
        } else {
          rateLimitUntilMs = 0;
          rateLimitAuthSig = null;
        }
      } else {
        blockedAuthSig = null;
        blockedAuthUntilMs = 0;
        rateLimitUntilMs = 0;
        rateLimitAuthSig = null;
      }
      return res;
    } finally {
      clearTimeout(connectTimer);
    }
  }) as GuardedStreamFetch;

  guardedFetch.resetAuthBlock = () => {
    blockedAuthSig = null;
    blockedAuthUntilMs = 0;
    rateLimitUntilMs = 0;
    rateLimitAuthSig = null;
    lastAttemptAt = 0;
  };

  return guardedFetch;
}
