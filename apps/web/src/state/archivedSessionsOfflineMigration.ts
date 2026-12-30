/**
 * Idempotent offline pending & legacy archive key migration helpers for `archivedSessionsStore`.
 * Records per-scope imported offline entry tokens when `OFFLINE_PENDING_KEY` cleanup fails so
 * repeated reconnect migrations cannot replay a stale offline delta over newer user actions.
 * Author: Tanner
 */
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

export const ARCHIVE_LEGACY_KEY = 'osmat.archivedRemoteSessions.v1';
export const ARCHIVE_OFFLINE_PENDING_KEY = ARCHIVE_LEGACY_KEY + '.offlinePending';
export const ARCHIVE_MAX_STORED_KEYS = 4000;

export interface ArchivePendingEntry {
  archived: boolean;
  seq: number;
  opId?: string;
  importedOfflineToken?: string;
  acked?: true;
}

export type ArchivePendingMap = Record<string, ArchivePendingEntry>;

const importedOfflineByScope = new Map<string, Record<string, string>>();
let offlineOpCounter = 0;

export function createOfflineOpId(): string {
  const randomUuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : null;
  if (randomUuid) return randomUuid;
  offlineOpCounter += 1;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${offlineOpCounter}`;
}

function importedOfflineKey(storageKey: string): string {
  return storageKey + '.offlineImported';
}

function offlineEntryToken(entry: ArchivePendingEntry): string {
  return entry.opId
    ? `${entry.archived ? 1 : 0}:${entry.seq}:${entry.opId}`
    : `${entry.archived ? 1 : 0}:${entry.seq}`;
}

export function resetImportedOfflineCache(): void {
  importedOfflineByScope.clear();
}

export function matchesRunnerKey(key: string, runners: readonly { id: string }[]): boolean {
  return runners.some((r) => key.startsWith('h:' + r.id + ':') || key.startsWith('p:' + r.id + ':'));
}

function readImportedOffline(storageKey: string): Record<string, string> {
  const cached = importedOfflineByScope.get(storageKey);
  if (cached) return { ...cached };
  const raw = readLocalJson<Record<string, unknown>>(importedOfflineKey(storageKey), {});
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') result[k] = v;
  }
  if (Object.keys(result).length) importedOfflineByScope.set(storageKey, result);
  return { ...result };
}

function saveImportedOffline(storageKey: string, next: Record<string, string>): boolean {
  if (Object.keys(next).length) {
    importedOfflineByScope.set(storageKey, next);
    return writeLocalJson(importedOfflineKey(storageKey), next).ok;
  }
  importedOfflineByScope.delete(storageKey);
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(importedOfflineKey(storageKey));
  } catch {
    /* ignore storage restrictions */
  }
  return true;
}

function finalizeOfflineCleanup(
  storageKey: string,
  offline: ArchivePendingMap,
  matched: ReadonlyArray<[string, ArchivePendingEntry]>,
  imported: Record<string, string>,
  newlyApplied: ReadonlyArray<[string, string]>,
): { cleaned: boolean; durable: boolean } {
  if (writeLocalJson(ARCHIVE_OFFLINE_PENDING_KEY, offline).ok) {
    let pruned = false;
    for (const [key] of matched) {
      if (key in imported) {
        delete imported[key];
        pruned = true;
      }
    }
    if (pruned) saveImportedOffline(storageKey, imported);
    return { cleaned: true, durable: true };
  }
  if (!newlyApplied.length) return { cleaned: false, durable: true };
  for (const [key, token] of newlyApplied) imported[key] = token;
  return { cleaned: false, durable: saveImportedOffline(storageKey, imported) };
}

export function reconcileFlushedOfflineTokens(
  storageKey: string,
  flushed: ReadonlyArray<[string, ArchivePendingEntry]>,
  readPendingMap: (key?: string) => ArchivePendingMap,
): Set<string> {
  const undurable = new Set<string>();
  const withTokens = flushed.filter(([, entry]) => typeof entry.importedOfflineToken === 'string');
  if (!withTokens.length) return undurable;
  const offline = readPendingMap(ARCHIVE_OFFLINE_PENDING_KEY);
  const matched: Array<[string, ArchivePendingEntry]> = [];
  const newlyApplied: Array<[string, string]> = [];
  for (const [key, entry] of withTokens) {
    const offlineEntry = offline[key];
    if (!offlineEntry || offlineEntryToken(offlineEntry) !== entry.importedOfflineToken) continue;
    matched.push([key, offlineEntry]);
    newlyApplied.push([key, entry.importedOfflineToken]);
    delete offline[key];
  }
  if (!matched.length) return undurable;
  const imported = readImportedOffline(storageKey);
  const { durable } = finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
  if (!durable) {
    for (const [key] of matched) undurable.add(key);
  }
  return undurable;
}

export function mergeOfflinePendingIntoScope(params: {
  storageKey: string;
  pendingKey: string;
  runners: readonly { id: string }[];
  readPendingMap: (key?: string) => ArchivePendingMap;
  allocateSeq: (existing?: ArchivePendingMap) => number;
}): void {
  const { storageKey, pendingKey, runners, readPendingMap, allocateSeq } = params;
  const offline = readPendingMap(ARCHIVE_OFFLINE_PENDING_KEY);
  const matched = Object.entries(offline).filter(([key]) => matchesRunnerKey(key, runners));
  const scoped = readPendingMap();
  if (!matched.length) {
    let prunedAcked = false;
    for (const [key, entry] of Object.entries(scoped)) {
      if (entry.acked && matchesRunnerKey(key, runners)) {
        delete scoped[key];
        prunedAcked = true;
      }
    }
    if (prunedAcked) writeLocalJson(pendingKey, scoped);
    return;
  }
  const imported = readImportedOffline(storageKey);
  const newlyApplied: Array<[string, string]> = [];
  for (const [key, entry] of matched) {
    const token = offlineEntryToken(entry);
    const alreadyImported = imported[key] === token || scoped[key]?.importedOfflineToken === token;
    if (!alreadyImported) {
      // Persist importedOfflineToken atomically alongside the scoped entry so a cold restart
      // after double-write failure (offlinePending + .offlineImported) cannot replay this entry.
      scoped[key] = { archived: entry.archived, seq: allocateSeq(scoped), importedOfflineToken: token };
      newlyApplied.push([key, token]);
    }
    delete offline[key];
  }
  if (newlyApplied.length && !writeLocalJson(pendingKey, scoped).ok) return;
  const { cleaned } = finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
  if (cleaned) {
    let stripped = false;
    for (const [key] of matched) {
      const current = scoped[key];
      if (current?.importedOfflineToken) {
        if (current.acked) {
          delete scoped[key];
        } else {
          scoped[key] = { archived: current.archived, seq: current.seq };
        }
        stripped = true;
      }
    }
    if (stripped) writeLocalJson(pendingKey, scoped);
  }
}

export function migrateOfflinePendingToLegacyScope(params: {
  storageKey: string;
  runners: readonly { id: string }[];
  readPendingMap: (key?: string) => ArchivePendingMap;
  readArchivedKeys: () => Set<string>;
  onUpdatedCache: (trimmed: string[]) => void;
}): boolean {
  const { storageKey, runners, readPendingMap, readArchivedKeys, onUpdatedCache } = params;
  const offline = readPendingMap(ARCHIVE_OFFLINE_PENDING_KEY);
  const matched = Object.entries(offline).filter(([key]) => matchesRunnerKey(key, runners));
  if (!matched.length) return false;
  const prevImported = readImportedOffline(storageKey);
  const imported = { ...prevImported };
  const keys = readArchivedKeys();
  const prevKeys = Array.from(keys);
  const newlyApplied: Array<[string, string]> = [];
  for (const [key, entry] of matched) {
    const token = offlineEntryToken(entry);
    if (imported[key] !== token) {
      if (entry.archived) keys.add(key);
      else keys.delete(key);
      newlyApplied.push([key, token]);
    }
    delete offline[key];
  }
  if (newlyApplied.length) {
    const trimmed = Array.from(keys).slice(-ARCHIVE_MAX_STORED_KEYS);
    if (!writeLocalJson(storageKey, trimmed).ok) return false;
    const { durable } = finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
    if (!durable && writeLocalJson(storageKey, prevKeys).ok) {
      // Neither offlinePending cleanup nor .offlineImported persistence succeeded; roll back
      // storageKey atomically so a cold restart cannot replay an unguarded half-committed delta.
      if (Object.keys(prevImported).length) importedOfflineByScope.set(storageKey, prevImported);
      else importedOfflineByScope.delete(storageKey);
      return false;
    }
    onUpdatedCache(trimmed);
  } else {
    finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
  }
  const legacy = readLocalJson<string[]>(ARCHIVE_LEGACY_KEY, []);
  if (Array.isArray(legacy) && legacy.length) {
    const matchedKeys = new Set(matched.map(([key]) => key));
    const remaining = legacy.filter((key) => !matchedKeys.has(key));
    if (remaining.length !== legacy.length) writeLocalJson(ARCHIVE_LEGACY_KEY, remaining);
  }
  return newlyApplied.length > 0;
}

export function importLegacyKeysFrom(params: {
  sourceKey: string;
  storageKey: string;
  pendingKey: string;
  runners: readonly { id: string }[];
  enqueue: boolean;
  readPendingMap: (key?: string) => ArchivePendingMap;
  allocateSeq: (existing?: ArchivePendingMap) => number;
}): void {
  const { sourceKey, storageKey, pendingKey, runners, enqueue, readPendingMap, allocateSeq } = params;
  if (!sourceKey || sourceKey === storageKey) return;
  const legacy = readLocalJson<string[]>(sourceKey, []);
  if (!Array.isArray(legacy) || !legacy.length) return;
  const matched = legacy.filter((key) => typeof key === 'string' && matchesRunnerKey(key, runners));
  if (!matched.length) return;
  const matchedSet = new Set(matched);
  if (enqueue) {
    const changes = readPendingMap();
    for (const key of matched) {
      if (!changes[key] || changes[key].acked) {
        const token = changes[key]?.importedOfflineToken;
        changes[key] = token
          ? { archived: true, seq: allocateSeq(changes), importedOfflineToken: token }
          : { archived: true, seq: allocateSeq(changes) };
      }
    }
    writeLocalJson(pendingKey, changes);
  }
  writeLocalJson(sourceKey, legacy.filter((key) => !matchedSet.has(key)));
}
