/**
 * Osmat Android FCM Sync & Notification Deep-Link Coordinator (`androidPushSync.ts`).
 * - Listens for asynchronous native FCM token readiness (`osmat-fcm-token-ready`) and permission grants
 *   (`osmat-notif-permission-change`) so cold starts and post-login sessions never miss FCM registration.
 * - Parses notification tap deep-link keys (`ah:<runnerId>::<hubSessionId>`, `ah::<hubSessionId>`, or
 *   local `<sessionId>`) for both cold-start consumption and warm `onNewIntent` events.
 * Author: Tanner
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { registerAgentHubFcmToken } from '../lib/agenthubRemoteClient';
import { resolveRunnerlessRemoteSession } from '../lib/remoteDeepLink';
import type { ConnectionRuntimeMode } from '../types/product';
import { androidWorkBridge } from './notificationsBridge';
import { readNotificationPermissionState } from './uiPreferences';
import { getActiveConnectionInfo } from './productApiClient';
import { subscribeActiveConnectionInfo } from './productBootstrapConn';
import {
  readAndroidFcmBridgeStatus,
  registerFcmDeviceToken,
  requestAndroidFcmTokenRefresh,
  subscribeFcmDeviceMutations,
  type AndroidFcmBridgeStatus,
} from './productConfigActions';

export const DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS = 8_000;

export interface AgentHubAccountScopeInput {
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
}

export function buildAgentHubFcmAccountScope(scope?: AgentHubAccountScopeInput | string): string {
  if (typeof scope === 'string') return scope.trim();
  if (!scope) return '';
  const normalizedBaseUrl = (scope.agentHubBaseUrl ?? '').trim().replace(/\/+$/, '');
  const hasAuth = Boolean(scope.hasAgentHubAuth);
  const tokenMasked = (scope.agentHubTokenMasked ?? '').trim();
  if (!normalizedBaseUrl && !hasAuth && !tokenMasked) return '';
  const identityHash = computeDeterministicPrefixHash(JSON.stringify([normalizedBaseUrl, hasAuth, tokenMasked]));
  return `${normalizedBaseUrl}|${identityHash}`;
}

export type ParsedAndroidDeepLink =
  | { kind: 'agenthub'; runnerId: string; hubSessionId: string }
  | { kind: 'local'; sessionId: string };

export function parseAndroidDeepLinkSessionKey(raw: string | null | undefined): ParsedAndroidDeepLink | null {
  const clean = (raw ?? '').trim();
  if (!clean) return null;
  if (clean.startsWith('ah::')) {
    const hubSessionId = clean.slice(4).trim();
    return hubSessionId ? { kind: 'agenthub', runnerId: '', hubSessionId } : null;
  }
  if (clean.startsWith('ah:')) {
    const rest = clean.slice(3);
    const sep = rest.indexOf('::');
    if (sep < 0) return null;
    const runnerId = rest.slice(0, sep).trim();
    const hubSessionId = rest.slice(sep + 2).trim();
    if (!hubSessionId) return null;
    return { kind: 'agenthub', runnerId, hubSessionId };
  }
  return { kind: 'local', sessionId: clean };
}

export function consumePendingAndroidDeepLinkSession(): string | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as {
    OsmatAndroidBridge?: { consumePendingDeepLinkSession?: () => string };
  }).OsmatAndroidBridge;
  try {
    const raw = bridge?.consumePendingDeepLinkSession?.()?.trim() ?? '';
    return raw || null;
  } catch {
    return null;
  }
}

export function waitForAndroidFcmToken(timeoutMs = 1_800): Promise<AndroidFcmBridgeStatus | null> {
  const initial = readAndroidFcmBridgeStatus();
  if (initial?.hasToken && initial.token) return Promise.resolve(initial);
  if (typeof window === 'undefined') return Promise.resolve(initial);
  requestAndroidFcmTokenRefresh();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('osmat-fcm-token-ready', onReady);
      window.clearTimeout(timer);
      resolve(readAndroidFcmBridgeStatus());
    };
    const onReady = () => {
      const fresh = readAndroidFcmBridgeStatus();
      if (fresh?.hasToken && fresh.token) finish();
    };
    const timer = window.setTimeout(finish, Math.max(250, timeoutMs));
    window.addEventListener('osmat-fcm-token-ready', onReady);
    const immediate = readAndroidFcmBridgeStatus();
    if (immediate?.hasToken && immediate.token) finish();
  });
}

let lastAutoSyncedHubKey = '';
let confirmedHubFcmReadyKey = '';
let confirmedHubFcmDeviceId = '';
let hubSyncInFlight: Promise<boolean> | null = null;
let hubSyncInFlightKey = '';
let hubSyncSeq = 0;
let lastAutoSyncedAgentHubKey = '';
let agentHubSyncInFlight: Promise<boolean> | null = null;
let agentHubSyncInFlightKey = '';
let agentHubSyncSeq = 0;
const serverHubFcmReadinessListeners = new Set<() => void>();

function setConfirmedHubFcmReadyKey(nextKey: string): void {
  if (confirmedHubFcmReadyKey === nextKey) return;
  confirmedHubFcmReadyKey = nextKey;
  for (const listener of serverHubFcmReadinessListeners) listener();
}

function invalidateServerHubFcmSyncState(clearDedupCache = true): void {
  hubSyncSeq += 1;
  hubSyncInFlight = null;
  hubSyncInFlightKey = '';
  confirmedHubFcmDeviceId = '';
  if (clearDedupCache) {
    lastAutoSyncedHubKey = '';
  }
  setConfirmedHubFcmReadyKey('');
}

function applyServerHubFcmRegistrationResult(
  syncKey: string,
  res: { ok: boolean; device?: { id?: string }; status?: { configured?: boolean } },
): void {
  if (res.ok) {
    lastAutoSyncedHubKey = syncKey;
    const isConfigured = res.status?.configured === true;
    confirmedHubFcmDeviceId = isConfigured ? (res.device?.id ?? '').trim() : '';
    setConfirmedHubFcmReadyKey(isConfigured ? syncKey : '');
  } else {
    if (lastAutoSyncedHubKey === syncKey) lastAutoSyncedHubKey = '';
    confirmedHubFcmDeviceId = '';
    setConfirmedHubFcmReadyKey('');
  }
}

export function buildServerHubFcmSyncKey(hubOrigin: string | undefined, token: string | undefined): string {
  const cleanToken = (token ?? '').trim();
  return cleanToken ? `${hubOrigin || ''}|${cleanToken}` : '';
}

export function getServerHubFcmReadyKey(): string {
  return confirmedHubFcmReadyKey;
}

export function isServerHubFcmRegistrationReady(hubOrigin: string | undefined, token: string | undefined): boolean {
  const key = buildServerHubFcmSyncKey(hubOrigin, token);
  return Boolean(key) && confirmedHubFcmReadyKey === key;
}

export function subscribeServerHubFcmReadiness(listener: () => void): () => void {
  serverHubFcmReadinessListeners.add(listener);
  return () => {
    serverHubFcmReadinessListeners.delete(listener);
  };
}

subscribeActiveConnectionInfo((next) => {
  const hasAnyHubState = Boolean(confirmedHubFcmReadyKey || lastAutoSyncedHubKey || hubSyncInFlight || hubSyncInFlightKey);
  if (!hasAnyHubState) return;
  const originPrefix = `${next.hubOrigin || ''}|`;
  const matchesOrigin =
    next.mode === 'server-hub' &&
    (!confirmedHubFcmReadyKey || confirmedHubFcmReadyKey.startsWith(originPrefix)) &&
    (!lastAutoSyncedHubKey || lastAutoSyncedHubKey.startsWith(originPrefix)) &&
    (!hubSyncInFlightKey || hubSyncInFlightKey.startsWith(originPrefix));
  if (!matchesOrigin) {
    invalidateServerHubFcmSyncState(true);
  }
});

subscribeFcmDeviceMutations((event) => {
  if (event.kind === 'remove') {
    if (!event.ok || !confirmedHubFcmReadyKey) return;
    if (!confirmedHubFcmReadyKey.startsWith(`${event.hubOrigin || ''}|`)) return;
    const removedConfirmedDevice = Boolean(confirmedHubFcmDeviceId) && event.deviceId === confirmedHubFcmDeviceId;
    const serverHasNoDevices = event.status?.deviceCount === 0 || event.status?.configured === false;
    const missingFromPopulatedList =
      Boolean(confirmedHubFcmDeviceId) &&
      Array.isArray(event.status?.devices) &&
      event.status.devices.length > 0 &&
      !event.status.devices.some((device) => device.id === confirmedHubFcmDeviceId);
    if (removedConfirmedDevice || serverHasNoDevices || missingFromPopulatedList) {
      // Preserve lastAutoSyncedHubKey so automatic sync does not re-register a device the user explicitly removed.
      invalidateServerHubFcmSyncState(false);
    }
    return;
  }

  if (event.source !== 'manual') return;
  const syncKey = buildServerHubFcmSyncKey(event.hubOrigin, event.token);
  if (!syncKey) return;
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'server-hub' || conn.hubOrigin !== event.hubOrigin) return;
  const androidFcm = readAndroidFcmBridgeStatus();
  if (!androidFcm?.hasToken || buildServerHubFcmSyncKey(conn.hubOrigin, androidFcm.token) !== syncKey) return;
  hubSyncSeq += 1;
  hubSyncInFlight = null;
  hubSyncInFlightKey = '';
  applyServerHubFcmRegistrationResult(syncKey, event);
});

export function resetAndroidPushSyncCacheForTest(): void {
  lastAutoSyncedHubKey = '';
  confirmedHubFcmReadyKey = '';
  confirmedHubFcmDeviceId = '';
  hubSyncInFlight = null;
  hubSyncInFlightKey = '';
  hubSyncSeq = 0;
  lastAutoSyncedAgentHubKey = '';
  agentHubSyncInFlight = null;
  agentHubSyncInFlightKey = '';
  agentHubSyncSeq = 0;
}

export async function syncAndroidFcmToHub(force = false): Promise<boolean> {
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'server-hub') {
    invalidateServerHubFcmSyncState(true);
    return false;
  }
  const androidFcm = readAndroidFcmBridgeStatus();
  if (!androidFcm?.hasToken || !androidFcm.token) {
    invalidateServerHubFcmSyncState(true);
    if (androidFcm?.configured) requestAndroidFcmTokenRefresh();
    return false;
  }
  const syncKey = buildServerHubFcmSyncKey(conn.hubOrigin, androidFcm.token);
  if (confirmedHubFcmReadyKey && confirmedHubFcmReadyKey !== syncKey) {
    confirmedHubFcmDeviceId = '';
    setConfirmedHubFcmReadyKey('');
  }
  if (!force && syncKey === lastAutoSyncedHubKey) return true;
  if (!force && hubSyncInFlight && hubSyncInFlightKey === syncKey) return hubSyncInFlight;
  const seq = ++hubSyncSeq;
  hubSyncInFlightKey = syncKey;
  hubSyncInFlight = (async () => {
    try {
      const res = await registerFcmDeviceToken(
        {
          token: androidFcm.token,
          deviceName: androidFcm.deviceName,
          platform: 'android',
          appVersion: androidFcm.appVersion,
        },
        { source: 'auto' },
      );
      if (seq === hubSyncSeq) {
        const liveConn = getActiveConnectionInfo();
        const liveToken = readAndroidFcmBridgeStatus()?.token ?? '';
        if (liveConn.mode !== 'server-hub' || buildServerHubFcmSyncKey(liveConn.hubOrigin, liveToken) !== syncKey) {
          invalidateServerHubFcmSyncState(true);
        } else {
          applyServerHubFcmRegistrationResult(syncKey, res);
        }
      }
      return res.ok;
    } finally {
      if (seq === hubSyncSeq) {
        hubSyncInFlight = null;
        hubSyncInFlightKey = '';
      }
    }
  })();
  return hubSyncInFlight;
}

export async function syncAndroidAgentHubFcmIfEnabled(
  enabled: boolean,
  configured: boolean,
  force = false,
  accountScope?: AgentHubAccountScopeInput | string,
): Promise<boolean> {
  if (!enabled || !configured) {
    lastAutoSyncedAgentHubKey = '';
    return false;
  }
  const conn = getActiveConnectionInfo();
  if (conn.mode === 'browser-local') return false;
  const androidFcm = readAndroidFcmBridgeStatus();
  if (!androidFcm?.hasToken || !androidFcm.token) {
    if (androidFcm?.configured) requestAndroidFcmTokenRefresh();
    return false;
  }
  const scopeKey = buildAgentHubFcmAccountScope(accountScope);
  const syncKey = `${conn.mode}|${conn.hubOrigin || ''}|${scopeKey}|${androidFcm.token}`;
  if (!force && syncKey === lastAutoSyncedAgentHubKey) return true;
  if (!force && agentHubSyncInFlight && agentHubSyncInFlightKey === syncKey) return agentHubSyncInFlight;
  const seq = ++agentHubSyncSeq;
  agentHubSyncInFlightKey = syncKey;
  agentHubSyncInFlight = (async () => {
    try {
      const res = await registerAgentHubFcmToken({
        token: androidFcm.token,
        device_label: `Osmat · ${androidFcm.deviceName || 'Android'}`,
        platform: 'android',
      });
      if (res.ok && seq === agentHubSyncSeq) lastAutoSyncedAgentHubKey = syncKey;
      return res.ok;
    } finally {
      if (seq === agentHubSyncSeq) {
        agentHubSyncInFlight = null;
        agentHubSyncInFlightKey = '';
      }
    }
  })();
  return agentHubSyncInFlight;
}

interface PendingAgentHubDeepLink {
  hubSessionId: string;
  accountScopeKey: string;
  baselineSessionKey: string;
  waitForHydration: boolean;
  awaitingRefresh: boolean;
  refreshed: boolean;
  timer: ReturnType<typeof setTimeout>;
  settleTimer?: ReturnType<typeof setTimeout>;
}

export function useAndroidPushAndDeepLink(params: {
  connectionMode: ConnectionRuntimeMode;
  agentHubConfigured: boolean;
  agentHubFcmEnabled: boolean;
  agentHubAccountScope?: AgentHubAccountScopeInput | string;
  agentHubHydrated?: boolean;
  floatingSessionKey: string;
  activeSessionKey?: string;
  agentHubSessions: ReadonlyArray<{ runnerId: string; hubSessionId: string }>;
  pendingDeepLinkTimeoutMs?: number;
  onRefreshSnapshot?: (opts?: { forceHello?: boolean }) => Promise<void> | void;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenAgentHubLobby: () => void;
  onOpenLocalSession: (sessionId: string) => void;
  onCloseSettings: () => void;
}): void {
  const handlersRef = useRef(params);
  handlersRef.current = params;
  const pendingDeepLinkRef = useRef<PendingAgentHubDeepLink | null>(null);
  const refreshInFlightRef = useRef<{ scope: string; promise: Promise<void> } | null>(null);
  const lastNotifPermStateRef = useRef<string | null>(null);
  const accountScopeKey = buildAgentHubFcmAccountScope(params.agentHubAccountScope);
  const accountScopeKeyRef = useRef(accountScopeKey);
  accountScopeKeyRef.current = accountScopeKey;
  const observedSessionKey = params.activeSessionKey ?? params.floatingSessionKey;

  const clearPendingDeepLink = () => {
    const pending = pendingDeepLinkRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.settleTimer !== undefined) clearTimeout(pending.settleTimer);
    pendingDeepLinkRef.current = null;
  };

  useLayoutEffect(() => {
    androidWorkBridge()?.setActiveSessionKey?.(observedSessionKey);
  }, [observedSessionKey]);

  useLayoutEffect(() => {
    androidWorkBridge()?.setFloatingSessionKey?.(params.floatingSessionKey);
  }, [params.floatingSessionKey]);

  useEffect(() => {
    if (lastNotifPermStateRef.current === null) {
      lastNotifPermStateRef.current = readNotificationPermissionState();
    }
    const syncAll = (force = false, opts?: { forceAgentHub?: boolean }) => {
      if (params.connectionMode === 'server-hub') void syncAndroidFcmToHub(force);
      else invalidateServerHubFcmSyncState(true);
      void syncAndroidAgentHubFcmIfEnabled(
        params.agentHubFcmEnabled,
        params.agentHubConfigured,
        opts?.forceAgentHub ?? force,
        accountScopeKey,
      );
    };
    syncAll(false);
    const onTokenReady = () => syncAll(false);
    const onPermChange = (evt: Event) => {
      const nextState = (evt as CustomEvent<{ state?: string }>).detail?.state;
      if (!nextState) return;
      const prevState = lastNotifPermStateRef.current;
      lastNotifPermStateRef.current = nextState;
      if (nextState === 'granted') {
        const force = prevState !== 'granted';
        const nativeAgentHubSyncActive =
          params.connectionMode === 'android-standalone' &&
          Boolean(readAndroidFcmBridgeStatus()?.agentHubSyncEnabled);
        syncAll(force, { forceAgentHub: force && !nativeAgentHubSyncActive });
      }
    };
    window.addEventListener('osmat-fcm-token-ready', onTokenReady);
    window.addEventListener('osmat-notif-permission-change', onPermChange);
    return () => {
      window.removeEventListener('osmat-fcm-token-ready', onTokenReady);
      window.removeEventListener('osmat-notif-permission-change', onPermChange);
    };
  }, [params.connectionMode, params.agentHubConfigured, params.agentHubFcmEnabled, accountScopeKey]);

  useEffect(() => {
    const routeSessionKey = (rawKey: string | null | undefined) => {
      const target = parseAndroidDeepLinkSessionKey(rawKey);
      if (!target) return;
      clearPendingDeepLink();
      const h = handlersRef.current;
      h.onCloseSettings();
      if (target.kind === 'agenthub') {
        if (target.runnerId) {
          h.onOpenRemoteSession(target.runnerId, target.hubSessionId);
          return;
        }
        const resolved = resolveRunnerlessRemoteSession(target.hubSessionId, h.agentHubSessions);
        if (h.agentHubHydrated && resolved.status === 'unique') {
          h.onOpenRemoteSession(resolved.session.runnerId, target.hubSessionId);
          return;
        }
        if (resolved.status === 'ambiguous' && h.agentHubHydrated) {
          h.onOpenAgentHubLobby();
          return;
        }
        const currentAccountScopeKey = accountScopeKeyRef.current;
        const timeoutMs = Math.max(0, h.pendingDeepLinkTimeoutMs ?? DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS);
        const baselineSessionKey = h.activeSessionKey ?? h.floatingSessionKey;
        const shouldRefresh = Boolean(h.agentHubHydrated && h.onRefreshSnapshot && resolved.status === 'missing');
        const timer = setTimeout(() => {
          const pending = pendingDeepLinkRef.current;
          if (!pending || pending.hubSessionId !== target.hubSessionId) return;
          if (pending.accountScopeKey !== accountScopeKeyRef.current) {
            clearPendingDeepLink();
            return;
          }
          clearPendingDeepLink();
          handlersRef.current.onOpenAgentHubLobby();
        }, timeoutMs);
        const nextPending: PendingAgentHubDeepLink = {
          hubSessionId: target.hubSessionId,
          accountScopeKey: currentAccountScopeKey,
          baselineSessionKey,
          waitForHydration: !h.agentHubHydrated,
          awaitingRefresh: shouldRefresh,
          refreshed: shouldRefresh,
          timer,
        };
        pendingDeepLinkRef.current = nextPending;
        if (shouldRefresh && h.onRefreshSnapshot) {
          const refreshFn = h.onRefreshSnapshot;
          let refresh = refreshInFlightRef.current;
          if (refresh?.scope !== currentAccountScopeKey) {
            const promise = (async () => {
              try {
                await refreshFn();
              } catch {
                // ignore refresh errors and settle against latest snapshot
              }
            })();
            refresh = { scope: currentAccountScopeKey, promise };
            refreshInFlightRef.current = refresh;
          }
          void refresh.promise.then(() => {
            if (refreshInFlightRef.current === refresh) refreshInFlightRef.current = null;
            if (pendingDeepLinkRef.current !== nextPending) return;
            nextPending.awaitingRefresh = false;
            nextPending.settleTimer = setTimeout(() => {
              if (pendingDeepLinkRef.current !== nextPending) return;
              const latest = handlersRef.current;
              const latestObservedSessionKey = latest.activeSessionKey ?? latest.floatingSessionKey;
              if (
                nextPending.accountScopeKey !== accountScopeKeyRef.current ||
                latestObservedSessionKey !== nextPending.baselineSessionKey
              ) {
                clearPendingDeepLink();
                return;
              }
              const postRefresh = resolveRunnerlessRemoteSession(nextPending.hubSessionId, latest.agentHubSessions);
              clearPendingDeepLink();
              if (latest.agentHubHydrated && postRefresh.status === 'unique') {
                latest.onOpenRemoteSession(postRefresh.session.runnerId, nextPending.hubSessionId);
              } else {
                latest.onOpenAgentHubLobby();
              }
            }, 0);
          });
        }
      } else {
        h.onOpenLocalSession(target.sessionId);
      }
    };
    routeSessionKey(consumePendingAndroidDeepLinkSession());
    const onOpenSession = (evt: Event) => {
      consumePendingAndroidDeepLinkSession();
      routeSessionKey((evt as CustomEvent<{ sessionKey?: string }>).detail?.sessionKey);
    };
    window.addEventListener('osmat-open-session', onOpenSession);
    return () => {
      window.removeEventListener('osmat-open-session', onOpenSession);
      clearPendingDeepLink();
    };
  }, []);

  useEffect(() => {
    const pending = pendingDeepLinkRef.current;
    if (!pending) return;
    if (pending.accountScopeKey !== accountScopeKey || observedSessionKey !== pending.baselineSessionKey) {
      clearPendingDeepLink();
      return;
    }
    const resolved = resolveRunnerlessRemoteSession(pending.hubSessionId, params.agentHubSessions);
    if (params.agentHubHydrated && resolved.status === 'unique') {
      clearPendingDeepLink();
      handlersRef.current.onOpenRemoteSession(resolved.session.runnerId, pending.hubSessionId);
      return;
    }
    if (
      (!pending.awaitingRefresh && pending.refreshed) ||
      (params.agentHubHydrated && (pending.waitForHydration || resolved.status === 'ambiguous'))
    ) {
      clearPendingDeepLink();
      handlersRef.current.onOpenAgentHubLobby();
    }
  }, [params.agentHubSessions, params.agentHubHydrated, accountScopeKey, observedSessionKey]);
}
