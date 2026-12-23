/**
 * Explicit-navigation native session handoff helper (`agentHubNativeHandoff.ts`).
 * Prevents background `fromCache: true -> false` transitions from stealing focus to a native session.
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { nativeSessionId } from '../lib/conversationList';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export function applyExplicitRemoteSelection(
  target: ActiveRemoteTarget,
  state: {
    nativeIds: ReadonlySet<string>;
    runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
    sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId' | 'agent'>[];
    fromCache: boolean;
    onSelectNative?: (sessionId: string) => void;
    setActiveTarget: (updater: (prev: ActiveRemoteTarget | null) => ActiveRemoteTarget | null) => void;
  },
): string | undefined {
  const localId = state.fromCache ? undefined : state.runners.find(r => r.localDirect)?.id;
  const match = state.sessions.find(s => s.runnerId === target.runnerId && s.hubSessionId === target.hubSessionId);
  const nativeId = localId ? nativeSessionId(state.nativeIds, localId, match) : undefined;
  if (nativeId && state.onSelectNative) {
    state.setActiveTarget(prev => (prev === null ? prev : null));
    state.onSelectNative(nativeId);
    return nativeId;
  }
  state.setActiveTarget(prev =>
    prev?.runnerId === target.runnerId && prev.hubSessionId === target.hubSessionId ? prev : target);
  return undefined;
}
