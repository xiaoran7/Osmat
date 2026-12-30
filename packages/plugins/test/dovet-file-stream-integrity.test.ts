/**
 * Regression tests for DovetRelayClient.openFileStream / downloadFileBytes truncation integrity (`dovet-file-stream-integrity.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { DovetRelayClient, DovetRelayError } from '../src/dovet-client.js';

const TEST_CACHE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeStreamResponse(chunks: Uint8Array[], headers: Record<string, string>): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]!);
        return;
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers });
}

function makeArrayBufferOnlyResponse(bytes: Uint8Array, headers: Record<string, string>): Response {
  const hdrs = new Headers(headers);
  return {
    ok: true,
    status: 200,
    type: 'basic',
    headers: hdrs,
    body: null,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('DovetRelayClient file stream truncation integrity', () => {
  it('fails ReadableStream with 502 DOVET_STREAM_TRUNCATED when EOF arrives before Content-Length', async () => {
    const client = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array(10).fill(0x41)],
        { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000' },
      )) as typeof fetch,
    });

    await expect(client.downloadFileBytes(TEST_CACHE, 'truncated.bin')).rejects.toMatchObject({
      name: 'DovetRelayError',
      code: 'DOVET_STREAM_TRUNCATED',
      status: 502,
    } satisfies Partial<DovetRelayError>);
  });

  it('enforces truncation check when Content-Encoding is identity', async () => {
    const client = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array(4).fill(0x42)],
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '64',
          'Content-Encoding': 'identity',
        },
      )) as typeof fetch,
    });

    await expect(client.downloadFileBytes(TEST_CACHE, 'identity-trunc.bin')).rejects.toMatchObject({
      code: 'DOVET_STREAM_TRUNCATED',
      status: 502,
    });
  });

  it('fails arrayBuffer() fallback with 502 DOVET_STREAM_TRUNCATED when response body is absent and truncated', async () => {
    const client = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeArrayBufferOnlyResponse(
        new Uint8Array(12).fill(0x43),
        { 'Content-Type': 'application/octet-stream', 'Content-Length': '500' },
      )) as typeof fetch,
    });

    await expect(client.openFileStream(TEST_CACHE, 'fallback-trunc.bin')).rejects.toMatchObject({
      code: 'DOVET_STREAM_TRUNCATED',
      status: 502,
    });
  });

  it('succeeds on complete responses, chunked responses without Content-Length, Content-Encoding: gzip, and totalBytes > Content-Length', async () => {
    const completeBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const completeClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [completeBytes.subarray(0, 2), completeBytes.subarray(2)],
        { 'Content-Type': 'application/octet-stream', 'Content-Length': '6' },
      )) as typeof fetch,
    });
    const complete = await completeClient.downloadFileBytes(TEST_CACHE, 'complete.bin');
    expect(Array.from(complete.bytes)).toEqual([1, 2, 3, 4, 5, 6]);

    const chunkedClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array([7, 8, 9])],
        { 'Content-Type': 'application/octet-stream' },
      )) as typeof fetch,
    });
    const chunked = await chunkedClient.downloadFileBytes(TEST_CACHE, 'chunked.bin');
    expect(Array.from(chunked.bytes)).toEqual([7, 8, 9]);

    const gzipClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array(10).fill(0x55)],
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '50',
          'Content-Encoding': 'gzip',
        },
      )) as typeof fetch,
    });
    const gzipped = await gzipClient.downloadFileBytes(TEST_CACHE, 'gzipped.bin');
    expect(gzipped.bytes.byteLength).toBe(10);

    const gzipFallbackClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeArrayBufferOnlyResponse(
        new Uint8Array(10).fill(0x56),
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '50',
          'Content-Encoding': 'gzip',
        },
      )) as typeof fetch,
    });
    const gzipFallback = await gzipFallbackClient.downloadFileBytes(TEST_CACHE, 'gzip-fallback.bin');
    expect(gzipFallback.bytes.byteLength).toBe(10);

    const largerThanDeclaredClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array(24).fill(0x57)],
        { 'Content-Type': 'application/octet-stream', 'Content-Length': '10' },
      )) as typeof fetch,
    });
    const larger = await largerThanDeclaredClient.downloadFileBytes(TEST_CACHE, 'larger.bin');
    expect(larger.bytes.byteLength).toBe(24);
  });

  it('clears contentLength to null for streaming non-identity Content-Encoding while preserving DOVET_MAX_FILE_BYTES guard', async () => {
    const encodings = ['gzip', 'deflate', 'GZIP', 'gzip, br', 'identity, gzip'];
    for (const encoding of encodings) {
      const decoded = new Uint8Array(256).fill(0x61);
      const client = new DovetRelayClient({
        serverUrl: 'https://dovet.example.com',
        fetchImpl: (async () => makeStreamResponse(
          [decoded.subarray(0, 100), decoded.subarray(100)],
          {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': '42',
            'Content-Encoding': encoding,
          },
        )) as typeof fetch,
      });

      const opened = await client.openFileStream(TEST_CACHE, 'compressed.txt');
      expect(opened.contentLength).toBeNull();
      const received = new Uint8Array(await new Response(opened.stream).arrayBuffer());
      expect(received.byteLength).toBe(decoded.byteLength);
      expect(received).toEqual(decoded);
    }

    const oversizedWireClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [new Uint8Array(16).fill(0x62)],
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(256 * 1024 * 1024 + 1),
          'Content-Encoding': 'gzip',
        },
      )) as typeof fetch,
    });
    await expect(oversizedWireClient.openFileStream(TEST_CACHE, 'too-large.gz')).rejects.toMatchObject({
      code: 'DOVET_FILE_TOO_LARGE',
      status: 413,
    });
  });

  it('returns decoded bytes.byteLength on arrayBuffer() fallback for compressed responses and parsed Content-Length for identity/plain', async () => {
    const decoded = new Uint8Array(512).fill(0x63);
    const compressedFallbackClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeArrayBufferOnlyResponse(
        decoded,
        {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': '64',
          'Content-Encoding': 'gzip',
        },
      )) as typeof fetch,
    });
    const fallbackOpened = await compressedFallbackClient.openFileStream(TEST_CACHE, 'fallback-gzip.txt');
    expect(fallbackOpened.contentLength).toBe(decoded.byteLength);
    const fallbackBytes = new Uint8Array(await new Response(fallbackOpened.stream).arrayBuffer());
    expect(fallbackBytes).toEqual(decoded);

    const identityBytes = new Uint8Array(128).fill(0x64);
    const identityClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [identityBytes],
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(identityBytes.byteLength),
          'Content-Encoding': 'identity',
        },
      )) as typeof fetch,
    });
    const identityOpened = await identityClient.openFileStream(TEST_CACHE, 'identity.bin');
    expect(identityOpened.contentLength).toBe(identityBytes.byteLength);
    await identityOpened.stream.cancel();

    const plainBytes = new Uint8Array(96).fill(0x65);
    const plainClient = new DovetRelayClient({
      serverUrl: 'https://dovet.example.com',
      fetchImpl: (async () => makeStreamResponse(
        [plainBytes],
        {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(plainBytes.byteLength),
        },
      )) as typeof fetch,
    });
    const plainOpened = await plainClient.openFileStream(TEST_CACHE, 'plain.bin');
    expect(plainOpened.contentLength).toBe(plainBytes.byteLength);
    await plainOpened.stream.cancel();
  });
});
