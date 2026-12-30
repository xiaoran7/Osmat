import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { clearAgentHubInsightsCache } from '../lib/agenthubInsightsCache';
import { usePlatformGateway } from '../lib/platformGateway';
import { resolvePlatformTenantScope } from '../lib/platformAccountScope';
import { getStoredGatewayBaseUrl } from './productApiClient';
import { subscribeGatewayBaseStorage } from './productGatewaySwitch';
import {
  clearApprovalCommandAttempts,
  clearQuestionCommandAttempts,
  readCachedAgentHubSnapshot,
  writeCachedAgentHubSnapshot,
  type CachedAgentHubSnapshot,
} from './agentHubFsm';
import { clearCachedRemoteSessionEvents } from './agentHubPreload';
import { disconnectArchiveSync } from './archivedSessionsStore';
import { clearAllQuestionDrafts } from './questionDraftStore';
import { clearMessageTranslations } from './messageTranslationStore';
import { setRemotePreferenceScope } from './remoteSessionPreferences';
import { normalizeDraftEndpoint, resetDraftEndpointCapabilities, type DraftScopeIdentity } from './useSharedDraft';

type Endpoint = NonNullable<CachedAgentHubSnapshot['endpoint']>;

export interface AgentHubEndpointSettings {
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
  agentHubAuthFingerprint?: string;
}

export interface AgentHubTenantScope {
  enabled: boolean;
  userId?: string;
  workspaceOwnerId?: string;
}

export function changedEndpoint(previous: Endpoint, next: Endpoint) {
  return previous.hub !== next.hub || (previous.account ?? null) !== (next.account ?? null);
}

export function isSameDraftScope(a: DraftScopeIdentity, b: DraftScopeIdentity): boolean {
  return normalizeDraftEndpoint(a.endpoint) === normalizeDraftEndpoint(b.endpoint)
    && (a.account ?? '').trim() === (b.account ?? '').trim();
}

function computeGatewayHubHash(rawGateway?: string): string {
  return computeDeterministicPrefixHash(normalizeDraftEndpoint(rawGateway?.trim() || ''));
}

function isInitialCacheStale(cachedEndpoint: Endpoint | undefined, current: Endpoint): boolean {
  if (!cachedEndpoint) return false;
  if (cachedEndpoint.hub !== current.hub) return true;
  if (current.account === undefined) return false;
  return changedEndpoint(cachedEndpoint, current);
}

function changedEndpointForHydration(
  previous: Endpoint & { hydrated: boolean },
  next: Endpoint,
): boolean {
  if (previous.hub !== next.hub) return true;
  if (!previous.hydrated && (next.account === undefined || previous.account === undefined)) return false;
  return changedEndpoint(previous, next);
}

export function computeAgentHubAccountIdentity(
  settings: AgentHubEndpointSettings,
  tenant?: AgentHubTenantScope,
): string | undefined {
  const hasTenantIdentity = Boolean(tenant?.enabled && (tenant.userId?.trim() || tenant.workspaceOwnerId?.trim()));
  if (settings.agentHubBaseUrl === undefined && settings.hasAgentHubAuth === undefined && !hasTenantIdentity) {
    return undefined;
  }
  const authIdentity = settings.agentHubAuthFingerprint || settings.agentHubTokenMasked || '';
  const parts: unknown[] = [
    normalizeDraftEndpoint(settings.agentHubBaseUrl),
    !!settings.hasAgentHubAuth,
    authIdentity,
  ];
  if (tenant?.enabled) {
    parts.push(tenant.userId ?? '', tenant.workspaceOwnerId ?? '');
  }
  return computeDeterministicPrefixHash(JSON.stringify(parts));
}

export function computeAgentHubEndpoint(
  settings: AgentHubEndpointSettings,
  tenant?: AgentHubTenantScope,
): Endpoint {
  const rawGateway = settings.gatewayBaseUrl?.trim() || getStoredGatewayBaseUrl();
  const hub = computeDeterministicPrefixHash(normalizeDraftEndpoint(rawGateway));
  const account = computeAgentHubAccountIdentity(settings, tenant);
  return { hub, account };
}

export function computeRemoteEndpointScope(
  settings: AgentHubEndpointSettings,
  tenant?: AgentHubTenantScope,
  accountOverride?: string,
): DraftScopeIdentity {
  const fallbackOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : '';
  const rawEndpoint = settings.agentHubBaseUrl?.trim()
    || settings.gatewayBaseUrl?.trim()
    || getStoredGatewayBaseUrl()
    || fallbackOrigin;
  const endpoint = normalizeDraftEndpoint(rawEndpoint);
  const account = accountOverride ?? computeAgentHubAccountIdentity(settings, tenant);
  const explicitAccount = Boolean((tenant?.enabled && tenant.userId?.trim()) || settings.hasAgentHubAuth);
  return { endpoint, account, explicitAccount };
}

export function useAgentHubEndpoint(settings: AgentHubEndpointSettings, onEndpointChange?: () => void) {
  const gateway = usePlatformGateway();
  const liveStoredGateway = getStoredGatewayBaseUrl();
  const [storageOverride, setStorageOverride] = useState<{ propValue: string | undefined; value: string } | null>(null);
  useEffect(() => subscribeGatewayBaseStorage((nextGateway) => {
    setStorageOverride({ propValue: settings.gatewayBaseUrl, value: nextGateway });
  }), [settings.gatewayBaseUrl]);
  const effectiveGatewayBaseUrl =
    storageOverride
      && storageOverride.propValue === settings.gatewayBaseUrl
      && storageOverride.value === liveStoredGateway
      ? storageOverride.value
      : (settings.gatewayBaseUrl?.trim() || liveStoredGateway);
  const effectiveSettings = effectiveGatewayBaseUrl === settings.gatewayBaseUrl
    ? settings
    : { ...settings, gatewayBaseUrl: effectiveGatewayBaseUrl };
  const tenant: AgentHubTenantScope = {
    enabled: gateway.enabled,
    userId: gateway.account?.user.user_id,
    workspaceOwnerId: gateway.account?.workspace?.workspace_owner_id,
  };
  const { hub, account } = computeAgentHubEndpoint(effectiveSettings, tenant);
  const [initial] = useState(() => {
    const cache = readCachedAgentHubSnapshot();
    const changed = isInitialCacheStale(cache?.endpoint, { hub, account });
    return { cache: changed ? null : cache, changed };
  });
  // The first bootstrap identifies the current connection. Only a known identity change
  // invalidates the stream, pending requests, and the active conversation.
  const previous = useRef({
    hub,
    account: account ?? initial.cache?.endpoint?.account,
    hydrated: account !== undefined,
    revision: 0,
  });
  const changed = changedEndpointForHydration(previous.current, { hub, account });
  const revision = previous.current.revision + Number(changed);
  const stableAccount = changed ? account : account ?? previous.current.account;
  const draftScope = useMemo(
    () => computeRemoteEndpointScope(effectiveSettings, tenant, stableAccount),
    [
      effectiveSettings.agentHubBaseUrl,
      effectiveSettings.gatewayBaseUrl,
      effectiveSettings.hasAgentHubAuth,
      tenant.enabled,
      tenant.userId,
      tenant.workspaceOwnerId,
      stableAccount,
    ],
  );
  const onEndpointChangeRef = useRef(onEndpointChange);
  onEndpointChangeRef.current = onEndpointChange;
  useLayoutEffect(() => {
    const prevRevision = previous.current.revision;
    previous.current = {
      hub,
      account: stableAccount,
      hydrated: changed ? account !== undefined : previous.current.hydrated || account !== undefined,
      revision,
    };
    setRemotePreferenceScope(draftScope);
    if (revision !== prevRevision) onEndpointChangeRef.current?.();
  }, [hub, account, stableAccount, changed, revision, draftScope]);
  const cacheContextRef = useRef({ revision, stableAccount, liveStoredGateway });
  if (cacheContextRef.current.revision !== revision) {
    cacheContextRef.current = { revision, stableAccount, liveStoredGateway };
  } else {
    cacheContextRef.current.stableAccount = stableAccount;
    cacheContextRef.current.liveStoredGateway = liveStoredGateway;
  }
  const cacheContext = cacheContextRef.current;
  const writeCache = useCallback((snapshot: CachedAgentHubSnapshot) => {
    const currentStoredGateway = getStoredGatewayBaseUrl();
    const { stableAccount: accountForCache, liveStoredGateway: storedGatewayAtRender } = cacheContext;
    if ((currentStoredGateway || storedGatewayAtRender) && hub !== computeGatewayHubHash(currentStoredGateway)) return;
    writeCachedAgentHubSnapshot({ ...snapshot, endpoint: { hub, account: accountForCache } });
  }, [hub, revision]);
  const platformTenantScope = gateway.enabled ? resolvePlatformTenantScope(gateway.account) : '';
  return { initial, endpointKey: String(revision), draftScope, writeCache, platformTenantScope };
}

export function resetRemoteConnectionCaches(options?: { preserveInsightsScope?: string }): void {
  disconnectArchiveSync();
  resetDraftEndpointCapabilities();
  clearCachedRemoteSessionEvents();
  clearAgentHubInsightsCache(
    options?.preserveInsightsScope !== undefined ? { exceptScope: options.preserveInsightsScope } : undefined,
  );
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
  clearAllQuestionDrafts();
  clearMessageTranslations();
}
