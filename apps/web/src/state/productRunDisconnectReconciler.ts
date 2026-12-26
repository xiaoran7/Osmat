/**
 * Osmat — Shared Detached Run Disconnect Reconciliation & Replay-Gap Snapshot Resync (`productRunDisconnectReconciler.ts`).
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import type { ActiveStreamingRun, ConnectionRuntimeMode, PendingRuntimeApproval } from '../types/product';
import { setStreamingDeltaSnapshot } from './ephemeralStores';
import { fetchProductSession, sortSessionsList } from './productApiClient';
import {
  fetchActiveProductRuns, syncAndroidSessionOverlay,
  type ActiveRunDescriptor,
} from './productSseClient';
import { getActiveStoreMessages, STORE_TOAST_MESSAGES_ZH } from '../i18n/storeToastMessages';
import { nativeApprovalKey, toPendingRuntimeApproval, type ApprovalSnapshotTracker } from './nativeApprovalStore';

export const BACKGROUND_RUN_DISCONNECT_TOAST =
  STORE_TOAST_MESSAGES_ZH.toastDisconnectedBackgroundRunning;

export type ApprovalSnapshotFence = ApprovalSnapshotTracker;

export interface ReconcileDetachedRunParams {
  connectionMode: ConnectionRuntimeMode;
  baseUrl?: string;
  resolveBaseUrl?: () => string;
  sessionId: string;
  runIds: string[];
  myEpoch: number;
  runEpochRef: MutableRefObject<number>;
  manualAbortedRef: MutableRefObject<boolean>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  signal: AbortSignal;
  sawTerminal: boolean;
  streamError?: unknown;
  processor: {
    cancelPendingDelta: () => void;
    finalizeTail: () => void;
    appendErrorTextIfEmpty: (msg: string) => void;
  };
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  runAbortRef: MutableRefObject<AbortController | null>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  setLastRunAborted?: Dispatch<SetStateAction<boolean>>;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotFence>;
  upsertApproval: (approval: PendingRuntimeApproval) => void;
  clearRunApproval: (runIds: string[], sessionId?: string) => void;
  pushToast: (message: string) => void;
}

export interface ReconcileDetachedRunResult {
  keepActiveState: boolean;
  abortedAfterProbe: boolean;
  stillActive?: ActiveRunDescriptor;
}

export async function reconcileDetachedRunDisconnect(
  params: ReconcileDetachedRunParams,
): Promise<ReconcileDetachedRunResult> {
  const {
    connectionMode, baseUrl, resolveBaseUrl, sessionId, runIds, myEpoch, runEpochRef,
    manualAbortedRef, deletedSessionIdsRef, signal, sawTerminal, streamError,
    processor, streamingRunRef, runAbortRef, setStreamingRun, setLastRunAborted,
    approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
  } = params;
  const isRemoteMode = connectionMode === 'server-hub' || connectionMode === 'android-standalone';
  const wasDeleted = deletedSessionIdsRef.current.has(sessionId);
  const wasAborted = manualAbortedRef.current || signal.aborted || wasDeleted;

  let stillActive: ActiveRunDescriptor | undefined;
  let probeFailed = false;
  let probeSnapshotId = 0;
  const snapshots = approvalSnapshotRef?.current;
  if (isRemoteMode && myEpoch === runEpochRef.current && !sawTerminal && !wasAborted) {
    if (snapshots) probeSnapshotId = ++snapshots.issued;
    try {
      const targetBase = baseUrl ?? resolveBaseUrl?.() ?? '';
      const runs = await fetchActiveProductRuns(targetBase, sessionId, true);
      const idSet = new Set(runIds.filter(Boolean));
      stillActive = runs.find((r) => idSet.has(r.runId) && !r.finished)
        ?? runs.find((r) => r.sessionId === sessionId && !r.finished);
    } catch {
      probeFailed = true;
    }
  }

  const abortedAfterProbe =
    wasAborted || manualAbortedRef.current || signal.aborted || deletedSessionIdsRef.current.has(sessionId);
  const keepActiveState = isRemoteMode && !sawTerminal && !abortedAfterProbe && (probeFailed || Boolean(stillActive));

  if (keepActiveState) {
    processor.cancelPendingDelta();
  } else {
    if (streamError != null && !abortedAfterProbe && myEpoch === runEpochRef.current) {
      const msg = streamError instanceof Error ? streamError.message : String(streamError);
      const interrupted = getActiveStoreMessages().toastConnectionInterrupted(msg);
      pushToast(interrupted);
      processor.appendErrorTextIfEmpty(interrupted);
    }
    processor.finalizeTail();
  }

  if (myEpoch === runEpochRef.current) {
    setLastRunAborted?.(abortedAfterProbe);
    streamingRunRef.current = null;
    runAbortRef.current = null;
    setStreamingDeltaSnapshot(null);
    setStreamingRun(null);
    if (keepActiveState) {
      if (stillActive && (!snapshots || probeSnapshotId >= (snapshots.settled.get(sessionId) ?? 0))) {
        if (stillActive.pendingApproval) {
          const nextApproval = toPendingRuntimeApproval(stillActive.runId, sessionId, stillActive.pendingApproval);
          const approvalKey = nativeApprovalKey(nextApproval);
          const settledByKey = approvalKey ? (snapshots?.settled.get(approvalKey) ?? 0) : 0;
          if (!snapshots || probeSnapshotId >= settledByKey) {
            snapshots?.settled.set(sessionId, probeSnapshotId);
            if (approvalKey) snapshots?.settled.set(approvalKey, probeSnapshotId);
            upsertApproval(nextApproval);
          }
        } else {
          snapshots?.settled.set(sessionId, probeSnapshotId);
          clearRunApproval([...runIds, stillActive.runId], sessionId);
        }
      }
      pushToast(getActiveStoreMessages().toastDisconnectedBackgroundRunning);
    } else {
      clearRunApproval(runIds, sessionId);
    }
  }

  return { keepActiveState, abortedAfterProbe, stillActive };
}

export async function resyncSessionSnapshotOnReplayGap(params: {
  connectionMode: ConnectionRuntimeMode;
  sessionId: string;
  myEpoch: number;
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  signal: AbortSignal;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  cancelPendingDelta: () => void;
  reconcileSnapshot?: (canonical: PersistentChatSession) => void;
}): Promise<void> {
  const {
    connectionMode, sessionId, myEpoch, runEpochRef,
    deletedSessionIdsRef, signal, setSessions, cancelPendingDelta, reconcileSnapshot,
  } = params;
  if (myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(sessionId) || signal.aborted) return;
  cancelPendingDelta();
  const canonical = await fetchProductSession(sessionId, signal);
  if (myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(sessionId) || signal.aborted) return;
  if (canonical) {
    if (canonical.entries.length > 0) {
      if (connectionMode === 'android-standalone') syncAndroidSessionOverlay(canonical);
      setSessions((prev) => sortSessionsList(
        prev.some((s) => s.sessionId === sessionId)
          ? prev.map((s) => (s.sessionId === sessionId ? canonical : s))
          : [canonical, ...prev],
      ));
    }
    reconcileSnapshot?.(canonical);
  }
}
