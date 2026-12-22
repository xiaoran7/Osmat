/**
 * Osmat HTTP Response Compression, ETag/304 Cache & In-Memory Static Asset Cache (`http-perf.ts`).
 * - Adaptive Brotli (q=2 dynamic / q=5 static, TEXT mode) & Gzip (level 4 dynamic / level 6 static)
 *   for JSON >= 1 KiB and compressible static assets (async off-thread compression for >= 64 KiB)
 * - Bounded LRU pre-serialized + pre-compressed response cache keyed by `(cacheKey, etag, encoding)`
 * - In-memory immutable static asset cache (zero disk stat/read/re-compress on hot static hits)
 * - Cached `OSMAT_ALLOWED_HOSTS` parser with automatic invalidation on env mutation
 * Author: Tanner
 */
import { readFile, stat as fsStat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { brotliCompress, brotliCompressSync, constants as zlibConstants, gzip, gzipSync } from 'node:zlib';

export type NegotiatedEncoding = 'br' | 'gzip' | 'identity';

const COMPRESS_MIN_BYTES = 1024;
const ASYNC_COMPRESS_MIN_BYTES = 64 * 1024;
const MAX_CACHED_STATIC_BYTES = 4 * 1024 * 1024;
const MAX_STATIC_CACHE_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_JSON_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;
const NON_IMMUTABLE_STAT_TTL_MS = 2_000;
const NO_COMPRESS_HEADER = 'x-osmat-no-compress';

const COMPRESSIBLE_STATIC_EXTS = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map', '.xml', '.wasm',
]);

export function negotiateEncoding(req?: IncomingMessage): NegotiatedEncoding {
  if (!req) return 'identity';
  const raw = req.headers['accept-encoding'];
  if (typeof raw !== 'string' || !raw) return 'identity';
  let brQ = -1;
  let gzipQ = -1;
  let identityQ = -1;
  let starQ = -1;
  for (const part of raw.toLowerCase().split(',')) {
    const segs = part.trim().split(';');
    const token = segs[0]?.trim();
    if (!token) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const kv = segs[i]!.trim().split('=');
      if (kv[0]?.trim() === 'q' && kv[1] !== undefined) {
        const parsed = Number.parseFloat(kv[1].trim());
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (token === 'br') brQ = q;
    else if (token === 'gzip' || token === 'x-gzip') gzipQ = q;
    else if (token === 'identity') identityQ = q;
    else if (token === '*') starQ = q;
  }
  const effBr = brQ >= 0 ? brQ : Math.max(0, starQ);
  const effGzip = gzipQ >= 0 ? gzipQ : Math.max(0, starQ);
  const effId = identityQ >= 0 ? identityQ : (starQ >= 0 ? starQ : 1);
  if (effBr > 0 && effBr >= effGzip && (brQ >= 0 || effBr > effId || starQ > 0)) {
    if (identityQ < 0 || effBr >= identityQ) return 'br';
  }
  if (effGzip > 0 && (gzipQ >= 0 || effGzip > effId || starQ > 0)) {
    if (identityQ < 0 || effGzip >= identityQ) return 'gzip';
  }
  return 'identity';
}

function stripWeakTag(tag: string): string {
  const t = tag.trim();
  return t.startsWith('W/') || t.startsWith('w/') ? t.slice(2).trim() : t;
}

export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  if (trimmed === etag) return true;
  const target = stripWeakTag(etag);
  for (const part of trimmed.split(',')) {
    if (stripWeakTag(part) === target) return true;
  }
  return false;
}

function brotliOptions(rawLen: number, quality: number, binary = false) {
  return {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: binary ? zlibConstants.BROTLI_MODE_GENERIC : zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawLen,
    },
  };
}

export function compressBuffer(raw: Buffer, encoding: NegotiatedEncoding, quality = 2, binary = false): { body: Buffer; encoding: NegotiatedEncoding } {
  if (encoding === 'identity' || raw.length < COMPRESS_MIN_BYTES) {
    return { body: raw, encoding: 'identity' };
  }
  if (encoding === 'br') {
    const compressed = brotliCompressSync(raw, brotliOptions(raw.length, quality, binary));
    return compressed.length < raw.length ? { body: compressed, encoding: 'br' } : { body: raw, encoding: 'identity' };
  }
  const compressed = gzipSync(raw, { level: quality >= 4 ? 6 : 4 });
  return compressed.length < raw.length ? { body: compressed, encoding: 'gzip' } : { body: raw, encoding: 'identity' };
}

function compressBufferAsync(
  raw: Buffer,
  encoding: NegotiatedEncoding,
  quality: number,
  done: (out: { body: Buffer; encoding: NegotiatedEncoding }) => void,
  binary = false,
): void {
  if (encoding === 'identity' || raw.length < COMPRESS_MIN_BYTES) {
    done({ body: raw, encoding: 'identity' });
    return;
  }
  const cb = (err: Error | null, compressed?: Buffer) => {
    if (!err && compressed && compressed.length < raw.length) done({ body: compressed, encoding });
    else done({ body: raw, encoding: 'identity' });
  };
  if (encoding === 'br') brotliCompress(raw, brotliOptions(raw.length, quality, binary), cb);
  else gzip(raw, { level: quality >= 4 ? 6 : 4 }, cb);
}

function appendVaryAcceptEncoding(res: ServerResponse, extraHeaders?: Record<string, string>): Record<string, string> {
  const existing = String(extraHeaders?.Vary ?? extraHeaders?.vary ?? res.getHeader('Vary') ?? '');
  if (existing.toLowerCase().includes('accept-encoding')) {
    return extraHeaders ? { ...extraHeaders } : {};
  }
  const nextVary = existing ? `${existing}, Accept-Encoding` : 'Origin, Accept-Encoding';
  return { ...(extraHeaders ?? {}), Vary: nextVary };
}

function writePayload(
  res: ServerResponse,
  req: IncomingMessage | undefined,
  statusCode: number,
  headers: Record<string, string>,
  body: Buffer,
  encoding: NegotiatedEncoding,
): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  headers['Content-Length'] = String(body.length);
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  try {
    res.writeHead(statusCode, headers);
    if (req?.method === 'HEAD') res.end();
    else res.end(body);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

export function sendOptimizedJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = (res as ServerResponse & { req?: IncomingMessage }).req;
  let cleanExtra = extraHeaders;
  let skipCompress = false;
  if (extraHeaders) {
    const matchedKeys = Object.keys(extraHeaders).filter((k) => k.toLowerCase() === NO_COMPRESS_HEADER);
    if (matchedKeys.length > 0) {
      skipCompress = matchedKeys.some((k) => extraHeaders[k] === '1');
      cleanExtra = { ...extraHeaders };
      for (const k of matchedKeys) delete cleanExtra[k];
    }
  }
  const preferred: NegotiatedEncoding = skipCompress ? 'identity' : negotiateEncoding(req);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...(!skipCompress && raw.length >= COMPRESS_MIN_BYTES ? appendVaryAcceptEncoding(res, cleanExtra) : (cleanExtra ?? {})),
  };
  if (preferred !== 'identity' && raw.length >= ASYNC_COMPRESS_MIN_BYTES) {
    compressBufferAsync(raw, preferred, 2, ({ body, encoding }) => writePayload(res, req, statusCode, headers, body, encoding));
    return;
  }
  const { body, encoding } = compressBuffer(raw, preferred);
  writePayload(res, req, statusCode, headers, body, encoding);
}

interface CachedJsonEntry {
  etag: string;
  raw: Buffer;
  br?: Buffer;
  gzip?: Buffer;
  expiresAt: number;
}

function jsonEntryByteCost(entry: CachedJsonEntry): number {
  return entry.raw.length + (entry.br && entry.br !== entry.raw ? entry.br.length : 0) + (entry.gzip && entry.gzip !== entry.raw ? entry.gzip.length : 0);
}

/** Bounded LRU cache for hot read-only JSON endpoints (zero stringify + zero re-compress on cache hit). */
export class JsonResponseCache {
  private readonly map = new Map<string, CachedJsonEntry>();
  private totalBytes = 0;
  constructor(private readonly maxEntries = 32, private readonly maxTotalBytes = MAX_JSON_CACHE_TOTAL_BYTES) {}

  private evictIfNeeded(preserveKey?: string): void {
    while ((this.map.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) && this.map.size > 1) {
      let victim: [string, CachedJsonEntry] | undefined;
      for (const pair of this.map.entries()) {
        if (pair[0] !== preserveKey) { victim = pair; break; }
      }
      if (!victim) break;
      this.map.delete(victim[0]);
      this.totalBytes = Math.max(0, this.totalBytes - jsonEntryByteCost(victim[1]));
    }
  }

  send(
    req: IncomingMessage,
    res: ServerResponse,
    cacheKey: string,
    etag: string,
    buildPayload: () => unknown,
    options?: { cacheControl?: string; ttlMs?: number; extraHeaders?: Record<string, string> },
  ): void {
    const cacheControl = options?.cacheControl ?? 'no-cache';
    if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        ...appendVaryAcceptEncoding(res, options?.extraHeaders),
      });
      res.end();
      return;
    }

    const now = Date.now();
    let entry = this.map.get(cacheKey);
    if (!entry || entry.etag !== etag || (entry.expiresAt > 0 && entry.expiresAt <= now)) {
      const raw = Buffer.from(JSON.stringify(buildPayload()), 'utf8');
      if (entry) this.totalBytes = Math.max(0, this.totalBytes - jsonEntryByteCost(entry));
      entry = {
        etag,
        raw,
        expiresAt: options?.ttlMs ? now + options.ttlMs : 0,
      };
      this.map.delete(cacheKey);
      this.map.set(cacheKey, entry);
      this.totalBytes += raw.length;
      this.evictIfNeeded(cacheKey);
    } else {
      // Refresh LRU position on cache hit.
      this.map.delete(cacheKey);
      this.map.set(cacheKey, entry);
    }

    const preferred = negotiateEncoding(req);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      ETag: etag,
      'Cache-Control': cacheControl,
      ...appendVaryAcceptEncoding(res, options?.extraHeaders),
    };
    const sendEncoded = (buf: Buffer | undefined, enc: 'br' | 'gzip') => {
      if (buf) {
        writePayload(res, req, 200, headers, buf, buf === entry!.raw ? 'identity' : enc);
        return;
      }
      const finish = (out: { body: Buffer; encoding: NegotiatedEncoding }) => {
        const stored = out.encoding === enc ? out.body : entry!.raw;
        if (!entry![enc]) {
          entry![enc] = stored;
          if (stored !== entry!.raw && this.map.get(cacheKey) === entry) {
            this.totalBytes += stored.length;
            this.evictIfNeeded(cacheKey);
          }
        }
        writePayload(res, req, 200, headers, stored, stored === entry!.raw ? 'identity' : enc);
      };
      if (entry!.raw.length >= ASYNC_COMPRESS_MIN_BYTES) compressBufferAsync(entry!.raw, enc, 2, finish);
      else finish(compressBuffer(entry!.raw, enc));
    };
    if (preferred === 'br' && entry.raw.length >= COMPRESS_MIN_BYTES) return sendEncoded(entry.br, 'br');
    if (preferred === 'gzip' && entry.raw.length >= COMPRESS_MIN_BYTES) return sendEncoded(entry.gzip, 'gzip');
    writePayload(res, req, 200, headers, entry.raw, 'identity');
  }

  delete(cacheKey: string): void {
    const entry = this.map.get(cacheKey);
    if (!entry) return;
    this.map.delete(cacheKey);
    this.totalBytes = Math.max(0, this.totalBytes - jsonEntryByteCost(entry));
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

interface StaticCacheItem {
  filePath: string;
  size: number;
  mtimeMs: number;
  etag: string;
  mimeType: string;
  cacheControl: string;
  immutable: boolean;
  checkedAt: number;
  raw: Buffer;
  br?: Buffer;
  gzip?: Buffer;
  compressible: boolean;
}

function staticItemByteCost(item: StaticCacheItem): number {
  return (
    item.raw.length +
    (item.br && item.br !== item.raw ? item.br.length : 0) +
    (item.gzip && item.gzip !== item.raw ? item.gzip.length : 0)
  );
}

export class StaticAssetCache {
  private readonly cache = new Map<string, StaticCacheItem>();
  private readonly inFlight = new Map<string, Promise<StaticCacheItem | null>>();
  private totalBytes = 0;

  getTotalBytes(): number {
    return this.totalBytes;
  }

  private removeEntry(filePath: string): void {
    const existing = this.cache.get(filePath);
    if (!existing) return;
    this.cache.delete(filePath);
    this.totalBytes = Math.max(0, this.totalBytes - staticItemByteCost(existing));
  }

  private evictIfNeeded(incomingBytes: number, preserveKey?: string): void {
    while (this.totalBytes + incomingBytes > MAX_STATIC_CACHE_TOTAL_BYTES && this.cache.size > 0) {
      let victimKey: string | undefined;
      for (const k of this.cache.keys()) {
        if (k !== preserveKey) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === undefined) break;
      this.removeEntry(victimKey);
    }
  }

  async getOrLoad(
    filePath: string,
    mimeType: string,
    cacheControl: string,
    immutable: boolean,
  ): Promise<StaticCacheItem | null> {
    const now = Date.now();
    const existing = this.cache.get(filePath);
    if (existing && (existing.immutable || now - existing.checkedAt < NON_IMMUTABLE_STAT_TTL_MS)) {
      this.cache.delete(filePath);
      this.cache.set(filePath, existing);
      return existing;
    }

    const pending = this.inFlight.get(filePath);
    if (pending) return pending;

    const loadTask = this.loadAndUpdate(filePath, mimeType, cacheControl, immutable).finally(() => {
      if (this.inFlight.get(filePath) === loadTask) {
        this.inFlight.delete(filePath);
      }
    });
    this.inFlight.set(filePath, loadTask);
    return loadTask;
  }

  private async loadAndUpdate(
    filePath: string,
    mimeType: string,
    cacheControl: string,
    immutable: boolean,
  ): Promise<StaticCacheItem | null> {
    const now = Date.now();
    const existing = this.cache.get(filePath);
    const st = await fsStat(filePath).catch(() => null);
    if (!st || !st.isFile() || st.size > MAX_CACHED_STATIC_BYTES) {
      this.removeEntry(filePath);
      return null;
    }

    const mtime = Math.trunc(st.mtimeMs);
    if (existing && st.size === existing.size && mtime === existing.mtimeMs) {
      existing.checkedAt = now;
      this.cache.delete(filePath);
      this.cache.set(filePath, existing);
      return existing;
    }

    const raw = await readFile(filePath).catch(() => null);
    if (!raw) {
      this.removeEntry(filePath);
      return null;
    }

    const ext = extname(filePath).toLowerCase();
    const item: StaticCacheItem = {
      filePath,
      size: st.size,
      mtimeMs: mtime,
      etag: `W/"${st.size.toString(16)}-${mtime.toString(16)}"`,
      mimeType,
      cacheControl,
      immutable,
      checkedAt: now,
      raw,
      compressible: COMPRESSIBLE_STATIC_EXTS.has(ext) && raw.length >= COMPRESS_MIN_BYTES,
    };
    this.removeEntry(filePath);
    this.evictIfNeeded(raw.length);
    this.cache.set(filePath, item);
    this.totalBytes += raw.length;
    return item;
  }

  serveItem(req: IncomingMessage, res: ServerResponse, item: StaticCacheItem): void {
    if (ifNoneMatchMatches(req.headers['if-none-match'], item.etag)) {
      res.writeHead(304, {
        ETag: item.etag,
        'Cache-Control': item.cacheControl,
        ...appendVaryAcceptEncoding(res),
      });
      res.end();
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': item.mimeType,
      ETag: item.etag,
      'Cache-Control': item.cacheControl,
      ...appendVaryAcceptEncoding(res),
    };
    if (item.compressible) {
      const preferred = negotiateEncoding(req);
      const serveEnc = (enc: 'br' | 'gzip', quality: number) => {
        const cached = item[enc];
        if (cached) {
          writePayload(res, req, 200, headers, cached, cached === item.raw ? 'identity' : enc);
          return;
        }
        const finish = (out: { body: Buffer; encoding: NegotiatedEncoding }) => {
          const stored = out.encoding === enc ? out.body : item.raw;
          if (!item[enc]) {
            item[enc] = stored;
            if (stored !== item.raw && this.cache.get(item.filePath) === item) {
              this.evictIfNeeded(stored.length, item.filePath);
              this.totalBytes += stored.length;
            }
          }
          writePayload(res, req, 200, headers, stored, stored === item.raw ? 'identity' : enc);
        };
        const isBinary = item.mimeType === 'application/wasm';
        if (item.raw.length >= ASYNC_COMPRESS_MIN_BYTES) compressBufferAsync(item.raw, enc, quality, finish, isBinary);
        else finish(compressBuffer(item.raw, enc, quality, isBinary));
      };
      if (preferred === 'br') return serveEnc('br', 5);
      if (preferred === 'gzip') return serveEnc('gzip', 6);
    }
    writePayload(res, req, 200, headers, item.raw, 'identity');
  }
}

let cachedAllowedHostsRaw: string | undefined;
let cachedAllowedHostsSet = new Set<string>();
let cachedAllowedHostsList: string[] = [];

export function getParsedAllowedHosts(): { set: ReadonlySet<string>; list: readonly string[] } {
  const raw = process.env.OSMAT_ALLOWED_HOSTS?.trim() ?? '';
  if (raw !== cachedAllowedHostsRaw) {
    cachedAllowedHostsRaw = raw;
    const nextList: string[] = [];
    const nextSet = new Set<string>();
    if (raw) {
      for (const part of raw.split(',')) {
        const clean = part.trim().toLowerCase();
        if (clean && !nextSet.has(clean)) {
          nextSet.add(clean);
          nextList.push(clean);
        }
      }
    }
    cachedAllowedHostsSet = nextSet;
    cachedAllowedHostsList = nextList;
  }
  return { set: cachedAllowedHostsSet, list: cachedAllowedHostsList };
}
