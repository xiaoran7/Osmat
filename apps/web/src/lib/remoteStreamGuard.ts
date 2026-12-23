/**
 * Osmat — Guarded Fetch Wrapper for Upstream `followContentStream` (`remoteStreamGuard.ts`).
 * Compensates for upstream `@xiaoran7/agenthub-remote-core` stream gaps without forking `vendor/agenthub`:
 * - Enforces a connect/header timeout cleared immediately once response headers arrive.
 * - Pauses 401/403 retry loops until `osmat:hub-token-ready` fires or auth headers change.
 * Author: Tanner
 */
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';

const STREAM_CONNECT_TIMEOUT_MS = 25_000;
const AUTH_RETRY_WAIT_MS = 45_000;

type AuthWaitWakeReason = 'abort' | 'token-ready' | 'timeout';

function abortErrorFromSignal(signal?: AbortSignal | null): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('Stream aborted', 'AbortError');
}

function waitForAuthChangeOrAbort(signal?: AbortSignal | null): Promise<AuthWaitWakeReason> {
  if (signal?.aborted) return Promise.resolve('abort');
  return new Promise<AuthWaitWakeReason>((resolve) => {
    let settled = false;
    const finish = (reason: AuthWaitWakeReason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('osmat:hub-token-ready', onTokenReady);
      }
      resolve(reason);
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

function authHeaderSignature(headers?: HeadersInit): string {
  if (!headers) return '\0';
  const h = new Headers(headers);
  return `${h.get('authorization') ?? ''}\0${h.get('x-osmat-token') ?? ''}`;
}

export function createGuardedStreamFetch(baseFetch: typeof fetch = (...args) => globalThis.fetch(...args)): typeof fetch {
  let blockedAuthSig: string | null = null;
  let lastAttemptAt = 0;

  return async (input, init) => {
    const sig = authHeaderSignature(init?.headers);
    if (blockedAuthSig !== null && blockedAuthSig === sig) {
      const wakeReason = await waitForAuthChangeOrAbort(init?.signal);
      if (wakeReason === 'token-ready') {
        blockedAuthSig = null;
        throw init?.signal?.aborted
          ? abortErrorFromSignal(init.signal)
          : new DOMException('Stream auth refreshed', 'AbortError');
      }
      if (wakeReason === 'abort' || init?.signal?.aborted) {
        throw abortErrorFromSignal(init?.signal);
      }
      // Allow a single probe after bounded backoff timeout.
      blockedAuthSig = null;
    }
    if (init?.signal?.aborted) {
      throw abortErrorFromSignal(init.signal);
    }
    const elapsed = Date.now() - lastAttemptAt;
    if (lastAttemptAt > 0 && elapsed < 20_000) {
      // Spread synchronized reconnects slightly (equal-jitter style) after a drop without altering upstream backoff table.
      const jitterMs = Math.round(Math.random() * 450);
      if (jitterMs > 0) {
        await new Promise<void>((resolve) => {
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { init?.signal?.removeEventListener('abort', onAbort); resolve(); }, jitterMs);
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        if (init?.signal?.aborted) {
          throw abortErrorFromSignal(init.signal);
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
      const res = await baseFetch(input, { credentials: init?.credentials ?? 'same-origin', ...init, signal: mergedSignal });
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
  };
}
