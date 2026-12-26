import { EventEmitter, getEventListeners } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { ProductStore } from '../src/product-store.js';

interface FakeRequest extends EventEmitter {
  headers: Record<string, string | undefined>;
  destroyed: boolean;
  complete: boolean;
}

interface FakeResponse extends EventEmitter {
  headersSent: boolean;
  writableEnded: boolean;
  statusCode: number;
  writtenChunks: Uint8Array[];
  socket: { setNoDelay: (noDelay: boolean) => void };
  writeHead: (statusCode: number, headers?: Record<string, string>) => FakeResponse;
  flushHeaders: () => void;
  write: (chunk: Uint8Array | string) => boolean;
  end: () => FakeResponse;
}

function createFakeReq(): FakeRequest {
  const req = new EventEmitter() as FakeRequest;
  req.headers = {};
  req.destroyed = false;
  req.complete = false;
  return req;
}

function createFakeRes(onWrite: (chunk: Uint8Array, writeIndex: number) => boolean): FakeResponse {
  const res = new EventEmitter() as FakeResponse;
  res.headersSent = false;
  res.writableEnded = false;
  res.statusCode = 200;
  res.writtenChunks = [];
  res.socket = { setNoDelay: () => undefined };
  res.writeHead = (statusCode: number) => {
    res.statusCode = statusCode;
    res.headersSent = true;
    return res;
  };
  res.flushHeaders = () => {
    res.headersSent = true;
  };
  res.write = (chunk: Uint8Array | string) => {
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    res.writtenChunks.push(bytes);
    return onWrite(bytes, res.writtenChunks.length);
  };
  res.end = () => {
    res.writableEnded = true;
    return res;
  };
  return res;
}

function createConfiguredStore(): ProductStore {
  const store = new ProductStore();
  store.updateSettings({
    agentHubBaseUrl: 'https://gateway.example.org',
    agentHubToken: 'fixture',
    agentHubCookie: '',
    agentHubCfClientId: '',
    agentHubCfClientSecret: '',
  });
  return store;
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<'settled' | 'timed_out'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => 'settled' as const),
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('AgentHubGatewayClient.proxySseStream backpressure abort handling', () => {
  it('settles promptly on req abort under backpressure, cancels upstream, ends res, and leaks no listeners', async () => {
    let upstreamCancelCount = 0;
    let capturedSignal: AbortSignal | undefined;
    let pausedWriteStarted!: () => void;
    const pausedWriteReady = new Promise<void>((resolve) => { pausedWriteStarted = resolve; });

    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      let chunkIndex = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunkIndex += 1;
          controller.enqueue(new Uint8Array([chunkIndex, 1, 2, 3]));
        },
        cancel() {
          upstreamCancelCount += 1;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    };

    const client = new AgentHubGatewayClient(createConfiguredStore(), fetchImpl);
    const req = createFakeReq();
    const res = createFakeRes((_chunk, writeIndex) => {
      if (writeIndex === 2) {
        pausedWriteStarted();
        return false;
      }
      return true;
    });

    const proxyPromise = client.proxySseStream(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      '',
      '/v3/remote/runners/desk/desktop/stream',
    );

    await pausedWriteReady;
    // Allow writeChunk to register backpressure listeners before emitting req abort.
    await new Promise((resolve) => setTimeout(resolve, 10));

    req.emit('aborted');

    const outcome = await settleWithin(proxyPromise, 400);
    expect(outcome).toBe('settled');
    expect(upstreamCancelCount).toBe(1);
    expect(res.writableEnded).toBe(true);
    expect(res.listenerCount('drain')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
    expect(req.listenerCount('aborted')).toBe(0);
    expect(req.listenerCount('close')).toBe(0);
    expect(capturedSignal?.aborted).toBe(true);
    expect(getEventListeners(capturedSignal!, 'abort')).toHaveLength(0);
  });

  it('settles promptly on req close (destroyed && !complete) under SSE backpressure', async () => {
    let upstreamCancelCount = 0;
    let capturedSignal: AbortSignal | undefined;
    let pausedWriteStarted!: () => void;
    const pausedWriteReady = new Promise<void>((resolve) => { pausedWriteStarted = resolve; });

    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      let chunkIndex = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunkIndex += 1;
          controller.enqueue(new TextEncoder().encode(`data: ${chunkIndex}\n\n`));
        },
        cancel() {
          upstreamCancelCount += 1;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const client = new AgentHubGatewayClient(createConfiguredStore(), fetchImpl);
    const req = createFakeReq();
    const res = createFakeRes(() => {
      pausedWriteStarted();
      return false;
    });

    const proxyPromise = client.proxySseStream(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      '?after=1',
    );

    await pausedWriteReady;
    await new Promise((resolve) => setTimeout(resolve, 10));

    req.destroyed = true;
    req.complete = false;
    req.emit('close');

    const outcome = await settleWithin(proxyPromise, 400);
    expect(outcome).toBe('settled');
    expect(upstreamCancelCount).toBe(1);
    expect(res.writableEnded).toBe(true);
    expect(res.listenerCount('drain')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
    expect(getEventListeners(capturedSignal!, 'abort')).toHaveLength(0);
  });

  it('removes abort listeners on normal drain across many backpressured chunks without leaking', async () => {
    const totalChunks = 50;
    let capturedSignal: AbortSignal | undefined;
    let maxAbortListenersDuringStream = 0;
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(`${warning.name}: ${warning.message}`);
    };
    process.on('warning', onWarning);

    try {
      const fetchImpl: typeof fetch = async (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= totalChunks) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(new Uint8Array([sent, 0xff]));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      };

      const client = new AgentHubGatewayClient(createConfiguredStore(), fetchImpl);
      const req = createFakeReq();
      const res = createFakeRes(() => {
        queueMicrotask(() => {
          if (capturedSignal) {
            const count = getEventListeners(capturedSignal, 'abort').length;
            if (count > maxAbortListenersDuringStream) {
              maxAbortListenersDuringStream = count;
            }
          }
          res.emit('drain');
        });
        return false;
      });

      await client.proxySseStream(
        req as unknown as IncomingMessage,
        res as unknown as ServerResponse,
        '',
        '/v3/remote/runners/desk/desktop/stream',
      );

      expect(res.writtenChunks).toHaveLength(totalChunks);
      expect(res.writableEnded).toBe(true);
      expect(maxAbortListenersDuringStream).toBeLessThanOrEqual(1);
      expect(res.listenerCount('drain')).toBe(0);
      expect(res.listenerCount('close')).toBe(0);
      expect(getEventListeners(capturedSignal!, 'abort')).toHaveLength(0);
      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('cancels upstream and cleans up all listeners when res closes under backpressure', async () => {
    let upstreamCancelCount = 0;
    let capturedSignal: AbortSignal | undefined;
    let pausedWriteStarted!: () => void;
    const pausedWriteReady = new Promise<void>((resolve) => { pausedWriteStarted = resolve; });

    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      let chunkIndex = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunkIndex += 1;
          controller.enqueue(new Uint8Array([chunkIndex, 9, 9]));
        },
        cancel() {
          upstreamCancelCount += 1;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    };

    const client = new AgentHubGatewayClient(createConfiguredStore(), fetchImpl);
    const req = createFakeReq();
    const res = createFakeRes(() => {
      pausedWriteStarted();
      return false;
    });

    const proxyPromise = client.proxySseStream(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      '',
      '/v3/remote/runners/desk/desktop/stream',
    );

    await pausedWriteReady;
    await new Promise((resolve) => setTimeout(resolve, 10));

    res.emit('close');

    const outcome = await settleWithin(proxyPromise, 400);
    expect(outcome).toBe('settled');
    expect(upstreamCancelCount).toBe(1);
    expect(res.writableEnded).toBe(true);
    expect(res.listenerCount('drain')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
    expect(req.listenerCount('aborted')).toBe(0);
    expect(req.listenerCount('close')).toBe(0);
    expect(getEventListeners(capturedSignal!, 'abort')).toHaveLength(0);
  });
});
