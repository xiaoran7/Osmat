/**
 * Pure runner host-generation mapping and generation-fenced session deduplication helpers
 * (`local-runner-session-dedup.ts`).
 * Author: Tanner
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readActivityAtMs(entry: Record<string, unknown> | null | undefined): number {
  if (!entry) return 0;
  const b = asRecord(entry.binding);
  const nested = typeof b?.last_activity_at_ms === 'number' && Number.isFinite(b.last_activity_at_ms)
    ? b.last_activity_at_ms
    : 0;
  const top = typeof entry.last_activity_at_ms === 'number' && Number.isFinite(entry.last_activity_at_ms)
    ? entry.last_activity_at_ms
    : 0;
  return Math.max(nested, top);
}

export function readSessionHostGeneration(entry: Record<string, unknown>): string {
  const binding = asRecord(entry.binding);
  const bindingGen = typeof binding?.host_generation === 'string' ? binding.host_generation.trim() : '';
  if (bindingGen) return bindingGen;
  return typeof entry.host_generation === 'string' ? entry.host_generation.trim() : '';
}

export function isHostGenerationStale(prevHostGen: string, liveHostGen: string): boolean {
  const prevGen = prevHostGen.trim();
  const liveGen = liveHostGen.trim();
  return Boolean(prevGen && liveGen && prevGen !== liveGen);
}

export function buildRunnerHostGenerationMap(
  runners: ReadonlyArray<Record<string, unknown>>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const runner of runners) {
    const primaryId = typeof runner.runner_id === 'string' ? runner.runner_id.trim() : '';
    const fallbackId = typeof runner.id === 'string' ? runner.id.trim() : '';
    const id = primaryId || fallbackId;
    if (!id) continue;
    const topGen = typeof runner.host_generation === 'string' ? runner.host_generation.trim() : '';
    const hello = asRecord(runner.hello);
    const helloGen = typeof hello?.host_generation === 'string' ? hello.host_generation.trim() : '';
    const gen = topGen || helloGen;
    if (gen) map.set(id, gen);
  }
  return map;
}

export function mergeRunnerHostGenerationMap(
  runnerHostGenerations: ReadonlyMap<string, string> | undefined,
  liveRunnerId: string,
  liveHostGeneration: string,
): Map<string, string> {
  const effective = new Map<string, string>();
  if (runnerHostGenerations) {
    for (const [id, gen] of runnerHostGenerations) {
      const cleanId = id.trim();
      const cleanGen = gen.trim();
      if (cleanId && cleanGen) effective.set(cleanId, cleanGen);
    }
  }
  const trimmedRunnerId = liveRunnerId.trim();
  const trimmedLiveGen = liveHostGeneration.trim();
  if (trimmedRunnerId && trimmedLiveGen) {
    effective.set(trimmedRunnerId, trimmedLiveGen);
  }
  return effective;
}

export function remoteSessionPriorityScore(entry: Record<string, unknown>): number {
  const b = asRecord(entry.binding);
  const state = String(b?.execution_state ?? entry.execution_state ?? '').trim().toLowerCase();
  const ctrl = Boolean(b?.control_connected ?? entry.control_connected);
  const running = state === 'running' || state === 'awaiting_permission' || state === 'awaiting_input';
  return (ctrl ? 4 : 0) + (running ? 2 : 0) + (entry.online === true ? 1 : 0);
}

/**
 * Compares two duplicate `baseSessions` rows for the same runner.
 * When the runner's live `host_generation` is known, a row matching it always beats
 * a row with a non-empty mismatched `host_generation` regardless of priority score
 * or `last_activity_at_ms`. Ties in generation freshness fall back to priority score
 * and then `last_activity_at_ms`.
 */
export function shouldReplaceDedupedBaseSession(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  liveRunnerHostGen: string | undefined,
): boolean {
  const liveGen = (liveRunnerHostGen ?? '').trim();
  if (liveGen) {
    const existingGen = readSessionHostGeneration(existing);
    const incomingGen = readSessionHostGeneration(incoming);
    const existingMatches = existingGen === liveGen;
    const incomingMatches = incomingGen === liveGen;
    const existingStale = Boolean(existingGen && !existingMatches);
    const incomingStale = Boolean(incomingGen && !incomingMatches);
    if (incomingMatches && existingStale) return true;
    if (existingMatches && incomingStale) return false;
  }
  const nextScore = remoteSessionPriorityScore(incoming);
  const prevScore = remoteSessionPriorityScore(existing);
  return (
    nextScore > prevScore ||
    (nextScore === prevScore && readActivityAtMs(incoming) > readActivityAtMs(existing))
  );
}
