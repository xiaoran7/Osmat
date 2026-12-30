/**
 * Local-Direct `/api/events` Bounded Pagination (`local-runner-events-pagination.ts`).
 * - Aligns `/api/events` page cap with Runner `RemoteJournal::events_after` (256 rows max).
 * - Skips session-filtered empty pages server-side (bounded to 8 raw pages / 2048 raw events)
 *   so cursors always advance past other-session traffic without triggering web
 *   `history_cursor_stalled` or infinite client polling.
 * Author: Tanner
 */
import { unwrapDaemonResult } from './local-runner-merge.js';
import {
  LOCAL_RUNNER_EVENTS_MAX_LIMIT,
  translateLocalEventsResponse,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import {
  clientAbortedHttpResult,
  type LocalApiRequester,
  type LocalCommandReceiptBuffer,
} from './local-runner-readback.js';

const MAX_EMPTY_FILTERED_EVENT_PAGES = 8;

export interface FetchLocalEventsPaginatedOptions {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  port: number;
  localId: string;
  afterCursor: number;
  limit: number;
  hubSessionId?: string;
  signal?: AbortSignal;
  expectedClearEpoch?: number;
  onSnapshotRequired?: () => void;
}

export async function fetchLocalEventsPaginated(
  options: FetchLocalEventsPaginatedOptions,
): Promise<LocalDirectHttpResult> {
  const {
    requestLocalApi,
    receiptBuffer,
    port,
    localId,
    afterCursor,
    limit,
    hubSessionId,
    signal,
    onSnapshotRequired,
  } = options;
  const clampedLimit = Math.max(
    1,
    Math.min(
      LOCAL_RUNNER_EVENTS_MAX_LIMIT,
      Number.isFinite(limit) ? Math.trunc(limit) : LOCAL_RUNNER_EVENTS_MAX_LIMIT,
    ),
  );
  const cleanHub = hubSessionId?.trim() || undefined;
  const clearEpoch = options.expectedClearEpoch ?? receiptBuffer.getClearEpoch();
  let pageAfter = Math.max(0, Number.isFinite(afterCursor) ? Math.trunc(afterCursor) : 0);

  for (let page = 0; ; page += 1) {
    if (signal?.aborted) return clientAbortedHttpResult(page === 0);
    const res = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${pageAfter}&limit=${clampedLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (res.status === 499 || signal?.aborted) return clientAbortedHttpResult(false);
    if (!res.ok || !res.json) return { handled: false, status: res.status || 502, body: {} };

    const unwrapped = unwrapDaemonResult(res.json);
    if (Array.isArray(unwrapped?.events)) {
      receiptBuffer.ingestRawEventReceipts(localId, unwrapped.events, cleanHub, clearEpoch);
    }

    const translated = translateLocalEventsResponse(res.json, localId, pageAfter, clampedLimit, cleanHub);
    if (translated.body.snapshot_required === true) {
      onSnapshotRequired?.();
      return translated;
    }

    const events = Array.isArray(translated.body.events) ? translated.body.events : [];
    const hasMore = translated.body.has_more === true;
    const nextCursor =
      typeof translated.body.cursor === 'number' && Number.isFinite(translated.body.cursor)
        ? translated.body.cursor
        : pageAfter;

    if (!cleanHub || events.length > 0 || !hasMore) {
      return translated;
    }
    if (nextCursor <= pageAfter || page + 1 >= MAX_EMPTY_FILTERED_EVENT_PAGES) {
      onSnapshotRequired?.();
      return {
        ...translated,
        body: {
          ...translated.body,
          truncated: true,
          snapshot_required: true,
          has_more: false,
        },
      };
    }
    pageAfter = nextCursor;
  }
}
