import {
  fetchRemoteSessionsSnapshot,
  parseRemoteSessionsSnapshotData,
  retainMissingSessions,
  type RemoteSessionsSnapshot,
} from '../lib/agenthubRemoteClient';
import {
  consumeGatewaySessionsPreload,
  getGatewaySessionsPreloadRateLimit,
  hasMatchingGatewaySessionsPreload,
} from '../lib/gatewayBootPreload';
import { isPlatformGatewayBuild } from '../lib/platformGateway';
import { localPageUrl } from '../utils/externalLinks';
import { isAndroidLoopbackHostRuntime } from './productAndroidBridge';
import { resolveHubApiUrl } from './productApiClient';

type Snapshot = Awaited<ReturnType<typeof fetchRemoteSessionsSnapshot>>;
type SessionList = Pick<RemoteSessionsSnapshot, 'cursor' | 'runners' | 'sessions'>;

export interface VerifiedLocalDeviceProof {
  endpointKey: string;
  id: string | null;
}

export function canReadLocalRunner() {
  return typeof window !== 'undefined' && !isPlatformGatewayBuild() && !isAndroidLoopbackHostRuntime() &&
    Boolean(localPageUrl(new URL(resolveHubApiUrl('/'), window.location.href).href));
}

export function resolveVerifiedLocalDeviceProof(
  endpointKey: string,
  snap: Pick<Snapshot, 'gateway' | 'error' | 'runners'>,
): VerifiedLocalDeviceProof | null {
  if (snap.gateway || snap.error) return null;
  return {
    endpointKey,
    id: canReadLocalRunner() ? snap.runners.find((r) => r.localDirect && r.online)?.id ?? null : null,
  };
}

function applyRetainedSnapshot(
  base: Snapshot,
  retained: ReturnType<typeof retainMissingSessions>,
  gateway = base.gateway,
): Snapshot {
  return {
    ...base,
    runners: retained.runners,
    sessions: retained.sessions,
    cursor: retained.snapshotCursor,
    ...(retained.retainedSessionKeys.size > 0 ? { retainedSessionKeys: retained.retainedSessionKeys } : {}),
    ...(retained.localDirectSessionKeys.size > 0 ? { localDirectSessionKeys: retained.localDirectSessionKeys } : {}),
    ...(gateway ? { gateway } : {}),
  };
}

function buildPreloadRateLimitSnapshot(
  current: SessionList,
  info: { retryAfterMs?: number; errorCode?: string; errorMessage?: string },
): Snapshot {
  const base: Snapshot = {
    configured: true,
    cursor: 0,
    runners: [],
    sessions: [],
    error: info.errorMessage ?? info.errorCode ?? 'HTTP_429',
    gateway: {
      state: 'unavailable',
      status: 429,
      error: info.errorCode ?? 'HTTP_429',
      ...(info.errorMessage ? { message: info.errorMessage } : {}),
      ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
    },
  };
  const offline = retainMissingSessions(base, current, 'unavailable');
  return applyRetainedSnapshot(base, offline);
}

export async function readSessionSnapshots(
  signal: AbortSignal,
  localFirst: boolean,
  current: () => SessionList,
  apply: (snapshot: Snapshot) => void,
  platformTenantScope?: string,
  forceLocalRefresh = false,
) {
  // Adopt a single-flight gateway boot preload once when the verified tenant scope matches.
  if (!localFirst && !forceLocalRefresh && platformTenantScope) {
    if (hasMatchingGatewaySessionsPreload(platformTenantScope)) {
      const preloaded = await consumeGatewaySessionsPreload(platformTenantScope, signal);
      if (signal.aborted) return;
      if (preloaded?.ok && preloaded.data) {
        const parsed = parseRemoteSessionsSnapshotData(preloaded.data);
        apply(parsed.gateway ? applyRetainedSnapshot(parsed, retainMissingSessions(parsed, current(), parsed.gateway.state)) : parsed);
        return;
      }
      if (preloaded && !preloaded.ok && preloaded.status === 429) {
        apply(buildPreloadRateLimitSnapshot(current(), preloaded));
        return;
      }
    }
    const activeRateLimit = getGatewaySessionsPreloadRateLimit(platformTenantScope);
    if (activeRateLimit) {
      apply(buildPreloadRateLimitSnapshot(current(), activeRateLimit));
      return;
    }
  }
  // The Hub may be an older version that ignores the local query. Only a marked
  // local response can be applied early, and it must never replace a completed read.
  let finished = false;
  const local = localFirst ? fetchRemoteSessionsSnapshot(undefined, true, signal, forceLocalRefresh).then(snap => {
    if (signal.aborted || finished || snap.gateway?.state !== 'pending') return;
    apply(applyRetainedSnapshot(snap, retainMissingSessions(snap, current(), 'pending')));
    return snap;
  }, () => undefined) : undefined;
  const response = await fetchRemoteSessionsSnapshot(undefined, false, signal, forceLocalRefresh).catch((err): Snapshot => ({
    configured: true, cursor: 0, runners: [], sessions: [],
    error: err instanceof Error ? err.message : '连接 AgentHub 网关失败',
    gateway: { state: 'unavailable' },
  }));
  if (signal.aborted) return;
  if (response.error) {
    const preview = await local;
    if (signal.aborted) return;
    const offline = retainMissingSessions(preview ?? response, current(), 'unavailable');
    const gateway = response.gateway?.state === 'unavailable' ? response.gateway : { state: 'unavailable' as const };
    apply(applyRetainedSnapshot(response, offline, gateway));
    return;
  }
  finished = true;
  apply(response.gateway ? applyRetainedSnapshot(response, retainMissingSessions(response, current(), response.gateway.state)) : response);
}

export function createSnapshotRequestRunner(getEpoch: () => number) {
  let active: AbortController | null = null;
  return {
    abort() {
      active?.abort();
      active = null;
    },
    async read(
      localFirst: boolean,
      current: () => SessionList,
      apply: (snapshot: Snapshot) => void,
      onDone?: () => void,
      platformTenantScope?: string,
      forceLocalRefresh = false,
    ) {
      active?.abort();
      const request = new AbortController();
      active = request;
      const epoch = getEpoch();
      const isCurrent = () => !request.signal.aborted && getEpoch() === epoch;
      try {
        await readSessionSnapshots(request.signal, localFirst, current, (snap) => {
          if (isCurrent()) apply(snap);
        }, platformTenantScope, forceLocalRefresh);
      } finally {
        if (active === request) active = null;
        if (isCurrent()) onDone?.();
      }
    },
  };
}

