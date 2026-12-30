/**
 * Isomorphic HTTP Fetch Diagnostics & Idempotent GET Retry Helpers (`http-resilience.ts`).
 * - Pure Web-standard ESM (ZERO `node:*` or DOM imports) for identical execution across Server, Web, and Mobile.
 * - Walks nested `err.cause` and `AggregateError.errors[0]` chains so opaque `TypeError: fetch failed`
 *   surfaces actual socket/DNS/TLS/timeout root causes.
 * - Retries ONLY idempotent `GET`/`HEAD` requests on transient socket drops or 502/503/504/52x responses;
 *   never retries `POST`/`PUT`/`PATCH`/`DELETE`, `3xx`, `4xx`, TLS cert failures, or caller-aborted signals.
 * Author: Tanner
 */

/**
 * Removes `user:pass@` from an endpoint using the parser that later sends the request, so spellings such as
 * `https:/user:pass@host` are covered too. Text that is not an http(s) URL but may hold credentials becomes ''.
 */
export function stripUrlCredentials(raw: string): string {
  const clean = raw.replace(/[\t\r\n]+/g, '').trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(clean);
  } catch { /* handled below */ }
  if (parsed?.protocol !== 'http:' && parsed?.protocol !== 'https:') return clean.includes('@') ? '' : clean;
  if (!parsed.username && !parsed.password) return clean;
  parsed.username = '';
  parsed.password = '';
  return parsed.pathname === '/' && !parsed.search && !parsed.hash ? parsed.origin : parsed.href;
}

export interface FetchErrorInfo {
  code: string;
  detail: string;
  retryable: boolean;
  timedOut: boolean;
}

/**
 * Non-enumerable Symbol tag attached to `RequestInit` on retry attempts (`attempt > 0`).
 * Ignored by browsers, WebIDL `fetch`, JSON serialization, and test spies, while allowing
 * `@osmat/server`'s proxy-aware Node transport to bypass stale keep-alive sockets (`agent: false`).
 */
export const OSMAT_FRESH_SOCKET_SYMBOL = Symbol.for('osmat.freshSocket');

export const RETRYABLE_TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504, 520, 522, 524, 529]);

export const DEFAULT_RETRY_AFTER_CAP_MS = 300_000;

const MAX_RETRY_WAIT_MS = 10_000;

const NUMERIC_RETRY_AFTER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Parses an RFC 9110 `Retry-After` header (delta-seconds or HTTP-date) into relative milliseconds
 * on the local clock, clamped to `[0, maxDelayMs]`. Returns `null` when missing or malformed.
 */
export function parseRetryAfterMs(
  retryAfterHeader?: string | null,
  maxDelayMs = DEFAULT_RETRY_AFTER_CAP_MS,
  nowMs = Date.now(),
): number | null {
  const trimmed = retryAfterHeader?.trim();
  if (!trimmed) return null;
  const cap = Number.isFinite(maxDelayMs) ? Math.max(0, Math.round(maxDelayMs)) : DEFAULT_RETRY_AFTER_CAP_MS;
  if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return null;
    return Math.min(cap, Math.round(secs * 1000));
  }
  const when = Date.parse(trimmed);
  if (!Number.isFinite(when)) return null;
  const delta = when - nowMs;
  if (delta <= 0) return 0;
  return Math.min(cap, Math.round(delta));
}

/** Parses RFC 9110 `Retry-After` (delta seconds or HTTP-date) and applies exponential backoff with equal jitter. */
export function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  retryAfterHeader?: string | null,
  maxDelayMs = MAX_RETRY_WAIT_MS,
): number {
  const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, maxDelayMs);
  if (parsedRetryAfter !== null) {
    return Math.min(maxDelayMs, Math.max(50, parsedRetryAfter));
  }
  if (baseDelayMs <= 0) return 0;
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.round(cap * (0.5 + Math.random() * 0.5));
}

const NON_RETRYABLE_TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const RETRYABLE_NET_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPROTO',
  'PROXY_CONNECT_FAILED',
  'Z_BUF_ERROR',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

export function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.host) {
      const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      return `${parsed.host}${cleanPath}`;
    }
  } catch {
    // Fall through to strip credentials and query/hash on unparseable or opaque URLs.
  }
  const base = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  return base.replace(/^([a-z][a-z0-9+.-]*:\/+)?[^/]*@/i, '$1');
}

export function redactUrlSecretsInMessage(rawMessage: string): string {
  return rawMessage
    .replace(
      /([?&](?:auth|token|access_token|osmat_token|api_key|apikey|x-goog-api-key|key|password|secret)=)[^&\s)'"]+/gi,
      '$1***',
    )
    .replace(/(https?:\/\/|wss?:\/\/)[^@\s/]+@/gi, '$1***@');
}

export function redactSecretInErrorText(rawMessage: string, secretToRedact?: string | null): string {
  const urlRedacted = redactUrlSecretsInMessage(rawMessage);
  const trimmedSecret = secretToRedact?.trim() ?? '';
  if (trimmedSecret.length < 6) return urlRedacted;
  return urlRedacted.replaceAll(trimmedSecret, '***');
}

export function redactSecretsInErrorText(
  rawMessage: string,
  secrets?: ReadonlyArray<string | null | undefined>,
): string {
  let redacted = redactUrlSecretsInMessage(rawMessage).replace(/\b(Bearer[ \t]+)[^\s'",;)}\]]+/gi, '$1***');
  if (!secrets || secrets.length === 0) return redacted;
  const uniqueSecrets = Array.from(
    new Set(
      secrets
        .map((s) => s?.trim() ?? '')
        .filter((s) => s.length >= 6),
    ),
  ).sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    redacted = redactSecretInErrorText(redacted, secret);
  }
  return redacted;
}

export function redactSecretsInValue(
  value: unknown,
  secrets?: ReadonlyArray<string | null | undefined>,
  maxDepth = 12,
): unknown {
  const safeMaxDepth = Number.isFinite(maxDepth) ? Math.max(0, Math.floor(maxDepth)) : 12;
  const ancestors = new Set<object>();

  const walk = (cur: unknown, depth: number): unknown => {
    if (typeof cur === 'string') return redactSecretsInErrorText(cur, secrets);
    if (!cur || typeof cur !== 'object') return cur;
    if (ancestors.has(cur)) return '[Circular]';
    if (depth >= safeMaxDepth) return '[Truncated]';

    ancestors.add(cur);
    try {
      if (Array.isArray(cur)) {
        return cur.map((item) => walk(item, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(cur)) {
        out[redactSecretsInErrorText(key, secrets)] = walk(val, depth + 1);
      }
      return out;
    } finally {
      ancestors.delete(cur);
    }
  };

  return walk(value, 0);
}

export function describeFetchError(
  err: unknown,
  timeoutMs?: number,
  secretToRedact?: string | ReadonlyArray<string | null | undefined> | null,
): FetchErrorInfo {
  const secrets = Array.isArray(secretToRedact)
    ? secretToRedact
    : secretToRedact
      ? [secretToRedact]
      : undefined;
  const visited = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number; fromAggregate: boolean }> = [
    { value: err, depth: 0, fromAggregate: false },
  ];
  let sawTimeoutName = false;
  let sawAbortName = false;
  let sawAbortInAggregate = false;
  let code = '';
  let specificMsg = '';
  let rootMsg = '';

  while (queue.length > 0 && visited.size < 32) {
    const next = queue.shift()!;
    const cur = next.value;
    if (!cur || visited.has(cur) || next.depth >= 8) continue;
    visited.add(cur);
    const rec = cur as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (rec.name === 'TimeoutError') sawTimeoutName = true;
    else if (rec.name === 'AbortError') {
      sawAbortName = true;
      if (next.fromAggregate) sawAbortInAggregate = true;
    }
    if (!code && typeof rec.code === 'string' && rec.code) code = rec.code;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      const m = redactSecretsInErrorText(rec.message.trim(), secrets);
      if (!rootMsg) rootMsg = m;
      if (m.toLowerCase() !== 'fetch failed') specificMsg = m;
    }
    if (next.depth + 1 < 8) {
      if (rec.cause !== undefined) {
        queue.push({ value: rec.cause, depth: next.depth + 1, fromAggregate: next.fromAggregate });
      }
      if (Array.isArray(rec.errors)) {
        for (const inner of rec.errors) {
          queue.push({ value: inner, depth: next.depth + 1, fromAggregate: true });
        }
      }
    }
  }

  const lower = `${specificMsg} ${rootMsg}`.toLowerCase();
  const timedOut =
    sawTimeoutName ||
    (sawAbortInAggregate && typeof timeoutMs === 'number' && timeoutMs > 0) ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    lower.includes('idle timeout');

  if (timedOut) {
    const sec = timeoutMs ? `${Math.max(1, Math.round(timeoutMs / 1000))}s` : 'timeout';
    return {
      code: code || 'FETCH_TIMEOUT',
      detail: `request timed out (${sec})`,
      retryable: true,
      timedOut: true,
    };
  }

  if (sawAbortName) {
    const abortDetail =
      specificMsg ||
      (rootMsg && rootMsg.toLowerCase() !== 'fetch failed' ? rootMsg : 'request aborted');
    return {
      code: code && code !== 'ABORT_ERR' ? code : 'FETCH_ABORTED',
      detail: abortDetail.slice(0, 180),
      retryable: false,
      timedOut: false,
    };
  }

  if (NON_RETRYABLE_TLS_CODES.has(code)) {
    return {
      code,
      detail: specificMsg ? `${code}: ${specificMsg}` : code,
      retryable: false,
      timedOut: false,
    };
  }

  const retryable =
    RETRYABLE_NET_CODES.has(code) ||
    code.startsWith('ERR_SSL_') ||
    lower.includes('fetch failed') ||
    lower.includes('other side closed') ||
    lower.includes('socket hang up') ||
    lower.includes('terminated') ||
    lower.includes('econnreset') ||
    lower.includes('premature close') ||
    lower.includes('unexpected end');

  const cleanMsg =
    specificMsg ||
    (rootMsg && rootMsg.toLowerCase() !== 'fetch failed' ? rootMsg : 'network connection failed');
  const detail = code && !cleanMsg.includes(code) ? `${code} (${cleanMsg})` : cleanMsg;
  return {
    code: code || 'FETCH_FAILED',
    detail: detail.slice(0, 180),
    retryable,
    timedOut: false,
  };
}

export function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface IdempotentFetchParams {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  externalSignal?: AbortSignal;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  clearTimeoutOnHeaders?: boolean;
}

export async function fetchWithIdempotentRetry(params: IdempotentFetchParams): Promise<Response> {
  const method = (params.init.method ?? 'GET').toUpperCase();
  const isIdempotentRead = method === 'GET' || method === 'HEAD';
  const rawMaxRetries = typeof params.maxRetries === 'number' && Number.isFinite(params.maxRetries)
    ? params.maxRetries
    : 1;
  const maxRetries = isIdempotentRead
    ? Math.max(0, Math.min(3, Math.floor(rawMaxRetries)))
    : 0;
  const rawBaseDelayMs = typeof params.retryBaseDelayMs === 'number' && Number.isFinite(params.retryBaseDelayMs)
    ? params.retryBaseDelayMs
    : 200;
  const baseDelayMs = Math.max(0, Math.min(5_000, Math.round(rawBaseDelayMs)));
  const startedAt = Date.now();

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (params.externalSignal?.aborted) {
      throw params.externalSignal.reason instanceof Error
        ? params.externalSignal.reason
        : new DOMException('Request aborted', 'AbortError');
    }

    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutSig: AbortSignal;
    if (params.clearTimeoutOnHeaders) {
      const headerCtrl = new AbortController();
      timeoutSig = headerCtrl.signal;
      headerTimer = setTimeout(() => {
        headerCtrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, params.timeoutMs);
      if (typeof (headerTimer as { unref?: () => void }).unref === 'function') {
        (headerTimer as { unref: () => void }).unref();
      }
    } else {
      timeoutSig = AbortSignal.timeout(params.timeoutMs);
    }
    const mergedSig = params.externalSignal
      ? AbortSignal.any([params.externalSignal, timeoutSig])
      : timeoutSig;

    const attemptInit: RequestInit & Record<symbol, unknown> = {
      ...params.init,
      redirect: 'manual',
      signal: mergedSig,
    };
    if (attempt > 0) {
      attemptInit[OSMAT_FRESH_SOCKET_SYMBOL] = true;
    }

    try {
      const res = await params.fetchImpl(params.url, attemptInit);
      if (headerTimer !== undefined) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      if (isIdempotentRead && RETRYABLE_TRANSIENT_HTTP_STATUSES.has(res.status) && attempt < maxRetries) {
        const retryAfter = res.headers.get('retry-after');
        const parsedRetryAfter = parseRetryAfterMs(retryAfter, DEFAULT_RETRY_AFTER_CAP_MS);
        if (parsedRetryAfter !== null) {
          const remainingBudgetMs =
            Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
              ? Math.max(0, params.timeoutMs - (Date.now() - startedAt))
              : 0;
          if (parsedRetryAfter > MAX_RETRY_WAIT_MS || parsedRetryAfter > remainingBudgetMs) {
            return res;
          }
        }
        await res.body?.cancel().catch(() => undefined);
        const waitMs = computeRetryDelayMs(attempt, baseDelayMs, retryAfter);
        if (waitMs > 0) await delayWithAbort(waitMs, params.externalSignal);
        continue;
      }
      return res;
    } catch (err) {
      if (headerTimer !== undefined) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      lastErr = err;
      if (params.externalSignal?.aborted) throw err;
      const info = describeFetchError(err, params.timeoutMs);
      const canRetry = isIdempotentRead && info.retryable && attempt < maxRetries && (!info.timedOut || attempt === 0);
      if (!canRetry) throw err;
      const waitMs = computeRetryDelayMs(attempt, baseDelayMs);
      if (waitMs > 0) await delayWithAbort(waitMs, params.externalSignal);
    }
  }
  throw lastErr;
}
