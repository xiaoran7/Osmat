/**
 * SSRF-Safe Public URL Validator, Pinned-IP DNS Rebinding Guard & Bounded HTML/Text Fetcher (`ssrf-fetch.ts`).
 * - Blocks loopback, RFC1918, link-local, CGNAT/Tailnet, Clash TUN fake-ip (`198.18.0.0/15`), IETF/TEST-NET ranges,
 *   multicast, numeric/octal IPs, and `.local`/`.localhost`/`.internal`
 * - Parses all IPv6 forms into 8x16-bit words to block `::/96` IPv4-compatible, `::ffff:0:0/96` IPv4-mapped,
 *   SIIT `::ffff:0:*`, NAT64 `64:ff9b:*`, 6to4 `2002:*`, Teredo `2001:0000::/32`, ULA `fc00::/7`,
 *   link-local `fe80::/10`, and site-local `fec0::/10`
 * - Eliminates DNS Rebinding TOCTOU on real network fetches by resolving & validating all DNS records once per hop
 *   and pinning the socket connection directly to the validated IP while preserving `Host` and TLS SNI `servername`
 * Author: Tanner
 */
import { lookup as defaultDnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { WebFetchResult, WebSearchHit, WebSearchResult, WebSearchSettings } from '@osmat/protocol';
import { describeFetchError } from '@osmat/plugins';
import { requestViaFreshNodeHttp, resolveEnvProxyUrl } from './outbound-http.js';
import { SERVER_VERSION } from './routes-v2.js';
import { tryConfiguredWebSearchProviders } from './web-search-providers.js';

const NATIVE_GLOBAL_FETCH = globalThis.fetch;

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface PinnedIpTarget {
  address: string;
  family: 4 | 6;
}

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = [parts[0]!, parts[1]!, parts[2]!];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmark / Clash TUN fake-ip)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailnet)
  if (a >= 224) return true;
  return false;
}

function parseIpv6Words(addr: string): Uint16Array | null {
  let body = addr.toLowerCase();
  const lastColon = body.lastIndexOf(':');
  let tailWords: number[] = [];
  if (lastColon !== -1 && body.indexOf('.', lastColon) !== -1) {
    const v4Part = body.slice(lastColon + 1);
    const octets = v4Part.split('.').map((n) => Number.parseInt(n, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    tailWords = [((octets[0]! << 8) | octets[1]!) & 0xffff, ((octets[2]! << 8) | octets[3]!) & 0xffff];
    body = body.slice(0, lastColon);
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const parsePart = (s: string): number[] | null => {
    if (!s) return [];
    const groups = s.split(':');
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      nums.push(Number.parseInt(g, 16));
    }
    return nums;
  };
  const left = parsePart(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    const all = [...left, ...tailWords];
    return all.length === 8 ? Uint16Array.from(all) : null;
  }
  const right = parsePart(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length + tailWords.length);
  if (missing < 1) return null;
  return Uint16Array.from([...left, ...new Array<number>(missing).fill(0), ...right, ...tailWords]);
}

function isPrivateOrLoopbackIpv6(rawIp: string): boolean {
  const lower = rawIp.toLowerCase().split('%')[0]!;
  if (
    lower === '::' ||
    lower === '::1' ||
    /^0+(?::0+)*:(?:0+|0*1)$/.test(lower) ||
    /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(lower) ||
    /^::\d+\.\d+\.\d+\.\d+$/.test(lower) ||
    lower.startsWith('::ffff:0:') ||
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('2002:') ||
    lower.startsWith('2001:0:') ||
    lower.startsWith('2001:0000:') ||
    lower.startsWith('2001::')
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{0,2}:/.test(lower) || /^fe[89abcf][0-9a-f]:/.test(lower) || /^ff[0-9a-f]{2}:/.test(lower)) {
    return true;
  }

  const words = parseIpv6Words(lower);
  if (!words) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = [
    words[0]!, words[1]!, words[2]!, words[3]!, words[4]!, words[5]!, words[6]!, words[7]!,
  ];
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return true;
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isPrivateOrLoopbackIpv4(`${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`);
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) return true;
  if (w0 === 0x0064 && w1 === 0xff9b) return true;
  if (w0 === 0x2002) return true;
  if (w0 === 0x2001 && w1 === 0x0000) return true; // Teredo 2001:0000::/32
  if (
    (w0 & 0xfe00) === 0xfc00 ||
    (w0 & 0xffc0) === 0xfe80 ||
    (w0 & 0xffc0) === 0xfec0 ||
    (w0 & 0xff00) === 0xff00
  ) {
    return true;
  }
  return false;
}

export function validateSafePublicUrl(rawUrl: string): { ok: true; parsed: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported protocol "${parsed.protocol}"; only http: and https: are allowed.` };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return { ok: false, error: 'Missing URL hostname.' };

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return { ok: false, error: `SSRF protection blocked local/internal host "${host}".` };
  }

  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^0\d+(?:\.\d+){1,3}$/.test(host)) {
    return { ok: false, error: `SSRF protection blocked numeric/octal IP encoding "${host}".` };
  }

  const ipVer = isIP(host);
  if (ipVer === 4 && isPrivateOrLoopbackIpv4(host)) {
    return { ok: false, error: `SSRF protection blocked loopback/private/link-local IPv4 "${host}".` };
  }
  if (ipVer === 6 && isPrivateOrLoopbackIpv6(host)) {
    return { ok: false, error: `SSRF protection blocked loopback/private/link-local IPv6 "${host}".` };
  }

  return { ok: true, parsed };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function stripHtmlToCleanText(rawHtml: string): string {
  const withoutScripts = rawHtml
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(?:p|div|section|article|li|tr|h[1-6])>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return decodeHtmlEntities(withoutScripts)
    .split('\n')
    .map((line) => line.replace(/[ \t\r]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n')
    .trim();
}

export async function verifyResolvedDnsIsPublic(
  parsedUrl: URL,
  customLookup?: DnsLookupAllFn,
): Promise<{ ok: true; pinned: PinnedIpTarget; targets: PinnedIpTarget[] } | { ok: false; error: string }> {
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const literalVer = isIP(host);
  if (literalVer === 4 || literalVer === 6) {
    const target: PinnedIpTarget = { address: host, family: literalVer };
    return { ok: true, pinned: target, targets: [target] };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = customLookup ? await customLookup(host) : await defaultDnsLookup(host, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, error: `DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}` };
  }
  if (records.length === 0) {
    return { ok: false, error: `DNS lookup returned no addresses for "${host}".` };
  }
  const targets: PinnedIpTarget[] = [];
  for (const rec of records) {
    const addr = rec.address;
    const ver = rec.family === 4 || rec.family === 6 ? rec.family : isIP(addr);
    if (ver !== 4 && ver !== 6) {
      return { ok: false, error: `SSRF protection blocked "${host}" resolving to invalid IP "${addr}".` };
    }
    if ((ver === 4 && isPrivateOrLoopbackIpv4(addr)) || (ver === 6 && isPrivateOrLoopbackIpv6(addr))) {
      return { ok: false, error: `SSRF protection blocked "${host}" resolving to non-public IP "${addr}".` };
    }
    targets.push({ address: addr, family: ver });
  }
  return { ok: true, pinned: targets[0]!, targets };
}

export function fetchPinnedHttpResponse(
  parsedUrl: URL,
  pinned: PinnedIpTarget | readonly PinnedIpTarget[],
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  const targets: readonly PinnedIpTarget[] = Array.isArray(pinned) ? pinned : [pinned as PinnedIpTarget];
  const primary = targets[0]!;
  return new Promise<Response>((resolveResp, rejectResp) => {
    if (signal.aborted) {
      rejectResp(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
      return;
    }
    const isHttps = parsedUrl.protocol === 'https:';
    const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
    const reqPath = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;

    const customLookup = (
      _hostname: string,
      optsOrCb: { all?: boolean } | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
      maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
    ): void => {
      if (typeof optsOrCb === 'function') {
        optsOrCb(null, primary.address, primary.family);
        return;
      }
      if (optsOrCb && optsOrCb.all) {
        maybeCb?.(null, targets.map((t) => ({ address: t.address, family: t.family })));
      } else {
        maybeCb?.(null, primary.address, primary.family);
      }
    };

    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(
      {
        protocol: parsedUrl.protocol,
        hostname: rawHost,
        port,
        path: reqPath,
        method: 'GET',
        agent: false,
        headers: { 'Accept-Encoding': 'gzip, deflate, br', ...headers, Host: parsedUrl.host },
        lookup: customLookup as never,
        ...(targets.length > 1 ? { autoSelectFamily: true } : {}),
        ...(isHttps && isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      },
      (res: IncomingMessage) => {
        signal.removeEventListener('abort', onAbort);
        const status = res.statusCode ?? 502;
        const respHeaders = new Headers();
        let contentEncoding = '';
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (k.toLowerCase() === 'content-encoding') {
            contentEncoding = (Array.isArray(v) ? v[0] : v)?.trim().toLowerCase() ?? '';
          }
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }

        if ((status >= 300 && status < 400) || status === 204 || status === 304) {
          res.resume();
          resolveResp(new Response(null, { status, headers: respHeaders }));
          return;
        }

        let bodyStream: Readable = res;
        const zlibOpts = { maxOutputLength: 4 * 1024 * 1024 };
        if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
          respHeaders.delete('content-encoding');
          respHeaders.delete('content-length');
          bodyStream = res.pipe(createGunzip(zlibOpts));
          res.once('error', (err) => bodyStream.destroy(err));
        } else if (contentEncoding === 'deflate') {
          respHeaders.delete('content-encoding');
          respHeaders.delete('content-length');
          bodyStream = res.pipe(createInflate(zlibOpts));
          res.once('error', (err) => bodyStream.destroy(err));
        } else if (contentEncoding === 'br') {
          respHeaders.delete('content-encoding');
          respHeaders.delete('content-length');
          bodyStream = res.pipe(createBrotliDecompress(zlibOpts));
          res.once('error', (err) => bodyStream.destroy(err));
        }

        let streamClosed = false;
        const onStreamAbort = (): void => {
          streamClosed = true;
          bodyStream.destroy(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
          req.destroy();
        };
        signal.addEventListener('abort', onStreamAbort, { once: true });

        const webStream = new ReadableStream<Uint8Array>({
          start(controller) {
            bodyStream.on('data', (chunk: Buffer) => {
              if (streamClosed) return;
              try {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                if ((controller.desiredSize ?? 0) <= 0) bodyStream.pause();
              } catch {
                streamClosed = true;
                signal.removeEventListener('abort', onStreamAbort);
                bodyStream.destroy();
                req.destroy();
              }
            });
            bodyStream.once('end', () => {
              streamClosed = true;
              signal.removeEventListener('abort', onStreamAbort);
              try { controller.close(); } catch { /* already closed */ }
            });
            bodyStream.once('error', (err) => {
              streamClosed = true;
              signal.removeEventListener('abort', onStreamAbort);
              try { controller.error(err); } catch { /* already closed */ }
            });
          },
          pull() {
            if (!streamClosed) bodyStream.resume();
          },
          cancel() {
            streamClosed = true;
            signal.removeEventListener('abort', onStreamAbort);
            bodyStream.destroy();
            req.destroy();
          },
        });
        resolveResp(new Response(webStream, { status, headers: respHeaders }));
      },
    );

    const onAbort = (): void => {
      const err = signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
      req.destroy(err);
      rejectResp(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.once('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      rejectResp(err);
    });
    req.end();
  });
}

export async function executeSafeWebFetch(params: {
  url: string;
  maxChars?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupAllFn;
}): Promise<WebFetchResult> {
  const maxChars = Math.max(200, Math.min(100_000, Math.floor(params.maxChars ?? 16_000)));
  const initialCheck = validateSafePublicUrl(params.url);
  if (!initialCheck.ok) {
    return {
      ok: false,
      url: params.url,
      blocked: true,
      code: 'SSRF_BLOCKED',
      content: '',
      error: initialCheck.error,
    };
  }

  const hasCustomFetch = params.fetchImpl !== undefined && params.fetchImpl !== globalThis.fetch;
  const isGlobalFetchMocked = globalThis.fetch !== NATIVE_GLOBAL_FETCH;
  let currentParsed = initialCheck.parsed;
  const resolveProxyForHop = (u: URL): URL | null =>
    !params.dnsLookup && !hasCustomFetch && !isGlobalFetchMocked ? resolveEnvProxyUrl(u) : null;
  let currentProxy = resolveProxyForHop(currentParsed);
  // Always validate DNS against private/loopback ranges even when an HTTP proxy is configured!
  const shouldResolveDns = !hasCustomFetch || params.dnsLookup !== undefined;
  const usePinnedNodeTransport = !hasCustomFetch && !isGlobalFetchMocked;
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  let currentPinned: PinnedIpTarget[] | undefined;
  if (shouldResolveDns) {
    const dnsCheck = await verifyResolvedDnsIsPublic(currentParsed, params.dnsLookup);
    if (!dnsCheck.ok) {
      const isSsrf = dnsCheck.error.startsWith('SSRF protection');
      return {
        ok: false,
        url: params.url,
        ...(isSsrf ? { blocked: true, code: 'SSRF_BLOCKED' } : {}),
        content: '',
        error: dnsCheck.error,
      };
    }
    currentPinned = currentProxy === null ? dnsCheck.targets : undefined;
  }

  const timeoutSignal = AbortSignal.timeout(10_000);
  const combinedSignal = params.signal ? AbortSignal.any([timeoutSignal, params.signal]) : timeoutSignal;
  const reqHeaders = {
    'User-Agent': `osmat/${SERVER_VERSION} (+https://github.com/tanner)`,
    Accept: 'text/html,application/json,text/plain,*/*',
  };

  let currentUrl = currentParsed.toString();
  try {
    let response: Response | undefined;
    let settledFinalResponse = false;
    for (let hop = 0; hop <= 3; hop += 1) {
      response = currentProxy
        ? await requestViaFreshNodeHttp({ url: currentParsed, method: 'GET', headers: reqHeaders, signal: combinedSignal, proxyUrl: currentProxy })
        : usePinnedNodeTransport && currentPinned
          ? await fetchPinnedHttpResponse(currentParsed, currentPinned, reqHeaders, combinedSignal)
          : await fetchFn(currentUrl, {
              method: 'GET',
              headers: reqHeaders,
              redirect: 'manual',
              signal: combinedSignal,
            });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
          settledFinalResponse = true;
          break;
        }
        if (hop >= 3) {
          return { ok: false, url: params.url, content: '', error: 'Too many redirects.' };
        }
        const nextResolved = new URL(location, currentUrl).toString();
        const redirectCheck = validateSafePublicUrl(nextResolved);
        if (!redirectCheck.ok) {
          return {
            ok: false,
            url: params.url,
            blocked: true,
            code: 'SSRF_BLOCKED',
            content: '',
            error: `Redirect blocked: ${redirectCheck.error}`,
          };
        }
        currentProxy = resolveProxyForHop(redirectCheck.parsed);
        if (!hasCustomFetch || params.dnsLookup !== undefined) {
          const redirDns = await verifyResolvedDnsIsPublic(redirectCheck.parsed, params.dnsLookup);
          if (!redirDns.ok) {
            const isSsrf = redirDns.error.startsWith('SSRF protection');
            return {
              ok: false,
              url: params.url,
              ...(isSsrf ? { blocked: true, code: 'SSRF_BLOCKED' } : {}),
              content: '',
              error: `Redirect blocked: ${redirDns.error}`,
            };
          }
          currentPinned = currentProxy === null ? redirDns.targets : undefined;
        } else {
          currentPinned = undefined;
        }
        currentParsed = redirectCheck.parsed;
        currentUrl = currentParsed.toString();
        continue;
      }
      settledFinalResponse = true;
      break;
    }

    if (!response || !settledFinalResponse) {
      return { ok: false, url: params.url, content: '', error: 'Too many redirects.' };
    }

    const contentType = response.headers.get('content-type') ?? 'text/plain';
    const isHtml = /html/i.test(contentType);
    const maxRawBytes = Math.min(2 * 1024 * 1024, Math.max(256 * 1024, maxChars * (isHtml ? 12 : 4)));
    let rawText: string;
    let bodyTruncated = false;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (totalBytes + value.byteLength > maxRawBytes) {
            const remain = maxRawBytes - totalBytes;
            if (remain > 0) {
              chunks.push(value.subarray(0, remain));
              totalBytes += remain;
            }
            bodyTruncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      rawText = Buffer.concat(chunks, Math.min(totalBytes, maxRawBytes)).toString('utf8');
    } else {
      rawText = await response.text();
    }
    const cleaned = isHtml ? stripHtmlToCleanText(rawText) : rawText.replace(/\r\n/g, '\n').trim();
    const truncated = bodyTruncated || cleaned.length > maxChars;
    const content = cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;

    return {
      ok: response.ok,
      url: currentUrl,
      status: response.status,
      contentType,
      content,
      truncated,
      ...(!response.ok ? { error: `HTTP ${response.status}` } : {}),
    };
  } catch (err) {
    const info = describeFetchError(err, 10_000);
    return {
      ok: false,
      url: params.url,
      content: '',
      error: info.detail,
    };
  }
}

function decodeHtmlEntitiesQuick(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDdgTargetUrl(rawHref: string): string {
  const cleaned = rawHref.replace(/&amp;/gi, '&').trim();
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned.startsWith('//') ? `https:${cleaned}` : cleaned, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    return /^https?:\/\//i.test(parsed.toString()) ? parsed.toString() : '';
  } catch {
    return /^https?:\/\//i.test(cleaned) ? cleaned : '';
  }
}

export function parseDuckDuckGoHtmlResults(html: string, maxResults: number): WebSearchHit[] {
  const results: WebSearchHit[] = [];
  const seen = new Set<string>();
  const linkRe = /<a\s+([^>]*)>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div|span)\s[^>]*?\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  const anchors: Array<{ idx: number; href: string; title: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = m[1]!;
    const classes = /(?:^|\s)class\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2];
    if (!classes?.split(/\s+/).includes('result__a')) continue;
    const href = /(?:^|\s)href\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2];
    if (href) anchors.push({ idx: m.index, href, title: decodeHtmlEntitiesQuick(m[2] ?? '') });
  }
  const snippets: Array<{ idx: number; text: string }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    snippets.push({ idx: m.index, text: decodeHtmlEntitiesQuick(m[1] ?? '') });
  }
  for (let i = 0; i < anchors.length && results.length < maxResults; i += 1) {
    const a = anchors[i]!;
    const url = extractDdgTargetUrl(a.href);
    if (!url || !a.title || seen.has(url)) continue;
    seen.add(url);
    const nextIdx = anchors[i + 1]?.idx ?? html.length;
    const snip = snippets.find((s) => s.idx > a.idx && s.idx < nextIdx)?.text ?? '';
    results.push({ title: a.title.slice(0, 180), url, snippet: snip.slice(0, 320) });
  }
  return results;
}

export async function executeSafeWebSearch(params: {
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  webSearchConfig?: Partial<WebSearchSettings>;
}): Promise<WebSearchResult> {
  const query = params.query.trim();
  const maxResults = Math.max(1, Math.min(12, Math.floor(params.maxResults ?? params.webSearchConfig?.maxResults ?? 6)));
  if (!query) return { ok: false, query, results: [], error: 'Non-empty search query is required.' };
  const searchUrl = new URL(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`);
  const timeoutSignal = AbortSignal.timeout(12_000);
  const combinedSignal = params.signal ? AbortSignal.any([timeoutSignal, params.signal]) : timeoutSignal;
  const providerHit = await tryConfiguredWebSearchProviders({
    query,
    maxResults,
    signal: combinedSignal,
    fetchImpl: params.fetchImpl,
    webSearchConfig: params.webSearchConfig,
  });
  if (providerHit) return providerHit;
  const headers = {
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) Osmat/${SERVER_VERSION}`,
    Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  };
  try {
    const hasCustomFetch = params.fetchImpl !== undefined && params.fetchImpl !== globalThis.fetch;
    const usePinnedSearch = !hasCustomFetch && globalThis.fetch === NATIVE_GLOBAL_FETCH;
    let currentUrl = searchUrl;
    let resp: Response | undefined;
    for (let hop = 0; hop <= 2; hop += 1) {
      const proxyUrl = usePinnedSearch ? resolveEnvProxyUrl(currentUrl) : null;
      let hopTargets: PinnedIpTarget[] | undefined;
      if (usePinnedSearch) {
        const dnsCheck = await verifyResolvedDnsIsPublic(currentUrl);
        if (!dnsCheck.ok) {
          return { ok: false, query, results: [], error: `Web search blocked: ${dnsCheck.error}` };
        }
        hopTargets = proxyUrl ? undefined : dnsCheck.targets;
      }
      resp = proxyUrl
        ? await requestViaFreshNodeHttp({ url: currentUrl, method: 'GET', headers, signal: combinedSignal, proxyUrl })
        : hopTargets
          ? await fetchPinnedHttpResponse(currentUrl, hopTargets, headers, combinedSignal)
          : await (params.fetchImpl ?? globalThis.fetch)(currentUrl.toString(), { method: 'GET', headers, redirect: 'manual', signal: combinedSignal });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => undefined);
        const loc = resp.headers.get('location');
        if (!loc || hop >= 2) break;
        const nextCheck = validateSafePublicUrl(new URL(loc, currentUrl.toString()).toString());
        if (!nextCheck.ok) {
          return { ok: false, query, results: [], error: `Web search redirect blocked: ${nextCheck.error}` };
        }
        currentUrl = nextCheck.parsed;
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) {
      return { ok: false, query, results: [], error: `Web search upstream returned HTTP ${resp?.status ?? 502}.` };
    }
    const maxBytes = 512 * 1024;
    let html = '';
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (total + value.byteLength > maxBytes) {
            const remain = maxBytes - total;
            if (remain > 0) chunks.push(value.subarray(0, remain));
            await reader.cancel().catch(() => undefined);
            total = maxBytes;
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      html = Buffer.concat(chunks, Math.min(total, maxBytes)).toString('utf8');
    } else {
      html = (await resp.text()).slice(0, maxBytes);
    }
    const results = parseDuckDuckGoHtmlResults(html, maxResults);
    return { ok: true, query, results };
  } catch (err) {
    const info = describeFetchError(err, 12_000);
    return { ok: false, query, results: [], error: `Web search failed: ${info.detail}` };
  }
}
