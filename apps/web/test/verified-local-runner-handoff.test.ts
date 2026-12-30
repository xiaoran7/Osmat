/**
 * Behavioral regression tests for verified-local-runner gating in native handoff
 * (`applyExplicitRemoteSelection`, `resolveVerifiedLocalRunnerId`) and preloader filtering.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { nativeSessionId } from '../src/lib/conversationList';
import { sortSidebarRunners } from '../src/lib/sidebarRowStability';
import { applyExplicitRemoteSelection, resolveVerifiedLocalRunnerId } from '../src/state/agentHubNativeHandoff';
import type { ActiveRemoteTarget } from '../src/state/useAgentHubActions';

function makeRunner(id: string, localDirect: boolean): RemoteRunnerInfo {
  return {
    id,
    deviceName: id,
    online: true,
    localDirect,
    sessionCount: 1,
  };
}

function makeSession(runnerId: string, hubSessionId: string, nativeId: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    providerSessionId: `osmat_${nativeId}`,
    agent: 'osmat',
    title: hubSessionId,
    online: true,
  };
}

describe('resolveVerifiedLocalRunnerId', () => {
  it('returns undefined when fromCache is true or verifiedLocalRunnerId is empty/null', () => {
    const runners = [makeRunner('runner-local', true)];
    expect(resolveVerifiedLocalRunnerId(runners, 'runner-local', true)).toBeUndefined();
    expect(resolveVerifiedLocalRunnerId(runners, null, false)).toBeUndefined();
    expect(resolveVerifiedLocalRunnerId(runners, undefined, false)).toBeUndefined();
    expect(resolveVerifiedLocalRunnerId(runners, '', false)).toBeUndefined();
  });

  it('returns undefined when verifiedLocalRunnerId mismatches or runner downgraded to gateway-only', () => {
    expect(resolveVerifiedLocalRunnerId([makeRunner('runner-a', true)], 'runner-b', false)).toBeUndefined();
    expect(resolveVerifiedLocalRunnerId([makeRunner('runner-a', false)], 'runner-a', false)).toBeUndefined();
  });

  it('returns only the verified localDirect runner when multiple localDirect runners exist', () => {
    const runners = [makeRunner('runner-unverified', true), makeRunner('runner-verified', true)];
    expect(resolveVerifiedLocalRunnerId(runners, 'runner-verified', false)).toBe('runner-verified');
  });
});

describe('applyExplicitRemoteSelection verifiedLocalRunnerId guard', () => {
  it('opens the remote session instead of hijacking to native when verifiedLocalRunnerId is null', () => {
    const runners = [makeRunner('runner-unverified', true)];
    const sessions = [makeSession('runner-unverified', 'hub-1', 'native-1')];
    const nativeIds = new Set(['native-1']);
    const onSelectNative = vi.fn();
    let activeTarget: ActiveRemoteTarget | null = null;
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: null };

    // Sidebar strips localDirect for unverified runners and renders them as remote.
    expect(sortSidebarRunners(runners, null)[0]?.localDirect).toBe(false);

    const result = applyExplicitRemoteSelection(
      { runnerId: 'runner-unverified', hubSessionId: 'hub-1' },
      {
        nativeIds,
        runners,
        sessions,
        fromCache: false,
        verifiedLocalRunnerId: null,
        activeTargetRef,
        onSelectNative,
        setActiveTarget: (updater) => {
          activeTarget = updater(activeTarget);
        },
      },
    );

    expect(result).toEqual({ changed: true });
    expect(onSelectNative).not.toHaveBeenCalled();
    expect(activeTarget).toEqual({ runnerId: 'runner-unverified', hubSessionId: 'hub-1' });
    expect(activeTargetRef.current).toEqual({ runnerId: 'runner-unverified', hubSessionId: 'hub-1' });

    // Preloader filtering using resolveVerifiedLocalRunnerId does not skip unverified remote mirrors.
    const localId = resolveVerifiedLocalRunnerId(runners, null, false);
    expect(sessions.filter((item) => !nativeSessionId(nativeIds, localId, item))).toHaveLength(1);
  });

  it('hands off only the verified runner when another runner also claims localDirect', () => {
    const runners = [makeRunner('runner-unverified', true), makeRunner('runner-verified', true)];
    const sessions = [
      makeSession('runner-unverified', 'hub-remote', 'native-1'),
      makeSession('runner-verified', 'hub-local', 'native-1'),
    ];
    const nativeIds = new Set(['native-1']);
    const onSelectNative = vi.fn();
    let activeTarget: ActiveRemoteTarget | null = null;
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: null };

    const unverifiedResult = applyExplicitRemoteSelection(
      { runnerId: 'runner-unverified', hubSessionId: 'hub-remote' },
      {
        nativeIds,
        runners,
        sessions,
        fromCache: false,
        verifiedLocalRunnerId: 'runner-verified',
        activeTargetRef,
        onSelectNative,
        setActiveTarget: (updater) => {
          activeTarget = updater(activeTarget);
        },
      },
    );
    expect(unverifiedResult).toEqual({ changed: true });
    expect(onSelectNative).not.toHaveBeenCalled();
    expect(activeTarget).toEqual({ runnerId: 'runner-unverified', hubSessionId: 'hub-remote' });

    const verifiedResult = applyExplicitRemoteSelection(
      { runnerId: 'runner-verified', hubSessionId: 'hub-local' },
      {
        nativeIds,
        runners,
        sessions,
        fromCache: false,
        verifiedLocalRunnerId: 'runner-verified',
        activeTargetRef,
        onSelectNative,
        setActiveTarget: (updater) => {
          activeTarget = updater(activeTarget);
        },
      },
    );
    expect(verifiedResult).toEqual({ changed: true, nativeId: 'native-1' });
    expect(onSelectNative).toHaveBeenCalledTimes(1);
    expect(onSelectNative).toHaveBeenCalledWith('native-1');
    expect(activeTarget).toBeNull();
    expect(activeTargetRef.current).toBeNull();

    // Preloader skips only the verified local mirror and keeps the unverified remote session.
    const localId = resolveVerifiedLocalRunnerId(runners, 'runner-verified', false);
    expect(sessions.filter((item) => !nativeSessionId(nativeIds, localId, item)).map((s) => s.hubSessionId)).toEqual([
      'hub-remote',
    ]);
  });

  it('does not hand off when the verified runner downgraded to localDirect: false or while fromCache is true', () => {
    const downgradedRunners = [makeRunner('runner-verified', false)];
    const verifiedRunners = [makeRunner('runner-verified', true)];
    const sessions = [makeSession('runner-verified', 'hub-1', 'native-1')];
    const nativeIds = new Set(['native-1']);
    const onSelectNative = vi.fn();

    let downgradedTarget: ActiveRemoteTarget | null = null;
    const downgradedResult = applyExplicitRemoteSelection(
      { runnerId: 'runner-verified', hubSessionId: 'hub-1' },
      {
        nativeIds,
        runners: downgradedRunners,
        sessions,
        fromCache: false,
        verifiedLocalRunnerId: 'runner-verified',
        onSelectNative,
        setActiveTarget: (updater) => {
          downgradedTarget = updater(downgradedTarget);
        },
      },
    );
    expect(downgradedResult).toEqual({ changed: true });
    expect(downgradedTarget).toEqual({ runnerId: 'runner-verified', hubSessionId: 'hub-1' });
    expect(onSelectNative).not.toHaveBeenCalled();

    let cachedTarget: ActiveRemoteTarget | null = null;
    const cachedResult = applyExplicitRemoteSelection(
      { runnerId: 'runner-verified', hubSessionId: 'hub-1' },
      {
        nativeIds,
        runners: verifiedRunners,
        sessions,
        fromCache: true,
        verifiedLocalRunnerId: 'runner-verified',
        onSelectNative,
        setActiveTarget: (updater) => {
          cachedTarget = updater(cachedTarget);
        },
      },
    );
    expect(cachedResult).toEqual({ changed: true });
    expect(cachedTarget).toEqual({ runnerId: 'runner-verified', hubSessionId: 'hub-1' });
    expect(onSelectNative).not.toHaveBeenCalled();
  });
});
