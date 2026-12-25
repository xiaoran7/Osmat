/**
 * Osmat — Web SSE Replay-Gap Recovery & Android Loopback 401 Token Refresh Helpers (`productSseRecovery.ts`).
 * Author: Tanner
 */
import {
  getAndroidLoopbackToken,
  isAndroidLoopbackRequestUrl,
  withAndroidLoopbackAuth,
} from './productAndroidBridge';

const MAX_REPLAY_GAP_RECOVERIES = 2;

export interface ReplayGapInfo {
  runId?: string;
  afterSeq?: number;
  oldestRetainedSeq?: number;
  latestSeq?: number;
  finished: boolean;
  nextAfterSeq: number | null;
}

type SseAttachHttpFailureAction =
  | { action: 'retry_auth' }
  | { action: 'retry_replay_gap'; nextLastSeq: number }
  | { action: 'retry_backoff' }
  | { action: 'stop' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNonNegativeSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function readJsonBodySafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isAndroidLoopbackTokenRequiredError(
  status: number,
  data: Record<string, unknown> | null,
  url: string,
): boolean {
  return status === 401 && isAndroidLoopbackRequestUrl(url) && data?.code === 'LOOPBACK_TOKEN_REQUIRED';
}

export function readLoopbackAuthTokenHeader(init: RequestInit): string {
  return new Headers(init.headers).get('X-Osmat-Token')?.trim() ?? '';
}

export function tryBuildLoopbackTokenRetryInit(
  url: string,
  baseInit: RequestInit,
  failedToken: string,
): RequestInit | null {
  if (!isAndroidLoopbackRequestUrl(url)) return null;
  const retryInit = withAndroidLoopbackAuth(url, baseInit, true);
  const nextToken = readLoopbackAuthTokenHeader(retryInit);
  if (!nextToken || nextToken === failedToken) return null;
  return retryInit;
}

export function parseReplayGapPayload(
  data: Record<string, unknown> | null,
  currentLastSeq: number,
): ReplayGapInfo | null {
  if (!data || data.error !== 'replay_gap') return null;
  const afterSeq = toNonNegativeSafeInt(data.afterSeq);
  const oldestRetainedSeq = toNonNegativeSafeInt(data.oldestRetainedSeq);
  const latestSeq = toNonNegativeSafeInt(data.latestSeq);
  const finished = data.finished === true;
  let candidate: number | null = null;
  if (oldestRetainedSeq !== null && oldestRetainedSeq > 0) {
    candidate = Math.max(oldestRetainedSeq - 1, 0);
  } else if (latestSeq !== null) {
    candidate = latestSeq;
  }
  const nextAfterSeq = candidate !== null && candidate > currentLastSeq ? candidate : null;
  return {
    ...(typeof data.runId === 'string' && data.runId ? { runId: data.runId } : {}),
    ...(afterSeq !== null ? { afterSeq } : {}),
    ...(oldestRetainedSeq !== null ? { oldestRetainedSeq } : {}),
    ...(latestSeq !== null ? { latestSeq } : {}),
    finished,
    nextAfterSeq,
  };
}

export function buildEventsUrlWithCursor(eventsUrl: string, lastSeq: number): string {
  if (lastSeq <= 0) return eventsUrl;
  if (/([?&]after=)\d+/.test(eventsUrl)) {
    return eventsUrl.replace(/([?&]after=)\d+/, `$1${lastSeq}`);
  }
  return `${eventsUrl}${eventsUrl.includes('?') ? '&' : '?'}after=${lastSeq}`;
}

export function waitForRetryBackoff(signal: AbortSignal, attempt: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const waitMs = Math.round(800 * 2 ** Math.min(attempt, 3) * (0.5 + Math.random() * 0.5));
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, waitMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('SSE header timed out', 'TimeoutError')), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, ctrl.signal]) : ctrl.signal;
  try {
    return await fetch(url, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function handleSseAttachHttpFailure(opts: {
  res: Response;
  url: string;
  failedToken: string;
  lastSeq: number;
  consecutiveFailures: number;
  totalAttempts: number;
  authRetried: boolean;
  replayGapCount: number;
  signal: AbortSignal;
  onReplayGap?: (gap: ReplayGapInfo) => Promise<void> | void;
}): Promise<SseAttachHttpFailureAction> {
  const { res, url, failedToken, lastSeq, consecutiveFailures, totalAttempts, authRetried, replayGapCount, signal, onReplayGap } = opts;

  if (res.status === 401 && !authRetried && isAndroidLoopbackRequestUrl(url) && totalAttempts < 7) {
    const data = await readJsonBodySafe(res);
    if (isAndroidLoopbackTokenRequiredError(res.status, data, url)) {
      const refreshed = getAndroidLoopbackToken(true);
      if (refreshed && refreshed !== failedToken) {
        return { action: 'retry_auth' };
      }
    }
    return { action: 'stop' };
  }

  if (res.status === 410) {
    const data = await readJsonBodySafe(res);
    const gap = parseReplayGapPayload(data, lastSeq);
    if (!gap) return { action: 'stop' };
    if (onReplayGap) {
      try {
        await onReplayGap(gap);
      } catch {
        /* ignore resync callback failure and proceed with cursor decision */
      }
    }
    if (signal.aborted || gap.finished) return { action: 'stop' };
    if (gap.nextAfterSeq === null || replayGapCount >= MAX_REPLAY_GAP_RECOVERIES || totalAttempts >= 7) {
      return { action: 'stop' };
    }
    return { action: 'retry_replay_gap', nextLastSeq: gap.nextAfterSeq };
  }

  if ((res.status === 429 || res.status >= 500) && consecutiveFailures < 2 && totalAttempts < 7) {
    return { action: 'retry_backoff' };
  }
  return { action: 'stop' };
}

export async function runAttachProductRunStreamLoop(params: {
  eventsUrl: string;
  signal: AbortSignal;
  initialLastSeq?: number;
  onEventId?: (seq: number) => void;
  onReplayGap?: (gap: ReplayGapInfo) => Promise<void> | void;
  hasSeenTerminal: () => boolean;
  consumeResponse: (res: Response, onSeq: (seq: number) => void) => Promise<void>;
}): Promise<boolean> {
  let lastSeq =
    typeof params.initialLastSeq === 'number' && Number.isSafeInteger(params.initialLastSeq) && params.initialLastSeq > 0
      ? params.initialLastSeq
      : 0;
  let consecutiveFailures = 0;
  let authRetried = false;
  let replayGapCount = 0;

  for (let totalAttempts = 0; totalAttempts < 8; totalAttempts += 1) {
    if (params.signal.aborted) return false;
    const url = buildEventsUrlWithCursor(params.eventsUrl, lastSeq);
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      ...(lastSeq > 0 ? { 'Last-Event-ID': String(lastSeq) } : {}),
    };
    const reqInit = withAndroidLoopbackAuth(url, { method: 'GET', headers, signal: params.signal });
    try {
      const res = await fetchWithHeaderTimeout(url, reqInit, 20_000);
      if (!res.ok) {
        const decision = await handleSseAttachHttpFailure({
          res,
          url,
          failedToken: readLoopbackAuthTokenHeader(reqInit),
          lastSeq,
          consecutiveFailures,
          totalAttempts,
          authRetried,
          replayGapCount,
          signal: params.signal,
          onReplayGap: params.onReplayGap,
        });
        if (decision.action === 'retry_auth') {
          authRetried = true;
          continue;
        }
        if (decision.action === 'retry_replay_gap') {
          lastSeq = decision.nextLastSeq;
          replayGapCount += 1;
          consecutiveFailures = 0;
          params.onEventId?.(lastSeq);
          continue;
        }
        if (decision.action === 'retry_backoff') {
          consecutiveFailures += 1;
          await waitForRetryBackoff(params.signal, consecutiveFailures - 1);
          continue;
        }
        return false;
      }
      await params.consumeResponse(res, (seq) => {
        if (seq > lastSeq) {
          lastSeq = seq;
          consecutiveFailures = 0;
          params.onEventId?.(seq);
        }
      });
      if (params.hasSeenTerminal()) return true;
      if (params.signal.aborted || consecutiveFailures >= 2 || totalAttempts >= 7) return false;
      consecutiveFailures += 1;
      await waitForRetryBackoff(params.signal, consecutiveFailures - 1);
    } catch (err) {
      if (params.signal.aborted) return false;
      if (params.hasSeenTerminal() || consecutiveFailures >= 2 || totalAttempts >= 7) throw err;
      consecutiveFailures += 1;
      await waitForRetryBackoff(params.signal, consecutiveFailures - 1);
    }
  }
  return false;
}
