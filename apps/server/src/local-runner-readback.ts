/**
 * Local-Direct Readback, System Status & Command Receipt Buffer (`local-runner-readback.ts`).
 * - Extracted from `local-runner-direct.ts` to keep every file strictly `<= 800` lines.
 * - Provides `LocalCommandReceiptBuffer` (bounded in-memory ring buffer) for local commandId
 *   reconciliation and `fetchLocalSessionDetailFallback` `commands` population.
 * - Implements `readSessionDirect` (via `GET /api/events` + `GET /api/snapshot`) and
 *   `systemStatusDirect` (via `GET /api/status`) with `AbortSignal` forwarding.
 * Author: Tanner
 */
import { validateAndEnrichReadSessionPage } from './cross-device-session-helpers.js';
import { asObj, unwrapDaemonResult } from './local-runner-merge.js';
import {
  extractReceiptsFromRawEvents,
  isHostGenerationMismatchCode,
  isIndeterminateHttpStatus,
  normalizeReceiptStatus,
  PRE_DELIVERY_LOCAL_ERROR_CODES,
  translateLocalEventsResponse,
  translateLocalExecuteResponse,
  type LocalDirectHttpResult,
  type LocalExecuteTranslation,
  type LocalReceiptStatus,
} from './local-runner-protocol.js';
import {
  collectRepliesAndLatestState,
  type LocalReplyDeltaCache,
} from './local-runner-reply-assembler.js';

import {
  AbortScope,
  clientAbortedHttpResult,
  combineAbortSignals,
  fetchLocalCsrfToken,
  parseCsrfTokenFromHtml,
  requestLocalApiWithTokens,
  type LocalApiRequester,
  type LocalApiResponse,
} from './local-runner-http.js';

export type { LocalApiRequester, LocalApiResponse, LocalReceiptStatus };
export {
  AbortScope,
  clientAbortedHttpResult,
  combineAbortSignals,
  fetchLocalCsrfToken,
  parseCsrfTokenFromHtml,
  requestLocalApiWithTokens,
};

export interface LocalCommandReceiptRecord {
  client_cmd_id: string;
  hub_session_id: string;
  runner_id: string;
  status: LocalReceiptStatus;
  anchor_cursor?: number;
  host_generation?: string | null;
  command?: Record<string, unknown>;
  code?: string;
  message?: string;
  error?: string;
  recorded_at: number;
  receipt?: Record<string, unknown>;
}

const DEFAULT_RECEIPT_BUFFER_CAPACITY = 200;
const READ_SESSION_EVENTS_LIMIT = 200;
const TERMINAL_RECEIPT_RANK = 3;
const RECEIPT_STATUS_RANK: Record<LocalReceiptStatus, number> = {
  indeterminate: 0,
  accepted: 1,
  running: 2,
  succeeded: 3,
  failed: 3,
  rejected: 3,
  cancelled: 3,
};

export class LocalCommandReceiptBuffer {
  private readonly maxEntries: number;
  private readonly byCmdId = new Map<string, LocalCommandReceiptRecord>();
  private clearEpoch = 0;

  constructor(maxEntries = DEFAULT_RECEIPT_BUFFER_CAPACITY) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  private makeKey(runnerId: string, commandId: string): string {
    return `${runnerId}\0${commandId}`;
  }

  public record(
    entry: Omit<LocalCommandReceiptRecord, 'recorded_at'> & { recorded_at?: number },
    expectedClearEpoch?: number,
  ): boolean {
    if (expectedClearEpoch !== undefined && expectedClearEpoch !== this.clearEpoch) return false;
    const cmdId = entry.client_cmd_id.trim();
    const cleanRunner = entry.runner_id.trim();
    if (!cmdId || !cleanRunner) return false;
    const key = this.makeKey(cleanRunner, cmdId);
    const existing = this.byCmdId.get(key);
    const incomingHub = entry.hub_session_id.trim();
    if (existing) {
      if (existing.hub_session_id && incomingHub && incomingHub !== existing.hub_session_id) {
        return false;
      }
      const existingRank = RECEIPT_STATUS_RANK[existing.status];
      const incomingRank = RECEIPT_STATUS_RANK[entry.status];
      if (incomingRank < existingRank) return false;
      if (existingRank >= TERMINAL_RECEIPT_RANK && entry.status !== existing.status) return false;
    }
    const incomingAnchor =
      typeof entry.anchor_cursor === 'number' && Number.isSafeInteger(entry.anchor_cursor) && entry.anchor_cursor >= 0
        ? entry.anchor_cursor
        : undefined;
    const existingAnchor =
      typeof existing?.anchor_cursor === 'number' && Number.isSafeInteger(existing.anchor_cursor) && existing.anchor_cursor >= 0
        ? existing.anchor_cursor
        : undefined;
    const anchorCursor =
      entry.status === 'indeterminate'
        ? incomingAnchor !== undefined && existingAnchor !== undefined
          ? Math.min(incomingAnchor, existingAnchor)
          : (incomingAnchor ?? existingAnchor)
        : undefined;
    const normalized: LocalCommandReceiptRecord = {
      ...entry,
      client_cmd_id: cmdId,
      hub_session_id: existing?.hub_session_id || incomingHub,
      runner_id: cleanRunner,
      anchor_cursor: anchorCursor,
      ...(entry.host_generation !== undefined
        ? { host_generation: entry.host_generation }
        : existing?.host_generation !== undefined
          ? { host_generation: existing.host_generation }
          : {}),
      ...(entry.command !== undefined
        ? { command: entry.command }
        : existing?.command !== undefined
          ? { command: existing.command }
          : {}),
      recorded_at: entry.recorded_at ?? Date.now(),
    };
    if (existing) {
      this.byCmdId.delete(key);
    }
    this.byCmdId.set(key, normalized);
    while (this.byCmdId.size > this.maxEntries) {
      const oldestKey = this.byCmdId.keys().next().value;
      if (oldestKey === undefined) break;
      this.byCmdId.delete(oldestKey);
    }
    return true;
  }

  public get(runnerId: string, commandId: string): LocalCommandReceiptRecord | null {
    const cleanRunner = runnerId.trim();
    const cmdId = commandId.trim();
    if (!cleanRunner || !cmdId) return null;
    const buffered = this.byCmdId.get(this.makeKey(cleanRunner, cmdId));
    if (!buffered || buffered.runner_id !== cleanRunner) return null;
    return buffered;
  }

  public listForSession(runnerId: string, hubSessionId: string): Array<Record<string, unknown>> {
    const cleanRunner = runnerId.trim();
    const cleanHub = hubSessionId.trim();
    if (!cleanHub) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const rec of this.byCmdId.values()) {
      if (rec.hub_session_id !== cleanHub) continue;
      if (cleanRunner && rec.runner_id && rec.runner_id !== cleanRunner) continue;
      const receiptObj = rec.receipt;
      const receiptResult = receiptObj ? asObj(receiptObj.result) : null;
      const receiptCode =
        rec.code ??
        (typeof receiptObj?.code === 'string' && receiptObj.code.trim() ? receiptObj.code.trim() : undefined);
      const receiptMessage =
        rec.message ??
        (typeof receiptObj?.message === 'string' && receiptObj.message.trim() ? receiptObj.message.trim() : undefined);
      const isNonErrorStatus =
        rec.status === 'accepted' || rec.status === 'running' || rec.status === 'succeeded';
      const receiptError =
        rec.error ??
        (typeof receiptObj?.error === 'string' && receiptObj.error.trim() ? receiptObj.error.trim() : undefined) ??
        (!isNonErrorStatus ? receiptCode : undefined);
      out.push({
        command: {
          client_cmd_id: rec.client_cmd_id,
          hub_session_id: rec.hub_session_id,
          host_generation: rec.host_generation ?? null,
          command: rec.command ? { ...rec.command } : { action: 'unknown' },
        },
        receipt: {
          client_cmd_id: rec.client_cmd_id,
          status: rec.status,
          ...(receiptCode ? { code: receiptCode } : {}),
          ...(receiptMessage ? { message: receiptMessage } : {}),
          ...(receiptError ? { error: receiptError } : {}),
          ...(receiptResult ? { result: receiptResult } : {}),
        },
      });
    }
    return out;
  }

  public hasPendingIndeterminate(runnerId: string, hubSessionId: string): boolean {
    const cleanRunner = runnerId.trim();
    const cleanHub = hubSessionId.trim();
    if (!cleanHub) return false;
    for (const rec of this.byCmdId.values()) {
      if (rec.status !== 'indeterminate') continue;
      if (rec.hub_session_id !== cleanHub) continue;
      if (cleanRunner && rec.runner_id && rec.runner_id !== cleanRunner) continue;
      return true;
    }
    return false;
  }

  public getPendingAnchorRange(runnerId: string, hubSessionId: string): { earliest: number | null; latest: number | null } {
    const cleanRunner = runnerId.trim();
    const cleanHub = hubSessionId.trim();
    if (!cleanHub) return { earliest: null, latest: null };
    let earliest: number | null = null;
    let latest: number | null = null;
    for (const rec of this.byCmdId.values()) {
      if (rec.status !== 'indeterminate' || rec.hub_session_id !== cleanHub) continue;
      if (cleanRunner && rec.runner_id && rec.runner_id !== cleanRunner) continue;
      if (typeof rec.anchor_cursor === 'number' && Number.isSafeInteger(rec.anchor_cursor) && rec.anchor_cursor >= 0) {
        earliest = earliest === null ? rec.anchor_cursor : Math.min(earliest, rec.anchor_cursor);
        latest = latest === null ? rec.anchor_cursor : Math.max(latest, rec.anchor_cursor);
      }
    }
    return { earliest, latest };
  }

  public getEarliestPendingAnchorCursor(runnerId: string, hubSessionId: string): number | null {
    return this.getPendingAnchorRange(runnerId, hubSessionId).earliest;
  }

  public ingestRawEventReceipts(
    runnerId: string,
    rawEvents: unknown[],
    fallbackHubSessionId?: string,
    expectedClearEpoch?: number,
  ): number {
    if (expectedClearEpoch !== undefined && expectedClearEpoch !== this.clearEpoch) return 0;
    const cleanRunner = runnerId.trim();
    if (!cleanRunner) return 0;
    const extracted = extractReceiptsFromRawEvents(rawEvents, fallbackHubSessionId);
    let ingested = 0;
    for (const item of extracted) {
      const recorded = this.record({
        client_cmd_id: item.client_cmd_id,
        hub_session_id: item.hub_session_id,
        runner_id: cleanRunner,
        status: item.status,
        ...(item.code ? { code: item.code } : {}),
        ...(item.message ? { message: item.message } : {}),
        ...(item.error ? { error: item.error } : {}),
        receipt: item.receipt,
      }, expectedClearEpoch);
      if (recorded) ingested += 1;
    }
    return ingested;
  }

  public clear(): void {
    this.byCmdId.clear();
    this.clearEpoch += 1;
  }

  public getClearEpoch(): number {
    return this.clearEpoch;
  }
}

function isRetryableLocalExecuteError(result: LocalDirectHttpResult): boolean {
  const body = result.body;
  if (result.status === 503 && body.pre_delivery === true) return true;
  if (result.status === 409) {
    const receiptObj = asObj(body.receipt);
    const code =
      typeof receiptObj?.code === 'string' && receiptObj.code.trim()
        ? receiptObj.code.trim()
        : typeof body.error === 'string' && body.error.trim()
          ? body.error.trim()
          : undefined;
    const error =
      typeof receiptObj?.error === 'string' && receiptObj.error.trim()
        ? receiptObj.error.trim()
        : typeof body.error === 'string' && body.error.trim()
          ? body.error.trim()
          : undefined;
    if (isHostGenerationMismatchCode(code) || isHostGenerationMismatchCode(error)) return true;
  }
  return false;
}

export function recordTranslatedLocalExecuteReceipt(params: {
  buffer: LocalCommandReceiptBuffer;
  runnerId: string;
  hubSessionId: unknown;
  clientCmdId: unknown;
  hostGeneration?: unknown;
  command?: unknown;
  anchorCursor?: number;
  expectedClearEpoch?: number;
  result: LocalDirectHttpResult;
}): void {
  const cmdId = typeof params.clientCmdId === 'string' ? params.clientCmdId.trim() : '';
  if (!cmdId) return;
  const body = params.result.body;
  const receiptObj = asObj(body.receipt);
  const hubSessionId =
    typeof receiptObj?.hub_session_id === 'string' && receiptObj.hub_session_id.trim()
      ? receiptObj.hub_session_id.trim()
      : typeof params.hubSessionId === 'string'
        ? params.hubSessionId.trim()
        : '';
  const hostGeneration =
    typeof params.hostGeneration === 'string' && params.hostGeneration.trim()
      ? params.hostGeneration.trim()
      : null;
  const commandObj = asObj(params.command);
  const meta = {
    ...(params.hostGeneration !== undefined ? { host_generation: hostGeneration } : {}),
    ...(commandObj ? { command: { ...commandObj } } : {}),
  };

  const receiptStatus = normalizeReceiptStatus(receiptObj?.status);
  if (body.ok === true) {
    params.buffer.record({
      client_cmd_id: cmdId,
      hub_session_id: hubSessionId,
      runner_id: params.runnerId,
      status: receiptStatus === 'running' || receiptStatus === 'succeeded' ? receiptStatus : 'accepted',
      ...meta,
      ...(receiptObj ? { receipt: receiptObj } : {}),
    }, params.expectedClearEpoch);
    return;
  }

  if (isRetryableLocalExecuteError(params.result)) return;

  const isIndeterminate =
    body.indeterminate === true ||
    body.error === 'indeterminate' ||
    body.error === 'command_outcome_unknown' ||
    isIndeterminateHttpStatus(params.result.status);
  const nonOkStatus: LocalReceiptStatus = isIndeterminate
    ? 'indeterminate'
    : receiptStatus === 'failed' || receiptStatus === 'cancelled'
      ? receiptStatus
      : 'rejected';
  const code =
    typeof receiptObj?.code === 'string' && receiptObj.code.trim()
      ? receiptObj.code.trim()
      : typeof body.error === 'string' && body.error.trim()
        ? body.error.trim()
        : undefined;
  const message =
    typeof body.message === 'string' && body.message.trim()
      ? body.message.trim()
      : typeof receiptObj?.message === 'string' && receiptObj.message.trim()
        ? receiptObj.message.trim()
        : undefined;
  const error =
    typeof receiptObj?.error === 'string' && receiptObj.error.trim()
      ? receiptObj.error.trim()
      : typeof body.error === 'string' && body.error.trim()
        ? body.error.trim()
        : undefined;

  params.buffer.record({
    client_cmd_id: cmdId,
    hub_session_id: hubSessionId,
    runner_id: params.runnerId,
    status: nonOkStatus,
    ...(isIndeterminate &&
    typeof params.anchorCursor === 'number' &&
    Number.isSafeInteger(params.anchorCursor) &&
    params.anchorCursor >= 0
      ? { anchor_cursor: params.anchorCursor }
      : {}),
    ...meta,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(error ? { error } : {}),
    ...(receiptObj ? { receipt: receiptObj } : {}),
  }, params.expectedClearEpoch);
}

function resolveBindingState(binding: Record<string, unknown> | null, inferredState: string | null): string {
  if (binding) {
    for (const candidate of [binding.execution_state, binding.state, binding.status]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
    if (typeof binding.active_turn_id === 'string' && binding.active_turn_id.trim()) {
      return 'running';
    }
    return inferredState ?? 'idle';
  }
  return inferredState ?? 'idle';
}

export async function readSessionDirect(params: {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  replyDeltaCache?: LocalReplyDeltaCache;
  port: number;
  runnerId: string;
  hubSessionId: string;
  after: number;
  commandId?: string;
  signal?: AbortSignal;
  expectedClearEpoch?: number;
}): Promise<LocalDirectHttpResult> {
  const { requestLocalApi, receiptBuffer, replyDeltaCache, port, runnerId, hubSessionId, after, commandId, signal } = params;
  if (signal?.aborted) return clientAbortedHttpResult(true);
  const clearEpoch = params.expectedClearEpoch ?? receiptBuffer.getClearEpoch();

  const cleanHub = hubSessionId.trim();
  const cleanCmdId = commandId?.trim() ?? '';
  const limit = READ_SESSION_EVENTS_LIMIT;

  const [eventsRes, snapRes] = await Promise.all([
    requestLocalApi(port, 'GET', `/api/events?after=${Math.max(0, Math.trunc(after))}&limit=${limit}`, undefined, 5_000, signal),
    requestLocalApi(port, 'GET', '/api/snapshot', undefined, 5_000, signal),
  ]);

  if (eventsRes.status === 499 || snapRes.status === 499 || signal?.aborted) {
    return clientAbortedHttpResult(false);
  }
  if (!eventsRes.ok) {
    return {
      handled: true,
      status: eventsRes.status || 502,
      body: {
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: 'local_runner_unavailable',
        message: snapRes.ok
          ? 'Failed to read local osmat-runner events.'
          : 'Failed to read local osmat-runner events and snapshot.',
      },
    };
  }

  const eventsTranslated = translateLocalEventsResponse(eventsRes.json, runnerId, after, limit, cleanHub);
  const eventsObj = unwrapDaemonResult(eventsRes.json);
  const snapObj = snapRes.ok ? unwrapDaemonResult(snapRes.json) : null;
  const rawEvents = Array.isArray(eventsObj?.events) ? eventsObj.events : [];
  const hasMore = eventsTranslated.body.has_more === true;

  const sessions = Array.isArray(snapObj?.sessions)
    ? snapObj.sessions.map(asObj).filter((s): s is Record<string, unknown> => Boolean(s))
    : [];
  const binding = sessions.find((s) => String(s.hub_session_id ?? '') === cleanHub) ?? null;

  const isSnapshotReset =
    eventsTranslated.body.snapshot_required === true ||
    eventsTranslated.body.truncated === true;
  if (isSnapshotReset) {
    const resetCursor =
      typeof eventsTranslated.body.cursor === 'number' && Number.isSafeInteger(eventsTranslated.body.cursor)
        ? eventsTranslated.body.cursor
        : undefined;
    replyDeltaCache?.clearSession(runnerId, cleanHub, resetCursor);
  }
  const frames = Array.isArray(eventsTranslated.body.events)
    ? (eventsTranslated.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>)
    : [];
  const { replies, inferredState } = collectRepliesAndLatestState(frames, {
    runnerId,
    hubSessionId: cleanHub,
    deltaCache: replyDeltaCache,
    after,
  });

  receiptBuffer.ingestRawEventReceipts(runnerId, rawEvents, cleanHub, clearEpoch);

  let receiptMatch: { status: LocalReceiptStatus; code?: string } | null = null;
  if (cleanCmdId) {
    const buffered = receiptBuffer.get(runnerId, cleanCmdId);
    if (buffered && (!buffered.hub_session_id || buffered.hub_session_id === cleanHub)) {
      receiptMatch = { status: buffered.status, ...(buffered.code ? { code: buffered.code } : {}) };
    }
  }

  const hasSessionReceipts = receiptBuffer.listForSession(runnerId, cleanHub).length > 0;
  if (!binding && frames.length === 0 && !receiptMatch && !hasSessionReceipts && snapRes.ok && !hasMore) {
    return {
      handled: true,
      status: 404,
      body: {
        ok: false,
        local_direct: true,
        code: 'SESSION_NOT_FOUND',
        error: 'session_not_found',
        message: `Delegated session "${cleanHub}" does not exist on local osmat-runner.`,
      },
    };
  }

  const eventsCursor =
    eventsTranslated?.body.truncated === true && typeof eventsTranslated.body.cursor === 'number' && Number.isSafeInteger(eventsTranslated.body.cursor)
      ? eventsTranslated.body.cursor
      : typeof eventsObj?.cursor === 'number' && Number.isSafeInteger(eventsObj.cursor)
        ? eventsObj.cursor
        : null;
  let maxRawCursor: number | null = null;
  for (const raw of rawEvents) {
    const cur = asObj(raw)?.cursor;
    if (typeof cur === 'number' && Number.isSafeInteger(cur)) {
      maxRawCursor = maxRawCursor === null ? cur : Math.max(maxRawCursor, cur);
    }
  }
  const cursor =
    eventsCursor !== null
      ? (maxRawCursor !== null ? Math.max(eventsCursor, maxRawCursor) : eventsCursor)
      : maxRawCursor !== null
        ? maxRawCursor
        : after;

  const pageBody: Record<string, unknown> = {
    cursor,
    state: resolveBindingState(binding, inferredState),
    replies,
    has_more: hasMore,
    local: true,
    ...(isSnapshotReset ? { reset: true } : {}),
    ...(receiptMatch
      ? {
          commandId: cleanCmdId,
          status: receiptMatch.status,
          ...(receiptMatch.code ? { code: receiptMatch.code } : {}),
        }
      : cleanCmdId && hasMore
        ? {
            commandId: cleanCmdId,
            status: 'pending',
          }
        : {}),
  };

  const validated = validateAndEnrichReadSessionPage({
    runnerId,
    hubSessionId: cleanHub,
    after,
    commandId: cleanCmdId,
    body: pageBody,
  });
  if (!validated.ok) {
    return {
      handled: true,
      status: 502,
      body: {
        ok: false,
        local_direct: true,
        code: validated.code,
        error: validated.code,
        message: validated.message,
        ...(validated.code === 'COMMAND_STATUS_UNAVAILABLE'
          ? { cursor, has_more: hasMore }
          : {}),
      },
    };
  }

  return {
    handled: true,
    status: 200,
    body: validated.data,
  };
}

export async function systemStatusDirect(params: {
  requestLocalApi: LocalApiRequester;
  port: number;
  runnerId: string;
  deviceName: string;
  signal?: AbortSignal;
}): Promise<LocalDirectHttpResult> {
  const { requestLocalApi, port, runnerId, deviceName, signal } = params;
  if (signal?.aborted) return clientAbortedHttpResult(true);

  const res = await requestLocalApi(port, 'GET', '/api/status', undefined, 3_000, signal);
  if (res.status === 499 || signal?.aborted) return clientAbortedHttpResult(false);
  if (res.status === 404 || res.status === 501) {
    return {
      handled: true,
      status: 501,
      body: {
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: 'Local osmat-runner does not expose /api/status telemetry.',
      },
    };
  }
  if (!res.ok) {
    return {
      handled: true,
      status: res.status || 503,
      body: {
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: 'local_runner_unavailable',
        message: 'Unable to read local osmat-runner status.',
      },
    };
  }

  const envelope = asObj(res.json);
  if (envelope?.type === 'error') {
    const errObj = asObj(envelope.result);
    const runnerCode = typeof errObj?.code === 'string' ? errObj.code.trim() : '';
    const runnerMessage =
      typeof errObj?.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : '';
    if (runnerCode && PRE_DELIVERY_LOCAL_ERROR_CODES.has(runnerCode)) {
      return {
        handled: true,
        status: 503,
        body: {
          ok: false,
          local_direct: true,
          code: 'LOCAL_RUNNER_UNAVAILABLE',
          error: runnerCode,
          message: runnerMessage || `Local osmat-runner is temporarily unavailable (${runnerCode}).`,
        },
      };
    }
    return {
      handled: true,
      status: 501,
      body: {
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: runnerMessage || 'Local osmat-runner returned an error for /api/status.',
      },
    };
  }

  const statusObj = unwrapDaemonResult(res.json);
  if (!statusObj || Object.keys(statusObj).length === 0) {
    return {
      handled: true,
      status: 501,
      body: {
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: 'Local osmat-runner returned no status telemetry.',
      },
    };
  }

  return {
    handled: true,
    status: 200,
    body: {
      ok: true,
      local_direct: true,
      runner_id: runnerId,
      device_name: deviceName,
      ...statusObj,
    },
  };
}

export function finalizeLocalExecuteResult(params: {
  res: LocalApiResponse;
  localId: string;
  hubSessionId: unknown;
  clientCmdId: unknown;
  hostGeneration?: unknown;
  command?: unknown;
  anchorCursor?: number;
  expectedClearEpoch?: number;
  buffer: LocalCommandReceiptBuffer;
  onInvalidateRunnerStatus?: () => void;
}): LocalExecuteTranslation {
  const {
    res,
    localId,
    hubSessionId,
    clientCmdId,
    hostGeneration,
    command,
    anchorCursor,
    expectedClearEpoch,
    buffer,
    onInvalidateRunnerStatus,
  } = params;
  const resObj = asObj(res.json);
  if (res.status === 499 && resObj?.pre_send_abort === true) {
    return {
      result: clientAbortedHttpResult(true),
      invalidateRunnerStatus: false,
      invalidateSnapshots: false,
    };
  }
  if (res.status === 499) {
    const cmdId = typeof clientCmdId === 'string' && clientCmdId.trim() ? clientCmdId.trim() : undefined;
    const result: LocalDirectHttpResult = {
      handled: true,
      status: 499,
      body: {
        ok: false,
        local_direct: true,
        error: 'command_outcome_unknown',
        indeterminate: true,
        runner_id: localId,
        hub_session_id: hubSessionId,
        ...(cmdId ? { commandId: cmdId } : {}),
        message: 'Client aborted while local command was in flight.',
      },
    };
    recordTranslatedLocalExecuteReceipt({
      buffer,
      runnerId: localId,
      hubSessionId,
      clientCmdId,
      hostGeneration,
      command,
      anchorCursor,
      expectedClearEpoch,
      result,
    });
    return { result, invalidateRunnerStatus: false, invalidateSnapshots: true };
  }
  const translated = translateLocalExecuteResponse(res, localId, hubSessionId, clientCmdId);
  if (translated.invalidateRunnerStatus) {
    onInvalidateRunnerStatus?.();
  }
  if (!isRetryableLocalExecuteError(translated.result)) {
    recordTranslatedLocalExecuteReceipt({
      buffer,
      runnerId: localId,
      hubSessionId,
      clientCmdId,
      hostGeneration,
      command,
      anchorCursor,
      expectedClearEpoch,
      result: translated.result,
    });
  }
  return translated;
}
