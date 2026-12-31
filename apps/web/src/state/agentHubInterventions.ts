/**
 * Composite intervention keys, wire frame reducers, snapshot reconciliation,
 * and stale-intervention filtering for AgentHub remote approvals and questions.
 * Preserves 2.10.7 question delivery guarantees (`deliveredQuestionId`, `questionKey`,
 * `questionAttemptKey`, `removeQuestion`) while isolating approvals by composite key.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  deliveredQuestionId,
  mapCoreApproval,
  mapCoreQuestion,
  type RemoteCommandRecord,
  type RemotePendingApproval,
  type RemotePendingQuestion,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { isTerminalExecutionState } from '../lib/agenthubSessionTree';
import { clearQuestionDraftsForResolved, clearQuestionDraftsForTurn } from './questionDraftStore';
import {
  ensurePrevFirstSeenOrder,
  preserveFirstSeenAtMs,
  sortPendingApprovals,
  sortPendingQuestions,
  stampFirstSeenAtMs,
} from './agentHubInterventionOrder';

export interface GlobalRemoteApproval extends RemotePendingApproval {
  runnerId: string;
  sessionTitle?: string;
  firstSeenAtMs?: number;
  sseCursor?: number;
}

export interface GlobalRemoteQuestion extends RemotePendingQuestion {
  runnerId: string;
  sessionTitle?: string;
  firstSeenAtMs?: number;
  sseCursor?: number;
}

export function interventionKey(runnerId: string, hubSessionId: string, id: string): string {
  return JSON.stringify([runnerId, hubSessionId, id]);
}

export function questionKey(runnerId: string, q: Pick<RemotePendingQuestion, 'hubSessionId' | 'questionId'>): string {
  return JSON.stringify([runnerId, q.hubSessionId, q.questionId]);
}

export function questionAttemptKey(runnerId: string, q: RemotePendingQuestion): string {
  return JSON.stringify([runnerId, q.hubSessionId, q.questionId, q.hostGeneration, q.turnId]);
}

export function removeQuestion(
  prev: Record<string, GlobalRemoteQuestion>, runnerId: string, questionId: string,
  matches: (q: GlobalRemoteQuestion) => boolean,
) {
  // Some Runner receipts carry no session ID. Only resolve an unambiguous match.
  const candidates = Object.entries(prev).filter(([, q]) =>
    q.runnerId === runnerId && q.questionId === questionId && matches(q));
  if (candidates.length !== 1) return prev;
  const next = { ...prev };
  delete next[candidates[0]![0]];
  return next;
}

export interface ApprovalCommandAttempt {
  runnerId: string;
  hubSessionId: string;
  approvalId: string;
  hostGeneration?: string;
  turnId?: string;
}

const MAX_APPROVAL_CMD_ATTEMPTS = 256;
const approvalCmdAttempts = new Map<string, ApprovalCommandAttempt>();

export function rememberApprovalCommandAttempt(clientCmdId: string, attempt: ApprovalCommandAttempt): void {
  if (!clientCmdId) return;
  approvalCmdAttempts.delete(clientCmdId);
  approvalCmdAttempts.set(clientCmdId, attempt);
  if (approvalCmdAttempts.size > MAX_APPROVAL_CMD_ATTEMPTS) {
    const oldest = approvalCmdAttempts.keys().next().value;
    if (oldest !== undefined) approvalCmdAttempts.delete(oldest);
  }
}

export function clearApprovalCommandAttempts(): void {
  approvalCmdAttempts.clear();
}

function lookupApprovalCommandAttempt(
  clientCmdId: unknown,
  runnerId: string,
  hubSessionId: string,
  approvalId: string,
): ApprovalCommandAttempt | undefined {
  if (typeof clientCmdId !== 'string' || !clientCmdId) return undefined;
  const recorded = approvalCmdAttempts.get(clientCmdId);
  if (!recorded || recorded.approvalId !== approvalId) return undefined;
  if (runnerId && recorded.runnerId && recorded.runnerId !== runnerId) return undefined;
  if (hubSessionId && recorded.hubSessionId && recorded.hubSessionId !== hubSessionId) return undefined;
  return recorded;
}

export interface QuestionCommandAttempt {
  runnerId: string;
  hubSessionId: string;
  questionId: string;
  hostGeneration?: string;
  turnId?: string;
}

const MAX_QUESTION_CMD_ATTEMPTS = 256;
const questionCmdAttempts = new Map<string, QuestionCommandAttempt>();

export function rememberQuestionCommandAttempt(clientCmdId: string, attempt: QuestionCommandAttempt): void {
  if (!clientCmdId) return;
  questionCmdAttempts.delete(clientCmdId);
  questionCmdAttempts.set(clientCmdId, attempt);
  if (questionCmdAttempts.size > MAX_QUESTION_CMD_ATTEMPTS) {
    const oldest = questionCmdAttempts.keys().next().value;
    if (oldest !== undefined) questionCmdAttempts.delete(oldest);
  }
}

export function clearQuestionCommandAttempts(): void {
  questionCmdAttempts.clear();
}

registerPlatformTenantCacheResetHook(() => {
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
});

function lookupQuestionCommandAttempt(
  clientCmdId: unknown,
  runnerId: string,
  hubSessionId: string,
  questionId: string,
): QuestionCommandAttempt | undefined {
  if (typeof clientCmdId !== 'string' || !clientCmdId) return undefined;
  const recorded = questionCmdAttempts.get(clientCmdId);
  if (!recorded || recorded.questionId !== questionId) return undefined;
  if (runnerId && recorded.runnerId && recorded.runnerId !== runnerId) return undefined;
  if (hubSessionId && recorded.hubSessionId && recorded.hubSessionId !== hubSessionId) return undefined;
  return recorded;
}

export function approvalAttemptKey(
  runnerId: string,
  a: Pick<RemotePendingApproval, 'hubSessionId' | 'approvalId' | 'hostGeneration' | 'turnId'>,
): string {
  return JSON.stringify([runnerId, a.hubSessionId, a.approvalId, a.hostGeneration, a.turnId]);
}

function sameOptionalFence(expected: unknown, actual: string | undefined): boolean {
  return typeof expected !== 'string' || !expected || !actual || expected === actual;
}

function isFenceConfirmed(candidate: unknown, current: string | undefined): boolean {
  return !current || (typeof candidate === 'string' && candidate === current);
}

export function removeApproval(
  prev: Record<string, GlobalRemoteApproval>,
  runnerId: string,
  approvalId: string,
  matches: (a: GlobalRemoteApproval) => boolean,
): Record<string, GlobalRemoteApproval> {
  // Some Runner receipts carry no session ID. Only resolve an unambiguous match.
  const candidates = Object.entries(prev).filter(([, a]) =>
    (!runnerId || a.runnerId === runnerId) && a.approvalId === approvalId && matches(a));
  if (candidates.length !== 1) return prev;
  const next = { ...prev };
  delete next[candidates[0]![0]];
  return next;
}

function extractCommandTurnId(
  command: RemoteCommandRecord['command'],
  receipt: RemoteCommandRecord['receipt'],
): string | undefined {
  const rec = receipt as (RemoteCommandRecord['receipt'] & { turn_id?: string }) | null | undefined;
  const res = rec?.result as (NonNullable<NonNullable<RemoteCommandRecord['receipt']>['result']> & { turn_id?: string }) | undefined;
  const act = command.command as { turn_id?: string };
  const cmd = command as RemoteCommandRecord['command'] & { turn_id?: string };
  const turn = act.turn_id ?? cmd.turn_id ?? res?.turn_id ?? res?.turn?.id ?? rec?.turn_id ?? res?.binding?.current_turn_id;
  return typeof turn === 'string' && turn ? turn : undefined;
}

export function reconcileSnapshotInterventions<
  T extends { runnerId: string; hostGeneration?: string; turnId?: string; firstSeenAtMs?: number },
>(
  prev: Record<string, T>,
  prevRunners: ReadonlyArray<RemoteRunnerInfo>,
  incomingRunners: ReadonlyArray<RemoteRunnerInfo>,
  nextRunners: ReadonlyArray<RemoteRunnerInfo>,
  opts: { snapshotStale: boolean; gatewayPartial: boolean },
  extractEntries: (runner: RemoteRunnerInfo) => Array<[string, T]>,
): Record<string, T> {
  const stampedPrev = ensurePrevFirstSeenOrder(prev);
  const prevById = new Map(prevRunners.map((r) => [r.id, r]));
  const rawById = new Map(incomingRunners.map((r) => [r.id, r]));
  const nextById = new Map(nextRunners.map((r) => [r.id, r]));
  const authoritative = new Set<string>();
  const clearRunner = new Set<string>();
  for (const runner of nextRunners) {
    const prevR = prevById.get(runner.id);
    const rawR = rawById.get(runner.id);
    const genChanged = Boolean(prevR?.hostGeneration && runner.hostGeneration && prevR.hostGeneration !== runner.hostGeneration);
    if (genChanged || (!opts.gatewayPartial && !runner.online)) clearRunner.add(runner.id);
    else if (!opts.snapshotStale && !opts.gatewayPartial && rawR?.hasFullDiscovery) authoritative.add(runner.id);
  }
  const next: Record<string, T> = {};
  for (const [key, item] of Object.entries(stampedPrev)) {
    const nextR = nextById.get(item.runnerId);
    if (!nextR && !opts.gatewayPartial) continue;
    if (clearRunner.has(item.runnerId) || authoritative.has(item.runnerId)) continue;
    if (item.hostGeneration && nextR?.hostGeneration && item.hostGeneration !== nextR.hostGeneration) continue;
    next[key] = item;
  }
  for (const runner of nextRunners) {
    if ((!runner.online && !opts.gatewayPartial) || clearRunner.has(runner.id)) continue;
    const rawR = rawById.get(runner.id);
    if (!rawR) continue;
    for (const [key, entry] of extractEntries(rawR)) {
      if (authoritative.has(runner.id) || !(key in next)) {
        next[key] = preserveFirstSeenAtMs(stampedPrev[key], entry);
      }
    }
  }
  return next;
}

export function recordAuthoritativeInterventionCursors(
  prev: ReadonlyMap<string, number>,
  prevRunners: ReadonlyArray<RemoteRunnerInfo>,
  incomingRunners: ReadonlyArray<RemoteRunnerInfo>,
  nextRunners: ReadonlyArray<RemoteRunnerInfo>,
  snapCursor: number,
  opts: { snapshotStale: boolean; gatewayPartial: boolean; cursorReset?: boolean },
): Map<string, number> {
  const next = opts.cursorReset ? new Map<string, number>() : new Map(prev);
  const prevById = new Map(prevRunners.map((r) => [r.id, r]));
  const rawById = new Map(incomingRunners.map((r) => [r.id, r]));
  const nextById = new Map(nextRunners.map((r) => [r.id, r]));
  const validSnapCursor = Number.isFinite(snapCursor) && snapCursor > 0 ? snapCursor : 0;
  if (!opts.gatewayPartial) {
    for (const runnerId of next.keys()) {
      if (!nextById.has(runnerId)) next.delete(runnerId);
    }
  }
  for (const runner of nextRunners) {
    const prevR = prevById.get(runner.id);
    const rawR = rawById.get(runner.id);
    const genChanged = Boolean(
      prevR?.hostGeneration && runner.hostGeneration && prevR.hostGeneration !== runner.hostGeneration,
    );
    if (genChanged || (!opts.gatewayPartial && !runner.online)) {
      next.delete(runner.id);
      continue;
    }
    if (!opts.gatewayPartial && !opts.snapshotStale && rawR?.hasFullDiscovery && validSnapCursor > 0) {
      const prevCursor = next.get(runner.id) ?? 0;
      if (validSnapCursor > prevCursor) next.set(runner.id, validSnapCursor);
    }
  }
  return next;
}

export function shouldSkipStaleInterventionFrame(
  frame: { cursor?: number; runner_id?: string; payload?: Record<string, unknown> },
  authoritativeCursors: ReadonlyMap<string, number>,
): boolean {
  if (authoritativeCursors.size === 0) return false;
  const cursor = frame.cursor;
  if (typeof cursor !== 'number' || !Number.isFinite(cursor) || cursor <= 0) return false;
  const payload = frame.payload;
  const native = payload?.event && typeof payload.event === 'object'
    ? (payload.event as Record<string, unknown>)
    : undefined;
  const binding = native?.binding && typeof native.binding === 'object'
    ? (native.binding as Record<string, unknown>)
    : undefined;
  const runnerId =
    frame.runner_id ||
    (typeof payload?.runner_id === 'string' ? payload.runner_id : '') ||
    (typeof binding?.runner_id === 'string' ? binding.runner_id : '');
  if (!runnerId) return false;
  const authoritativeCursor = authoritativeCursors.get(runnerId);
  return authoritativeCursor !== undefined && authoritativeCursor > 0 && cursor <= authoritativeCursor;
}

export function syncSnapshotInterventions(params: {
  prevRunners: ReadonlyArray<RemoteRunnerInfo>;
  nextRunners: ReadonlyArray<RemoteRunnerInfo>;
  snap: { runners: ReadonlyArray<RemoteRunnerInfo>; cursor: number };
  snapOpts: { snapshotStale: boolean; gatewayPartial: boolean };
  cursorReset?: boolean;
  authoritativeCursorsRef: MutableRefObject<Map<string, number>>;
  stabilize: <T extends object>(prev: Record<string, T>, next: Record<string, T>) => Record<string, T>;
  setGlobalApprovals: Dispatch<SetStateAction<Record<string, GlobalRemoteApproval>>>;
  setGlobalQuestions: Dispatch<SetStateAction<Record<string, GlobalRemoteQuestion>>>;
}): void {
  const {
    prevRunners, nextRunners, snap, snapOpts, cursorReset,
    authoritativeCursorsRef, stabilize, setGlobalApprovals, setGlobalQuestions,
  } = params;
  setGlobalApprovals((prev) => stabilize(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
    (r) => (r.pendingApprovals ?? []).map((app) => [interventionKey(r.id, app.hubSessionId, app.approvalId), { ...app, runnerId: r.id }]))));
  setGlobalQuestions((prev) => stabilize(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
    (r) => (r.pendingQuestions ?? []).map((q) => [questionKey(r.id, q), { ...q, runnerId: r.id }]))));
  authoritativeCursorsRef.current = recordAuthoritativeInterventionCursors(
    authoritativeCursorsRef.current, prevRunners, snap.runners, nextRunners, snap.cursor,
    { ...snapOpts, cursorReset },
  );
}

function readRawCreatedAtMs(raw: Record<string, unknown>): number | undefined {
  const candidate = raw.created_at_ms ?? raw.createdAtMs;
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
}

export function parseRawApproval(
  raw: Record<string, unknown>,
  runnerId: string,
  fallbackHubId = '',
): GlobalRemoteApproval | null {
  const base = mapCoreApproval(raw, fallbackHubId);
  if (!base) return null;
  const createdAtMs = base.createdAtMs ?? readRawCreatedAtMs(raw);
  return { ...base, runnerId, ...(createdAtMs !== undefined ? { createdAtMs } : {}) };
}

export function parseRawQuestion(
  raw: Record<string, unknown>,
  runnerId: string,
  fallbackHubId = '',
): GlobalRemoteQuestion | null {
  const base = mapCoreQuestion(raw, fallbackHubId);
  if (!base) return null;
  const createdAtMs = base.createdAtMs ?? readRawCreatedAtMs(raw);
  return { ...base, runnerId, ...(createdAtMs !== undefined ? { createdAtMs } : {}) };
}

export function extractInitialGlobalInterventions(
  runners: ReadonlyArray<RemoteRunnerInfo>,
): {
  approvals: Record<string, GlobalRemoteApproval>;
  questions: Record<string, GlobalRemoteQuestion>;
} {
  const approvals: Record<string, GlobalRemoteApproval> = {};
  const questions: Record<string, GlobalRemoteQuestion> = {};
  for (const runner of runners) {
    for (const app of runner.pendingApprovals ?? []) {
      approvals[interventionKey(runner.id, app.hubSessionId, app.approvalId)] =
        stampFirstSeenAtMs<GlobalRemoteApproval>({ ...app, runnerId: runner.id });
    }
    for (const q of runner.pendingQuestions ?? []) {
      questions[questionKey(runner.id, q)] = stampFirstSeenAtMs<GlobalRemoteQuestion>({ ...q, runnerId: runner.id });
    }
  }
  return { approvals, questions };
}

export function isRemoteFrameForSession(
  frame: { runner_id?: string; runnerId?: string; payload?: Record<string, unknown> },
  target: { runnerId: string; hubSessionId: string },
): boolean {
  const payload = frame.payload ?? {};
  const native = payload.event && typeof payload.event === 'object' ? (payload.event as Record<string, unknown>) : null;
  const binding = native?.binding && typeof native.binding === 'object' ? (native.binding as Record<string, unknown>) : null;
  const receipt = payload.receipt && typeof payload.receipt === 'object' ? (payload.receipt as Record<string, unknown>) : null;
  const receiptResult =
    receipt?.result && typeof receipt.result === 'object' ? (receipt.result as Record<string, unknown>) : null;
  const receiptBinding =
    receiptResult?.binding && typeof receiptResult.binding === 'object'
      ? (receiptResult.binding as Record<string, unknown>)
      : null;

  const frameRunnerId =
    frame.runner_id ||
    frame.runnerId ||
    (typeof binding?.runner_id === 'string' ? binding.runner_id : '') ||
    (typeof payload.runner_id === 'string' ? payload.runner_id : '');
  if (frameRunnerId && frameRunnerId !== target.runnerId) {
    return false;
  }

  const frameHubSessionId =
    (typeof binding?.hub_session_id === 'string' && binding.hub_session_id) ||
    (typeof native?.hub_session_id === 'string' && native.hub_session_id) ||
    (typeof receipt?.hub_session_id === 'string' && receipt.hub_session_id) ||
    (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
    (typeof receiptResult?.hub_session_id === 'string' && receiptResult.hub_session_id) ||
    (typeof payload.hub_session_id === 'string' && payload.hub_session_id) ||
    '';
  if (frameHubSessionId && frameHubSessionId !== target.hubSessionId) {
    return false;
  }
  return true;
}

export function applyGlobalStreamFrameToInterventions(
  frame: { cursor?: number; runner_id: string; payload?: Record<string, unknown> },
  setApprovals: (
    updater: (prev: Record<string, GlobalRemoteApproval>) => Record<string, GlobalRemoteApproval>,
  ) => void,
  setQuestions: (
    updater: (prev: Record<string, GlobalRemoteQuestion>) => Record<string, GlobalRemoteQuestion>,
  ) => void,
  onWarnHaptic: () => void,
): void {
  const payload = frame.payload ?? {};
  const frameRunner = frame.runner_id || (typeof payload.runner_id === 'string' ? payload.runner_id : '');
  const frameCursor = typeof frame.cursor === 'number' && Number.isFinite(frame.cursor) && frame.cursor > 0
    ? frame.cursor
    : undefined;

  if (payload.type === 'host_lost' && frameRunner) {
    setApprovals((prev) => {
      const next: Record<string, GlobalRemoteApproval> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.runnerId === frameRunner) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    setQuestions((prev) => {
      const next: Record<string, GlobalRemoteQuestion> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.runnerId === frameRunner) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    return;
  }

  if (payload.type === 'ready') {
    if (Array.isArray(payload.pending_approvals)) {
      const incoming = payload.pending_approvals as Array<Record<string, unknown>>;
      setApprovals((prev) => {
        const stampedPrev = ensurePrevFirstSeenOrder(prev);
        const next: Record<string, GlobalRemoteApproval> = {};
        if (frameRunner) {
          for (const [id, item] of Object.entries(stampedPrev)) {
            if (item.runnerId !== frameRunner) next[id] = item;
          }
        }
        for (const raw of incoming) {
          const parsed = parseRawApproval(raw, String(raw.runner_id ?? frameRunner));
          if (parsed) {
            const key = interventionKey(parsed.runnerId, parsed.hubSessionId, parsed.approvalId);
            const withCursor = frameCursor !== undefined ? { ...parsed, sseCursor: frameCursor } : parsed;
            next[key] = preserveFirstSeenAtMs(stampedPrev[key], withCursor);
          }
        }
        return next;
      });
    }
    if (Array.isArray(payload.pending_questions)) {
      const incoming = payload.pending_questions as Array<Record<string, unknown>>;
      setQuestions((prev) => {
        const stampedPrev = ensurePrevFirstSeenOrder(prev);
        const next: Record<string, GlobalRemoteQuestion> = {};
        if (frameRunner) {
          for (const [id, item] of Object.entries(stampedPrev)) {
            if (item.runnerId !== frameRunner) next[id] = item;
          }
        }
        for (const raw of incoming) {
          const parsed = parseRawQuestion(raw, String(raw.runner_id ?? frameRunner));
          if (parsed) {
            const key = questionKey(parsed.runnerId, parsed);
            const withCursor = frameCursor !== undefined ? { ...parsed, sseCursor: frameCursor } : parsed;
            next[key] = preserveFirstSeenAtMs(stampedPrev[key], withCursor);
          }
        }
        return next;
      });
    }
  }

  const receipt = payload.receipt as Record<string, unknown> | undefined;
  if (receipt?.result && typeof receipt.result === 'object') {
    const resObj = receipt.result as Record<string, unknown>;
    const receiptBinding = resObj.binding && typeof resObj.binding === 'object' ? (resObj.binding as Record<string, unknown>) : null;
    const receiptHubSid =
      (typeof receipt.hub_session_id === 'string' && receipt.hub_session_id) ||
      (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
      (typeof resObj.hub_session_id === 'string' && resObj.hub_session_id) ||
      (typeof payload.hub_session_id === 'string' ? payload.hub_session_id : '');
    if (typeof resObj.approval_id === 'string' && receipt.status === 'accepted' && resObj.response_sent !== false) {
      const id = resObj.approval_id;
      const recorded = lookupApprovalCommandAttempt(receipt.client_cmd_id, frameRunner, receiptHubSid, id);
      const generation = recorded?.hostGeneration ?? resObj.host_generation ?? receipt.host_generation ?? receiptBinding?.host_generation ?? payload.host_generation;
      const turn = recorded?.turnId ?? resObj.turn_id ?? (resObj.turn as { id?: string } | undefined)?.id ?? receipt.turn_id ?? receiptBinding?.current_turn_id;
      setApprovals((prev) => removeApproval(prev, frameRunner, id, (a) =>
        (!receiptHubSid || a.hubSessionId === receiptHubSid) &&
        isFenceConfirmed(generation, a.hostGeneration) &&
        isFenceConfirmed(turn, a.turnId)));
    }
    const id = deliveredQuestionId(receipt.status, resObj);
    if (id && frameRunner) {
      const recorded = lookupQuestionCommandAttempt(receipt.client_cmd_id, frameRunner, receiptHubSid, id);
      const generation = recorded?.hostGeneration ?? resObj.host_generation ?? receipt.host_generation ?? receiptBinding?.host_generation ?? payload.host_generation;
      const turn = recorded?.turnId ?? resObj.turn_id ?? (resObj.turn as { id?: string } | undefined)?.id ?? receipt.turn_id ?? receiptBinding?.current_turn_id;
      setQuestions(prev => removeQuestion(prev, frameRunner, id, q => isRemoteFrameForSession(frame, q) &&
        isFenceConfirmed(generation, q.hostGeneration) &&
        isFenceConfirmed(turn, q.turnId)));
      clearQuestionDraftsForResolved(
        frameRunner,
        receiptHubSid,
        id,
        typeof generation === 'string' ? generation : undefined,
        typeof turn === 'string' ? turn : undefined,
        true,
      );
    }
  }

  const native = payload.event as Record<string, unknown> | undefined;
  if (!native) return;
  const binding = native.binding as Record<string, unknown> | undefined;
  const hubSid =
    (typeof binding?.hub_session_id === 'string' && binding.hub_session_id) ||
    (typeof native.hub_session_id === 'string' ? native.hub_session_id : '');
  const evRunnerId = frameRunner || (typeof binding?.runner_id === 'string' ? binding.runner_id : '');
  const kind = String(native.kind ?? '');

  if (kind === 'approval_requested' && native.approval && typeof native.approval === 'object') {
    const parsed = parseRawApproval(native.approval as Record<string, unknown>, evRunnerId, hubSid);
    if (parsed) {
      const withCursor = frameCursor !== undefined ? { ...parsed, sseCursor: frameCursor } : parsed;
      setApprovals((prev) => {
        const key = interventionKey(parsed.runnerId, parsed.hubSessionId, parsed.approvalId);
        return { ...prev, [key]: preserveFirstSeenAtMs(prev[key], withCursor) };
      });
    }
  } else if (kind === 'approval_resolved' && typeof native.approval_id === 'string') {
    const id = native.approval_id;
    const generation = native.host_generation ?? binding?.host_generation ?? payload.host_generation;
    const turn = native.turn_id ?? (native.turn as { id?: string } | undefined)?.id ?? binding?.current_turn_id;
    setApprovals((prev) => removeApproval(prev, evRunnerId, id, (a) =>
      (!hubSid || a.hubSessionId === hubSid) &&
      sameOptionalFence(generation, a.hostGeneration) &&
      sameOptionalFence(turn, a.turnId)));
  } else if (kind === 'question_requested' && native.question && typeof native.question === 'object') {
    const parsed = parseRawQuestion(native.question as Record<string, unknown>, evRunnerId, hubSid);
    if (parsed) {
      const withCursor = frameCursor !== undefined ? { ...parsed, sseCursor: frameCursor } : parsed;
      onWarnHaptic();
      setQuestions((prev) => {
        const key = questionKey(evRunnerId, parsed);
        return { ...prev, [key]: preserveFirstSeenAtMs(prev[key], withCursor) };
      });
    }
  } else if (kind === 'question_resolved' && typeof native.question_id === 'string') {
    const id = native.question_id;
    const generation = native.host_generation ?? binding?.host_generation ?? payload.host_generation;
    const turn = native.turn_id ?? (native.turn as { id?: string } | undefined)?.id ?? binding?.current_turn_id;
    setQuestions(prev => removeQuestion(prev, evRunnerId, id, q => (!hubSid || q.hubSessionId === hubSid) &&
      sameOptionalFence(generation, q.hostGeneration) &&
      sameOptionalFence(turn, q.turnId)));
    clearQuestionDraftsForResolved(
      evRunnerId,
      hubSid,
      id,
      typeof generation === 'string' ? generation : undefined,
      typeof turn === 'string' ? turn : undefined,
    );
  } else if (kind === 'turn/completed' && hubSid) {
    const raw = native.raw as { params?: { turn?: { id?: string } } } | undefined;
    const turn = raw?.params?.turn?.id ?? native.turn_id;
    clearQuestionDraftsForTurn(
      evRunnerId,
      hubSid,
      typeof turn === 'string' ? turn : undefined,
      typeof binding?.host_generation === 'string' ? binding.host_generation : undefined,
    );
    setApprovals((prev) => {
      const next: Record<string, GlobalRemoteApproval> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (
          item.hubSessionId === hubSid &&
          (!evRunnerId || item.runnerId === evRunnerId) &&
          sameOptionalFence(turn, item.turnId) &&
          sameOptionalFence(binding?.host_generation, item.hostGeneration)
        ) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    setQuestions((prev) => {
      const next: Record<string, GlobalRemoteQuestion> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (
          item.hubSessionId === hubSid &&
          (!evRunnerId || item.runnerId === evRunnerId) &&
          sameOptionalFence(turn, item.turnId) &&
          sameOptionalFence(binding?.host_generation, item.hostGeneration)
        ) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
  }
}

export function isStaleIntervention(
  session: RemoteSessionInfo | undefined,
  turnId: string | undefined,
  hostGeneration: string | undefined,
): boolean {
  return Boolean(
    session && (
      (session.currentTurnId && turnId && session.currentTurnId !== turnId) ||
      (session.hostGeneration && hostGeneration && session.hostGeneration !== hostGeneration) ||
      isTerminalExecutionState(session.executionState) ||
      session.executionState === 'idle'
    ),
  );
}

export type ApprovalDispatchBlockReason = 'stale' | 'cannot_approve' | 'cannot_decline';
export type QuestionDispatchBlockReason = 'stale';

export function getApprovalDispatchBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  approval: Pick<RemotePendingApproval, 'hubSessionId' | 'turnId' | 'hostGeneration' | 'canApprove' | 'canDecline'>,
  approved: boolean,
): ApprovalDispatchBlockReason | null {
  if (approved && approval.canApprove === false) return 'cannot_approve';
  if (!approved && approval.canDecline === false) return 'cannot_decline';
  const liveSession = sessions.find(
    item => item.runnerId === runnerId && item.hubSessionId === approval.hubSessionId,
  );
  return isStaleIntervention(liveSession, approval.turnId, approval.hostGeneration) ? 'stale' : null;
}

export function getQuestionDispatchBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  question: Pick<RemotePendingQuestion, 'hubSessionId' | 'turnId' | 'hostGeneration'>,
): QuestionDispatchBlockReason | null {
  const liveSession = sessions.find(
    item => item.runnerId === runnerId && item.hubSessionId === question.hubSessionId,
  );
  return isStaleIntervention(liveSession, question.turnId, question.hostGeneration) ? 'stale' : null;
}

export function mergeGlobalPendingApprovals(
  globalApprovals: Record<string, GlobalRemoteApproval>,
  activeTarget: { runnerId: string; hubSessionId: string } | null,
  activePendingApprovals: ReadonlyArray<RemotePendingApproval>,
  sessionTitleMap: ReadonlyMap<string, string>,
  commands: readonly RemoteCommandRecord[] = [],
  sessions: readonly RemoteSessionInfo[] = [],
): GlobalRemoteApproval[] {
  const merged = new Map<string, GlobalRemoteApproval>();
  for (const app of Object.values(globalApprovals)) {
    const session = sessions.find(item => item.runnerId === app.runnerId && item.hubSessionId === app.hubSessionId);
    if (isStaleIntervention(session, app.turnId, app.hostGeneration)) continue;
    merged.set(interventionKey(app.runnerId, app.hubSessionId, app.approvalId), {
      ...app,
      sessionTitle: sessionTitleMap.get(`${app.runnerId}::${app.hubSessionId}`),
    });
  }
  if (activeTarget) {
    for (const app of activePendingApprovals) {
      const key = interventionKey(activeTarget.runnerId, app.hubSessionId, app.approvalId);
      const live = merged.get(key);
      if (live && live.runnerId === activeTarget.runnerId && live.hubSessionId === app.hubSessionId &&
          live.turnId === app.turnId && live.hostGeneration === app.hostGeneration) {
        merged.set(key, { ...app, ...live });
      }
    }
    for (const { command, receipt } of commands) {
      const action = command.command;
      if (action.action !== 'resolve_approval' || command.hub_session_id !== activeTarget.hubSessionId) continue;
      const key = interventionKey(activeTarget.runnerId, command.hub_session_id, action.approval_id);
      const app = merged.get(key);
      if (!app || app.runnerId !== activeTarget.runnerId || app.hubSessionId !== command.hub_session_id) continue;
      const recorded = lookupApprovalCommandAttempt(command.client_cmd_id, activeTarget.runnerId, command.hub_session_id, action.approval_id);
      const cmdGen =
        recorded?.hostGeneration ||
        command.host_generation ||
        (receipt?.result?.binding as { host_generation?: string } | undefined)?.host_generation ||
        (receipt?.result as { host_generation?: string } | undefined)?.host_generation;
      const cmdTurn = recorded?.turnId || extractCommandTurnId(command, receipt);
      // Real Runner `resolve_approval` receipts (`session_host_exec.rs`) omit `turn_id`.
      // Defer to the authoritative snapshot when turn or generation cannot be confirmed.
      if (!isFenceConfirmed(cmdGen, app.hostGeneration) || !isFenceConfirmed(cmdTurn, app.turnId)) continue;
      if (receipt?.status === 'accepted' && !(receipt.result && 'response_sent' in receipt.result && receipt.result.response_sent === false)) {
        merged.delete(key);
      } else {
        const nextStatus: 'pending' | 'failed' = !receipt || receipt.status === 'indeterminate' ? 'pending' : 'failed';
        const nextCmdId = command.client_cmd_id || undefined;
        const prevDecision = app.decision;
        if (
          !prevDecision ||
          prevDecision.approved !== action.approved ||
          prevDecision.status !== nextStatus ||
          prevDecision.clientCmdId !== nextCmdId
        ) {
          app.decision = {
            approved: action.approved,
            status: nextStatus,
            ...(nextCmdId ? { clientCmdId: nextCmdId } : {}),
          };
        }
      }
    }
  }
  return sortPendingApprovals(Array.from(merged.values()));
}

export function mergeGlobalPendingQuestions(
  globalQuestions: Record<string, GlobalRemoteQuestion>,
  activeTarget: { runnerId: string; hubSessionId: string } | null,
  activePendingQuestions: ReadonlyArray<RemotePendingQuestion>,
  sessionTitleMap: ReadonlyMap<string, string>,
  commands: readonly RemoteCommandRecord[] = [],
  sessions: readonly RemoteSessionInfo[] = [],
): GlobalRemoteQuestion[] {
  const merged = new Map<string, GlobalRemoteQuestion>();
  for (const q of Object.values(globalQuestions)) {
    const session = sessions.find(item => item.runnerId === q.runnerId && item.hubSessionId === q.hubSessionId);
    if (isStaleIntervention(session, q.turnId, q.hostGeneration)) continue;
    merged.set(questionKey(q.runnerId, q), q);
  }
  if (activeTarget) {
    for (const q of activePendingQuestions) {
      if (q.hubSessionId !== activeTarget.hubSessionId) continue;
      const key = questionKey(activeTarget.runnerId, q);
      const live = merged.get(key);
      if (live && live.runnerId === activeTarget.runnerId && live.hubSessionId === q.hubSessionId &&
          live.turnId === q.turnId && live.hostGeneration === q.hostGeneration) {
        merged.set(key, { ...q, ...live });
      }
    }
    for (const { command, receipt } of commands) {
      const action = command.command;
      if (action.action !== 'answer_question' || command.hub_session_id !== activeTarget.hubSessionId) continue;
      const key = questionKey(activeTarget.runnerId, { hubSessionId: command.hub_session_id, questionId: action.question_id });
      const current = merged.get(key);
      if (!current || current.runnerId !== activeTarget.runnerId || current.hubSessionId !== command.hub_session_id) continue;
      const recorded = lookupQuestionCommandAttempt(command.client_cmd_id, activeTarget.runnerId, command.hub_session_id, action.question_id);
      const cmdGen =
        recorded?.hostGeneration ||
        command.host_generation ||
        (receipt?.result?.binding as { host_generation?: string } | undefined)?.host_generation ||
        (receipt?.result as { host_generation?: string } | undefined)?.host_generation;
      const cmdTurn = recorded?.turnId || extractCommandTurnId(command, receipt);
      if (!isFenceConfirmed(cmdGen, current.hostGeneration) || !isFenceConfirmed(cmdTurn, current.turnId)) continue;
      if (deliveredQuestionId(receipt?.status, receipt?.result) === action.question_id) {
        merged.delete(key);
      } else {
        const responseNotSent = Boolean(
          receipt?.status === 'accepted' &&
          receipt.result &&
          'response_sent' in receipt.result &&
          receipt.result.response_sent === false,
        );
        const nextStatus: 'pending' | 'failed' | 'rejected' =
          !receipt || receipt.status === 'indeterminate' || (receipt.status === 'accepted' && !responseNotSent)
            ? 'pending'
            : receipt.status === 'rejected' ? 'rejected' : 'failed';
        const nextCmdId = command.client_cmd_id || undefined;
        const rec = receipt as { message?: unknown; error?: unknown } | null | undefined;
        const nextError = typeof rec?.message === 'string' && rec.message
          ? rec.message
          : typeof rec?.error === 'string' && rec.error ? rec.error : undefined;
        const prevState = current.answerState;
        if (
          !prevState ||
          prevState.status !== nextStatus ||
          prevState.clientCmdId !== nextCmdId ||
          prevState.error !== nextError
        ) {
          merged.set(key, {
            ...current,
            answerState: {
              status: nextStatus,
              ...(nextCmdId ? { clientCmdId: nextCmdId } : {}),
              ...(nextError ? { error: nextError } : {}),
            },
          });
        }
      }
    }
  }
  return sortPendingQuestions(
    Array.from(merged.values(), q => ({
      ...q, sessionTitle: sessionTitleMap.get(`${q.runnerId}::${q.hubSessionId}`),
    })),
  );
}
