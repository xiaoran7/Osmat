/**
 * Detached Active Run, Reconnectable SSE Replay Buffer, Live Steer & Approval Registry (`product-run-registry.ts`).
 * Decouples local Osmat Agent execution from WebView/HTTP socket lifecycle so closing to tray never kills active runs.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import type { RunStreamSseEvent, ToolApprovalDecision, WireUserMessage } from '@osmat/protocol';
import type { ActiveRunController, ActiveRunSummary, PendingRunApprovalState } from './product-store-helpers.js';

export type { ActiveRunController, ActiveRunSummary, PendingRunApprovalState };

export interface ApprovalResolveScope {
  sessionId?: string;
  runId?: string;
}

export interface ResolvePendingApprovalResult {
  found: boolean;
  conflict?: 'scope_mismatch' | 'ambiguous_tool_call_id';
  message?: string;
  runId?: string;
  sessionId?: string;
  approval?: Omit<PendingRunApprovalState, 'resolve'>;
}

const MAX_BUFFERED_EVENTS_PER_RUN = 1024;
const FINISHED_RUN_TTL_MS = 60_000;
const MAX_RECENT_FINISHED_RUNS = 32;
export const MAX_RUN_BODY_BYTES = 32 * 1024 * 1024;

export class ProductRunRegistry {
  private readonly activeRuns = new Map<string, ActiveRunController>();
  private readonly activeRunsBySession = new Map<string, ActiveRunController>();
  private readonly recentFinished = new Map<string, ActiveRunController>();

  private pruneRecentFinished(): void {
    const now = Date.now();
    for (const [id, ctrl] of this.recentFinished) {
      if (ctrl.finishedAtMs && now - ctrl.finishedAtMs > FINISHED_RUN_TTL_MS) {
        this.recentFinished.delete(id);
      }
    }
    while (this.recentFinished.size > MAX_RECENT_FINISHED_RUNS) {
      const oldest = this.recentFinished.keys().next().value;
      if (oldest === undefined) break;
      this.recentFinished.delete(oldest);
    }
  }

  private cancelPendingApproval(ctrl: ActiveRunController, reason: string): void {
    const pending = ctrl.pendingApproval;
    if (!pending) return;
    ctrl.pendingApproval = undefined;
    try {
      pending.resolve({ approved: false, reason });
    } catch { /* ignore */ }
  }

  private terminateRunWithError(ctrl: ActiveRunController, reason: string): void {
    this.cancelPendingApproval(ctrl, reason);
    ctrl.abortController.abort();
    const errEv: RunStreamSseEvent = {
      type: 'run_error',
      sessionId: ctrl.sessionId,
      turn: 0,
      message: reason,
    };
    ctrl.lastSeq += 1;
    const seq = ctrl.lastSeq;
    ctrl.events.push({ seq, event: errEv });
    if (ctrl.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
      ctrl.events.splice(0, ctrl.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
    }
    ctrl.status = 'failed';
    ctrl.steerQueue.length = 0;
    ctrl.finishedAtMs = Date.now();
    for (const sub of [...ctrl.subscribers]) {
      try {
        sub(seq, errEv);
      } catch { /* isolate bad subscriber */ }
    }
    ctrl.subscribers.clear();
    if (this.activeRuns.get(ctrl.runId) === ctrl) this.activeRuns.delete(ctrl.runId);
    if (this.activeRunsBySession.get(ctrl.sessionId) === ctrl) this.activeRunsBySession.delete(ctrl.sessionId);
    this.recentFinished.set(ctrl.runId, ctrl);
    this.pruneRecentFinished();
  }

  registerRun(runId: string | undefined, sessionId: string): ActiveRunController {
    const cleanRunId = runId?.trim() || `run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const priorSessionRun = this.activeRunsBySession.get(sessionId);
    if (priorSessionRun) {
      this.terminateRunWithError(priorSessionRun, 'Superseded by a new run in this session.');
    }
    const priorSameId = this.activeRuns.get(cleanRunId);
    if (priorSameId && priorSameId !== priorSessionRun) {
      this.terminateRunWithError(priorSameId, 'Superseded by a new run.');
    }
    const ctrl: ActiveRunController = {
      runId: cleanRunId,
      sessionId,
      startedAt: new Date().toISOString(),
      status: 'running',
      abortController: new AbortController(),
      steerQueue: [],
      events: [],
      lastSeq: 0,
      subscribers: new Set(),
    };
    this.recentFinished.delete(cleanRunId);
    this.activeRuns.set(cleanRunId, ctrl);
    this.activeRunsBySession.set(sessionId, ctrl);
    return ctrl;
  }

  pushRunEvent(runId: string, event: RunStreamSseEvent): number {
    const ctrl = this.activeRuns.get(runId.trim());
    if (!ctrl) return 0;
    ctrl.lastSeq += 1;
    const seq = ctrl.lastSeq;
    // Coalesce consecutive tool_output_delta chunks for the same call/stream inside the replay buffer
    // so noisy shell output never evicts critical lifecycle events (run_start, tool_start, approval_needed).
    const lastBuffered = ctrl.events[ctrl.events.length - 1];
    if (
      event.type === 'tool_output_delta' &&
      lastBuffered &&
      lastBuffered.event.type === 'tool_output_delta' &&
      lastBuffered.event.toolCallId === event.toolCallId &&
      lastBuffered.event.stream === event.stream &&
      lastBuffered.event.delta.length + event.delta.length <= 4096
    ) {
      lastBuffered.seq = seq;
      lastBuffered.event = { ...lastBuffered.event, delta: lastBuffered.event.delta + event.delta };
    } else {
      ctrl.events.push({ seq, event });
      if (ctrl.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
        ctrl.events.splice(0, ctrl.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
      }
    }
    if (event.type === 'run_done') ctrl.status = 'completed';
    else if (event.type === 'run_error') ctrl.status = 'failed';
    for (const sub of [...ctrl.subscribers]) {
      try {
        sub(seq, event);
      } catch { /* isolate bad subscriber */ }
    }
    return seq;
  }

  subscribeRun(
    runId: string,
    afterSeq: number,
    listener: (seq: number, event: RunStreamSseEvent) => void,
  ): { found: boolean; finished: boolean; replay: Array<{ seq: number; event: RunStreamSseEvent }>; unsubscribe: () => void } {
    this.pruneRecentFinished();
    const key = runId.trim();
    const ctrl = this.activeRuns.get(key) ?? this.recentFinished.get(key);
    if (!ctrl) {
      return { found: false, finished: true, replay: [], unsubscribe: () => {} };
    }
    const replay = ctrl.events.filter((item) => item.seq > afterSeq);
    const finished = !this.activeRuns.has(key);
    if (!finished) {
      ctrl.subscribers.add(listener);
    }
    return {
      found: true,
      finished,
      replay,
      unsubscribe: () => {
        ctrl.subscribers.delete(listener);
      },
    };
  }

  setPendingApproval(runId: string, pending: PendingRunApprovalState): void {
    const ctrl = this.activeRuns.get(runId.trim());
    if (!ctrl) return;
    ctrl.pendingApproval = pending;
    ctrl.status = 'awaiting_approval';
  }

  resolvePendingApproval(
    approvalIdOrToolCallId: string,
    decision: ToolApprovalDecision,
    scope?: ApprovalResolveScope,
  ): ResolvePendingApprovalResult {
    const target = approvalIdOrToolCallId.trim();
    if (!target) return { found: false };
    const reqSessionId = scope?.sessionId?.trim() || undefined;
    const reqRunId = scope?.runId?.trim() || undefined;
    // Prefer exact approvalId matches over provider toolCallId (only unique within a single turn).
    const exactCandidates: ActiveRunController[] = [];
    const toolCandidates: ActiveRunController[] = [];
    for (const ctrl of this.activeRuns.values()) {
      const pending = ctrl.pendingApproval;
      if (!pending) continue;
      if (pending.approvalId === target) exactCandidates.push(ctrl);
      else if (pending.toolCallId === target) toolCandidates.push(ctrl);
    }
    const candidates = exactCandidates.length > 0 ? exactCandidates : toolCandidates;
    if (candidates.length === 0) return { found: false };
    const scoped = candidates.filter(
      (ctrl) => (!reqSessionId || ctrl.sessionId === reqSessionId) && (!reqRunId || ctrl.runId === reqRunId),
    );
    if (scoped.length === 0) {
      return {
        found: false,
        conflict: 'scope_mismatch',
        message: `Approval "${target}" does not match the provided sessionId/runId scope.`,
      };
    }
    if (scoped.length > 1) {
      return {
        found: false,
        conflict: 'ambiguous_tool_call_id',
        message: `Multiple active runs share approval target "${target}"; specify sessionId and runId.`,
      };
    }
    const selected = scoped[0]!;
    const { resolve, ...meta } = selected.pendingApproval!;
    selected.pendingApproval = undefined;
    selected.status = 'running';
    resolve(decision);
    return { found: true, runId: selected.runId, sessionId: selected.sessionId, approval: meta };
  }

  listActiveRuns(sessionId?: string): ActiveRunSummary[] {
    const cleanSid = sessionId?.trim();
    const out: ActiveRunSummary[] = [];
    for (const ctrl of this.activeRuns.values()) {
      if (cleanSid && ctrl.sessionId !== cleanSid) continue;
      const pending = ctrl.pendingApproval
        ? (() => {
            const { resolve: _r, ...meta } = ctrl.pendingApproval!;
            return meta;
          })()
        : null;
      out.push({
        runId: ctrl.runId,
        sessionId: ctrl.sessionId,
        status: ctrl.status,
        startedAt: ctrl.startedAt,
        lastSeq: ctrl.lastSeq,
        pendingApproval: pending,
      });
    }
    return out;
  }

  finishRun(runId: string, expectedCtrl?: ActiveRunController): void {
    const key = runId.trim();
    const ctrl = this.activeRuns.get(key);
    if (!ctrl || (expectedCtrl && ctrl !== expectedCtrl)) return;
    this.activeRuns.delete(key);
    this.cancelPendingApproval(ctrl, 'Run finished.');
    if (this.activeRunsBySession.get(ctrl.sessionId) === ctrl) {
      this.activeRunsBySession.delete(ctrl.sessionId);
    }
    if (ctrl.status === 'running' || ctrl.status === 'awaiting_approval') {
      ctrl.status = ctrl.abortController.signal.aborted ? 'failed' : 'completed';
    }
    ctrl.steerQueue.length = 0;
    ctrl.finishedAtMs = Date.now();
    ctrl.subscribers.clear();
    this.recentFinished.set(key, ctrl);
    this.pruneRecentFinished();
  }

  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined {
    const key = runIdOrSessionId.trim();
    return this.activeRuns.get(key) ?? this.activeRunsBySession.get(key);
  }

  enqueueSteer(runId: string, message: WireUserMessage) {
    const ctrl = this.getActiveRun(runId);
    if (!ctrl || ctrl.abortController.signal.aborted || ctrl.status === 'completed' || ctrl.status === 'failed') {
      return { error: 'run_not_active', status: 404 } as const;
    }
    if (message.images?.length && !ctrl.acceptsSteerImages) {
      return { error: 'steer_images_unavailable', status: 409 } as const;
    }
    const bytes = [...ctrl.steerQueue, message].reduce((total, item) =>
      total + Buffer.byteLength(item.content) + (item.images?.reduce((sum, image) => sum + image.dataBase64.length, 0) ?? 0), 0);
    if (bytes > MAX_RUN_BODY_BYTES) {
      return { error: 'payload_too_large', status: 413 } as const;
    }
    ctrl.steerQueue.push(message);
    return { queuedCount: ctrl.steerQueue.length, sessionId: ctrl.sessionId };
  }

  drainSteer(runId: string): WireUserMessage[] {
    const ctrl = this.activeRuns.get(runId.trim());
    return ctrl && ctrl.steerQueue.length > 0 ? ctrl.steerQueue.splice(0, ctrl.steerQueue.length) : [];
  }

  abortRun(runId: string): { ok: boolean; sessionId?: string } {
    const ctrl = this.getActiveRun(runId);
    if (!ctrl) return { ok: false };
    this.cancelPendingApproval(ctrl, 'Run aborted by user.');
    ctrl.abortController.abort();
    return { ok: true, sessionId: ctrl.sessionId };
  }

  abortSessionRun(sessionId: string): boolean {
    const cleanSessionId = sessionId.trim();
    const ctrl = this.activeRunsBySession.get(cleanSessionId);
    if (!ctrl) return false;
    this.terminateRunWithError(ctrl, 'Session run aborted.');
    return true;
  }

  abortAllActiveRuns(): void {
    for (const ctrl of [...this.activeRuns.values()]) {
      this.terminateRunWithError(ctrl, 'Server shutting down.');
    }
    this.activeRuns.clear();
    this.activeRunsBySession.clear();
  }
}
