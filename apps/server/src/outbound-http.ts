/**
 * Shared Node.js Outbound HTTP/HTTPS Proxy & Fresh-Socket Transport (`outbound-http.ts`).
 * - Honors `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` env vars (including HTTP `CONNECT` tunnels for HTTPS)
 *   even when Node is launched without `--use-env-proxy`.
 * - Uses fresh unpooled sockets (`agent: false`, `autoSelectFamily: true`) to recover from stale
 *   Cloudflare / Clash TUN keep-alive resets (`UND_ERR_SOCKET` / `ECONNRESET`).
 * - Safely forwards `IncomingMessage` `'error'` events into decompression streams (`gzip`/`deflate`/`br`)
 *   and guards `ReadableStream` enqueue against post-cancel state errors.
 * - Never bypasses unit-test custom `fetchImpl` overrides or mocked `globalThis.fetch`.
 * Author: Tanner
 */
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { OSMAT_FRESH_SOCKET_SYMBOL } from '@osmat/plugins';

export const OSMAT_REUSED_SOCKET_ERROR_SYMBOL = Symbol.for('osmat.reusedSocketError');
const NATIVE_GLOBAL_FETCH = globalThis.fetch;
const KEEP_ALIVE_HTTP_AGENT = new HttpAgent({ keepAlive: true, keepAliveMsecs: 20_000, timeout: 25_000, maxSockets: 16 });
const KEEP_ALIVE_HTTPS_AGENT = new HttpsAgent({ keepAlive: true, keepAliveMsecs: 20_000, timeout: 25_000, maxSockets: 16 });
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 20;
const CROSS_ORIGIN_STRIPPED_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'host'] as const;
const BODY_STRIPPED_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'] as const;

function shouldBypassProxy(hostname: string, noProxyRaw: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true;
  if (!noProxyRaw.trim()) return false;
  for (const rawEntry of noProxyRaw.split(/[\s,;]+/)) {
    let token = rawEntry.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    token = token.startsWith('[')
      ? token.slice(1, token.indexOf(']') > 1 ? token.indexOf(']') : token.length)
      : (token.split(':', 1)[0] ?? '');
    if (!token) continue;
    if (token.endsWith('.*') && host.startsWith(token.slice(0, -1))) return true;
    if (token.startsWith('*.')) {
      const suffix = token.slice(2);
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
    } else if (token.startsWith('.')) {
      if (host === token.slice(1) || host.endsWith(token)) return true;
    } else if (host === token || host.endsWith(`.${token}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  if (shouldBypassProxy(targetUrl.hostname, env.NO_PROXY ?? env.no_proxy ?? '')) return null;
  const rawProxy =
    targetUrl.protocol === 'https:'
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '')
      : (env.HTTP_PROXY ?? env.http_proxy ?? '');
  const trimmed = rawProxy.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' && parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

function toWebResponse(
  req: ReturnType<typeof httpRequest>,
  res: IncomingMessage,
  method: string,
  signal?: AbortSignal,
): Response {
  const status = res.statusCode ?? 502;
  const respHeaders = new Headers();
  let enc = '';
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (k.toLowerCase() === 'content-encoding') enc = (Array.isArray(v) ? v[0] : v)?.trim().toLowerCase() ?? '';
    if (Array.isArray(v)) for (const item of v) respHeaders.append(k, item);
    else respHeaders.set(k, v);
  }
  if (status === 204 || status === 205 || status === 304 || method === 'HEAD') {
    res.resume();
    return new Response(null, { status, headers: respHeaders });
  }
  let bodyStream: Readable = res;
  if (enc === 'gzip' || enc === 'x-gzip' || enc === 'deflate' || enc === 'br') {
    respHeaders.delete('content-encoding');
    respHeaders.delete('content-length');
    bodyStream = res.pipe(
      enc === 'br' ? createBrotliDecompress() : enc === 'deflate' ? createInflate() : createGunzip(),
    );
    res.once('error', (err) => bodyStream.destroy(err));
  }
  let streamClosed = false;
  const onStreamAbort = (): void => {
    streamClosed = true;
    bodyStream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    req.destroy();
  };
  signal?.addEventListener('abort', onStreamAbort, { once: true });
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyStream.on('data', (chunk: Buffer) => {
        if (streamClosed) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          // Lets a slow reader hold back the sender instead of queueing without limit.
          if ((controller.desiredSize ?? 0) <= 0) bodyStream.pause();
        } catch {
          streamClosed = true;
          signal?.removeEventListener('abort', onStreamAbort);
          bodyStream.destroy();
          req.destroy();
        }
      });
      bodyStream.once('end', () => {
        streamClosed = true;
        signal?.removeEventListener('abort', onStreamAbort);
        try { controller.close(); } catch { /* closed */ }
      });
      bodyStream.once('error', (err) => {
        streamClosed = true;
        signal?.removeEventListener('abort', onStreamAbort);
        try { controller.error(err); } catch { /* closed */ }
      });
    },
    pull() {
      bodyStream.resume();
    },
    cancel() {
      streamClosed = true;
      signal?.removeEventListener('abort', onStreamAbort);
      bodyStream.destroy();
      req.destroy();
    },
  });
  return new Response(webStream, { status, headers: respHeaders });
}

export interface FreshNodeHttpParams {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  proxyUrl: URL | null;
  isSse?: boolean;
  keepAlive?: boolean;
}

export function requestViaFreshNodeHttp(params: FreshNodeHttpParams): Promise<Response> {
  const { url, method, headers, body, signal, proxyUrl, isSse = false, keepAlive = false } = params;
  return new Promise<Response>((resolveResp, rejectResp) => {
    if (signal?.aborted) {
      rejectResp(signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'));
      return;
    }
    let settled = false;
    const cleanups: Array<() => void> = [];
    const rejectOnce = (err: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      while (cleanups.length > 0) {
        try { cleanups.pop()!(); } catch { /* ignore */ }
      }
      rejectResp(err);
    };
    const onAbort = (): void => {
      rejectOnce(signal?.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const isHttps = url.protocol === 'https:';
    const rawHost = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port ? Number.parseInt(url.port, 10) : (isHttps ? 443 : 80);
    const bodyBuf =
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : Buffer.isBuffer(body)
            ? body
            : Buffer.from(body.buffer, body.byteOffset, body.byteLength);

    const reusePool = keepAlive && !proxyUrl && !isSse;
    const hasAcceptEncoding = Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding');
    const reqHeaders: Record<string, string> = {
      ...(!hasAcceptEncoding ? { 'Accept-Encoding': isSse ? 'identity' : 'gzip, deflate, br' } : {}),
      ...headers,
      Host: url.host,
      Connection: reusePool ? 'keep-alive' : 'close',
      ...(bodyBuf !== undefined ? { 'Content-Length': String(bodyBuf.byteLength) } : {}),
    };
    const proxyAuth =
      proxyUrl && (proxyUrl.username || proxyUrl.password)
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`, 'utf8').toString('base64')}`
        : '';

    const dispatchInner = (reqFn: typeof httpRequest | typeof httpsRequest, opts: Record<string, unknown>): void => {
      const req = reqFn(opts as never, (res: IncomingMessage) => {
        if (settled) { res.resume(); return; }
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolveResp(toWebResponse(req, res, method, signal));
      });
      cleanups.push(() => req.destroy());
      req.once('error', (err) => {
        if (req.reusedSocket && err && typeof err === 'object') {
          (err as unknown as Record<symbol, boolean>)[OSMAT_REUSED_SOCKET_ERROR_SYMBOL] = true;
        }
        rejectOnce(err);
      });
      if (bodyBuf !== undefined) req.end(bodyBuf);
      else req.end();
    };

    if (proxyUrl && isHttps) {
      const authority = `${isIP(rawHost) === 6 ? `[${rawHost}]` : rawHost}:${port}`;
      const connectReq = httpRequest({
        host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
        port: proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : 80,
        method: 'CONNECT',
        path: authority,
        agent: false,
        headers: { Host: authority, ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}) },
      });
      cleanups.push(() => connectReq.destroy());
      connectReq.once('error', rejectOnce);
      connectReq.once('connect', (proxyRes, socket, head) => {
        if (settled) { socket.destroy(); return; }
        if (proxyRes.statusCode !== 200) {
          socket.destroy();
          rejectOnce(
            Object.assign(new Error(`Proxy CONNECT failed (HTTP ${proxyRes.statusCode ?? 0})`), {
              code: 'PROXY_CONNECT_FAILED',
            }),
          );
          return;
        }
        if (head.length > 0) socket.unshift(head);
        const tlsSocket = tlsConnect({ socket, host: rawHost, ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}) });
        cleanups.push(() => tlsSocket.destroy());
        tlsSocket.once('error', rejectOnce);
        dispatchInner(httpsRequest, {
          protocol: 'https:',
          hostname: rawHost,
          port,
          path: `${url.pathname || '/'}${url.search || ''}`,
          method,
          headers: reqHeaders,
          createConnection: () => tlsSocket,
        });
      });
      connectReq.end();
      return;
    }

    if (proxyUrl) {
      dispatchInner(httpRequest, {
        host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
        port: proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : 80,
        method,
        path: url.toString(),
        agent: false,
        headers: { ...reqHeaders, ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}) },
      });
      return;
    }

    dispatchInner(isHttps ? httpsRequest : httpRequest, {
      protocol: url.protocol,
      hostname: rawHost,
      port,
      path: `${url.pathname || '/'}${url.search || ''}`,
      method,
      agent: reusePool ? (isHttps ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT) : false,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 500,
      headers: reqHeaders,
      ...(isHttps && isIP(rawHost) === 0 ? { servername: rawHost } : {}),
    });
  });
}

function normalizeNodeBody(rawBody: RequestInit['body']): { supported: true; body?: string | Uint8Array } | { supported: false } {
  if (rawBody === undefined || rawBody === null) return { supported: true, body: undefined };
  if (typeof rawBody === 'string') return { supported: true, body: rawBody };
  if (rawBody instanceof URLSearchParams) return { supported: true, body: rawBody.toString() };
  if (rawBody instanceof Uint8Array) return { supported: true, body: rawBody };
  if (rawBody instanceof ArrayBuffer) return { supported: true, body: new Uint8Array(rawBody) };
  if (ArrayBuffer.isView(rawBody)) {
    return { supported: true, body: new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength) };
  }
  return { supported: false };
}

async function resolveNormalizedBody(
  input: string | URL | Request,
  init: RequestInit | undefined,
  method: string,
  signal: AbortSignal | undefined,
  headers: Headers,
): Promise<{ supported: true; body?: string | Uint8Array } | { supported: false }> {
  if (init !== undefined && init.body !== undefined) {
    if (init.body instanceof Blob) {
      if (init.body.type && !headers.has('content-type')) {
        headers.set('content-type', init.body.type);
      }
      return { supported: true, body: new Uint8Array(await init.body.arrayBuffer()) };
    }
    return normalizeNodeBody(init.body);
  }
  if (!(input instanceof Request) || input.body === null) {
    return { supported: true, body: undefined };
  }
  if (method === 'GET' || method === 'HEAD') {
    throw new TypeError('Request with GET/HEAD method cannot have body.');
  }
  if (input.bodyUsed || input.body.locked) {
    throw new TypeError('Cannot fetch a Request whose body has already been used or locked.');
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError');
  }
  return { supported: true, body: new Uint8Array(await input.arrayBuffer()) };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((v, k) => {
    record[k] = v;
  });
  return record;
}

/**
 * Returns a proxy-aware, fresh-socket-capable `fetch` implementation for `@osmat/server` outbound clients.
 * - Preserves explicit `override` (tests / callers) verbatim.
 * - Preserves mocked `globalThis.fetch` verbatim.
 * - Routes through `requestViaFreshNodeHttp` whenever `HTTPS_PROXY`/`HTTP_PROXY` applies to the target host
 *   or when `OSMAT_FRESH_SOCKET_SYMBOL` is set by `fetchWithIdempotentRetry` on retry attempts.
 */
export function createProxyAwareServerFetch(override?: typeof fetch): typeof fetch {
  if (override !== undefined) return override;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (globalThis.fetch !== NATIVE_GLOBAL_FETCH) {
      return globalThis.fetch(input, init);
    }
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return NATIVE_GLOBAL_FETCH(input, init);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return NATIVE_GLOBAL_FETCH(input, init);
    }
    const initialProxyUrl = resolveEnvProxyUrl(parsed);
    const forceFresh = Boolean((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
    if (!initialProxyUrl && !forceFresh) {
      return NATIVE_GLOBAL_FETCH(input, init);
    }

    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
    const currentHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      const extra = new Headers(init.headers);
      extra.forEach((v, k) => currentHeaders.set(k, v));
    }
    let currentUrl = parsed;
    let currentMethod = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const normalizedBody = await resolveNormalizedBody(input, init, currentMethod, signal, currentHeaders);
    if (!normalizedBody.supported) {
      return NATIVE_GLOBAL_FETCH(input, init);
    }
    let currentBody = normalizedBody.body;
    const isSse = (currentHeaders.get('accept') ?? '').toLowerCase().includes('text/event-stream');

    for (let hops = 0; ; hops += 1) {
      const proxyUrl = hops === 0 ? initialProxyUrl : resolveEnvProxyUrl(currentUrl);
      const response = await requestViaFreshNodeHttp({
        url: currentUrl,
        method: currentMethod,
        headers: headersToRecord(currentHeaders),
        body: currentBody,
        signal,
        proxyUrl,
        isSse,
      });

      if (!REDIRECT_STATUSES.has(response.status) || redirectMode === 'manual') {
        return response;
      }
      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      if (redirectMode === 'error') {
        throw new TypeError(`Unexpected redirect (${response.status}) with redirect mode "error"`);
      }
      if (hops >= MAX_REDIRECT_HOPS) {
        throw new TypeError(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new TypeError(`Invalid redirect Location URL: ${location}`);
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new TypeError(`Unsupported redirect protocol: ${nextUrl.protocol}`);
      }
      if (nextUrl.origin !== currentUrl.origin) {
        for (const key of CROSS_ORIGIN_STRIPPED_HEADERS) currentHeaders.delete(key);
      }
      if (
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST') ||
        (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        for (const key of BODY_STRIPPED_HEADERS) currentHeaders.delete(key);
      }
      currentUrl = nextUrl;
    }
  }) as typeof fetch;
}
