import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopStream } from '../src/lib/remoteDesktopStream';

function wire(kind: number, seq: number, captureUs: number, data: number[]): Uint8Array {
  const out = new Uint8Array(4 + 13 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 13 + data.length);
  view.setUint8(4, kind);
  view.setUint32(5, seq);
  view.setBigUint64(9, BigInt(captureUs));
  out.set(data, 17);
  return out;
}

describe('desktop stream decoder fallback and lifecycle', () => {
  afterEach(() => vi.unstubAllGlobals());

  const options = (signal: AbortSignal) => {
    const noop = () => undefined;
    return {
      runnerId: 'desk',
      signal,
      config: { hwnd: 7, max_width: 1280, fps: 60 },
      getCanvas: () => null,
      onReady: noop,
      onReconnecting: noop,
      onStats: noop,
      onInputError: noop,
      onWindowLost: noop,
    };
  };

  function stubBrowser(onFetch: (method: string, init: RequestInit) => Response | Promise<Response>): void {
    const page = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal('window', { ...page, setTimeout, clearTimeout, location: new URL('http://localhost/') });
    vi.stubGlobal('document', { ...page, hidden: false });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('VideoDecoder', class {});
    vi.stubGlobal('EncodedVideoChunk', class {});
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => onFetch(init.method ?? 'GET', init));
  }

  function openStream(init: RequestInit, ...records: Uint8Array[]): Response {
    const meta = [...new TextEncoder().encode(JSON.stringify({ type: 'stream', stream_id: 'dst_1' }))];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        for (const bytes of [wire(0, 0, 0, meta), ...records]) controller.enqueue(bytes);
      },
    });
    return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
  }

  it.each(['construct', 'configure', 'decode'] as const)(
    'falls back immediately to JPEG when VideoDecoder throws synchronously on %s',
    async (phase) => {
      const abort = new AbortController();
      let fetchCount = 0;
      let decoderCloses = 0;
      const reconnecting: boolean[] = [];
      stubBrowser((_method, init) => {
        fetchCount += 1;
        const cfg = wire(
          0,
          0,
          0,
          [...new TextEncoder().encode(JSON.stringify({ type: 'config', codec: 'avc1.64002a', width: 1280, height: 720, hwnd: 7 }))],
        );
        return openStream(init, cfg, wire(1, 1, 1_000, [1, 2, 3]));
      });
      vi.stubGlobal('VideoDecoder', class {
        state = 'unconfigured';
        decodeQueueSize = 0;
        constructor() {
          if (phase === 'construct') throw new DOMException('Decoder init unsupported', 'NotSupportedError');
        }
        configure() {
          if (phase === 'configure') throw new DOMException('Unsupported H.264 profile', 'NotSupportedError');
          this.state = 'configured';
        }
        decode() {
          if (phase === 'decode') throw new DOMException('Unsupported chunk', 'DataError');
        }
        close() {
          decoderCloses += 1;
          this.state = 'closed';
        }
      });

      const outcome = await new DesktopStream({
        ...options(abort.signal),
        onReconnecting: (flag) => reconnecting.push(flag),
      }).run();

      expect(outcome).toEqual({ kind: 'unsupported', reason: 'h264_decoder_unavailable' });
      expect(fetchCount).toBe(1);
      expect(reconnecting).not.toContain(true);
      expect(decoderCloses).toBe(phase === 'construct' ? 0 : 1);
    },
  );

  it('releases pending VideoFrame and cancels requestAnimationFrame when tab becomes hidden', async () => {
    const abort = new AbortController();
    let hidden = false;
    const visListeners = new Set<() => void>();
    const cancelledHandles: number[] = [];
    let closedFrames = 0;
    const connections: ReadableStreamDefaultController<Uint8Array>[] = [];

    stubBrowser((method, init) => {
      if (method === 'POST') return new Response('{}');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          connections.push(controller);
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
    });
    vi.stubGlobal('document', {
      get hidden() { return hidden; },
      addEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') visListeners.add(listener);
      },
      removeEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') visListeners.delete(listener);
      },
    });
    vi.stubGlobal('requestAnimationFrame', () => 42);
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
      cancelledHandles.push(handle);
    });
    vi.stubGlobal('VideoDecoder', class {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(private readonly init: { output: (frame: unknown) => void }) {}
      configure() {}
      close() { this.state = 'closed'; }
      decode() {
        this.init.output({
          displayWidth: 1280,
          displayHeight: 720,
          close: () => { closedFrames += 1; },
        });
      }
    });

    const stream = new DesktopStream(options(abort.signal));
    const done = stream.run();
    const meta = (value: object) => wire(0, 0, 0, [...new TextEncoder().encode(JSON.stringify(value))]);

    await vi.waitFor(() => expect(connections.length).toBe(1), { timeout: 3_000 });
    connections[0]!.enqueue(meta({ type: 'stream', stream_id: 'dst_0' }));
    connections[0]!.enqueue(meta({ type: 'config', codec: 'avc1.4d402a', width: 1280, height: 720, hwnd: 7 }));
    connections[0]!.enqueue(wire(1, 1, 1_000, [1]));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(closedFrames).toBe(0);
    expect(cancelledHandles).toEqual([]);

    hidden = true;
    for (const listener of [...visListeners]) listener();

    await vi.waitFor(() => expect(closedFrames).toBe(1), { timeout: 3_000 });
    expect(cancelledHandles).toEqual([42]);

    hidden = false;
    for (const listener of [...visListeners]) listener();
    await vi.waitFor(() => expect(connections.length).toBe(2), { timeout: 3_000 });

    abort.abort();
    expect(await done).toEqual({ kind: 'aborted' });
    // paintHandle was reset to 0 on hidden disconnect, so no duplicate cancel for handle 42.
    expect(cancelledHandles).toEqual([42]);
  });

  it('closes the decoder before requesting a keyframe on decode queue overflow', async () => {
    const abort = new AbortController();
    const events: string[] = [];
    const connections: ReadableStreamDefaultController<Uint8Array>[] = [];
    let activeDecoder: { decodeQueueSize: number; state: string } | null = null;
    let decoderInstances = 0;

    stubBrowser((method, init) => {
      if (method === 'POST') {
        const body = JSON.parse(String(init.body)) as { keyframe?: boolean };
        if (body.keyframe) events.push('post_keyframe');
        return new Response('{}');
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          connections.push(controller);
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
    });
    vi.stubGlobal('requestAnimationFrame', (paint: () => void) => {
      queueMicrotask(paint);
      return 1;
    });
    vi.stubGlobal('VideoDecoder', class {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(private readonly init: { output: (frame: unknown) => void }) {
        decoderInstances += 1;
        activeDecoder = this;
      }
      configure() {}
      close() {
        this.state = 'closed';
        events.push('close_decoder');
      }
      decode() {
        this.init.output({ displayWidth: 4, displayHeight: 2, close: () => undefined });
      }
    });

    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined }) } as unknown as HTMLCanvasElement;
    const stream = new DesktopStream({ ...options(abort.signal), getCanvas: () => canvas });
    const done = stream.run();
    const meta = (value: object) => wire(0, 0, 0, [...new TextEncoder().encode(JSON.stringify(value))]);

    await vi.waitFor(() => expect(connections.length).toBe(1), { timeout: 3_000 });
    connections[0]!.enqueue(meta({ type: 'stream', stream_id: 'dst_0' }));
    connections[0]!.enqueue(meta({ type: 'config', codec: 'avc1.4d402a', width: 4, height: 2, hwnd: 7 }));
    connections[0]!.enqueue(wire(1, 1, 1_000, [1]));
    await vi.waitFor(() => expect(decoderInstances).toBe(1), { timeout: 3_000 });

    activeDecoder!.decodeQueueSize = 9;
    connections[0]!.enqueue(wire(2, 2, 2_000, [2]));
    await vi.waitFor(() => expect(events).toEqual(['close_decoder', 'post_keyframe']), { timeout: 3_000 });
    expect(activeDecoder!.state).toBe('closed');

    // Delta frames while awaiting a keyframe are dropped without recreating the decoder.
    connections[0]!.enqueue(wire(2, 3, 3_000, [3]));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(decoderInstances).toBe(1);

    // Next keyframe constructs a fresh decoder with an empty queue.
    connections[0]!.enqueue(wire(1, 4, 4_000, [4]));
    await vi.waitFor(() => expect(decoderInstances).toBe(2), { timeout: 3_000 });
    expect(activeDecoder!.decodeQueueSize).toBe(0);

    abort.abort();
    expect(await done).toEqual({ kind: 'aborted' });
  });
});
