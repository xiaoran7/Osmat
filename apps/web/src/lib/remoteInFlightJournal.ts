/**
 * Osmat — Bounded Persisted In-Flight Remote Command Journal (`remoteInFlightJournal.ts`).
 * Persists in-flight `clientCmdId` entries in `localStorage` before `keepalive: true` writes
 * so tab unloads/reloads can hydrate and reconcile by `clientCmdId` without minting duplicate IDs.
 * Author: Tanner
 */
import { sha256Hex } from '@osmat/mobile-bridge';
import { makeClientCmdId } from './agenthubRemoteClient';
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

export const REMOTE_INFLIGHT_CMD_JOURNAL_KEY = 'osmat.remote-inflight-cmds.v1';

const MAX_JOURNAL_ENTRIES = 64;
const JOURNAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface PersistedInFlightCmdEntry {
  kind: 'queue' | 'direct';
  key: string;
  digest: string;
  id: string;
  updatedAt: number;
}

function getLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readJournalEntries(now = Date.now()): PersistedInFlightCmdEntry[] {
  const storage = getLocalStorage();
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(REMOTE_INFLIGHT_CMD_JOURNAL_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoff = now - JOURNAL_TTL_MS;
    const valid: PersistedInFlightCmdEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<PersistedInFlightCmdEntry>;
      if (
        (rec.kind === 'queue' || rec.kind === 'direct')
        && typeof rec.key === 'string' && rec.key
        && typeof rec.digest === 'string' && /^[a-f0-9]{64}$/.test(rec.digest)
        && typeof rec.id === 'string' && rec.id
        && typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        && rec.updatedAt >= cutoff
      ) {
        valid.push({
          kind: rec.kind,
          key: rec.key,
          digest: rec.digest,
          id: rec.id,
          updatedAt: rec.updatedAt,
        });
      }
    }
    return valid.slice(-MAX_JOURNAL_ENTRIES);
  } catch {
    return [];
  }
}

function writeJournalEntries(entries: PersistedInFlightCmdEntry[]): void {
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    if (entries.length === 0) {
      storage.removeItem(REMOTE_INFLIGHT_CMD_JOURNAL_KEY);
      return;
    }
    const bounded = entries.slice(-MAX_JOURNAL_ENTRIES);
    storage.setItem(REMOTE_INFLIGHT_CMD_JOURNAL_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota / private mode restrictions.
  }
}

function upsertJournalEntry(entry: PersistedInFlightCmdEntry): void {
  const entries = readJournalEntries(entry.updatedAt).filter(
    (item) => !(item.kind === entry.kind && item.key === entry.key),
  );
  entries.push(entry);
  writeJournalEntries(entries);
}

function removeJournalEntry(kind: 'queue' | 'direct', key: string, id?: string): void {
  const existing = readJournalEntries();
  if (existing.length === 0) return;
  const next = existing.filter((item) => {
    if (item.kind !== kind || item.key !== key) return true;
    if (id !== undefined && item.id !== id) return true;
    return false;
  });
  if (next.length !== existing.length) {
    writeJournalEntries(next);
  }
}

function entryKeyStartsWith(key: string, expected: string): boolean {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === expected;
  } catch {
    return false;
  }
}

export function readQueueRetryJournalEntries(endpoint?: string): PersistedInFlightCmdEntry[] {
  return readJournalEntries().filter((item) => {
    if (item.kind !== 'queue') return false;
    if (endpoint === undefined) return true;
    return entryKeyStartsWith(item.key, endpoint);
  });
}

export function writeQueueRetryJournalEntry(key: string, digest: string, id: string, now = Date.now()): void {
  if (!key || !id) return;
  upsertJournalEntry({ kind: 'queue', key, digest, id, updatedAt: now });
}

export function deleteQueueRetryJournalEntry(key: string, id?: string): void {
  if (!key) return;
  removeJournalEntry('queue', key, id);
}

function directPromptJournalKey(runnerId: string, hubSessionId: string): string {
  return JSON.stringify([runnerId, hubSessionId]);
}

export function acquireDirectPromptCmdId(
  runnerId: string,
  hubSessionId: string,
  command: Record<string, unknown>,
  makeId: () => string = makeClientCmdId,
  now = Date.now(),
): string {
  const key = directPromptJournalKey(runnerId, hubSessionId);
  const digest = sha256Hex(JSON.stringify(command));
  const existing = readJournalEntries(now).find(
    (item) => item.kind === 'direct' && item.key === key && item.digest === digest,
  );
  if (existing) return existing.id;
  const id = makeId();
  upsertJournalEntry({ kind: 'direct', key, digest, id, updatedAt: now });
  return id;
}

export function recordDirectPromptCmdId(
  runnerId: string,
  hubSessionId: string,
  command: Record<string, unknown>,
  clientCmdId: string,
  now = Date.now(),
): void {
  if (!runnerId || !hubSessionId || !clientCmdId) return;
  const key = directPromptJournalKey(runnerId, hubSessionId);
  const digest = sha256Hex(JSON.stringify(command));
  upsertJournalEntry({ kind: 'direct', key, digest, id: clientCmdId, updatedAt: now });
}

export function clearDirectPromptCmdId(runnerId: string, hubSessionId: string, clientCmdId?: string): void {
  removeJournalEntry('direct', directPromptJournalKey(runnerId, hubSessionId), clientCmdId);
}

export function clearDirectPromptCmdIdById(runnerId: string, clientCmdId: string): void {
  if (!runnerId || !clientCmdId) return;
  const existing = readJournalEntries();
  if (existing.length === 0) return;
  const next = existing.filter(
    (item) => !(item.kind === 'direct' && item.id === clientCmdId && entryKeyStartsWith(item.key, runnerId)),
  );
  if (next.length !== existing.length) {
    writeJournalEntries(next);
  }
}

export function clearDirectPromptFromList<
  T extends { id: string; runnerId: string; hubSessionId: string; clientCmdId?: string },
>(prompts: readonly T[], optimisticId: string): T[] {
  const found = prompts.find((item) => item.id === optimisticId);
  if (found?.clientCmdId) {
    clearDirectPromptCmdId(found.runnerId, found.hubSessionId, found.clientCmdId);
  }
  return prompts.filter((item) => item.id !== optimisticId);
}

export function hasDirectPromptCmdId(runnerId: string, hubSessionId: string): boolean {
  const key = directPromptJournalKey(runnerId, hubSessionId);
  return readJournalEntries().some((item) => item.kind === 'direct' && item.key === key);
}

export function clearAllInFlightCmdJournal(): void {
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(REMOTE_INFLIGHT_CMD_JOURNAL_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}

registerPlatformTenantCacheResetHook(clearAllInFlightCmdJournal);
