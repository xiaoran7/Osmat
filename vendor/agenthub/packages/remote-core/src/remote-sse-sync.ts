import type { RemoteBinding } from "./protocol.js";
import { mergeMonotonicEvents } from "./remote-session-state.js";
import type {
  RemoteEvent,
  RemoteRequest,
  RemoteSession,
  RemoteSessionDetail,
  RemoteSnapshot,
} from "./remote-types.js";
import type { StreamFrame } from "./stream.js";

export interface DirectSseBatchResult {
  /** Session-scoped events decoded directly from SSE `data:` payloads. */
  events: RemoteEvent[];
  /** Latest binding snapshot carried by any matching event in this batch. */
  latestBinding: RemoteBinding | null;
  /** True when a command receipt, runner `ready`, or unparseable frame needs an HTTP reconcile. */
  needsDetailReconcile: boolean;
  /** True when at least one frame in the batch was relevant to this session. */
  relevant: boolean;
}

export interface RemoteEventsBatchResponse {
  events: RemoteEvent[];
  truncated?: boolean | undefined;
  has_more?: boolean | undefined;
}

function isRemoteBinding(value: unknown): value is RemoteBinding {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.hub_session_id === "string" &&
    typeof candidate.provider_session_id === "string" &&
    typeof candidate.execution_state === "string" &&
    typeof candidate.control_connected === "boolean"
  );
}

function resolveFrameHubSessionId(
  topLevel: unknown,
  binding: unknown,
): string | null {
  if (typeof topLevel === "string" && topLevel.length > 0) return topLevel;
  if (binding && typeof binding === "object") {
    const bindingHub = (binding as { hub_session_id?: unknown }).hub_session_id;
    if (typeof bindingHub === "string" && bindingHub.length > 0) {
      return bindingHub;
    }
  }
  return null;
}

function extractFrameCursor(
  rawCursor: unknown,
  frameId: string | undefined,
): number | null {
  const cursor =
    typeof rawCursor === "number" && Number.isSafeInteger(rawCursor)
      ? rawCursor
      : Number(frameId);
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : null;
}

/**
 * Computes the starting `after` cursor from a session detail `resume` hint so
 * cold starts and truncated resets begin just before the earliest needed mark.
 */
export function computeResumeStartCursor(
  resume: RemoteSessionDetail["resume"] | undefined,
): number {
  const transcript = resume?.transcript ?? 0;
  const approvals = resume?.approvals ?? 0;
  return transcript > 0 && approvals > 0
    ? Math.min(transcript, approvals) - 1
    : 0;
}

export function isPayloadTooLargeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message === "payload_too_large" ||
    err.message === "response_too_large" ||
    err.message === "413"
  );
}

export function buildSessionDetailPath(
  runnerId: string,
  hubSessionId: string,
  options?: {
    includeEvents?: boolean | undefined;
    after?: number | undefined;
    epoch?: string | undefined;
    limit?: number | undefined;
  },
): string {
  const base = `/sessions/${encodeURIComponent(runnerId)}/${encodeURIComponent(hubSessionId)}`;
  if (!options?.includeEvents) return base;
  const params = ["include_events=1"];
  if (
    typeof options.after === "number" &&
    Number.isSafeInteger(options.after) &&
    options.after > 0
  ) {
    params.push(`after=${options.after}`);
  }
  if (options.epoch !== undefined && options.epoch.length > 0) {
    params.push(`epoch=${encodeURIComponent(options.epoch)}`);
  }
  if (
    typeof options.limit === "number" &&
    Number.isSafeInteger(options.limit) &&
    options.limit > 0
  ) {
    params.push(`limit=${options.limit}`);
  }
  return `${base}?${params.join("&")}`;
}

export async function fetchSessionDetailWithEvents(
  requestWithIdentity: RemoteRequest,
  runnerId: string,
  hubSessionId: string,
  options?: {
    after?: number | undefined;
    epoch?: string | undefined;
    limit?: number | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    priority?: "high" | "low" | "auto" | undefined;
  },
): Promise<RemoteSessionDetail> {
  const path = buildSessionDetailPath(runnerId, hubSessionId, {
    includeEvents: true,
    after: options?.after,
    epoch: options?.epoch,
    limit: options?.limit,
  });
  try {
    return await requestWithIdentity<RemoteSessionDetail>(
      path,
      undefined,
      options?.timeoutMs ?? 25000,
      undefined,
      options?.signal,
      options?.priority,
    );
  } catch (err) {
    if (!isPayloadTooLargeError(err)) throw err;
    return requestWithIdentity<RemoteSessionDetail>(
      buildSessionDetailPath(runnerId, hubSessionId),
      undefined,
      options?.timeoutMs ?? 25000,
      undefined,
      options?.signal,
      options?.priority,
    );
  }
}

export interface SessionEventSyncPlan {
  jumpToResume: boolean;
  embeddedTruncated: boolean;
  startCursor: number;
  initialBatch: RemoteEventsBatchResponse | undefined;
}

export function resolveSessionEventSyncPlan(
  detail: RemoteSessionDetail,
  httpCursor: number,
): SessionEventSyncPlan {
  const resumeStart = detail.resume
    ? computeResumeStartCursor(detail.resume)
    : 0;
  const embeddedTruncated = detail.events_truncated === true;
  const jumpToResume = embeddedTruncated || resumeStart > httpCursor;
  const startCursor = embeddedTruncated
    ? (detail.events_start_cursor ?? resumeStart)
    : jumpToResume
      ? resumeStart
      : httpCursor;
  return {
    jumpToResume,
    embeddedTruncated,
    startCursor,
    initialBatch: resolveEmbeddedEventsBatch(detail, startCursor),
  };
}

export function latestNonEmptySnapshotCursor(
  events: readonly RemoteEvent[],
): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const native = events[i]!.payload.event;
    if (
      native?.kind === "history/snapshot" &&
      Array.isArray(native.raw?.params?.items) &&
      (native.raw.params.items as unknown[]).length > 0
    ) {
      return events[i]!.cursor;
    }
  }
  return -1;
}

export function resolveEmbeddedEventsBatch(
  detail: RemoteSessionDetail,
  expectedStartCursor: number,
): RemoteEventsBatchResponse | undefined {
  if (!Array.isArray(detail.events)) return undefined;
  if (
    typeof detail.events_start_cursor === "number" &&
    detail.events_start_cursor !== expectedStartCursor
  ) {
    return undefined;
  }
  return {
    events: detail.events,
    has_more: detail.events_has_more === true,
    truncated: false,
  };
}

/**
 * Decodes `/v3/remote/stream` `remote` SSE frames for an open session directly
 * into `RemoteEvent` records so live streaming deltas render with zero extra
 * HTTP round-trips.
 */
export function parseDirectSseBatch(
  frames: readonly StreamFrame[] | undefined,
  runnerId: string,
  hubSessionId: string,
): DirectSseBatchResult {
  if (!frames || frames.length === 0) {
    return {
      events: [],
      latestBinding: null,
      needsDetailReconcile: true,
      relevant: true,
    };
  }
  const events: RemoteEvent[] = [];
  let latestBinding: RemoteBinding | null = null;
  let needsDetailReconcile = false;
  let relevant = false;

  for (const frame of frames) {
    try {
      const parsed = JSON.parse(frame.data) as {
        cursor?: unknown;
        runner_id?: unknown;
        payload?: {
          type?: unknown;
          hub_session_id?: unknown;
          receipt_replay?: unknown;
          event?: {
            hub_session_id?: unknown;
            kind?: unknown;
            binding?: unknown;
          };
          receipt?: {
            hub_session_id?: unknown;
            result?: {
              binding?: unknown;
            };
          };
        };
      };
      if (typeof parsed?.runner_id !== "string") {
        relevant = true;
        needsDetailReconcile = true;
        continue;
      }
      if (parsed.runner_id !== runnerId) continue;

      const payload = parsed.payload;
      if (!payload || typeof payload.type !== "string") {
        relevant = true;
        needsDetailReconcile = true;
        continue;
      }

      if (payload.type === "event") {
        const hub = resolveFrameHubSessionId(
          payload.event?.hub_session_id,
          payload.event?.binding,
        );
        if (hub !== hubSessionId) continue;
        relevant = true;
        if (
          isRemoteBinding(payload.event?.binding) &&
          payload.event.binding.hub_session_id === hubSessionId
        ) {
          latestBinding = payload.event.binding;
        }
        // Oversized history/snapshot frames are signaled compactly on SSE; reconcile via gzipped HTTP.
        if (payload.event?.kind === "history/snapshot_updated") {
          needsDetailReconcile = true;
          continue;
        }
        const cursor = extractFrameCursor(parsed.cursor, frame.id);
        if (cursor === null) {
          needsDetailReconcile = true;
          continue;
        }
        events.push({
          cursor,
          runner_id: parsed.runner_id,
          payload: payload as RemoteEvent["payload"],
        });
        if (
          payload.event?.kind === "turn/completed" ||
          payload.event?.kind === "session_detached"
        ) {
          needsDetailReconcile = true;
        }
        continue;
      }

      if (payload.type === "receipt") {
        const hub = resolveFrameHubSessionId(
          payload.receipt?.hub_session_id,
          payload.receipt?.result?.binding,
        );
        if (hub !== hubSessionId) continue;
        relevant = true;
        needsDetailReconcile = true;
        if (
          payload.receipt_replay !== true &&
          isRemoteBinding(payload.receipt?.result?.binding) &&
          payload.receipt.result.binding.hub_session_id === hubSessionId
        ) {
          latestBinding = payload.receipt.result.binding;
        }
        const cursor = extractFrameCursor(parsed.cursor, frame.id);
        if (cursor !== null) {
          events.push({
            cursor,
            runner_id: parsed.runner_id,
            payload: payload as RemoteEvent["payload"],
          });
        }
        continue;
      }

      if (payload.type === "session_detached") {
        const hub = payload.hub_session_id;
        if (
          typeof hub !== "string" ||
          hub.length === 0 ||
          hub !== hubSessionId
        ) {
          continue;
        }
        relevant = true;
        needsDetailReconcile = true;
        continue;
      }

      if (payload.type === "ready" || payload.type === "host_lost") {
        relevant = true;
        needsDetailReconcile = true;
        const cursor = extractFrameCursor(parsed.cursor, frame.id);
        if (cursor !== null) {
          events.push({
            cursor,
            runner_id: parsed.runner_id,
            payload: payload as RemoteEvent["payload"],
          });
        }
        continue;
      }

      // Unknown runner-wide frames may update session bindings/approvals.
      relevant = true;
      needsDetailReconcile = true;
    } catch {
      relevant = true;
      needsDetailReconcile = true;
    }
  }

  return { events, latestBinding, needsDetailReconcile, relevant };
}

export interface FetchSessionEventsOptions {
  requestPage: (after: number) => Promise<RemoteEventsBatchResponse>;
  getAccumulated: () => RemoteEvent[];
  setAccumulated: (next: RemoteEvent[]) => void;
  startCursor: number;
  resume?: RemoteSessionDetail["resume"] | undefined;
  isStopped?: () => boolean;
  onTruncatedReset?: () => void;
  pageLimit?: number;
  initialBatch?: RemoteEventsBatchResponse | undefined;
}

export interface FetchSessionEventsResult {
  nextHttpCursor: number;
  maxSeenCursor: number;
  changed: boolean;
  truncatedReset: boolean;
}

/**
 * Paginates `/v3/remote/events` from `startCursor`, filling any gaps left by
 * optimistic SSE frames without advancing `nextHttpCursor` past unread pages,
 * and recovering once from `truncated: true` by resetting state and re-seeding
 * from `resume`.
 */
export async function fetchSessionEventsSince({
  requestPage,
  getAccumulated,
  setAccumulated,
  startCursor,
  resume,
  isStopped,
  onTruncatedReset,
  pageLimit = 256,
  initialBatch,
}: FetchSessionEventsOptions): Promise<FetchSessionEventsResult> {
  let pageCursor = startCursor;
  let maxSeenCursor = startCursor;
  let changed = false;
  let truncatedReset = false;
  let retriedAfterTruncated = false;
  let pendingInitialBatch = initialBatch;

  while (true) {
    let batch: RemoteEventsBatchResponse;
    if (pendingInitialBatch !== undefined) {
      batch = pendingInitialBatch;
      pendingInitialBatch = undefined;
    } else {
      batch = await requestPage(pageCursor);
    }
    if (isStopped?.()) {
      return {
        nextHttpCursor: pageCursor,
        maxSeenCursor,
        changed,
        truncatedReset,
      };
    }
    if (batch.truncated === true && !retriedAfterTruncated) {
      retriedAfterTruncated = true;
      truncatedReset = true;
      setAccumulated([]);
      onTruncatedReset?.();
      const reseedCursor = computeResumeStartCursor(resume);
      pageCursor =
        reseedCursor > 0 && reseedCursor !== pageCursor ? reseedCursor : 0;
      maxSeenCursor = pageCursor;
      continue;
    }
    if (batch.events.length > 0) {
      const merged = mergeMonotonicEvents(
        getAccumulated(),
        batch.events,
        pageCursor,
      );
      let batchMaxCursor = pageCursor;
      for (const ev of batch.events) {
        if (ev.cursor > batchMaxCursor) batchMaxCursor = ev.cursor;
      }
      pageCursor = batchMaxCursor;
      if (merged.nextCursor > maxSeenCursor) maxSeenCursor = merged.nextCursor;
      if (pageCursor > maxSeenCursor) maxSeenCursor = pageCursor;
      if (merged.changed) {
        setAccumulated(merged.nextEvents);
        changed = true;
      }
    }
    if (
      batch.has_more === false ||
      (batch.events.length < pageLimit && batch.has_more !== true)
    )
      break;
  }

  return {
    nextHttpCursor: pageCursor,
    maxSeenCursor,
    changed,
    truncatedReset,
  };
}

export interface RafBatcher<T> {
  push: (items: readonly T[]) => void;
  flushNow: () => void;
  cancel: () => void;
}

/**
 * Coalesces bursts of incoming streaming frames into at most one UI commit per
 * animation frame (~16ms), locking streaming updates to 60 FPS on mobile/web.
 */
export function createRafBatcher<T>(
  flush: (items: T[]) => void,
): RafBatcher<T> {
  let queue: T[] = [];
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let microtaskScheduled = false;
  let visibilityAttached = false;
  let cancelled = false;

  const detachVisibility = (): void => {
    if (visibilityAttached && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      visibilityAttached = false;
    }
  };

  const attachVisibility = (): void => {
    if (!visibilityAttached && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      visibilityAttached = true;
    }
  };

  const drain = (): void => {
    rafId = null;
    timerId = null;
    microtaskScheduled = false;
    detachVisibility();
    if (cancelled || queue.length === 0) return;
    const batch = queue;
    queue = [];
    flush(batch);
  };

  const scheduleMicrotask = (): void => {
    if (microtaskScheduled) return;
    microtaskScheduled = true;
    const enqueue =
      typeof queueMicrotask === "function"
        ? queueMicrotask
        : (fn: () => void) => {
            void Promise.resolve().then(fn);
          };
    enqueue(drain);
  };

  function onVisibilityChange(): void {
    if (
      typeof document !== "undefined" &&
      document.hidden &&
      rafId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(rafId);
      rafId = null;
      detachVisibility();
      if (queue.length > 0) scheduleMicrotask();
    }
  }

  const schedule = (): void => {
    if (rafId !== null || timerId !== null || microtaskScheduled) return;
    if (typeof document !== "undefined" && document.hidden) {
      // Browsers throttle setTimeout (>=1000ms) and pause rAF in background tabs;
      // microtasks flush incoming SSE deltas immediately so returning to the tab
      // renders up-to-date text on frame 0.
      scheduleMicrotask();
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      attachVisibility();
      rafId = requestAnimationFrame(drain);
    } else {
      timerId = setTimeout(drain, 16);
    }
  };

  return {
    push(items: readonly T[]) {
      if (items.length === 0) return;
      cancelled = false;
      queue.push(...items);
      schedule();
    },
    flushNow() {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      if (timerId !== null) clearTimeout(timerId);
      drain();
    },
    cancel() {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      if (timerId !== null) clearTimeout(timerId);
      detachVisibility();
      rafId = null;
      timerId = null;
      microtaskScheduled = false;
      queue = [];
    },
  };
}

export interface SnapshotBindingUpdate {
  runnerId: string;
  binding: RemoteBinding;
  provider?: string | undefined;
}

/**
 * Extracts deduplicated `runner_id`s from global `/v3/remote/stream` `ready`
 * frames so clients can immediately invalidate cached `/runners/:id/hello`
 * discovery payloads (new desktop sessions, titles, desktop `execution_state`)
 * instead of waiting for the 30s hello TTL.
 */
export function extractReadyRunnerIds(
  frames?: readonly StreamFrame[],
): string[] {
  if (!frames || frames.length === 0) return [];
  const seen = new Set<string>();
  const runnerIds: string[] = [];
  for (const frame of frames) {
    try {
      const parsed = JSON.parse(frame.data) as {
        runner_id?: unknown;
        payload?: { type?: unknown };
      };
      if (
        parsed?.payload?.type === "ready" &&
        typeof parsed.runner_id === "string" &&
        parsed.runner_id &&
        !seen.has(parsed.runner_id)
      ) {
        seen.add(parsed.runner_id);
        runnerIds.push(parsed.runner_id);
      }
    } catch {
      // Ignore malformed frames; snapshot fallback handles full reconciliation.
    }
  }
  return runnerIds;
}

/**
 * Extracts session binding updates from global `/v3/remote/stream` frames
 * (`event.binding` or `receipt.result.binding`) so newly started or changed
 * sessions appear in the sidebar immediately without waiting for HTTP polling.
 */
export function extractSnapshotBindingUpdates(
  frames?: readonly StreamFrame[],
): SnapshotBindingUpdate[] {
  if (!frames || frames.length === 0) return [];
  const updates: SnapshotBindingUpdate[] = [];
  for (const frame of frames) {
    try {
      const parsed = JSON.parse(frame.data) as {
        runner_id?: unknown;
        payload?: {
          type?: unknown;
          receipt_replay?: unknown;
          event?: { binding?: unknown };
          receipt?: { result?: { binding?: unknown } };
        };
      };
      if (typeof parsed?.runner_id !== "string" || !parsed.runner_id) continue;
      const payload = parsed.payload;
      if (!payload || typeof payload.type !== "string") continue;
      const candidate =
        payload.type === "event"
          ? payload.event?.binding
          : payload.type === "receipt" && payload.receipt_replay !== true
            ? payload.receipt?.result?.binding
            : undefined;
      if (isRemoteBinding(candidate)) {
        updates.push({ runnerId: parsed.runner_id, binding: candidate });
      }
    } catch {
      // Ignore non-JSON frames; snapshot fallback handles full reconciliation.
    }
  }
  return updates;
}

/**
 * Upserts one or more binding updates into `RemoteSnapshot.sessions`, inserting
 * brand-new sessions at the front and updating changed fields in place.
 */
export function upsertSnapshotSessions(
  prev: RemoteSnapshot,
  updates: readonly SnapshotBindingUpdate[],
): RemoteSnapshot {
  if (updates.length === 0) return prev;
  let nextSessions: RemoteSession[] | null = null;
  const ensureMutable = (): RemoteSession[] => {
    if (nextSessions === null) nextSessions = [...prev.sessions];
    return nextSessions;
  };
  for (const update of updates) {
    const runnerRow = prev.runners.find((r) => r.runner_id === update.runnerId);
    const activeGen = runnerRow?.hello?.host_generation;
    if (
      typeof activeGen === "string" &&
      activeGen.length > 0 &&
      update.binding.host_generation !== activeGen
    ) {
      continue;
    }
    const list = nextSessions ?? prev.sessions;
    const idx = list.findIndex(
      (s) =>
        s.runner_id === update.runnerId &&
        s.binding.hub_session_id === update.binding.hub_session_id,
    );
    if (idx < 0) {
      const inserted: RemoteSession = {
        runner_id: update.runnerId,
        binding: update.binding,
        online: runnerRow?.online ?? true,
        ...(update.provider ? { provider: update.provider } : {}),
      };
      ensureMutable().unshift(inserted);
      continue;
    }
    const prevSession = list[idx]!;
    const prevBinding = prevSession.binding;
    const prevTitle =
      typeof (prevBinding as { title?: unknown }).title === "string"
        ? ((prevBinding as { title?: string }).title ?? "").trim()
        : "";
    const incomingTitle =
      typeof (update.binding as { title?: unknown }).title === "string"
        ? ((update.binding as { title?: string }).title ?? "").trim()
        : "";
    const nextBinding =
      incomingTitle === "" && prevTitle !== ""
        ? ({ ...update.binding, title: prevTitle } as RemoteBinding)
        : update.binding;
    const nextTitle = incomingTitle || prevTitle;
    if (
      prevBinding.host_generation !== nextBinding.host_generation ||
      prevBinding.provider_session_id !== nextBinding.provider_session_id ||
      prevBinding.control_connected !== nextBinding.control_connected ||
      prevBinding.execution_state !== nextBinding.execution_state ||
      prevBinding.current_turn_id !== nextBinding.current_turn_id ||
      prevBinding.workspace_path !== nextBinding.workspace_path ||
      prevTitle !== nextTitle ||
      (update.provider && prevSession.provider !== update.provider)
    ) {
      ensureMutable()[idx] = {
        ...prevSession,
        binding: nextBinding,
        ...(update.provider ? { provider: update.provider } : {}),
      };
    }
  }
  return nextSessions === null ? prev : { ...prev, sessions: nextSessions };
}
