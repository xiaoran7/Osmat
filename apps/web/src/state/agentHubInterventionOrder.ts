/**
 * Deterministic ordering, order-normalized equality, monotonic first-seen stamping,
 * and unified urgent-item selection for AgentHub remote approvals and questions.
 * Never compares runner timestamps (`createdAtMs`) against client timestamps (`firstSeenAtMs`).
 * Author: Tanner
 */
import type {
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteRunnerInfo,
} from '../lib/agenthubRemoteFold';
import type { GlobalRemoteApproval, GlobalRemoteQuestion } from './agentHubInterventions';

export type UrgentRemoteIntervention =
  | { kind: 'approval'; item: GlobalRemoteApproval }
  | { kind: 'question'; item: GlobalRemoteQuestion };

export interface UrgentRemoteQueueSummary {
  top: UrgentRemoteIntervention | null;
  approvalCount: number;
  questionCount: number;
  totalCount: number;
}

interface OrderableIntervention {
  runnerId?: string;
  hubSessionId: string;
  hostGeneration?: string;
  turnId?: string;
  createdAtMs?: number;
  firstSeenAtMs?: number;
}

let lastFirstSeenMs = 0;

/**
 * Generates a strictly monotonic client-session timestamp/sequence for arrival ordering.
 * Used only within the same client clock bucket (never compared against runner `createdAtMs`).
 */
export function nextInterventionFirstSeenMs(): number {
  const now = Date.now();
  lastFirstSeenMs = now > lastFirstSeenMs ? now : lastFirstSeenMs + 1;
  return lastFirstSeenMs;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function timeOrderBucket(item: OrderableIntervention): [number, number] {
  if (typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs)) {
    return [0, item.createdAtMs];
  }
  if (typeof item.firstSeenAtMs === 'number' && Number.isFinite(item.firstSeenAtMs)) {
    return [1, item.firstSeenAtMs];
  }
  return [2, 0];
}

export function comparePendingInterventions<T extends OrderableIntervention>(
  a: T,
  b: T,
  getId: (item: T) => string,
): number {
  const [bucketA, timeA] = timeOrderBucket(a);
  const [bucketB, timeB] = timeOrderBucket(b);
  if (bucketA !== bucketB) return bucketA - bucketB;
  if (timeA !== timeB) return timeA - timeB;
  const byRunner = compareStrings(a.runnerId ?? '', b.runnerId ?? '');
  if (byRunner !== 0) return byRunner;
  const bySession = compareStrings(a.hubSessionId, b.hubSessionId);
  if (bySession !== 0) return bySession;
  return compareStrings(getId(a), getId(b));
}

export function sortPendingApprovals<T extends RemotePendingApproval & { runnerId?: string; firstSeenAtMs?: number }>(
  items: ReadonlyArray<T>,
): T[] {
  if (items.length <= 1) return [...items];
  return [...items].sort((a, b) => comparePendingInterventions(a, b, (item) => item.approvalId));
}

export function sortPendingQuestions<T extends RemotePendingQuestion & { runnerId?: string; firstSeenAtMs?: number }>(
  items: ReadonlyArray<T>,
): T[] {
  if (items.length <= 1) return [...items];
  return [...items].sort((a, b) => comparePendingInterventions(a, b, (item) => item.questionId));
}

export function pendingApprovalsEqual(
  a: ReadonlyArray<RemotePendingApproval> | undefined,
  b: ReadonlyArray<RemotePendingApproval> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return JSON.stringify(sortPendingApprovals(a)) === JSON.stringify(sortPendingApprovals(b));
}

export function pendingQuestionsEqual(
  a: ReadonlyArray<RemotePendingQuestion> | undefined,
  b: ReadonlyArray<RemotePendingQuestion> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return JSON.stringify(sortPendingQuestions(a)) === JSON.stringify(sortPendingQuestions(b));
}

function isSameOrder<T>(original: ReadonlyArray<T>, sorted: ReadonlyArray<T>): boolean {
  if (original.length !== sorted.length) return false;
  for (let i = 0; i < original.length; i += 1) {
    if (original[i] !== sorted[i]) return false;
  }
  return true;
}

export function normalizeRunnerInterventions(runner: RemoteRunnerInfo): RemoteRunnerInfo {
  const nextApprovals =
    runner.pendingApprovals && runner.pendingApprovals.length > 1
      ? sortPendingApprovals(runner.pendingApprovals)
      : runner.pendingApprovals;
  const nextQuestions =
    runner.pendingQuestions && runner.pendingQuestions.length > 1
      ? sortPendingQuestions(runner.pendingQuestions)
      : runner.pendingQuestions;
  const approvalsChanged = Boolean(
    runner.pendingApprovals && nextApprovals && !isSameOrder(runner.pendingApprovals, nextApprovals),
  );
  const questionsChanged = Boolean(
    runner.pendingQuestions && nextQuestions && !isSameOrder(runner.pendingQuestions, nextQuestions),
  );
  if (!approvalsChanged && !questionsChanged) return runner;
  return {
    ...runner,
    ...(approvalsChanged ? { pendingApprovals: nextApprovals } : {}),
    ...(questionsChanged ? { pendingQuestions: nextQuestions } : {}),
  };
}

function sameOptionalAttempt(
  prev: { hostGeneration?: string; turnId?: string },
  next: { hostGeneration?: string; turnId?: string },
): boolean {
  const sameGen = !prev.hostGeneration || !next.hostGeneration || prev.hostGeneration === next.hostGeneration;
  const sameTurn = !prev.turnId || !next.turnId || prev.turnId === next.turnId;
  return sameGen && sameTurn;
}

export function stampFirstSeenAtMs<T extends { firstSeenAtMs?: number }>(item: T): T {
  if (typeof item.firstSeenAtMs === 'number' && Number.isFinite(item.firstSeenAtMs)) {
    return item;
  }
  return { ...item, firstSeenAtMs: nextInterventionFirstSeenMs() };
}

export function preserveFirstSeenAtMs<T extends { hostGeneration?: string; turnId?: string; firstSeenAtMs?: number }>(
  prevItem: T | undefined,
  incoming: T,
): T {
  if (
    prevItem &&
    typeof prevItem.firstSeenAtMs === 'number' &&
    Number.isFinite(prevItem.firstSeenAtMs) &&
    sameOptionalAttempt(prevItem, incoming)
  ) {
    return incoming.firstSeenAtMs === prevItem.firstSeenAtMs
      ? incoming
      : { ...incoming, firstSeenAtMs: prevItem.firstSeenAtMs };
  }
  return stampFirstSeenAtMs(incoming);
}

/**
 * Ensures any pre-existing record entries without `firstSeenAtMs` receive monotonic
 * timestamps in their current map order before reconciling refreshed runner items.
 */
export function ensurePrevFirstSeenOrder<T extends { firstSeenAtMs?: number }>(
  prev: Record<string, T>,
): Record<string, T> {
  let missingAny = false;
  for (const item of Object.values(prev)) {
    if (typeof item.firstSeenAtMs !== 'number' || !Number.isFinite(item.firstSeenAtMs)) {
      missingAny = true;
      break;
    }
  }
  if (!missingAny) return prev;
  const stamped: Record<string, T> = {};
  for (const [key, item] of Object.entries(prev)) {
    stamped[key] = stampFirstSeenAtMs(item);
  }
  return stamped;
}

/**
 * Selects the top deterministic urgent remote intervention across approvals and questions.
 * Approvals take priority over questions when both exist; within each type items are
 * deterministically ordered by `createdAtMs` / `firstSeenAtMs` and tuple tie-breakers.
 */
export function selectUrgentRemoteIntervention(
  approvals: ReadonlyArray<GlobalRemoteApproval> | undefined,
  questions: ReadonlyArray<GlobalRemoteQuestion> | undefined,
): UrgentRemoteQueueSummary {
  const sortedApprovals = approvals?.length ? sortPendingApprovals(approvals) : [];
  const sortedQuestions = questions?.length ? sortPendingQuestions(questions) : [];
  const approvalCount = sortedApprovals.length;
  const questionCount = sortedQuestions.length;
  const totalCount = approvalCount + questionCount;
  const top: UrgentRemoteIntervention | null = sortedApprovals[0]
    ? { kind: 'approval', item: sortedApprovals[0] }
    : sortedQuestions[0]
      ? { kind: 'question', item: sortedQuestions[0] }
      : null;
  return { top, approvalCount, questionCount, totalCount };
}

/**
 * Reconciles pending approvals or questions for refreshed runners, preserving
 * stale `/hello` cursor fencing (`opts.stale` / `opts.prevGenById`) and monotonic
 * `firstSeenAtMs` arrival order across refreshes without mutating `prev` when no
 * incoming entries are applied.
 */
export function reconcileRunnerInterventionEntries<
  T extends { runnerId: string; hostGeneration?: string; turnId?: string; firstSeenAtMs?: number; sseCursor?: number },
>(
  prev: Record<string, T>,
  updatedById: ReadonlyMap<string, RemoteRunnerInfo>,
  extractItems: (runner: RemoteRunnerInfo) => Array<[string, T]>,
  opts?: { stale?: boolean; helloStartCursor?: number; prevGenById?: ReadonlyMap<string, string> },
): Record<string, T> {
  const stale = Boolean(opts?.stale);
  const helloStartCursor = opts?.helloStartCursor;
  const next: Record<string, T> = {};
  for (const [id, item] of Object.entries(prev)) {
    const fresh = updatedById.get(item.runnerId);
    if (!fresh) {
      next[id] = item;
      continue;
    }
    if (!stale) continue;
    if (helloStartCursor !== undefined && !(item.sseCursor !== undefined && item.sseCursor > helloStartCursor)) {
      continue;
    }
    const prevGen = opts?.prevGenById?.get(fresh.id);
    const genChanged = Boolean(prevGen && fresh.hostGeneration && prevGen !== fresh.hostGeneration);
    const keepPrev = genChanged
      ? Boolean(item.hostGeneration && item.hostGeneration === fresh.hostGeneration)
      : !(item.hostGeneration && fresh.hostGeneration && item.hostGeneration !== fresh.hostGeneration);
    if (keepPrev) next[id] = item;
  }
  const incoming: Array<[string, T]> = [];
  for (const fresh of updatedById.values()) {
    for (const [id, entry] of extractItems(fresh)) {
      if (!stale || !(id in next)) incoming.push([id, entry]);
    }
  }
  if (incoming.length === 0) return next;
  const stampedPrev = ensurePrevFirstSeenOrder(prev);
  if (stampedPrev !== prev) {
    for (const id of Object.keys(next)) {
      const stamped = stampedPrev[id];
      if (stamped !== undefined) next[id] = stamped;
    }
  }
  for (const [id, entry] of incoming) {
    next[id] = preserveFirstSeenAtMs(stampedPrev[id], entry);
  }
  return next;
}
