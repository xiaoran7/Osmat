/**
 * Web Push `postMessage` & URL query deep-link synchronization hook (`useWebPushDeepLink.ts`).
 * Holds cold-start/warm-click deep links until remote snapshot hydration finishes,
 * refreshes before rejecting newly-created warm-click sessions, and syncs URL query
 * parameters strictly in `platform-gateway` mode (never polluting Android/Tauri URLs).
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { isPlatformGatewayBuild, usePlatformGateway } from '../lib/platformGateway';
import {
  claimWebPushDeepLinkConsumer,
  parseRemoteDeepLinkSearch,
  parseServiceWorkerDeepLinkMessage,
  resolveRemoteDeepLinkTarget,
  syncRemoteDeepLinkToWindow,
  type RemoteDeepLinkTarget,
  type RemoteSessionRef,
} from '../lib/remoteDeepLink';
import type { ConnectionRuntimeMode } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';

export function hasInitialRemoteDeepLink(): boolean {
  if (typeof window === 'undefined' || !isPlatformGatewayBuild()) return false;
  return parseRemoteDeepLinkSearch(window.location.search) !== null;
}

export interface UseWebPushDeepLinkParams {
  connectionMode: ConnectionRuntimeMode;
  primaryStage: PrimaryStageId;
  activeTarget: RemoteSessionRef | null;
  configured: boolean;
  fromCache: boolean;
  lastSyncedAt: number | null;
  sessions: ReadonlyArray<RemoteSessionRef>;
  onRefreshSnapshot?: (opts?: { forceHello?: boolean }) => Promise<void> | void;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onClearRemoteTarget: () => void;
  onCloseSettings: () => void;
  onToast?: (message: string) => void;
}

interface PendingDeepLinkState {
  target: RemoteDeepLinkTarget;
  source: 'query' | 'sw';
  awaitingRefresh: boolean;
  refreshed: boolean;
}

function invokeRefreshSnapshot(
  onRefreshSnapshot: NonNullable<UseWebPushDeepLinkParams['onRefreshSnapshot']>,
): Promise<void> {
  try {
    return Promise.resolve(onRefreshSnapshot()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

function sameRemoteDeepLinkTarget(a: RemoteDeepLinkTarget | null, b: RemoteDeepLinkTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.runnerId === b.runnerId && a.sessionId === b.sessionId;
}

export function useWebPushDeepLink(params: UseWebPushDeepLinkParams): void {
  const {
    connectionMode,
    primaryStage,
    activeTarget,
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
    onRefreshSnapshot,
    onOpenRemoteSession,
    onClearRemoteTarget,
    onCloseSettings,
    onToast,
  } = params;
  const isGateway = connectionMode === 'platform-gateway';
  const { account } = usePlatformGateway();
  const workspaceOwnerId = account?.workspace?.workspace_owner_id ?? '';
  const prevWorkspaceOwnerIdRef = useRef<string>(workspaceOwnerId);

  const initialTargetRef = useRef<RemoteDeepLinkTarget | null>(null);
  const commitPendingTargetRef = useRef<RemoteDeepLinkTarget | null>(null);
  const notifiedUnresolvedPendingRef = useRef<PendingDeepLinkState | null>(null);
  const [pending, setPending] = useState<PendingDeepLinkState | null>(() => {
    if (typeof window === 'undefined') return null;
    if (!isGateway && !isPlatformGatewayBuild()) return null;
    const initial = parseRemoteDeepLinkSearch(window.location.search);
    initialTargetRef.current = initial;
    return initial ? { target: initial, source: 'query', awaitingRefresh: false, refreshed: false } : null;
  });

  const latestRef = useRef({
    isGateway,
    activeTarget,
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
    onRefreshSnapshot,
    onOpenRemoteSession,
    onClearRemoteTarget,
    onCloseSettings,
    onToast,
  });
  latestRef.current = {
    isGateway,
    activeTarget,
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
    onRefreshSnapshot,
    onOpenRemoteSession,
    onClearRemoteTarget,
    onCloseSettings,
    onToast,
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const releaseConsumer = claimWebPushDeepLinkConsumer();
    if (latestRef.current.isGateway || isPlatformGatewayBuild()) {
      const committed = parseRemoteDeepLinkSearch(window.location.search);
      if (committed && !sameRemoteDeepLinkTarget(committed, initialTargetRef.current)) {
        initialTargetRef.current = committed;
        commitPendingTargetRef.current = committed;
        setPending((prev) =>
          prev && sameRemoteDeepLinkTarget(prev.target, committed)
            ? prev
            : { target: committed, source: 'query', awaitingRefresh: false, refreshed: false },
        );
      }
    }
    const sw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : undefined;
    if (!sw) {
      return () => releaseConsumer();
    }
    const onMessage = (event: MessageEvent) => {
      const target = parseServiceWorkerDeepLinkMessage(event.data, window.location.origin);
      if (!target) return;
      commitPendingTargetRef.current = null;
      const cur = latestRef.current;
      const hydrated = cur.configured && !cur.fromCache && cur.lastSyncedAt !== null;
      if (hydrated) {
        const resolved = resolveRemoteDeepLinkTarget(target, cur.sessions);
        if (resolved) {
          setPending(null);
          cur.onCloseSettings();
          cur.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
          return;
        }
        // Brand-new session not yet in cached snapshot: refresh before deciding whether it exists
        if (cur.onRefreshSnapshot) {
          const nextPending: PendingDeepLinkState = {
            target,
            source: 'sw',
            awaitingRefresh: true,
            refreshed: true,
          };
          setPending(nextPending);
          void invokeRefreshSnapshot(cur.onRefreshSnapshot).finally(() => {
            setPending((prev) => (prev === nextPending ? { ...prev, awaitingRefresh: false } : prev));
          });
          return;
        }
        if (target.runnerId) {
          setPending(null);
          cur.onCloseSettings();
          cur.onOpenRemoteSession(target.runnerId, target.sessionId);
          return;
        }
      }
      setPending({ target, source: 'sw', awaitingRefresh: false, refreshed: false });
    };
    sw.addEventListener('message', onMessage);
    return () => {
      releaseConsumer();
      sw.removeEventListener('message', onMessage);
    };
  }, []);

  useEffect(() => {
    if (!pending || pending.awaitingRefresh) return;
    if (
      commitPendingTargetRef.current &&
      !sameRemoteDeepLinkTarget(pending.target, commitPendingTargetRef.current)
    ) {
      return;
    }
    if (!configured || fromCache || lastSyncedAt === null) return;
    const resolved = resolveRemoteDeepLinkTarget(pending.target, sessions);
    if (resolved) {
      commitPendingTargetRef.current = null;
      setPending((prev) => (prev === pending ? null : prev));
      latestRef.current.onCloseSettings();
      latestRef.current.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
      return;
    }
    if (!pending.refreshed && latestRef.current.onRefreshSnapshot) {
      const nextPending: PendingDeepLinkState = {
        ...pending,
        awaitingRefresh: true,
        refreshed: true,
      };
      setPending((prev) => (prev === pending ? nextPending : prev));
      void invokeRefreshSnapshot(latestRef.current.onRefreshSnapshot).finally(() => {
        setPending((prev) => (prev === nextPending ? { ...prev, awaitingRefresh: false } : prev));
      });
      return;
    }
    commitPendingTargetRef.current = null;
    if (notifiedUnresolvedPendingRef.current !== pending) {
      notifiedUnresolvedPendingRef.current = pending;
      latestRef.current.onToast?.(getActiveStoreMessages().toastRemoteDeepLinkUnavailable);
    }
    setPending((prev) => (prev === pending ? null : prev));
    if (pending.source === 'query') {
      latestRef.current.onClearRemoteTarget();
      if (isGateway) syncRemoteDeepLinkToWindow(null);
    }
  }, [pending, configured, fromCache, lastSyncedAt, sessions, isGateway]);

  useEffect(() => {
    if (!isGateway || pending || commitPendingTargetRef.current) return;
    const targetToSync = primaryStage === 'local' && activeTarget ? activeTarget : null;
    syncRemoteDeepLinkToWindow(targetToSync);
  }, [isGateway, pending, primaryStage, activeTarget]);

  useEffect(() => {
    const prev = prevWorkspaceOwnerIdRef.current;
    prevWorkspaceOwnerIdRef.current = workspaceOwnerId;
    if (!prev || !workspaceOwnerId || prev === workspaceOwnerId) return;
    commitPendingTargetRef.current = null;
    setPending(null);
    latestRef.current.onClearRemoteTarget();
    latestRef.current.onCloseSettings();
    if (latestRef.current.isGateway) syncRemoteDeepLinkToWindow(null);
  }, [workspaceOwnerId]);
}
