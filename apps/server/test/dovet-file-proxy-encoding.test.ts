/**
 * Integration tests for compressed upstream Dovet relay responses proxied via
 * GET /v1/plugins/dovet/file/:cache/:name (`dovet-file-proxy-encoding.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const GZIP_CACHE = '11111111111111111111111111111111';
const DEFLATE_CACHE = '22222222222222222222222222222222';
const IDENTITY_CACHE = '33333333333333333333333333333333';

const PAYLOAD_LINE = 'Osmat Dovet proxy compression integrity payload line.\n';
const PAYLOAD_BYTES = Buffer.from(
  PAYLOAD_LINE.repeat(311) + '0123456789abcdef0123456789abcdef'.slice(0, 16800 - 311 * PAYLOAD_LINE.length),
  'utf8',
);

function rawHttpGet(url: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('@osmat/server GET /v1/plugins/dovet/file compressed relay encoding', () => {
  const servers: OsmatServerHandle[] = [];
  const relays: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (relays.length > 0) {
      const relay = relays.pop()!;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('omits Content-Length and Content-Encoding for gzip/deflate relay payloads and streams all 16800 decoded bytes cleanly', async () => {
    expect(PAYLOAD_BYTES.byteLength).toBe(16800);
    const gzipWire = gzipSync(PAYLOAD_BYTES);
    const deflateWire = deflateSync(PAYLOAD_BYTES);
    expect(gzipWire.byteLength).toBeLessThan(PAYLOAD_BYTES.byteLength);
    expect(deflateWire.byteLength).toBeLessThan(PAYLOAD_BYTES.byteLength);

    const relay = createServer((req, res) => {
      const reqUrl = req.url ?? '';
      if (reqUrl.startsWith(`/file/${GZIP_CACHE}/`)) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': String(gzipWire.byteLength),
        });
        res.end(gzipWire);
        return;
      }
      if (reqUrl.startsWith(`/file/${DEFLATE_CACHE}/`)) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'deflate',
          'Content-Length': String(deflateWire.byteLength),
        });
        res.end(deflateWire);
        return;
      }
      if (reqUrl.startsWith(`/file/${IDENTITY_CACHE}/`)) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'identity',
          'Content-Length': String(PAYLOAD_BYTES.byteLength),
        });
        res.end(PAYLOAD_BYTES);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    relays.push(relay);
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const relayPort = (relay.address() as AddressInfo).port;
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const srv = createOsmatServer({
      port: 0,
      dataDir: makeDir('osmat-dovet-enc-data-'),
      workspaceDir: makeDir('osmat-dovet-enc-ws-'),
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const patchRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, serverUrl: relayUrl }),
    });
    expect(patchRes.status).toBe(200);

    for (const { cache, name } of [
      { cache: GZIP_CACHE, name: 'payload-gzip.txt' },
      { cache: DEFLATE_CACHE, name: 'payload-deflate.txt' },
    ]) {
      const proxyUrl = `${url}/v1/plugins/dovet/file/${cache}/${name}?download=1`;

      const fetchRes = await fetch(proxyUrl);
      expect(fetchRes.status).toBe(200);
      expect(fetchRes.headers.get('content-length')).toBeNull();
      expect(fetchRes.headers.get('content-encoding')).toBeNull();
      const fetchedBytes = Buffer.from(await fetchRes.arrayBuffer());
      expect(fetchedBytes.byteLength).toBe(PAYLOAD_BYTES.byteLength);
      expect(fetchedBytes.equals(PAYLOAD_BYTES)).toBe(true);

      const rawRes = await rawHttpGet(proxyUrl);
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers['content-length']).toBeUndefined();
      expect(rawRes.headers['content-encoding']).toBeUndefined();
      expect(rawRes.body.byteLength).toBe(PAYLOAD_BYTES.byteLength);
      expect(rawRes.body.equals(PAYLOAD_BYTES)).toBe(true);
    }

    const identityUrl = `${url}/v1/plugins/dovet/file/${IDENTITY_CACHE}/payload-identity.txt?download=1`;
    const identityFetch = await fetch(identityUrl);
    expect(identityFetch.status).toBe(200);
    expect(identityFetch.headers.get('content-length')).toBe(String(PAYLOAD_BYTES.byteLength));
    expect(identityFetch.headers.get('content-encoding')).toBeNull();
    const identityFetchBytes = Buffer.from(await identityFetch.arrayBuffer());
    expect(identityFetchBytes.equals(PAYLOAD_BYTES)).toBe(true);

    const identityRaw = await rawHttpGet(identityUrl);
    expect(identityRaw.status).toBe(200);
    expect(identityRaw.headers['content-length']).toBe(String(PAYLOAD_BYTES.byteLength));
    expect(identityRaw.headers['content-encoding']).toBeUndefined();
    expect(identityRaw.body.equals(PAYLOAD_BYTES)).toBe(true);
  });
});
