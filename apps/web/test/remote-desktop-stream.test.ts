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

  function stubBrowser(onFetch: (method: string, init: RequestInit) => Response): void {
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
    let accepted: boolean | undefined;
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
    expect(accepted).toBe(false);
    expect(posts).toEqual([{ config: { hwnd: 0, max_width: 1280, fps: 60 } }]);
  });
});
