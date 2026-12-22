/**
 * Detached Background Run Streamer, Replayable SSE Endpoints, Live HITL Approval Waiter
 * & Loopback Graceful Shutdown (`product-run-stream.ts`).
 * Author: Tanner
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_IMAGE_FILE_BYTES, MAX_IMAGE_TOTAL_BYTES } from '@osmat/protocol';
import type {
  RunStreamSseEvent,
  ToolApprovalDecision,
  ToolApprovalRequest,
  WireImageAttachment,
} from '@osmat/protocol';
import { parkRunOnSignal, resumeParkedRunWithSignal } from '@osmat/harness';
import { createHardwareApprovalRequest, signHardwareApproval } from '@osmat/mobile-bridge';
import {
  checkResumeUpstreamReadiness,
  classifyToolReplaySafety,
  launchResumedParkedRun,
  mapApprovalParkReason,
  type ParkedApprovalResumeDescriptor,
} from './durable-approval-park.js';
import { hasProxyForwardingHeaders } from './http-security.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

const VALID_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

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
  sessionId: string;
  res?: ServerResponse;
  store: OsmatHubStore;
  options: OsmatProductRouteOptions;
}) {
  const { runId, sessionId, res, store, options } = params;
  const { productStore } = options;

  let pendingDeltaKind: 'text_delta' | 'thinking_delta' | null = null;
  let pendingDeltaText = '';
  let pendingDeltaTurn = 0;
  let deltaTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalNonceSeq = 0;

  const unsubscribeInitial = res
    ? productStore.subscribeRunEvents(runId, 0, (seq, ev) => {
        writeSseFrameWithId(res, seq, ev);
      }).unsubscribe
    : () => {};

  const heartbeat = res
    ? setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15_000)
    : null;
  heartbeat?.unref?.();

  const onInitialClose = (): void => {
    // Decoupled from run abort! Closing WebView2 to tray only detaches this SSE subscriber.
    if (heartbeat) clearInterval(heartbeat);
    unsubscribeInitial();
  };
  res?.on('close', onInitialClose);

  const flushPendingDelta = (): void => {
    if (deltaTimer !== null) {
      clearTimeout(deltaTimer);
      deltaTimer = null;
    }
    if (pendingDeltaKind === null || !pendingDeltaText) {
      pendingDeltaKind = null;
      pendingDeltaText = '';
      return;
    }
    const frame: RunStreamSseEvent = {
      type: pendingDeltaKind,
      sessionId,
      turn: pendingDeltaTurn,
      delta: pendingDeltaText,
    };
    pendingDeltaKind = null;
    pendingDeltaText = '';
    productStore.pushRunEvent(runId, frame);
  };

  const publishEvent = (ev: RunStreamSseEvent): void => {
    if (ev.type === 'text_delta' || ev.type === 'thinking_delta') {
      if (pendingDeltaKind !== null && (pendingDeltaKind !== ev.type || pendingDeltaTurn !== ev.turn)) {
        flushPendingDelta();
      }
      pendingDeltaKind = ev.type;
      pendingDeltaTurn = ev.turn;
      pendingDeltaText += ev.delta;
      if (deltaTimer === null) {
        deltaTimer = setTimeout(flushPendingDelta, 16);
        deltaTimer.unref?.();
      }
      return;
    }
    flushPendingDelta();
    let frame: RunStreamSseEvent = ev.type === 'run_start' ? { ...ev, runId } : ev;
    if (ev.type === 'approval_needed' && !ev.approvalId) {
      approvalNonceSeq += 1;
      const pendingApproval = createHardwareApprovalRequest({
        runId,
        action: ev.toolName,
        detail: `${ev.code}: ${ev.reason}`,
        risk: ev.code.includes('CASHIER') ? 'critical' : 'high',
        signer: ev.code.includes('CASHIER') ? 'StrongBox_EC_P256' : 'Desktop_Owner_Confirm',
        nonce: `${ev.toolCallId ?? 'evt'}:${approvalNonceSeq}`,
        createdAt: new Date().toISOString(),
      });
      store.upsertApproval(pendingApproval);
      frame = { ...ev, approvalId: pendingApproval.approvalId };
    }
    productStore.pushRunEvent(runId, frame);
  };

  const createApprovalWaiter = (
    turnRef: () => number,
    signal: AbortSignal,
    resumeCtx?: Omit<
      ParkedApprovalResumeDescriptor,
      'runId' | 'sessionId' | 'approvalId' | 'toolCallId' | 'toolName' | 'toolInput' | 'code' | 'reason' | 'risk' | 'replaySafety' | 'createdAt' | 'activeLeafId'
    > & { getActiveLeafId?: () => string | null | undefined },
  ) => {
    return (req: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
      flushPendingDelta();
      approvalNonceSeq += 1;
      const pendingApproval = createHardwareApprovalRequest({
        runId,
        action: req.toolName,
        detail: `${req.code}: ${req.reason}`,
        risk: req.risk === 'critical' ? 'critical' : 'high',
        signer: req.code.includes('CASHIER') ? 'StrongBox_EC_P256' : 'Desktop_Owner_Confirm',
        nonce: `${req.toolCallId}:${approvalNonceSeq}`,
        createdAt: new Date().toISOString(),
      });
      store.upsertApproval(pendingApproval);
      const approvalId = pendingApproval.approvalId;

      const replaySafety = classifyToolReplaySafety(req.toolName, req.risk);
      const parkTicket = parkRunOnSignal({
        runId,
        sessionId,
        reason: mapApprovalParkReason(req.code, req.risk),
        checkpointStep: approvalNonceSeq,
        replaySafety,
      });
      const sessSnap = productStore.getSession(sessionId);
      const settingsSnap = productStore.getSettings();
      const descriptor: ParkedApprovalResumeDescriptor = {
        runId,
        sessionId,
        approvalId,
        toolCallId: req.toolCallId,
        toolName: req.toolName,
        toolInput: { ...req.input },
        code: req.code,
        reason: req.reason,
        risk: req.risk,
        replaySafety,
        activeLeafId: resumeCtx?.getActiveLeafId ? resumeCtx.getActiveLeafId() : sessSnap?.activeLeafId,
        modelId: resumeCtx?.modelId || sessSnap?.modelId || settingsSnap.defaultModelId || 'anthropic/claude-opus-4-6',
        harnessMode: resumeCtx?.harnessMode ?? sessSnap?.harnessMode ?? settingsSnap.defaultHarnessMode,
        permissionPolicy: resumeCtx?.permissionPolicy ?? 'strict',
        executionPlane: resumeCtx?.executionPlane ?? sessSnap?.executionPlane ?? settingsSnap.defaultExecutionPlane,
        strengthProfile: resumeCtx?.strengthProfile ?? sessSnap?.strengthProfile ?? 'auto',
        ...(resumeCtx?.workspacePath ?? sessSnap?.workspacePath
          ? { workspacePath: resumeCtx?.workspacePath ?? sessSnap?.workspacePath }
          : {}),
        maxTurns: resumeCtx?.maxTurns ?? 25,
        tieredTools: resumeCtx?.tieredTools ?? true,
        createdAt: pendingApproval.createdAt,
      };
      productStore.durableParks.saveParkedApproval({ ticket: parkTicket, descriptor });
      store.saveParkedRun(parkTicket);

      return new Promise<ToolApprovalDecision>((resolveDecision) => {
        let settled = false;
        const finishDecision = (dec: ToolApprovalDecision): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          productStore.removePendingApproval(runId, approvalId);
          publishEvent({
            type: 'approval_resolved',
            sessionId,
            turn: turnRef(),
            approvalId,
            toolCallId: req.toolCallId,
            toolName: req.toolName,
            approved: dec.approved,
          });
          resolveDecision(dec);
        };
        const onAbort = (): void => {
          finishDecision({ approved: false, reason: 'Run aborted while waiting for approval.' });
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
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
        });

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

        if (options.fcmPush) {
          void options.fcmPush
            .sendNotification({
              title: `等待确认：${req.toolName}`,
              body: `${req.code}: ${req.reason}`.slice(0, 200),
              type: 'approval',
              sessionId,
              approvalId,
              suppressWhenPcActive: true,
            })
            .catch(() => {});
        }
      });
    };
  };

  const cleanup = (): void => {
    flushPendingDelta();
    if (heartbeat) clearInterval(heartbeat);
    res?.off('close', onInitialClose);
    unsubscribeInitial();
    if (res && !res.writableEnded) res.end();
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

  const eventsMatch = method === 'GET' ? /^\/v1\/runs\/([^/]+)\/events$/.exec(pathname) : null;
  if (eventsMatch) {
    const runId = decodeURIComponent(eventsMatch[1]!);
    const reqUrl = new URL(req.url || pathname, 'http://127.0.0.1');
    const afterRaw = reqUrl.searchParams.get('after') ?? req.headers['last-event-id'];
    const afterSeq = typeof afterRaw === 'string' ? Number.parseInt(afterRaw, 10) || 0 : 0;

    let ended = false;
    let unsub = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const sub = productStore.subscribeRunEvents(runId, afterSeq, (seq, ev) => {
      if (ended || res.writableEnded || res.destroyed) return;
      writeSseFrameWithId(res, seq, ev);
      if (ev.type === 'run_done' || ev.type === 'run_error') {
        ended = true;
        if (heartbeat) clearInterval(heartbeat);
        unsub();
        if (!res.writableEnded && !res.destroyed) res.end();
      }
    });
    if (!sub.found) {
      sendJson(res, 404, { ok: false, error: 'run_not_found', message: `Run "${runId}" not found or expired.` });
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
      ended = true;
      unsub();
      if (!res.writableEnded && !res.destroyed) res.end();
      return true;
    }
    heartbeat = setInterval(() => {
      if (!ended && !res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
    res.on('close', () => {
      ended = true;
      if (heartbeat) clearInterval(heartbeat);
      unsub();
    });
    return true;
  }

  const approvalMatch = method === 'POST' ? /^\/v1\/approvals\/([^/]+)$/.exec(pathname) : null;
  if (approvalMatch) {
    const approvalId = decodeURIComponent(approvalMatch[1]!);
    const body = await readJsonBody(req);
    const approved = typeof body.approved === 'boolean' ? body.approved : body.decision === 'approved';
    const allowInSession = body.allowInSession === true;
    const reason = typeof body.reason === 'string' ? body.reason : undefined;

    const durableLookup = productStore.durableParks.getByApprovalOrToolCallId(approvalId);
    if (durableLookup.found) {
      if (durableLookup.corrupt) {
        sendJson(res, 409, { ok: false, error: 'corrupt_park_descriptor', message: durableLookup.message });
        return true;
      }
      const { ticket, descriptor } = durableLookup.record;
      if (ticket.status === 'expired') {
        sendJson(res, 409, { ok: false, error: 'park_ticket_expired', message: `Parked approval "${descriptor.approvalId}" has expired.` });
        return true;
      }
      if (ticket.status !== 'parked') {
        sendJson(res, 409, { ok: false, error: 'already_resumed', message: `Parked approval "${descriptor.approvalId}" has already been resumed.` });
        return true;
      }

      const activeLiveCtrl = productStore.getActiveRun(descriptor.runId);
      const hasLiveWaiter = Boolean(activeLiveCtrl?.pendingApprovals.has(descriptor.approvalId));

      let resumeEndpointBase = '';
      let resumeApiKey = '';
      if (!hasLiveWaiter) {
        if (!productStore.getSession(descriptor.sessionId)) {
          sendJson(res, 409, {
            ok: false,
            error: 'session_not_found',
            message: `Session "${descriptor.sessionId}" no longer exists for parked approval "${descriptor.approvalId}".`,
          });
          return true;
        }
        const readiness = checkResumeUpstreamReadiness(descriptor, options);
        if (!readiness.ok) {
          sendJson(res, readiness.status, { ok: false, error: readiness.error, message: readiness.message });
          return true;
        }
        resumeEndpointBase = readiness.endpointBase;
        resumeApiKey = readiness.apiKey;
      }

      const signalPayload = JSON.stringify({ approvalId: descriptor.approvalId, approved, allowInSession, ...(reason ? { reason } : {}) });
      let resumedTicket;
      try {
        resumedTicket = resumeParkedRunWithSignal(ticket, signalPayload);
      } catch (err) {
        sendJson(res, 409, {
          ok: false,
          error: 'park_resume_rejected',
          message: err instanceof Error ? err.message : String(err),
        });
        return true;
      }

      // Atomically claim the parked ticket before waking or launching continuation to prevent duplicate unsafe execution.
      if (!productStore.durableParks.tryMarkResumedAtomic(descriptor.approvalId, resumedTicket)) {
        sendJson(res, 409, { ok: false, error: 'already_resumed', message: `Parked approval "${descriptor.approvalId}" has already been resumed.` });
        return true;
      }
      store.saveParkedRun(resumedTicket);

      const baseApproval =
        store.getApproval(descriptor.approvalId) ??
        {
          ...createHardwareApprovalRequest({
            runId: descriptor.runId,
            action: descriptor.toolName,
            detail: `${descriptor.code}: ${descriptor.reason}`,
            risk: descriptor.risk === 'critical' ? 'critical' : 'high',
            signer: descriptor.code.includes('CASHIER') ? 'StrongBox_EC_P256' : 'Desktop_Owner_Confirm',
            nonce: `${descriptor.toolCallId}:resumed`,
            createdAt: descriptor.createdAt,
          }),
          approvalId: descriptor.approvalId,
        };
      const signed = signHardwareApproval(baseApproval, approved);
      store.upsertApproval(signed);

      const liveRes = productStore.resolvePendingApproval(descriptor.approvalId, { approved, allowInSession, reason });
      if (liveRes.found) {
        sendJson(res, 200, {
          ok: true,
          resumed: true,
          runId: liveRes.runId ?? descriptor.runId,
          sessionId: liveRes.sessionId ?? descriptor.sessionId,
          ticket: resumedTicket,
          approval: signed,
        });
        return true;
      }

      if (approved && allowInSession) {
        productStore.allowToolInSession(descriptor.sessionId, descriptor.toolName);
      }
      const launched = launchResumedParkedRun({
        descriptor,
        approved,
        reason,
        endpointBase: resumeEndpointBase,
        apiKey: resumeApiKey,
        store,
        options,
        createSink: (sinkParams) => createDetachedRunEventSink(sinkParams),
      });
      sendJson(res, 200, {
        ok: true,
        resumed: true,
        restarted: true,
        runId: launched.runId,
        sessionId: launched.sessionId,
        ticket: resumedTicket,
        approval: signed,
      });
      return true;
    }

    const liveRes = productStore.resolvePendingApproval(approvalId, { approved, allowInSession, reason });
    const storeId = liveRes.approval?.approvalId ?? approvalId;
    const existing = store.getApproval(storeId);
    if (!existing && !liveRes.found) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Approval ${approvalId} not found.` });
      return true;
    }
    const signed = existing ? signHardwareApproval(existing, approved) : undefined;
    if (signed) store.upsertApproval(signed);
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

  if (method === 'POST' && pathname === '/v1/internal/shutdown') {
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
    productStore.abortAllActiveRuns();
    await Promise.all([store.flush(), productStore.flush()]);
    sendJson(res, 200, { ok: true, shuttingDown: true });
    if (options.onShutdownRequested) {
      setTimeout(() => options.onShutdownRequested?.(), 25).unref?.();
    }
    return true;
  }

  return false;
}
