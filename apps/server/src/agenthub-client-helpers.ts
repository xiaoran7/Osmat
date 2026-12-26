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
  retryAfter: string | null;
  text: string;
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
    if (key.toLowerCase() === 'osmat_token') params.delete(key);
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

export async function readResponseTextWithSignal(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError');
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      void response.body?.cancel().catch(() => undefined);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    response.text().then(
      (text) => {
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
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
