/**
 * Lightweight Gateway Boot Auth-Hint & Single-Flight Sessions Preload (`gatewayBootPreload.ts`).
 * - Stores only a non-sensitive boolean hint in `localStorage` (never reads HttpOnly cookies).
 * - Preheats the `App` bundle in parallel with `GET /v1/auth/me` for returning signed-in browsers,
 *   and only starts `GET /v3/remote/sessions` after the tenant scope is verified (never relabels
 *   unscoped preloaded data to a newly resolved account).
 * - Honors HTTP 429 `Retry-After` cooldowns so consumers never immediately re-fetch while rate-limited.
 * - Never binds the shared preload `fetch` to a single consumer `AbortSignal`.
 * - Enforces strict tenant isolation by discarding pending data and cooldowns on sign-out, 401,
 *   auth expiry, scope switch, or `clearPlatformTenantCaches()`.
 * - Intentionally free of store, i18n, `@osmat/plugins`, and `@xiaoran7/agenthub-remote-core`
 *   imports to keep the pre-auth gateway entry chunk minimal.
 * Author: Tanner
 */
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

export const GATEWAY_AUTH_HINT_STORAGE_KEY = 'osmat.v1.gateway-auth-hint';
const PRELOAD_TIMEOUT_MS = 22_000;
const RETRY_AFTER_CAP_MS = 300_000;
const NUMERIC_RETRY_AFTER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

export interface GatewayPreloadedSessionsResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
  retryAfterMs?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface GatewayPreloadRateLimit {
  retryAfterMs: number;
  errorCode?: string;
  errorMessage?: string;
}

interface PendingPreloadEntry {
  readonly generation: number;
  readonly promise: Promise<GatewayPreloadedSessionsResponse | null>;
  readonly scope: string;
  consumed: boolean;
}

interface PreloadRateLimitEntry {
  readonly scope: string;
  readonly untilMs: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

let preloadGeneration = 0;
let pendingPreload: PendingPreloadEntry | null = null;
let rateLimitCooldown: PreloadRateLimitEntry | null = null;

function parsePreloadRetryAfterMs(header?: string | null, nowMs = Date.now()): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return undefined;
    return Math.min(RETRY_AFTER_CAP_MS, Math.round(secs * 1000));
  }
  const when = Date.parse(trimmed);
  if (!Number.isFinite(when)) return undefined;
  const delta = when - nowMs;
  if (delta <= 0) return 0;
  return Math.min(RETRY_AFTER_CAP_MS, Math.round(delta));
}

function safeLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function isGatewayAuthTokenRoute(pathname: string): boolean {
  return (
    pathname === '/verify-email' ||
    pathname.startsWith('/verify-email/') ||
    pathname === '/reset-password' ||
    pathname.startsWith('/reset-password/')
  );
}

export function hasGatewayAuthHint(): boolean {
  try {
    return safeLocalStorage()?.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markGatewayAuthHint(): void {
  try {
    safeLocalStorage()?.setItem(GATEWAY_AUTH_HINT_STORAGE_KEY, '1');
  } catch { /* ignore storage restrictions */ }
}

export function clearGatewayAuthHint(): void {
  try {
    safeLocalStorage()?.removeItem(GATEWAY_AUTH_HINT_STORAGE_KEY);
  } catch { /* ignore storage restrictions */ }
}

export function discardGatewayBootPreload(): void {
  preloadGeneration += 1;
  pendingPreload = null;
  rateLimitCooldown = null;
}

export function getGatewaySessionsPreloadRateLimit(
  expectedScope: string,
  nowMs = Date.now(),
): GatewayPreloadRateLimit | null {
  if (!expectedScope || !rateLimitCooldown || rateLimitCooldown.scope !== expectedScope) {
    return null;
  }
  const remainingMs = rateLimitCooldown.untilMs - nowMs;
  if (remainingMs <= 0) {
    rateLimitCooldown = null;
    return null;
  }
  return {
    retryAfterMs: Math.max(1, Math.round(remainingMs)),
    ...(rateLimitCooldown.errorCode ? { errorCode: rateLimitCooldown.errorCode } : {}),
    ...(rateLimitCooldown.errorMessage ? { errorMessage: rateLimitCooldown.errorMessage } : {}),
  };
}

export function startGatewaySessionsPreload(scope: string): Promise<GatewayPreloadedSessionsResponse | null> {
  if (!scope) {
    discardGatewayBootPreload();
    return Promise.resolve(null);
  }
  if (
    pendingPreload &&
    !pendingPreload.consumed &&
    pendingPreload.generation === preloadGeneration &&
    pendingPreload.scope === scope
  ) {
    return pendingPreload.promise;
  }
  if (pendingPreload && pendingPreload.scope !== scope) {
    discardGatewayBootPreload();
  } else if (rateLimitCooldown && rateLimitCooldown.scope !== scope) {
    rateLimitCooldown = null;
  }
  const activeRateLimit = getGatewaySessionsPreloadRateLimit(scope);
  if (activeRateLimit) {
    return Promise.resolve({
      ok: false,
      status: 429,
      data: null,
      retryAfterMs: activeRateLimit.retryAfterMs,
      ...(activeRateLimit.errorCode ? { errorCode: activeRateLimit.errorCode } : {}),
      ...(activeRateLimit.errorMessage ? { errorMessage: activeRateLimit.errorMessage } : {}),
    });
  }

  const generation = preloadGeneration;
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(PRELOAD_TIMEOUT_MS)
      : undefined;

  const promise = (async (): Promise<GatewayPreloadedSessionsResponse | null> => {
    try {
      const res = await fetch('/v3/remote/sessions', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      if (generation !== preloadGeneration) return null;
      const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      if (!res.ok) {
        if (res.status === 429) {
          const retryAfterMs = parsePreloadRetryAfterMs(res.headers?.get?.('retry-after'));
          let errorCode: string | undefined;
          let errorMessage: string | undefined;
          if (!contentType || contentType.includes('application/json')) {
            try {
              const errRaw = (await res.json()) as Record<string, unknown> | null;
              if (errRaw && typeof errRaw === 'object') {
                const rawCode = errRaw.error ?? errRaw.code;
                if (typeof rawCode === 'string' && rawCode.trim()) errorCode = rawCode.trim();
                if (typeof errRaw.message === 'string' && errRaw.message.trim()) errorMessage = errRaw.message.trim();
              }
            } catch { /* ignore non-JSON 429 body */ }
          }
          if (generation !== preloadGeneration) return null;
          if (retryAfterMs !== undefined && retryAfterMs > 0) {
            rateLimitCooldown = {
              scope,
              untilMs: Date.now() + retryAfterMs,
              ...(errorCode ? { errorCode } : {}),
              ...(errorMessage ? { errorMessage } : {}),
            };
          }
          return {
            ok: false,
            status: 429,
            data: null,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            ...(errorCode ? { errorCode } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          };
        }
        return { ok: false, status: res.status, data: null };
      }
      if (contentType && !contentType.includes('application/json')) {
        return { ok: false, status: res.status, data: null };
      }
      const raw = (await res.json()) as Record<string, unknown> | null;
      if (generation !== preloadGeneration || !raw || typeof raw !== 'object') return null;
      return { ok: true, status: res.status, data: raw };
    } catch {
      return null;
    }
  })();

  pendingPreload = { generation, promise, scope, consumed: false };
  return promise;
}

function awaitWithCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? null : value);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

export function hasMatchingGatewaySessionsPreload(expectedScope: string): boolean {
  if (!expectedScope) return false;
  const entry = pendingPreload;
  return Boolean(entry && !entry.consumed && entry.generation === preloadGeneration && entry.scope === expectedScope);
}

export async function consumeGatewaySessionsPreload(
  expectedScope: string,
  signal?: AbortSignal,
): Promise<GatewayPreloadedSessionsResponse | null> {
  if (!expectedScope || signal?.aborted) return null;
  const entry = pendingPreload;
  if (!entry || entry.consumed || entry.generation !== preloadGeneration || entry.scope !== expectedScope) {
    return null;
  }
  const result = await awaitWithCallerAbort(entry.promise, signal);
  if (signal?.aborted || entry.generation !== preloadGeneration || entry.consumed) {
    return null;
  }
  entry.consumed = true;
  if (pendingPreload === entry) {
    pendingPreload = null;
  }
  if (!result) {
    return null;
  }
  if (result.ok && result.data) {
    return result;
  }
  if (!result.ok && result.status === 429) {
    if (!result.retryAfterMs) return result;
    const remaining = getGatewaySessionsPreloadRateLimit(expectedScope);
    return remaining ? { ...result, retryAfterMs: remaining.retryAfterMs } : null;
  }
  return null;
}

export function maybeStartGatewayBootPreload(pathname: string, onBootPreload?: () => unknown): boolean {
  if (isGatewayAuthTokenRoute(pathname) || !hasGatewayAuthHint()) return false;
  void onBootPreload?.();
  return true;
}

registerPlatformTenantCacheResetHook(() => {
  clearGatewayAuthHint();
  discardGatewayBootPreload();
});
