import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { approvalAttemptKey, type GlobalRemoteApproval, type GlobalRemoteQuestion } from './agentHubFsm';
import type { PendingRuntimeApproval } from '../types/product';

const APPROVAL_SETTLE_MS = 450;

export function approvalKey(approval: GlobalRemoteApproval | PendingRuntimeApproval) {
  return 'runnerId' in approval
    ? approvalAttemptKey(approval.runnerId, approval)
    : JSON.stringify([approval.sessionId, approval.runId, approval.id]);
}

export function useVisibleApprovals<T extends GlobalRemoteApproval | PendingRuntimeApproval>(requests: readonly T[]) {
  const deadlines = useRef(new Map<string, number>());
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  const keys = requests.map(approvalKey).join('\n');
  useEffect(() => {
    const active = new Set(keys ? keys.split('\n') : []);
    for (const key of deadlines.current.keys()) {
      if (!active.has(key)) deadlines.current.delete(key);
    }
    for (const key of active) {
      if (!deadlines.current.has(key)) deadlines.current.set(key, Date.now() + APPROVAL_SETTLE_MS);
    }
    let timer: ReturnType<typeof setTimeout>;
    const publish = () => {
      const now = Date.now();
      const ready = new Set<string>();
      let next = Infinity;
      for (const [key, due] of deadlines.current) {
        if (due <= now) ready.add(key);
        else next = Math.min(next, due);
      }
      setVisible(ready);
      if (Number.isFinite(next)) timer = setTimeout(publish, next - now);
    };
    publish();
    return () => clearTimeout(timer);
  }, [keys]);
  return useMemo(() => requests.filter(request => visible.has(approvalKey(request))), [requests, visible]);
}

export function stabilizePendingCounts(
  prev: ReadonlyMap<string, number>,
  approvals: ReadonlyArray<GlobalRemoteApproval>,
  questions: ReadonlyArray<GlobalRemoteQuestion>,
): ReadonlyMap<string, number> {
  const next = new Map<string, number>();
  for (const a of approvals) {
    const key = `${a.runnerId || ''}::${a.hubSessionId}`;
    next.set(key, (next.get(key) ?? 0) + 1);
  }
  for (const q of questions) {
    const key = `${q.runnerId || ''}::${q.hubSessionId}`;
    next.set(key, (next.get(key) ?? 0) + 1);
  }
  if (prev.size === next.size) {
    let same = true;
    for (const [key, value] of next) {
      if (prev.get(key) !== value) {
        same = false;
        break;
      }
    }
    if (same) return prev;
  }
  return next;
}

export function lookupPendingCount(
  counts: ReadonlyMap<string, number>,
  runnerId: string,
  hubSessionId: string,
): number {
  return (counts.get(`${runnerId}::${hubSessionId}`) ?? 0) + (runnerId ? (counts.get(`::${hubSessionId}`) ?? 0) : 0);
}

export function useStablePendingCount(
  approvals: ReadonlyArray<GlobalRemoteApproval>,
  questions: ReadonlyArray<GlobalRemoteQuestion>,
) {
  const countsRef = useRef<ReadonlyMap<string, number>>(new Map());
  const counts = useMemo(
    () => (countsRef.current = stabilizePendingCounts(countsRef.current, approvals, questions)),
    [approvals, questions],
  );
  return useCallback(
    (runnerId: string, hubSessionId: string) => lookupPendingCount(counts, runnerId, hubSessionId),
    [counts],
  );
}
