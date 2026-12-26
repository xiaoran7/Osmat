/**
 * Osmat — HTTP 410 replay_gap recovery, Android loopback 401 token refresh retry, and SSE attach helpers (`productSseReplayRecovery.ts`).
 * Author: Tanner
 */
import {
  getAndroidLoopbackToken,
  isAndroidLoopbackRequestUrl,
  withAndroidLoopbackAuth,
} from './productAndroidBridge';

export const MAX_REPLAY_GAP_RESYNCS = 2;

function isAndroidLoopbackTokenRequiredError(
  status: number,
  data: Record<string, unknown> | null,
  url: string,
): boolean {
  return status === 401 && isAndroidLoopbackRequestUrl(url) && data?.code === 'LOOPBACK_TOKEN_REQUIRED';
}

function readLoopbackAuthTokenHeader(init: RequestInit): string {
  return new Headers(init.headers).get('X-Osmat-Token')?.trim() ?? '';
}

function tryBuildLoopbackTokenRetryInit(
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

async function readJsonObjectSafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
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

export async function fetchWithLoopbackTokenRetry(
  url: string,
  baseInit: RequestInit,
  doFetch: (targetUrl: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  const authedInit = withAndroidLoopbackAuth(url, baseInit);
  const res = await doFetch(url, authedInit);
  if (res.status !== 401 || !isAndroidLoopbackRequestUrl(url)) return res;
  const data = await readJsonObjectSafe(res.clone());
  if (!isAndroidLoopbackTokenRequiredError(res.status, data, url)) return res;
  const retryInit = tryBuildLoopbackTokenRetryInit(url, baseInit, readLoopbackAuthTokenHeader(authedInit));
  if (!retryInit) return res;
  return doFetch(url, retryInit);
}

export interface ReplayGapInfo {
  runId?: string;
  afterSeq: number;
  latestSeq?: number;
  oldestRetainedSeq?: number;
  nextSeq: number;
  resyncAttempt: number;
}

export type OnReplayGapCallback = (info: ReplayGapInfo) => Promise<void> | void;

interface ReplayGapBody {
  error?: unknown;
  resyncRequired?: unknown;
  runId?: unknown;
  latestSeq?: unknown;
  oldestRetainedSeq?: unknown;
}

function asNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function normalizeInitialSeq(initialLastSeq?: number): number {
  return typeof initialLastSeq === 'number' && Number.isSafeInteger(initialLastSeq) && initialLastSeq > 0
    ? initialLastSeq
    : 0;
}

export function buildAttachEventsUrl(eventsUrl: string, lastSeq: number): string {
  if (lastSeq <= 0) return eventsUrl;
  if (/([?&]after=)\d+/.test(eventsUrl)) {
    return eventsUrl.replace(/([?&]after=)\d+/, `$1${lastSeq}`);
  }
  return `${eventsUrl}${eventsUrl.includes('?') ? '&' : '?'}after=${lastSeq}`;
}

export function buildAttachEventsHeaders(lastSeq: number): Record<string, string> {
  return {
    Accept: 'text/event-stream',
    ...(lastSeq > 0 ? { 'Last-Event-ID': String(lastSeq) } : {}),
  };
}

export function waitAttachRetry(signal: AbortSignal, attempt: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const waitMs = Math.round(800 * 2 ** Math.min(attempt, 3) * (0.5 + Math.random() * 0.5));
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function parseReplayGapResponse(
  res: Response,
  currentLastSeq: number,
  resyncAttempt: number,
): Promise<ReplayGapInfo | null> {
  if (res.status !== 410) return null;
  let body: ReplayGapBody;
  try {
    body = (await res.json()) as ReplayGapBody;
  } catch {
    return null;
  }
  if (!body || body.error !== 'replay_gap' || body.resyncRequired !== true) return null;

  const latestSeq = asNonNegativeSafeInt(body.latestSeq);
  const oldestRetainedSeq = asNonNegativeSafeInt(body.oldestRetainedSeq);
  let nextSeq: number | undefined;
  if (latestSeq !== undefined && latestSeq > currentLastSeq) {
    nextSeq = latestSeq;
  } else if (oldestRetainedSeq !== undefined && oldestRetainedSeq > 0 && oldestRetainedSeq - 1 > currentLastSeq) {
    nextSeq = oldestRetainedSeq - 1;
  }
  if (nextSeq === undefined) return null;

  return {
    ...(typeof body.runId === 'string' && body.runId.trim() ? { runId: body.runId.trim() } : {}),
    afterSeq: currentLastSeq,
    ...(latestSeq !== undefined ? { latestSeq } : {}),
    ...(oldestRetainedSeq !== undefined ? { oldestRetainedSeq } : {}),
    nextSeq,
    resyncAttempt,
  };
}

export async function tryRecoverReplayGap(params: {
  res: Response;
  currentLastSeq: number;
  resyncCount: number;
  signal: AbortSignal;
  onReplayGap?: OnReplayGapCallback;
  onEventId?: (seq: number) => void;
}): Promise<{ recovered: true; nextSeq: number } | { recovered: false }> {
  if (params.res.status !== 410 || params.resyncCount >= MAX_REPLAY_GAP_RESYNCS) {
    return { recovered: false };
  }
  const info = await parseReplayGapResponse(params.res, params.currentLastSeq, params.resyncCount + 1);
  if (!info || params.signal.aborted) return { recovered: false };
  if (params.onReplayGap) {
    try {
      await params.onReplayGap(info);
    } catch {
      return { recovered: false };
    }
    if (params.signal.aborted) return { recovered: false };
  }
  params.onEventId?.(info.nextSeq);
  return { recovered: true, nextSeq: info.nextSeq };
}

export async function handleAttachNonOkResponse(params: {
  res: Response;
  currentLastSeq: number;
  replayGapResyncs: number;
  consecutiveFailures: number;
  totalAttempts: number;
  signal: AbortSignal;
  onReplayGap?: OnReplayGapCallback;
  onEventId?: (seq: number) => void;
}): Promise<{ action: 'retry_gap'; nextSeq: number } | { action: 'retry_backoff' } | { action: 'stop' }> {
  const { res, currentLastSeq, replayGapResyncs, consecutiveFailures, totalAttempts, signal, onReplayGap, onEventId } = params;
  if (res.status === 410 && totalAttempts < 7) {
    const recovered = await tryRecoverReplayGap({
      res,
      currentLastSeq,
      resyncCount: replayGapResyncs,
      signal,
      onReplayGap,
      onEventId,
    });
    if (recovered.recovered) return { action: 'retry_gap', nextSeq: recovered.nextSeq };
    return { action: 'stop' };
  }
  if ((res.status === 429 || res.status >= 500) && consecutiveFailures < 2 && totalAttempts < 7) {
    await waitAttachRetry(signal, consecutiveFailures);
    return { action: 'retry_backoff' };
  }
  return { action: 'stop' };
}

export async function runAttachActiveRunLoop<TEvent extends { type: string }>(params: {
  eventsUrl: string;
  sessionId: string;
  modelId: string;
  signal: AbortSignal;
  onEvent: (event: TEvent) => void;
  onEventId?: (seq: number) => void;
  onReplayGap?: OnReplayGapCallback;
  idleTimeoutMs?: number;
  initialLastSeq?: number;
  defaultIdleTimeoutMs: number;
  buildRequestInit: (url: string, lastSeq: number, signal: AbortSignal) => RequestInit;
  fetchWithTimeout: (url: string, init: RequestInit, timeoutMs: number) => Promise<Response>;
  consumeSse: (
    res: Response,
    fallbackSid: string,
    fallbackModel: string,
    emit: (ev: TEvent) => void,
    idleTimeoutMs?: number,
    onEventId?: (seq: number) => void,
  ) => Promise<void>;
}): Promise<boolean> {
  let lastSeq = normalizeInitialSeq(params.initialLastSeq);
  let sawTerminal = false;
  const wrappedEmit = (ev: TEvent) => {
    if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
    params.onEvent(ev);
  };
  let consecutiveFailures = 0;
  let replayGapResyncs = 0;
  let authRetried = false;
  for (let totalAttempts = 0; totalAttempts < 8; totalAttempts += 1) {
    if (params.signal.aborted) return false;
    const url = buildAttachEventsUrl(params.eventsUrl, lastSeq);
    const reqInit = params.buildRequestInit(url, lastSeq, params.signal);
    try {
      const res = await params.fetchWithTimeout(url, reqInit, 20_000);
      if (!res.ok) {
        if (res.status === 401 && !authRetried && isAndroidLoopbackRequestUrl(url) && totalAttempts < 7) {
          const data = await readJsonObjectSafe(res);
          if (isAndroidLoopbackTokenRequiredError(res.status, data, url)) {
            const failedToken = readLoopbackAuthTokenHeader(reqInit);
            const refreshed = getAndroidLoopbackToken(true);
            if (refreshed && refreshed !== failedToken) {
              authRetried = true;
              continue;
            }
          }
          return false;
        }
        const decision = await handleAttachNonOkResponse({
          res,
          currentLastSeq: lastSeq,
          replayGapResyncs,
          consecutiveFailures,
          totalAttempts,
          signal: params.signal,
          onReplayGap: params.onReplayGap,
          onEventId: params.onEventId,
        });
        if (decision.action === 'retry_gap') {
          replayGapResyncs += 1;
          lastSeq = decision.nextSeq;
          consecutiveFailures = 0;
          continue;
        }
        if (decision.action === 'retry_backoff') {
          consecutiveFailures += 1;
          continue;
        }
        return false;
      }
      await params.consumeSse(
        res,
        params.sessionId,
        params.modelId,
        wrappedEmit,
        params.idleTimeoutMs ?? params.defaultIdleTimeoutMs,
        (seq) => {
          if (seq > lastSeq) {
            lastSeq = seq;
            consecutiveFailures = 0;
            params.onEventId?.(seq);
          }
        },
      );
      if (sawTerminal) return true;
      if (params.signal.aborted || consecutiveFailures >= 2 || totalAttempts >= 7) return false;
      consecutiveFailures += 1;
      await waitAttachRetry(params.signal, consecutiveFailures - 1);
    } catch (err) {
      if (params.signal.aborted) return false;
      if (sawTerminal || consecutiveFailures >= 2 || totalAttempts >= 7) throw err;
      consecutiveFailures += 1;
      await waitAttachRetry(params.signal, consecutiveFailures - 1);
    }
  }
  return false;
}
