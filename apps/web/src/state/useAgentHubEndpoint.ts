import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { usePlatformGateway } from '../lib/platformGateway';
import { getStoredGatewayBaseUrl } from './productApiClient';
import { readCachedAgentHubSnapshot, writeCachedAgentHubSnapshot, type CachedAgentHubSnapshot } from './agentHubFsm';

type Endpoint = NonNullable<CachedAgentHubSnapshot['endpoint']>;

export function changedEndpoint(previous: Endpoint, next: Endpoint) {
  return previous.hub !== next.hub ||
    (previous.account !== undefined && next.account !== undefined && previous.account !== next.account);
}

export function computeAgentHubAccountIdentity(
  settings: {
    agentHubBaseUrl?: string;
    hasAgentHubAuth?: boolean;
    agentHubTokenMasked?: string;
  },
  tenant?: { enabled: boolean; userId?: string; workspaceOwnerId?: string },
): string | undefined {
  if (settings.agentHubBaseUrl === undefined && settings.hasAgentHubAuth === undefined) {
    return undefined;
  }
  const parts: unknown[] = [
    settings.agentHubBaseUrl?.trim().replace(/\/+$/, ''),
    !!settings.hasAgentHubAuth,
    settings.agentHubTokenMasked ?? '',
  ];
  if (tenant?.enabled) {
    parts.push(tenant.userId ?? '', tenant.workspaceOwnerId ?? '');
  }
  return computeDeterministicPrefixHash(JSON.stringify(parts));
}

export function useAgentHubEndpoint(settings: {
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
}) {
  const gateway = usePlatformGateway();
  const hub = computeDeterministicPrefixHash((settings.gatewayBaseUrl ?? getStoredGatewayBaseUrl()).trim());
  const account = computeAgentHubAccountIdentity(settings, {
    enabled: gateway.enabled,
    userId: gateway.account?.user.user_id,
    workspaceOwnerId: gateway.account?.workspace?.workspace_owner_id,
  });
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
