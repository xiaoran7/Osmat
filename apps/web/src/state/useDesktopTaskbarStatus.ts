/**
 * Windows Desktop Tauri Taskbar Status Hook (`useDesktopTaskbarStatus.ts`).
 * - Aggregates dual-track run state across local Osmat sessions and remote AgentHub workstations.
 * - Syncs busy progress, pending approvals/questions, unread unfocused failures, and attention
 *   flash epochs to the Tauri host (`osmat_set_taskbar_status`), deduplicating identical payloads.
 * - Clears unread failure state immediately when the window regains focus.
 * Author: Tanner
 */
import { useEffect, useRef } from 'react';
import { isLiveWaitingExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import type { OsmatProductStore } from '../types/product';
import { isTauriDesktopHost } from '../utils/tauriHostBridge';
import {
  syncDesktopTaskbarStatus,
  type DesktopTaskbarStatusPayload,
} from '../utils/tauriNotificationBridge';
import { questionKey } from './agentHubInterventions';
import type { AgentHubGlobalStore } from './useAgentHubStore';
import { approvalKey } from './useVisibleApprovals';

export type DesktopTaskbarLocalStore = Pick<
  OsmatProductStore,
  'streamingRun' | 'lastRunAborted' | 'lastRunOutcome' | 'sessions' | 'pendingApprovals'
>;

export type DesktopTaskbarAgentHubStore = Pick<
  AgentHubGlobalStore,
  'configured' | 'fromCache' | 'sessions' | 'allPendingApprovals' | 'allPendingQuestions'
>;

export interface DesktopTaskbarSnapshot {
  busy: boolean;
  waitingCount: number;
  localApprovalKeys: string[];
  remoteApprovalKeys: string[];
  remoteQuestionKeys: string[];
}

export function serializeTaskbarPayload(payload: DesktopTaskbarStatusPayload): string {
  return `${payload.busy ? 1 : 0}:${payload.waitingCount}:${payload.unreadErrorCount}:${payload.attentionSeq}`;
}

export function isDesktopWindowFocused(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden) return false;
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
}

export function hasLocalRunEndedWithError(
  prevRun: { runId: string; sessionId: string },
  store: Pick<DesktopTaskbarLocalStore, 'lastRunAborted' | 'lastRunOutcome' | 'sessions'>,
): boolean {
  if (
    store.lastRunAborted ||
    store.lastRunOutcome === 'detached' ||
    store.lastRunOutcome === 'aborted'
  ) {
    return false;
  }
  const finishedSession = (store.sessions ?? []).find((s) => s.sessionId === prevRun.sessionId);
  if (!finishedSession) return false;
  const expectedId = `${prevRun.runId}_assistant`;
  const exactEntry = finishedSession.entries?.find((entry) => entry.id === expectedId);
  if (exactEntry) {
    return exactEntry.isError === true;
  }
  const last = finishedSession.entries?.at(-1);
  return last?.kind === 'assistant' && last.isError === true;
}

export function computeDesktopTaskbarSnapshot(
  store: DesktopTaskbarLocalStore,
  agentHub: DesktopTaskbarAgentHubStore,
): DesktopTaskbarSnapshot {
  const localApprovalKeys = (store.pendingApprovals ?? [])
    .filter((item) => !item.submitting)
    .map(approvalKey);

  const remoteEnabled = Boolean(agentHub.configured);
  const remoteApprovalKeys = remoteEnabled
    ? (agentHub.allPendingApprovals ?? [])
        .filter((item) => item.decision?.status !== 'pending')
        .map(approvalKey)
    : [];
  const remoteQuestionKeys = remoteEnabled
    ? (agentHub.allPendingQuestions ?? []).map((q) => questionKey(q.runnerId, q))
    : [];

  const localBusy = Boolean(store.streamingRun);
  const remoteBusy =
    remoteEnabled &&
    !agentHub.fromCache &&
    (agentHub.sessions ?? []).some((session) => isRemoteSessionRunning(session));

  return {
    busy: localBusy || remoteBusy,
    waitingCount: localApprovalKeys.length + remoteApprovalKeys.length + remoteQuestionKeys.length,
    localApprovalKeys,
    remoteApprovalKeys,
    remoteQuestionKeys,
  };
}

function diffAddedKeys(seen: Set<string>, currentKeys: string[], seeded: boolean): number {
  const active = new Set(currentKeys);
  for (const id of Array.from(seen)) {
    if (!active.has(id)) seen.delete(id);
  }
  let added = 0;
  for (const key of active) {
    if (!seen.has(key)) {
      seen.add(key);
      if (seeded) added += 1;
    }
  }
  return added;
}

export function useDesktopTaskbarStatus(params: {
  store: DesktopTaskbarLocalStore;
  agentHub: DesktopTaskbarAgentHubStore;
}): void {
  const { store, agentHub } = params;
  const seededRef = useRef(false);
  const seenLocalApprovalsRef = useRef<Set<string>>(new Set());
  const seenRemoteApprovalsRef = useRef<Set<string>>(new Set());
  const seenRemoteQuestionsRef = useRef<Set<string>>(new Set());
  const prevLocalRunRef = useRef<{ runId: string; sessionId: string } | null>(null);
  const liveRemoteSessionsRef = useRef<Set<string>>(new Set());
  const unreadErrorCountRef = useRef(0);
  const attentionSeqRef = useRef(0);
  const latestBaseRef = useRef<{ busy: boolean; waitingCount: number }>({
    busy: false,
    waitingCount: 0,
  });
  const lastSyncedKeyRef = useRef<string | null>(null);

  const flushPayload = (): void => {
    if (!isTauriDesktopHost()) return;
    const payload: DesktopTaskbarStatusPayload = {
      busy: latestBaseRef.current.busy,
      waitingCount: latestBaseRef.current.waitingCount,
      unreadErrorCount: unreadErrorCountRef.current,
      attentionSeq: attentionSeqRef.current,
    };
    const key = serializeTaskbarPayload(payload);
    if (lastSyncedKeyRef.current === key) return;
    lastSyncedKeyRef.current = key;
    void syncDesktopTaskbarStatus(payload);
  };

  useEffect(() => {
    if (!isTauriDesktopHost()) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

    const clearUnreadErrorsOnFocus = (): void => {
      if (!isDesktopWindowFocused()) return;
      if (unreadErrorCountRef.current === 0) return;
      unreadErrorCountRef.current = 0;
      flushPayload();
    };

    window.addEventListener('focus', clearUnreadErrorsOnFocus);
    document?.addEventListener?.('visibilitychange', clearUnreadErrorsOnFocus);
    return () => {
      window.removeEventListener('focus', clearUnreadErrorsOnFocus);
      document?.removeEventListener?.('visibilitychange', clearUnreadErrorsOnFocus);
    };
  }, []);

  useEffect(() => {
    if (!isTauriDesktopHost()) return;

    const snapshot = computeDesktopTaskbarSnapshot(store, agentHub);
    latestBaseRef.current = {
      busy: snapshot.busy,
      waitingCount: snapshot.waitingCount,
    };

    const seeded = seededRef.current;
    const newWaitingCount =
      diffAddedKeys(seenLocalApprovalsRef.current, snapshot.localApprovalKeys, seeded) +
      diffAddedKeys(seenRemoteApprovalsRef.current, snapshot.remoteApprovalKeys, seeded) +
      diffAddedKeys(seenRemoteQuestionsRef.current, snapshot.remoteQuestionKeys, seeded);
    seededRef.current = true;

    let newErrorCount = 0;

    // Detect local Osmat run error transitions.
    const curRun = store.streamingRun;
    const prevRun = prevLocalRunRef.current;
    if (prevRun && curRun === null) {
      if (hasLocalRunEndedWithError(prevRun, store)) {
        newErrorCount += 1;
      }
      prevLocalRunRef.current = null;
    } else if (curRun) {
      prevLocalRunRef.current = { runId: curRun.runId, sessionId: curRun.sessionId };
    }

    // Detect AgentHub remote session error transitions.
    if (!agentHub.configured) {
      liveRemoteSessionsRef.current.clear();
    } else if (!agentHub.fromCache) {
      const prevLive = liveRemoteSessionsRef.current;
      const nextLive = new Set<string>();
      for (const session of agentHub.sessions ?? []) {
        const key = `ah:${session.runnerId}::${session.hubSessionId}`;
        const state = (session.executionState ?? '').trim().toLowerCase();
        const isLive = isRemoteSessionRunning(session) || isLiveWaitingExecutionState(state);
        if (isLive) {
          nextLive.add(key);
          continue;
        }
        if (prevLive.has(key) && (state === 'failed' || state === 'error')) {
          newErrorCount += 1;
        }
      }
      liveRemoteSessionsRef.current = nextLive;
    }

    const focused = isDesktopWindowFocused();
    if (focused) {
      unreadErrorCountRef.current = 0;
    } else if (newErrorCount > 0) {
      unreadErrorCountRef.current += newErrorCount;
    }

    if (newWaitingCount > 0 || (!focused && newErrorCount > 0)) {
      attentionSeqRef.current += 1;
    }

    flushPayload();
  }, [
    store.streamingRun,
    store.lastRunAborted,
    store.lastRunOutcome,
    store.sessions,
    store.pendingApprovals,
    agentHub.configured,
    agentHub.fromCache,
    agentHub.sessions,
    agentHub.allPendingApprovals,
    agentHub.allPendingQuestions,
  ]);
}
