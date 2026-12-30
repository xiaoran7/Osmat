/**
 * Cursor-Anchored Paginated Receipt Reconciliation (`local-runner-receipt-reconcile.ts`).
 * - Extracted as a cohesive helper module to keep `local-runner-direct.ts` and
 *   `local-runner-readback.ts` strictly `<= 800` lines.
 * - Reconciles pending `indeterminate` local runner receipts via bounded forward
 *   `GET /api/events` pagination with `snapshot_required` tail-window recovery.
 * Author: Tanner
 */
import { asObj, unwrapDaemonResult } from './local-runner-merge.js';
import { LOCAL_RUNNER_EVENTS_MAX_LIMIT } from './local-runner-protocol.js';
import type { LocalApiRequester, LocalCommandReceiptBuffer } from './local-runner-readback.js';

const RECONCILE_EVENTS_PAGE_LIMIT = 200;
const RECONCILE_MAX_PAGES = 8;
const RECONCILE_ANCHOR_LOOKBACK = 20;
const RECONCILE_FALLBACK_LOOKBACK = 400;
const RECONCILE_TAIL_LOOKBACK_INITIAL = 200;
const RECONCILE_TAIL_LOOKBACK_SHRUNK = 50;
const RECONCILE_MAX_TRACKED_SESSIONS = 200;

interface SessionReconcileProgress {
  resumeCursor: number;
  lastEarliestAnchor: number | null;
  lastLatestAnchor: number | null;
  clearEpoch: number;
}

const sessionProgressByBuffer = new WeakMap<LocalCommandReceiptBuffer, Map<string, SessionReconcileProgress>>();

function sessionProgressKey(runnerId: string, hubSessionId: string): string {
  return `${runnerId.trim()}\0${hubSessionId.trim()}`;
}

function getSessionProgress(
  receiptBuffer: LocalCommandReceiptBuffer,
  key: string,
): SessionReconcileProgress | null {
  const map = sessionProgressByBuffer.get(receiptBuffer);
  if (!map) return null;
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.clearEpoch !== receiptBuffer.getClearEpoch()) {
    map.clear();
    return null;
  }
  return entry;
}

function setSessionProgress(
  receiptBuffer: LocalCommandReceiptBuffer,
  key: string,
  progress: SessionReconcileProgress,
): void {
  let map = sessionProgressByBuffer.get(receiptBuffer);
  if (!map) {
    map = new Map<string, SessionReconcileProgress>();
    sessionProgressByBuffer.set(receiptBuffer, map);
  }
  if (map.has(key)) map.delete(key);
  map.set(key, progress);
  while (map.size > RECONCILE_MAX_TRACKED_SESSIONS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function clearSessionProgress(receiptBuffer: LocalCommandReceiptBuffer, key: string): void {
  sessionProgressByBuffer.get(receiptBuffer)?.delete(key);
}

function readNonNegativeSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function computeInitialCursor(anchorCursor: number | null, lightCursor: number): number {
  const safeLight = readNonNegativeSafeInt(lightCursor) ?? 0;
  if (anchorCursor !== null) {
    const clampedAnchor = safeLight > 0 ? Math.min(anchorCursor, safeLight) : anchorCursor;
    return Math.max(0, clampedAnchor - RECONCILE_ANCHOR_LOOKBACK);
  }
  return Math.max(0, safeLight - RECONCILE_FALLBACK_LOOKBACK);
}

function resolveStartCursor(params: {
  earliestAnchor: number | null;
  latestAnchor: number | null;
  earliestStart: number;
  latestStart: number | null;
  safeLight: number;
  progress: SessionReconcileProgress | null;
}): number {
  const { earliestAnchor, latestAnchor, earliestStart, latestStart, safeLight, progress } = params;
  if (!progress) return earliestStart;
  if (progress.resumeCursor < earliestStart) return earliestStart;
  if (safeLight > 0 && progress.resumeCursor > safeLight) return earliestStart;

  let start = progress.resumeCursor;
  if (
    earliestAnchor !== null &&
    (progress.lastEarliestAnchor === null || earliestAnchor < progress.lastEarliestAnchor) &&
    earliestStart < start
  ) {
    start = earliestStart;
  }
  if (
    latestAnchor !== null &&
    (progress.lastLatestAnchor === null || latestAnchor > progress.lastLatestAnchor) &&
    latestStart !== null &&
    latestStart < start
  ) {
    start = Math.max(earliestStart, latestStart);
  }
  return start;
}

function resolveNextEventCursor(unwrapped: Record<string, unknown>, rawEvents: unknown[], currentCursor: number): number {
  let nextCursor = readNonNegativeSafeInt(unwrapped.cursor) ?? currentCursor;
  for (const raw of rawEvents) {
    const eventCursor = readNonNegativeSafeInt(asObj(raw)?.cursor);
    if (eventCursor !== null && eventCursor > nextCursor) {
      nextCursor = eventCursor;
    }
  }
  return nextCursor;
}

export async function reconcilePendingLocalReceipts(params: {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  port: number;
  runnerId: string;
  hubSessionId: string;
  lightCursor: number;
  maxPages?: number;
  pageLimit?: number;
  signal?: AbortSignal;
  expectedClearEpoch?: number;
  onObservedCursor?: (cursor: number) => void;
}): Promise<void> {
  const {
    requestLocalApi,
    receiptBuffer,
    port,
    runnerId,
    hubSessionId,
    lightCursor,
    signal,
    onObservedCursor,
  } = params;
  const clearEpoch = params.expectedClearEpoch ?? receiptBuffer.getClearEpoch();
  const key = sessionProgressKey(runnerId, hubSessionId);
  if (receiptBuffer.getClearEpoch() !== clearEpoch) return;
  if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
    clearSessionProgress(receiptBuffer, key);
    return;
  }

  const maxPages = Math.max(1, Math.trunc(params.maxPages ?? RECONCILE_MAX_PAGES));
  const pageLimit = Math.max(
    1,
    Math.min(LOCAL_RUNNER_EVENTS_MAX_LIMIT, Math.trunc(params.pageLimit ?? RECONCILE_EVENTS_PAGE_LIMIT)),
  );
  const safeLight = readNonNegativeSafeInt(lightCursor) ?? 0;
  const { earliest: earliestAnchor, latest: latestAnchor } = receiptBuffer.getPendingAnchorRange(runnerId, hubSessionId);
  const earliestStart = computeInitialCursor(earliestAnchor, safeLight);
  const latestStart = latestAnchor !== null ? computeInitialCursor(latestAnchor, safeLight) : null;
  const existingProgress = getSessionProgress(receiptBuffer, key);

  let cursor = resolveStartCursor({
    earliestAnchor,
    latestAnchor,
    earliestStart,
    latestStart,
    safeLight,
    progress: existingProgress,
  });
  const reserveLatestPage = maxPages >= 2 && latestStart !== null && latestStart > cursor;
  const forwardMaxPages = reserveLatestPage ? maxPages - 1 : maxPages;
  let progressedCursor = cursor;
  let snapshotRequiredRetries = 0;
  let hitTerminalSnapshotRequired = false;

  for (let page = 0; page < forwardMaxPages; page += 1) {
    if (receiptBuffer.getClearEpoch() !== clearEpoch) return;
    if (signal?.aborted || !receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
      if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
        clearSessionProgress(receiptBuffer, key);
      }
      return;
    }
    const eventsRes = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${cursor}&limit=${pageLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (!eventsRes.ok || !eventsRes.json) return;

    const unwrapped = unwrapDaemonResult(eventsRes.json);
    if (!unwrapped) return;

    if (unwrapped.status === 'snapshot_required') {
      const snapObj = asObj(unwrapped.snapshot);
      const tailBaseCursor =
        readNonNegativeSafeInt(snapObj?.cursor) ??
        readNonNegativeSafeInt(unwrapped.cursor) ??
        safeLight;
      if (tailBaseCursor > 0) onObservedCursor?.(tailBaseCursor);
      if (snapshotRequiredRetries >= 2) {
        hitTerminalSnapshotRequired = true;
        break;
      }

      let lookback =
        snapshotRequiredRetries === 0 ? RECONCILE_TAIL_LOOKBACK_INITIAL : RECONCILE_TAIL_LOOKBACK_SHRUNK;
      let nextCursor = Math.max(0, tailBaseCursor - lookback);
      if (nextCursor <= cursor && snapshotRequiredRetries === 0) {
        snapshotRequiredRetries = 1;
        lookback = RECONCILE_TAIL_LOOKBACK_SHRUNK;
        nextCursor = Math.max(0, tailBaseCursor - lookback);
      }
      if (nextCursor <= cursor) {
        hitTerminalSnapshotRequired = true;
        break;
      }

      cursor = nextCursor;
      progressedCursor = nextCursor;
      snapshotRequiredRetries += 1;
      continue;
    }

    if (receiptBuffer.getClearEpoch() !== clearEpoch) return;
    const rawEvents = Array.isArray(unwrapped.events) ? unwrapped.events : [];
    if (rawEvents.length > 0) {
      receiptBuffer.ingestRawEventReceipts(runnerId, rawEvents, hubSessionId, clearEpoch);
    }

    const nextCursor = resolveNextEventCursor(unwrapped, rawEvents, cursor);
    if (nextCursor > 0) onObservedCursor?.(nextCursor);
    progressedCursor = Math.max(progressedCursor, nextCursor);

    if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
      clearSessionProgress(receiptBuffer, key);
      return;
    }
    if (rawEvents.length === 0 || nextCursor <= cursor) break;
    if (unwrapped.has_more === false) break;
    if (typeof unwrapped.has_more !== 'boolean' && rawEvents.length < pageLimit) break;

    cursor = nextCursor;
  }

  if (
    !hitTerminalSnapshotRequired &&
    reserveLatestPage &&
    latestStart !== null &&
    progressedCursor < latestStart &&
    !signal?.aborted &&
    receiptBuffer.getClearEpoch() === clearEpoch &&
    receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)
  ) {
    const latestRes = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${latestStart}&limit=${pageLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (latestRes.ok && latestRes.json) {
      const unwrapped = unwrapDaemonResult(latestRes.json);
      if (unwrapped) {
        if (unwrapped.status === 'snapshot_required') {
          const snapObj = asObj(unwrapped.snapshot);
          const tailBaseCursor =
            readNonNegativeSafeInt(snapObj?.cursor) ??
            readNonNegativeSafeInt(unwrapped.cursor) ??
            safeLight;
          if (tailBaseCursor > 0) onObservedCursor?.(tailBaseCursor);
        } else {
          const rawEvents = Array.isArray(unwrapped.events) ? unwrapped.events : [];
          if (rawEvents.length > 0) {
            receiptBuffer.ingestRawEventReceipts(runnerId, rawEvents, hubSessionId, clearEpoch);
          }
          const observed = resolveNextEventCursor(unwrapped, rawEvents, latestStart);
          if (observed > 0) onObservedCursor?.(observed);
        }
      }
    }
  }

  if (receiptBuffer.getClearEpoch() !== clearEpoch) return;
  if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
    clearSessionProgress(receiptBuffer, key);
    return;
  }
  if (hitTerminalSnapshotRequired) {
    clearSessionProgress(receiptBuffer, key);
    return;
  }
  const remainingRange = receiptBuffer.getPendingAnchorRange(runnerId, hubSessionId);
  setSessionProgress(receiptBuffer, key, {
    resumeCursor: progressedCursor,
    lastEarliestAnchor: remainingRange.earliest,
    lastLatestAnchor: remainingRange.latest,
    clearEpoch,
  });
}
