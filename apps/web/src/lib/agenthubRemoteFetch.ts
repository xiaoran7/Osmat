/**
 * Resilient JSON transport helper for AgentHub Remote v3 requests (`agenthubRemoteFetch.ts`).
 * Normalizes network failures and timeouts into structured results while preserving caller-initiated AbortSignal cancellations.
 * Author: Tanner
 */
import { parseRetryAfterMs } from '@osmat/plugins';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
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

function isErrorNamed(err: unknown, name: string): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === name;
}

function formatNetworkErrorMessage(err: unknown): string {
  const detail = err instanceof Error ? err.message.trim() : '';
  return detail ? `网络连接失败（${detail}）` : '网络连接失败，请检查网关连通性后重试';
}

export async function fetchRemoteJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<RemoteJsonResult<T>> {
  const url = resolveHubApiUrl(path);
  const callerSignal = init.signal ?? undefined;
  const internalTimeout = callerSignal ? undefined : AbortSignal.timeout(DEFAULT_REMOTE_TIMEOUT_MS);
  const reqInit: RequestInit = {
    credentials: init.credentials ?? 'same-origin',
    ...(callerSignal ? init : { ...init, signal: internalTimeout }),
  };

  let res: Response;
  try {
    res = await fetch(url, withAndroidLoopbackAuth(url, reqInit));
  } catch (err) {
    if (callerSignal && (callerSignal.aborted || isErrorNamed(err, 'AbortError'))) {
      throw err;
    }
    const timedOut = Boolean(internalTimeout?.aborted) || isErrorNamed(err, 'TimeoutError');
    if (timedOut) {
      const method = (init.method ?? 'GET').toUpperCase();
      const isReadOnlyRequest = method === 'GET' || method === 'HEAD';
      return {
        ok: false,
        status: isReadOnlyRequest ? 408 : 0,
        data: null,
        errorCode: 'REQUEST_TIMEOUT',
        errorMessage: internalTimeout
          ? '请求超时（30s），请检查网络连接或网关状态后重试'
          : '请求超时，请检查网络连接或网关状态后重试',
      };
    }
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
  const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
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
