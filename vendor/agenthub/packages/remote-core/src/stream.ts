/**
 * The panel reads the gateway change stream with fetch instead of EventSource:
 * fetch supports AbortSignal and the explicit local-development identity.
 * Production credentials are added only by the same-origin server proxy and
 * never enter this browser-side module.
 */
export interface StreamFrame {
  event: string;
  data: string;
  /** The `id:` line, when the stream carries one, used as a resume cursor. */
  id?: string;
}

export interface StreamChangeMeta {
  /**
   * True when an empty resync notification came from a successful reconnect
   * that sent a positive `after` cursor so the server replays events after it.
   * Omitted on `after === 0` reconnects, HTTP 400 resets, or cursor rollbacks.
   */
  readonly replayableReconnect?: boolean;
}

const MAX_BACKOFF_MS = 15_000;
export const STREAM_IDLE_TIMEOUT_MS = 28_000;
export const DEFAULT_FOREGROUND_STALE_MS = 20_000;

export function backoffMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

/**
 * Parses a Gateway `: cursor <n>` SSE comment line.
 */
export function parseCursorComment(line: string): number | null {
  if (!line.startsWith(":")) return null;
  const match = /^:\s*cursor\s+(\d+)\s*$/u.exec(line);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export class SseDecoder {
  #buffer = "";
  /** A chunk may end mid-CRLF; hold the CR back instead of splitting a line. */
  #pendingCarriageReturn = false;
  #cursorComments: number[] = [];

  push(chunk: string): StreamFrame[] {
    let text = this.#pendingCarriageReturn ? `\r${chunk}` : chunk;
    this.#pendingCarriageReturn = text.endsWith("\r");
    if (this.#pendingCarriageReturn) {
      text = text.slice(0, -1);
    }
    this.#buffer += text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    const frames: StreamFrame[] = [];
    for (;;) {
      const boundary = this.#buffer.indexOf("\n\n");
      if (boundary < 0) {
        return frames;
      }
      const rawBlock = this.#buffer.slice(0, boundary);
      this.#buffer = this.#buffer.slice(boundary + 2);
      for (const line of rawBlock.split("\n")) {
        const commentCursor = parseCursorComment(line);
        if (commentCursor !== null) {
          this.#cursorComments.push(commentCursor);
        }
      }
      const frame = parseFrame(rawBlock);
      if (frame !== undefined) {
        frames.push(frame);
      }
    }
  }

  takeCursorComments(): number[] {
    if (this.#cursorComments.length === 0) return [];
    const next = this.#cursorComments;
    this.#cursorComments = [];
    return next;
  }
}

function parseFrame(frame: string): StreamFrame | undefined {
  let event = "message";
  const data: string[] = [];
  let id: string | undefined;
  let hasField = false;
  for (const line of frame.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const rawValue = separator < 0 ? "" : line.slice(separator + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "event") {
      event = value;
      hasField = true;
    } else if (field === "data") {
      data.push(value);
      hasField = true;
    } else if (field === "id") {
      id = value;
    }
    // Other fields (retry) are ignored: reconnection is driven by the panel's
    // own backoff, which is bounded and works the same for every stream.
  }
  return hasField
    ? { event, data: data.join("\n"), ...(id === undefined ? {} : { id }) }
    : undefined;
}

/**
 * Follows the Gateway's content stream (`/v3/remote/stream`) instead of a
 * timer.
 *
 * Parses `: cursor <n>` comments to initialize `after` when `after === 0`,
 * resets `after = 0` + triggers `onChange([])` on cursor rollback (`n < after`)
 * or HTTP `400`, and triggers a compensating `onChange([])` on reconnect.
 */
export interface ContentStreamHandle {
  close: () => void;
  /**
   * Revives a disconnected or stale/half-open SSE stream immediately without
   * tearing down a healthy connection that saw recent bytes or heartbeats.
   * Returns true if a reconnect or backoff wakeup was triggered.
   */
  revive: (options?: {
    force?: boolean | undefined;
    staleThresholdMs?: number | undefined;
  }) => boolean;
  isConnected: () => boolean;
}

export function openContentStream(options: {
  /** Gateway base; empty means the same-origin proxy. */
  readonly gatewayBase: string;
  /** Text of the `event:` line that means "re-read now". */
  readonly event: string;
  readonly onChange: (
    frames: readonly StreamFrame[],
    meta?: StreamChangeMeta,
  ) => void;
  readonly onConnected?: ((connected: boolean) => void) | undefined;
  readonly initialAfter?: number | undefined;
  /** Idle watchdog timeout (ms) above the 10s server heartbeat; 0 disables it. */
  readonly idleTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Optional custom fetch implementation (e.g. loopback auth wrapper or tests). */
  readonly fetchImpl?: typeof fetch | undefined;
  /** Optional extra request headers (static map or lazy getter). */
  readonly headers?:
    Record<string, string> | (() => Record<string, string>) | undefined;
  /** Override SSE stream path (defaults to `/v3/remote/stream`). */
  readonly streamPath?: string | undefined;
}): ContentStreamHandle {
  const now = options.now ?? Date.now;
  const idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  let stopped = false;
  let connected = false;
  let lastActivityAt = 0;
  let forceRevive = false;
  let attemptController: AbortController | null = null;
  let sleepController: AbortController | null = null;
  let attempt = 0;
  let after =
    options.initialAfter !== undefined &&
    Number.isSafeInteger(options.initialAfter) &&
    options.initialAfter > 0
      ? options.initialAfter
      : 0;
  let hasConnectedOnce = false;
  let replayEpoch: string | null = null;

  const run = async (): Promise<void> => {
    while (!stopped) {
      let skipBackoffOnce = false;
      const currentAttempt = new AbortController();
      attemptController = currentAttempt;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdleTimer = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const armIdleTimer = (): void => {
        clearIdleTimer();
        if (idleTimeoutMs <= 0 || stopped || currentAttempt.signal.aborted) {
          return;
        }
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (!stopped && !currentAttempt.signal.aborted) {
            currentAttempt.abort(new Error("stream_idle_timeout"));
          }
        }, idleTimeoutMs);
      };
      try {
        const requestedAfter = after;
        const epochQuery = replayEpoch
          ? `&epoch=${encodeURIComponent(replayEpoch)}`
          : "";
        const query =
          requestedAfter > 0 ? `?after=${requestedAfter}${epochQuery}` : "";
        const extraHeaders =
          typeof options.headers === "function"
            ? options.headers()
            : (options.headers ?? {});
        const streamPath = options.streamPath ?? "/v3/remote/stream";
        const fetchFn = options.fetchImpl ?? fetch;
        const response = await fetchFn(
          `${options.gatewayBase}${streamPath}${query}`,
          {
            headers: { ...extraHeaders, accept: "text/event-stream" },
            credentials: "same-origin",
            cache: "no-store",
            signal: currentAttempt.signal,
          },
        );
        if (!response.ok || response.body === null) {
          if (response.status === 400) {
            const hadCursor = after > 0;
            after = 0;
            replayEpoch = null;
            attempt = 0;
            options.onChange([]);
            if (hadCursor) {
              skipBackoffOnce = true;
            }
          }
          throw new Error(`stream rejected with ${response.status}`);
        }
        replayEpoch = response.headers.get("x-agenthub-replay-epoch");
        const openedAt = now();
        lastActivityAt = openedAt;
        connected = true;
        const isReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        attempt = 0;
        options.onConnected?.(true);
        if (isReconnect) {
          options.onChange(
            [],
            requestedAfter > 0 ? { replayableReconnect: true } : undefined,
          );
        }
        const reader = response.body.getReader();
        const bytes = new TextDecoder();
        const decoder = new SseDecoder();
        const onAbortRead = (): void => {
          void reader.cancel().catch(() => undefined);
        };
        currentAttempt.signal.addEventListener("abort", onAbortRead, {
          once: true,
        });
        try {
          for (;;) {
            armIdleTimer();
            const chunk = await reader.read();
            clearIdleTimer();
            if (chunk.done) {
              break;
            }
            lastActivityAt = now();
            const decoded = bytes.decode(chunk.value, { stream: true });
            const rawFrames = decoder.push(decoded);
            const cursorComments = decoder.takeCursorComments();
            let resyncRequested = false;
            for (const commentCursor of cursorComments) {
              attempt = 0;
              if (after === 0) {
                after = commentCursor;
              } else if (commentCursor < after) {
                after = 0;
                resyncRequested = true;
              }
            }
            const matchedFrames: StreamFrame[] = [];
            for (const frame of rawFrames) {
              attempt = 0;
              if (frame.id !== undefined && frame.id.trim() !== "") {
                const cursor = Number(frame.id);
                if (Number.isSafeInteger(cursor) && cursor >= 0) {
                  if (after > 0 && cursor < after) {
                    after = cursor;
                    resyncRequested = true;
                  } else if (cursor > after) {
                    after = cursor;
                  }
                }
              }
              if (options.event === "*" || frame.event === options.event) {
                matchedFrames.push(frame);
              }
            }
            if (matchedFrames.length > 0) {
              options.onChange(matchedFrames);
            }
            if (resyncRequested) {
              options.onChange([]);
            }
          }
        } finally {
          clearIdleTimer();
          currentAttempt.signal.removeEventListener("abort", onAbortRead);
        }
        if (now() - openedAt >= 10_000) {
          attempt = 0;
        }
      } catch {
        // The caller keeps a slow fallback read, so a stream that never
        // connects degrades to that cadence instead of breaking the page.
      } finally {
        clearIdleTimer();
        connected = false;
        if (attemptController === currentAttempt) {
          attemptController = null;
        }
      }
      if (stopped) {
        return;
      }
      options.onConnected?.(false);
      if (forceRevive) {
        forceRevive = false;
        attempt = 0;
        continue;
      }
      if (skipBackoffOnce) {
        continue;
      }
      attempt += 1;
      const waitController = new AbortController();
      sleepController = waitController;
      await sleep(backoffMs(attempt), waitController.signal);
      if (sleepController === waitController) {
        sleepController = null;
      }
      if (forceRevive) {
        forceRevive = false;
        attempt = 0;
      }
    }
  };
  void run();

  const handle: ContentStreamHandle = {
    close: () => {
      stopped = true;
      activeOpenStreams.delete(handle);
      connected = false;
      attemptController?.abort();
      sleepController?.abort();
    },
    revive: (reviveOptions) => {
      if (stopped) return false;
      const force = reviveOptions?.force === true;
      const staleThresholdMs =
        reviveOptions?.staleThresholdMs ?? DEFAULT_FOREGROUND_STALE_MS;
      if (
        !force &&
        connected &&
        lastActivityAt > 0 &&
        now() - lastActivityAt < staleThresholdMs
      ) {
        return false;
      }
      forceRevive = true;
      attempt = 0;
      sleepController?.abort();
      attemptController?.abort();
      return true;
    },
    isConnected: () => connected,
  };
  activeOpenStreams.add(handle);
  return handle;
}

/**
 * Holds a lightweight Web Lock while an active SSE stream is open so Chromium
 * avoids aggressively freezing background tabs during live agent runs.
 */
function acquireStreamWebLock(key: string): () => void {
  const locks =
    typeof navigator !== "undefined"
      ? (
          navigator as Navigator & {
            locks?: {
              request?: (
                name: string,
                options: { mode?: "shared" | "exclusive" },
                callback: () => Promise<void>,
              ) => Promise<void>;
            };
          }
        ).locks
      : undefined;
  if (!locks || typeof locks.request !== "function") {
    return () => {};
  }
  let release: (() => void) | null = null;
  let releasedBeforeGrant = false;
  const lockName = `agenthub:stream:${key || "same-origin"}`;
  void locks
    .request(lockName, { mode: "shared" }, () => {
      if (releasedBeforeGrant) return Promise.resolve();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    })
    .catch(() => undefined);
  return () => {
    releasedBeforeGrant = true;
    const fn = release;
    release = null;
    fn?.();
  };
}

/**
 * One content stream per Gateway origin, shared by every listener in the tab.
 */
const activeOpenStreams = new Set<ContentStreamHandle>();

type ContentFrameListener = {
  event: string;
  onChange: (frames: readonly StreamFrame[], meta?: StreamChangeMeta) => void;
  onConnected?: ((connected: boolean) => void) | undefined;
};

const sharedContentStreams = new Map<
  string,
  {
    handle: ContentStreamHandle;
    releaseLock: () => void;
    listeners: Set<ContentFrameListener>;
    references: number;
    connected: boolean;
  }
>();

export function reviveContentStreams(options?: {
  force?: boolean | undefined;
  staleThresholdMs?: number | undefined;
}): boolean {
  let revivedAny = false;
  const visited = new Set<ContentStreamHandle>();
  for (const entry of sharedContentStreams.values()) {
    visited.add(entry.handle);
    if (entry.handle.revive(options)) {
      revivedAny = true;
    }
  }
  for (const handle of activeOpenStreams) {
    if (visited.has(handle)) continue;
    if (handle.revive(options)) {
      revivedAny = true;
    }
  }
  return revivedAny;
}

export function followContentStream(options: {
  readonly gatewayBase: string;
  readonly event: string;
  readonly onChange: (
    frames?: readonly StreamFrame[],
    meta?: StreamChangeMeta,
  ) => void;
  readonly onConnected?: ((connected: boolean) => void) | undefined;
  readonly initialAfter?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly headers?:
    Record<string, string> | (() => Record<string, string>) | undefined;
  readonly streamPath?: string | undefined;
}): () => void {
  const streamPath = options.streamPath ?? "/v3/remote/stream";
  const key = `${options.gatewayBase}\0${streamPath}`;
  let entry = sharedContentStreams.get(key);
  if (entry === undefined) {
    const listeners = new Set<ContentFrameListener>();
    const created = {
      handle: null as unknown as ContentStreamHandle,
      releaseLock: acquireStreamWebLock(key),
      listeners,
      references: 0,
      connected: false,
    };
    created.handle = openContentStream({
      gatewayBase: options.gatewayBase,
      event: "*",
      onConnected: (isConn) => {
        created.connected = isConn;
        for (const listener of [...listeners]) {
          listener.onConnected?.(isConn);
        }
      },
      initialAfter: options.initialAfter,
      idleTimeoutMs: options.idleTimeoutMs,
      fetchImpl: options.fetchImpl,
      headers: options.headers,
      streamPath,
      onChange: (frames, meta) => {
        if (frames.length === 0) {
          for (const listener of [...listeners]) {
            listener.onChange([], meta);
          }
          return;
        }
        for (const listener of [...listeners]) {
          const filtered =
            listener.event === "*"
              ? frames
              : frames.filter((f) => f.event === listener.event);
          if (filtered.length > 0) listener.onChange(filtered, meta);
        }
      },
    });
    entry = created;
    sharedContentStreams.set(key, entry);
  }
  const current = entry;
  const wrapped: ContentFrameListener = {
    event: options.event,
    onChange: (frames, meta) => options.onChange(frames, meta),
    onConnected: options.onConnected,
  };
  current.listeners.add(wrapped);
  current.references += 1;
  if (current.connected) {
    options.onConnected?.(true);
  }
  return () => {
    if (!current.listeners.delete(wrapped)) return;
    current.references -= 1;
    if (current.references > 0) return;
    current.handle.close();
    current.releaseLock();
    sharedContentStreams.delete(key);
  };
}

const SNAPSHOT_RELEVANT_EVENT_KINDS = new Set([
  "session_bound",
  "session_control_changed",
  "session_detached",
  "turn/started",
  "turn/completed",
  "approval_requested",
  "approval_resolved",
  "question_requested",
  "question_resolved",
  "unsupported_provider_request",
]);

/**
 * Returns whether a batch of `/v3/remote/stream` frames can change the global
 * `/v3/remote/sessions` list response.
 */
export function streamBatchAffectsSnapshot(
  frames?: readonly StreamFrame[],
): boolean {
  if (!frames || frames.length === 0) return true;
  for (const frame of frames) {
    try {
      const parsed = JSON.parse(frame.data) as {
        payload?: {
          type?: unknown;
          event?: { kind?: unknown; binding?: unknown };
        };
      };
      const payload = parsed?.payload;
      if (!payload || typeof payload.type !== "string") return true;
      if (payload.type !== "event") return true;
      const ev = payload.event;
      if (!ev || typeof ev !== "object") return true;
      if (ev.binding !== null && ev.binding !== undefined) return true;
      if (
        typeof ev.kind !== "string" ||
        SNAPSHOT_RELEVANT_EVENT_KINDS.has(ev.kind)
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
