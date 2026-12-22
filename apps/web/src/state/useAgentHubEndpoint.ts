import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { usePlatformGateway } from '../lib/platformGateway';
import { getStoredGatewayBaseUrl } from './productApiClient';
import { readCachedAgentHubSnapshot, writeCachedAgentHubSnapshot, type CachedAgentHubSnapshot } from './agentHubFsm';
import { resolveDraftScope } from './useSharedDraft';

type Endpoint = NonNullable<CachedAgentHubSnapshot['endpoint']>;

export function changedEndpoint(previous: Endpoint, next: Endpoint) {
  return previous.hub !== next.hub ||
    (previous.account !== undefined && next.account !== undefined && previous.account !== next.account);
}

export function useAgentHubEndpoint(settings: {
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
}) {
  const platformCtx = usePlatformGateway();
  const platformUserId = platformCtx.account?.user.user_id;
  const workspaceOwnerId = platformCtx.account?.workspace?.workspace_owner_id;
  const hub = computeDeterministicPrefixHash((settings.gatewayBaseUrl ?? getStoredGatewayBaseUrl()).trim());
  const account = settings.agentHubBaseUrl === undefined && settings.hasAgentHubAuth === undefined && !platformUserId
    ? undefined
    : computeDeterministicPrefixHash(JSON.stringify([
        settings.agentHubBaseUrl?.trim().replace(/\/+$/, ''),
        !!settings.hasAgentHubAuth,
        settings.agentHubTokenMasked ?? '',
        platformUserId ?? '',
        workspaceOwnerId ?? '',
      ]));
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
  const draftScope = useMemo(
    () => resolveDraftScope({
      gatewayBaseUrl: settings.gatewayBaseUrl,
      agentHubBaseUrl: settings.agentHubBaseUrl,
      hasAgentHubAuth: settings.hasAgentHubAuth,
      agentHubTokenMasked: settings.agentHubTokenMasked,
      platformUserId,
      workspaceOwnerId,
    }),
    [settings.gatewayBaseUrl, settings.agentHubBaseUrl, settings.hasAgentHubAuth, settings.agentHubTokenMasked, platformUserId, workspaceOwnerId],
  );
  const writeCache = useCallback((snapshot: CachedAgentHubSnapshot) => {
    const { hub, account } = previous.current;
    writeCachedAgentHubSnapshot({ ...snapshot, endpoint: { hub, account } });
  }, []);
  return { initial, endpointKey: String(revision), draftScope, writeCache };
}
