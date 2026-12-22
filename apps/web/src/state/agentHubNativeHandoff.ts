/**
 * Explicit-navigation native session handoff helpers for `useAgentHubStore` (`agentHubNativeHandoff.ts`).
 * Prevents background `fromCache: true -> false` transitions from stealing focus to a native session.
 * Author: Tanner
 */
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { nativeSessionId } from '../lib/conversationList';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export function resolveLocalRunnerId(
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[],
  fromCache: boolean,
): string | undefined {
  return fromCache ? undefined : runners.find(runner => runner.localDirect)?.id;
}

export function resolveNativeHandoffId(params: {
  target: ActiveRemoteTarget;
  nativeIds: ReadonlySet<string>;
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
  sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId' | 'agent'>[];
  fromCache: boolean;
}): string | undefined {
  const localId = resolveLocalRunnerId(params.runners, params.fromCache);
  if (!localId) return undefined;
  const match = params.sessions.find(
    session => session.runnerId === params.target.runnerId && session.hubSessionId === params.target.hubSessionId,
  );
  return nativeSessionId(params.nativeIds, localId, match);
}

export function selectRemoteOrHandoffNative(params: {
  target: ActiveRemoteTarget;
  nativeIds: ReadonlySet<string>;
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
  sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId' | 'agent'>[];
  fromCache: boolean;
  onSelectNative?: (sessionId: string) => void;
  onSelectRemote: (target: ActiveRemoteTarget) => void;
  onClearRemote: () => void;
}): { handedOffToNativeId?: string } {
  const nativeId = resolveNativeHandoffId(params);
  if (nativeId && params.onSelectNative) {
    params.onClearRemote();
    params.onSelectNative(nativeId);
    return { handedOffToNativeId: nativeId };
  }
  params.onSelectRemote(params.target);
  return {};
}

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
): { handedOffToNativeId?: string } {
  return selectRemoteOrHandoffNative({
    target,
    nativeIds: state.nativeIds,
    runners: state.runners,
    sessions: state.sessions,
    fromCache: state.fromCache,
    onSelectNative: state.onSelectNative,
    onClearRemote: () => state.setActiveTarget(prev => (prev === null ? prev : null)),
    onSelectRemote: next =>
      state.setActiveTarget(prev => (prev && prev.runnerId === next.runnerId && prev.hubSessionId === next.hubSessionId ? prev : next)),
  });
}
