/**
 * Detached Background Run Streamer, Replayable SSE Endpoints, Live HITL Approval Waiter
 * & Loopback Graceful Shutdown (`product-run-stream.ts`).
 * Author: Tanner
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MAX_DOCUMENT_FILE_BYTES,
  MAX_DOCUMENT_TOTAL_BYTES,
  MAX_EXTRACTED_DOCUMENT_CHARS,
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
} from '@osmat/protocol';
import type {
  HardwareApprovalRequest,
  RunStreamSseEvent,
  ToolApprovalDecision,
  ToolApprovalRequest,
  WireDocumentAttachment,
  WireImageAttachment,
} from '@osmat/protocol';
import { createHardwareApprovalRequest, signHardwareApproval } from '@osmat/mobile-bridge';
import { isServerFcmPushEnabled } from './fcm-push.js';
import { hasProxyForwardingHeaders } from './http-security.js';
import type { ActiveRunController } from './product-run-registry.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

const VALID_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_COALESCED_TOOL_OUTPUT_BYTES = 4096;

type RunApprovalRecord = HardwareApprovalRequest & { requiresWaiter?: boolean };
let suppressingWaiterCancelPush = false;

type PendingDeltaBuffer =
  | { kind: 'text_delta' | 'thinking_delta'; turn: number; delta: string }
  | {
      kind: 'tool_output_delta';
      turn: number;
      toolCallId: string;
      toolName: string;
      stream: 'stdout' | 'stderr';
      delta: string;
      bytes: number;
    };

function dispatchCancelApprovalPush(
  options: OsmatProductRouteOptions,
  params: { approvalId: string; sessionId?: string; runId?: string },
): void {
  if (!options.fcmPush || !params.approvalId.trim()) return;
  if (!isServerFcmPushEnabled(options.productStore.getSettings())) return;
  void options.fcmPush
    .sendNotification({
      title: '',
      body: '',
      type: 'cancel_approval',
      approvalId: params.approvalId,
      sessionId: params.sessionId,
      runId: params.runId,
    })
    .catch(() => {});
}

export function dispatchRunOutcomeFcmPush(
  options: OsmatProductRouteOptions,
  params:
    | {
        kind: 'reply';
        aborted: boolean;
        sessionId: string;
        sessionTitle?: string;
        runId: string;
        deltaEntries: ReadonlyArray<{ kind?: string; content?: unknown }>;
      }
    | {
        kind: 'error';
        aborted: boolean;
        sessionId: string;
        sessionTitle?: string;
        runId: string;
        errMsg: string;
      },
): void {
  if (params.aborted || !options.fcmPush) return;
  const settings = options.productStore.getSettings();
  if (!isServerFcmPushEnabled(settings, params.kind)) return;
  const suppressWhenPcActive = settings.smartPcActiveMute !== false;
  if (params.kind === 'reply') {
    const lastAssistant = [...params.deltaEntries]
      .reverse()
      .find((e) => e.kind === 'assistant' && typeof e.content === 'string' && e.content.trim().length > 0);
    const snippet =
      lastAssistant && typeof lastAssistant.content === 'string'
        ? lastAssistant.content.replace(/\s+/g, ' ').trim().slice(0, 200)
        : '智能体已完成本轮任务回复。';
    void options.fcmPush
      .sendNotification({
        title: `Osmat · ${params.sessionTitle || '回复已完成'}`,
        body: snippet,
        type: 'reply',
        sessionId: params.sessionId,
        runId: params.runId,
        suppressWhenPcActive,
      })
      .catch(() => {});
    return;
  }
  void options.fcmPush
    .sendNotification({
      title: `Osmat · ${params.sessionTitle || '任务'} 执行异常`,
      body: params.errMsg.slice(0, 200) || '本轮任务执行失败，请打开 Osmat 查看。',
      type: 'error',
      sessionId: params.sessionId,
      runId: params.runId,
      suppressWhenPcActive,
    })
    .catch(() => {});
}

export function sanitizeIncomingImages(raw: unknown): WireImageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: WireImageAttachment[] = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mediaType = typeof rec.mediaType === 'string' ? rec.mediaType.trim().toLowerCase() : '';
    const dataBase64 = typeof rec.dataBase64 === 'string' ? rec.dataBase64.replace(/\s+/g, '') : '';
    if (!VALID_IMAGE_MIMES.has(mediaType) || !dataBase64) continue;
    const bytes = Buffer.byteLength(dataBase64, 'base64');
    total += bytes;
    if (bytes > MAX_IMAGE_FILE_BYTES || total > MAX_IMAGE_TOTAL_BYTES) return undefined;
    out.push({
      mediaType: mediaType as WireImageAttachment['mediaType'],
      dataBase64,
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim().slice(0, 120) } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

const VALID_DOCUMENT_MIMES = new Set(['application/pdf']);
const STRICT_DOC_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function sanitizeIncomingDocuments(raw: unknown): WireDocumentAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: WireDocumentAttachment[] = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return undefined;
    const rec = item as Record<string, unknown>;
    const mediaType = typeof rec.mediaType === 'string' ? rec.mediaType.trim().toLowerCase() : '';
    const dataBase64 = typeof rec.dataBase64 === 'string' ? rec.dataBase64.replace(/\s+/g, '') : '';
    if (!VALID_DOCUMENT_MIMES.has(mediaType) || !dataBase64) return undefined;
    if (dataBase64.length % 4 !== 0 || !STRICT_DOC_BASE64_RE.test(dataBase64)) return undefined;
    const bytes = Buffer.byteLength(dataBase64, 'base64');
    total += bytes;
    if (bytes <= 0 || bytes > MAX_DOCUMENT_FILE_BYTES || total > MAX_DOCUMENT_TOTAL_BYTES) return undefined;
    const head = Buffer.from(dataBase64.slice(0, 1400), 'base64').toString('latin1');
    if (!head.includes('%PDF-')) return undefined;
    const extractedText =
      typeof rec.extractedText === 'string' && rec.extractedText.trim()
        ? rec.extractedText.trim().slice(0, MAX_EXTRACTED_DOCUMENT_CHARS)
        : undefined;
    out.push({
      mediaType: 'application/pdf',
      dataBase64,
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim().slice(0, 160) } : {}),
      ...(extractedText ? { extractedText } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function writeSseFrameWithId(res: ServerResponse, seq: number, ev: RunStreamSseEvent): void {
  if (res.writableEnded) return;
  res.write(`id: ${seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
}

/**
 * Creates a detached, coalesced event publisher for an active run:
 * - Buffers every event in `ProductRunRegistry` with monotonic `seq` so late/reconnected subscribers replay cleanly.
 * - Attaches the initiating HTTP SSE response as a normal subscriber; closing that socket NEVER aborts the run!
 */
export function createDetachedRunEventSink(params: {
  runId: string;
  runCtrl?: ActiveRunController;
  sessionId: string;
  res: ServerResponse;
  store: OsmatHubStore;
  options: OsmatProductRouteOptions;
}) {
  const { runId, runCtrl, sessionId, res, store, options } = params;
  const { productStore } = options;

  let pendingDelta: PendingDeltaBuffer | null = null;
  let deltaTimer: ReturnType<typeof setTimeout> | null = null;
  let initialClosed = false;
  let unsubscribeInitial = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const detachInitialStream = (): void => {
    initialClosed = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    res.off('close', onInitialClose);
    unsubscribeInitial();
  };

  const closeInitialStream = (): void => {
    if (initialClosed) return;
    detachInitialStream();
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  const onInitialClose = (): void => {
    // Decoupled from run abort! Closing WebView2 to tray only detaches this SSE subscriber.
    if (initialClosed) return;
    detachInitialStream();
  };

  unsubscribeInitial = productStore.subscribeRunEvents(
    runId,
    0,
    (seq, ev) => {
      if (initialClosed || res.writableEnded || res.destroyed) return;
      writeSseFrameWithId(res, seq, ev);
      if (ev.type === 'run_done' || ev.type === 'run_error') {
        closeInitialStream();
      }
    },
    closeInitialStream,
  ).unsubscribe;

  heartbeat = setInterval(() => {
    if (!initialClosed && !res.writableEnded && !res.destroyed) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();

  res.on('close', onInitialClose);

  const flushPendingDelta = (): void => {
    if (deltaTimer !== null) {
      clearTimeout(deltaTimer);
      deltaTimer = null;
    }
    const cur = pendingDelta;
    pendingDelta = null;
    if (!cur || !cur.delta) return;
    const frame: RunStreamSseEvent =
      cur.kind === 'tool_output_delta'
        ? {
            type: 'tool_output_delta',
            sessionId,
            turn: cur.turn,
            toolCallId: cur.toolCallId,
            toolName: cur.toolName,
            stream: cur.stream,
            delta: cur.delta,
          }
        : {
            type: cur.kind,
            sessionId,
            turn: cur.turn,
            delta: cur.delta,
          };
    productStore.pushRunEvent(runId, frame, runCtrl);
  };

  const scheduleDeltaFlush = (): void => {
    if (deltaTimer === null) {
      deltaTimer = setTimeout(flushPendingDelta, 16);
      deltaTimer.unref?.();
    }
  };

  const publishEvent = (ev: RunStreamSseEvent): void => {
    if (ev.type === 'text_delta' || ev.type === 'thinking_delta') {
      if (pendingDelta && (pendingDelta.kind !== ev.type || pendingDelta.turn !== ev.turn)) {
        flushPendingDelta();
      }
      if (!pendingDelta) {
        pendingDelta = { kind: ev.type, turn: ev.turn, delta: ev.delta };
      } else if (pendingDelta.kind === ev.type) {
        pendingDelta.delta += ev.delta;
      }
      scheduleDeltaFlush();
      return;
    }
    if (ev.type === 'tool_output_delta') {
      if (!ev.delta) return;
      const incomingBytes = Buffer.byteLength(ev.delta, 'utf8');
      if (
        pendingDelta &&
        (pendingDelta.kind !== 'tool_output_delta' ||
          pendingDelta.turn !== ev.turn ||
          pendingDelta.toolCallId !== ev.toolCallId ||
          pendingDelta.toolName !== ev.toolName ||
          pendingDelta.stream !== ev.stream ||
          pendingDelta.bytes + incomingBytes > MAX_COALESCED_TOOL_OUTPUT_BYTES)
      ) {
        flushPendingDelta();
      }
      if (!pendingDelta) {
        pendingDelta = {
          kind: 'tool_output_delta',
          turn: ev.turn,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          stream: ev.stream,
          delta: ev.delta,
          bytes: incomingBytes,
        };
      } else if (pendingDelta.kind === 'tool_output_delta') {
        pendingDelta.delta += ev.delta;
        pendingDelta.bytes += incomingBytes;
      }
      if (pendingDelta.kind === 'tool_output_delta' && pendingDelta.bytes >= MAX_COALESCED_TOOL_OUTPUT_BYTES) {
        flushPendingDelta();
      } else {
        scheduleDeltaFlush();
      }
      return;
    }
    flushPendingDelta();
    if (runCtrl && productStore.getActiveRun(runId) !== runCtrl) return;
    let frame: RunStreamSseEvent = ev.type === 'run_start' ? { ...ev, runId } : ev;
    if (ev.type === 'approval_needed' && !ev.approvalId) {
      const pendingApproval = createHardwareApprovalRequest({
        runId,
        action: ev.toolName,
        detail: `${ev.code}: ${ev.reason}`,
        risk: ev.code.includes('CASHIER') ? 'critical' : 'high',
        signer: ev.code.includes('CASHIER') ? 'StrongBox_EC_P256' : 'Desktop_Owner_Confirm',
        nonce: randomUUID(),
        createdAt: new Date().toISOString(),
      });
      store.upsertApproval(pendingApproval);
      frame = { ...ev, approvalId: pendingApproval.approvalId };
    }
    productStore.pushRunEvent(runId, frame, runCtrl);
  };

  const createApprovalWaiter = (turnRef: () => number, signal: AbortSignal) => {
    const isRunCurrent = (): boolean => {
      const active = productStore.getActiveRun(runId);
      return runCtrl ? active === runCtrl : active?.abortController.signal === signal;
    };
    const requestApproval = (req: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
      if (signal.aborted || !isRunCurrent()) {
        return Promise.resolve({ approved: false, reason: 'Run is no longer active.' });
      }
      flushPendingDelta();
      const pendingApproval: RunApprovalRecord = {
        ...createHardwareApprovalRequest({
          runId,
          action: req.toolName,
          detail: `${req.code}: ${req.reason}`,
          risk: req.risk === 'critical' ? 'critical' : 'high',
          signer: req.code.includes('CASHIER') ? 'StrongBox_EC_P256' : 'Desktop_Owner_Confirm',
          nonce: randomUUID(),
          createdAt: new Date().toISOString(),
        }),
        requiresWaiter: true,
      };
      store.upsertApproval(pendingApproval);
      const approvalId = pendingApproval.approvalId;

      return new Promise<ToolApprovalDecision>((resolveDecision) => {
        let settled = false;
        const finishDecision = (dec: ToolApprovalDecision): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (!dec.approved) store.upsertApproval(signHardwareApproval(pendingApproval, false));
          if (isRunCurrent()) {
            publishEvent({
              type: 'approval_resolved',
              sessionId,
              turn: turnRef(),
              approvalId,
              toolCallId: req.toolCallId,
              toolName: req.toolName,
              approved: dec.approved,
            });
          }
          if (!dec.approved && !suppressingWaiterCancelPush) {
            dispatchCancelApprovalPush(options, { approvalId, sessionId, runId });
          }
          resolveDecision(dec);
        };
        const onAbort = (): void => {
          if (settled) return;
          finishDecision({ approved: false, reason: 'Run aborted while waiting for approval.' });
        };
        signal.addEventListener('abort', onAbort, { once: true });

        productStore.setPendingApproval(runId, {
          approvalId,
          toolCallId: req.toolCallId,
          toolName: req.toolName,
          input: req.input,
          code: req.code,
          reason: req.reason,
          risk: req.risk,
          createdAt: pendingApproval.createdAt,
          resolve: finishDecision,
        }, runCtrl);

        publishEvent({
          type: 'approval_needed',
          sessionId,
          turn: turnRef(),
          approvalId,
          toolCallId: req.toolCallId,
          toolName: req.toolName,
          input: req.input,
          risk: req.risk,
          code: req.code,
          reason: req.reason,
        });

        const approvalSettings = productStore.getSettings();
        if (options.fcmPush && isServerFcmPushEnabled(approvalSettings, 'approval')) {
          void options.fcmPush
            .sendNotification({
              title: `等待确认：${req.toolName}`,
              body: `${req.code}: ${req.reason}`.slice(0, 200),
              type: 'approval',
              sessionId,
              runId,
              approvalId,
              suppressWhenPcActive: approvalSettings.smartPcActiveMute !== false,
            })
            .catch(() => {});
        }
      });
    };
    // The UI presents one approval card per run. Keep the original tool promises
    // alive and publish the next request only after the preceding one settles.
    let tail = Promise.resolve();
    return (req: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
      const decision = tail.then(() => requestApproval(req));
      tail = decision.then(() => undefined, () => undefined);
      return decision;
    };
  };

  const cleanup = (): void => {
    flushPendingDelta();
    closeInitialStream();
  };

  return { publishEvent, flushPendingDelta, createApprovalWaiter, cleanup };
}

/**
 * Handles detached-run control plane routes:
 * - `GET /v1/runs/active`
 * - `GET /v1/runs/:runId/events?after=<seq>`
 * - `POST /v1/approvals/:id` (resolves live suspended run AND signs OsmatHubStore approval)
 * - `POST /v1/sessions/:sessionId/truncate`
 * - `POST /v1/internal/shutdown` (loopback-only WAL flush & graceful exit for Tauri host)
 */
export async function handleDetachedRunControlRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { productStore } = options;

  if (method === 'GET' && pathname === '/v1/runs/active') {
    const reqUrl = new URL(req.url || pathname, 'http://127.0.0.1');
    const sessionId = reqUrl.searchParams.get('sessionId')?.trim() || undefined;
    const runs = productStore.listActiveRuns(sessionId);
    sendJson(res, 200, { ok: true, runs, active: runs[0] ?? null });
    return true;
  }

  const suggestionMatch = method === 'GET' ? /^\/v1\/runs\/([^/]+)\/prompt-suggestion$/.exec(pathname) : null;
  if (suggestionMatch) {
    const sessionId = new URL(req.url || pathname, 'http://127.0.0.1').searchParams.get('sessionId') ?? '';
    const suggestion = await productStore.getPromptSuggestion(decodeURIComponent(suggestionMatch[1]!), sessionId);
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, { suggestion: suggestion ?? null });
    return true;
  }

  const eventsMatch = method === 'GET' ? /^\/v1\/runs\/([^/]+)\/events$/.exec(pathname) : null;
  if (eventsMatch) {
    const runId = decodeURIComponent(eventsMatch[1]!);
    const reqUrl = new URL(req.url || pathname, 'http://127.0.0.1');
    const afterRaw = reqUrl.searchParams.get('after') ?? req.headers['last-event-id'];
    const parsedAfter = typeof afterRaw === 'string' ? Number.parseInt(afterRaw, 10) : 0;
    const afterSeq = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0;

    let ended = false;
    let unsub = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const detachStream = (): void => {
      ended = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      res.off('close', onClose);
      unsub();
    };
    const closeStream = (): void => {
      if (ended) return;
      detachStream();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    const onClose = (): void => {
      if (ended) return;
      detachStream();
    };
    const sub = productStore.subscribeRunEvents(
      runId,
      afterSeq,
      (seq, ev) => {
        if (ended || res.writableEnded || res.destroyed) return;
        writeSseFrameWithId(res, seq, ev);
        if (ev.type === 'run_done' || ev.type === 'run_error') {
          closeStream();
        }
      },
      closeStream,
    );
    if (!sub.found) {
      sendJson(res, 404, { ok: false, error: 'run_not_found', message: `Run "${runId}" not found or expired.` });
      return true;
    }
    if (sub.replayGap) {
      sub.unsubscribe();
      sendJson(res, 410, {
        ok: false,
        error: 'replay_gap',
        resyncRequired: true,
        runId,
        afterSeq,
        ...(sub.oldestRetainedSeq !== undefined ? { oldestRetainedSeq: sub.oldestRetainedSeq } : {}),
        latestSeq: sub.latestSeq,
        finished: sub.finished,
        message: `Requested cursor ${afterSeq} was evicted from run replay buffer; resync session state.`,
      });
      return true;
    }
    unsub = sub.unsubscribe;
    res.socket?.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Osmat-Run-Id': runId,
    });
    res.flushHeaders?.();
    let sawTerminal = false;
    for (const item of sub.replay) {
      if (res.writableEnded || res.destroyed) break;
      writeSseFrameWithId(res, item.seq, item.event);
      if (item.event.type === 'run_done' || item.event.type === 'run_error') sawTerminal = true;
    }
    if (sub.finished || sawTerminal || ended) {
      closeStream();
      return true;
    }
    heartbeat = setInterval(() => {
      if (!ended && !res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
    res.on('close', onClose);
    return true;
  }

  const approvalMatch = method === 'POST' ? /^\/v1\/approvals\/([^/]+)$/.exec(pathname) : null;
  if (approvalMatch) {
    const approvalId = decodeURIComponent(approvalMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body.approved !== 'boolean') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_approval_payload',
        message: 'Request body must include boolean `approved`.',
      });
      return true;
    }
    const approved = body.approved;
    const allowInSession = body.allowInSession === true;
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const scopeSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    const scopeRunId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : undefined;

    let liveRes: ReturnType<typeof productStore.resolvePendingApproval>;
    suppressingWaiterCancelPush = true;
    try {
      liveRes = productStore.resolvePendingApproval(
        approvalId,
        { approved, allowInSession, reason },
        { sessionId: scopeSessionId, runId: scopeRunId },
      );
    } finally {
      suppressingWaiterCancelPush = false;
    }
    if (liveRes.conflict) {
      sendJson(res, 409, {
        ok: false,
        error: liveRes.conflict,
        message: liveRes.message ?? `Approval ${approvalId} scope conflict.`,
      });
      return true;
    }
    const storeId = liveRes.approval?.approvalId ?? approvalId;
    const existing = store.getApproval(storeId);
    if (!existing && !liveRes.found) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Approval ${approvalId} not found.` });
      return true;
    }
    if (!liveRes.found && existing) {
      if (scopeRunId && existing.runId && existing.runId !== scopeRunId) {
        sendJson(res, 409, {
          ok: false,
          error: 'scope_mismatch',
          message: `Approval ${storeId} belongs to run "${existing.runId}", not "${scopeRunId}".`,
        });
        return true;
      }
      if (existing.status !== 'pending') {
        sendJson(res, 409, {
          ok: false,
          error: 'approval_already_resolved',
          message: `Approval ${storeId} is already in terminal state "${existing.status}".`,
          approval: existing,
        });
        return true;
      }
      if (
        existing.signer === 'Desktop_Owner_Confirm' ||
        (existing as RunApprovalRecord).requiresWaiter === true ||
        Boolean(scopeRunId || scopeSessionId)
      ) {
        sendJson(res, 409, {
          ok: false,
          error: 'approval_no_active_waiter',
          message: `Approval ${storeId} has no active run waiter.`,
          approval: existing,
        });
        return true;
      }
    }
    const signed = existing?.status === 'pending' ? signHardwareApproval(existing, approved) : existing;
    if (signed && signed !== existing) store.upsertApproval(signed);
    dispatchCancelApprovalPush(options, {
      approvalId: storeId,
      sessionId: liveRes.sessionId ?? scopeSessionId,
      runId: liveRes.runId ?? existing?.runId ?? scopeRunId,
    });
    sendJson(res, 200, {
      ok: true,
      resumed: liveRes.found,
      ...(liveRes.runId ? { runId: liveRes.runId, sessionId: liveRes.sessionId } : {}),
      ...(signed ? { approval: signed } : { approval: { approvalId: storeId, status: approved ? 'approved' : 'denied' } }),
    });
    return true;
  }

  const truncateMatch = method === 'POST' ? /^\/v1\/sessions\/([^/]+)\/truncate$/.exec(pathname) : null;
  if (truncateMatch) {
    const sid = decodeURIComponent(truncateMatch[1]!);
    const body = await readJsonBody(req);
    const updated = productStore.truncateSessionEntries(sid, {
      keepCount: typeof body.keepCount === 'number' ? body.keepCount : undefined,
      beforeEntryId: typeof body.beforeEntryId === 'string' ? body.beforeEntryId : undefined,
      afterEntryId: typeof body.afterEntryId === 'string' ? body.afterEntryId : undefined,
    });
    if (!updated) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Session or entry not found for "${sid}".` });
      return true;
    }
    sendJson(res, 200, { ok: true, session: updated });
    return true;
  }

  if (method === 'POST' && (pathname === '/v1/internal/shutdown' || pathname === '/v1/internal/can-quit')) {
    const remote = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '').trim();
    if (!remote || (remote !== '127.0.0.1' && remote !== '::1') || hasProxyForwardingHeaders(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Internal shutdown is restricted to direct loopback.' });
      return true;
    }
    const expectedShutdownToken = process.env.OSMAT_HOST_SHUTDOWN_TOKEN?.trim() ?? '';
    if (!expectedShutdownToken && !options.onShutdownRequested) {
      sendJson(res, 403, { ok: false, error: 'forbidden_shutdown_token', message: 'Host shutdown endpoint is disabled without OSMAT_HOST_SHUTDOWN_TOKEN.' });
      return true;
    }
    if (expectedShutdownToken) {
      const provided = typeof req.headers['x-osmat-shutdown-token'] === 'string' ? req.headers['x-osmat-shutdown-token'].trim() : '';
      const a = Buffer.from(expectedShutdownToken, 'utf8');
      const b = Buffer.from(provided, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        sendJson(res, 403, { ok: false, error: 'forbidden_shutdown_token', message: 'Missing or invalid host shutdown token.' });
        return true;
      }
    }
    if (pathname === '/v1/internal/can-quit') {
      const busy = productStore.listActiveRuns().length > 0;
      sendJson(res, busy ? 409 : 200, { ok: !busy, busy });
      return true;
    }
    await productStore.abortAndDrainActiveRuns();
    await Promise.all([store.flush(), productStore.flush()]);
    sendJson(res, 200, { ok: true, shuttingDown: true });
    if (options.onShutdownRequested) {
      setTimeout(() => options.onShutdownRequested?.(), 25).unref?.();
    }
    return true;
  }

  return false;
}
