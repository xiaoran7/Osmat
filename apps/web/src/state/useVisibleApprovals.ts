import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  lookupPendingCount,
  stabilizePendingCounts,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from './agentHubFsm';
import type { PendingRuntimeApproval } from '../types/product';

const APPROVAL_SETTLE_MS = 450;

export function approvalKey(approval: GlobalRemoteApproval | PendingRuntimeApproval) {
  return 'runnerId' in approval
    ? JSON.stringify([approval.runnerId, approval.hostGeneration, approval.hubSessionId, approval.turnId, approval.approvalId])
    : JSON.stringify([approval.runId, approval.id]);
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
