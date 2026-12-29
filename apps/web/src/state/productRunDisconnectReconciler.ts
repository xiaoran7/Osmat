/**
 * Osmat — Shared Detached Run Disconnect Reconciliation & Replay-Gap Snapshot Resync (`productRunDisconnectReconciler.ts`).
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import type { ActiveStreamingRun, ConnectionRuntimeMode, LastRunOutcome, PendingRuntimeApproval } from '../types/product';
import { setStreamingDeltaSnapshot } from './ephemeralStores';
import { sortSessionsList } from './productApiClient';
import { fetchRunSnapshot, type CaptureRunPage } from './productSessionPagination';
import {
  fetchActiveProductRuns, syncAndroidSessionOverlay,
  type ActiveRunDescriptor,
} from './productSseClient';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { nativeApprovalKey, toPendingRuntimeApproval, type ApprovalSnapshotTracker } from './nativeApprovalStore';
import {
  hasSnapshotCompletionBaseline,
  inspectCanonicalSnapshotCompletion,
  type SnapshotRunCompletionStatus,
} from './productRunSnapshotCompletion';

export type ApprovalSnapshotFence = ApprovalSnapshotTracker;

export interface ReconcileDetachedRunParams {
  captureRunPage?: CaptureRunPage;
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
  sawRunError?: boolean;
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
  setLastRunOutcome?: Dispatch<SetStateAction<LastRunOutcome | undefined>>;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotFence>;
  upsertApproval: (approval: PendingRuntimeApproval) => void;
  clearRunApproval: (runIds: string[], sessionId?: string) => void;
  pushToast: (message: string) => void;
  preRunEntryIds?: ReadonlySet<string>;
  userEntry?: SessionTreeEntry;
  adoptedUserEntryId?: string;
  activeLeafId?: string | null;
}

export interface ReconcileDetachedRunResult {
  keepActiveState: boolean;
  abortedAfterProbe: boolean;
  stillActive?: ActiveRunDescriptor;
  canonicalSnapshot?: PersistentChatSession | null;
  snapshotOutcome?: SnapshotRunCompletionStatus;
  resolvedSawRunError: boolean;
}

export interface ResyncSessionSnapshotOnReplayGapParams {
  captureRunPage?: CaptureRunPage;
  connectionMode: ConnectionRuntimeMode;
  baseUrl?: string;
  resolveBaseUrl?: () => string;
  sessionId: string;
  runIds?: readonly string[];
  myEpoch: number;
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  signal: AbortSignal;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  pausePendingDelta: () => void;
  resyncFromSnapshot: (canonical: PersistentChatSession) => void;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotFence>;
  upsertApproval?: (approval: PendingRuntimeApproval) => void;
  clearRunApproval?: (runIds: string[], sessionId?: string) => void;
}

function findMatchingActiveRun(
  runs: readonly ActiveRunDescriptor[],
  sessionId: string,
  runIds: readonly string[],
): ActiveRunDescriptor | undefined {
  const idSet = new Set(runIds.filter(Boolean));
  return runs.find((r) => idSet.has(r.runId) && !r.finished)
    ?? runs.find((r) => r.sessionId === sessionId && !r.finished);
}

function applyActiveRunApprovalSnapshot(params: {
  sessionId: string;
  runIds: readonly string[];
  activeRun?: ActiveRunDescriptor;
  probeSnapshotId: number;
  snapshots?: ApprovalSnapshotFence;
  upsertApproval?: (approval: PendingRuntimeApproval) => void;
  clearRunApproval?: (runIds: string[], sessionId?: string) => void;
}): void {
  const { sessionId, runIds, activeRun, probeSnapshotId, snapshots, upsertApproval, clearRunApproval } = params;
  if (snapshots && probeSnapshotId < (snapshots.settled.get(sessionId) ?? 0)) return;
  if (activeRun?.pendingApproval) {
    const nextApproval = toPendingRuntimeApproval(activeRun.runId, sessionId, activeRun.pendingApproval);
    const approvalKey = nativeApprovalKey(nextApproval);
    const settledByKey = approvalKey ? (snapshots?.settled.get(approvalKey) ?? 0) : 0;
    if (!snapshots || probeSnapshotId >= settledByKey) {
      snapshots?.settled.set(sessionId, probeSnapshotId);
      if (approvalKey) snapshots?.settled.set(approvalKey, probeSnapshotId);
      upsertApproval?.(nextApproval);
    }
    return;
  }
  snapshots?.settled.set(sessionId, probeSnapshotId);
  clearRunApproval?.(activeRun ? [...runIds, activeRun.runId] : [...runIds], sessionId);
}

export async function reconcileDetachedRunDisconnect(
  params: ReconcileDetachedRunParams,
): Promise<ReconcileDetachedRunResult> {
  const {
    captureRunPage, connectionMode, baseUrl, resolveBaseUrl, sessionId, runIds, myEpoch, runEpochRef,
    manualAbortedRef, deletedSessionIdsRef, signal, sawTerminal, sawRunError, streamError,
    processor, streamingRunRef, runAbortRef, setStreamingRun, setLastRunAborted, setLastRunOutcome,
    approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
    preRunEntryIds, userEntry, adoptedUserEntryId, activeLeafId,
  } = params;
  const isRemoteMode = connectionMode === 'server-hub' || connectionMode === 'android-standalone';
  const wasDeleted = deletedSessionIdsRef.current.has(sessionId);
  const wasAborted = manualAbortedRef.current || signal.aborted || wasDeleted;

  let stillActive: ActiveRunDescriptor | undefined;
  let probeFailed = false;
  let probeSnapshotId = 0;
  let canonicalSnapshot: PersistentChatSession | null | undefined;
  let snapshotOutcome: SnapshotRunCompletionStatus = 'none';
  const snapshots = approvalSnapshotRef?.current;
  if (isRemoteMode && myEpoch === runEpochRef.current && !sawTerminal && !wasAborted) {
    if (snapshots) probeSnapshotId = ++snapshots.issued;
    try {
      const targetBase = baseUrl ?? resolveBaseUrl?.() ?? '';
      const runs = await fetchActiveProductRuns(targetBase, sessionId, true);
      stillActive = findMatchingActiveRun(runs, sessionId, runIds);
    } catch {
      probeFailed = true;
    }
    const abortedBeforeSnapshot =
      wasAborted || manualAbortedRef.current || signal.aborted || deletedSessionIdsRef.current.has(sessionId);
    const baseline = { preRunEntryIds, userEntry, adoptedUserEntryId, activeLeafId };
    if (
      !probeFailed
      && !stillActive
      && !abortedBeforeSnapshot
      && myEpoch === runEpochRef.current
      && hasSnapshotCompletionBaseline(baseline)
    ) {
      canonicalSnapshot = await fetchRunSnapshot({
        sessionId, myEpoch, runEpochRef, deletedSessionIdsRef, captureRunPage, signal,
      });
      if (canonicalSnapshot) {
        snapshotOutcome = inspectCanonicalSnapshotCompletion({
          canonical: canonicalSnapshot,
          ...baseline,
        }).status;
      }
    }
  }

  const abortedAfterProbe =
    wasAborted || manualAbortedRef.current || signal.aborted || deletedSessionIdsRef.current.has(sessionId);
  const keepActiveState = isRemoteMode && !sawTerminal && !abortedAfterProbe && (probeFailed || Boolean(stillActive));
  const snapshotCompleted = !keepActiveState && !abortedAfterProbe && !sawTerminal && !sawRunError && snapshotOutcome === 'completed';
  const snapshotErrored = !keepActiveState && !abortedAfterProbe && !sawTerminal && snapshotOutcome === 'error';
  const resolvedSawRunError = snapshotCompleted
    ? false
    : Boolean(sawRunError || snapshotErrored || (!keepActiveState && !abortedAfterProbe && !sawTerminal && streamError != null));

  if (keepActiveState || snapshotCompleted || snapshotErrored) {
    processor.cancelPendingDelta();
  } else {
    if (streamError != null && !sawTerminal && !abortedAfterProbe && myEpoch === runEpochRef.current) {
      const msg = streamError instanceof Error ? streamError.message : String(streamError);
      const interrupted = getActiveStoreMessages().toastConnectionInterrupted(msg);
      pushToast(interrupted);
      processor.appendErrorTextIfEmpty(interrupted);
    }
    processor.finalizeTail();
  }

  if (myEpoch === runEpochRef.current) {
    const outcome: LastRunOutcome = abortedAfterProbe
      ? 'aborted'
      : keepActiveState
        ? 'detached'
        : snapshotCompleted
          ? 'completed'
          : resolvedSawRunError
            ? 'error'
            : sawTerminal
              ? 'completed'
              : 'detached';
    setLastRunAborted?.(abortedAfterProbe);
    setLastRunOutcome?.(outcome);
    streamingRunRef.current = null;
    runAbortRef.current = null;
    setStreamingDeltaSnapshot(null);
    setStreamingRun(null);
    if (keepActiveState) {
      if (stillActive) {
        applyActiveRunApprovalSnapshot({
          sessionId, runIds, activeRun: stillActive, probeSnapshotId, snapshots, upsertApproval, clearRunApproval,
        });
      }
      pushToast(getActiveStoreMessages().toastDisconnectedBackgroundRunning);
    } else {
      clearRunApproval(runIds, sessionId);
    }
  }

  return { keepActiveState, abortedAfterProbe, stillActive, canonicalSnapshot, snapshotOutcome, resolvedSawRunError };
}

export async function resyncSessionSnapshotOnReplayGap(
  params: ResyncSessionSnapshotOnReplayGapParams,
): Promise<void> {
  const {
    connectionMode, baseUrl, resolveBaseUrl, sessionId, runIds = [], myEpoch, runEpochRef,
    deletedSessionIdsRef, signal, setSessions, pausePendingDelta, resyncFromSnapshot,
    approvalSnapshotRef, upsertApproval, clearRunApproval,
  } = params;
  const isStale = () =>
    myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(sessionId) || signal.aborted;
  if (isStale()) return;
  pausePendingDelta();
  const canonical = await fetchRunSnapshot(params);
  if (isStale()) return;
  if (!canonical || canonical.entries.length === 0) {
    throw new Error('Replay-gap snapshot resync failed: canonical session snapshot unavailable');
  }
  resyncFromSnapshot(canonical);
  if (connectionMode === 'android-standalone') syncAndroidSessionOverlay(canonical);
  setSessions((prev) => sortSessionsList(
    prev.some((s) => s.sessionId === sessionId)
      ? prev.map((s) => (s.sessionId === sessionId ? canonical : s))
      : [canonical, ...prev],
  ));

  const isRemoteMode = connectionMode === 'server-hub' || connectionMode === 'android-standalone';
  if (!isRemoteMode || (!upsertApproval && !clearRunApproval)) return;
  const snapshots = approvalSnapshotRef?.current;
  const probeSnapshotId = snapshots ? ++snapshots.issued : 0;
  try {
    const targetBase = baseUrl ?? resolveBaseUrl?.() ?? '';
    const runs = await fetchActiveProductRuns(targetBase, sessionId, true);
    if (isStale()) return;
    const activeRun = findMatchingActiveRun(runs, sessionId, runIds);
    applyActiveRunApprovalSnapshot({
      sessionId, runIds, activeRun, probeSnapshotId, snapshots, upsertApproval, clearRunApproval,
    });
  } catch {
    // Non-fatal: hydrated snapshot is already committed; disconnect/wake reconciliation can retry approvals.
  }
}
