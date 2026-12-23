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
interface PendingEntry {
  archived: boolean;
  seq: number;
}
type PendingMap = Record<string, PendingEntry>;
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
let nextMutationSeq = 0;
const pendingKey = () => storageKey + '.pending';
const MAX_STORED_KEYS = 4000;
const MAX_UNDO_STACK = 20;

function readPendingMap(key = pendingKey()): PendingMap {
  const raw = readLocalJson<Record<string, unknown>>(key, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: PendingMap = {};
  let maxSeq = nextMutationSeq;
  for (const [k, entry] of Object.entries(raw)) {
    if (typeof entry === 'boolean') {
      result[k] = { archived: entry, seq: 0 };
    } else if (entry && typeof entry === 'object' && typeof (entry as PendingEntry).archived === 'boolean') {
      const seq = Number.isSafeInteger((entry as PendingEntry).seq) && (entry as PendingEntry).seq >= 0
        ? (entry as PendingEntry).seq
        : 0;
      result[k] = { archived: (entry as PendingEntry).archived, seq };
      if (seq > maxSeq) maxSeq = seq;
    }
  }
  if (maxSeq > nextMutationSeq) nextMutationSeq = maxSeq;
  return result;
}

function allocateSeq(existing?: PendingMap): number {
  if (existing) {
    for (const entry of Object.values(existing)) {
      if (entry.seq > nextMutationSeq) nextMutationSeq = entry.seq;
    }
  }
  nextMutationSeq += 1;
  return nextMutationSeq;
}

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
  const changes = readPendingMap();
  for (const key of previous) if (!next.has(key)) changes[key] = { archived: false, seq: allocateSeq(changes) };
  for (const key of next) if (!previous.has(key)) changes[key] = { archived: true, seq: allocateSeq(changes) };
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
  for (const [key, entry] of Object.entries(readPendingMap())) {
    if (entry.archived) keys.add(key);
    else keys.delete(key);
  }
  const current = readArchivedRemoteSessionKeys();
  if (keys.size !== current.size || [...keys].some(key => !current.has(key))) cacheKeys(keys);
}

export async function flushArchiveChanges(): Promise<void> {
  if (!shared || !sendPatch || sending.has(shared.scope)) return;
  const scope = shared.scope;
  const keyForUpload = pendingKey();
  const dispatched = readPendingMap(keyForUpload);
  const entries = Object.entries(dispatched);
  if (!entries.length) return;
  const wireChanges: Changes = {};
  for (const [key, entry] of entries) wireChanges[key] = entry.archived;
  sending.add(scope);
  try {
    const result = await sendPatch(scope, wireChanges);
    if (result.scope !== scope || !Array.isArray(result.keys) || !Number.isSafeInteger(result.revision)) throw new Error('invalid_archive_response');
    const remaining = readPendingMap(keyForUpload);
    for (const [key, entry] of entries) {
      if (remaining[key]?.seq === entry.seq) delete remaining[key];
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
      const changes = readPendingMap();
      for (const key of imported) {
        if (!changes[key]) changes[key] = { archived: true, seq: allocateSeq(changes) };
      }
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
  failed = false;
  retryMirror = false;
  nextMutationSeq = 0;
  sending.clear();
  applying.clear();
}

export interface ArchiveUndoEntry {
  scope: string;
  targetArchived: boolean;
  remoteRefs: RemoteArchivableRef[];
  localSessionIds: string[];
}

export function getActiveArchiveScope(): string {
  return storageKey;
}

export function pushArchiveUndo(stack: ArchiveUndoEntry[], entry: ArchiveUndoEntry): void {
  const seenRemote = new Set<string>();
  const remoteRefs = entry.remoteRefs.filter((ref) => {
    const keys = buildRemoteArchiveKeys(ref);
    if (keys.length === 0) return false;
    const sig = keys.join('|');
    if (seenRemote.has(sig)) return false;
    seenRemote.add(sig);
    return true;
  });
  const localSessionIds = [...new Set(entry.localSessionIds.filter(Boolean))];
  if (remoteRefs.length === 0 && localSessionIds.length === 0) return;
  stack.push({
    scope: entry.scope,
    targetArchived: entry.targetArchived,
    remoteRefs,
    localSessionIds,
  });
  if (stack.length > MAX_UNDO_STACK) stack.splice(0, stack.length - MAX_UNDO_STACK);
}

export function popArchiveUndoForScope(stack: ArchiveUndoEntry[], currentScope: string): ArchiveUndoEntry | null {
  if (stack.length === 0) return null;
  const top = stack[stack.length - 1]!;
  if (top.scope !== currentScope) {
    stack.length = 0;
    return null;
  }
  stack.pop();
  return top;
}

// A native row and its workstation mirror are one conversation. On first contact import
// existing local marks. Later, apply only changes made since the previous reconciliation.
export function syncMirroredArchives(
  items: readonly Conversation[], keys: ReadonlySet<string>, archiveSession: OsmatProductStore['archiveSession'],
) {
  if (!shared) return;
  const scope = shared.scope;
  const previousKey = storageKey + '.native';
  const previous = new Set(readLocalJson<string[]>(previousKey, []));
  const next = new Set(keys);
  let changed = false;
  for (const item of items) {
    if (item.kind !== 'local' || !item.mirror) continue;
    const id = item.session.sessionId;
    const applyingKey = `${scope}:${id}`;
    if (applying.has(applyingKey)) continue;
    const local = Boolean(item.session.archived);
    const remote = isRemoteItemArchived(item.mirror, keys);
    const localChanged = local !== previous.has(id);
    if (localChanged) {
      for (const key of buildRemoteArchiveKeys(item.mirror)) {
        if (local) next.add(key);
        else next.delete(key);
      }
    } else if (local !== remote) {
      applying.add(applyingKey);
      void archiveSession(id, remote, true).then(saved => {
        applying.delete(applyingKey);
        if (shared?.scope !== scope) return;
        if (!saved) {
          retryMirror = true;
          return;
        }
        const confirmed = new Set(readLocalJson<string[]>(previousKey, []));
        if (remote) confirmed.add(id);
        else confirmed.delete(id);
        writeLocalJson(previousKey, [...confirmed]);
      }).catch(() => {
        applying.delete(applyingKey);
        if (shared?.scope === scope) retryMirror = true;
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
    scope: storageKey,
    localOnly: storageKey === LEGACY_KEY,
    isArchived,
    archiveOne,
    unarchiveOne,
    archiveMany,
    unarchiveMany,
  };
}
