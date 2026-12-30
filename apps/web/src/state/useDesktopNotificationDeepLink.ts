/**
 * Desktop Tauri notification deep-link hook with bootstrap & AgentHub hydration guards
 * (`useDesktopNotificationDeepLink.ts`).
 * Holds cold-start toast targets across React `<StrictMode>` remounts, startup
 * `resetConnection()` calls, and `fromCache` snapshots until live hydration finishes,
 * validates remote targets against current hydrated sessions (refreshing once for newly
 * created sessions and dropping stale cross-account targets), cancels queued targets on
 * explicit user navigation or account switch, and focuses the exact target intervention card.
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { usePlatformGateway } from '../lib/platformGateway';
import { resolveRemoteDeepLinkTarget, type RemoteSessionRef } from '../lib/remoteDeepLink';
import type { OsmatProductStore, PendingRuntimeApproval } from '../types/product';
import { scheduleRemoteInterventionFocus } from '../utils/interventionFocus';
import {
  clearPendingDesktopNotificationTargetCache,
  subscribeDesktopNotificationClick,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../utils/tauriNotificationBridge';
import {
  approvalAttemptKey,
  questionAttemptKey,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from './agentHubInterventions';
import {
  findNativeApprovalById,
  getNativeApprovalsList,
  nativeApprovalKey,
  setReviewedNativeApprovalKey,
} from './nativeApprovalStore';
import type { AgentHubGlobalStore } from './useAgentHubStore';

export const DEFAULT_DESKTOP_NOTIFICATION_DEEP_LINK_TIMEOUT_MS = 8_000;

export interface DesktopNotificationRemoteTargetRef {
  runnerId: string;
  hubSessionId: string;
}

export interface UseDesktopNotificationDeepLinkParams {
  enabled: boolean;
  store?: Pick<OsmatProductStore, 'bootstrapped' | 'localNavigationSeq' | 'pendingApprovals' | 'pendingApproval'>;
  agentHub?: Pick<
    AgentHubGlobalStore,
    | 'activeTarget'
    | 'configured'
    | 'fromCache'
    | 'lastSyncedAt'
    | 'sessions'
    | 'allPendingApprovals'
    | 'allPendingQuestions'
    | 'refreshSnapshot'
  >;
  bootstrapped?: boolean;
  localNavigationSeq?: number;
  activeRemoteTarget?: DesktopNotificationRemoteTargetRef | null;
  agentHubConfigured?: boolean;
  agentHubFromCache?: boolean;
  agentHubLastSyncedAt?: number | null;
  agentHubSessions?: ReadonlyArray<RemoteSessionRef>;
  agentHubPendingApprovals?: ReadonlyArray<GlobalRemoteApproval>;
  agentHubPendingQuestions?: ReadonlyArray<GlobalRemoteQuestion>;
  localPendingApprovals?: ReadonlyArray<PendingRuntimeApproval>;
  onRefreshAgentHubSnapshot?: (opts?: { forceHello?: boolean }) => Promise<void> | void;
  pendingTimeoutMs?: number;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenLocalSession: (sessionId: string) => void;
}

type PendingDesktopDeepLink =
  | {
      kind: 'remote';
      runnerId: string;
      hubSessionId: string;
      approvalId?: string;
      questionId?: string;
      awaitingRefresh: boolean;
      refreshed: boolean;
      baselineLocalNavigationSeq: number;
      baselineRemoteTargetKey: string | null;
    }
  | {
      kind: 'local';
      sessionId: string;
      approvalId?: string;
      baselineLocalNavigationSeq: number;
      baselineRemoteTargetKey: string | null;
    };

const EMPTY_SESSIONS: ReadonlyArray<RemoteSessionRef> = [];
const EMPTY_REMOTE_APPROVALS: ReadonlyArray<GlobalRemoteApproval> = [];
const EMPTY_REMOTE_QUESTIONS: ReadonlyArray<GlobalRemoteQuestion> = [];
const EMPTY_LOCAL_APPROVALS: ReadonlyArray<PendingRuntimeApproval> = [];
function buildRemoteTargetKey(target: DesktopNotificationRemoteTargetRef | null | undefined): string | null {
  if (!target) return null;
  const runnerId = target.runnerId.trim();
  const hubSessionId = target.hubSessionId.trim();
  return runnerId && hubSessionId ? `${runnerId}::${hubSessionId}` : null;
}

function isAgentHubLiveHydrated(
  configured: boolean,
  fromCache: boolean,
  lastSyncedAt: number | null,
): boolean {
  return configured && !fromCache && lastSyncedAt !== null;
}

function invokeRefreshSnapshot(
  onRefreshSnapshot: NonNullable<UseDesktopNotificationDeepLinkParams['onRefreshAgentHubSnapshot']>,
): Promise<void> {
  try {
    return Promise.resolve(onRefreshSnapshot()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

function focusRemoteInterventionTarget(
  resolved: RemoteSessionRef,
  approvalId: string | undefined,
  questionId: string | undefined,
  pendingApprovals: ReadonlyArray<GlobalRemoteApproval>,
  pendingQuestions: ReadonlyArray<GlobalRemoteQuestion>,
): void {
  if (approvalId) {
    const matched = pendingApprovals.find(
      (a) =>
        a.runnerId === resolved.runnerId &&
        a.hubSessionId === resolved.hubSessionId &&
        a.approvalId === approvalId,
    );
    if (matched) {
      scheduleRemoteInterventionFocus('approval', approvalAttemptKey(resolved.runnerId, matched), { allowFallback: false });
    }
    return;
  }
  if (questionId) {
    const matched = pendingQuestions.find(
      (q) =>
        q.runnerId === resolved.runnerId &&
        q.hubSessionId === resolved.hubSessionId &&
        q.questionId === questionId,
    );
    if (matched) {
      scheduleRemoteInterventionFocus('question', questionAttemptKey(resolved.runnerId, matched), { allowFallback: false });
    }
  }
}

function focusLocalInterventionTarget(
  sessionId: string,
  approvalId: string | undefined,
  localPendingApprovals: ReadonlyArray<PendingRuntimeApproval>,
): void {
  if (!approvalId) return;
  const matched =
    localPendingApprovals.find(
      (a) =>
        a.sessionId === sessionId &&
        (a.approvalId === approvalId || a.id === approvalId),
    ) ?? findNativeApprovalById(localPendingApprovals, approvalId);
  if (!matched) return;
  if (matched.sessionId && matched.sessionId !== sessionId) return;
  const key = nativeApprovalKey(matched);
  if (!key) return;
  setReviewedNativeApprovalKey(key);
  scheduleRemoteInterventionFocus('native-approval', key);
}

export function useDesktopNotificationDeepLink(params: UseDesktopNotificationDeepLinkParams): void {
  const {
    enabled,
    store,
    agentHub,
    pendingTimeoutMs,
    onOpenRemoteSession,
    onOpenLocalSession,
  } = params;

  const bootstrapped = params.bootstrapped ?? store?.bootstrapped === true;
  const localNavigationSeq = params.localNavigationSeq ?? store?.localNavigationSeq ?? 0;
  const remoteTargetKey = buildRemoteTargetKey(params.activeRemoteTarget ?? agentHub?.activeTarget);
  const agentHubConfigured = params.agentHubConfigured ?? agentHub?.configured ?? false;
  const agentHubFromCache = params.agentHubFromCache ?? agentHub?.fromCache ?? false;
  const agentHubLastSyncedAt = params.agentHubLastSyncedAt !== undefined
    ? params.agentHubLastSyncedAt
    : (agentHub?.lastSyncedAt ?? null);
  const sessions = params.agentHubSessions ?? agentHub?.sessions ?? EMPTY_SESSIONS;
  const remotePendingApprovals = params.agentHubPendingApprovals ?? agentHub?.allPendingApprovals ?? EMPTY_REMOTE_APPROVALS;
  const remotePendingQuestions = params.agentHubPendingQuestions ?? agentHub?.allPendingQuestions ?? EMPTY_REMOTE_QUESTIONS;
  const localPendingApprovals = params.localPendingApprovals ?? (store ? getNativeApprovalsList(store) : EMPTY_LOCAL_APPROVALS);
  const onRefreshSnapshot = params.onRefreshAgentHubSnapshot ?? agentHub?.refreshSnapshot;

  const { account } = usePlatformGateway();
  const workspaceOwnerId = account?.workspace?.workspace_owner_id ?? '';
  const prevWorkspaceOwnerIdRef = useRef<string>(workspaceOwnerId);
  const workspaceOwnerSwitched =
    Boolean(prevWorkspaceOwnerIdRef.current) && prevWorkspaceOwnerIdRef.current !== workspaceOwnerId;
  const [pending, setPending] = useState<PendingDesktopDeepLink | null>(null);

  const latestRef = useRef({
    bootstrapped,
    localNavigationSeq,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    sessions,
    remotePendingApprovals,
    remotePendingQuestions,
    localPendingApprovals,
    onRefreshSnapshot,
    onOpenRemoteSession,
    onOpenLocalSession,
  });
  latestRef.current = {
    bootstrapped,
    localNavigationSeq,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    sessions,
    remotePendingApprovals,
    remotePendingQuestions,
    localPendingApprovals,
    onRefreshSnapshot,
    onOpenRemoteSession,
    onOpenLocalSession,
  };

  useEffect(() => {
    if (!enabled) {
      setPending(null);
      return;
    }
    let cancelled = false;
    let warmClickReceived = false;

    const handleTarget = (target: DesktopNotificationTarget) => {
      const cur = latestRef.current;
      if (target.runnerId && target.hubSessionId) {
        if (
          cur.bootstrapped &&
          isAgentHubLiveHydrated(
            cur.agentHubConfigured,
            cur.agentHubFromCache,
            cur.agentHubLastSyncedAt,
          )
        ) {
          const resolved = resolveRemoteDeepLinkTarget(
            { runnerId: target.runnerId, sessionId: target.hubSessionId },
            cur.sessions,
          );
          if (resolved) {
            setPending(null);
            cur.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
            focusRemoteInterventionTarget(
              resolved,
              target.approvalId,
              target.questionId,
              cur.remotePendingApprovals,
              cur.remotePendingQuestions,
            );
            return;
          }
          if (cur.onRefreshSnapshot) {
            const nextPending: PendingDesktopDeepLink = {
              kind: 'remote',
              runnerId: target.runnerId,
              hubSessionId: target.hubSessionId,
              approvalId: target.approvalId,
              questionId: target.questionId,
              awaitingRefresh: true,
              refreshed: true,
              baselineLocalNavigationSeq: cur.localNavigationSeq,
              baselineRemoteTargetKey: cur.remoteTargetKey,
            };
            setPending(nextPending);
            void invokeRefreshSnapshot(cur.onRefreshSnapshot).finally(() => {
              setPending((prev) =>
                prev === nextPending ? { ...prev, awaitingRefresh: false } : prev,
              );
            });
            return;
          }
          setPending(null);
          return;
        }
        setPending({
          kind: 'remote',
          runnerId: target.runnerId,
          hubSessionId: target.hubSessionId,
          approvalId: target.approvalId,
          questionId: target.questionId,
          awaitingRefresh: false,
          refreshed: false,
          baselineLocalNavigationSeq: cur.localNavigationSeq,
          baselineRemoteTargetKey: cur.remoteTargetKey,
        });
        return;
      }
      if (target.sessionId) {
        if (cur.bootstrapped) {
          setPending(null);
          cur.onOpenLocalSession(target.sessionId);
          focusLocalInterventionTarget(
            target.sessionId,
            target.approvalId,
            cur.localPendingApprovals,
          );
          return;
        }
        setPending({
          kind: 'local',
          sessionId: target.sessionId,
          approvalId: target.approvalId,
          baselineLocalNavigationSeq: cur.localNavigationSeq,
          baselineRemoteTargetKey: cur.remoteTargetKey,
        });
      }
    };

    const unsubscribe = subscribeDesktopNotificationClick((target) => {
      warmClickReceived = true;
      handleTarget(target);
    });
    void takePendingDesktopNotificationTarget().then((startupTarget) => {
      if (cancelled || warmClickReceived || !startupTarget) return;
      clearPendingDesktopNotificationTargetCache();
      handleTarget(startupTarget);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !pending || workspaceOwnerSwitched) return;

    // Startup `resetConnection()` clears `activeRemoteTarget` to `null`; do not treat that as user navigation.
    if (remoteTargetKey === null && pending.baselineRemoteTargetKey !== null) {
      pending.baselineRemoteTargetKey = null;
    }

    const switchedLocal = localNavigationSeq !== pending.baselineLocalNavigationSeq;
    const switchedRemote =
      remoteTargetKey !== null && remoteTargetKey !== pending.baselineRemoteTargetKey;
    if (switchedLocal || switchedRemote) {
      setPending((prev) => (prev === pending ? null : prev));
      return;
    }

    if (pending.kind === 'local') {
      if (!bootstrapped) return;
      setPending((prev) => (prev === pending ? null : prev));
      latestRef.current.onOpenLocalSession(pending.sessionId);
      focusLocalInterventionTarget(
        pending.sessionId,
        pending.approvalId,
        latestRef.current.localPendingApprovals,
      );
      return;
    }

    if (pending.awaitingRefresh) return;
    if (
      !bootstrapped ||
      !isAgentHubLiveHydrated(agentHubConfigured, agentHubFromCache, agentHubLastSyncedAt)
    ) {
      return;
    }

    const resolved = resolveRemoteDeepLinkTarget(
      { runnerId: pending.runnerId, sessionId: pending.hubSessionId },
      sessions,
    );
    if (resolved) {
      setPending((prev) => (prev === pending ? null : prev));
      latestRef.current.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
      focusRemoteInterventionTarget(
        resolved,
        pending.approvalId,
        pending.questionId,
        latestRef.current.remotePendingApprovals,
        latestRef.current.remotePendingQuestions,
      );
      return;
    }

    if (!pending.refreshed && latestRef.current.onRefreshSnapshot) {
      const nextPending: PendingDesktopDeepLink = {
        ...pending,
        awaitingRefresh: true,
        refreshed: true,
      };
      setPending((prev) => (prev === pending ? nextPending : prev));
      void invokeRefreshSnapshot(latestRef.current.onRefreshSnapshot).finally(() => {
        setPending((prev) =>
          prev === nextPending ? { ...prev, awaitingRefresh: false } : prev,
        );
      });
      return;
    }

    // Drop unresolvable stale targets cleanly instead of opening a phantom Connecting session.
    setPending((prev) => (prev === pending ? null : prev));
  }, [
    enabled,
    pending,
    bootstrapped,
    localNavigationSeq,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    sessions,
  ]);

  useEffect(() => {
    if (!enabled || !bootstrapped || !pending || pending.kind !== 'remote') return;
    if (isAgentHubLiveHydrated(agentHubConfigured, agentHubFromCache, agentHubLastSyncedAt)) return;
    const timeoutMs = Math.max(0, pendingTimeoutMs ?? DEFAULT_DESKTOP_NOTIFICATION_DEEP_LINK_TIMEOUT_MS);
    const timer = setTimeout(() => {
      setPending((prev) => (prev === pending ? null : prev));
    }, timeoutMs);
    return () => {
      clearTimeout(timer);
    };
  }, [
    enabled,
    bootstrapped,
    pending,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    pendingTimeoutMs,
  ]);

  useEffect(() => {
    const prev = prevWorkspaceOwnerIdRef.current;
    prevWorkspaceOwnerIdRef.current = workspaceOwnerId;
    if (!prev || prev === workspaceOwnerId) return;
    clearPendingDesktopNotificationTargetCache();
    setPending(null);
  }, [workspaceOwnerId]);
}
