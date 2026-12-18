/** Account-scoped archive keys. The original session files stay on the workstation. */
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import { useCallback, useEffect, useState } from 'react';
import type { Conversation } from '../lib/conversationList';
import type { OsmatProductStore } from '../types/product';

const LEGACY_KEY = 'osmat.archivedRemoteSessions.v1';
export interface ArchiveSnapshot {
  scope: string;
  revision: number;
  keys: string[];
}

type Changes = Record<string, boolean>;
type SendPatch = (scope: string, changes: Changes) => Promise<ArchiveSnapshot>;

const LAST_SCOPE = LEGACY_KEY + '.scope';
const cachedKey = () => {
  const scope = readLocalJson<string>(LAST_SCOPE, '');
  return scope ? LEGACY_KEY + '.' + scope : LEGACY_KEY;
};
let storageKey = cachedKey();
let shared: ArchiveSnapshot | undefined;
let sendPatch: SendPatch | undefined;
let onFailure: (() => void) | undefined;
const sending = new Set<string>();
let failed = false;
const applying = new Set<string>();
let retryMirror = false;
const pendingKey = () => storageKey + '.pending';
const pending = () => readLocalJson<Changes>(pendingKey(), {});
const MAX_STORED_KEYS = 4000;

export interface RemoteArchivableRef {
  runnerId: string;
  providerSessionId?: string;
  hubSessionId?: string;
}

const listeners = new Set<() => void>();
let memoryCache: Set<string> | null = null;

function notifyAll(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function buildRemoteArchiveKeys(ref: RemoteArchivableRef): string[] {
  const rid = ref.runnerId.trim();
  if (!rid) return [];
  const keys: string[] = [];
  const pid = ref.providerSessionId?.trim().toLowerCase();
  if (pid) keys.push(`p:${rid}:${pid}`);
  const hid = ref.hubSessionId?.trim();
  if (hid) keys.push(`h:${rid}:${hid}`);
  return keys;
}

export function readArchivedRemoteSessionKeys(): Set<string> {
  if (memoryCache) return new Set(memoryCache);
  const raw = readLocalJson<unknown>(storageKey, []);
  const keys = Array.isArray(raw) ? raw.filter(key => typeof key === 'string' && key.trim()) : [];
  memoryCache = new Set(keys.slice(-MAX_STORED_KEYS));
  return new Set(memoryCache);
}

export function writeArchivedRemoteSessionKeys(next: ReadonlySet<string>): void {
  const previous = readArchivedRemoteSessionKeys();
  const changes = pending();
  for (const key of previous) if (!next.has(key)) changes[key] = false;
  for (const key of next) if (!previous.has(key)) changes[key] = true;
  if (storageKey !== LEGACY_KEY) writeLocalJson(pendingKey(), changes);
  cacheKeys(next);
  void flushArchiveChanges();
}

function cacheKeys(next: ReadonlySet<string>): void {
  const trimmed = Array.from(next).slice(-MAX_STORED_KEYS);
  memoryCache = new Set(trimmed);
  writeLocalJson(storageKey, trimmed);
  notifyAll();
}

export function isRemoteItemArchived(
  ref: RemoteArchivableRef,
  archivedKeys: ReadonlySet<string>,
): boolean {
  if (archivedKeys.size === 0) return false;
  const keys = buildRemoteArchiveKeys(ref);
  return keys.some((k) => archivedKeys.has(k));
}

function applyShared(snapshot: ArchiveSnapshot) {
  // A delayed acknowledgement can retire an optimistic mark after a newer snapshot arrived.
  if (!shared || snapshot.revision >= shared.revision) shared = snapshot;
  const keys = new Set(shared.keys);
  for (const [key, archived] of Object.entries(pending())) {
    if (archived) keys.add(key);
    else keys.delete(key);
  }
  const current = readArchivedRemoteSessionKeys();
  if (keys.size !== current.size || [...keys].some(key => !current.has(key))) cacheKeys(keys);
}

export async function flushArchiveChanges(): Promise<void> {
  if (!shared || !sendPatch || sending.has(shared.scope)) return;
  const scope = shared.scope;
  const keyForUpload = pendingKey();
  const changes = pending();
  if (!Object.keys(changes).length) return;
  sending.add(scope);
  try {
    const result = await sendPatch(scope, changes);
    if (result.scope !== scope || !Array.isArray(result.keys) || !Number.isSafeInteger(result.revision)) throw new Error('invalid_archive_response');
    const remaining = readLocalJson<Changes>(keyForUpload, {});
    for (const [key, value] of Object.entries(changes)) {
      if (remaining[key] === value) delete remaining[key];
    }
    writeLocalJson(keyForUpload, remaining);
    if (scope !== shared?.scope) return;
    applyShared(result);
    failed = false;
  } catch {
    if (scope !== shared?.scope) return;
    if (!failed) onFailure?.();
    failed = true;
    return;
  } finally {
    sending.delete(scope);
  }
  await flushArchiveChanges();
}

export function syncRemoteArchives(
  snapshot: ArchiveSnapshot | null, runners: readonly { id: string }[], send: SendPatch, warn?: () => void,
) {
  if (snapshot === null) return disconnectArchiveSync();
  if (!snapshot?.scope || !Array.isArray(snapshot.keys) || !Number.isSafeInteger(snapshot.revision)) return;
  sendPatch = send;
  onFailure = warn;
  if (shared?.scope !== snapshot.scope) {
    writeLocalJson(LAST_SCOPE, snapshot.scope);
    storageKey = LEGACY_KEY + '.' + snapshot.scope;
    memoryCache = null;
    failed = false;
    shared = undefined;
  }
  // Import only legacy marks belonging to a runner in this account.
  const legacy = readLocalJson<string[]>(LEGACY_KEY, []);
  if (Array.isArray(legacy) && legacy.length) {
    const imported = legacy.filter(key => typeof key === 'string' &&
      runners.some(r => key.startsWith('h:' + r.id + ':') || key.startsWith('p:' + r.id + ':')));
    if (imported.length) {
      const changes = pending();
      for (const key of imported) changes[key] ??= true;
      writeLocalJson(pendingKey(), changes);
      writeLocalJson(LEGACY_KEY, legacy.filter(key => !imported.includes(key)));
    }
  }
  const initial = !shared;
  applyShared(snapshot);
  if (initial || retryMirror) notifyAll();
  retryMirror = false;
  return flushArchiveChanges();
}

export function disconnectArchiveSync(): void {
  if (storageKey === LEGACY_KEY) return;
  shared = undefined;
  sendPatch = undefined;
  writeLocalJson(LAST_SCOPE, '');
  storageKey = LEGACY_KEY;
  memoryCache = null;
  notifyAll();
}

export function resetArchivedRemoteSessionCacheForTests(): void {
  shared = undefined;
  sendPatch = undefined;
  storageKey = cachedKey();
  memoryCache = null;
}

// A native row and its workstation mirror are one conversation. On first contact import
// existing local marks. Later, apply only changes made since the previous reconciliation.
export function syncMirroredArchives(
  items: readonly Conversation[], keys: ReadonlySet<string>, archiveSession: OsmatProductStore['archiveSession'],
) {
  if (!shared) return;
  const previousKey = storageKey + '.native';
  const previous = new Set(readLocalJson<string[]>(previousKey, []));
  const next = new Set(keys);
  let changed = false;
  for (const item of items) {
    if (item.kind !== 'local' || !item.mirror) continue;
    const id = item.session.sessionId;
    if (applying.has(id)) continue;
    const local = Boolean(item.session.archived);
    const remote = isRemoteItemArchived(item.mirror, keys);
    const localChanged = local !== previous.has(id);
    if (localChanged) {
      for (const key of buildRemoteArchiveKeys(item.mirror)) {
        if (local) next.add(key);
        else next.delete(key);
      }
    } else if (local !== remote) {
      applying.add(id);
      void archiveSession(id, remote, true).then(saved => {
        applying.delete(id);
        if (!saved) {
          retryMirror = true;
          return;
        }
        const confirmed = new Set(readLocalJson<string[]>(previousKey, []));
        if (remote) confirmed.add(id);
        else confirmed.delete(id);
        writeLocalJson(previousKey, [...confirmed]);
      });
      continue;
    } else continue;
    if (local) previous.add(id);
    else previous.delete(id);
    changed = true;
  }
  if (!changed) return;
  writeLocalJson(previousKey, [...previous]);
  if (next.size !== keys.size || [...next].some(key => !keys.has(key))) writeArchivedRemoteSessionKeys(next);
}

export function useArchivedRemoteSessions() {
  const [archivedKeys, setArchivedKeys] = useState<ReadonlySet<string>>(() => readArchivedRemoteSessionKeys());

  useEffect(() => {
    const sync = () => setArchivedKeys(readArchivedRemoteSessionKeys());
    listeners.add(sync);
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === storageKey) {
        memoryCache = null;
        sync();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }
    return () => {
      listeners.delete(sync);
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, []);

  const isArchived = useCallback(
    (ref: RemoteArchivableRef) => isRemoteItemArchived(ref, archivedKeys),
    [archivedKeys],
  );

  const archiveMany = useCallback((refs: ReadonlyArray<RemoteArchivableRef>) => {
    if (refs.length === 0) return 0;
    const next = readArchivedRemoteSessionKeys();
    let changed = 0;
    for (const ref of refs) {
      const keys = buildRemoteArchiveKeys(ref);
      if (keys.length === 0) continue;
      const already = keys.some((k) => next.has(k));
      for (const k of keys) next.add(k);
      if (!already) changed += 1;
    }
    if (changed > 0) writeArchivedRemoteSessionKeys(next);
    return changed;
  }, []);

  const unarchiveMany = useCallback((refs: ReadonlyArray<RemoteArchivableRef>) => {
    if (refs.length === 0) return 0;
    const next = readArchivedRemoteSessionKeys();
    let changed = 0;
    for (const ref of refs) {
      const keys = buildRemoteArchiveKeys(ref);
      let hit = false;
      for (const k of keys) {
        if (next.delete(k)) hit = true;
      }
      if (hit) changed += 1;
    }
    if (changed > 0) writeArchivedRemoteSessionKeys(next);
    return changed;
  }, []);

  const archiveOne = useCallback(
    (ref: RemoteArchivableRef) => archiveMany([ref]) > 0,
    [archiveMany],
  );

  const unarchiveOne = useCallback(
    (ref: RemoteArchivableRef) => unarchiveMany([ref]) > 0,
    [unarchiveMany],
  );

  return {
    archivedKeys,
    localOnly: storageKey === LEGACY_KEY,
    isArchived,
    archiveOne,
    unarchiveOne,
    archiveMany,
    unarchiveMany,
  };
}
