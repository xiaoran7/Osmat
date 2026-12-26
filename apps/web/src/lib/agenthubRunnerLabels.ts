/**
 * Shared device & runner display-name disambiguation helpers (`agenthubRunnerLabels.ts`).
 * Appends a 6-character ID suffix when normalized names collide, escalating to the full ID
 * whenever two colliding entries share the same 6-character suffix.
 * Author: Tanner
 */

export interface DeviceLabelEntry {
  id: string;
  name?: string | null;
}

export interface DeviceDisambiguatorEntry extends DeviceLabelEntry {
  isLocalHost?: boolean;
}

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

export function buildDeviceDisplayLabelMap(
  entries: ReadonlyArray<DeviceLabelEntry>,
): Map<string, string> {
  const uniqueEntries: DeviceLabelEntry[] = [];
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    uniqueEntries.push(entry);
  }

  const duplicateNames = collectDuplicateRunnerNames(
    uniqueEntries.map((entry) => (entry.name ?? '').trim() || entry.id),
  );
  const initialLabels = uniqueEntries.map((entry) => ({
    entry,
    label: formatRunnerDisplayLabel(entry.name, entry.id, duplicateNames),
  }));

  const labelCounts = new Map<string, number>();
  for (const { label } of initialLabels) {
    const key = label.trim().toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  const map = new Map<string, string>();
  for (const { entry, label } of initialLabels) {
    const key = label.trim().toLowerCase();
    if ((labelCounts.get(key) ?? 0) > 1) {
      const base = (entry.name ?? '').trim() || entry.id;
      const cleanId = entry.id.trim();
      map.set(entry.id, base === cleanId ? base : `${base} (${cleanId})`);
    } else {
      map.set(entry.id, label);
    }
  }
  return map;
}

/** Only a fresh local-direct record is evidence for local-device display/grouping. */
export function verifiedLocalDeviceId(proof: { endpointKey: string; id: string | null } | null, endpointKey: string): string | null {
  return proof?.endpointKey === endpointKey ? proof.id : null;
}

export interface RunnerLabelEntry {
  id: string;
  deviceName?: string | null;
  localDirect?: boolean;
}

export function uniqueRunnerDevices<T extends RunnerLabelEntry>(runners: readonly T[], verifiedLocalRunnerId?: string | null): T[] {
  const unique = new Map<string, T>();
  for (const runner of runners) {
    const previous = unique.get(runner.id);
    if (!previous || (runner.id === verifiedLocalRunnerId && runner.localDirect && !previous.localDirect)) unique.set(runner.id, runner);
  }
  return [...unique.values()];
}

export function formatLocalDeviceLabel(name: string | null | undefined, isEn: boolean): string {
  const clean = name?.trim();
  return clean ? (isEn ? `${clean} (This device)` : `${clean}（本机）`) : (isEn ? 'This device' : '本机');
}

export function buildRunnerDeviceLabelMap(
  runners: readonly RunnerLabelEntry[],
  isEn: boolean,
  verifiedLocalRunnerId?: string | null,
): Map<string, string> {
  return buildDeviceDisplayLabelMap(uniqueRunnerDevices(runners, verifiedLocalRunnerId).map(runner => ({
    id: runner.id,
    name: runner.id === verifiedLocalRunnerId ? formatLocalDeviceLabel(runner.deviceName, isEn) : runner.deviceName,
  })));
}

export function buildDeviceDisambiguatorMap(
  entries: ReadonlyArray<DeviceDisambiguatorEntry>,
  isEn: boolean,
): Map<string, string | undefined> {
  const uniqueEntries: DeviceDisambiguatorEntry[] = [];
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    uniqueEntries.push(entry);
  }

  const duplicateNames = collectDuplicateRunnerNames(
    uniqueEntries.map((entry) => (entry.name ?? '').trim() || entry.id),
  );
  const initial = uniqueEntries.map((entry) => {
    const normName = ((entry.name ?? '').trim() || entry.id).toLowerCase();
    if (!duplicateNames.has(normName)) {
      return { entry, normName, disambiguator: undefined as string | undefined };
    }
    const disambiguator = entry.isLocalHost
      ? (isEn ? 'Local' : '本机')
      : shortRunnerDisambiguator(entry.id);
    return { entry, normName, disambiguator };
  });

  const pairCounts = new Map<string, number>();
  for (const item of initial) {
    if (!item.disambiguator) continue;
    const key = `${item.normName}\0${item.disambiguator.trim().toLowerCase()}`;
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  const map = new Map<string, string | undefined>();
  for (const item of initial) {
    if (!item.disambiguator) {
      map.set(item.entry.id, undefined);
      continue;
    }
    const key = `${item.normName}\0${item.disambiguator.trim().toLowerCase()}`;
    if (!item.entry.isLocalHost && (pairCounts.get(key) ?? 0) > 1) {
      map.set(item.entry.id, item.entry.id.trim() || item.disambiguator);
    } else {
      map.set(item.entry.id, item.disambiguator);
    }
  }
  return map;
}

export function formatDeviceTargetLabel(target: {
  deviceName: string;
  disambiguator?: string | null;
}): string {
  const base = target.deviceName.trim() || target.deviceName;
  const disambiguator = target.disambiguator?.trim();
  return disambiguator ? `${base} (${disambiguator})` : base;
}
