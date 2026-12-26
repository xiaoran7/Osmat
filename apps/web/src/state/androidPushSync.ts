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
import type { ConnectionRuntimeMode } from '../types/product';
import { androidWorkBridge } from './notificationsBridge';
import { readNotificationPermissionState } from './uiPreferences';
import { getActiveConnectionInfo } from './productApiClient';
import {
  readAndroidFcmBridgeStatus,
  registerFcmDeviceToken,
  requestAndroidFcmTokenRefresh,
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
let hubSyncInFlight: Promise<boolean> | null = null;
let hubSyncInFlightKey = '';
let hubSyncSeq = 0;
let lastAutoSyncedAgentHubKey = '';
let agentHubSyncInFlight: Promise<boolean> | null = null;
let agentHubSyncInFlightKey = '';
let agentHubSyncSeq = 0;

export function resetAndroidPushSyncCacheForTest(): void {
  lastAutoSyncedHubKey = '';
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
  if (conn.mode !== 'server-hub') return false;
  const androidFcm = readAndroidFcmBridgeStatus();
  if (!androidFcm?.hasToken || !androidFcm.token) {
    if (androidFcm?.configured) requestAndroidFcmTokenRefresh();
    return false;
  }
  const syncKey = `${conn.hubOrigin || ''}|${androidFcm.token}`;
  if (!force && syncKey === lastAutoSyncedHubKey) return true;
  if (!force && hubSyncInFlight && hubSyncInFlightKey === syncKey) return hubSyncInFlight;
  const seq = ++hubSyncSeq;
  hubSyncInFlightKey = syncKey;
  hubSyncInFlight = (async () => {
    try {
      const res = await registerFcmDeviceToken({
        token: androidFcm.token,
        deviceName: androidFcm.deviceName,
        platform: 'android',
        appVersion: androidFcm.appVersion,
      });
      if (res.ok && seq === hubSyncSeq) lastAutoSyncedHubKey = syncKey;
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
  baselineSessionKey: string;
  waitForHydration: boolean;
  timer: ReturnType<typeof setTimeout>;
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
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenAgentHubLobby: () => void;
  onOpenLocalSession: (sessionId: string) => void;
  onCloseSettings: () => void;
}): void {
  const handlersRef = useRef(params);
  handlersRef.current = params;
  const pendingDeepLinkRef = useRef<PendingAgentHubDeepLink | null>(null);
  const lastNotifPermStateRef = useRef<string | null>(null);
  const accountScopeKey = buildAgentHubFcmAccountScope(params.agentHubAccountScope);
  const observedSessionKey = params.activeSessionKey ?? params.floatingSessionKey;

  const clearPendingDeepLink = () => {
    const pending = pendingDeepLinkRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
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
    const syncAll = (force = false) => {
      if (params.connectionMode === 'server-hub') void syncAndroidFcmToHub(force);
      void syncAndroidAgentHubFcmIfEnabled(
        params.agentHubFcmEnabled,
        params.agentHubConfigured,
        force,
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
        syncAll(prevState !== 'granted');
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
        const rid = target.runnerId || h.agentHubSessions.find((s) => s.hubSessionId === target.hubSessionId)?.runnerId || '';
        if (rid) {
          h.onOpenRemoteSession(rid, target.hubSessionId);
          return;
        }
        const timeoutMs = Math.max(0, h.pendingDeepLinkTimeoutMs ?? DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS);
        const baselineSessionKey = h.activeSessionKey ?? h.floatingSessionKey;
        const timer = setTimeout(() => {
          if (pendingDeepLinkRef.current?.hubSessionId !== target.hubSessionId) return;
          pendingDeepLinkRef.current = null;
          handlersRef.current.onOpenAgentHubLobby();
        }, timeoutMs);
        pendingDeepLinkRef.current = {
          hubSessionId: target.hubSessionId,
          baselineSessionKey,
          waitForHydration: !h.agentHubHydrated,
          timer,
        };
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
    if (observedSessionKey && observedSessionKey !== pending.baselineSessionKey) {
      clearPendingDeepLink();
    }
  }, [observedSessionKey]);

  useEffect(() => {
    const pending = pendingDeepLinkRef.current;
    if (!pending) return;
    const match = params.agentHubSessions.find((s) => s.hubSessionId === pending.hubSessionId && Boolean(s.runnerId));
    if (match) {
      clearPendingDeepLink();
      handlersRef.current.onOpenRemoteSession(match.runnerId, pending.hubSessionId);
      return;
    }
    if (pending.waitForHydration && params.agentHubHydrated) {
      clearPendingDeepLink();
      handlersRef.current.onOpenAgentHubLobby();
    }
  }, [params.agentHubSessions, params.agentHubHydrated]);
}
