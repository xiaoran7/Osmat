/**
 * Pure URL, header, body, and error helpers for `AgentHubGatewayClient`.
 * Author: Tanner
 */
import type { ServerResponse } from 'node:http';
import { describeFetchError } from '@osmat/plugins';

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
