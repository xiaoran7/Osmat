/**
 * Osmat — Keyed Native Runtime Approval Store & Selectors (`nativeApprovalStore.ts`).
 * Tracks concurrent native tool approvals keyed by composite (sessionId, runId, id)
 * so parallel approvals and cross-session toolCallIds never overwrite or collide.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { ActiveStreamingRun, ConnectionRuntimeMode, OsmatProductStore, PendingRuntimeApproval } from '../types/product';
import { getActiveConnectionInfo, resolveHubApiUrl } from './productApiClient';
import { fetchActiveProductRuns, type ActiveRunDescriptor } from './productSseClient';
import { useVisibleApprovals } from './useVisibleApprovals';

export type NativeApprovalMap = Readonly<Record<string, PendingRuntimeApproval>>;

export interface ApprovalSnapshotTracker {
  issued: number;
  settled: Map<string, number>;
}

export type NativeApprovalTarget =
  | string
  | (Pick<PendingRuntimeApproval, 'id'> & Partial<Pick<PendingRuntimeApproval, 'sessionId' | 'runId' | 'approvalId'>>);

export interface ApprovalResolvedEventLike {
  approvalId?: string;
  toolCallId?: string;
  sessionId?: string;
  runId?: string;
}

const UNFILTERED_APPROVAL_SCOPE = '__all__';

export function nativeApprovalKey(approval: Pick<PendingRuntimeApproval, 'sessionId' | 'runId' | 'id'>): string {
  const sessionId = approval.sessionId?.trim() ?? '';
  const runId = approval.runId?.trim() ?? '';
  const id = approval.id?.trim() ?? '';
  if (!sessionId && !runId && !id) return '';
  return JSON.stringify([sessionId, runId, id]);
}

function isCompositeApprovalKey(value: string): boolean {
  return value.startsWith('[') && value.endsWith(']');
}

function matchesNativeApprovalTarget(
  item: PendingRuntimeApproval,
  key: string,
  target: NativeApprovalTarget,
): boolean {
  if (typeof target === 'string') {
    const clean = target.trim();
    if (!clean) return false;
    if (key === clean || nativeApprovalKey(item) === clean) return true;
    if (isCompositeApprovalKey(clean)) return false;
    return item.id === clean || item.approvalId === clean;
  }
  if (target.sessionId !== undefined && item.sessionId !== target.sessionId) return false;
  if (target.runId !== undefined && item.runId !== target.runId) return false;
  const targetId = target.id.trim();
  const targetApprovalId = target.approvalId?.trim() ?? '';
  return (
    (Boolean(targetId) && (item.id === targetId || item.approvalId === targetId)) ||
    (Boolean(targetApprovalId) && (item.id === targetApprovalId || item.approvalId === targetApprovalId))
  );
}

export function toPendingRuntimeApproval(
  runId: string,
  sessionId: string,
  pa: NonNullable<ActiveRunDescriptor['pendingApproval']>,
): PendingRuntimeApproval {
  return {
    id: pa.approvalId || pa.toolCallId,
    approvalId: pa.approvalId,
    runId,
    sessionId,
    toolName: pa.toolName,
    title: `${pa.toolName} 需要你的确认`,
    detail: pa.reason,
    risk: pa.risk || pa.code,
    code: pa.code,
    ...(pa.input ? { input: pa.input } : {}),
  };
}

function isSameApprovalPayload(a: PendingRuntimeApproval, b: PendingRuntimeApproval): boolean {
  return (
    a.id === b.id &&
    a.approvalId === b.approvalId &&
    a.runId === b.runId &&
    a.sessionId === b.sessionId &&
    a.toolName === b.toolName &&
    a.title === b.title &&
    a.detail === b.detail &&
    a.risk === b.risk &&
    a.code === b.code
  );
}

export function upsertNativeApproval(map: NativeApprovalMap, approval: PendingRuntimeApproval): NativeApprovalMap {
  const key = nativeApprovalKey(approval);
  if (!key) return map;
  const existing = map[key];
  if (existing && isSameApprovalPayload(existing, approval)) {
    if (
      approval.submitting === undefined &&
      approval.failed === undefined &&
      (existing.submitting !== undefined || existing.failed !== undefined)
    ) {
      return map;
    }
    if (existing.submitting === approval.submitting && existing.failed === approval.failed) {
      return map;
    }
  }
  return { ...map, [key]: approval };
}

export function replaceRunPendingApproval(
  map: NativeApprovalMap,
  runId: string,
  approval: PendingRuntimeApproval,
): NativeApprovalMap {
  const nextKey = nativeApprovalKey(approval);
  const pruned = runId
    ? removeNativeApprovalWhere(map, (item, key) => item.runId === runId && key !== nextKey)
    : map;
  return upsertNativeApproval(pruned, approval);
}

export function removeNativeApprovalWhere(
  map: NativeApprovalMap,
  predicate: (item: PendingRuntimeApproval, key: string) => boolean,
): NativeApprovalMap {
  let changed = false;
  const next: Record<string, PendingRuntimeApproval> = {};
  for (const [key, item] of Object.entries(map)) {
    if (predicate(item, key)) {
      changed = true;
    } else {
      next[key] = item;
    }
  }
  return changed ? next : map;
}

export function removeNativeApprovalBySession(map: NativeApprovalMap, sessionId: string): NativeApprovalMap {
  if (!sessionId) return map;
  return removeNativeApprovalWhere(map, (item, key) => key === sessionId || item.sessionId === sessionId);
}

export function removeNativeApprovalByRun(
  map: NativeApprovalMap,
  runIds: readonly string[],
  sessionId?: string,
): NativeApprovalMap {
  const validRunIds = runIds.filter(Boolean);
  if (validRunIds.length === 0 && !sessionId) return map;
  return removeNativeApprovalWhere(
    map,
    (item, key) =>
      (validRunIds.length > 0 && validRunIds.includes(item.runId)) ||
      (Boolean(sessionId) && (key === sessionId || item.sessionId === sessionId)),
  );
}

export function removeNativeApprovalById(map: NativeApprovalMap, target: NativeApprovalTarget): NativeApprovalMap {
  if (typeof target === 'string' && !target.trim()) return map;
  return removeNativeApprovalWhere(map, (item, key) => matchesNativeApprovalTarget(item, key, target));
}

export function matchesApprovalResolvedEvent(
  item: PendingRuntimeApproval,
  ev: ApprovalResolvedEventLike,
): boolean {
  if (ev.sessionId && item.sessionId !== ev.sessionId) return false;
  if (ev.runId && item.runId !== ev.runId) return false;
  const hasApprovalId = typeof ev.approvalId === 'string' && ev.approvalId.length > 0;
  const hasToolCallId = typeof ev.toolCallId === 'string' && ev.toolCallId.length > 0;
  if (!hasApprovalId && !hasToolCallId) return false;
  const matchesApprovalId = hasApprovalId && (item.id === ev.approvalId || item.approvalId === ev.approvalId);
  const matchesToolCallId = hasToolCallId && item.id === ev.toolCallId;
  return matchesApprovalId || matchesToolCallId;
}

export function removeNativeApprovalByResolvedEvent(
  map: NativeApprovalMap,
  ev: ApprovalResolvedEventLike,
): NativeApprovalMap {
  return removeNativeApprovalWhere(map, (item) => matchesApprovalResolvedEvent(item, ev));
}

export function markNativeApprovalSubmitting(
  map: NativeApprovalMap,
  target: NativeApprovalTarget,
  submitting: NonNullable<PendingRuntimeApproval['submitting']>,
): NativeApprovalMap {
  if (typeof target === 'string' && !target.trim()) return map;
  let changed = false;
  const next: Record<string, PendingRuntimeApproval> = {};
  for (const [key, item] of Object.entries(map)) {
    if (matchesNativeApprovalTarget(item, key, target)) {
      changed = true;
      next[key] = { ...item, submitting, failed: false };
    } else {
      next[key] = item;
    }
  }
  return changed ? next : map;
}

export function markNativeApprovalFailed(map: NativeApprovalMap, target: NativeApprovalTarget): NativeApprovalMap {
  if (typeof target === 'string' && !target.trim()) return map;
  let changed = false;
  const next: Record<string, PendingRuntimeApproval> = {};
  for (const [key, item] of Object.entries(map)) {
    if (matchesNativeApprovalTarget(item, key, target)) {
      changed = true;
      const { submitting: _submitting, ...rest } = item;
      next[key] = { ...rest, failed: true };
    } else {
      next[key] = item;
    }
  }
  return changed ? next : map;
}

export function listNativeApprovals(map: NativeApprovalMap): PendingRuntimeApproval[] {
  return Object.values(map);
}

export function selectPrimaryNativeApproval(
  approvals: readonly PendingRuntimeApproval[],
  activeSessionId?: string | null,
): PendingRuntimeApproval | null {
  if (approvals.length === 0) return null;
  if (activeSessionId) {
    const activeMatch = approvals.find((a) => a.sessionId === activeSessionId);
    if (activeMatch) return activeMatch;
  }
  return approvals[0] ?? null;
}

export function selectSessionNativeApproval(
  approvals: readonly PendingRuntimeApproval[],
  sessionId?: string | null,
  fallback?: PendingRuntimeApproval | null,
): PendingRuntimeApproval | null {
  if (approvals.length > 0) {
    if (sessionId) {
      const exact = approvals.find((a) => a.sessionId === sessionId);
      if (exact) return exact;
    }
    const unscoped = approvals.find((a) => !a.sessionId);
    if (unscoped) return unscoped;
    return null;
  }
  if (fallback && (!fallback.sessionId || fallback.sessionId === sessionId)) {
    return fallback;
  }
  return null;
}

export function findNativeApprovalById(
  approvals: readonly PendingRuntimeApproval[],
  target?: NativeApprovalTarget | null,
  fallback?: PendingRuntimeApproval | null,
): PendingRuntimeApproval | null {
  if (typeof target === 'string') {
    const cleanId = target.trim();
    if (cleanId) {
      const exactKey = approvals.find((a) => nativeApprovalKey(a) === cleanId);
      if (exactKey) return exactKey;
      if (fallback && nativeApprovalKey(fallback) === cleanId) return fallback;
      if (isCompositeApprovalKey(cleanId)) return null;
      const byId = approvals.find((a) => a.id === cleanId || a.approvalId === cleanId);
      if (byId) return byId;
      if (fallback && (fallback.id === cleanId || fallback.approvalId === cleanId)) return fallback;
      return null;
    }
  } else if (target) {
    const found = approvals.find((a) => matchesNativeApprovalTarget(a, nativeApprovalKey(a), target));
    if (found) return found;
    if (fallback && matchesNativeApprovalTarget(fallback, nativeApprovalKey(fallback), target)) return fallback;
    return null;
  }
  return fallback ?? approvals[0] ?? null;
}

export function getNativeApprovalsList(
  store: Pick<OsmatProductStore, 'pendingApprovals' | 'pendingApproval'>,
): PendingRuntimeApproval[] {
  if (Array.isArray(store.pendingApprovals)) return store.pendingApprovals;
  return store.pendingApproval ? [store.pendingApproval] : [];
}

export function reconcileActiveRunsApprovals(
  prev: NativeApprovalMap,
  runs: readonly ActiveRunDescriptor[],
  opts: {
    snapshotId: number;
    tracker: ApprovalSnapshotTracker;
    deletedSessionIds: ReadonlySet<string>;
    streamingSessionId?: string | null;
  },
): NativeApprovalMap {
  const { snapshotId, tracker, deletedSessionIds, streamingSessionId } = opts;
  if (snapshotId < (tracker.settled.get(UNFILTERED_APPROVAL_SCOPE) ?? 0)) return prev;
  tracker.settled.set(UNFILTERED_APPROVAL_SCOPE, snapshotId);

  const desired = new Map<string, PendingRuntimeApproval>();
  for (const run of runs) {
    if (run.finished || !run.sessionId || deletedSessionIds.has(run.sessionId) || !run.pendingApproval) continue;
    const approval = toPendingRuntimeApproval(run.runId, run.sessionId, run.pendingApproval);
    const key = nativeApprovalKey(approval);
    if (!key) continue;
    const settledByKey = tracker.settled.get(key) ?? 0;
    const settledBySession = tracker.settled.get(run.sessionId) ?? 0;
    if (snapshotId < settledByKey || snapshotId < settledBySession) continue;
    desired.set(key, approval);
  }

  let next: NativeApprovalMap = removeNativeApprovalWhere(prev, (item, key) => {
    if (item.sessionId && deletedSessionIds.has(item.sessionId)) return true;
    if (desired.has(key)) return false;
    if (streamingSessionId && item.sessionId === streamingSessionId) return false;
    const settledByKey = tracker.settled.get(key) ?? 0;
    const settledBySession = item.sessionId ? (tracker.settled.get(item.sessionId) ?? 0) : 0;
    if (snapshotId < settledByKey || snapshotId < settledBySession) return false;
    tracker.settled.set(key, Math.max(settledByKey, snapshotId));
    return true;
  });

  for (const [key, approval] of desired) {
    tracker.settled.set(key, Math.max(tracker.settled.get(key) ?? 0, snapshotId));
    if (approval.sessionId) {
      tracker.settled.set(approval.sessionId, Math.max(tracker.settled.get(approval.sessionId) ?? 0, snapshotId));
    }
    next = upsertNativeApproval(next, approval);
  }
  return next;
}

export interface PollActiveRunsApprovalsDeps {
  connectionMode: ConnectionRuntimeMode;
  runEpochRef: MutableRefObject<number>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  approvalSnapshotRef: MutableRefObject<ApprovalSnapshotTracker>;
  setPendingApprovals: Dispatch<SetStateAction<NativeApprovalMap>>;
  fetchActiveRuns?: (baseUrl: string) => Promise<ActiveRunDescriptor[]>;
  getHubBaseUrl?: () => string;
}

export async function pollActiveRunsApprovals(deps: PollActiveRunsApprovalsDeps): Promise<boolean> {
  if (deps.connectionMode !== 'server-hub' && deps.connectionMode !== 'android-standalone') return false;
  const entryEpoch = deps.runEpochRef.current;
  const tracker = deps.approvalSnapshotRef.current;
  const snapshotId = ++tracker.issued;
  const base = deps.getHubBaseUrl
    ? deps.getHubBaseUrl()
    : (getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, ''));
  let runs: ActiveRunDescriptor[];
  try {
    runs = deps.fetchActiveRuns
      ? await deps.fetchActiveRuns(base)
      : await fetchActiveProductRuns(base, undefined, true);
  } catch {
    return false;
  }
  if (deps.runEpochRef.current !== entryEpoch) return false;
  deps.setPendingApprovals((prev) =>
    reconcileActiveRunsApprovals(prev, runs, {
      snapshotId,
      tracker,
      deletedSessionIds: deps.deletedSessionIdsRef.current,
      streamingSessionId: deps.streamingRunRef.current?.sessionId ?? null,
    }),
  );
  return true;
}

/** Poll unfiltered GET /v1/runs/active so unopened background sessions surface and clear approvals promptly. */
export function useBackgroundApprovalRefresh(
  enabled: boolean,
  refreshAllActiveRuns: () => Promise<unknown>,
): void {
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshAllActiveRuns();
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [enabled, refreshAllActiveRuns]);
}

export function useNativeApprovalState(activeSessionId: string) {
  const [approvalsByKey, setPendingApprovals] = useState<NativeApprovalMap>({});
  const approvalSnapshotRef = useRef<ApprovalSnapshotTracker>({ issued: 0, settled: new Map() });
  const submittingApprovalIdsRef = useRef<Set<string>>(new Set());
  const requestedApprovals = useMemo(() => listNativeApprovals(approvalsByKey), [approvalsByKey]);
  const pendingApprovals = useVisibleApprovals(requestedApprovals);
  const pendingApproval = useMemo(
    () => selectPrimaryNativeApproval(pendingApprovals, activeSessionId),
    [pendingApprovals, activeSessionId],
  );
  const clearAllApprovals = useCallback(() => setPendingApprovals({}), []);
  const clearSessionApproval = useCallback((sessionId: string) => {
    setPendingApprovals((prev) => removeNativeApprovalBySession(prev, sessionId));
  }, []);
  return {
    pendingApprovals,
    pendingApproval,
    setPendingApprovals,
    clearAllApprovals,
    clearSessionApproval,
    approvalSnapshotRef,
    submittingApprovalIdsRef,
  };
}
