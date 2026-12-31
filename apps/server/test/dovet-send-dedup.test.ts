/**
 * Regression tests for Dovet end-to-end send deduplication, inbox reconciliation,
 * ref-counted shared upload AbortSignal, and `dovet_deliver` agent tool idempotency (`dovet-send-dedup.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DovetRelayError } from '@osmat/plugins';
import { buildDovetAgentToolsRuntime } from '../src/dovet-agent-tools.js';
import {
  DovetSendDeduplicator,
  derivePartClientMessageId,
  DOVET_CLIENT_MSG_ID_MAX_LEN,
  normalizeClientMessageId,
} from '../src/dovet-send-dedup.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function sendRawUpload(params: {
  port: number;
  fileName: string;
  body: Buffer;
  clientMessageId?: string;
}): {
  promise: Promise<{ status: number; body: string }>;
  destroy: () => void;
} {
  let activeReq: ReturnType<typeof httpRequest> | null = null;
  const promise = new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: params.port,
        method: 'POST',
        path: '/v1/plugins/dovet/upload',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Dovet-Filename': encodeURIComponent(params.fileName),
          'X-Dovet-Room': 'osmat',
          ...(params.clientMessageId ? { 'X-Dovet-Idempotency-Key': params.clientMessageId } : {}),
          'Content-Length': String(params.body.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    activeReq = req;
    req.on('error', reject);
    req.write(params.body);
    req.end();
  });
  return {
    promise,
    destroy: () => activeReq?.destroy(),
  };
}

describe('@osmat/server Dovet send idempotency, shared upload abort ref-counting & agent deliver dedup', () => {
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

  it('derives deterministic <=128-char :text/:file part keys without truncation collisions', () => {
    expect(derivePartClientMessageId('short-id', ':text')).toBe('short-id:text');
    expect(derivePartClientMessageId('short-id', ':file')).toBe('short-id:file');

    const longA = `${'a'.repeat(127)}1`;
    const longB = `${'a'.repeat(127)}2`;
    const textA = derivePartClientMessageId(longA, ':text');
    const fileA = derivePartClientMessageId(longA, ':file');
    const fileB = derivePartClientMessageId(longB, ':file');

    expect(textA.length).toBeLessThanOrEqual(DOVET_CLIENT_MSG_ID_MAX_LEN);
    expect(fileA.length).toBeLessThanOrEqual(DOVET_CLIENT_MSG_ID_MAX_LEN);
    expect(textA.endsWith(':text')).toBe(true);
    expect(fileA.endsWith(':file')).toBe(true);
    expect(textA).not.toBe(fileA);
    expect(fileA).not.toBe(fileB);
    expect(derivePartClientMessageId(longA, ':file')).toBe(fileA);
    expect(normalizeClientMessageId(textA)).toBe(textA);
    expect(normalizeClientMessageId(fileA)).toBe(fileA);
  });

  it('deduplicates concurrent double-clicks, reconciles dropped receipts, and exposes CORS idempotency header', async () => {
    const dataDir = makeDir('osmat-dovet-dedup-data-');
    const wsDir = makeDir('osmat-dovet-dedup-ws-');
    const stored: Array<Record<string, unknown>> = [];
    let nextId = 50;
    let textPostCount = 0;
    let uploadFinishCount = 0;
    let dropNextText = false;
    let dropNextFinish = false;
    let delayTextMs = 0;
    const chunksByUuid = new Map<string, { name: string; size: number }>();

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const meta = headers['X-Dovet-Meta']
        ? (JSON.parse(decodeURIComponent(headers['X-Dovet-Meta'])) as Record<string, unknown>)
        : undefined;

      if (url.includes('/messages') && method === 'GET') {
        return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: stored, hasMore: false, total: stored.length } }), { status: 200 });
      }
      if (url.includes('/text') && method === 'POST') {
        textPostCount += 1;
        if (delayTextMs > 0) await new Promise((r) => setTimeout(r, delayTextMs));
        const id = nextId++;
        stored.push({ id, type: 'text', room: 'osmat', sender: 'osmat', senderName: 'Osma', text: String(init?.body ?? ''), time: 1765000200, meta });
        if (dropNextText) {
          dropNextText = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', url: `${url}/${id}` } }), { status: 200 });
      }
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        const upId = `dddddddddddddddddddddddddddd${String(nextId).padStart(4, '0')}`;
        chunksByUuid.set(upId, { name: String(init?.body ?? 'upload.bin'), size: 0 });
        return new Response(JSON.stringify({ code: 200, result: { uuid: upId } }), { status: 200 });
      }
      const chunkMatch = url.match(/\/upload\/chunk\/([0-9a-f]{32})$/i);
      if (chunkMatch && method === 'POST') {
        const rec = chunksByUuid.get(chunkMatch[1]!);
        if (rec && init?.body instanceof Uint8Array) rec.size += init.body.byteLength;
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      const finMatch = url.match(/\/upload\/finish\/([0-9a-f]{32})/i);
      if (finMatch && method === 'POST') {
        uploadFinishCount += 1;
        const upId = finMatch[1]!;
        const rec = chunksByUuid.get(upId);
        const id = nextId++;
        stored.push({ id, type: 'file', room: 'osmat', sender: 'osmat', senderName: 'Osma', name: rec?.name ?? 'upload.bin', size: rec?.size ?? 0, cache: upId, time: 1765000201, meta });
        if (dropNextFinish) {
          dropNextFinish = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', name: rec?.name ?? 'upload.bin', cache: upId, size: rec?.size ?? 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const cfgRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://relay-a.example.org', defaultRoom: 'osmat' }),
    });
    expect(cfgRes.headers.get('access-control-allow-headers')).toContain('X-Dovet-Idempotency-Key');

    // Concurrent double-click text send coalesces into 1 upstream POST
    delayTextMs = 30;
    const [r1, r2] = await Promise.all([
      fetch(`${url}/v1/plugins/dovet/text`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'key-double-1' },
        body: JSON.stringify({ text: 'hello once', room: 'osmat', clientMessageId: 'key-double-1' }),
      }),
      fetch(`${url}/v1/plugins/dovet/text`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'key-double-1' },
        body: JSON.stringify({ text: 'hello once', room: 'osmat', clientMessageId: 'key-double-1' }),
      }),
    ]);
    delayTextMs = 0;
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const j1 = (await r1.json()) as { textMessageId?: number };
    const j2 = (await r2.json()) as { textMessageId?: number };
    expect(j1.textMessageId).toBe(j2.textMessageId);
    expect(textPostCount).toBe(1);

    // Dropped upstream receipt on text reconciles via listMessages on retry
    dropNextText = true;
    const dropRes1 = await fetch(`${url}/v1/plugins/dovet/text`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'key-drop-text' },
      body: JSON.stringify({ text: 'reconciled text', room: 'osmat', clientMessageId: 'key-drop-text' }),
    });
    expect(dropRes1.status).toBe(502);
    expect(textPostCount).toBe(2);

    const dropRes2 = await fetch(`${url}/v1/plugins/dovet/text`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'key-drop-text' },
      body: JSON.stringify({ text: 'reconciled text', room: 'osmat', clientMessageId: 'key-drop-text' }),
    });
    expect(dropRes2.status).toBe(200);
    expect(textPostCount).toBe(2);

    // Dropped upstream receipt on file upload reconciles via listMessages on retry
    dropNextFinish = true;
    const up1 = await fetch(`${url}/v1/plugins/dovet/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Dovet-Filename': 'doc.txt',
        'X-Dovet-Room': 'osmat',
        'X-Dovet-Idempotency-Key': 'key-drop-file',
      },
      body: new TextEncoder().encode('file-payload'),
    });
    expect(up1.status).toBe(502);
    expect(uploadFinishCount).toBe(1);

    const up2 = await fetch(`${url}/v1/plugins/dovet/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Dovet-Filename': 'doc.txt',
        'X-Dovet-Room': 'osmat',
        'X-Dovet-Idempotency-Key': 'key-drop-file',
      },
      body: new TextEncoder().encode('file-payload'),
    });
    expect(up2.status).toBe(200);
    expect(uploadFinishCount).toBe(1);
  });

  it('ref-counts shared upload AbortSignal so disconnecting caller A never kills concurrent retry B, while all callers disconnecting aborts upstream', async () => {
    const dataDir = makeDir('osmat-dovet-abort-data-');
    const wsDir = makeDir('osmat-dovet-abort-ws-');
    let nextId = 80;
    let chunkPosts = 0;
    let finishPosts = 0;
    let upstreamAborts = 0;
    let chunkGateOpened: (() => void) | null = null;
    let waitForChunkGate: Promise<void> | null = null;
    let releaseChunk: (() => void) | null = null;
    let secondWaiterAttached: (() => void) | null = null;
    let waitForSecondWaiter: Promise<void> | null = null;

    const resetGate = () => {
      waitForChunkGate = new Promise<void>((res) => { chunkGateOpened = res; });
      waitForSecondWaiter = new Promise<void>((res) => { secondWaiterAttached = res; });
      releaseChunk = null;
    };

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        const upId = `eeeeeeeeeeeeeeeeeeeeeeeeeeee${String(nextId++).padStart(4, '0')}`;
        return new Response(JSON.stringify({ code: 200, result: { uuid: upId } }), { status: 200 });
      }
      if (/\/upload\/chunk\/[0-9a-f]{32}$/i.test(url) && method === 'POST') {
        chunkPosts += 1;
        if (chunkGateOpened) {
          const open = chunkGateOpened;
          chunkGateOpened = null;
          open();
          await new Promise<void>((resolveWait, rejectWait) => {
            if (init?.signal?.aborted) {
              upstreamAborts += 1;
              rejectWait(new Error('aborted'));
              return;
            }
            const onAbort = () => {
              upstreamAborts += 1;
              rejectWait(new Error('aborted'));
            };
            init?.signal?.addEventListener('abort', onAbort, { once: true });
            releaseChunk = () => {
              init?.signal?.removeEventListener('abort', onAbort);
              resolveWait();
            };
          });
        }
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      const finMatch = url.match(/\/upload\/finish\/([0-9a-f]{32})/i);
      if (finMatch && method === 'POST') {
        finishPosts += 1;
        return new Response(JSON.stringify({
          code: 200,
          result: { id: nextId++, room: 'osmat', name: 'shared.bin', cache: finMatch[1], size: 2097216 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: [] } }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url, port } = await srv.start(0, '127.0.0.1');
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://relay-abort.example.org', defaultRoom: 'osmat' }),
    });

    const payload = Buffer.alloc(2 * 1024 * 1024 + 64, 0x42);
    const origRun = DovetSendDeduplicator.prototype.run;
    let runCalls = 0;
    const runSpy = vi.spyOn(DovetSendDeduplicator.prototype, 'run').mockImplementation(function (this: DovetSendDeduplicator, ...args) {
      const p = origRun.apply(this, args);
      runCalls += 1;
      if (runCalls % 2 === 0 && secondWaiterAttached) {
        const done = secondWaiterAttached;
        secondWaiterAttached = null;
        done();
      }
      return p;
    });

    try {
      // Case 1: Caller A & Caller B share key "shared-upload-1". A disconnects mid-chunk -> upstream keeps running and B succeeds!
      resetGate();
      const reqA = sendRawUpload({ port, fileName: 'shared.bin', body: payload, clientMessageId: 'shared-upload-1' });
      await waitForChunkGate;

      const reqB = sendRawUpload({ port, fileName: 'shared.bin', body: payload, clientMessageId: 'shared-upload-1' });
      // Wait deterministically for reqB to finish sending its 2 MiB body and attach as second waiter on inFlight entry.
      await waitForSecondWaiter;

      reqA.destroy();
      await reqA.promise.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 30));
      expect(upstreamAborts).toBe(0);

      releaseChunk?.();
      const resB = await reqB.promise;
      expect(resB.status).toBe(200);
      const parsedB = JSON.parse(resB.body) as { ok?: boolean; fileMessageId?: number };
      expect(parsedB.ok).toBe(true);
      expect(typeof parsedB.fileMessageId).toBe('number');
      expect(finishPosts).toBe(1);
      expect(upstreamAborts).toBe(0);

      // Case 2: Both callers sharing "shared-upload-2" disconnect -> last waiter leaving aborts upstream immediately!
      const finishBeforeCase2 = finishPosts;
      const chunksBeforeCase2 = chunkPosts;
      resetGate();
      const reqC = sendRawUpload({ port, fileName: 'abort-all.bin', body: payload, clientMessageId: 'shared-upload-2' });
      await waitForChunkGate;
      const reqD = sendRawUpload({ port, fileName: 'abort-all.bin', body: payload, clientMessageId: 'shared-upload-2' });
      await waitForSecondWaiter;

      reqC.destroy();
      await reqC.promise.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 25));
      expect(upstreamAborts).toBe(0);

      reqD.destroy();
      await reqD.promise.catch(() => undefined);
      await vi.waitFor(() => {
        expect(upstreamAborts).toBe(1);
      }, { timeout: 3_000 });
      expect(chunkPosts).toBe(chunksBeforeCase2 + 1);
      expect(finishPosts).toBe(finishBeforeCase2);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('enforces dovet_deliver pre-validation, idempotent retries, inbox reconciliation, and 128-char clientMessageId parity', async () => {
    const dataDir = makeDir('osmat-dovet-agent-data-');
    const wsDir = makeDir('osmat-dovet-agent-ws-');
    writeFileSync(join(wsDir, 'valid.txt'), 'hello-workspace', 'utf8');
    writeFileSync(join(wsDir, 'SHA256SUMS.txt'), 'noise', 'utf8');

    const stored: Array<Record<string, unknown>> = [];
    let nextId = 200;
    let textPosts = 0;
    let finishPosts = 0;
    let failNextUploadInit = false;
    let dropNextFinish = false;
    const chunks = new Map<string, { name: string; size: number }>();

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const meta = headers['X-Dovet-Meta']
        ? (JSON.parse(decodeURIComponent(headers['X-Dovet-Meta'])) as Record<string, unknown>)
        : undefined;

      if (url.includes('/messages') && method === 'GET') {
        return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: stored, hasMore: false, total: stored.length } }), { status: 200 });
      }
      if (url.includes('/text') && method === 'POST') {
        textPosts += 1;
        const id = nextId++;
        stored.push({ id, type: 'text', room: 'osmat', sender: 'osmat', senderName: 'Osma', text: String(init?.body ?? ''), time: 1765000300, meta });
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', url: `${url}/${id}` } }), { status: 200 });
      }
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        if (failNextUploadInit) {
          failNextUploadInit = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        const upId = `ffffffffffffffffffffffffffff${String(nextId).padStart(4, '0')}`;
        chunks.set(upId, { name: String(init?.body ?? 'valid.txt'), size: 0 });
        return new Response(JSON.stringify({ code: 200, result: { uuid: upId } }), { status: 200 });
      }
      const chunkMatch = url.match(/\/upload\/chunk\/([0-9a-f]{32})$/i);
      if (chunkMatch && method === 'POST') {
        const rec = chunks.get(chunkMatch[1]!);
        if (rec && init?.body instanceof Uint8Array) rec.size += init.body.byteLength;
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      const finMatch = url.match(/\/upload\/finish\/([0-9a-f]{32})/i);
      if (finMatch && method === 'POST') {
        finishPosts += 1;
        const upId = finMatch[1]!;
        const rec = chunks.get(upId);
        const id = nextId++;
        stored.push({ id, type: 'file', room: 'osmat', sender: 'osmat', senderName: 'Osma', name: rec?.name ?? 'valid.txt', size: rec?.size ?? 15, cache: upId, time: 1765000301, meta });
        if (dropNextFinish) {
          dropNextFinish = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', name: rec?.name ?? 'valid.txt', cache: upId, size: rec?.size ?? 15 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://relay-agent.example.org', defaultRoom: 'osmat' }),
    });

    const agentRt = buildDovetAgentToolsRuntime({
      dovetPluginStore: srv.dovetPluginStore,
      workspaceRoot: wsDir,
      sessionId: 'sess-idempotent',
      fetchImpl: mockFetch,
    });
    expect(agentRt).not.toBeNull();

    // 1. Pre-validates workspace file BEFORE sending companion text
    const badFileRes = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'should not be sent', path: 'SHA256SUMS.txt', clientMessageId: 'agent-bad-1' },
    });
    expect(badFileRes?.ok).toBe(false);
    expect(textPosts).toBe(0);

    // 2. Same clientMessageId retried delivers text + file only ONCE
    const meeting = { role: 'reviewer', round: 3, replyTo: 42, summary: 'review' };
    const input = { ...meeting, text: 'valid note', path: 'valid.txt', clientMessageId: 'agent-good-1' };
    const first = await agentRt!.execute({ name: 'dovet_deliver', input });
    const repeat = await agentRt!.execute({ name: 'dovet_deliver', input });
    expect(first?.ok).toBe(true);
    expect(repeat?.ok).toBe(true);
    expect(textPosts).toBe(1);
    expect(finishPosts).toBe(1);
    expect(JSON.parse(first!.content)).toEqual(JSON.parse(repeat!.content));
    expect(stored[0]?.meta).toMatchObject({ ...meeting, source: 'osmat-agent', clientMessageId: 'agent-good-1:text' });
    expect(stored[1]?.meta).toMatchObject({ ...meeting, source: 'osmat', clientMessageId: 'agent-good-1:file' });

    // 3. Partial failure (text committed, file init 502) returns textMessageId and retry skips duplicate text
    failNextUploadInit = true;
    const partial = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'combo retry', path: 'valid.txt', clientMessageId: 'agent-partial-1' },
    });
    expect(partial?.ok).toBe(false);
    const partialBody = JSON.parse(partial!.content) as { textMessageId?: number };
    expect(typeof partialBody.textMessageId).toBe('number');
    expect(textPosts).toBe(2);
    expect(finishPosts).toBe(1);

    const recovered = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'combo retry', path: 'valid.txt', clientMessageId: 'agent-partial-1' },
    });
    expect(recovered?.ok).toBe(true);
    expect(textPosts).toBe(2);
    expect(finishPosts).toBe(2);
    expect((JSON.parse(recovered!.content) as { textMessageId?: number }).textMessageId).toBe(partialBody.textMessageId);

    // 4. Max-length (128-char) clientMessageId preserves :text/:file <=128 chars and reconciles dropped finish receipt
    const maxLenId = 'm'.repeat(128);
    dropNextFinish = true;
    const maxInput = { text: 'max len note', path: 'valid.txt', clientMessageId: maxLenId };
    const maxFirst = await agentRt!.execute({ name: 'dovet_deliver', input: maxInput });
    expect(maxFirst?.ok).toBe(false);
    expect(textPosts).toBe(3);
    expect(finishPosts).toBe(3);

    const maxRetry = await agentRt!.execute({ name: 'dovet_deliver', input: maxInput });
    expect(maxRetry?.ok).toBe(true);
    expect(textPosts).toBe(3);
    expect(finishPosts).toBe(3);

    const expectedTextKey = derivePartClientMessageId(maxLenId, ':text');
    const expectedFileKey = derivePartClientMessageId(maxLenId, ':file');
    expect(expectedTextKey.length).toBe(128);
    expect(expectedFileKey.length).toBe(128);
    expect(stored.some((m) => (m.meta as Record<string, unknown> | undefined)?.clientMessageId === expectedTextKey)).toBe(true);
    expect(stored.some((m) => (m.meta as Record<string, unknown> | undefined)?.clientMessageId === expectedFileKey)).toBe(true);

    const fileOnly = { ...meeting, path: 'valid.txt', clientMessageId: 'agent-file-only' };
    const sent = await agentRt!.execute({ name: 'dovet_deliver', input: fileOnly });
    expect(sent?.ok).toBe(true);
    expect(stored.at(-1)?.meta).toMatchObject({ ...meeting, source: 'osmat', clientMessageId: fileOnly.clientMessageId });
  });

  it('fails closed with DOVET_RECONCILE_FAILED when GET /messages returns 503 after dropped receipt, then recovers with 1 copy', async () => {
    const dataDir = makeDir('osmat-dovet-failclosed-data-');
    const wsDir = makeDir('osmat-dovet-failclosed-ws-');
    writeFileSync(join(wsDir, 'report.txt'), 'synthetic-payload', 'utf8');

    const stored: Array<Record<string, unknown>> = [];
    let nextId = 100;
    let textPosts = 0;
    let finishPosts = 0;
    let dropNextText = false;
    let dropNextFinish = false;
    let failMessagesStatus = 0;
    const chunks = new Map<string, { name: string; size: number }>();

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const meta = headers['X-Dovet-Meta']
        ? (JSON.parse(decodeURIComponent(headers['X-Dovet-Meta'])) as Record<string, unknown>)
        : undefined;

      if (url.includes('/messages') && method === 'GET') {
        if (failMessagesStatus > 0) {
          return new Response('Service Unavailable', { status: failMessagesStatus });
        }
        return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: stored, hasMore: false, total: stored.length } }), { status: 200 });
      }
      if (url.includes('/text') && method === 'POST') {
        textPosts += 1;
        const id = nextId++;
        stored.push({ id, type: 'text', room: 'osmat', sender: 'osmat', senderName: 'Osma', text: String(init?.body ?? ''), time: 1765000400, meta });
        if (dropNextText) {
          dropNextText = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', url: `${url}/${id}` } }), { status: 200 });
      }
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        const upId = `cccccccccccccccccccccccccccc${String(nextId).padStart(4, '0')}`;
        chunks.set(upId, { name: String(init?.body ?? 'report.txt'), size: 0 });
        return new Response(JSON.stringify({ code: 200, result: { uuid: upId } }), { status: 200 });
      }
      const chunkMatch = url.match(/\/upload\/chunk\/([0-9a-f]{32})$/i);
      if (chunkMatch && method === 'POST') {
        const rec = chunks.get(chunkMatch[1]!);
        if (rec && init?.body instanceof Uint8Array) rec.size += init.body.byteLength;
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      const finMatch = url.match(/\/upload\/finish\/([0-9a-f]{32})/i);
      if (finMatch && method === 'POST') {
        finishPosts += 1;
        const upId = finMatch[1]!;
        const rec = chunks.get(upId);
        const id = nextId++;
        stored.push({ id, type: 'file', room: 'osmat', sender: 'osmat', senderName: 'Osma', name: rec?.name ?? 'report.txt', size: rec?.size ?? 17, cache: upId, time: 1765000401, meta });
        if (dropNextFinish) {
          dropNextFinish = false;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', name: rec?.name ?? 'report.txt', cache: upId, size: rec?.size ?? 17 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://relay-fc.example.org', defaultRoom: 'osmat' }),
    });

    // 1. Text send: dropped receipt (502) -> retry during GET /messages 503 fails closed -> retry after recovery returns original ID
    dropNextText = true;
    const t1 = await fetch(`${url}/v1/plugins/dovet/text`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'fc-text-1' },
      body: JSON.stringify({ text: 'once-only', room: 'osmat', clientMessageId: 'fc-text-1' }),
    });
    expect(t1.status).toBe(502);
    expect(textPosts).toBe(1);
    const originalTextId = stored[0]!.id as number;

    failMessagesStatus = 503;
    const t2 = await fetch(`${url}/v1/plugins/dovet/text`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'fc-text-1' },
      body: JSON.stringify({ text: 'once-only', room: 'osmat', clientMessageId: 'fc-text-1' }),
    });
    expect(t2.status).toBe(503);
    const t2Body = (await t2.json()) as { ok?: boolean; code?: string };
    expect(t2Body.ok).toBe(false);
    expect(t2Body.code).toBe('DOVET_RECONCILE_FAILED');
    expect(textPosts).toBe(1);
    expect(stored.filter((m) => m.type === 'text')).toHaveLength(1);

    failMessagesStatus = 0;
    const t3 = await fetch(`${url}/v1/plugins/dovet/text`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Dovet-Idempotency-Key': 'fc-text-1' },
      body: JSON.stringify({ text: 'once-only', room: 'osmat', clientMessageId: 'fc-text-1' }),
    });
    expect(t3.status).toBe(200);
    const t3Body = (await t3.json()) as { ok?: boolean; textMessageId?: number };
    expect(t3Body.ok).toBe(true);
    expect(t3Body.textMessageId).toBe(originalTextId);
    expect(textPosts).toBe(1);
    expect(stored.filter((m) => m.type === 'text')).toHaveLength(1);

    // 2. File upload: dropped finish receipt (502) -> retry during GET /messages 503 fails closed -> retry after recovery returns original ID
    dropNextFinish = true;
    const u1 = await fetch(`${url}/v1/plugins/dovet/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Dovet-Filename': 'report.txt',
        'X-Dovet-Room': 'osmat',
        'X-Dovet-Idempotency-Key': 'fc-file-1',
      },
      body: new TextEncoder().encode('synthetic-payload'),
    });
    expect(u1.status).toBe(502);
    expect(finishPosts).toBe(1);
    const originalFileId = stored.find((m) => m.type === 'file')!.id as number;

    failMessagesStatus = 503;
    const u2 = await fetch(`${url}/v1/plugins/dovet/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Dovet-Filename': 'report.txt',
        'X-Dovet-Room': 'osmat',
        'X-Dovet-Idempotency-Key': 'fc-file-1',
      },
      body: new TextEncoder().encode('synthetic-payload'),
    });
    expect(u2.status).toBe(503);
    const u2Body = (await u2.json()) as { ok?: boolean; code?: string };
    expect(u2Body.ok).toBe(false);
    expect(u2Body.code).toBe('DOVET_RECONCILE_FAILED');
    expect(finishPosts).toBe(1);
    expect(stored.filter((m) => m.type === 'file')).toHaveLength(1);

    failMessagesStatus = 0;
    const u3 = await fetch(`${url}/v1/plugins/dovet/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Dovet-Filename': 'report.txt',
        'X-Dovet-Room': 'osmat',
        'X-Dovet-Idempotency-Key': 'fc-file-1',
      },
      body: new TextEncoder().encode('synthetic-payload'),
    });
    expect(u3.status).toBe(200);
    const u3Body = (await u3.json()) as { ok?: boolean; fileMessageId?: number };
    expect(u3Body.ok).toBe(true);
    expect(u3Body.fileMessageId).toBe(originalFileId);
    expect(finishPosts).toBe(1);
    expect(stored.filter((m) => m.type === 'file')).toHaveLength(1);

    // 3. Agent dovet_deliver preserves textMessageId when file reconciliation fails after text succeeds
    const agentRt = buildDovetAgentToolsRuntime({
      dovetPluginStore: srv.dovetPluginStore,
      workspaceRoot: wsDir,
      sessionId: 'sess-fc',
      fetchImpl: mockFetch,
    });
    dropNextFinish = true;
    const d1 = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'combo-note', path: 'report.txt', clientMessageId: 'fc-combo-1' },
    });
    expect(d1?.ok).toBe(false);
    const d1Body = JSON.parse(d1!.content) as { textMessageId?: number };
    expect(typeof d1Body.textMessageId).toBe('number');

    failMessagesStatus = 503;
    const d2 = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'combo-note', path: 'report.txt', clientMessageId: 'fc-combo-1' },
    });
    expect(d2?.ok).toBe(false);
    const d2Body = JSON.parse(d2!.content) as { code?: string; textMessageId?: number };
    expect(d2Body.code).toBe('DOVET_RECONCILE_FAILED');
    expect(d2Body.textMessageId).toBe(d1Body.textMessageId);
    expect(finishPosts).toBe(2);

    failMessagesStatus = 0;
    const d3 = await agentRt!.execute({
      name: 'dovet_deliver',
      input: { text: 'combo-note', path: 'report.txt', clientMessageId: 'fc-combo-1' },
    });
    expect(d3?.ok).toBe(true);
    expect(finishPosts).toBe(2);
    expect(JSON.parse(d3!.content).textMessageId).toBe(d1Body.textMessageId);
  });

  it('clears inFlight on reconcile hit, reconcile error, and abort, and runs fresh after TTL', async () => {
    let clock = 1_000;
    const dedup = new DovetSendDeduplicator({ ttlMs: 5_000, now: () => clock });
    const inFlightMap = (dedup as unknown as { inFlight: Map<string, unknown> }).inFlight;

    // 1. Reconcile hit cleans inFlight and post-TTL call runs fresh
    const hitKey = { serverUrl: 'https://r.example.org', room: 'osmat', operation: 'text' as const, clientMessageId: 'in-hit' };
    await expect(dedup.run(hitKey, async () => { throw new Error('dropped'); }, async () => null)).rejects.toThrow('dropped');
    expect(inFlightMap.size).toBe(0);

    const hitRes = await dedup.run(hitKey, async () => ({ id: 999 }), async () => ({ id: 101 }));
    expect(hitRes).toEqual({ id: 101 });
    expect(inFlightMap.size).toBe(0);

    clock += 6_000;
    let freshRuns = 0;
    const postTtl = await dedup.run(hitKey, async () => { freshRuns += 1; return { id: 202 }; }, async () => null);
    expect(postTtl).toEqual({ id: 202 });
    expect(freshRuns).toBe(1);
    expect(inFlightMap.size).toBe(0);

    // 2. Reconcile error (even with 401/429 status) cleans inFlight and keeps uncertain active for next retry
    const errKey = { serverUrl: 'https://r.example.org', room: 'osmat', operation: 'text' as const, clientMessageId: 'in-err' };
    await expect(dedup.run(errKey, async () => { throw new Error('dropped'); }, async () => null)).rejects.toThrow('dropped');
    let execCount = 0;
    await expect(
      dedup.run(
        errKey,
        async () => { execCount += 1; return { id: 999 }; },
        async () => { throw new DovetRelayError('DOVET_RECONCILE_FAILED', 'rate limited', 429); },
      ),
    ).rejects.toMatchObject({ code: 'DOVET_RECONCILE_FAILED', status: 429 });
    expect(inFlightMap.size).toBe(0);
    expect(execCount).toBe(0);

    const recovered = await dedup.run(
      errKey,
      async () => { execCount += 1; return { id: 999 }; },
      async () => ({ id: 303 }),
    );
    expect(recovered).toEqual({ id: 303 });
    expect(execCount).toBe(0);
    expect(inFlightMap.size).toBe(0);

    // 3. Abort during reconcile cleans inFlight and keeps uncertain active without invoking execute
    const abortKey = { serverUrl: 'https://r.example.org', room: 'osmat', operation: 'text' as const, clientMessageId: 'in-abort' };
    await expect(dedup.run(abortKey, async () => { throw new Error('dropped'); }, async () => null)).rejects.toThrow('dropped');
    const callerAbort = new AbortController();
    let releaseRec: (() => void) | null = null;
    const recStarted = new Promise<void>((resolve) => {
      releaseRec = resolve;
    });
    let abortExecCalls = 0;
    const p = dedup.run(
      abortKey,
      async () => { abortExecCalls += 1; return { id: 404 }; },
      async () => {
        await recStarted;
        return null;
      },
      { signal: callerAbort.signal },
    );
    await new Promise((r) => setTimeout(r, 10));
    callerAbort.abort(new Error('client_disconnected'));
    await expect(p).rejects.toThrow('client_disconnected');
    releaseRec?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(abortExecCalls).toBe(0);
    expect(inFlightMap.size).toBe(0);
  });
});
