/**
 * Shared HTTP 401/403 and 429 read-guard classification & `/hello` response shaping (`remoteReadGuard.ts`).
 * Keeps history, runner `/hello`, and preloader reads fail-closed on auth errors and bounded on headered/headerless 429s.
 * Author: Tanner
 */
import { DEFAULT_RETRY_AFTER_CAP_MS } from '@osmat/plugins/http-resilience';
import { fetchRemoteJson } from './agenthubRemoteFetch';

export const DEFAULT_HEADERLESS_429_BACKOFF_MS = 5_000;

export type RemoteReadGuardOutcome =
  | { kind: 'auth'; status: 401 | 403 }
  | { kind: 'rate_limit'; status: 429; retryAfterMs: number }
  | null;

export interface RemoteReadGuardCallbacks {
  onAuthError?: (status: 401 | 403) => void;
  onRateLimited?: (retryAfterMs: number) => void;
  onHeaderlessRateLimited?: () => void;
}

export function resolveRateLimitRetryAfterMs(
  retryAfterMs: number | null | undefined,
  fallbackMs = DEFAULT_HEADERLESS_429_BACKOFF_MS,
  capMs = DEFAULT_RETRY_AFTER_CAP_MS,
): number {
  const cap = Number.isFinite(capMs) && capMs > 0 ? Math.round(capMs) : DEFAULT_RETRY_AFTER_CAP_MS;
  const raw = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? retryAfterMs
    : fallbackMs;
  return Math.min(cap, Math.max(1, Math.round(raw)));
}

export function classifyRemoteReadGuard(
  response: { status?: number; retryAfterMs?: number } | null | undefined,
  fallback429Ms = DEFAULT_HEADERLESS_429_BACKOFF_MS,
): RemoteReadGuardOutcome {
  if (!response) return null;
  if (response.status === 401 || response.status === 403) {
    return { kind: 'auth', status: response.status };
  }
  if (response.status === 429) {
    return {
      kind: 'rate_limit',
      status: 429,
      retryAfterMs: resolveRateLimitRetryAfterMs(response.retryAfterMs, fallback429Ms),
    };
  }
  return null;
}

export function applyRemoteReadGuard(
  response: { status?: number; retryAfterMs?: number } | null | undefined,
  callbacks?: RemoteReadGuardCallbacks,
  fallback429Ms = DEFAULT_HEADERLESS_429_BACKOFF_MS,
): RemoteReadGuardOutcome {
  const outcome = classifyRemoteReadGuard(response, fallback429Ms);
  if (!outcome) return null;
  if (outcome.kind === 'auth') {
    callbacks?.onAuthError?.(outcome.status);
  } else {
    const hasExplicitRetryAfter = typeof response?.retryAfterMs === 'number'
      && Number.isFinite(response.retryAfterMs)
      && response.retryAfterMs > 0;
    if (!hasExplicitRetryAfter && callbacks?.onHeaderlessRateLimited) {
      callbacks.onHeaderlessRateLimited();
    } else {
      callbacks?.onRateLimited?.(outcome.retryAfterMs);
    }
  }
  return outcome;
}

export async function fetchRemoteRunnerHelloWithParser<TRunner>(
  runnerId: string,
  parseRunner: (raw: Record<string, unknown>, fallbackId: string) => TRunner,
  signal?: AbortSignal,
  localOnly = false,
) {
  const res = await fetchRemoteJson<Record<string, unknown>>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/hello` + (localOnly ? '?osmat_local=1' : ''),
    { signal },
  );
  if (!res.ok || !res.data) {
    return {
      ok: false as const,
      status: res.status,
      runner: null,
      errorCode: res.errorCode,
      errorMessage: res.errorMessage,
      ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
    };
  }
  return { ok: true as const, status: res.status, runner: parseRunner(res.data, runnerId) };
}
