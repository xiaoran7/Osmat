/**
 * Unit tests for Isomorphic Dovet Relay v2 Client & Dual Outbound Guardrails (`dovet-client.ts`).
 * Author: Tanner
 */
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
});
