/**
 * Detached Active Run, Reconnectable SSE Replay Buffer, Live Steer & Approval Registry (`product-run-registry.ts`).
 * Decouples local Osmat Agent execution from WebView/HTTP socket lifecycle so closing to tray never kills active runs.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { MAX_RUN_BODY_BYTES, type RunStreamSseEvent, type ToolApprovalDecision, type WireUserMessage } from '@osmat/protocol';
import type { ActiveRunController, ActiveRunSummary, PendingRunApprovalState, RegisterRunOptions } from './product-store-helpers.js';
import { findSteerConfigMismatch, type SteerRunConfig } from './steer-config.js';

export { MAX_RUN_BODY_BYTES };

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
const ACTIVE_REPLAY_BYTES = 1024 * 1024;
const FINISHED_REPLAY_BYTES = 256 * 1024;
const MAX_DELTA_EVICTION_PREFIX = 64;
const FINISHED_RUN_TTL_MS = 60_000;
const MAX_RECENT_FINISHED_RUNS = 32;
export const DEFAULT_RUN_DRAIN_TIMEOUT_MS = 500;

export interface RunDrainResult {
  drained: boolean;
  remaining: number;
}

/** Error of a run that another run in the same conversation replaced. */
export const SUPERSEDED_IN_SESSION = 'Superseded by a new run in this session.';

/** Error raised when a caller attempts to register a runId already active in a different session. */
export class RunIdConflictError extends Error {
  readonly code = 'run_id_conflict' as const;
  readonly runId: string;

  constructor(runId: string) {
    super(`Run ID "${runId}" is already active in another session.`);
    this.name = 'RunIdConflictError';
    this.runId = runId;
  }
}

export class ProductRunRegistry {
  private readonly activeRuns = new Map<string, ActiveRunController>();
  private readonly activeRunsBySession = new Map<string, Set<ActiveRunController>>();
  private readonly recentFinished = new Map<string, ActiveRunController>();
  private expiryTimer?: NodeJS.Timeout;

  private removeSessionRunRef(ctrl: ActiveRunController): void {
    const group = this.activeRunsBySession.get(ctrl.sessionId);
    if (!group) return;
    group.delete(ctrl);
    if (group.size === 0) this.activeRunsBySession.delete(ctrl.sessionId);
  }

  private pruneRecentFinished(): void {
    const now = Date.now();
    for (const [id, ctrl] of this.recentFinished) {
      if (ctrl.finishedAtMs !== undefined && now - ctrl.finishedAtMs > FINISHED_RUN_TTL_MS) {
        this.recentFinished.delete(id);
      }
    }
    while (this.recentFinished.size > MAX_RECENT_FINISHED_RUNS) {
      const oldest = this.recentFinished.keys().next().value;
      if (oldest === undefined) break;
      this.recentFinished.delete(oldest);
    }
    const oldestFinish = this.recentFinished.values().next().value?.finishedAtMs;
    if (!this.expiryTimer && oldestFinish !== undefined) {
      this.expiryTimer = setTimeout(() => {
        this.expiryTimer = undefined;
        this.pruneRecentFinished();
      }, oldestFinish + FINISHED_RUN_TTL_MS + 1 - now);
      this.expiryTimer.unref();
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

  private getGuardedActiveRun(runId: string, expectedCtrl?: ActiveRunController): ActiveRunController | undefined {
    const ctrl = this.activeRuns.get(runId.trim());
    if (!ctrl || (expectedCtrl && ctrl !== expectedCtrl)) return undefined;
    return ctrl;
  }

  private trimReplay(ctrl: ActiveRunController, budget: number): void {
    const latest = ctrl.events.at(-1);
    if (latest && latest.bytes > budget) {
      ctrl.events.length = 0;
      ctrl.bufferedBytes = 0;
      ctrl.maxEvictedSeq = latest.seq;
      return;
    }
    while (ctrl.events.length > 1 && (ctrl.events.length > MAX_BUFFERED_EVENTS_PER_RUN || ctrl.bufferedBytes > budget)) {
      const prefixLimit = Math.min(MAX_DELTA_EVICTION_PREFIX, ctrl.events.length - 1);
      let deltaIdx = -1;
      for (let index = 0; index < prefixLimit; index += 1) {
        const type = ctrl.events[index]!.event.type;
        if (type === 'tool_output_delta' || type === 'text_delta' || type === 'thinking_delta') {
          deltaIdx = index;
          break;
        }
      }
      const [evicted] = ctrl.events.splice(deltaIdx >= 0 ? deltaIdx : 0, 1);
      ctrl.bufferedBytes -= evicted!.bytes;
      ctrl.maxEvictedSeq = Math.max(ctrl.maxEvictedSeq, evicted!.seq);
    }
  }

  private appendBufferedEvent(ctrl: ActiveRunController, seq: number, event: RunStreamSseEvent): void {
    let bytes = event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'tool_output_delta'
      ? 128 + Buffer.byteLength(event.delta)
      : Buffer.byteLength(JSON.stringify(event));
    if (event.type === 'run_error' && bytes > FINISHED_REPLAY_BYTES) {
      const prefix = Buffer.from(event.message.slice(0, 8192)).toString();
      event = { ...event, message: `${prefix}… [truncated]` };
      bytes = Buffer.byteLength(JSON.stringify(event));
    }
    ctrl.events.push({ seq, event, bytes });
    ctrl.bufferedBytes += bytes;
    this.trimReplay(ctrl, ACTIVE_REPLAY_BYTES);
  }

  private retainFinished(ctrl: ActiveRunController): void {
    this.trimReplay(ctrl, FINISHED_REPLAY_BYTES);
    this.recentFinished.set(ctrl.runId, ctrl);
    this.pruneRecentFinished();
  }

  private notifyFinishListeners(ctrl: ActiveRunController): void {
    if (!ctrl.finishListeners || ctrl.finishListeners.size === 0) return;
    for (const onFinish of [...ctrl.finishListeners]) {
      try {
        onFinish();
      } catch { /* isolate bad subscriber */ }
    }
    ctrl.finishListeners.clear();
  }

  private terminateRunWithError(ctrl: ActiveRunController, reason: string): void {
    ctrl.abortController.abort();
    this.cancelPendingApproval(ctrl, reason);
    const errEv: RunStreamSseEvent = {
      type: 'run_error',
      sessionId: ctrl.sessionId,
      turn: 0,
      message: reason,
    };
    ctrl.lastSeq += 1;
    const seq = ctrl.lastSeq;
    this.appendBufferedEvent(ctrl, seq, errEv);
    ctrl.status = 'failed';
    ctrl.steerQueue.length = 0;
    ctrl.finishedAtMs = Date.now();
    for (const sub of [...ctrl.subscribers]) {
      try {
        sub(seq, errEv);
      } catch { /* isolate bad subscriber */ }
    }
    this.notifyFinishListeners(ctrl);
    ctrl.subscribers.clear();
    if (this.activeRuns.get(ctrl.runId) === ctrl) this.activeRuns.delete(ctrl.runId);
    this.removeSessionRunRef(ctrl);
    this.retainFinished(ctrl);
  }

  registerRun(runId: string | undefined, sessionId: string, opts?: RegisterRunOptions): ActiveRunController {
    const cleanRunId = runId?.trim() || `run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const existingActive = this.activeRuns.get(cleanRunId);
    if (existingActive && existingActive.sessionId !== sessionId) {
      throw new RunIdConflictError(cleanRunId);
    }
    const cleanGroupId = opts?.compareGroupId?.trim() || undefined;
    const cleanModelId = opts?.modelId?.trim() || undefined;
    const cleanTargetIndex = typeof opts?.targetIndex === 'number' && Number.isFinite(opts.targetIndex)
      ? Math.floor(opts.targetIndex)
      : undefined;
    const cleanUserEntryId = opts?.userEntryId?.trim() || undefined;
    const priorSessionRuns = this.activeRunsBySession.get(sessionId);
    if (priorSessionRuns) {
      for (const prior of [...priorSessionRuns]) {
        if (cleanGroupId && prior.compareGroupId === cleanGroupId) continue;
        this.terminateRunWithError(prior, SUPERSEDED_IN_SESSION);
      }
    }
    const priorSameId = this.activeRuns.get(cleanRunId);
    if (priorSameId) {
      this.terminateRunWithError(priorSameId, 'Superseded by a new run.');
    }
    const ctrl: ActiveRunController = {
      runId: cleanRunId,
      sessionId,
      ...(cleanGroupId ? { compareGroupId: cleanGroupId } : {}),
      ...(cleanModelId ? { modelId: cleanModelId } : {}),
      ...(cleanTargetIndex !== undefined ? { targetIndex: cleanTargetIndex } : {}),
      ...(cleanUserEntryId ? { userEntryId: cleanUserEntryId } : {}),
      startedAt: new Date().toISOString(),
      status: 'running',
      abortController: new AbortController(),
      steerQueue: [],
      events: [],
      bufferedBytes: 0,
      lastSeq: 0,
      maxEvictedSeq: 0,
      subscribers: new Set(),
      finishListeners: new Set(),
    };
    this.recentFinished.delete(cleanRunId);
    this.activeRuns.set(cleanRunId, ctrl);
    let sessionSet = this.activeRunsBySession.get(sessionId);
    if (!sessionSet) {
      sessionSet = new Set();
      this.activeRunsBySession.set(sessionId, sessionSet);
    }
    sessionSet.add(ctrl);
    return ctrl;
  }

  pushRunEvent(runId: string, event: RunStreamSseEvent, expectedCtrl?: ActiveRunController): number {
    const ctrl = this.getGuardedActiveRun(runId, expectedCtrl);
    if (!ctrl) return 0;
    ctrl.lastSeq += 1;
    const seq = ctrl.lastSeq;
    this.appendBufferedEvent(ctrl, seq, event);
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
    onFinish?: () => void,
  ): {
    found: boolean;
    finished: boolean;
    replay: Array<{ seq: number; event: RunStreamSseEvent }>;
    replayGap: boolean;
    oldestRetainedSeq?: number;
    latestSeq: number;
    unsubscribe: () => void;
  } {
    this.pruneRecentFinished();
    const key = runId.trim();
    const ctrl = this.activeRuns.get(key) ?? this.recentFinished.get(key);
    if (!ctrl) {
      return { found: false, finished: true, replay: [], replayGap: false, latestSeq: 0, unsubscribe: () => {} };
    }
    const normalizedAfter = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
    const replayGap = ctrl.maxEvictedSeq > normalizedAfter;
    const oldestRetainedSeq =
      ctrl.maxEvictedSeq > 0
        ? ctrl.events.find((item) => item.seq > ctrl.maxEvictedSeq)?.seq
        : ctrl.events[0]?.seq;
    const replay = [];
    for (const { seq, event } of ctrl.events) {
      if (seq > normalizedAfter) replay.push({ seq, event });
    }
    const finished = !this.activeRuns.has(key) || ctrl.status === 'completed' || ctrl.status === 'failed';
    if (!finished && !replayGap) {
      ctrl.subscribers.add(listener);
      if (onFinish) {
        if (!ctrl.finishListeners) ctrl.finishListeners = new Set();
        ctrl.finishListeners.add(onFinish);
      }
    }
    return {
      found: true,
      finished,
      replay,
      replayGap,
      oldestRetainedSeq,
      latestSeq: ctrl.lastSeq,
      unsubscribe: () => {
        ctrl.subscribers.delete(listener);
        if (onFinish) ctrl.finishListeners?.delete(onFinish);
      },
    };
  }

  setPendingApproval(runId: string, pending: PendingRunApprovalState, expectedCtrl?: ActiveRunController): void {
    const ctrl = this.getGuardedActiveRun(runId, expectedCtrl);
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
        ...(ctrl.compareGroupId ? { compareGroupId: ctrl.compareGroupId } : {}),
        ...(ctrl.modelId ? { modelId: ctrl.modelId } : {}),
        ...(ctrl.targetIndex !== undefined ? { targetIndex: ctrl.targetIndex } : {}),
        ...(ctrl.userEntryId ? { userEntryId: ctrl.userEntryId } : {}),
        status: ctrl.status,
        startedAt: ctrl.startedAt,
        lastSeq: ctrl.lastSeq,
        pendingApproval: pending,
      });
    }
    return out;
  }

  finishRun(runId: string, expectedCtrl?: ActiveRunController): string | undefined {
    const key = runId.trim();
    const ctrl = this.getGuardedActiveRun(key, expectedCtrl);
    if (!ctrl) return undefined;
    this.cancelPendingApproval(ctrl, 'Run finished.');
    this.activeRuns.delete(key);
    this.removeSessionRunRef(ctrl);
    if (ctrl.status === 'running' || ctrl.status === 'awaiting_approval') {
      ctrl.status = ctrl.abortController.signal.aborted ? 'failed' : 'completed';
    }
    ctrl.steerQueue.length = 0;
    ctrl.finishedAtMs = Date.now();
    this.notifyFinishListeners(ctrl);
    ctrl.subscribers.clear();
    this.retainFinished(ctrl);
    return ctrl.sessionId;
  }

  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined {
    const key = runIdOrSessionId.trim();
    const direct = this.activeRuns.get(key);
    if (direct) return direct;
    const sessionSet = this.activeRunsBySession.get(key);
    return sessionSet ? sessionSet.values().next().value : undefined;
  }

  getPromptSuggestion(runId: string, sessionId: string): ActiveRunController['promptSuggestion'] {
    this.pruneRecentFinished();
    const ctrl = this.activeRuns.get(runId) ?? this.recentFinished.get(runId);
    return ctrl?.sessionId === sessionId && ctrl.status === 'completed' ? ctrl.promptSuggestion : undefined;
  }

  enqueueSteer(runId: string, message: WireUserMessage, expectedConfig?: SteerRunConfig) {
    const ctrl = this.getActiveRun(runId);
    if (!ctrl || ctrl.abortController.signal.aborted || ctrl.status === 'completed' || ctrl.status === 'failed') {
      return { error: 'run_not_active', status: 404 } as const;
    }
    if (ctrl.steerClosed) return { error: 'steer_closed', status: 409 } as const;
    const mismatchField = findSteerConfigMismatch(ctrl.lockedConfig, expectedConfig);
    if (mismatchField) {
      return { error: 'steer_config_mismatch', status: 409, mismatchField } as const;
    }
    if (message.images?.length && !ctrl.acceptsSteerImages) {
      return { error: 'steer_images_unavailable', status: 409 } as const;
    }
    const bytes = [...ctrl.steerQueue, message].reduce((total, item) =>
      total
      + Buffer.byteLength(item.content)
      + (item.images?.reduce((sum, image) => sum + image.dataBase64.length, 0) ?? 0)
      + (item.documents?.reduce((sum, doc) => sum + doc.dataBase64.length + (doc.extractedText ? Buffer.byteLength(doc.extractedText) : 0), 0) ?? 0),
      0);
    if (bytes > MAX_RUN_BODY_BYTES) {
      return { error: 'payload_too_large', status: 413 } as const;
    }
    ctrl.steerQueue.push(message);
    return { queuedCount: ctrl.steerQueue.length, sessionId: ctrl.sessionId };
  }

  drainSteer(runId: string, expectedCtrl?: ActiveRunController): WireUserMessage[] {
    const ctrl = this.getGuardedActiveRun(runId, expectedCtrl);
    return ctrl && ctrl.steerQueue.length > 0 ? ctrl.steerQueue.splice(0, ctrl.steerQueue.length) : [];
  }

  abortRun(runId: string): { ok: boolean; sessionId?: string } {
    const ctrl = this.getActiveRun(runId);
    if (!ctrl) return { ok: false };
    ctrl.abortController.abort();
    this.cancelPendingApproval(ctrl, 'Run aborted by user.');
    return { ok: true, sessionId: ctrl.sessionId };
  }

  abortCompareGroup(compareGroupId: string): { ok: boolean; abortedRunIds: string[]; sessionId?: string } {
    const cleanGroupId = compareGroupId.trim();
    if (!cleanGroupId) return { ok: false, abortedRunIds: [] };
    const abortedRunIds: string[] = [];
    let sessionId: string | undefined;
    for (const ctrl of [...this.activeRuns.values()]) {
      if (ctrl.compareGroupId !== cleanGroupId) continue;
      ctrl.abortController.abort();
      this.cancelPendingApproval(ctrl, 'Compare group aborted by user.');
      abortedRunIds.push(ctrl.runId);
      sessionId ??= ctrl.sessionId;
    }
    return { ok: abortedRunIds.length > 0, abortedRunIds, ...(sessionId ? { sessionId } : {}) };
  }

  abortSessionRun(sessionId: string): boolean {
    const cleanSessionId = sessionId.trim();
    const sessionSet = this.activeRunsBySession.get(cleanSessionId);
    if (!sessionSet || sessionSet.size === 0) return false;
    for (const ctrl of [...sessionSet]) {
      this.terminateRunWithError(ctrl, 'Session run aborted.');
    }
    return true;
  }

  abortAllActiveRuns(): void {
    for (const ctrl of [...this.activeRuns.values()]) {
      this.terminateRunWithError(ctrl, 'Server shutting down.');
    }
    this.activeRuns.clear();
    this.activeRunsBySession.clear();
  }

  async abortAndDrainActiveRuns(timeoutMs = DEFAULT_RUN_DRAIN_TIMEOUT_MS): Promise<RunDrainResult> {
    const snapshot = [...this.activeRuns.values()];
    if (snapshot.length === 0) return { drained: true, remaining: 0 };

    const budgetMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : DEFAULT_RUN_DRAIN_TIMEOUT_MS;
    const pending = new Set<ActiveRunController>(snapshot);
    const listeners = new Map<ActiveRunController, () => void>();
    let resolveAll: (() => void) | null = null;
    const allFinished = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });

    for (const ctrl of snapshot) {
      const onFinish = () => {
        pending.delete(ctrl);
        listeners.delete(ctrl);
        if (pending.size === 0) resolveAll?.();
      };
      if (!ctrl.finishListeners) ctrl.finishListeners = new Set();
      ctrl.finishListeners.add(onFinish);
      listeners.set(ctrl, onFinish);
    }

    for (const ctrl of snapshot) {
      ctrl.abortController.abort();
      this.cancelPendingApproval(ctrl, 'Server shutting down.');
    }

    if (pending.size === 0) {
      return { drained: true, remaining: 0 };
    }

    if (budgetMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          allFinished,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, budgetMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    for (const [ctrl, onFinish] of listeners) {
      ctrl.finishListeners?.delete(onFinish);
    }
    listeners.clear();

    const remaining = pending.size;
    if (remaining > 0) {
      this.abortAllActiveRuns();
      return { drained: false, remaining };
    }
    return { drained: true, remaining: 0 };
  }
}
