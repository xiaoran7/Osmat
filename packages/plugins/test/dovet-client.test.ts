/**
 * Unit tests for Isomorphic Dovet Relay v2 Client & Dual Outbound Guardrails (`dovet-client.ts`).
 * Author: Tanner
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  DovetRelayClient,
  DovetRelayError,
  checkDovetSecurityFence,
  checkDovetSidecarNoise,
  decodeDovetHtml,
  normalizeDovetRoom,
  normalizeDovetServerUrl,
  sanitizeDovetFileName,
} from '../src/dovet-client.js';

describe('@osmat/plugins DovetRelayClient & guardrails', () => {
  it('enforces unbypassable security fence and opt-in sidecar noise guard', () => {
    expect(checkDovetSecurityFence('/repo/.env')).toContain('安全围栏');
    expect(checkDovetSecurityFence('/repo/.env.production')).toContain('安全围栏');
    expect(checkDovetSecurityFence('D:\\FileTransfer\\data\\config.json')).toContain('data/config.json');
    expect(checkDovetSecurityFence('/home/user/.ssh/id_ed25519')).toContain('安全围栏');
    expect(checkDovetSecurityFence('/repo/release/app.keystore')).toContain('安全围栏');
    expect(checkDovetSecurityFence('/repo/dist/Osmat-v2.5.2-arm64.apk')).toBeNull();

    expect(checkDovetSidecarNoise('SHA256SUMS.txt')).toContain('杂项');
    expect(checkDovetSidecarNoise('app-release.apk.sha256')).toContain('杂项');
    expect(checkDovetSidecarNoise('output-metadata.json')).toContain('杂项');
    expect(checkDovetSidecarNoise('bundle.js.map')).toContain('杂项');
    expect(checkDovetSidecarNoise('Osmat-v2.5.2-arm64.apk')).toBeNull();
    expect(checkDovetSidecarNoise('report-final.pdf')).toBeNull();
  });

  it('normalizes rooms, Windows reserved filenames, and HTML-escaped relay text', () => {
    expect(normalizeDovetRoom('Osmat')).toBe('osmat');
    expect(normalizeDovetRoom('default')).toBe('');
    expect(normalizeDovetRoom('_default')).toBe('');
    expect(() => normalizeDovetRoom('../bad room')).toThrow(DovetRelayError);

    expect(sanitizeDovetFileName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeDovetFileName('a/b/hello:world?.pdf')).toBe('hello_world_.pdf');
    expect(decodeDovetHtml('line1<br/>line2 &amp; &lt;ok&gt;')).toBe('line1\nline2 & <ok>');
  });

  it('probes relay v2, rejects redirects, and uploads chunked artifacts with metadata headers', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const uuid = '0123456789abcdef0123456789abcdef';

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method, headers });

      if (url.endsWith('/server')) {
        return new Response(JSON.stringify({ auth: true, protocolVersion: 2, capabilities: ['rooms', 'multi-room-ws'] }), { status: 200 });
      }
      if (url.endsWith('/rooms')) {
        if (headers.Authorization !== 'Bearer secret-code') return new Response('', { status: 403 });
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: '', count: 2 }, { room: 'osmat', count: 3 }] } }), { status: 200 });
      }
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        return new Response(JSON.stringify({ code: 200, result: { uuid } }), { status: 200 });
      }
      if (url.endsWith(`/upload/chunk/${uuid}`) && method === 'POST') {
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      if (url.includes(`/upload/finish/${uuid}`) && method === 'POST') {
        return new Response(JSON.stringify({ code: 200, result: { id: 42, room: 'osmat', name: 'demo.pdf', cache: uuid, size: 5 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const client = new DovetRelayClient({
      serverUrl: 'https://clip.example.com/',
      authCode: 'secret-code',
      fetchImpl: mockFetch,
    });

    const probed = await client.probe();
    expect(probed.ok).toBe(true);
    expect(probed.protocolVersion).toBe(2);
    expect(probed.roomsCount).toBe(2);

    // Unbypassable security fence even when allowSidecar=true
    await expect(
      client.uploadFileBytes({ fileName: '.env', bytes: new Uint8Array([1, 2]), allowSidecar: true }),
    ).rejects.toMatchObject({ code: 'DOVET_SENSITIVE_FILE_BLOCKED' });

    // Sidecar guard blocks SHA256SUMS unless allowSidecar=true
    await expect(
      client.uploadFileBytes({ fileName: 'SHA256SUMS.txt', bytes: new Uint8Array([1, 2]) }),
    ).rejects.toMatchObject({ code: 'DOVET_SIDECAR_BLOCKED' });

    // Valid final artifact succeeds with full chunked handshake + metadata
    const uploaded = await client.uploadFileBytes({
      fileName: 'demo.pdf',
      bytes: new TextEncoder().encode('hello'),
      room: 'osmat',
      meta: { summary: '最终报告' },
    });
    expect(uploaded.ok).toBe(true);
    expect(uploaded.fileMessageId).toBe(42);
    expect(uploaded.cache).toBe(uuid);
    const finishCall = calls.find((c) => c.url.includes(`/upload/finish/${uuid}`));
    expect(finishCall?.headers.Authorization).toBe('Bearer secret-code');
    expect(finishCall?.headers['X-Sender-Device']).toBe('osmat');
    expect(decodeURIComponent(finishCall?.headers['X-Sender-Name'] ?? '')).toBe('Osma');
    expect(decodeURIComponent(finishCall?.headers['X-Dovet-Meta'] ?? '')).toContain('最终报告');

    // Built-in rooms cannot be deleted
    await expect(client.removeChannel('osmat')).rejects.toMatchObject({ code: 'DOVET_BUILTIN_PROTECTED' });

    // Redirect must be blocked so auth headers never leak
    const redirectClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.com',
      authCode: 'secret-code',
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })) as typeof fetch,
    });
    const redirProbe = await redirectClient.probe();
    expect(redirProbe.ok).toBe(false);
    expect(redirProbe.error).toBe('DOVET_REDIRECT_BLOCKED');

    // Opaque redirect (status 0 under redirect: 'manual') must also classify as DOVET_REDIRECT_BLOCKED (HTTP 502)
    let opaqueBodyCancelled = false;
    const opaqueRedirectClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.com',
      authCode: 'secret-code',
      fetchImpl: (async () =>
        ({
          type: 'opaqueredirect',
          status: 0,
          ok: false,
          headers: new Headers(),
          body: {
            cancel: async () => {
              opaqueBodyCancelled = true;
            },
          },
        }) as unknown as Response) as typeof fetch,
    });
    await expect(opaqueRedirectClient.listRooms()).rejects.toMatchObject({
      code: 'DOVET_REDIRECT_BLOCKED',
      status: 502,
    });
    expect(opaqueBodyCancelled).toBe(true);
    const opaqueProbe = await opaqueRedirectClient.probe();
    expect(opaqueProbe.ok).toBe(false);
    expect(opaqueProbe.error).toBe('DOVET_REDIRECT_BLOCKED');
  });

  it('hardens security fence against NTFS ADS, trailing dots, *.env, plaintext public HTTP, surrogate truncation, and dual-path checks', async () => {
    expect(checkDovetSecurityFence('auth.json::$DATA')).not.toBeNull();
    expect(checkDovetSecurityFence('id_rsa.')).not.toBeNull();
    expect(checkDovetSecurityFence('config/prod.env')).not.toBeNull();
    expect(checkDovetSecurityFence('.aws/credentials')).not.toBeNull();
    expect(() => normalizeDovetServerUrl('http://public-relay.example.com')).toThrow(/https/);
    expect(normalizeDovetServerUrl('http://100.100.1.2:8080/')).toBe('http://100.100.1.2:8080');

    // Surrogate-pair boundary safety in sanitizeDovetFileName
    const emojiName = `${'a'.repeat(159)}🌼.apk`;
    const safe = sanitizeDovetFileName(emojiName);
    expect(() => encodeURIComponent(safe)).not.toThrow();

    // Dual check on both sourcePathForFence and fileName
    const client = new DovetRelayClient({
      serverUrl: 'https://relay.example.com',
      fetchImpl: async () => new Response('{"code":200}', { status: 200 }),
    });
    await expect(
      client.uploadFileBytes({
        fileName: 'prod.env',
        sourcePathForFence: 'docs/report.pdf',
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow(/安全围栏/);
  });

  it('retries idempotent GETs on transient 502/ECONNRESET, never retries POST/DELETE, surfaces err.cause, and catches non-JSON probe HTML', async () => {
    let roomAttempts = 0;
    let postAttempts = 0;
    const client = new DovetRelayClient({
      serverUrl: 'https://clip.example.com',
      authCode: 'secret-code',
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fetchImpl: (async (input, init) => {
        const u = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (u.endsWith('/rooms') && method === 'GET') {
          roomAttempts += 1;
          if (roomAttempts === 1) return new Response('Bad Gateway', { status: 502 });
          return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 1 }] } }), { status: 200 });
        }
        if (u.includes('/text') && method === 'POST') {
          postAttempts += 1;
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
          });
        }
        return new Response('<html>Cloudflare 502</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }) as typeof fetch,
    });

    const rooms = await client.listRooms();
    expect(rooms.length).toBe(1);
    expect(roomAttempts).toBe(2);

    // POST must NEVER retry and must surface ECONNRESET cause instead of opaque "fetch failed"
    await expect(client.sendText({ text: 'hello' })).rejects.toMatchObject({
      code: 'DOVET_UNREACHABLE',
      causeCode: 'ECONNRESET',
    });
    expect(postAttempts).toBe(1);

    // HTML 200 on /server must fail cleanly as DOVET_INVALID_JSON instead of raw SyntaxError
    const htmlProbe = await client.probe();
    expect(htmlProbe.ok).toBe(false);
    expect(htmlProbe.error).toBe('DOVET_INVALID_JSON');

    // Caller AbortSignal aborts downloadFileBytes immediately without retrying
    let dlAttempts = 0;
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('user_cancelled'));
    const abortClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.com',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: (async () => {
        dlAttempts += 1;
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });
    await expect(
      abortClient.downloadFileBytes('0123456789abcdef0123456789abcdef', 'a.bin', abortCtrl.signal),
    ).rejects.toBeInstanceOf(DovetRelayError);
    expect(dlAttempts).toBe(0);
  });

  it('forwards AbortSignal in sendText and uploadFileBytes and serializes meta.clientMessageId', async () => {
    const seenMeta: Array<Record<string, unknown>> = [];
    const seenUrls: string[] = [];
    const uuid = '0123456789abcdef0123456789abcdef';
    const abortCtrl = new AbortController();

    const client = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers['X-Dovet-Meta']) {
          seenMeta.push(JSON.parse(decodeURIComponent(headers['X-Dovet-Meta'])) as Record<string, unknown>);
        }
        if (url.includes('/text')) {
          return new Response(JSON.stringify({ code: 200, result: { id: 101, room: 'osmat' } }), { status: 200 });
        }
        if (url.endsWith('/upload/chunk')) {
          return new Response(JSON.stringify({ code: 200, result: { uuid } }), { status: 200 });
        }
        if (url.endsWith(`/upload/chunk/${uuid}`)) {
          abortCtrl.abort(new Error('client_disconnected'));
          return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }) as typeof fetch,
    });

    const sent = await client.sendText({
      text: 'idempotent hello',
      room: 'osmat',
      meta: { clientMessageId: 'cmid-1' },
    });
    expect(sent.textMessageId).toBe(101);
    expect(seenMeta[0]?.clientMessageId).toBe('cmid-1');

    // Aborted before sendText makes zero fetch calls
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled'));
    const callsBefore = seenUrls.length;
    await expect(
      client.sendText({ text: 'never sent', signal: preAborted.signal }),
    ).rejects.toBeInstanceOf(DovetRelayError);
    expect(seenUrls.length).toBe(callsBefore);

    // Aborting after first chunk stops subsequent chunks and finish call
    const multiChunkBytes = new Uint8Array(2 * 1024 * 1024 + 16);
    await expect(
      client.uploadFileBytes({
        fileName: 'big.bin',
        bytes: multiChunkBytes,
        room: 'osmat',
        meta: { clientMessageId: 'cmid-upload-1' },
        signal: abortCtrl.signal,
      }),
    ).rejects.toBeInstanceOf(DovetRelayError);
    expect(seenUrls.filter((u) => u.includes(`/upload/chunk/${uuid}`)).length).toBe(1);
    expect(seenUrls.some((u) => u.includes(`/upload/finish/${uuid}`))).toBe(false);
  });

  it('rejects HTTP 200 error envelopes and non-JSON responses on /upload/chunk without calling /upload/finish', async () => {
    const uuid = '0123456789abcdef0123456789abcdef';
    let finishCalls = 0;
    let chunkMode: 'code500' | 'nonJson' = 'code500';
    let chunkCalls = 0;

    const client = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      authCode: 'secret-code',
      fetchImpl: (async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.endsWith('/upload/chunk') && method === 'POST') {
          return new Response(JSON.stringify({ code: 200, result: { uuid } }), { status: 200 });
        }
        if (url.endsWith(`/upload/chunk/${uuid}`) && method === 'POST') {
          chunkCalls += 1;
          if (chunkMode === 'code500') {
            return new Response(JSON.stringify({ code: 500, msg: 'chunk write failed' }), { status: 200 });
          }
          return new Response('<html>gateway error</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        if (url.includes(`/upload/finish/${uuid}`) && method === 'POST') {
          finishCalls += 1;
          return new Response(JSON.stringify({ code: 200, result: { id: 99, name: 'bad.bin', cache: uuid } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }) as typeof fetch,
    });

    const multiChunk = new Uint8Array(2 * 1024 * 1024 + 64);
    await expect(
      client.uploadFileBytes({ fileName: 'bad.bin', bytes: multiChunk, room: 'osmat' }),
    ).rejects.toMatchObject({
      code: 'DOVET_RELAY_REJECTED',
      status: 500,
    });
    expect(chunkCalls).toBe(1);
    expect(finishCalls).toBe(0);

    chunkMode = 'nonJson';
    await expect(
      client.uploadFileBytes({ fileName: 'bad2.bin', bytes: new Uint8Array([1, 2, 3]), room: 'osmat' }),
    ).rejects.toMatchObject({
      code: 'DOVET_INVALID_JSON',
      status: 502,
    });
    expect(finishCalls).toBe(0);
  });

  it('openFileStream enforces 256 MiB cap, clears header timeout after headers, enforces idle-read timeout, and propagates aborts', async () => {
    const uuid = 'abcdef0123456789abcdef0123456789';

    // 1. Declared Content-Length > 256 MiB fails immediately with 413
    const declaredTooLargeClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async () =>
        new Response(new ReadableStream({ start(c) { c.close(); } }), {
          status: 200,
          headers: { 'Content-Length': String(256 * 1024 * 1024 + 1) },
        })) as typeof fetch,
    });
    await expect(declaredTooLargeClient.openFileStream(uuid, 'huge.bin')).rejects.toMatchObject({
      code: 'DOVET_FILE_TOO_LARGE',
      status: 413,
    });

    // 2. Chunked stream exceeding 256 MiB fails mid-stream with 413 and aborts upstream
    let overflowAborted = false;
    const oneMiB = new Uint8Array(1024 * 1024);
    const streamedTooLargeClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async (_input, init) => {
        init?.signal?.addEventListener('abort', () => { overflowAborted = true; }, { once: true });
        let emitted = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emitted >= 257) {
              controller.close();
              return;
            }
            emitted += 1;
            controller.enqueue(oneMiB);
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }) as typeof fetch,
    });
    const openedLarge = await streamedTooLargeClient.openFileStream(uuid, 'chunked-huge.bin');
    expect(openedLarge.contentLength).toBeNull();
    const largeReader = openedLarge.stream.getReader();
    await expect(
      (async () => {
        while (true) {
          const { done } = await largeReader.read();
          if (done) break;
        }
      })(),
    ).rejects.toMatchObject({
      code: 'DOVET_FILE_TOO_LARGE',
      status: 413,
    });
    expect(overflowAborted).toBe(true);

    // 3. Header timeout clears once headers arrive: body taking longer than headerTimeoutMs succeeds if chunks arrive within idleTimeoutMs
    const slowTrickleClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async () => {
        let count = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (count >= 4) {
              controller.close();
              return;
            }
            count += 1;
            await new Promise((r) => setTimeout(r, 25));
            controller.enqueue(new Uint8Array([count]));
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' } });
      }) as typeof fetch,
    });
    const trickle = await slowTrickleClient.openFileStream(uuid, 'trickle.bin', undefined, {
      headerTimeoutMs: 40,
      idleTimeoutMs: 200,
    });
    expect(trickle.contentLength).toBe(4);
    const trickleChunks: number[] = [];
    const trickleReader = trickle.stream.getReader();
    while (true) {
      const { done, value } = await trickleReader.read();
      if (done) break;
      if (value) trickleChunks.push(...value);
    }
    expect(trickleChunks).toEqual([1, 2, 3, 4]);

    // 4. Idle-read timeout aborts stalled stream and signals upstream
    let idleAborted = false;
    const stalledClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async (_input, init) => {
        init?.signal?.addEventListener('abort', () => { idleAborted = true; }, { once: true });
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array([1, 2, 3]));
              return;
            }
            return new Promise(() => { /* never resolves */ });
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });
    const stalled = await stalledClient.openFileStream(uuid, 'stalled.bin', undefined, { idleTimeoutMs: 45 });
    const stalledReader = stalled.stream.getReader();
    expect((await stalledReader.read()).value).toEqual(new Uint8Array([1, 2, 3]));
    await expect(stalledReader.read()).rejects.toMatchObject({
      code: 'DOVET_STREAM_IDLE_TIMEOUT',
      status: 504,
    });
    expect(idleAborted).toBe(true);

    // 5. Caller abort mid-stream rejects reader and propagates abort to upstream
    let midStreamAborted = false;
    const midAbortCtrl = new AbortController();
    const abortableClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async (_input, init) => {
        init?.signal?.addEventListener('abort', () => { midStreamAborted = true; }, { once: true });
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array([9, 8]));
              return;
            }
            return new Promise(() => { /* wait for abort */ });
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });
    const openedAbort = await abortableClient.openFileStream(uuid, 'abort.bin', midAbortCtrl.signal);
    const abortReader = openedAbort.stream.getReader();
    expect((await abortReader.read()).value).toEqual(new Uint8Array([9, 8]));
    const pendingRead = abortReader.read();
    midAbortCtrl.abort(new Error('client_closed'));
    await expect(pendingRead).rejects.toMatchObject({
      code: 'DOVET_ABORTED',
      status: 499,
      causeCode: 'ABORT_ERR',
      detail: 'client_closed',
    });
    expect(midStreamAborted).toBe(true);
  });

  it('classifies pre-header and mid-stream caller aborts as 499 DOVET_ABORTED with ABORT_ERR while keeping real timeouts as 502/504', async () => {
    const uuid = 'fedcba9876543210fedcba9876543210';

    const expectCallerAbortError = (err: unknown, expectedDetail?: string): void => {
      expect(err).toBeInstanceOf(DovetRelayError);
      const relayErr = err as DovetRelayError;
      expect(relayErr.code).toBe('DOVET_ABORTED');
      expect(relayErr.status).toBe(499);
      expect(relayErr.causeCode).toBe('ABORT_ERR');
      expect(relayErr.detail).toBeTruthy();
      expect(relayErr.detail).not.toMatch(/timed out|timeout/i);
      expect(relayErr.message).not.toMatch(/timed out|timeout/i);
      if (expectedDetail !== undefined) {
        expect(relayErr.detail).toBe(expectedDetail);
      }
    };

    const hangingFetch: typeof fetch = ((_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new DOMException('This operation was aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener(
          'abort',
          () => {
            reject(sig.reason ?? new DOMException('This operation was aborted', 'AbortError'));
          },
          { once: true },
        );
      })) as typeof fetch;

    const client = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fetchImpl: hangingFetch,
    });

    // 1. Pre-aborted signal with default abort() (no reason argument) on sendText
    const preDefault = new AbortController();
    preDefault.abort();
    await client.sendText({ text: 'cancelled', signal: preDefault.signal }).then(
      () => { throw new Error('expected sendText to reject'); },
      (err) => expectCallerAbortError(err),
    );

    // 2. Pre-aborted signal with custom reason on downloadFileBytes
    const preCustom = new AbortController();
    preCustom.abort(new Error('user_cancelled'));
    await client.downloadFileBytes(uuid, 'file.bin', preCustom.signal).then(
      () => { throw new Error('expected downloadFileBytes to reject'); },
      (err) => expectCallerAbortError(err, 'user_cancelled'),
    );

    // 3. In-flight pre-header abort with default abort() on sendText
    const inFlightText = new AbortController();
    const pendingText = client.sendText({ text: 'in-flight', signal: inFlightText.signal });
    inFlightText.abort();
    await pendingText.then(
      () => { throw new Error('expected in-flight sendText to reject'); },
      (err) => expectCallerAbortError(err),
    );

    // 4. In-flight pre-header abort with custom reason on openFileStream
    const inFlightStream = new AbortController();
    const pendingStream = client.openFileStream(uuid, 'pre-header.bin', inFlightStream.signal, {
      headerTimeoutMs: 5_000,
    });
    inFlightStream.abort('navigated_away');
    await pendingStream.then(
      () => { throw new Error('expected pre-header openFileStream to reject'); },
      (err) => expectCallerAbortError(err, 'navigated_away'),
    );

    // 5. Mid-stream abort with default abort() (no reason argument)
    const midDefault = new AbortController();
    const midStreamClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async () => {
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array([1, 2]));
              return;
            }
            return new Promise(() => { /* wait for abort */ });
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });
    const openedMid = await midStreamClient.openFileStream(uuid, 'mid.bin', midDefault.signal);
    const midReader = openedMid.stream.getReader();
    expect((await midReader.read()).value).toEqual(new Uint8Array([1, 2]));
    const pendingMidRead = midReader.read();
    midDefault.abort();
    await pendingMidRead.then(
      () => { throw new Error('expected mid-stream read to reject'); },
      (err) => expectCallerAbortError(err),
    );

    // 6. Race where reader.read() rejects with AbortError on caller abort before onCallerAbort fires
    const raceCtrl = new AbortController();
    const raceClient = new DovetRelayClient({
      serverUrl: 'https://clip.example.org',
      fetchImpl: (async () => {
        let rejectRead: ((err: unknown) => void) | null = null;
        raceCtrl.signal.addEventListener(
          'abort',
          () => {
            rejectRead?.(new DOMException('This operation was aborted', 'AbortError'));
          },
          { once: true },
        );
        const body = new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>((_resolve, reject) => {
              rejectRead = reject;
            });
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });
    const openedRace = await raceClient.openFileStream(uuid, 'race.bin', raceCtrl.signal);
    const raceReader = openedRace.stream.getReader();
    const pendingRaceRead = raceReader.read();
    raceCtrl.abort(new Error('race_cancelled'));
    await pendingRaceRead.then(
      () => { throw new Error('expected race read to reject'); },
      (err) => expectCallerAbortError(err, 'race_cancelled'),
    );

    // 7. Real pre-header timeout remains 502 DOVET_UNREACHABLE with FETCH_TIMEOUT
    await client.openFileStream(uuid, 'timeout.bin', undefined, { headerTimeoutMs: 30 }).then(
      () => { throw new Error('expected header timeout to reject'); },
      (err) => {
        expect(err).toBeInstanceOf(DovetRelayError);
        const relayErr = err as DovetRelayError;
        expect(relayErr.code).toBe('DOVET_UNREACHABLE');
        expect(relayErr.status).toBe(502);
        expect(relayErr.causeCode).toBe('FETCH_TIMEOUT');
        expect(relayErr.detail).toMatch(/timed out/i);
      },
    );

    // 8. Real mid-stream idle timeout remains 504 DOVET_STREAM_IDLE_TIMEOUT with ETIMEDOUT
    const idleOpened = await midStreamClient.openFileStream(uuid, 'idle.bin', undefined, { idleTimeoutMs: 35 });
    const idleReader = idleOpened.stream.getReader();
    expect((await idleReader.read()).value).toEqual(new Uint8Array([1, 2]));
    await idleReader.read().then(
      () => { throw new Error('expected idle timeout to reject'); },
      (err) => {
        expect(err).toBeInstanceOf(DovetRelayError);
        const relayErr = err as DovetRelayError;
        expect(relayErr.code).toBe('DOVET_STREAM_IDLE_TIMEOUT');
        expect(relayErr.status).toBe(504);
        expect(relayErr.causeCode).toBe('ETIMEDOUT');
      },
    );
  });

  it('classifies caller aborts during JSON body reading as 499 DOVET_ABORTED while keeping invalid JSON as 502', async () => {
    const uuid = '0123456789abcdef0123456789abcdef';
    const openResponses = new Set<ServerResponse>();
    let mode: 'init' | 'chunk' | 'finish' | 'bad-json' = 'init';
    let onPartialFlushed: (() => void) | null = null;

    const server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      req.resume();
      const sendPartialAndHold = (): void => {
        openResponses.add(res);
        res.on('close', () => openResponses.delete(res));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.write('{"code":200,"result":', () => onPartialFlushed?.());
      };

      if (path === '/text') {
        if (mode === 'bad-json') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end('{"code":200,"result":');
          return;
        }
        sendPartialAndHold();
        return;
      }
      if (path === '/upload/chunk') {
        if (mode === 'init') {
          sendPartialAndHold();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, result: { uuid } }));
        return;
      }
      if (path === `/upload/chunk/${uuid}`) {
        if (mode === 'chunk') {
          sendPartialAndHold();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, result: { ok: true } }));
        return;
      }
      if (path === `/upload/finish/${uuid}`) {
        if (mode === 'finish') {
          sendPartialAndHold();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('<html>not-json</html>');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const client = new DovetRelayClient({
      serverUrl: `http://127.0.0.1:${addr.port}`,
      maxRetries: 0,
      timeoutMs: 5_000,
    });

    try {
      const textCtrl = new AbortController();
      onPartialFlushed = () => setTimeout(() => textCtrl.abort(), 40);
      await expect(client.sendText({ text: 'hello', signal: textCtrl.signal })).rejects.toMatchObject({
        code: 'DOVET_ABORTED',
        status: 499,
        causeCode: 'ABORT_ERR',
      });
      expect(textCtrl.signal.aborted).toBe(true);

      for (const stage of ['init', 'chunk', 'finish'] as const) {
        mode = stage;
        const uploadCtrl = new AbortController();
        onPartialFlushed = () => setTimeout(() => uploadCtrl.abort(new Error(`cancel_${stage}`)), 20);
        await expect(
          client.uploadFileBytes({
            fileName: 'sample.bin',
            bytes: new Uint8Array([1, 2, 3, 4]),
            signal: uploadCtrl.signal,
          }),
        ).rejects.toMatchObject({
          code: 'DOVET_ABORTED',
          status: 499,
          causeCode: 'ABORT_ERR',
          detail: `cancel_${stage}`,
        });
        expect(uploadCtrl.signal.aborted).toBe(true);
      }

      mode = 'bad-json';
      onPartialFlushed = null;
      const intactCtrl = new AbortController();
      await expect(client.sendText({ text: 'bad-json', signal: intactCtrl.signal })).rejects.toMatchObject({
        code: 'DOVET_INVALID_JSON',
        status: 502,
      });
      await expect(
        client.uploadFileBytes({
          fileName: 'bad-finish.bin',
          bytes: new Uint8Array([5, 6]),
          signal: intactCtrl.signal,
        }),
      ).rejects.toMatchObject({
        code: 'DOVET_INVALID_JSON',
        status: 502,
      });
      expect(intactCtrl.signal.aborted).toBe(false);
    } finally {
      for (const res of openResponses) res.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
