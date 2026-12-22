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
const PLATFORM_COOKIE_AUTH_SIG = '__platform_gateway_cookie__';

function waitForAuthChangeOrAbort(signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('osmat:hub-token-ready', done);
      }
      resolve();
    };
    const timer = setTimeout(done, AUTH_RETRY_WAIT_MS);
    signal?.addEventListener('abort', done, { once: true });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('osmat:hub-token-ready', done, { once: true });
    }
  });
}

function authHeaderSignature(headers?: HeadersInit): string {
  if (!headers) return '';
  const h = new Headers(headers);
  return `${h.get('authorization') ?? ''}\0${h.get('x-osmat-token') ?? ''}`;
}

function resolveAuthSignature(headers?: HeadersInit): string {
  const headerSig = authHeaderSignature(headers);
  if (headerSig !== '' && headerSig !== '\0') return headerSig;
  return isPlatformGatewayBuild() ? PLATFORM_COOKIE_AUTH_SIG : '';
}

export function createGuardedStreamFetch(baseFetch: typeof fetch = (...args) => globalThis.fetch(...args)): typeof fetch {
  let blockedAuthSig: string | null = null;
  let lastAttemptAt = 0;

  return async (input, init) => {
    const sig = resolveAuthSignature(init?.headers);
    const hasAuth = sig !== '';
    if (hasAuth && blockedAuthSig !== null && blockedAuthSig === sig) {
      await waitForAuthChangeOrAbort(init?.signal);
      if (init?.signal?.aborted) {
        throw init.signal.reason instanceof Error ? init.signal.reason : new DOMException('Stream aborted', 'AbortError');
      }
      // Allow a single probe after wake (token-ready event or bounded backoff timeout).
      blockedAuthSig = null;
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
