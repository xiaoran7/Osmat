/**
 * Osmat — HTTP 410 replay_gap recovery, Android loopback 401 token refresh retry, and SSE attach helpers (`productSseReplayRecovery.ts`).
 * Author: Tanner
 */
import type { HarnessMode, PermissionPolicy, WireDocumentAttachment, WireImageAttachment } from '@osmat/protocol';
import type { ConnectionRuntimeMode, ProductEffortLevel } from '../types/product';
import { isAndroidLoopbackRequestUrl } from './productAndroidBridge';
import {
  fetchWithAndroidLoopbackAuth,
  isAndroidLoopbackTokenRequiredError,
  readJsonObjectSafe,
  readLoopbackAuthTokenHeader,
  refreshAndroidLoopbackTokenSingleFlight,
} from './androidLoopbackFetch';

export {
  fetchWithAndroidLoopbackAuth,
  fetchWithAndroidLoopbackAuth as fetchWithLoopbackTokenRetry,
};

export const MAX_REPLAY_GAP_RESYNCS = 2;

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

export interface ReplayGapInfo {
  runId?: string;
  afterSeq: number;
  latestSeq?: number;
  oldestRetainedSeq?: number;
  nextSeq: number;
  resyncAttempt: number;
  finished?: boolean;
}

export type OnReplayGapCallback = (info: ReplayGapInfo) => Promise<void> | void;

interface ReplayGapBody {
  error?: unknown;
  resyncRequired?: unknown;
  runId?: unknown;
  latestSeq?: unknown;
  oldestRetainedSeq?: unknown;
  finished?: unknown;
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
    finished: body.finished === true,
  };
}

export async function tryRecoverReplayGap(params: {
  res: Response;
  currentLastSeq: number;
  resyncCount: number;
  signal: AbortSignal;
  onReplayGap?: OnReplayGapCallback;
  onEventId?: (seq: number) => void;
}): Promise<{ recovered: true; nextSeq: number; finished: boolean } | { recovered: false }> {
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
  return { recovered: true, nextSeq: info.nextSeq, finished: info.finished === true };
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
}): Promise<
  | { action: 'completed' }
  | { action: 'retry_gap'; nextSeq: number }
  | { action: 'retry_backoff' }
  | { action: 'stop' }
> {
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
    if (recovered.recovered) {
      return recovered.finished
        ? { action: 'completed' }
        : { action: 'retry_gap', nextSeq: recovered.nextSeq };
    }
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
            const refreshed = await refreshAndroidLoopbackTokenSingleFlight(failedToken);
            if (params.signal.aborted) return false;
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
        if (decision.action === 'completed') return true;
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
      if (sawTerminal) return true;
      if (consecutiveFailures >= 2 || totalAttempts >= 7) throw err;
      consecutiveFailures += 1;
      await waitAttachRetry(params.signal, consecutiveFailures - 1);
    }
  }
  return false;
}

export type SteerProductRunResult = boolean | 'payload_too_large' | undefined;

export interface ExpectedSteerRunConfig {
  modelId?: string;
  effort?: ProductEffortLevel;
  harnessMode?: HarnessMode;
  permissionPolicy?: PermissionPolicy;
}

export interface SteerActiveProductRunOptions {
  expectedConfig?: ExpectedSteerRunConfig;
  onRejected?: (errorCode?: string) => void;
}

export async function steerActiveProductRun(
  baseUrl: string, mode: ConnectionRuntimeMode, runId: string, text: string, images?: WireImageAttachment[], steerId?: string, documents?: WireDocumentAttachment[],
  options?: SteerActiveProductRunOptions,
): Promise<SteerProductRunResult> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return false;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/steer`;
  try {
    const res = await fetchWithAndroidLoopbackAuth(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18_000),
      body: JSON.stringify({
        message: text, images, ...(documents?.length ? { documents } : {}), steerId,
        ...(options?.expectedConfig ? { expectedConfig: options.expectedConfig } : {}),
      }),
    });
    if (res.status === 413) return 'payload_too_large';
    if (res.status >= 500) return undefined;
    if (!res.ok) {
      if (options?.onRejected) {
        const data = await res.json().catch(() => null) as { error?: unknown } | null;
        options.onRejected(typeof data?.error === 'string' ? data.error : undefined);
      }
      return false;
    }
    return true;
  } catch { return undefined; } // Delivery is unknown. Wait for the stream receipt instead of retrying.
}

export async function abortActiveProductRun(baseUrl: string, mode: ConnectionRuntimeMode, runId: string): Promise<boolean> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return true;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/abort`;
  try { return (await fetchWithAndroidLoopbackAuth(url, { method: 'POST', signal: AbortSignal.timeout(10_000) })).ok; }
  catch { return false; }
}

export interface ActiveRunDescriptor {
  runId: string;
  sessionId: string;
  compareGroupId?: string;
  modelId?: string;
  targetIndex?: number;
  userEntryId?: string;
  startedAt: string;
  finished: boolean;
  lastSeq: number;
  pendingApproval?: {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    input?: Record<string, unknown>;
    code: string;
    reason: string;
    risk: string;
  } | null;
}

export async function fetchActiveProductRuns(baseUrl: string, sessionId?: string, throwOnError = false): Promise<ActiveRunDescriptor[]> {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const url = `${baseUrl}/v1/runs/active${qs}`;
  try {
    const res = await fetchWithAndroidLoopbackAuth(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { runs?: ActiveRunDescriptor[] };
    return Array.isArray(data.runs) ? data.runs : [];
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}
