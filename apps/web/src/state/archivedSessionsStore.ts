/**
 * Osmat v2.7.4 — Persistent Non-Destructive Remote Session Archive Store (`archivedSessionsStore.ts`).
 * - Pure frontend display ignore-list persisted in `localStorage` (`osmat.archivedRemoteSessions.v1`).
 * - Never touches or deletes underlying Antigravity / Codex / Claude / SQLite files on disk.
 * - Tracks both `providerSessionId` and `hubSessionId` keys so archived sessions stay hidden whether
 *   they appear as bound sessions or discovery candidates, and supports single & batch archive/restore.
 * Author: Tanner
 */
import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'osmat.archivedRemoteSessions.v1';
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
  if (typeof window === 'undefined' || !window.localStorage) {
    return new Set();
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      memoryCache = new Set();
      return new Set();
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      memoryCache = new Set();
      return new Set();
    }
    const clean = parsed
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .slice(-MAX_STORED_KEYS);
    memoryCache = new Set(clean);
    return new Set(memoryCache);
  } catch {
    memoryCache = new Set();
    return new Set();
  }
}

export function writeArchivedRemoteSessionKeys(next: ReadonlySet<string>): void {
  const trimmed = Array.from(next).slice(-MAX_STORED_KEYS);
  memoryCache = new Set(trimmed);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      /* ignore quota errors */
    }
  }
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

export function resetArchivedRemoteSessionCacheForTests(): void {
  memoryCache = null;
}

export function useArchivedRemoteSessions() {
  const [archivedKeys, setArchivedKeys] = useState<ReadonlySet<string>>(() => readArchivedRemoteSessionKeys());

  useEffect(() => {
    const sync = () => setArchivedKeys(readArchivedRemoteSessionKeys());
    listeners.add(sync);
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === STORAGE_KEY) {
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
    isArchived,
    archiveOne,
    unarchiveOne,
    archiveMany,
    unarchiveMany,
  };
}
