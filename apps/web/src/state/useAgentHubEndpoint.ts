import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { clearAgentHubInsightsCache } from '../lib/agenthubInsightsCache';
import { usePlatformGateway } from '../lib/platformGateway';
import { getStoredGatewayBaseUrl } from './productApiClient';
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
  const tenant: AgentHubTenantScope = {
    enabled: gateway.enabled,
    userId: gateway.account?.user.user_id,
    workspaceOwnerId: gateway.account?.workspace?.workspace_owner_id,
  };
  const { hub, account } = computeAgentHubEndpoint(settings, tenant);
  const [initial] = useState(() => {
    const cache = readCachedAgentHubSnapshot();
    const changed = cache?.endpoint && changedEndpoint(cache.endpoint, { hub, account });
    return { cache: changed ? null : cache, changed };
  });
  // The first bootstrap identifies the current connection. Only a known identity change
  // invalidates the stream, pending requests, and the active conversation.
  const previous = useRef({ hub, account: account ?? initial.cache?.endpoint?.account, revision: 0 });
  const changed = changedEndpoint(previous.current, { hub, account });
  const revision = previous.current.revision + Number(changed);
  const stableAccount = changed ? account : account ?? previous.current.account;
  const draftScope = useMemo(
    () => computeRemoteEndpointScope(settings, tenant, stableAccount),
    [
      settings.agentHubBaseUrl,
      settings.gatewayBaseUrl,
      settings.hasAgentHubAuth,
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
    previous.current = { hub, account: stableAccount, revision };
    setRemotePreferenceScope(draftScope);
    if (revision !== prevRevision) onEndpointChangeRef.current?.();
  }, [hub, stableAccount, revision, draftScope]);
  const writeCache = useCallback((snapshot: CachedAgentHubSnapshot) => {
    writeCachedAgentHubSnapshot({ ...snapshot, endpoint: { hub, account: stableAccount } });
  }, [hub, stableAccount]);
  return { initial, endpointKey: String(revision), draftScope, writeCache };
}

export function resetRemoteConnectionCaches(): void {
  disconnectArchiveSync();
  resetDraftEndpointCapabilities();
  clearCachedRemoteSessionEvents();
  clearAgentHubInsightsCache();
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
  clearAllQuestionDrafts();
}
