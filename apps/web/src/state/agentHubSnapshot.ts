import { fetchRemoteSessionsSnapshot, retainMissingSessions, type RemoteSessionsSnapshot } from '../lib/agenthubRemoteClient';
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

export function selectRunnersNeedingHello(
  runners: readonly RemoteSessionsSnapshot['runners'][number][],
  opts: { pending: boolean; forceHello: boolean; isStale: (runnerId: string) => boolean },
): string[] {
  return runners
    .filter((r) => {
      if (!r.online || (opts.pending && !r.localDirect)) return false;
      if (opts.forceHello || !r.hasFullDiscovery || !r.models) return true;
      return opts.isStale(r.id);
    })
    .map((r) => r.id);
}

export async function readSessionSnapshots(
  signal: AbortSignal,
  localFirst: boolean,
  current: () => SessionList,
  apply: (snapshot: Snapshot) => void,
) {
  // The Hub may be an older version that ignores the local query. Only a marked
  // local response can be applied early, and it must never replace a completed read.
  let finished = false;
  const local = localFirst ? fetchRemoteSessionsSnapshot(undefined, true, signal).then(snap => {
    if (signal.aborted || finished || snap.gateway?.state !== 'pending') return;
    apply({ ...snap, ...retainMissingSessions(snap, current(), 'pending') });
    return snap;
  }, () => undefined) : undefined;
  const response = await fetchRemoteSessionsSnapshot(undefined, false, signal).catch((err): Snapshot => ({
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
    apply({ ...response, ...offline, gateway });
    return;
  }
  finished = true;
  apply(response.gateway ? { ...response, ...retainMissingSessions(response, current(), response.gateway.state) } : response);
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
    ) {
      active?.abort();
      const request = new AbortController();
      active = request;
      const epoch = getEpoch();
      const isCurrent = () => !request.signal.aborted && getEpoch() === epoch;
      try {
        await readSessionSnapshots(request.signal, localFirst, current, (snap) => {
          if (isCurrent()) apply(snap);
        });
      } finally {
        if (active === request) active = null;
        if (isCurrent()) onDone?.();
      }
    },
  };
}

