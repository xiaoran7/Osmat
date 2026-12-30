/**
 * Resilient JSON transport helper for AgentHub Remote v3 requests (`agenthubRemoteFetch.ts`).
 * Normalizes network failures and timeouts into structured results while preserving caller-initiated AbortSignal cancellations.
 * Author: Tanner
 */
import { parseRetryAfterMs } from '@osmat/plugins/http-resilience';
import { resolveHubApiUrl } from '../state/productApiClient';
import { isAndroidLoopbackRequestUrl } from '../state/productAndroidBridge';
import { fetchWithLoopbackTokenRetry } from '../state/productSseReplayRecovery';
import { formatRemoteErrorCode } from './agenthubRemoteFold';
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';

export interface RemoteJsonResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  errorCode?: string;
  errorMessage?: string;
  errorPayload?: Record<string, unknown>;
  retryAfterMs?: number;
}

const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;

export function remoteRequestSignal(signal?: AbortSignal, timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function isErrorNamed(err: unknown, name: string): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === name;
}

function formatNetworkErrorMessage(err: unknown): string {
  const detail = err instanceof Error ? err.message.trim() : '';
  return detail ? `网络连接失败（${detail}）` : '网络连接失败，请检查网关连通性后重试';
}

function classifyAbortOrTimeout<T>(
  err: unknown,
  init: RequestInit,
  callerSignal: AbortSignal | undefined,
  internalTimeout: AbortSignal,
  retryAfterMs?: number,
): RemoteJsonResult<T> | null {
  const timedOut =
    internalTimeout.aborted ||
    isErrorNamed(err, 'TimeoutError') ||
    isErrorNamed(callerSignal?.reason, 'TimeoutError');
  if (timedOut) {
    const method = (init.method ?? 'GET').toUpperCase();
    const isReadOnlyRequest = method === 'GET' || method === 'HEAD';
    return {
      ok: false,
      status: isReadOnlyRequest ? 408 : 0,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
      errorMessage: internalTimeout.aborted
        ? '请求超时（30s），请检查网络连接或网关状态后重试'
        : '请求超时，请检查网络连接或网关状态后重试',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (callerSignal && (callerSignal.aborted || isErrorNamed(err, 'AbortError'))) {
    throw err;
  }
  return null;
}

async function fetchRemoteResponse(url: string, path: string, init: RequestInit, signal: AbortSignal) {
  if ((init.method ?? 'GET') !== 'GET' || !isAndroidLoopbackRequestUrl(url) ||
      !/^\/v3\/remote\/(?:events|sessions\/[^/?]+\/[^/?]+)(?:\?|$)/.test(path) || /[?&]wait_ms=/i.test(path)) {
    return fetchWithLoopbackTokenRetry(url, init);
  }
  const headers = new Headers(init.headers);
  const requestId = crypto.randomUUID();
  headers.set('X-Osmat-History-Id', requestId);
  const cancelUrl = new URL('/v1/agenthub/history/cancel', new URL(url, window.location.href));
  const cancel = () => {
    void fetchWithLoopbackTokenRetry(cancelUrl.href, {
      method: 'POST', headers: { 'X-Osmat-History-Id': requestId }, signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await fetchWithLoopbackTokenRetry(url, { ...init, headers });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function fetchRemoteJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<RemoteJsonResult<T>> {
  const url = resolveHubApiUrl(path);
  const callerSignal = init.signal ?? undefined;
  const internalTimeout = AbortSignal.timeout(DEFAULT_REMOTE_TIMEOUT_MS);
  const requestSignal = callerSignal
    ? AbortSignal.any([callerSignal, internalTimeout])
    : internalTimeout;
  const reqInit: RequestInit = {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    signal: requestSignal,
  };

  let res: Response;
  try {
    res = await fetchRemoteResponse(url, path, reqInit, requestSignal);
  } catch (err) {
    const classified = classifyAbortOrTimeout<T>(err, init, callerSignal, internalTimeout);
    if (classified) return classified;
    return {
      ok: false,
      status: 0,
      data: null,
      errorCode: 'NETWORK_ERROR',
      errorMessage: formatNetworkErrorMessage(err),
    };
  }

  if (res.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
  const retryAfterMs = res.ok ? undefined : (parseRetryAfterMs(res.headers.get('retry-after')) ?? undefined);
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    return {
      ok: false,
      status: res.status,
      data: null,
      errorCode: `HTTP_${res.status}`,
      errorMessage: `网关未返回 JSON 响应 (HTTP ${res.status})`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  let raw: Record<string, unknown> | null;
  try {
    raw = (await res.json()) as Record<string, unknown> | null;
  } catch (err) {
    const classified = classifyAbortOrTimeout<T>(err, init, callerSignal, internalTimeout, retryAfterMs);
    if (classified) return classified;
    raw = null;
  }
  if (!raw) {
    return {
      ok: false,
      status: res.status,
      data: null,
      errorCode: 'INVALID_JSON',
      errorMessage: '解析网关响应失败',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (!res.ok) {
    const code = String(raw.error ?? raw.code ?? `HTTP_${res.status}`);
    const fallback = typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim() : code;
    return {
      ok: false,
      status: res.status,
      data: null,
      errorCode: code,
      errorMessage: formatRemoteErrorCode(code, fallback),
      errorPayload: raw,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return { ok: true, status: res.status, data: raw as unknown as T };
}
