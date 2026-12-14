/**
 * Osmat HTTP Response Compression, ETag/304 Cache & In-Memory Static Asset Cache (`http-perf.ts`).
 * - Adaptive Brotli (quality 4, TEXT mode) & Gzip (level 6) for JSON >= 1 KiB and text static assets
 * - Bounded LRU pre-serialized + pre-compressed response cache keyed by `(cacheKey, etag, encoding)`
 * - In-memory immutable static asset cache (zero disk stat/read/re-compress on hot static hits)
 * - Cached `OSMAT_ALLOWED_HOSTS` parser with automatic invalidation on env mutation
 * Author: Tanner
 */
import { readFile, stat as fsStat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

export type NegotiatedEncoding = 'br' | 'gzip' | 'identity';

const COMPRESS_MIN_BYTES = 1024;
const MAX_CACHED_STATIC_BYTES = 4 * 1024 * 1024;
const MAX_STATIC_CACHE_TOTAL_BYTES = 24 * 1024 * 1024;
const NON_IMMUTABLE_STAT_TTL_MS = 2_000;

const COMPRESSIBLE_STATIC_EXTS = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map', '.xml',
]);

export function negotiateEncoding(req?: IncomingMessage): NegotiatedEncoding {
  if (!req) return 'identity';
  const raw = req.headers['accept-encoding'];
  if (typeof raw !== 'string' || !raw) return 'identity';
  const lower = raw.toLowerCase();
  if (lower.includes('br') && !lower.includes('br;q=0')) return 'br';
  if (lower.includes('gzip') && !lower.includes('gzip;q=0')) return 'gzip';
  return 'identity';
}

export function compressBuffer(raw: Buffer, encoding: NegotiatedEncoding, quality = 2): { body: Buffer; encoding: NegotiatedEncoding } {
  if (encoding === 'identity' || raw.length < COMPRESS_MIN_BYTES) {
    return { body: raw, encoding: 'identity' };
  }
  if (encoding === 'br') {
    const compressed = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
    return compressed.length < raw.length ? { body: compressed, encoding: 'br' } : { body: raw, encoding: 'identity' };
  }
  const compressed = gzipSync(raw, { level: quality >= 4 ? 6 : 4 });
  return compressed.length < raw.length ? { body: compressed, encoding: 'gzip' } : { body: raw, encoding: 'identity' };
}

function appendVaryAcceptEncoding(res: ServerResponse, extraHeaders?: Record<string, string>): Record<string, string> {
  const existing = String(extraHeaders?.Vary ?? extraHeaders?.vary ?? res.getHeader('Vary') ?? '');
  if (existing.toLowerCase().includes('accept-encoding')) {
    return extraHeaders ? { ...extraHeaders } : {};
  }
  const nextVary = existing ? `${existing}, Accept-Encoding` : 'Origin, Accept-Encoding';
  return { ...(extraHeaders ?? {}), Vary: nextVary };
}

export function sendOptimizedJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = (res as ServerResponse & { req?: IncomingMessage }).req;
  const preferred = negotiateEncoding(req);
  const { body, encoding } = compressBuffer(raw, preferred);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    ...(raw.length >= COMPRESS_MIN_BYTES ? appendVaryAcceptEncoding(res, extraHeaders) : (extraHeaders ?? {})),
  };
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  res.writeHead(statusCode, headers);
  if (req?.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

interface CachedJsonEntry {
  etag: string;
  raw: Buffer;
  br?: Buffer;
  gzip?: Buffer;
  expiresAt: number;
}

/** Bounded LRU cache for hot read-only JSON endpoints (zero stringify + zero re-compress on cache hit). */
export class JsonResponseCache {
  private readonly map = new Map<string, CachedJsonEntry>();
  constructor(private readonly maxEntries = 32) {}

  send(
    req: IncomingMessage,
    res: ServerResponse,
    cacheKey: string,
    etag: string,
    buildPayload: () => unknown,
    options?: { cacheControl?: string; ttlMs?: number; extraHeaders?: Record<string, string> },
  ): void {
    const cacheControl = options?.cacheControl ?? 'no-cache';
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === etag) {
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
      entry = {
        etag,
        raw,
        expiresAt: options?.ttlMs ? now + options.ttlMs : 0,
      };
      this.map.delete(cacheKey);
      this.map.set(cacheKey, entry);
      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
        else break;
      }
    }

    const preferred = negotiateEncoding(req);
    let body = entry.raw;
    let usedEncoding: NegotiatedEncoding = 'identity';
    if (preferred === 'br' && entry.raw.length >= COMPRESS_MIN_BYTES) {
      if (!entry.br) {
        const resBr = compressBuffer(entry.raw, 'br');
        entry.br = resBr.encoding === 'br' ? resBr.body : entry.raw;
      }
      if (entry.br !== entry.raw) {
        body = entry.br;
        usedEncoding = 'br';
      }
    } else if (preferred === 'gzip' && entry.raw.length >= COMPRESS_MIN_BYTES) {
      if (!entry.gzip) {
        const resGz = compressBuffer(entry.raw, 'gzip');
        entry.gzip = resGz.encoding === 'gzip' ? resGz.body : entry.raw;
      }
      if (entry.gzip !== entry.raw) {
        body = entry.gzip;
        usedEncoding = 'gzip';
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      ETag: etag,
      'Cache-Control': cacheControl,
      ...appendVaryAcceptEncoding(res, options?.extraHeaders),
    };
    if (usedEncoding !== 'identity') headers['Content-Encoding'] = usedEncoding;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  clear(): void {
    this.map.clear();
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
    if (req.headers['if-none-match'] === item.etag) {
      res.writeHead(304, {
        ETag: item.etag,
        'Cache-Control': item.cacheControl,
        ...appendVaryAcceptEncoding(res),
      });
      res.end();
      return;
    }

    let body = item.raw;
    let encoding: NegotiatedEncoding = 'identity';
    if (item.compressible) {
      const preferred = negotiateEncoding(req);
      if (preferred === 'br') {
        if (!item.br) {
          const brRes = compressBuffer(item.raw, 'br', 5);
          item.br = brRes.encoding === 'br' ? brRes.body : item.raw;
          if (item.br !== item.raw && this.cache.get(item.filePath) === item) {
            this.evictIfNeeded(item.br.length, item.filePath);
            this.totalBytes += item.br.length;
          }
        }
        if (item.br !== item.raw) {
          body = item.br;
          encoding = 'br';
        }
      } else if (preferred === 'gzip') {
        if (!item.gzip) {
          const gzRes = compressBuffer(item.raw, 'gzip', 6);
          item.gzip = gzRes.encoding === 'gzip' ? gzRes.body : item.raw;
          if (item.gzip !== item.raw && this.cache.get(item.filePath) === item) {
            this.evictIfNeeded(item.gzip.length, item.filePath);
            this.totalBytes += item.gzip.length;
          }
        }
        if (item.gzip !== item.raw) {
          body = item.gzip;
          encoding = 'gzip';
        }
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': item.mimeType,
      'Content-Length': String(body.length),
      ETag: item.etag,
      'Cache-Control': item.cacheControl,
      ...appendVaryAcceptEncoding(res),
    };
    if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else res.end(body);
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
