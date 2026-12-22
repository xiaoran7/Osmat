/**
 * Web Push `postMessage` & URL query deep-link synchronization hook (`useWebPushDeepLink.ts`).
 * Holds cold-start/warm-click deep links until remote snapshot hydration finishes,
 * then opens the target remote session or clears stale parameters cleanly.
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { usePlatformGateway } from '../lib/platformGateway';
import {
  parseRemoteDeepLinkSearch,
  parseServiceWorkerDeepLinkMessage,
  resolveRemoteDeepLinkTarget,
  syncRemoteDeepLinkToWindow,
  type RemoteDeepLinkTarget,
  type RemoteSessionRef,
} from '../lib/remoteDeepLink';
import type { PrimaryStageId } from '../utils/experienceContinuity';

export function hasInitialRemoteDeepLink(): boolean {
  if (typeof window === 'undefined') return false;
  return parseRemoteDeepLinkSearch(window.location.search) !== null;
}

export interface UseWebPushDeepLinkParams {
  primaryStage: PrimaryStageId;
  activeTarget: RemoteSessionRef | null;
  configured: boolean;
  fromCache: boolean;
  lastSyncedAt: number | null;
  sessions: ReadonlyArray<RemoteSessionRef>;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onClearRemoteTarget: () => void;
  onCloseSettings: () => void;
}

export function useWebPushDeepLink(params: UseWebPushDeepLinkParams): void {
  const {
    primaryStage,
    activeTarget,
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
    onOpenRemoteSession,
    onClearRemoteTarget,
    onCloseSettings,
  } = params;
  const { account } = usePlatformGateway();
  const workspaceOwnerId = account?.workspace?.workspace_owner_id ?? '';
  const prevWorkspaceOwnerIdRef = useRef<string>(workspaceOwnerId);

  const [pendingTarget, setPendingTarget] = useState<RemoteDeepLinkTarget | null>(() =>
    typeof window !== 'undefined' ? parseRemoteDeepLinkSearch(window.location.search) : null,
  );

  const latestRef = useRef({
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
    onOpenRemoteSession,
    onClearRemoteTarget,
    onCloseSettings,
  });
  latestRef.current = {
    configured,
    fromCache,
    lastSyncedAt,
    sessions,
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
          setPendingTarget(null);
          cur.onCloseSettings();
          cur.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
          return;
        }
      }
      setPendingTarget(target);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!pendingTarget) return;
    if (!configured || fromCache || lastSyncedAt === null) return;
    const resolved = resolveRemoteDeepLinkTarget(pendingTarget, sessions);
    setPendingTarget(null);
    if (resolved) {
      latestRef.current.onCloseSettings();
      latestRef.current.onOpenRemoteSession(resolved.runnerId, resolved.hubSessionId);
      return;
    }
    latestRef.current.onClearRemoteTarget();
    syncRemoteDeepLinkToWindow(null);
  }, [pendingTarget, configured, fromCache, lastSyncedAt, sessions]);

  useEffect(() => {
    if (pendingTarget) return;
    const targetToSync = primaryStage === 'local' && activeTarget ? activeTarget : null;
    syncRemoteDeepLinkToWindow(targetToSync);
  }, [pendingTarget, primaryStage, activeTarget]);

  useEffect(() => {
    const prev = prevWorkspaceOwnerIdRef.current;
    prevWorkspaceOwnerIdRef.current = workspaceOwnerId;
    if (!prev || !workspaceOwnerId || prev === workspaceOwnerId) return;
    setPendingTarget(null);
    latestRef.current.onClearRemoteTarget();
    syncRemoteDeepLinkToWindow(null);
  }, [workspaceOwnerId]);
}
