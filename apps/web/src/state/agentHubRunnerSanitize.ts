/**
 * Pure runner cold-cache sanitization and online-runner selection helpers.
 * Extracted from `agentHubDiff.ts` / `useAgentHubStore.ts` to keep state modules under 800 lines.
 * Author: Tanner
 */
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo } from '../lib/agenthubRemoteFold';

export const COLD_CACHE_LIVE_BADGE_TTL_MS = 60_000;

export function clearCachedDiscoveryStatus(candidates: RemoteDiscoveryCandidate[] = []): RemoteDiscoveryCandidate[] {
  return candidates.map((candidate) => ({ ...candidate, executionState: undefined, desktopActive: undefined }));
}

export function sanitizeColdCachedRunners(
  cachedAt: number | undefined,
  runners: RemoteRunnerInfo[] | undefined,
  nowMs = Date.now(),
): RemoteRunnerInfo[] {
  if (!runners) return [];
  if (cachedAt && nowMs - cachedAt <= COLD_CACHE_LIVE_BADGE_TTL_MS) return runners;
  return runners.map((runner) => ({
    ...runner,
    online: false,
    controlConnected: false,
    hasFullDiscovery: false,
    candidates: clearCachedDiscoveryStatus(runner.candidates),
  }));
}

export function selectOnlineRunners(
  runners: RemoteRunnerInfo[],
  fromCache: boolean,
  networkOnline: boolean,
): RemoteRunnerInfo[] {
  if (fromCache || !networkOnline) return [];
  return runners.filter((runner) => runner.online);
}
