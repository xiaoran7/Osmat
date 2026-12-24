/**
 * Shared runner display-name disambiguation helpers (`agenthubRunnerLabels.ts`).
 * Appends a 6-character runner ID suffix whenever multiple entries share the same normalized name.
 * Author: Tanner
 */

export function shortRunnerDisambiguator(runnerId?: string): string | undefined {
  const clean = (runnerId ?? '').trim();
  if (!clean) return undefined;
  return clean.length > 6 ? clean.slice(-6) : clean;
}

export function collectDuplicateRunnerNames(names: ReadonlyArray<string | null | undefined>): Set<string> {
  const counts = new Map<string, number>();
  for (const name of names) {
    const norm = (name ?? '').trim().toLowerCase();
    if (norm) counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [norm, count] of counts) {
    if (count > 1) duplicates.add(norm);
  }
  return duplicates;
}

export function formatRunnerDisplayLabel(
  name: string | null | undefined,
  runnerId: string,
  duplicateNames: ReadonlySet<string>,
): string {
  const base = (name ?? '').trim() || runnerId;
  const norm = base.toLowerCase();
  if (!duplicateNames.has(norm)) return base;
  const suffix = shortRunnerDisambiguator(runnerId);
  if (!suffix || base === runnerId) return base;
  return `${base} (${suffix})`;
}
