/**
 * Pure protocol translation & SSE fallback frame mapping helpers for Local `osmat-runner` (`local-runner-protocol.ts`).
 * - Maps both `host_generation_mismatch` and `stale_host_generation` to HTTP 409 + sidecar status invalidation.
 * - Preserves `indeterminate` receipts with HTTP 200 and `ok: false` + `error: 'indeterminate'` + `indeterminate: true`
 *   so Web clients preserve the receipt while `cross-device-bridge` never misclassifies it as accepted.
 * - Forwards `event`, `receipt`, `ready`, and `host_lost` frames during fallback polling.
 * Author: Tanner
 */
import { asObj, unwrapDaemonResult } from './local-runner-merge.js';

export interface LocalDirectHttpResult {
  handled: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface LocalExecuteTranslation {
  result: LocalDirectHttpResult;
  invalidateRunnerStatus: boolean;
  invalidateSnapshots: boolean;
}

export interface LocalFallbackEventFrame {
  cursor: number;
  runner_id: string;
  payload: Record<string, unknown>;
}

export type LocalReceiptStatus =
  | 'accepted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'cancelled'
  | 'indeterminate';

export interface ExtractedRawEventReceipt {
  client_cmd_id: string;
  hub_session_id: string;
  status: LocalReceiptStatus;
  code?: string;
  message?: string;
  error?: string;
  receipt: Record<string, unknown>;
}

export const LOCAL_UNBOUND_RUNNER_ID = 'local-osmat-runner';
export const LOCAL_RUNNER_EVENTS_MAX_LIMIT = 256;

export const PRE_DELIVERY_LOCAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'daemon_starting',
  'host_queue_timeout',
  'host_queue_full',
  'host_not_running',
  'host_unreachable',
  'runner_not_running',
  'local_runner_unavailable',
]);

export function isSyntheticLocalRunnerId(runnerId: string | null | undefined): boolean {
  return typeof runnerId === 'string' && runnerId.trim() === LOCAL_UNBOUND_RUNNER_ID;
}

export function syntheticRunnerUnavailableResult(): LocalDirectHttpResult {
  return {
    handled: true,
    status: 503,
    body: { ok: false, local_direct: true, error: 'runner_offline' },
  };
}

export interface CommandReceiptNormalizationOptions {
  runnerId: string;
  fallbackHubSessionId?: unknown;
  fallbackCommandId?: unknown;
  localDirect?: boolean;
}

export interface NormalizedCommandReceiptResponse {
  status: number;
  body: Record<string, unknown>;
  invalidateRunnerStatus: boolean;
  invalidateSnapshots: boolean;
}

export function isHostGenerationMismatchCode(code: string | null | undefined): boolean {
  return code === 'host_generation_mismatch' || code === 'stale_host_generation';
}

export function isTurnMismatchConflictCode(code: string | null | undefined): boolean {
  const normalized = typeof code === 'string' ? code.trim().toLowerCase() : '';
  return normalized === 'turn_changed' || normalized === 'turn_not_active';
}

export function isIndeterminateHttpStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429 || status === 499;
}

export function normalizeReceiptStatus(raw: unknown): LocalReceiptStatus | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'canceled') return 'cancelled';
  if (
    normalized === 'accepted' ||
    normalized === 'running' ||
    normalized === 'succeeded' ||
    normalized === 'failed' ||
    normalized === 'rejected' ||
    normalized === 'cancelled' ||
    normalized === 'indeterminate'
  ) {
    return normalized;
  }
  return null;
}

function trimNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function extractLocalRejectedError(rawJson: unknown): {
  code: string;
  message?: string;
} {
  const envelope = asObj(rawJson);
  const unwrapped = unwrapDaemonResult(rawJson);
  const nestedError = asObj(envelope?.error) ?? asObj(unwrapped?.error);
  const code =
    trimNonEmptyString(envelope?.code) ??
    trimNonEmptyString(envelope?.error) ??
    trimNonEmptyString(unwrapped?.code) ??
    trimNonEmptyString(unwrapped?.error) ??
    trimNonEmptyString(nestedError?.code) ??
    trimNonEmptyString(nestedError?.error) ??
    'local_runner_rejected';
  const message =
    trimNonEmptyString(envelope?.message) ??
    trimNonEmptyString(unwrapped?.message) ??
    trimNonEmptyString(nestedError?.message);
  return { code, ...(message ? { message } : {}) };
}

export function normalizeCommandReceiptResponse(
  baseStatus: number,
  rawBody: Record<string, unknown>,
  options: CommandReceiptNormalizationOptions,
): NormalizedCommandReceiptResponse {
  const receipt = asObj(rawBody.receipt);
  if (!receipt || typeof receipt.status !== 'string') {
    const hasRawFallback = typeof rawBody.raw === 'string';
    const isEmptyShell = Object.keys(rawBody).every((key) => key === 'ok' || rawBody[key] === undefined);
    if (baseStatus >= 200 && baseStatus < 300 && (hasRawFallback || isEmptyShell)) {
      const runnerId = trimNonEmptyString(rawBody.runner_id) ?? options.runnerId;
      const hubSessionId = trimNonEmptyString(rawBody.hub_session_id) ?? options.fallbackHubSessionId;
      const commandId = trimNonEmptyString(options.fallbackCommandId);
      return {
        status: 502,
        body: {
          ok: false,
          ...(options.localDirect ? { local_direct: true } : {}),
          indeterminate: true,
          error: 'command_outcome_unknown',
          message: '工作站回执未收到，正在核对会话',
          runner_id: runnerId,
          ...(hubSessionId !== undefined ? { hub_session_id: hubSessionId } : {}),
          ...(commandId ? { commandId } : {}),
        },
        invalidateRunnerStatus: false,
        invalidateSnapshots: true,
      };
    }
    return {
      status: baseStatus,
      body: rawBody,
      invalidateRunnerStatus: false,
      invalidateSnapshots: false,
    };
  }

  const normalizedStatus = normalizeReceiptStatus(receipt.status);
  if (normalizedStatus === 'accepted' || normalizedStatus === 'running' || normalizedStatus === 'succeeded') {
    return {
      status: baseStatus,
      body: rawBody,
      invalidateRunnerStatus: false,
      invalidateSnapshots: true,
    };
  }

  if (normalizedStatus === 'indeterminate') {
    const runnerId =
      typeof rawBody.runner_id === 'string' && rawBody.runner_id.trim()
        ? rawBody.runner_id.trim()
        : options.runnerId;
    const hubSessionId =
      typeof receipt.hub_session_id === 'string' && receipt.hub_session_id.trim()
        ? receipt.hub_session_id.trim()
        : typeof rawBody.hub_session_id === 'string' && rawBody.hub_session_id.trim()
          ? rawBody.hub_session_id.trim()
          : options.fallbackHubSessionId;
    const commandId =
      typeof receipt.client_cmd_id === 'string' && receipt.client_cmd_id.trim()
        ? receipt.client_cmd_id.trim()
        : typeof options.fallbackCommandId === 'string' && options.fallbackCommandId.trim()
          ? options.fallbackCommandId.trim()
          : undefined;
    return {
      status: 200,
      body: {
        ok: false,
        ...(options.localDirect ? { local_direct: true } : {}),
        error: 'indeterminate',
        message: '工作站回执结果未确认，正在核对会话',
        indeterminate: true,
        runner_id: runnerId,
        ...(hubSessionId !== undefined ? { hub_session_id: hubSessionId } : {}),
        ...(commandId ? { commandId } : {}),
        receipt,
      },
      invalidateRunnerStatus: false,
      invalidateSnapshots: true,
    };
  }

  if (
    normalizedStatus === 'rejected' ||
    normalizedStatus === 'failed' ||
    normalizedStatus === 'cancelled' ||
    options.localDirect
  ) {
    const rawCode =
      typeof receipt.code === 'string' && receipt.code.trim()
        ? receipt.code.trim()
        : typeof receipt.error === 'string' && receipt.error.trim()
          ? receipt.error.trim()
          : '';
    const defaultCode =
      normalizedStatus === 'failed'
        ? 'command_failed'
        : normalizedStatus === 'cancelled'
          ? 'command_cancelled'
          : 'command_rejected';
    const code = rawCode || defaultCode;
    const message =
      typeof receipt.message === 'string' && receipt.message.trim()
        ? receipt.message.trim()
        : code;
    const mismatch = isHostGenerationMismatchCode(code);
    const turnConflict = isTurnMismatchConflictCode(code);
    return {
      status: mismatch || turnConflict ? 409 : 400,
      body: {
        ok: false,
        ...(options.localDirect ? { local_direct: true } : {}),
        error: code,
        ...(normalizedStatus === 'cancelled' ? { code } : {}),
        message,
        receipt,
      },
      invalidateRunnerStatus: mismatch,
      invalidateSnapshots: mismatch || turnConflict,
    };
  }

  return {
    status: baseStatus,
    body: rawBody,
    invalidateRunnerStatus: false,
    invalidateSnapshots: false,
  };
}

export function translateLocalExecuteResponse(
  res: { ok: boolean; status: number; json: unknown | null },
  localId: string,
  fallbackHubSessionId: unknown,
  fallbackCommandId?: unknown,
): LocalExecuteTranslation {
  const envelope = asObj(res.json);
  if (envelope?.type === 'error') {
    const errObj = asObj(envelope.result);
    const code = typeof errObj?.code === 'string' ? errObj.code : 'local_runner_error';
    if (code === 'command_timeout') {
      const commandId =
        typeof fallbackCommandId === 'string' && fallbackCommandId.trim()
          ? fallbackCommandId.trim()
          : undefined;
      return {
        result: {
          handled: true,
          status: 504,
          body: {
            ok: false,
            local_direct: true,
            indeterminate: true,
            error: 'command_timeout',
            message: 'command_timeout',
            ...(commandId ? { commandId } : {}),
          },
        },
        invalidateRunnerStatus: false,
        invalidateSnapshots: true,
      };
    }
    if (PRE_DELIVERY_LOCAL_ERROR_CODES.has(code)) {
      return {
        result: {
          handled: true,
          status: 503,
          body: { ok: false, local_direct: true, pre_delivery: true, error: code, message: code },
        },
        invalidateRunnerStatus: true,
        invalidateSnapshots: true,
      };
    }
    const mismatch = isHostGenerationMismatchCode(code);
    const turnConflict = isTurnMismatchConflictCode(code);
    return {
      result: {
        handled: true,
        status: mismatch || turnConflict ? 409 : 400,
        body: { ok: false, local_direct: true, error: code, message: code },
      },
      invalidateRunnerStatus: mismatch,
      invalidateSnapshots: mismatch || turnConflict,
    };
  }

  const receipt = unwrapDaemonResult(res.json);
  if (!res.ok || !receipt || typeof receipt.status !== 'string') {
    if (res.status === 499) {
      const preSendAbort = envelope?.pre_send_abort === true;
      return {
        result: {
          handled: true,
          status: 499,
          body: {
            ok: false,
            local_direct: true,
            code: 'CLIENT_ABORTED',
            error: 'CLIENT_ABORTED',
            message: typeof envelope?.message === 'string' && envelope.message.trim()
              ? envelope.message.trim()
              : 'Client disconnected.',
            ...(preSendAbort ? { pre_send_abort: true } : {}),
          },
        },
        invalidateRunnerStatus: false,
        invalidateSnapshots: false,
      };
    }
    if (res.status >= 400 && res.status < 500) {
      const { code, message } = extractLocalRejectedError(res.json);
      const turnConflict = isTurnMismatchConflictCode(code);
      const mismatch = isHostGenerationMismatchCode(code) || (res.status === 409 && !turnConflict);
      return {
        result: {
          handled: true,
          status: turnConflict ? 409 : res.status,
          body: {
            ok: false,
            local_direct: true,
            error: code,
            ...(code !== 'local_runner_rejected' ? { code } : {}),
            ...(message ? { message } : {}),
          },
        },
        invalidateRunnerStatus: mismatch,
        invalidateSnapshots: mismatch || turnConflict,
      };
    }
    const fallbackCmdId = typeof fallbackCommandId === 'string' && fallbackCommandId.trim() ? fallbackCommandId.trim() : undefined;
    return {
      result: {
        handled: true,
        status: 502,
        body: {
          ok: false,
          local_direct: true,
          indeterminate: true,
          error: 'command_outcome_unknown',
          message: '工作站回执未收到，正在核对会话',
          ...(fallbackCmdId ? { commandId: fallbackCmdId } : {}),
        },
      },
      invalidateRunnerStatus: false,
      invalidateSnapshots: true,
    };
  }

  const hubSessionId = typeof receipt.hub_session_id === 'string' ? receipt.hub_session_id : fallbackHubSessionId;
  const normalized = normalizeCommandReceiptResponse(
    200,
    {
      ok: true,
      local_direct: true,
      runner_id: localId,
      hub_session_id: hubSessionId,
      receipt,
    },
    {
      runnerId: localId,
      fallbackHubSessionId,
      fallbackCommandId,
      localDirect: true,
    },
  );
  return {
    result: {
      handled: true,
      status: normalized.status,
      body: normalized.body,
    },
    invalidateRunnerStatus: normalized.invalidateRunnerStatus,
    invalidateSnapshots: normalized.invalidateSnapshots,
  };
}

export function extractFrameHubSessionId(payload: Record<string, unknown>): string {
  const event = asObj(payload.event);
  const eventBinding = asObj(event?.binding);
  const receipt = asObj(payload.receipt);
  const receiptResult = asObj(receipt?.result);
  const receiptBinding = asObj(receiptResult?.binding);

  for (const candidate of [
    eventBinding?.hub_session_id,
    event?.hub_session_id,
    receipt?.hub_session_id,
    receiptBinding?.hub_session_id,
    receiptResult?.hub_session_id,
    payload.hub_session_id,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

export function translateLocalEventsResponse(
  rawJson: unknown,
  localId: string,
  afterCursor: number,
  clampedLimit: number,
  hubSessionId?: string,
): LocalDirectHttpResult {
  const unwrapped = unwrapDaemonResult(rawJson);
  if (unwrapped?.status === 'snapshot_required') {
    const snap = asObj(unwrapped.snapshot);
    const cursor =
      typeof snap?.cursor === 'number' && Number.isInteger(snap.cursor) && snap.cursor >= 0
        ? snap.cursor
        : typeof unwrapped.cursor === 'number' && Number.isInteger(unwrapped.cursor) && unwrapped.cursor >= 0
          ? unwrapped.cursor
          : afterCursor;
    return {
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        truncated: true,
        snapshot_required: true,
        events: [],
        cursor,
        server_cursor: cursor,
        has_more: false,
      },
    };
  }
  const rawEvents = Array.isArray(unwrapped?.events) ? unwrapped.events : [];
  const mapped = mapLocalFallbackEventFrames(rawEvents, localId, hubSessionId);
  let cursor =
    typeof unwrapped?.cursor === 'number' && Number.isFinite(unwrapped.cursor)
      ? unwrapped.cursor
      : afterCursor;
  for (const raw of rawEvents) {
    const rawCursor = asObj(raw)?.cursor;
    if (typeof rawCursor === 'number' && Number.isFinite(rawCursor) && rawCursor > cursor) {
      cursor = rawCursor;
    }
  }
  const effectiveLimit =
    clampedLimit > 0 ? Math.min(LOCAL_RUNNER_EVENTS_MAX_LIMIT, clampedLimit) : 0;
  const hasMore =
    typeof unwrapped?.has_more === 'boolean'
      ? unwrapped.has_more
      : effectiveLimit > 0 && rawEvents.length >= effectiveLimit;
  return {
    handled: true,
    status: 200,
    body: {
      ok: true,
      local_direct: true,
      events: mapped,
      cursor,
      server_cursor: cursor,
      has_more: hasMore,
    },
  };
}

export function detectBindingHostGenerationMismatch(
  cachedGeneration: string,
  sessions: ReadonlyArray<Record<string, unknown>>,
): boolean {
  const cached = cachedGeneration.trim();
  for (const session of sessions) {
    const raw = session.host_generation;
    if (typeof raw === 'string') {
      const gen = raw.trim();
      if (gen && gen !== cached) return true;
    }
  }
  return false;
}

export function isLocalBindingTurnActive(binding: Record<string, unknown> | null | undefined): boolean {
  if (!binding) return false;
  const state = typeof binding.execution_state === 'string' ? binding.execution_state.trim().toLowerCase() : '';
  if (state === 'running' || state === 'awaiting_permission' || state === 'awaiting_input') {
    return true;
  }
  const turnId = binding.current_turn_id;
  return typeof turnId === 'string' && turnId.trim().length > 0;
}

export interface CrossIdSessionPrecedenceInput {
  prevHostGen: string;
  liveHostGen: string;
  incomingStale: boolean;
  incomingNewer: boolean;
  prevPriorityScore: number;
  incomingPriorityScore: number;
}

export interface CrossIdSessionPrecedenceResult {
  keepExisting: boolean;
  stampLiveHostGen: boolean;
  prevGenerationStale: boolean;
}

export function resolveCrossIdSessionPrecedence(
  input: CrossIdSessionPrecedenceInput,
): CrossIdSessionPrecedenceResult {
  const prevGen = input.prevHostGen.trim();
  const liveGen = input.liveHostGen.trim();
  const prevGenerationStale = Boolean(prevGen && liveGen && prevGen !== liveGen);
  if (prevGenerationStale || input.incomingNewer) {
    return { keepExisting: false, stampLiveHostGen: false, prevGenerationStale };
  }
  if (input.incomingStale || input.incomingPriorityScore < input.prevPriorityScore) {
    return {
      keepExisting: true,
      stampLiveHostGen: Boolean(liveGen && (!prevGen || prevGen === liveGen)),
      prevGenerationStale: false,
    };
  }
  return { keepExisting: false, stampLiveHostGen: false, prevGenerationStale: false };
}

export function mapLocalFallbackEventFrames(
  rawEvents: unknown[],
  localId: string,
  hubSessionId?: string,
): LocalFallbackEventFrame[] {
  const cleanHub = hubSessionId?.trim() || '';
  return rawEvents.flatMap((raw) => {
    const item = asObj(raw);
    const payload = asObj(item?.payload);
    if (!item || typeof item.cursor !== 'number' || !payload || typeof payload.type !== 'string') {
      return [];
    }
    if (payload.type === 'ready' || payload.type === 'host_lost') {
      return [{ cursor: item.cursor, runner_id: localId, payload }];
    }
    if (payload.type === 'event') {
      if (!asObj(payload.event)) return [];
      const hub = extractFrameHubSessionId(payload);
      if (cleanHub && hub !== cleanHub) return [];
      return [{ cursor: item.cursor, runner_id: localId, payload }];
    }
    if (payload.type === 'receipt') {
      if (!asObj(payload.receipt)) return [];
      const hub = extractFrameHubSessionId(payload);
      if (cleanHub && hub !== cleanHub) return [];
      return [{ cursor: item.cursor, runner_id: localId, payload }];
    }
    return [];
  });
}

export function extractReceiptsFromRawEvents(
  rawEvents: unknown[],
  hubSessionId?: string,
): ExtractedRawEventReceipt[] {
  const cleanHub = hubSessionId?.trim() || '';
  const out: ExtractedRawEventReceipt[] = [];
  for (const raw of rawEvents) {
    const item = asObj(raw);
    const payload = asObj(item?.payload);
    if (!payload || payload.type !== 'receipt') continue;
    const receipt = asObj(payload.receipt);
    if (!receipt) continue;
    const clientCmdId = trimNonEmptyString(receipt.client_cmd_id);
    if (!clientCmdId) continue;
    const recHub = extractFrameHubSessionId(payload);
    if (cleanHub && recHub && recHub !== cleanHub) continue;
    const status = normalizeReceiptStatus(receipt.status);
    if (!status) continue;
    const code = trimNonEmptyString(receipt.code);
    const message = trimNonEmptyString(receipt.message);
    const error = trimNonEmptyString(receipt.error);
    out.push({
      client_cmd_id: clientCmdId,
      hub_session_id: recHub,
      status,
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      ...(error ? { error } : {}),
      receipt,
    });
  }
  return out;
}
