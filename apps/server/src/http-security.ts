/**
 * Osmat HTTP Request Body Guard, Host/Origin DNS Rebinding Protection & API Token Verification (`http-security.ts`).
 * Extracted from `routes-v2.ts` to keep HTTP security primitives cohesive and every module below 650 lines.
 * Author: Tanner
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { getParsedAllowedHosts, sendOptimizedJson } from './http-perf.js';

const MAX_BODY_BYTES = 1_048_576;
const TRUSTED_TAURI_ORIGIN_RE = /^(https?:\/\/tauri\.localhost(?::\d+)?|tauri:\/\/localhost)$/i;
const ALLOWED_LOCAL_ORIGIN_PORTS = new Set([4390, 4391, 5190]);

export function hasProxyForwardingHeaders(req: IncomingMessage): boolean {
  return Boolean(
    req.headers['x-forwarded-for'] ||
      req.headers.forwarded ||
      req.headers['cf-connecting-ip'] ||
      req.headers['x-real-ip'] ||
      req.headers['true-client-ip'],
  );
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  sendOptimizedJson(res, statusCode, payload, extraHeaders);
}

export class HttpPayloadError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpPayloadError';
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  timeoutMs = 30_000,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolveRead, rejectRead) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (err?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (err) rejectRead(err);
      else resolveRead();
    };
    const maxTotalMs = Math.max(timeoutMs * 4, 120_000);
    let totalTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      finish(new HttpPayloadError(408, 'request_body_timeout', 'Request body read timed out.'));
      req.destroy?.();
    }, maxTotalMs);
    totalTimer.unref?.();
    const clearTimers = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    };
    const armIdleTimer = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
      timer = setTimeout(() => {
        finish(new HttpPayloadError(408, 'request_body_timeout', 'Request body read timed out.'));
        req.destroy?.();
      }, timeoutMs);
      timer.unref?.();
    };
    armIdleTimer();

    req.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      armIdleTimer();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.resume?.();
        const limitLabel = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${maxBytes} bytes`;
        finish(new HttpPayloadError(413, 'payload_too_large', `Request body exceeds ${limitLabel} limit.`));
        return;
      }
      chunks.push(buf);
    });
    req.on('error', (err) => finish(err));
    req.on('aborted', () => finish(new HttpPayloadError(400, 'request_aborted', 'Request body aborted before completion.')));
    req.on('end', () => finish());
  });

  const rawContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].trim().toLowerCase() : '';
  const mimeEssence = rawContentType.split(';')[0]?.trim() ?? '';
  const contentLength = Number.parseInt(String(req.headers['content-length'] ?? '0'), 10);
  if (
    (total > 0 || (Number.isFinite(contentLength) && contentLength > 0)) &&
    (!mimeEssence || (mimeEssence !== 'application/json' && !mimeEssence.endsWith('+json')))
  ) {
    throw new HttpPayloadError(415, 'unsupported_media_type', 'Content-Type must be application/json for non-empty request bodies.');
  }
  let rawBuf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  const contentEncoding = typeof req.headers['content-encoding'] === 'string' ? req.headers['content-encoding'].trim().toLowerCase() : '';
  if (rawBuf.length > 0 && contentEncoding && contentEncoding !== 'identity') {
    if (contentEncoding !== 'gzip' && contentEncoding !== 'x-gzip' && contentEncoding !== 'br' && contentEncoding !== 'deflate') {
      throw new HttpPayloadError(415, 'unsupported_content_encoding', `Unsupported Content-Encoding: ${contentEncoding}`);
    }
    rawBuf = await new Promise<Buffer>((resolveDec, rejectDec) => {
      const cb = (err: Error | null, out: Buffer): void => {
        if (err) {
          const isOverflow = (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
          rejectDec(isOverflow
            ? new HttpPayloadError(413, 'payload_too_large', 'Decompressed request body exceeds limit.')
            : new HttpPayloadError(400, 'invalid_compressed_body', 'Invalid compressed request body.'));
          return;
        }
        if (out.length > maxBytes) rejectDec(new HttpPayloadError(413, 'payload_too_large', 'Decompressed request body exceeds limit.'));
        else resolveDec(out);
      };
      const opts = { maxOutputLength: maxBytes + 1 };
      if (contentEncoding === 'br') brotliDecompress(rawBuf, opts, cb);
      else if (contentEncoding === 'deflate') inflate(rawBuf, opts, cb);
      else gunzip(rawBuf, opts, cb);
    });
  }
  const raw = rawBuf.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Malformed JSON body.';
    throw new HttpPayloadError(400, 'invalid_json', `Invalid JSON body: ${detail}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpPayloadError(400, 'invalid_json', 'JSON body must be an object.');
  }
  return parsed as Record<string, unknown>;
}

export function hasSameUrlOrigin(candidateUrl: string | undefined, storedUrl: string | undefined): boolean {
  const a = candidateUrl?.trim();
  const b = storedUrl?.trim();
  if (!a || !b) return false;
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

function isPrivateOrTailnetIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = [octets[0]!, octets[1]!];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isAllowedRequestHost(rawHostHeader: string | undefined): boolean {
  const trimmed = rawHostHeader?.trim();
  if (!trimmed) return true;
  let hostname = '';
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return false;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return false;
    hostname = trimmed.slice(1, closeIdx).toLowerCase();
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      const portPart = trimmed.slice(firstColon + 1);
      if (portPart !== '' && !/^\d+$/.test(portPart)) return false;
      hostname = trimmed.slice(0, firstColon).toLowerCase();
    } else {
      hostname = trimmed.toLowerCase();
    }
  }
  if (!hostname) return false;
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
  if (isPrivateOrTailnetIpv4(hostname)) return true;

  const { set: allowedSet } = getParsedAllowedHosts();
  if (allowedSet.size > 0) {
    if (allowedSet.has(hostname) || allowedSet.has(trimmed.toLowerCase())) return true;
  }
  return false;
}

function extractHostnameFromHostHeader(rawHostHeader: string | undefined): string {
  const trimmed = rawHostHeader?.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return '';
    return trimmed.slice(1, closeIdx).toLowerCase();
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    return trimmed.slice(0, firstColon).toLowerCase();
  }
  return trimmed.toLowerCase();
}

function isLocalOrInternalHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    isPrivateOrTailnetIpv4(hostname)
  );
}

export function isAllowedLocalOrTauriOrigin(
  rawOrigin: string,
  boundPort?: number,
  rawHostHeader?: string,
): boolean {
  const origin = rawOrigin.trim();
  if (!origin) return false;
  if (TRUSTED_TAURI_ORIGIN_RE.test(origin)) return true;
  const localMatch = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/i.exec(origin);
  if (localMatch) {
    const port = Number.parseInt(localMatch[2]!, 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
    return ALLOWED_LOCAL_ORIGIN_PORTS.has(port) || (typeof boundPort === 'number' && boundPort > 0 && port === boundPort);
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();

  // Private / Tailnet IPv4 origins are only trusted when same-host as the incoming request Host
  // (prevents arbitrary LAN peers from cross-origin-attacking loopback 127.0.0.1:4390).
  if (isPrivateOrTailnetIpv4(hostname)) {
    const reqHostname = extractHostnameFromHostHeader(rawHostHeader);
    if (reqHostname && reqHostname === hostname) {
      const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
      return ALLOWED_LOCAL_ORIGIN_PORTS.has(explicitPort) || (typeof boundPort === 'number' && boundPort > 0 && explicitPort === boundPort);
    }
  }

  const { list: allowedList } = getParsedAllowedHosts();
  if (allowedList.length > 0) {
    for (let i = 0; i < allowedList.length; i += 1) {
      const item = allowedList[i]!;
      const itemHasPort = item.includes(':');
      const matched = itemHasPort
        ? item === hostWithPort
        : item === hostname && parsed.port === '';
      if (!matched) continue;
      if (parsed.protocol === 'http:' && !isLocalOrInternalHostname(hostname)) {
        return false;
      }
      return true;
    }
  }
  return false;
}

const DOVET_FILE_PROXY_PATH_RE = /^\/v1\/plugins\/dovet\/file\/[0-9a-f]{32}(?:\/.+)?$/i;

export function isApiTokenAuthorized(
  req: IncomingMessage,
  reqUrl: URL,
  expectedToken: string,
): boolean {
  if (!expectedToken) return true;
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const customToken = typeof req.headers['x-osmat-token'] === 'string' ? req.headers['x-osmat-token'].trim() : '';
  const allowQueryToken =
    (req.method ?? 'GET').toUpperCase() === 'GET' &&
    (reqUrl.pathname === '/v1/events' ||
      reqUrl.pathname === '/v3/remote/stream' ||
      reqUrl.pathname === '/v1/plugins/dovet/stream' ||
      DOVET_FILE_PROXY_PATH_RE.test(reqUrl.pathname));
  const queryToken = allowQueryToken ? (reqUrl.searchParams.get('osmat_token')?.trim() ?? '') : '';
  const candidate = customToken || bearer || queryToken;
  if (!candidate) return false;
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * For GET routes with side effects, which `enforceCookieFreeOriginSafety` treats as plain reads.
 * Browsers omit `Origin` on no-cors GETs, so `Sec-Fetch-Site` decides when it is absent.
 */
export function rejectUntrustedOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = String(req.headers.origin ?? '').trim();
  const site = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  const trusted = origin
    ? isAllowedLocalOrTauriOrigin(origin, req.socket.localPort, req.headers.host)
    : site === '' || site === 'same-origin' || site === 'none';
  if (trusted) return false;
  sendJson(res, 403, {
    ok: false,
    error: 'cross_site_blocked',
    code: 'cross_site_blocked',
    message: 'Untrusted Origin blocked.',
  });
  return true;
}

/**
 * Cookie-Free Localhost Origin & Host Safety (`p4` defense):
 * 1. Strips incoming `Cookie` headers completely so `127.0.0.1` cross-port cookies never pollute auth.
 * 2. Validates `Host` header against loopback/LAN/Tailnet/`OSMAT_ALLOWED_HOSTS` to block DNS rebinding.
 * 3. Blocks untrusted `Origin` or `Sec-Fetch-Site: cross-site` browser mutation requests with `403`,
 *    while permitting local Tauri v2 WebView2 host origins and explicit Osmat/Magpie local ports.
 */
export function enforceCookieFreeOriginSafety(req: IncomingMessage, res: ServerResponse, boundPort?: number): boolean {
  delete req.headers.cookie;
  if (!isAllowedRequestHost(req.headers.host)) {
    sendJson(res, 403, {
      ok: false,
      error: 'forbidden_host',
      code: 'forbidden_host',
      message: 'Host header rejected (DNS rebinding protection).',
    });
    return false;
  }
  const method = (req.method ?? 'GET').toUpperCase();
  const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  const origin = String(req.headers.origin ?? '').trim();

  if (isMutation && origin && !isAllowedLocalOrTauriOrigin(origin, boundPort, req.headers.host)) {
    sendJson(res, 403, {
      ok: false,
      error: 'cross_site_blocked',
      code: 'cross_site_blocked',
      message: 'Untrusted Origin blocked on mutating request.',
    });
    return false;
  }
  if (
    isMutation &&
    secFetchSite === 'cross-site' &&
    !TRUSTED_TAURI_ORIGIN_RE.test(origin) &&
    !(origin && isAllowedLocalOrTauriOrigin(origin, boundPort, req.headers.host))
  ) {
    sendJson(res, 403, {
      ok: false,
      error: 'cross_site_blocked',
      code: 'cross_site_blocked',
      message: 'Cross-site browser mutation request blocked (Sec-Fetch-Site: cross-site).',
    });
    return false;
  }
  return true;
}
