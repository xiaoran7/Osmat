/**
 * Web Push `postMessage` & URL query deep-link synchronization hook (`useWebPushDeepLink.ts`).
 * Holds cold-start/warm-click deep links until remote snapshot hydration finishes,
 * refreshes before rejecting newly-created warm-click sessions, and syncs URL query
 * parameters strictly in `platform-gateway` mode (never polluting Android/Tauri URLs).
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { isPlatformGatewayBuild, usePlatformGateway } from '../lib/platformGateway';
import {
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
}

interface PendingDeepLinkState {
  target: RemoteDeepLinkTarget;
  source: 'query' | 'sw';
  awaitingRefresh: boolean;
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
  } = params;
  const isGateway = connectionMode === 'platform-gateway';
  const { account } = usePlatformGateway();
  const workspaceOwnerId = account?.workspace?.workspace_owner_id ?? '';
  const prevWorkspaceOwnerIdRef = useRef<string>(workspaceOwnerId);

  const [pending, setPending] = useState<PendingDeepLinkState | null>(() => {
    if (typeof window === 'undefined') return null;
    if (!isGateway && !isPlatformGatewayBuild()) return null;
    const initial = parseRemoteDeepLinkSearch(window.location.search);
    return initial ? { target: initial, source: 'query', awaitingRefresh: false } : null;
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
  };

  useEffect(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const target = parseServiceWorkerDeepLinkMessage(event.data, window.location.origin);
      if (!target) return;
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
          setPending({ target, source: 'sw', awaitingRefresh: true });
          void Promise.resolve(cur.onRefreshSnapshot()).finally(() => {
            setPending((prev) => (prev && prev.target === target ? { ...prev, awaitingRefresh: false } : prev));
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
      setPending({ target, source: 'sw', awaitingRefresh: false });
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!pending || pending.awaitingRefresh) return;
    if (!configured || fromCache || lastSyncedAt === null) return;
    const resolved = resolveRemoteDeepLinkTarget(pending.target, sessions);
    setPending(null);
    if (resolved) {
      latestRef.current.onCloseSettings();
      latestRef.current.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
      return;
    }
    if (pending.source === 'query') {
      latestRef.current.onClearRemoteTarget();
      if (isGateway) syncRemoteDeepLinkToWindow(null);
    }
  }, [pending, configured, fromCache, lastSyncedAt, sessions, isGateway]);

  useEffect(() => {
    if (!isGateway || pending) return;
    const targetToSync = primaryStage === 'local' && activeTarget ? activeTarget : null;
    syncRemoteDeepLinkToWindow(targetToSync);
  }, [isGateway, pending, primaryStage, activeTarget]);

  useEffect(() => {
    const prev = prevWorkspaceOwnerIdRef.current;
    prevWorkspaceOwnerIdRef.current = workspaceOwnerId;
    if (!prev || !workspaceOwnerId || prev === workspaceOwnerId) return;
    setPending(null);
    latestRef.current.onClearRemoteTarget();
    if (latestRef.current.isGateway) syncRemoteDeepLinkToWindow(null);
  }, [workspaceOwnerId]);
}
