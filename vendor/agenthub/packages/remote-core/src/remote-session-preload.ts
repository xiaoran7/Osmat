import type {
  DiscoveryCandidate,
  RemoteCommandRecord,
  RemoteEvent,
  RemoteRequest,
  RemoteSession,
  RemoteSessionDetail,
} from "./remote-types.js";
import {
  fetchSessionDetailWithEvents,
  fetchSessionEventsSince,
  resolveSessionEventSyncPlan,
  type RemoteEventsBatchResponse,
} from "./remote-sse-sync.js";

export const SESSION_PRELOAD_LIMIT = 10;
export const SESSION_PRELOAD_TTL_MS = 45_000;
export const SESSION_PRELOAD_CONCURRENCY = 2;
export const SESSION_PRELOAD_DEBOUNCE_MS = 220;

export interface SessionCursorMeta {
  cursor: number;
  lastPolledGlobalCursor: number;
  replayEpoch: string | undefined;
}

export interface PreloadFreshnessEntry {
  fetchedAt: number;
  fingerprint: string;
}

export interface PreloadedWebSessionResult {
  sessionKey: string;
  runnerId: string;
  hubSessionId: string;
  detail: RemoteSessionDetail;
  events: RemoteEvent[];
  cursorMeta: SessionCursorMeta;
  fingerprint: string;
  fetchedAt: number;
}

interface SchedulerLike {
  postTask<T>(
    callback: () => T | Promise<T>,
    options?: {
      priority?: "user-blocking" | "user-visible" | "background";
      signal?: AbortSignal;
    },
  ): Promise<T>;
}

function isLiveWorkingState(
  state: RemoteSession["binding"]["execution_state"],
): boolean {
  return (
    state === "running" ||
    state === "awaiting_permission" ||
    state === "awaiting_input"
  );
}

function fallbackRecencyTier(session: RemoteSession): number {
  if (!session.online) return 1;
  if (!session.binding.control_connected) return 2;
  return isLiveWorkingState(session.binding.execution_state) ? 4 : 3;
}

export function buildSessionPreloadFingerprint(
  session: RemoteSession,
  candidate?: DiscoveryCandidate | undefined,
): string {
  const b = session.binding;
  return [
    b.execution_state,
    b.current_turn_id ?? "",
    b.host_generation,
    b.control_connected ? "1" : "0",
    candidate?.last_activity_at_ms ?? "",
  ].join("|");
}

/**
 * Selects up to `limit` bound sessions ordered by activity recency (newest first).
 * Active running/waiting sessions are boosted to `nowMs` so live turns are never
 * starved while discovery timestamps catch up.
 */
export function selectRecentPreloadSessions(
  sessions: readonly RemoteSession[],
  discovered: ReadonlyMap<string, DiscoveryCandidate>,
  limit = SESSION_PRELOAD_LIMIT,
  nowMs = Date.now(),
): RemoteSession[] {
  if (limit <= 0 || sessions.length === 0) return [];
  const ranked = sessions.map((session) => {
    const discKey = `${session.runner_id}/${session.binding.provider_session_id}`;
    const candidate = discovered.get(discKey);
    const rawStamp =
      typeof candidate?.last_activity_at_ms === "number" &&
      Number.isFinite(candidate.last_activity_at_ms) &&
      candidate.last_activity_at_ms > 0
        ? candidate.last_activity_at_ms
        : 0;
    const isLiveWork =
      session.online &&
      session.binding.control_connected &&
      isLiveWorkingState(session.binding.execution_state);
    const recencyMs = isLiveWork ? Math.max(rawStamp, nowMs) : rawStamp;
    return {
      session,
      recencyMs,
      tier: fallbackRecencyTier(session),
      key: `${session.runner_id}/${session.binding.hub_session_id}`,
    };
  });
  ranked.sort((a, b) => {
    if (b.recencyMs !== a.recencyMs) return b.recencyMs - a.recencyMs;
    if (b.tier !== a.tier) return b.tier - a.tier;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return ranked.slice(0, limit).map((item) => item.session);
}

/**
 * Runs background work at `background` priority using `scheduler.postTask()` when
 * supported, gracefully degrading to `setTimeout(..., 0)` in unsupported browsers.
 */
export function scheduleBackgroundTask<T>(
  callback: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error("request_aborted"));
  }
  const maybeScheduler = (globalThis as { scheduler?: Partial<SchedulerLike> })
    .scheduler;
  if (maybeScheduler && typeof maybeScheduler.postTask === "function") {
    return maybeScheduler
      .postTask(callback, {
        priority: "background",
        ...(signal ? { signal } : {}),
      })
      .catch((err) => {
        if (signal?.aborted) throw new Error("request_aborted");
        throw err;
      });
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("request_aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(new Error("request_aborted"));
        return;
      }
      Promise.resolve().then(callback).then(resolve, reject);
    }, 0);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface PreloadSingleSessionOptions {
  requestWithIdentity: RemoteRequest;
  session: RemoteSession;
  candidate?: DiscoveryCandidate | undefined;
  existingEvents?: RemoteEvent[] | undefined;
  existingMeta?: SessionCursorMeta | undefined;
  signal: AbortSignal;
  nowMs?: number | undefined;
}

export async function preloadSingleWebSession({
  requestWithIdentity,
  session,
  candidate,
  existingEvents,
  existingMeta,
  signal,
  nowMs = Date.now(),
}: PreloadSingleSessionOptions): Promise<PreloadedWebSessionResult | null> {
  if (signal.aborted) return null;
  const runnerId = session.runner_id;
  const hubSessionId = session.binding.hub_session_id;
  const sessionKey = `${runnerId}/${hubSessionId}`;

  const detail = await fetchSessionDetailWithEvents(
    requestWithIdentity,
    runnerId,
    hubSessionId,
    {
      after: existingMeta?.cursor,
      epoch: existingMeta?.replayEpoch,
      timeoutMs: 25000,
      signal,
      priority: "low",
    },
  );
  if (signal.aborted) return null;

  const resolvedSession: RemoteSession = detail.binding
    ? { ...session, binding: detail.binding }
    : session;
  const fingerprint = buildSessionPreloadFingerprint(
    resolvedSession,
    candidate,
  );

  let accumulated: RemoteEvent[] = existingEvents ? [...existingEvents] : [];
  let httpCursor = existingMeta?.cursor ?? 0;
  let lastPolledGlobalCursor = existingMeta?.lastPolledGlobalCursor ?? -1;
  const replayEpoch = existingMeta?.replayEpoch;

  if (
    lastPolledGlobalCursor >= 0 &&
    (detail.cursor < lastPolledGlobalCursor ||
      detail.replay_epoch !== replayEpoch)
  ) {
    accumulated = [];
    httpCursor = 0;
    lastPolledGlobalCursor = -1;
  }

  if (
    detail.cursor > lastPolledGlobalCursor ||
    (lastPolledGlobalCursor < 0 && httpCursor === 0) ||
    detail.events_truncated === true
  ) {
    const epochQuery =
      detail.replay_epoch === undefined
        ? ""
        : `&epoch=${encodeURIComponent(detail.replay_epoch)}`;
    const { jumpToResume, embeddedTruncated, startCursor, initialBatch } =
      resolveSessionEventSyncPlan(detail, httpCursor);
    if (jumpToResume) {
      accumulated = [];
      if (embeddedTruncated) {
        httpCursor = 0;
        lastPolledGlobalCursor = -1;
      }
    }
    const result = await fetchSessionEventsSince({
      requestPage: (after) =>
        requestWithIdentity<RemoteEventsBatchResponse>(
          `/events?runner=${encodeURIComponent(runnerId)}&hub=${encodeURIComponent(hubSessionId)}&after=${after}${epochQuery}`,
          undefined,
          25000,
          undefined,
          signal,
          "low",
        ),
      getAccumulated: () => accumulated,
      setAccumulated: (next) => {
        accumulated = next;
      },
      startCursor,
      resume: detail.resume,
      isStopped: () => signal.aborted,
      onTruncatedReset: () => {
        httpCursor = 0;
        lastPolledGlobalCursor = -1;
      },
      initialBatch,
    });
    if (signal.aborted) return null;
    httpCursor =
      result.truncatedReset || embeddedTruncated
        ? result.nextHttpCursor
        : Math.max(httpCursor, result.nextHttpCursor);
  }

  return {
    sessionKey,
    runnerId,
    hubSessionId,
    detail,
    events: accumulated,
    cursorMeta: {
      cursor: httpCursor,
      lastPolledGlobalCursor: detail.cursor,
      replayEpoch: detail.replay_epoch,
    },
    fingerprint,
    fetchedAt: nowMs,
  };
}

export interface RunRecentPreloadBatchOptions {
  sessions: readonly RemoteSession[];
  discovered: ReadonlyMap<string, DiscoveryCandidate>;
  requestWithIdentity: RemoteRequest;
  getSelectedKey: () => string;
  getExistingEvents: (sessionKey: string) => RemoteEvent[] | undefined;
  getExistingCursorMeta: (sessionKey: string) => SessionCursorMeta | undefined;
  freshness: Map<string, PreloadFreshnessEntry>;
  inFlight: Set<string>;
  onLoaded: (result: PreloadedWebSessionResult) => void;
  signal: AbortSignal;
  limit?: number | undefined;
  concurrency?: number | undefined;
  ttlMs?: number | undefined;
  now?: (() => number) | undefined;
}

export async function runRecentSessionPreloadBatch({
  sessions,
  discovered,
  requestWithIdentity,
  getSelectedKey,
  getExistingEvents,
  getExistingCursorMeta,
  freshness,
  inFlight,
  onLoaded,
  signal,
  limit = SESSION_PRELOAD_LIMIT,
  concurrency = SESSION_PRELOAD_CONCURRENCY,
  ttlMs = SESSION_PRELOAD_TTL_MS,
  now = () => Date.now(),
}: RunRecentPreloadBatchOptions): Promise<number> {
  const nowMs = now();
  const targets = selectRecentPreloadSessions(
    sessions,
    discovered,
    limit,
    nowMs,
  );
  const queue: Array<{
    session: RemoteSession;
    candidate: DiscoveryCandidate | undefined;
    sessionKey: string;
  }> = [];

  for (const session of targets) {
    const sessionKey = `${session.runner_id}/${session.binding.hub_session_id}`;
    if (sessionKey === getSelectedKey()) continue;
    if (inFlight.has(sessionKey)) continue;
    const candidate = discovered.get(
      `${session.runner_id}/${session.binding.provider_session_id}`,
    );
    const fp = buildSessionPreloadFingerprint(session, candidate);
    const prev = freshness.get(sessionKey);
    const hasCachedEvents = getExistingEvents(sessionKey) !== undefined;
    const hasCursorMeta = getExistingCursorMeta(sessionKey) !== undefined;
    if (
      prev &&
      hasCachedEvents &&
      hasCursorMeta &&
      nowMs - prev.fetchedAt < ttlMs &&
      prev.fingerprint === fp
    ) {
      continue;
    }
    queue.push({ session, candidate, sessionKey });
  }

  if (queue.length === 0) return 0;

  let cursorIndex = 0;
  let completed = 0;
  let authStopped = false;
  const workerCount = Math.max(1, Math.min(concurrency, queue.length));

  const worker = async () => {
    while (!signal.aborted && !authStopped) {
      const idx = cursorIndex++;
      if (idx >= queue.length) break;
      const item = queue[idx]!;
      const { session, candidate, sessionKey } = item;
      if (sessionKey === getSelectedKey()) continue;
      if (inFlight.has(sessionKey)) continue;
      inFlight.add(sessionKey);
      try {
        const result = await scheduleBackgroundTask(
          () =>
            preloadSingleWebSession({
              requestWithIdentity,
              session,
              candidate,
              existingEvents: getExistingEvents(sessionKey),
              existingMeta: getExistingCursorMeta(sessionKey),
              signal,
              nowMs: now(),
            }),
          signal,
        );
        if (result && !signal.aborted) {
          freshness.set(sessionKey, {
            fetchedAt: result.fetchedAt,
            fingerprint: result.fingerprint,
          });
          onLoaded(result);
          completed += 1;
        }
      } catch (err) {
        if (err instanceof Error && err.message === "authentication_required") {
          authStopped = true;
        }
        // Best-effort background preload: never surface transient errors to UI.
      } finally {
        inFlight.delete(sessionKey);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return completed;
}

export type { RemoteCommandRecord };
