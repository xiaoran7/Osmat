/**
 * Explicit-navigation native session handoff helper (`agentHubNativeHandoff.ts`).
 * Prevents background `fromCache: true -> false` transitions from stealing focus to a native session.
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { nativeSessionId } from '../lib/conversationList';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export interface ExplicitRemoteSelectionResult {
  changed: boolean;
  nativeId?: string;
}

export function resolveVerifiedLocalRunnerId(
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[],
  verifiedLocalRunnerId: string | null | undefined,
  fromCache: boolean,
): string | undefined {
  if (fromCache || !verifiedLocalRunnerId) return undefined;
  return runners.find(r => r.id === verifiedLocalRunnerId && r.localDirect)?.id;
}

export function applyExplicitRemoteSelection(
  target: ActiveRemoteTarget,
  state: {
    nativeIds: ReadonlySet<string>;
    runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
    sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId' | 'agent'>[];
    fromCache: boolean;
    verifiedLocalRunnerId: string | null;
    activeTargetRef?: { current: ActiveRemoteTarget | null };
    onSelectNative?: (sessionId: string) => void;
    setActiveTarget: (updater: (prev: ActiveRemoteTarget | null) => ActiveRemoteTarget | null) => void;
  },
): ExplicitRemoteSelectionResult {
  const localId = resolveVerifiedLocalRunnerId(state.runners, state.verifiedLocalRunnerId, state.fromCache);
  const match = state.sessions.find(s => s.runnerId === target.runnerId && s.hubSessionId === target.hubSessionId);
  const nativeId = localId ? nativeSessionId(state.nativeIds, localId, match) : undefined;
  if (nativeId && state.onSelectNative) {
    if (state.activeTargetRef) state.activeTargetRef.current = null;
    state.setActiveTarget(prev => (prev === null ? prev : null));
    state.onSelectNative(nativeId);
    return { changed: true, nativeId };
  }
  const sameAsRef =
    state.activeTargetRef !== undefined &&
    state.activeTargetRef.current?.runnerId === target.runnerId &&
    state.activeTargetRef.current.hubSessionId === target.hubSessionId;
  if (sameAsRef) {
    return { changed: false };
  }
  let changed = state.activeTargetRef !== undefined;
  if (state.activeTargetRef) state.activeTargetRef.current = target;
  state.setActiveTarget(prev => {
    const same = prev?.runnerId === target.runnerId && prev.hubSessionId === target.hubSessionId;
    if (!same) changed = true;
    return same ? prev : target;
  });
  return { changed };
}
