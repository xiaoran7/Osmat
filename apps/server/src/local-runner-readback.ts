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
  extractFrameHubSessionId,
  translateLocalEventsResponse,
  translateLocalExecuteResponse,
  type LocalDirectHttpResult,
  type LocalExecuteTranslation,
} from './local-runner-protocol.js';

export type LocalReceiptStatus = 'accepted' | 'rejected' | 'indeterminate';

export interface LocalCommandReceiptRecord {
  client_cmd_id: string;
  hub_session_id: string;
  runner_id: string;
  status: LocalReceiptStatus;
  host_generation?: string | null;
  command?: Record<string, unknown>;
  code?: string;
  message?: string;
  recorded_at: number;
  receipt?: Record<string, unknown>;
}

export interface LocalApiResponse {
  ok: boolean;
  status: number;
  json: unknown | null;
}

export type LocalApiRequester = (
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<LocalApiResponse>;

const DEFAULT_RECEIPT_BUFFER_CAPACITY = 200;
const READ_SESSION_EVENTS_LIMIT = 200;

export function combineAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function clientAbortedHttpResult(preSendAbort = false): LocalDirectHttpResult {
  return {
    handled: true,
    status: 499,
    body: {
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      ...(preSendAbort ? { pre_send_abort: true } : {}),
      message: 'Client disconnected.',
    },
  };
}

export class LocalCommandReceiptBuffer {
  private readonly maxEntries: number;
  private readonly byCmdId = new Map<string, LocalCommandReceiptRecord>();

  constructor(maxEntries = DEFAULT_RECEIPT_BUFFER_CAPACITY) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  public record(entry: Omit<LocalCommandReceiptRecord, 'recorded_at'> & { recorded_at?: number }): void {
    const cmdId = entry.client_cmd_id.trim();
    if (!cmdId) return;
    const existing = this.byCmdId.get(cmdId);
    const normalized: LocalCommandReceiptRecord = {
      ...entry,
      client_cmd_id: cmdId,
      hub_session_id: entry.hub_session_id.trim(),
      runner_id: entry.runner_id.trim(),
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
      this.byCmdId.delete(cmdId);
    }
    this.byCmdId.set(cmdId, normalized);
    while (this.byCmdId.size > this.maxEntries) {
      const oldestKey = this.byCmdId.keys().next().value;
      if (oldestKey === undefined) break;
      this.byCmdId.delete(oldestKey);
    }
  }

  public get(commandId: string): LocalCommandReceiptRecord | null {
    const cmdId = commandId.trim();
    if (!cmdId) return null;
    return this.byCmdId.get(cmdId) ?? null;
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
      out.push({
        command: {
          client_cmd_id: rec.client_cmd_id,
          hub_session_id: rec.hub_session_id,
          host_generation: rec.host_generation ?? null,
          command: rec.command ? { ...rec.command } : { action: 'unknown' },
        },
        receipt: {
          status: rec.status,
          ...(receiptCode ? { code: receiptCode } : {}),
          ...(receiptResult ? { result: receiptResult } : {}),
        },
      });
    }
    return out;
  }

  public clear(): void {
    this.byCmdId.clear();
  }
}

export function recordTranslatedLocalExecuteReceipt(params: {
  buffer: LocalCommandReceiptBuffer;
  runnerId: string;
  hubSessionId: unknown;
  clientCmdId: unknown;
  hostGeneration?: unknown;
  command?: unknown;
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

  if (body.ok === true) {
    params.buffer.record({
      client_cmd_id: cmdId,
      hub_session_id: hubSessionId,
      runner_id: params.runnerId,
      status: 'accepted',
      ...meta,
      ...(receiptObj ? { receipt: receiptObj } : {}),
    });
    return;
  }

  const isIndeterminate =
    body.indeterminate === true ||
    body.error === 'indeterminate' ||
    body.error === 'command_outcome_unknown' ||
    params.result.status === 499 ||
    params.result.status >= 500;
  const code =
    typeof receiptObj?.code === 'string' && receiptObj.code.trim()
      ? receiptObj.code.trim()
      : typeof body.error === 'string' && body.error.trim()
        ? body.error.trim()
        : undefined;
  const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : undefined;

  params.buffer.record({
    client_cmd_id: cmdId,
    hub_session_id: hubSessionId,
    runner_id: params.runnerId,
    status: isIndeterminate ? 'indeterminate' : 'rejected',
    ...meta,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(receiptObj ? { receipt: receiptObj } : {}),
  });
}

function normalizeReceiptStatus(raw: unknown): LocalReceiptStatus | null {
  if (raw === 'accepted' || raw === 'rejected' || raw === 'indeterminate') return raw;
  return null;
}

function findReceiptInRawEvents(
  rawEvents: unknown[],
  commandId: string,
  hubSessionId: string,
): { status: LocalReceiptStatus; code?: string; receipt: Record<string, unknown>; hubSessionId: string } | null {
  let matched: { status: LocalReceiptStatus; code?: string; receipt: Record<string, unknown>; hubSessionId: string } | null = null;
  for (const raw of rawEvents) {
    const item = asObj(raw);
    const payload = asObj(item?.payload);
    if (!payload || payload.type !== 'receipt') continue;
    const receipt = asObj(payload.receipt);
    if (!receipt) continue;
    const recCmdId = typeof receipt.client_cmd_id === 'string' ? receipt.client_cmd_id.trim() : '';
    if (recCmdId !== commandId) continue;
    const recHub = extractFrameHubSessionId(payload);
    if (hubSessionId && recHub && recHub !== hubSessionId) continue;
    const status = normalizeReceiptStatus(receipt.status);
    if (!status) continue;
    const code = typeof receipt.code === 'string' && receipt.code.trim() ? receipt.code.trim() : undefined;
    matched = { status, ...(code ? { code } : {}), receipt, hubSessionId: recHub || hubSessionId };
  }
  return matched;
}

function extractReplyFromEventFrame(
  cursor: number,
  event: Record<string, unknown>,
): { cursor: number; text: string; itemId?: string; isDelta?: boolean } | null {
  const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
  const raw = asObj(event.raw);
  const params = asObj(raw?.params) ?? asObj(event.params) ?? event;
  const item = asObj(params?.item) ?? asObj(event.item);
  const itemId =
    typeof params?.itemId === 'string' && params.itemId.trim()
      ? params.itemId.trim()
      : typeof item?.id === 'string' && item.id.trim()
        ? item.id.trim()
        : undefined;

  if (
    kind === 'item/agentMessage/delta' ||
    kind === 'agent_message_delta' ||
    kind === 'text_delta' ||
    kind === 'assistant/delta'
  ) {
    const delta =
      typeof params?.delta === 'string'
        ? params.delta
        : typeof event.delta === 'string'
          ? event.delta
          : typeof event.text === 'string'
            ? event.text
            : '';
    if (!delta) return null;
    return { cursor, text: delta, ...(itemId ? { itemId } : {}), isDelta: true };
  }

  if (
    (kind === 'item/completed' && item?.type === 'agentMessage') ||
    kind === 'item/agentMessage/completed' ||
    kind === 'assistant/message' ||
    kind === 'assistant_message' ||
    kind === 'reply'
  ) {
    const text =
      typeof item?.text === 'string'
        ? item.text
        : typeof params?.text === 'string'
          ? params.text
          : typeof event.text === 'string'
            ? event.text
            : '';
    if (!text) return null;
    return { cursor, text, ...(itemId ? { itemId } : {}), isDelta: false };
  }

  return null;
}

function collectRepliesAndLatestState(
  frames: Array<{ cursor: number; payload: Record<string, unknown> }>,
): { replies: Array<Record<string, unknown>>; inferredState: string | null } {
  const replies: Array<Record<string, unknown>> = [];
  const deltaByItemId = new Map<string, number>();
  let inferredState: string | null = null;

  for (const frame of frames) {
    if (frame.payload.type !== 'event') continue;
    const event = asObj(frame.payload.event);
    if (!event) continue;
    const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
    if (kind === 'turn/started') inferredState = 'running';
    else if (kind === 'turn/completed') inferredState = 'idle';
    else if (kind === 'turn/failed' || kind === 'error') inferredState = 'error';
    else if (kind === 'approval/requested') inferredState = 'waiting_approval';
    else if (kind === 'question/requested') inferredState = 'waiting_question';

    const extracted = extractReplyFromEventFrame(frame.cursor, event);
    if (!extracted) continue;
    if (extracted.isDelta && extracted.itemId) {
      const existingIdx = deltaByItemId.get(extracted.itemId);
      if (existingIdx !== undefined) {
        const prev = replies[existingIdx]!;
        prev.text = `${String(prev.text ?? '')}${extracted.text}`;
        prev.cursor = extracted.cursor;
        continue;
      }
      deltaByItemId.set(extracted.itemId, replies.length);
      replies.push({ cursor: extracted.cursor, text: extracted.text, itemId: extracted.itemId });
      continue;
    }
    if (!extracted.isDelta && extracted.itemId && deltaByItemId.has(extracted.itemId)) {
      const existingIdx = deltaByItemId.get(extracted.itemId)!;
      replies[existingIdx] = { cursor: extracted.cursor, text: extracted.text, itemId: extracted.itemId };
      continue;
    }
    replies.push({
      cursor: extracted.cursor,
      text: extracted.text,
      ...(extracted.itemId ? { itemId: extracted.itemId } : {}),
    });
  }

  return { replies, inferredState };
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
  port: number;
  runnerId: string;
  hubSessionId: string;
  after: number;
  commandId?: string;
  signal?: AbortSignal;
}): Promise<LocalDirectHttpResult> {
  const { requestLocalApi, receiptBuffer, port, runnerId, hubSessionId, after, commandId, signal } = params;
  if (signal?.aborted) return clientAbortedHttpResult(true);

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
  if (!eventsRes.ok && !snapRes.ok) {
    return {
      handled: true,
      status: eventsRes.status || snapRes.status || 502,
      body: {
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: 'local_runner_unavailable',
        message: 'Failed to read local osmat-runner events and snapshot.',
      },
    };
  }

  const eventsTranslated = eventsRes.ok
    ? translateLocalEventsResponse(eventsRes.json, runnerId, after, limit, cleanHub)
    : null;
  const eventsObj = eventsRes.ok ? unwrapDaemonResult(eventsRes.json) : null;
  const snapObj = snapRes.ok ? unwrapDaemonResult(snapRes.json) : null;
  const rawEvents = Array.isArray(eventsObj?.events) ? eventsObj.events : [];
  const hasMore = eventsTranslated?.body.has_more === true;

  const sessions = Array.isArray(snapObj?.sessions)
    ? snapObj.sessions.map(asObj).filter((s): s is Record<string, unknown> => Boolean(s))
    : [];
  const binding = sessions.find((s) => String(s.hub_session_id ?? '') === cleanHub) ?? null;

  const frames = Array.isArray(eventsTranslated?.body.events)
    ? (eventsTranslated.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>)
    : [];
  const { replies, inferredState } = collectRepliesAndLatestState(frames);

  let receiptMatch: { status: LocalReceiptStatus; code?: string } | null = null;
  if (cleanCmdId) {
    const eventReceipt = findReceiptInRawEvents(rawEvents, cleanCmdId, cleanHub);
    if (eventReceipt) {
      receiptBuffer.record({
        client_cmd_id: cleanCmdId,
        hub_session_id: eventReceipt.hubSessionId,
        runner_id: runnerId,
        status: eventReceipt.status,
        ...(eventReceipt.code ? { code: eventReceipt.code } : {}),
        receipt: eventReceipt.receipt,
      });
      receiptMatch = { status: eventReceipt.status, ...(eventReceipt.code ? { code: eventReceipt.code } : {}) };
    } else {
      const buffered = receiptBuffer.get(cleanCmdId);
      if (buffered && (!buffered.hub_session_id || buffered.hub_session_id === cleanHub)) {
        receiptMatch = { status: buffered.status, ...(buffered.code ? { code: buffered.code } : {}) };
      }
    }
  }

  const hasSessionReceipts = receiptBuffer.listForSession(runnerId, cleanHub).length > 0;
  if (!binding && frames.length === 0 && !receiptMatch && !hasSessionReceipts && snapRes.ok) {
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

  const isSnapshotReset =
    eventsTranslated?.body.snapshot_required === true ||
    eventsTranslated?.body.truncated === true;
  const eventsCursor =
    eventsTranslated?.body.truncated === true && typeof eventsTranslated.body.cursor === 'number' && Number.isSafeInteger(eventsTranslated.body.cursor)
      ? eventsTranslated.body.cursor
      : typeof eventsObj?.cursor === 'number' && Number.isSafeInteger(eventsObj.cursor)
        ? eventsObj.cursor
        : null;
  const snapCursor = typeof snapObj?.cursor === 'number' && Number.isSafeInteger(snapObj.cursor) ? snapObj.cursor : null;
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
        : snapCursor !== null
          ? snapCursor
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
    return {
      handled: true,
      status: 501,
      body: {
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: 'Local osmat-runner returned an error for /api/status.',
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

export function parseCsrfTokenFromHtml(html: string): string | null {
  let token = '';
  const layoutMatch = /<script[^>]*id=["']app-layout-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (layoutMatch?.[1]) {
    try {
      const parsed = JSON.parse(layoutMatch[1]) as { csrfToken?: unknown };
      if (typeof parsed?.csrfToken === 'string' && parsed.csrfToken.trim()) {
        token = parsed.csrfToken.trim();
      }
    } catch {
      /* fall through to regex */
    }
  }
  if (!token) {
    const match =
      /["']?csrfToken["']?\s*[:=]\s*["']([^"']+)["']|name=["']csrf-token["']\s+content=["']([^"']+)["']/i.exec(html);
    token = (match?.[1] ?? match?.[2] ?? '').trim();
  }
  return token || null;
}

export async function fetchLocalCsrfToken(params: {
  fetchImpl: typeof fetch;
  port: number;
  localWebToken: string | null;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { fetchImpl, port, localWebToken, signal } = params;
  if (signal?.aborted) return null;
  try {
    const headers: Record<string, string> = { Accept: 'text/html' };
    if (localWebToken) headers.Authorization = `Bearer ${localWebToken}`;
    const resp = await fetchImpl(`http://127.0.0.1:${port}/`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: combineAbortSignals(2_500, signal),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return null;
    }
    const hdrToken = resp.headers.get('x-agenthub-csrf')?.trim();
    if (hdrToken && /^[a-fA-F0-9_-]{16,128}$/.test(hdrToken)) {
      return hdrToken;
    }
    const html = await resp.text();
    return parseCsrfTokenFromHtml(html);
  } catch {
    return null;
  }
}

export function finalizeLocalExecuteResult(params: {
  res: LocalApiResponse;
  localId: string;
  hubSessionId: unknown;
  clientCmdId: unknown;
  hostGeneration?: unknown;
  command?: unknown;
  buffer: LocalCommandReceiptBuffer;
}): LocalExecuteTranslation {
  const { res, localId, hubSessionId, clientCmdId, hostGeneration, command, buffer } = params;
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
      result,
    });
    return { result, invalidateRunnerStatus: false, invalidateSnapshots: true };
  }
  const translated = translateLocalExecuteResponse(res, localId, hubSessionId, clientCmdId);
  recordTranslatedLocalExecuteReceipt({
    buffer,
    runnerId: localId,
    hubSessionId,
    clientCmdId,
    hostGeneration,
    command,
    result: translated.result,
  });
  return translated;
}

export async function requestLocalApiWithTokens(params: {
  fetchImpl: typeof fetch;
  candidateTokens: string[];
  fetchCsrf: (port: number, localWebToken: string | null, force: boolean, signal?: AbortSignal) => Promise<string | null>;
  port: number;
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<LocalApiResponse> {
  const { fetchImpl, candidateTokens, fetchCsrf, port, method, path, body, timeoutMs, signal } = params;
  const preSendAbort = (): LocalApiResponse => ({ ok: false, status: 499, json: clientAbortedHttpResult(true).body });
  if (signal?.aborted) return preSendAbort();
  const attempts = candidateTokens.length > 0 ? candidateTokens : [null];
  for (let i = 0; i < attempts.length; i += 1) {
    if (signal?.aborted) return preSendAbort();
    const tok = attempts[i] ?? null;
    let sentHttp = false;
    const runAttempt = async (forceCsrf: boolean): Promise<Response | null> => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (tok) headers.Authorization = `Bearer ${tok}`;
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
        headers.Origin = `http://127.0.0.1:${port}`;
        const csrf = await fetchCsrf(port, tok, forceCsrf, signal);
        if (csrf) headers['X-AgentHub-Csrf'] = csrf;
      }
      if (signal?.aborted) return null;
      sentHttp = true;
      try {
        return await fetchImpl(`http://127.0.0.1:${port}${path}`, {
          method,
          headers,
          ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
          redirect: 'manual',
          signal: combineAbortSignals(timeoutMs, signal),
        });
      } catch {
        return null;
      }
    };

    let resp = await runAttempt(false);
    if (resp && method === 'POST' && resp.status === 403 && !signal?.aborted) {
      await resp.body?.cancel().catch(() => undefined);
      sentHttp = false;
      resp = await runAttempt(true);
    }
    if (!resp) {
      if (signal?.aborted) return sentHttp ? { ok: false, status: 499, json: null } : preSendAbort();
      return { ok: false, status: 0, json: null };
    }
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => undefined);
      return { ok: false, status: resp.status, json: null };
    }
    if ((resp.status === 401 || resp.status === 403) && i < attempts.length - 1) {
      await resp.body?.cancel().catch(() => undefined);
      continue;
    }
    const text = await resp.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      parsed = null;
    }
    return { ok: resp.ok, status: resp.status, json: parsed };
  }
  return { ok: false, status: 0, json: null };
}
