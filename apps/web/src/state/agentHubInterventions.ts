/**
 * Composite intervention key and snapshot reconciliation helpers for AgentHub remote queues.
 * Author: Tanner
 */
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';

export function interventionKey(runnerId: string, hubSessionId: string, id: string): string {
  return `${runnerId}::${hubSessionId}::${id}`;
}

export function deleteScopedIntervention<T extends { runnerId: string; hubSessionId: string }>(
  prev: Record<string, T>,
  runnerId: string,
  hubSessionId: string,
  bareId: string,
  getBareId: (item: T) => string,
): Record<string, T> {
  if (runnerId && hubSessionId) {
    const key = interventionKey(runnerId, hubSessionId, bareId);
    if (!(key in prev)) return prev;
    const copy = { ...prev };
    delete copy[key];
    return copy;
  }
  const matches = Object.entries(prev).filter(
    ([, item]) =>
      (!runnerId || item.runnerId === runnerId) &&
      (!hubSessionId || item.hubSessionId === hubSessionId) &&
      getBareId(item) === bareId,
  );
  if (matches.length !== 1) return prev;
  const copy = { ...prev };
  delete copy[matches[0]![0]];
  return copy;
}

export function reconcileSnapshotInterventions<T extends { runnerId: string; hostGeneration?: string }>(
  prev: Record<string, T>,
  prevRunners: ReadonlyArray<RemoteRunnerInfo>,
  incomingRunners: ReadonlyArray<RemoteRunnerInfo>,
  nextRunners: ReadonlyArray<RemoteRunnerInfo>,
  opts: { snapshotStale: boolean; gatewayPartial: boolean },
  extractEntries: (runner: RemoteRunnerInfo) => Array<[string, T]>,
): Record<string, T> {
  const prevById = new Map(prevRunners.map((r) => [r.id, r]));
  const rawById = new Map(incomingRunners.map((r) => [r.id, r]));
  const nextById = new Map(nextRunners.map((r) => [r.id, r]));
  const authoritative = new Set<string>();
  const clearRunner = new Set<string>();
  for (const runner of nextRunners) {
    const prevR = prevById.get(runner.id);
    const rawR = rawById.get(runner.id);
    const genChanged = Boolean(prevR?.hostGeneration && runner.hostGeneration && prevR.hostGeneration !== runner.hostGeneration);
    if (genChanged || (!opts.gatewayPartial && !runner.online)) clearRunner.add(runner.id);
    else if (!opts.snapshotStale && !opts.gatewayPartial && rawR?.hasFullDiscovery) authoritative.add(runner.id);
  }
  const next: Record<string, T> = {};
  for (const [key, item] of Object.entries(prev)) {
    const nextR = nextById.get(item.runnerId);
    if (!nextR && !opts.gatewayPartial) continue;
    if (clearRunner.has(item.runnerId) || authoritative.has(item.runnerId)) continue;
    if (item.hostGeneration && nextR?.hostGeneration && item.hostGeneration !== nextR.hostGeneration) continue;
    next[key] = item;
  }
  for (const runner of nextRunners) {
    if (!runner.online && !opts.gatewayPartial) continue;
    for (const [key, entry] of extractEntries(runner)) {
      if (authoritative.has(runner.id) || !(key in next)) next[key] = entry;
    }
  }
  return next;
}
