/**
 * Streaming file-proxy integration tests for Built-in Dovet Relay v2 Plugin Routes (`dovet-plugin-file-stream.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server GET /v1/plugins/dovet/file/* streaming proxy', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('streams GET /v1/plugins/dovet/file/* immediately on upstream 200, enforces streaming backpressure on 32 MiB payload, forwards mid-stream aborts, and returns pre-header errors', async () => {
    const dataDir = makeDir('osmat-dovet-stream-data-');
    const wsDir = makeDir('osmat-dovet-stream-ws-');
    const gatedUuid = '33333333333333333333333333333333';
    const largeUuid = '44444444444444444444444444444444';
    const abortUuid = '55555555555555555555555555555555';
    const failUuid = '66666666666666666666666666666666';

    let releaseGatedSecondChunk!: () => void;
    const gatedSecondChunkReady = new Promise<void>((r) => { releaseGatedSecondChunk = r; });
    let upstreamFinished = false;
    let midStreamAborted = false;
    let resolveMidStreamAborted!: () => void;
    const midStreamAbortedReady = new Promise<void>((r) => { resolveMidStreamAborted = r; });

    const largeChunk = new Uint8Array(64 * 1024).fill(0x5a);
    const largeChunkCount = 512; // 32 MiB
    const largeTotalBytes = largeChunk.byteLength * largeChunkCount;
    let largePulledChunks = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes(`/file/${gatedUuid}`)) {
        const part1 = new TextEncoder().encode('FIRST-CHUNK-');
        const part2 = new TextEncoder().encode('SECOND-CHUNK');
        let stage = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (stage === 0) {
              stage = 1;
              controller.enqueue(part1);
              return;
            }
            if (stage === 1) {
              stage = 2;
              await gatedSecondChunkReady;
              controller.enqueue(part2);
              upstreamFinished = true;
              controller.close();
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': String(part1.byteLength + part2.byteLength),
          },
        });
      }
      if (u.includes(`/file/${largeUuid}`)) {
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (largePulledChunks >= largeChunkCount) {
              controller.close();
              return;
            }
            largePulledChunks += 1;
            if (largePulledChunks % 16 === 0) await new Promise((r) => setImmediate(r));
            controller.enqueue(largeChunk);
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(largeTotalBytes),
          },
        });
      }
      if (u.includes(`/file/${abortUuid}`)) {
        init?.signal?.addEventListener('abort', () => {
          midStreamAborted = true;
          resolveMidStreamAborted();
        }, { once: true });
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array(4096).fill(0x41));
              return;
            }
            return new Promise(() => { /* stay open until client aborts */ });
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (u.includes(`/file/${failUuid}`)) {
        return new Response('missing file', { status: 404 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-stream.example.com', authCode: 'tok-stream' }),
    });

    // 1. Headers flush immediately on upstream 200 BEFORE upstream body completes
    const gatedBody = await new Promise<string>((resolveBody, rejectBody) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${gatedUuid}/stream.txt` },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(upstreamFinished).toBe(false);
          expect(res.headers['x-content-type-options']).toBe('nosniff');
          expect(res.headers['content-security-policy']).toContain('sandbox');
          expect(res.headers['referrer-policy']).toBe('no-referrer');
          expect(res.headers['cache-control']).toBe('private, no-store');
          expect(res.headers['content-length']).toBe('24');
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => resolveBody(Buffer.concat(parts).toString('utf8')));
          res.on('error', rejectBody);
          releaseGatedSecondChunk();
        },
      );
      req.on('error', rejectBody);
      req.end();
    });
    expect(gatedBody).toBe('FIRST-CHUNK-SECOND-CHUNK');
    expect(upstreamFinished).toBe(true);

    // 2. Streaming 32 MiB payload applies backpressure when downstream pauses and delivers exact byte count on resume
    let receivedLargeBytes = 0;
    let pulledWhilePaused = 0;
    let stalledWhilePaused = false;
    await new Promise<void>((resolveLarge, rejectLarge) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${largeUuid}/big-32m.bin` },
        async (res) => {
          try {
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-length']).toBe(String(largeTotalBytes));
            expect(res.headers['content-disposition']).toContain('attachment');
            res.pause();
            let prevPulled = -1;
            let stableTicks = 0;
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 25));
              if (largePulledChunks === prevPulled) {
                stableTicks += 1;
                if (stableTicks >= 2) break;
              } else {
                prevPulled = largePulledChunks;
                stableTicks = 0;
              }
            }
            pulledWhilePaused = largePulledChunks;
            stalledWhilePaused = stableTicks >= 2;
            res.on('data', (chunk: Buffer) => { receivedLargeBytes += chunk.byteLength; });
            res.on('end', resolveLarge);
            res.on('error', rejectLarge);
            res.resume();
          } catch (err) {
            rejectLarge(err);
          }
        },
      );
      req.on('error', rejectLarge);
      req.end();
    });
    expect(stalledWhilePaused).toBe(true);
    expect(pulledWhilePaused).toBeGreaterThan(0);
    expect(pulledWhilePaused).toBeLessThan(largeChunkCount);
    expect(receivedLargeBytes).toBe(largeTotalBytes);
    expect(largePulledChunks).toBe(largeChunkCount);

    // 3. Client disconnect mid-stream (after headers are sent) aborts upstream fetch
    await new Promise<void>((resolveAbort) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${abortUuid}/hang.bin` },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.once('data', () => {
            req.destroy();
            resolveAbort();
          });
        },
      );
      req.on('error', () => { /* expected client destroy */ });
      req.end();
    });
    await midStreamAbortedReady;
    expect(midStreamAborted).toBe(true);

    // 4. Upstream error before headers returns structured JSON error
    const failRes = await fetch(`${url}/v1/plugins/dovet/file/${failUuid}/missing.bin`);
    expect(failRes.status).toBe(404);
    const failJson = (await failRes.json()) as { ok: boolean; code?: string };
    expect(failJson.ok).toBe(false);
    expect(failJson.code).toBe('DOVET_UPSTREAM_ERROR');
  });
});
