/**
 * Pure URL, header, body, and error helpers for `AgentHubGatewayClient`.
 * Author: Tanner
 */
import type { ServerResponse } from 'node:http';
import { describeFetchError, parseRetryAfterMs } from '@osmat/plugins';

export interface AgentHubProxyResponse {
  ok: boolean;
  status: number;
  code?: string;
  retryAfter?: string;
  retryAfterMs?: number;
  body: Record<string, unknown>;
}

export interface GatewayFetchErrorInfo {
  code: string;
  detail: string;
  retryable: boolean;
  timedOut: boolean;
}

export interface BufferedRemoteResponse {
  ok: boolean;
  status: number;
  contentType: string | null;
  retryAfter: string | null;
  text: string;
}

export type ExpectedStreamMediaType = 'text/event-stream' | 'application/octet-stream';

export function parseMediaType(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

export function isHtmlContentType(contentType: string | null | undefined): boolean {
  const mediaType = parseMediaType(contentType);
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

export function isValidJsonProxyResponse(
  status: number,
  contentType: string | null | undefined,
  text: string,
): boolean {
  if (isHtmlContentType(contentType)) return false;
  if (status === 204) return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function isExpectedStreamContentType(
  contentType: string | null | undefined,
  expectedMediaType: ExpectedStreamMediaType,
): boolean {
  return parseMediaType(contentType) === expectedMediaType;
}

export function isInvalidTailnetStreamResponse(
  contentType: string | null | undefined,
  expectedMediaType: ExpectedStreamMediaType,
): boolean {
  return expectedMediaType === 'application/octet-stream'
    ? isHtmlContentType(contentType)
    : !isExpectedStreamContentType(contentType, expectedMediaType);
}

export function buildAgentHubHeaders(
  cfg: { isHttps: boolean; token: string; cookie: string; cfClientId: string; cfClientSecret: string },
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json', ...extra };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  else if (cfg.cookie && (!cfg.cookie.startsWith('__Host-') || cfg.isHttps)) headers.Cookie = cfg.cookie;
  if (cfg.isHttps && cfg.cfClientId && cfg.cfClientSecret) {
    headers['CF-Access-Client-Id'] = cfg.cfClientId;
    headers['CF-Access-Client-Secret'] = cfg.cfClientSecret;
  }
  return headers;
}

export function extractSetCookieHeaders(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') return withGetSetCookie.getSetCookie();
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export function buildLoginErrorResponse(
  status: number,
  retryAfterHeader: string | null,
  parsed: Record<string, unknown>,
): AgentHubProxyResponse {
  const rawErr =
    (typeof parsed.message === 'string' && parsed.message.trim()) ||
    (typeof parsed.error === 'string' && parsed.error.trim()) ||
    (status === 401
      ? '邮箱或密码不正确，请检查后重试。'
      : status === 400
        ? '邮箱或密码格式无效，请检查后重试。'
        : `AgentHub 登录失败 (HTTP ${status})`);
  return {
    ok: false,
    status,
    code: typeof parsed.error === 'string' ? parsed.error : `HTTP_${status}`,
    ...parseRetryAfterMeta(retryAfterHeader),
    body: { ok: false, ...parsed, message: rawErr },
  };
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.ts.net')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

export function tailnetOrigin(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return null;
  const host = url.hostname;
  const tailnet = host.endsWith('.ts.net') || (host.startsWith('100.') && isPrivateOrLoopbackHost(host));
  return tailnet ? url.origin : null;
}

export function computeTailnetBudgetMs(timeoutMs: number): number {
  const reserveMs = Math.min(1_000, Math.floor(timeoutMs * 0.4));
  return Math.max(250, timeoutMs - reserveMs);
}

export function computeTailnetPhaseTimeoutMs(
  phaseCapMs: number,
  tailnetDeadlineMs: number,
  nowMs = Date.now(),
): number {
  const remainingMs = Math.floor(tailnetDeadlineMs - nowMs);
  if (remainingMs <= 0 || phaseCapMs <= 0) return 0;
  return Math.min(phaseCapMs, remainingMs);
}

export function validateAgentHubBaseUrl(rawUrl: string): { ok: true; baseUrl: string; isHttps: boolean } | { ok: false; code: string; message: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: false, code: 'AGENTHUB_NOT_CONFIGURED', message: 'AgentHub Gateway URL is not configured. Set agentHubBaseUrl in Osmat settings.' };
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch {
    return { ok: false, code: 'AGENTHUB_INVALID_URL', message: `Invalid AgentHub Gateway URL: "${trimmed}".` };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'AGENTHUB_INVALID_SCHEME', message: 'AgentHub Gateway URL must use https:// or http://.' };
  }
  const isHttps = parsed.protocol === 'https:';
  if (!isHttps && !isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, code: 'AGENTHUB_INSECURE_TRANSPORT', message: 'Refusing to transmit AgentHub credentials over plain HTTP to a public host. Use HTTPS or a Tailnet/LAN/loopback address.' };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v3\/remote(?:\/.*)?$/i, '').replace(/\/v1(?:\/auth\/login)?$/i, '');
  return { ok: true, baseUrl: `${parsed.origin}${normalizedPath}`, isHttps };
}

export function normalizeRemoteV3Path(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\\') || rawPath.includes('\0') || rawPath.includes('//')) return null;
  const withLeadingSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (!withLeadingSlash.startsWith('/v3/remote/') || withLeadingSlash === '/v3/remote/') return null;
  const rawSegments = withLeadingSlash.split('/').slice(1);
  if (rawSegments.length < 3 || rawSegments[0] !== 'v3' || rawSegments[1] !== 'remote') return null;
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') return null;
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return null; }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  }
  return withLeadingSlash;
}

export function stripOsmatTokenFromSearch(rawSearch: string): string {
  if (!rawSearch || rawSearch === '?') return '';
  const raw = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  for (const key of [...params.keys()]) {
    const lower = key.toLowerCase();
    if (lower === 'osmat_token' || lower === 'osmat_refresh') params.delete(key);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function extractAgentHubSessionCookie(setCookieHeaders: string[], allowHostPrefix: boolean): string | null {
  for (const raw of setCookieHeaders) {
    const firstPart = raw.split(';', 1)[0]?.trim() ?? '';
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const val = firstPart.slice(eq + 1).trim();
    if (val && ((name === '__Host-agent_pulse_session' && allowHostPrefix) || name === 'agent_pulse_session')) {
      return `${name}=${val}`;
    }
  }
  return null;
}

export function describeGatewayFetchError(err: unknown, timeoutMs?: number): GatewayFetchErrorInfo {
  const info = describeFetchError(err, timeoutMs);
  return info.timedOut && info.code === 'FETCH_TIMEOUT' ? { ...info, code: 'AGENTHUB_TIMEOUT' } : info;
}

export function parseJsonObject(rawText: string, fallbackSlice = 1024): Record<string, unknown> {
  if (!rawText.trim()) return {};
  try {
    const val = JSON.parse(rawText) as unknown;
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : { data: val };
  } catch {
    return { raw: rawText.slice(0, fallbackSlice) };
  }
}

export function buildProxyJsonResponse(method: string, response: BufferedRemoteResponse): AgentHubProxyResponse {
  const retryAfterMeta = parseRetryAfterMeta(response.retryAfter);
  if (!response.ok) {
    const parsed = parseJsonObject(response.text, 1024);
    return {
      ok: false,
      status: response.status,
      code: typeof parsed.error === 'string' ? parsed.error : `HTTP_${response.status}`,
      ...retryAfterMeta,
      body: { ok: false, ...parsed },
    };
  }

  const trimmed = response.text.trim();
  if (response.status === 204 && !trimmed && !isHtmlContentType(response.contentType)) {
    return { ok: true, status: 204, ...retryAfterMeta, body: { ok: true } };
  }

  let val: unknown;
  let validJson = false;
  if (trimmed && !isHtmlContentType(response.contentType)) {
    try {
      val = JSON.parse(trimmed) as unknown;
      validJson = true;
    } catch {
      validJson = false;
    }
  }

  if (!validJson) {
    const reason = !trimmed
      ? 'Upstream returned an empty HTTP 2xx response.'
      : 'Upstream returned a non-JSON HTTP 2xx response.';
    if (method.toUpperCase() !== 'GET') {
      return {
        ...failProxyResponse(502, 'command_outcome_unknown', reason, { indeterminate: true }),
        ...retryAfterMeta,
      };
    }
    return {
      ...failProxyResponse(502, 'AGENTHUB_INVALID_RESPONSE', reason),
      ...retryAfterMeta,
    };
  }

  const parsed = val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : { data: val };
  return {
    ok: true,
    status: response.status,
    ...retryAfterMeta,
    body: { ok: true, ...parsed },
  };
}

export async function readResponseTextWithSignal(response: Response, signal: AbortSignal): Promise<string> {
  const abortError = (): Error =>
    signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError');
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw abortError();
  }
  const body = response.body;
  if (!body) return response.text();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw abortError();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    if (signal.aborted) throw abortError();
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export function resolveKeepStatusMeta(response: Response): {
  contentType: string | null;
  retryAfter: string | null;
  keepStatus: boolean;
} {
  const contentType = response.headers.get('content-type');
  const isAuthError = response.status === 401 || response.status === 403;
  return {
    contentType,
    retryAfter: isAuthError ? null : response.headers.get('retry-after'),
    keepStatus: isAuthError || response.status === 429,
  };
}

export async function readBufferedResponseWithKeepStatus(
  response: Response,
  readSignal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<BufferedRemoteResponse> {
  const { contentType, retryAfter, keepStatus } = resolveKeepStatusMeta(response);
  try {
    const text = await readResponseTextWithSignal(response, readSignal);
    return { ok: response.ok, status: response.status, contentType, retryAfter, text };
  } catch (err) {
    void response.body?.cancel().catch(() => undefined);
    if (keepStatus && !callerSignal?.aborted) {
      return { ok: false, status: response.status, contentType, retryAfter, text: '' };
    }
    throw err;
  }
}

export async function readFirstStreamChunkWithSignal(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; firstChunk: Uint8Array } | null> {
  const abortError = (): Error =>
    signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError');
  if (signal.aborted) {
    void body.cancel().catch(() => undefined);
    throw abortError();
  }
  const reader = body.getReader();
  while (true) {
    const result = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        void reader.cancel().catch(() => undefined);
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (chunk) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(chunk);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          void reader.cancel().catch(() => undefined);
          reject(err);
        },
      );
    });
    if (signal.aborted) {
      void reader.cancel().catch(() => undefined);
      throw abortError();
    }
    if (result.done) {
      reader.releaseLock();
      return null;
    }
    if (result.value && result.value.byteLength > 0) {
      return { reader, firstChunk: result.value };
    }
  }
}

export function isRetryableBodyError(err: unknown, routeAborted: boolean): boolean {
  if (routeAborted || describeGatewayFetchError(err).retryable) return true;
  const rec = err as { code?: unknown; message?: unknown } | null;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  const msg = typeof rec?.message === 'string' ? rec.message.toLowerCase() : '';
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || msg.includes('premature close') || msg.includes('unexpected end');
}

export function safeHostLabel(rawUrl: string): string {
  try { return new URL(rawUrl).host || rawUrl; } catch { return rawUrl; }
}

export function sanitizeRetryAfterHeader(raw?: string | null): string | undefined {
  const cleaned = raw?.replace(/[\r\n]+/g, '').trim();
  return cleaned ? cleaned : undefined;
}

export function parseRetryAfterMeta(raw?: string | null): { retryAfter?: string; retryAfterMs?: number } {
  const retryAfter = sanitizeRetryAfterHeader(raw);
  if (!retryAfter) return {};
  const retryAfterMs = parseRetryAfterMs(retryAfter) ?? undefined;
  return { retryAfter, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

/** Machine-readable `error` of an upstream JSON failure, or an empty string. */
export function readErrorCode(text: string): string {
  try {
    const code = (JSON.parse(text) as { error?: unknown } | null)?.error;
    return typeof code === 'string' && /^\w{1,64}$/.test(code) ? code : '';
  } catch {
    return '';
  }
}

export async function readBoundedErrorBody(
  response: Response,
  signal: AbortSignal,
  timeoutMs = 2_000,
): Promise<string> {
  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    return await readResponseTextWithSignal(response, boundedSignal);
  } catch {
    void response.body?.cancel().catch(() => undefined);
    return '';
  }
}

export async function writeStreamChunkWithBackpressure(
  res: ServerResponse,
  chunk: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  if (chunk.byteLength > 0 && !res.write(chunk) && !signal.aborted && !res.writableEnded) {
    await new Promise<void>((resolveDrain) => {
      const onDone = (): void => {
        res.off('drain', onDone);
        res.off('close', onDone);
        signal.removeEventListener('abort', onDone);
        resolveDrain();
      };
      res.once('drain', onDone);
      res.once('close', onDone);
      signal.addEventListener('abort', onDone, { once: true });
      if (signal.aborted || res.writableEnded) onDone();
    });
  }
}

export function writeSseJsonError(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    ...(extraHeaders ?? {}),
  });
  res.end(buf);
}

export interface InFlightGetEntry {
  promise: Promise<AgentHubProxyResponse>;
  controller: AbortController;
  waiters: number;
}

export function failProxyResponse(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): AgentHubProxyResponse {
  return { ok: false, status, code, body: { ok: false, error: code, ...(extra ?? {}), message } };
}

export function resolveProxyGetCoalescePolicy(
  method: string,
  safePath: string,
  querySuffix: string,
): { isSystemPath: boolean; isCoalescablePath: boolean } {
  const isSystemPath = method === 'GET' && /^\/v3\/remote\/runners\/[^/]+\/system$/i.test(safePath);
  const forceParam = querySuffix ? new URLSearchParams(querySuffix.slice(1)).get('force') : null;
  const isForcedSystem = isSystemPath && (forceParam === '1' || forceParam === 'true');
  const isCoalescablePath =
    method === 'GET' &&
    (safePath === '/v3/remote/sessions' ||
      /^\/v3\/remote\/runners\/[^/]+\/hello$/i.test(safePath) ||
      (isSystemPath && !isForcedSystem));
  return { isSystemPath, isCoalescablePath };
}

export function resolveProxyJsonPolicy(params: {
  method: string;
  safePath: string;
  querySuffix: string;
  cfg: { baseUrl: string; token: string; cookie: string; cfClientId: string };
  options: { timeoutMs?: number; maxRetries?: number; retryBaseDelayMs?: number };
  hasActiveTailnetProbe: boolean;
  defaults: { requestTimeoutMs: number; systemTimeoutMs: number; largePayloadTimeoutMs: number; maxRetries: number; retryBaseDelayMs: number };
}): { timeoutMs: number; maxRetries: number; baseDelayMs: number; canCoalesce: boolean; sharedKey: string; fallbackReadKey?: string } {
  const { method, safePath, querySuffix, cfg, options, hasActiveTailnetProbe, defaults } = params;
  const { isSystemPath, isCoalescablePath } = resolveProxyGetCoalescePolicy(method, safePath, querySuffix);
  const defaultTimeout = isSystemPath
    ? defaults.systemTimeoutMs
    : (/\/(?:hello|events|commands)$|\/usage\//i.test(safePath) ? defaults.largePayloadTimeoutMs : defaults.requestTimeoutMs);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(1_000, Math.min(60_000, Math.round(options.timeoutMs)))
      : defaultTimeout;
  const defaultMaxRetries = isSystemPath ? 0 : defaults.maxRetries;
  const maxRetries = method === 'GET' ? Math.max(0, Math.min(3, Math.floor(options.maxRetries ?? defaultMaxRetries))) : 0;
  const baseDelayMs =
    typeof options.retryBaseDelayMs === 'number' && Number.isFinite(options.retryBaseDelayMs)
      ? Math.max(0, Math.min(5_000, Math.round(options.retryBaseDelayMs)))
      : defaults.retryBaseDelayMs;
  const canCoalesce = isCoalescablePath && !hasActiveTailnetProbe;
  const baseKey = canCoalesce
    ? `${cfg.baseUrl}\0${cfg.token}\0${cfg.cookie}\0${cfg.cfClientId}\0${safePath}${querySuffix}`
    : '';
  const isDefaultPolicy =
    timeoutMs === defaultTimeout &&
    maxRetries === defaultMaxRetries &&
    (maxRetries === 0 || baseDelayMs === defaults.retryBaseDelayMs);
  const policyKey = `${timeoutMs}\0${maxRetries}\0${maxRetries > 0 ? baseDelayMs : 0}`;
  const sharedKey = !baseKey ? '' : isDefaultPolicy ? baseKey : `${baseKey}\0${policyKey}`;
  const fallbackReadKey = !baseKey || isDefaultPolicy ? undefined : baseKey;
  return { timeoutMs, maxRetries, baseDelayMs, canCoalesce, sharedKey, fallbackReadKey };
}

export async function awaitSharedInFlightGet(
  inFlightGets: Map<string, InFlightGetEntry>,
  sharedKey: string,
  entry: InFlightGetEntry,
  host: string,
  safePath: string,
  options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<AgentHubProxyResponse> {
  if (options.signal?.aborted) {
    return failProxyResponse(499, 'CLIENT_ABORTED', 'Client disconnected before upstream response.');
  }
  const boundedTimeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(1_000, Math.min(60_000, Math.round(options.timeoutMs)))
      : undefined;
  if (!options.signal && boundedTimeoutMs === undefined) {
    entry.waiters += 1;
    try {
      const shared = await entry.promise;
      return { ...shared, body: { ...shared.body } };
    } finally {
      entry.waiters -= 1;
    }
  }
  entry.waiters += 1;
  return new Promise<AgentHubProxyResponse>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: AgentHubProxyResponse, callerDropped = false): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      entry.waiters -= 1;
      if (callerDropped && entry.waiters <= 0) {
        if (inFlightGets.get(sharedKey) === entry) inFlightGets.delete(sharedKey);
        entry.controller.abort();
      }
      resolve(result);
    };
    const onAbort = (): void => {
      finish(failProxyResponse(499, 'CLIENT_ABORTED', 'Client disconnected.'), true);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (boundedTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        finish(failProxyResponse(
          502,
          'AGENTHUB_UNREACHABLE',
          `AgentHub Gateway unreachable (${host}${safePath}): request timed out after ${boundedTimeoutMs}ms`,
          { causeCode: 'AGENTHUB_TIMEOUT', host, path: safePath, attempts: 1 },
        ), true);
      }, boundedTimeoutMs);
      timer.unref?.();
    }
    void entry.promise.then(
      (shared) => finish({ ...shared, body: { ...shared.body } }),
      (err) => {
        const info = describeGatewayFetchError(err, boundedTimeoutMs);
        finish(failProxyResponse(502, 'AGENTHUB_UNREACHABLE', `AgentHub Gateway unreachable (${host}${safePath}): ${info.detail}`, {
          causeCode: info.code, host, path: safePath, attempts: 1,
        }));
      },
    );
  });
}

export function runWithInFlightGetCoalescing(
  inFlightGets: Map<string, InFlightGetEntry>,
  sharedKey: string,
  canCoalesce: boolean,
  host: string,
  safePath: string,
  options: { timeoutMs?: number; signal?: AbortSignal },
  run: (upstreamSignal?: AbortSignal) => Promise<AgentHubProxyResponse>,
  fallbackReadKey?: string,
): Promise<AgentHubProxyResponse> {
  const existingKey =
    (fallbackReadKey && inFlightGets.has(fallbackReadKey) ? fallbackReadKey : undefined) ??
    (sharedKey && inFlightGets.has(sharedKey) ? sharedKey : undefined);
  const existing = existingKey ? inFlightGets.get(existingKey) : undefined;
  if (existing && existingKey) {
    return awaitSharedInFlightGet(inFlightGets, existingKey, existing, host, safePath, options);
  }
  if (!canCoalesce || !sharedKey) return run(options.signal);
  if (options.signal?.aborted) {
    return Promise.resolve(failProxyResponse(499, 'CLIENT_ABORTED', 'Client disconnected before upstream response.'));
  }
  const controller = new AbortController();
  const promise = run(controller.signal);
  const entry: InFlightGetEntry = { promise, controller, waiters: 0 };
  inFlightGets.set(sharedKey, entry);
  const cleanup = (): void => {
    if (inFlightGets.get(sharedKey) === entry) inFlightGets.delete(sharedKey);
  };
  void promise.then(cleanup, cleanup);
  return awaitSharedInFlightGet(inFlightGets, sharedKey, entry, host, safePath, options);
}
