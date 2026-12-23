/**
 * Osmat — Guarded Fetch Wrapper for Upstream `followContentStream` (`remoteStreamGuard.ts`).
 * Compensates for upstream `@xiaoran7/agenthub-remote-core` stream gaps without forking `vendor/agenthub`:
 * - Enforces a connect/header timeout cleared immediately once response headers arrive.
 * - Pauses 401/403 retry loops (both cookie-auth and token-auth) until `osmat:hub-token-ready` fires, auth headers change, or bounded wait elapses.
 * Author: Tanner
 */
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';

const STREAM_CONNECT_TIMEOUT_MS = 25_000;
const AUTH_RETRY_WAIT_MS = 45_000;

type AuthWaitOutcome = 'abort' | 'token-ready' | 'timeout';

function createAbortError(signal?: AbortSignal | null, fallbackMessage = 'Stream aborted'): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException(fallbackMessage, 'AbortError');
}

function waitForAuthChangeOrAbort(signal?: AbortSignal | null): Promise<AuthWaitOutcome> {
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
    const timer = setTimeout(() => finish('timeout'), AUTH_RETRY_WAIT_MS);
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
  let lastAttemptAt = 0;

  const guardedFetch = (async (input, init) => {
    const sig = authHeaderSignature(init?.headers);
    if (blockedAuthSig !== null && blockedAuthSig === sig) {
      const outcome = await waitForAuthChangeOrAbort(init?.signal);
      if (outcome === 'abort') {
        throw createAbortError(init?.signal);
      }
      blockedAuthSig = null;
      if (outcome === 'token-ready') {
        throw init?.signal?.aborted ? createAbortError(init.signal) : new DOMException('Stream auth refreshed', 'AbortError');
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
        if (res.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
      } else {
        blockedAuthSig = null;
      }
      return res;
    } finally {
      clearTimeout(connectTimer);
    }
  }) as GuardedStreamFetch;

  guardedFetch.resetAuthBlock = () => {
    blockedAuthSig = null;
    lastAttemptAt = 0;
  };

  return guardedFetch;
}
