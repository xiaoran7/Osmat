/**
 * Pushed desktop video client (`GET /v3/remote/runners/:id/desktop/stream`).
 * - Reads length-prefixed H.264 records from one long response and decodes them with WebCodecs.
 * - Always paints the newest picture; a late decoder drops to the next keyframe instead of lagging.
 * - Reconnects on its own, keeping the last picture on screen.
 * Author: Tanner
 */
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import type { RunnerDesktopInputPayload } from './remoteDesktopClient';

const RECORD_HEADER_BYTES = 13;
const RECORD_META = 0;
const RECORD_KEY = 1;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 20_000;
/** The gateway pings every 5s, so a longer silence means the path is dead. */
const SILENCE_TIMEOUT_MS = 12_000;
const ACK_INTERVAL_MS = 50;
const STATS_INTERVAL_MS = 500;
const MAX_DECODE_QUEUE = 8;
const MAX_FAILED_OPENS = 6;
/** Once a picture was shown, an outage of about a minute is worth waiting out. */
const MAX_FAILED_REOPENS = 20;
const MAX_DECODER_ERRORS = 3;
const MAX_MEDIA_TIMEOUTS = 2;
const RECONNECT_STEPS_MS = [150, 400, 1_000, 2_000, 4_000] as const;

/** Codes that mean "this path cannot stream", so the per-frame JPEG path is used. */
const UNSUPPORTED_CODES = new Set([
  'desktop_stream_unsupported',
  'h264_decoder_unavailable',
  'h264_encoder_unavailable',
  'media_foundation_unavailable',
  'unsupported_host_rpc_action',
  'unsupported_platform',
]);
const WINDOW_LOST_CODES = new Set(['window_not_found', 'window_protected']);

export interface DesktopStreamConfig {
  hwnd: number;
  max_width: number;
  fps: number;
}

export interface DesktopStreamRecord {
  kind: number;
  seq: number;
  captureUs: number;
  data: Uint8Array<ArrayBuffer>;
}

/** Reassembles records from arbitrarily split network chunks. */
export class DesktopRecordReader {
  private chunks: Uint8Array[] = [];
  private buffered = 0;

  push(chunk: Uint8Array): DesktopStreamRecord[] {
    this.chunks.push(chunk);
    this.buffered += chunk.byteLength;
    const records: DesktopStreamRecord[] = [];
    while (this.buffered >= 4) {
      const head = this.peek(4);
      const length = new DataView(head.buffer, head.byteOffset).getUint32(0);
      if (length < RECORD_HEADER_BYTES || length > MAX_RECORD_BYTES) throw new Error('invalid_stream_record');
      if (this.buffered < 4 + length) break;
      const bytes = this.peek(4 + length);
      const view = new DataView(bytes.buffer, bytes.byteOffset + 4, length);
      records.push({
        kind: view.getUint8(0),
        seq: view.getUint32(1),
        captureUs: Number(view.getBigUint64(5)),
        data: bytes.slice(4 + RECORD_HEADER_BYTES, 4 + length),
      });
      const rest = this.chunks[0]!.subarray(4 + length);
      this.buffered -= 4 + length;
      this.chunks[0] = rest;
      if (rest.byteLength === 0) this.chunks.shift();
    }
    return records;
  }

  /** Merges chunks only once enough bytes arrived, so large frames stay linear. */
  private peek(length: number): Uint8Array<ArrayBuffer> {
    if (this.chunks[0]!.byteLength < length) {
      const merged = new Uint8Array(this.buffered);
      let offset = 0;
      for (const chunk of this.chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      this.chunks = [merged];
    }
    return this.chunks[0]! as Uint8Array<ArrayBuffer>;
  }
}

/** Appends an input, letting a newer pointer position replace an unsent one. */
export function enqueueDesktopInput(queue: RunnerDesktopInputPayload[], input: RunnerDesktopInputPayload): void {
  const last = queue[queue.length - 1];
  if (last && last.hwnd === input.hwnd) {
    if (last.kind === 'move' && input.kind === 'move') {
      queue[queue.length - 1] = input;
      return;
    }
    if (last.kind === 'wheel' && input.kind === 'wheel') {
      queue[queue.length - 1] = {
        ...input,
        delta_x: (last.delta_x ?? 0) + (input.delta_x ?? 0),
        delta_y: (last.delta_y ?? 0) + (input.delta_y ?? 0),
      };
      return;
    }
  }
  queue.push(input);
}

export interface DesktopStreamOptions {
  runnerId: string;
  signal: AbortSignal;
  config: DesktopStreamConfig;
  getCanvas: () => HTMLCanvasElement | null;
  /** The first picture of the session is decoded and ready to show. */
  onReady: () => void;
  onReconnecting: (reconnecting: boolean) => void;
  onStats: (stats: { fps: number; rttMs: number }) => void;
  onInputError: (code: string) => void;
  onWindowLost: () => void;
}

export type DesktopStreamCallbacks = Pick<
  DesktopStreamOptions,
  'onReady' | 'onReconnecting' | 'onStats' | 'onInputError' | 'onWindowLost'
>;

export function guardDesktopStreamCallbacks(
  isActive: () => boolean,
  callbacks: DesktopStreamCallbacks,
): DesktopStreamCallbacks {
  return {
    onReady: () => { if (isActive()) callbacks.onReady(); },
    onReconnecting: (reconnecting) => { if (isActive()) callbacks.onReconnecting(reconnecting); },
    onStats: (stats) => { if (isActive()) callbacks.onStats(stats); },
    onInputError: (code) => { if (isActive()) callbacks.onInputError(code); },
    onWindowLost: () => { if (isActive()) callbacks.onWindowLost(); },
  };
}

export type DesktopStreamOutcome =
  | { kind: 'aborted' }
  | { kind: 'unsupported'; reason?: string }
  | { kind: 'failed'; code: string };

export function isDesktopStreamSupported(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';
}

export class DesktopStream {
  private streamId = '';
  private connection: AbortController | null = null;
  private config: DesktopStreamConfig;
  /** What the runner was last asked for on this connection. */
  private sentConfig: DesktopStreamConfig;
  private configInFlight = false;
  private inputs: RunnerDesktopInputPayload[] = [];
  /** Callers waiting on each queued input; a merged input answers all of its sources. */
  private inputWaiters = new Map<RunnerDesktopInputPayload, Array<(delivered: boolean) => void>>();
  private inputInFlight = false;
  private lastInputId = 0;
  private ackInFlight = false;
  private ackTimer: number | undefined;
  private lastSeq = 0;
  /** Travel time of the newest record, relative to the first one because the clocks differ. */
  private travelMs = 0;
  private clockOffsetMs: number | null = null;
  private ackedSeq = 0;
  private decoder: VideoDecoder | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private decoderErrors = 0;
  private awaitingKey = true;
  private frame: VideoFrame | null = null;
  private paintHandle = 0;
  private painted = 0;
  private statsAt = 0;
  private rttMs = 0;
  private ready = false;
  private gotPicture = false;
  /** Window (0 = full screen) the arriving pictures belong to, and the one on the canvas. */
  private incomingHwnd: number | null = null;
  private shownHwnd: number | null = null;

  constructor(private readonly opts: DesktopStreamOptions) {
    this.config = this.sentConfig = opts.config;
  }

  async run(): Promise<DesktopStreamOutcome> {
    if (!isDesktopStreamSupported()) return { kind: 'unsupported', reason: 'h264_decoder_unavailable' };
    let failures = 0;
    let mediaTimeouts = 0;
    try {
      while (!this.opts.signal.aborted) {
        await untilVisible(this.opts.signal);
        if (this.opts.signal.aborted) break;
        this.gotPicture = false;
        const code = await this.connectOnce();
        if (this.opts.signal.aborted) break;
        if (code === 'hidden') continue;
        if (UNSUPPORTED_CODES.has(code)) return { kind: 'unsupported', reason: code };
        if (code === 'media_connect_timeout' && ++mediaTimeouts >= MAX_MEDIA_TIMEOUTS) {
          return { kind: 'unsupported', reason: code };
        }
        if (code === 'access_revoked' || code === 'device_revoked') return { kind: 'failed', code };
        if (WINDOW_LOST_CODES.has(code) && this.config.hwnd > 0) {
          this.config = { ...this.config, hwnd: 0 };
          this.opts.onWindowLost();
          continue;
        }
        failures = this.gotPicture ? 0 : failures + 1;
        if (failures >= (this.ready ? MAX_FAILED_REOPENS : MAX_FAILED_OPENS)) return { kind: 'failed', code };
        this.opts.onReconnecting(true);
        const step = RECONNECT_STEPS_MS[Math.min(failures, RECONNECT_STEPS_MS.length - 1)]!;
        await sleep(step * (0.75 + Math.random() * 0.5), this.opts.signal);
      }
      return { kind: 'aborted' };
    } finally {
      this.closeDecoder();
      this.clearPendingFrame();
    }
  }

  /**
   * Resolves to whether the input was delivered; for text, whether the runner typed it, because the
   * caller then discards the draft. Input is only accepted for the picture the user is looking at:
   * until this connection has painted the requested window, the canvas is stale.
   */
  sendInput(input: RunnerDesktopInputPayload): Promise<boolean> {
    // The runner releases held buttons when a connection ends, so only a live one needs `mouseup`.
    const current = input.kind === 'mouseup' ? this.shownHwnd !== null : this.shownHwnd === this.config.hwnd;
    if (!current) return Promise.resolve(false);
    const previous = this.inputs.at(-1);
    const queued = this.inputs.length;
    enqueueDesktopInput(this.inputs, input.kind === 'text' ? { ...input, id: ++this.lastInputId } : { ...input });
    let waiters: Array<(delivered: boolean) => void> = [];
    if (previous && this.inputs.length === queued) {
      waiters = this.inputWaiters.get(previous) ?? waiters;
      this.inputWaiters.delete(previous);
    }
    this.inputWaiters.set(this.inputs.at(-1)!, waiters);
    const delivered = new Promise<boolean>((resolve) => waiters.push(resolve));
    this.flushInputs();
    return delivered;
  }

  /** Drops input that has not been sent yet, except button releases. */
  cancelInputs(): void {
    this.settleInputs(this.inputs.filter((input) => input.kind !== 'mouseup'), false);
    this.inputs = this.inputs.filter((input) => input.kind === 'mouseup');
  }

  private settleInputs(inputs: RunnerDesktopInputPayload[], delivered: boolean): void {
    for (const input of inputs) {
      for (const settle of this.inputWaiters.get(input) ?? []) settle(delivered);
      this.inputWaiters.delete(input);
    }
  }

  /** Text the runner never answered may still have been typed, so the user has to look. */
  private settleSent(inputs: RunnerDesktopInputPayload[], delivered: boolean): void {
    const unanswered = inputs.some((input) => input.id !== undefined && this.inputWaiters.has(input));
    if (!delivered && unanswered && !this.opts.signal.aborted) this.opts.onInputError('input_unconfirmed');
    this.settleInputs(delivered ? inputs.filter((input) => input.id === undefined) : inputs, delivered);
  }

  updateConfig(patch: Partial<DesktopStreamConfig>): void {
    this.config = { ...this.config, ...patch };
    this.syncConfig();
  }

  /** One request at a time: concurrent ones may arrive reversed and leave the runner on an old window. */
  private syncConfig(): void {
    if (!this.streamId || this.configInFlight || this.config === this.sentConfig) return;
    this.configInFlight = true;
    this.sentConfig = this.config;
    void this.post({ config: this.config }).then(() => {
      this.configInFlight = false;
      this.syncConfig();
    });
  }

  private async connectOnce(): Promise<string> {
    const connection = new AbortController();
    this.connection = connection;
    const signal = AbortSignal.any([this.opts.signal, connection.signal]);
    const onVisibility = () => {
      if (document.hidden) connection.abort('hidden');
    };
    document.addEventListener('visibilitychange', onVisibility);
    let watchdog = window.setTimeout(() => connection.abort('open_timeout'), OPEN_TIMEOUT_MS);
    try {
      this.sentConfig = this.config;
      const query = new URLSearchParams(Object.entries(this.config).map(([key, value]) => [key, String(value)]));
      const url = resolveHubApiUrl(`${this.basePath()}?${query}`);
      const res = await fetch(url, withAndroidLoopbackAuth(url, { signal, cache: 'no-store' }));
      const isStream = (res.headers.get('content-type') ?? '').startsWith('application/octet-stream');
      if (!res.ok || !res.body || !isStream) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const code = typeof body?.error === 'string' ? body.error : '';
        const missingRoute = res.status === 501 || res.ok || (res.status === 404 && code !== 'device_not_found');
        return missingRoute ? 'desktop_stream_unsupported' : code || `http_${res.status}`;
      }
      const records = new DesktopRecordReader();
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return 'stream_closed';
          window.clearTimeout(watchdog);
          watchdog = window.setTimeout(() => connection.abort('stream_silent'), SILENCE_TIMEOUT_MS);
          for (const record of records.push(value)) {
            const ended = this.accept(record);
            if (ended) return ended;
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    } catch (err) {
      if (connection.signal.aborted) return String(connection.signal.reason);
      return err instanceof Error ? err.message : 'stream_failed';
    } finally {
      window.clearTimeout(watchdog);
      window.clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
      document.removeEventListener('visibilitychange', onVisibility);
      this.connection = null;
      this.streamId = '';
      this.settleInputs(this.inputs, false);
      this.inputs = [];
      this.settleSent([...this.inputWaiters.keys()], false);
      this.incomingHwnd = this.shownHwnd = null;
      this.lastSeq = 0;
      this.clockOffsetMs = null;
      this.ackedSeq = 0;
      this.closeDecoder();
      this.clearPendingFrame();
      connection.abort();
    }
  }

  /** Returns an end reason once the stream is over. */
  private accept(record: DesktopStreamRecord): string | null {
    if (record.kind === RECORD_META) {
      return this.acceptMeta(JSON.parse(new TextDecoder().decode(record.data)) as Record<string, unknown>);
    }
    this.lastSeq = record.seq;
    const travel = performance.now() - record.captureUs / 1000;
    this.clockOffsetMs ??= travel;
    this.travelMs = Math.round(travel - this.clockOffsetMs);
    this.scheduleAck();
    return this.decode(record);
  }

  private acceptMeta(meta: Record<string, unknown>): string | null {
    if (meta.type === 'stream') {
      this.streamId = String(meta.stream_id);
      // The window or quality may have changed while the stream was opening.
      this.syncConfig();
    } else if (meta.type === 'config') {
      this.decoderConfig = {
        codec: String(meta.codec),
        codedWidth: Number(meta.width),
        codedHeight: Number(meta.height),
        optimizeForLatency: true,
        colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
      };
      this.closeDecoder();
      if (this.incomingHwnd !== Number(meta.hwnd)) {
        this.incomingHwnd = Number(meta.hwnd);
        // A decoded picture of the previous window must not pass for the new one.
        this.clearPendingFrame();
      }
    } else if (meta.type === 'input_result') {
      const input = [...this.inputWaiters.keys()].find((sent) => sent.id === meta.id);
      if (input) this.settleInputs([input], meta.code === null);
      if (meta.code !== null) this.opts.onInputError(String(meta.code));
    } else if (meta.type === 'input_error') this.opts.onInputError(String(meta.code));
    else if (meta.type === 'error') return String(meta.code);
    else if (meta.type === 'end') return String(meta.reason);
    return null;
  }

  private decode(record: DesktopStreamRecord): string | null {
    const isKey = record.kind === RECORD_KEY;
    if (this.awaitingKey && !isKey) return null;
    if (!isKey && (this.decoder?.decodeQueueSize ?? 0) > MAX_DECODE_QUEUE) {
      this.closeDecoder();
      this.requestKeyframe();
      return null;
    }
    try {
      if (!this.decoder) {
        if (!this.decoderConfig) return null;
        this.decoder = new VideoDecoder({
          output: (frame) => this.show(frame),
          error: () => {
            this.closeDecoder();
            this.decoderErrors += 1;
            if (this.decoderErrors >= MAX_DECODER_ERRORS) this.connection?.abort('h264_decoder_unavailable');
            else this.requestKeyframe();
          },
        });
        this.decoder.configure(this.decoderConfig);
      }
      this.awaitingKey = false;
      this.decoder.decode(
        new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: record.captureUs, data: record.data }),
      );
      return null;
    } catch {
      this.closeDecoder();
      this.connection?.abort('h264_decoder_unavailable');
      return 'h264_decoder_unavailable';
    }
  }

  private requestKeyframe(): void {
    this.awaitingKey = true;
    void this.post({ keyframe: true });
  }

  private closeDecoder(): void {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.awaitingKey = true;
  }

  private isInactive(): boolean {
    return this.opts.signal.aborted || !this.connection || this.connection.signal.aborted;
  }

  private clearPendingFrame(): void {
    if (this.paintHandle) {
      cancelAnimationFrame(this.paintHandle);
      this.paintHandle = 0;
    }
    this.frame?.close();
    this.frame = null;
  }

  private show(frame: VideoFrame): void {
    if (this.isInactive()) {
      frame.close();
      return;
    }
    this.frame?.close();
    this.frame = frame;
    this.decoderErrors = 0;
    if (!this.gotPicture) {
      this.gotPicture = true;
      this.opts.onReconnecting(false);
    }
    if (!this.ready) {
      this.ready = true;
      this.opts.onReady();
    }
    if (!this.paintHandle) this.paintHandle = requestAnimationFrame(this.paint);
  }

  private readonly paint = (): void => {
    this.paintHandle = 0;
    if (this.isInactive()) {
      this.clearPendingFrame();
      return;
    }
    if (!this.frame) return;
    const canvas = this.opts.getCanvas();
    if (!canvas) {
      // React mounts the canvas shortly after `onReady`.
      this.paintHandle = requestAnimationFrame(this.paint);
      return;
    }
    const frame = this.frame;
    this.frame = null;
    const { displayWidth: width, displayHeight: height } = frame;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      canvas.parentElement?.style.setProperty('--rd-ratio', String(width / height));
    }
    canvas.getContext('2d')?.drawImage(frame, 0, 0, width, height);
    frame.close();
    this.shownHwnd = this.incomingHwnd;
    this.reportStats();
  };

  private reportStats(): void {
    const now = performance.now();
    this.painted += 1;
    if (now - this.statsAt < STATS_INTERVAL_MS) return;
    const fps = this.statsAt ? Math.round((this.painted * 1000) / (now - this.statsAt)) : 0;
    this.opts.onStats({ fps, rttMs: this.rttMs });
    this.statsAt = now;
    this.painted = 0;
  }

  private scheduleAck(): void {
    if (this.ackTimer !== undefined || this.ackInFlight) return;
    this.ackTimer = window.setTimeout(() => {
      this.ackTimer = undefined;
      void this.sendAck();
    }, ACK_INTERVAL_MS);
  }

  private async sendAck(): Promise<void> {
    if (this.ackInFlight || this.lastSeq === this.ackedSeq) return;
    this.ackInFlight = true;
    this.ackedSeq = this.lastSeq;
    const started = performance.now();
    if (await this.post({ ack: this.ackedSeq, travel_ms: this.travelMs })) this.rttMs = Math.round(performance.now() - started);
    this.ackInFlight = false;
    if (this.streamId && this.lastSeq !== this.ackedSeq) this.scheduleAck();
  }

  /** One request at a time keeps press, move and release in order. */
  private flushInputs(): void {
    if (this.inputInFlight || this.inputs.length === 0) return;
    this.inputInFlight = true;
    const batch = this.inputs.splice(0, 64);
    void this.post({ inputs: batch }).then((delivered) => {
      this.settleSent(batch, delivered);
      this.inputInFlight = false;
      this.flushInputs();
    });
  }

  private basePath(): string {
    return `/v3/remote/runners/${encodeURIComponent(this.opts.runnerId)}/desktop/stream`;
  }

  private async post(body: Record<string, unknown>): Promise<boolean> {
    const connection = this.connection;
    if (!connection || !this.streamId) return false;
    const url = resolveHubApiUrl(`${this.basePath()}/${this.streamId}`);
    try {
      const res = await fetch(
        url,
        withAndroidLoopbackAuth(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.any([connection.signal, AbortSignal.timeout(8_000)]),
        }),
      );
      // A rejected input concerns only itself; anything else means the message was lost.
      if (!res.ok && res.status !== 400) connection.abort('control_lost');
      return res.ok;
    } catch {
      // A lost ack or keyframe request would stall the picture while the gateway
      // keeps pinging. Reconnecting repairs that; replaying input would not be safe.
      connection.abort('control_lost');
      return false;
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = window.setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

export function untilVisible(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !document.hidden || signal.aborted) return resolve();
    const done = () => {
      if (document.hidden && !signal.aborted) return;
      document.removeEventListener('visibilitychange', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    document.addEventListener('visibilitychange', done);
    signal.addEventListener('abort', done);
  });
}
