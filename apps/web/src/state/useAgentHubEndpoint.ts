import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { getStoredGatewayBaseUrl } from './productApiClient';
import { readCachedAgentHubSnapshot, writeCachedAgentHubSnapshot, type CachedAgentHubSnapshot } from './agentHubFsm';

type Endpoint = NonNullable<CachedAgentHubSnapshot['endpoint']>;

export function changedEndpoint(previous: Endpoint, next: Endpoint) {
  return previous.hub !== next.hub ||
    (previous.account !== undefined && next.account !== undefined && previous.account !== next.account);
}

export interface AgentHubEndpointSettings {
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
  agentHubAuthFingerprint?: string;
}

export function computeAgentHubEndpoint(settings: AgentHubEndpointSettings): Endpoint {
  const hub = computeDeterministicPrefixHash((settings.gatewayBaseUrl ?? getStoredGatewayBaseUrl()).trim());
  const authIdentity = settings.agentHubAuthFingerprint || settings.agentHubTokenMasked || '';
  const account = settings.agentHubBaseUrl === undefined && settings.hasAgentHubAuth === undefined
    ? undefined
    : computeDeterministicPrefixHash(JSON.stringify([
        settings.agentHubBaseUrl?.trim().replace(/\/+$/, ''), !!settings.hasAgentHubAuth, authIdentity,
      ]));
  return { hub, account };
}

export function useAgentHubEndpoint(settings: AgentHubEndpointSettings) {
  const { hub, account } = computeAgentHubEndpoint(settings);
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
  useLayoutEffect(() => {
    previous.current = { hub, account: changed ? account : account ?? previous.current.account, revision };
  }, [hub, account, changed, revision]);
  const writeCache = useCallback((snapshot: CachedAgentHubSnapshot) => {
    const { hub, account } = previous.current;
    writeCachedAgentHubSnapshot({ ...snapshot, endpoint: { hub, account } });
  }, []);
  return { initial, endpointKey: String(revision), writeCache };
}
