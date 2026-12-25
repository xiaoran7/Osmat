/**
 * Osmat — Keyed Native Runtime Approval Store & Selectors (`nativeApprovalStore.ts`).
 * Tracks concurrent native tool approvals keyed by sessionId (falling back to runId or id)
 * so parallel native sessions never overwrite or hide each other's pending approvals.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OsmatProductStore, PendingRuntimeApproval } from '../types/product';
import type { ActiveRunDescriptor } from './productSseClient';
import { useVisibleApprovals } from './useVisibleApprovals';

export type NativeApprovalMap = Readonly<Record<string, PendingRuntimeApproval>>;

export function nativeApprovalKey(approval: Pick<PendingRuntimeApproval, 'sessionId' | 'runId' | 'id'>): string {
  return approval.sessionId || approval.runId || approval.id;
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

export function removeNativeApprovalById(map: NativeApprovalMap, targetId: string): NativeApprovalMap {
  if (!targetId) return map;
  return removeNativeApprovalWhere(map, (item) => item.id === targetId || item.approvalId === targetId);
}

export function matchesApprovalResolvedEvent(
  item: PendingRuntimeApproval,
  ev: { approvalId?: string; toolCallId?: string },
): boolean {
  const hasApprovalId = typeof ev.approvalId === 'string' && ev.approvalId.length > 0;
  const hasToolCallId = typeof ev.toolCallId === 'string' && ev.toolCallId.length > 0;
  if (!hasApprovalId && !hasToolCallId) return false;
  const matchesApprovalId = hasApprovalId && (item.id === ev.approvalId || item.approvalId === ev.approvalId);
  const matchesToolCallId = hasToolCallId && item.id === ev.toolCallId;
  return matchesApprovalId || matchesToolCallId;
}

export function removeNativeApprovalByResolvedEvent(
  map: NativeApprovalMap,
  ev: { approvalId?: string; toolCallId?: string },
): NativeApprovalMap {
  return removeNativeApprovalWhere(map, (item) => matchesApprovalResolvedEvent(item, ev));
}

export function markNativeApprovalSubmitting(
  map: NativeApprovalMap,
  targetId: string,
  submitting: NonNullable<PendingRuntimeApproval['submitting']>,
): NativeApprovalMap {
  if (!targetId) return map;
  let changed = false;
  const next: Record<string, PendingRuntimeApproval> = {};
  for (const [key, item] of Object.entries(map)) {
    if (item.id === targetId || item.approvalId === targetId) {
      changed = true;
      next[key] = { ...item, submitting, failed: false };
    } else {
      next[key] = item;
    }
  }
  return changed ? next : map;
}

export function markNativeApprovalFailed(map: NativeApprovalMap, targetId: string): NativeApprovalMap {
  if (!targetId) return map;
  let changed = false;
  const next: Record<string, PendingRuntimeApproval> = {};
  for (const [key, item] of Object.entries(map)) {
    if (item.id === targetId || item.approvalId === targetId) {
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
  targetId?: string | null,
  fallback?: PendingRuntimeApproval | null,
): PendingRuntimeApproval | null {
  const cleanId = targetId?.trim();
  if (cleanId) {
    const found = approvals.find((a) => a.id === cleanId || a.approvalId === cleanId);
    if (found) return found;
    if (fallback && (fallback.id === cleanId || fallback.approvalId === cleanId)) return fallback;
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

/** Background sessions have no event stream here, so ask the hub whether their approvals are still pending. */
export function useBackgroundApprovalRefresh(
  enabled: boolean,
  approvals: readonly PendingRuntimeApproval[],
  activeSessionId: string,
  refreshSession: (sessionId: string) => Promise<unknown>,
): void {
  const backgroundKey = JSON.stringify(
    [...new Set(approvals.map((item) => item.sessionId))].filter((id) => id && id !== activeSessionId).sort(),
  );
  useEffect(() => {
    const sessionIds = JSON.parse(backgroundKey) as string[];
    if (!enabled || sessionIds.length === 0) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      for (const sessionId of sessionIds) void refreshSession(sessionId);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [enabled, backgroundKey, refreshSession]);
}

export function useNativeApprovalState(activeSessionId: string) {
  const [approvalsBySession, setPendingApprovals] = useState<NativeApprovalMap>({});
  const requestedApprovals = useMemo(() => listNativeApprovals(approvalsBySession), [approvalsBySession]);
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
  };
}
