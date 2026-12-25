import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopRecordReader, DesktopStream, enqueueDesktopInput } from '../src/lib/remoteDesktopStream';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';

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

describe('desktop stream records', () => {
  const first = wire(1, 7, 5_000_000_000, [1, 2, 3]);
  const second = wire(2, 8, 5_000_016_667, []);
  const bytes = new Uint8Array([...first, ...second]);

  it.each([1, 3, 4, 17, bytes.length])('reassembles records split every %i bytes', (size) => {
    const reader = new DesktopRecordReader();
    const records = [];
    for (let i = 0; i < bytes.length; i += size) records.push(...reader.push(bytes.slice(i, i + size)));
    expect(records.map(({ data, ...rest }) => ({ ...rest, data: [...data] }))).toEqual([
      { kind: 1, seq: 7, captureUs: 5_000_000_000, data: [1, 2, 3] },
      { kind: 2, seq: 8, captureUs: 5_000_016_667, data: [] },
    ]);
  });

  it('rejects impossible lengths instead of buffering forever', () => {
    expect(() => new DesktopRecordReader().push(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toThrow('invalid_stream_record');
  });
});

describe('desktop stream input queue', () => {
  it('merges adjacent moves and wheels without crossing a button event', () => {
    const queue: RunnerDesktopInputPayload[] = [];
    const inputs: RunnerDesktopInputPayload[] = [
      { kind: 'move', x: 0.1, y: 0.1 },
      { kind: 'move', x: 0.2, y: 0.2 },
      { kind: 'mousedown', x: 0.2, y: 0.2, button: 'left' },
      { kind: 'move', x: 0.3, y: 0.3 },
      { kind: 'mouseup', x: 0.3, y: 0.3, button: 'left' },
      { kind: 'wheel', x: 0.3, y: 0.3, delta_x: 0, delta_y: 120 },
      { kind: 'wheel', x: 0.4, y: 0.4, delta_x: 5, delta_y: -20 },
    ];
    for (const input of inputs) enqueueDesktopInput(queue, input);
    expect(queue).toEqual([
      inputs[1],
      inputs[2],
      inputs[3],
      inputs[4],
      { kind: 'wheel', x: 0.4, y: 0.4, delta_x: 5, delta_y: 100 },
    ]);
  });
});

describe('desktop stream control path', () => {
  afterEach(() => vi.unstubAllGlobals());

  const options = (signal: AbortSignal) => {
    const noop = () => undefined;
    return {
      runnerId: 'desk', signal, config: { hwnd: 7, max_width: 1280, fps: 60 }, getCanvas: () => null,
      onReady: noop, onReconnecting: noop, onStats: noop, onInputError: noop, onWindowLost: noop,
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

  /** Stays open until the connection is aborted. */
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

  it('reconnects when an ack is lost instead of leaving the picture frozen', async () => {
    const abort = new AbortController();
    const methods: string[] = [];
    stubBrowser((method, init) => {
      methods.push(method);
      if (method === 'POST') return new Response('{}', { status: 502 });
      if (methods.length === 1) return openStream(init, wire(2, 1, 1_000, [1]));
      abort.abort();
      throw new Error('aborted');
    });
    expect(await new DesktopStream(options(abort.signal)).run()).toEqual({ kind: 'aborted' });
    expect(methods).toEqual(['GET', 'POST', 'GET']);
  });

  it('applies a window switch made while the stream was opening and rejects input until then', async () => {
    const abort = new AbortController();
    const posts: unknown[] = [];
    let accepted: Promise<boolean> | undefined;
    stubBrowser((method, init) => {
      if (method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        abort.abort();
        return new Response('{}');
      }
      accepted = stream.sendInput({ kind: 'text', text: 'hi' });
      stream.updateConfig({ hwnd: 0 });
      return openStream(init);
    });
    const stream = new DesktopStream(options(abort.signal));
    await stream.run();
    expect(await accepted).toBe(false);
    expect(posts).toEqual([{ config: { hwnd: 0, max_width: 1280, fps: 60 } }]);
  });

  /** A connected stream whose records and control replies are driven by the test. */
  function liveStream() {
    const abort = new AbortController();
    const posts: Array<{ inputs?: RunnerDesktopInputPayload[] }> = [];
    const windows: number[] = [];
    const connections: ReadableStreamDefaultController<Uint8Array>[] = [];
    const held: Array<() => void> = [];
    const state = { holdPosts: false, status: 200 };
    stubBrowser((method, init) => {
      if (method === 'POST') {
        const body = JSON.parse(String(init.body)) as (typeof posts)[number] & { config?: { hwnd: number } };
        if (body.config) windows.push(body.config.hwnd);
        if (body.inputs) posts.push(body);
        const reply = new Response('{}', { status: body.inputs ? state.status : 200 });
        return (body.inputs ?? body.config) && state.holdPosts ? new Promise((resolve) => held.push(() => resolve(reply))) : reply;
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
      constructor(private readonly init: { output: (frame: unknown) => void }) {}
      configure() {}
      close() { this.state = 'closed'; }
      decode() { this.init.output({ displayWidth: 4, displayHeight: 2, close: () => undefined }); }
    });
    const errors: string[] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined }) } as unknown as HTMLCanvasElement;
    const stream = new DesktopStream({ ...options(abort.signal), getCanvas: () => canvas, onInputError: (code) => errors.push(code) });
    const done = stream.run();
    const meta = (value: object) => wire(0, 0, 0, [...new TextEncoder().encode(JSON.stringify(value))]);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    return {
      stream, posts, errors, windows, held, connections, state, settle,
      async open(index: number) {
        await vi.waitFor(() => expect(connections.length).toBe(index + 1), { timeout: 3_000 });
        connections[index]!.enqueue(meta({ type: 'stream', stream_id: `dst_${index}` }));
        await settle();
      },
      async picture(index: number, hwnd: number) {
        connections[index]!.enqueue(meta({ type: 'config', codec: 'avc1.4d402a', width: 4, height: 2, hwnd }));
        connections[index]!.enqueue(wire(1, 1, 1_000, [1]));
        await settle();
      },
      async answer(index: number, id: number, code: string | null) {
        connections[index]!.enqueue(meta({ type: 'input_result', id, code }));
        await settle();
      },
      async stop() {
        abort.abort();
        await done;
      },
    };
  }
  const click: RunnerDesktopInputPayload = { kind: 'click', x: 0.5, y: 0.5, button: 'left' };
  const release: RunnerDesktopInputPayload = { kind: 'mouseup', x: 0.5, y: 0.5, button: 'left' };

  it('refuses input until a new connection has painted its first picture', async () => {
    const live = liveStream();
    await live.open(0);
    expect(await live.stream.sendInput(click)).toBe(false);
    await live.picture(0, 7);
    expect(await live.stream.sendInput(click)).toBe(true);

    live.connections[0]!.close();
    await live.open(1);
    expect(await live.stream.sendInput(click)).toBe(false);
    expect(await live.stream.sendInput(release)).toBe(false);
    expect(live.posts).toHaveLength(1);
    await live.picture(1, 7);
    expect(await live.stream.sendInput(click)).toBe(true);
    await live.stop();
  });

  it('refuses input after a window switch until the new window is painted', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.stream.updateConfig({ hwnd: 0 });
    // A late picture of the previous window does not count.
    live.connections[0]!.enqueue(wire(1, 2, 2_000, [1]));
    await live.settle();
    expect(await live.stream.sendInput(click)).toBe(false);
    expect(await live.stream.sendInput(release)).toBe(true);
    await live.picture(0, 0);
    expect(await live.stream.sendInput(click)).toBe(true);
    await live.stop();
  });

  it('drops queued input on cancel but still releases the button', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.state.holdPosts = true;
    const first = live.stream.sendInput({ ...click, kind: 'mousedown' });
    const queued = live.stream.sendInput({ kind: 'text', text: 'late' });
    void live.stream.sendInput(release);
    live.stream.cancelInputs();
    expect(await queued).toBe(false);
    live.held[0]!();
    expect(await first).toBe(true);
    await live.settle();
    expect(live.posts.map((post) => post.inputs)).toEqual([[{ ...click, kind: 'mousedown' }], [release]]);
    await live.stop();
  });

  it('answers each queued input with the result of the batch that carried it', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.state.holdPosts = true;
    void live.stream.sendInput(click);
    const batch = Array.from({ length: 65 }, () => live.stream.sendInput(click));
    live.held[0]!();
    await live.settle();
    live.state.status = 400;
    live.held[1]!();
    await live.settle();
    live.held[2]!();
    expect(live.posts.map((post) => post.inputs?.length)).toEqual([1, 64, 1]);
    expect(await batch[0]).toBe(true);
    expect(await batch[64]).toBe(false);
    await live.stop();
  });

  it('reports text as delivered only once the runner typed it', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    const results: Array<boolean | undefined> = [undefined, undefined, undefined];
    ['typed', 'refused', 'cut off'].forEach((text, n) => {
      void live.stream.sendInput({ kind: 'text', text }).then((ok) => (results[n] = ok));
    });
    await live.settle();
    expect(live.posts.flatMap((post) => post.inputs)).toHaveLength(3);
    expect(results).toEqual([undefined, undefined, undefined]);
    await live.answer(0, 2, 'window_not_focused');
    await live.answer(0, 1, null);
    expect(results).toEqual([true, false, undefined]);
    expect(live.errors).toEqual(['window_not_focused']);

    live.connections[0]!.close();
    await live.settle();
    expect(results[2]).toBe(false);
    expect(live.errors).toEqual(['window_not_focused', 'input_unconfirmed']);
    await live.stop();
  });

  it('answers merged moves together', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.state.holdPosts = true;
    void live.stream.sendInput(click);
    const moves = [0.1, 0.2].map((x) => live.stream.sendInput({ kind: 'move', x, y: 0.5 }));
    live.stream.cancelInputs();
    expect(await Promise.all(moves)).toEqual([false, false]);
    await live.stop();
  });

  it('sends window switches one at a time and ends on the last choice', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.state.holdPosts = true;
    for (const hwnd of [8, 9, 10]) live.stream.updateConfig({ hwnd });
    expect(live.windows).toEqual([8]);
    live.held[0]!();
    await live.settle();
    expect(live.windows).toEqual([8, 10]);
    live.held[1]!();
    live.state.holdPosts = false;
    await live.picture(0, 8);
    expect(await live.stream.sendInput(click)).toBe(false);
    await live.picture(0, 10);
    expect(await live.stream.sendInput(click)).toBe(true);
    expect(live.windows).toEqual([8, 10]);
    await live.stop();
  });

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
