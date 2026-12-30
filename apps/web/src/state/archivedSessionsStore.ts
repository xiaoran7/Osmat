/** Account-scoped archive keys. The original session files stay on the workstation. */
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { resolveActiveLocale } from '../i18n/storeToastMessages';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import type { DocumentLocale } from '../utils/useDocumentMetadata';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import {
  ARCHIVE_LEGACY_KEY as LEGACY_KEY,
  ARCHIVE_MAX_STORED_KEYS as MAX_STORED_KEYS,
  ARCHIVE_OFFLINE_PENDING_KEY as OFFLINE_PENDING_KEY,
  createOfflineOpId,
  importLegacyKeysFrom,
  mergeOfflinePendingIntoScope,
  migrateOfflinePendingToLegacyScope,
  reconcileFlushedOfflineTokens,
  resetImportedOfflineCache,
  type ArchivePendingEntry as PendingEntry,
  type ArchivePendingMap as PendingMap,
} from './archivedSessionsOfflineMigration';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Conversation } from '../lib/conversationList';
import type { OsmatProductStore } from '../types/product';

const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;
const UNSUPPORTED_CODE_RE = /^(?:HTTP_(?:404|405|501)|not_found|route_not_found|method_not_allowed|not_implemented|unsupported|unsupported_endpoint|capability_unsupported)$/i;

export interface ArchiveSnapshot {
  scope: string;
  revision: number;
  keys: string[];
}
export type ArchiveSyncCapabilityStatus = 'unknown' | 'supported' | 'unsupported';
export type ArchiveFlushStatus = 'synced' | 'noop' | 'failed' | 'unsupported';
export type ArchiveFailureKind = 'failed' | 'unsupported';
export interface ArchiveSyncCapability {
  scope: string;
  status: ArchiveSyncCapabilityStatus;
  localOnly: boolean;
  reason?: string;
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
let onFailure: ((kind?: ArchiveFailureKind) => void) | undefined;
let activeGatewayOrigin = '';
let activeScopeKey = '';
const sending = new Set<string>();
let failed = false;
const applying = new Set<string>();
let retryMirror = false;
let nextMutationSeq = 0;
const capabilityByScope = new Map<string, { status: ArchiveSyncCapabilityStatus; reason?: string }>();
const scopeOwnerCapKey = new Map<string, string>();
const unsupportedNotifiedScopes = new Set<string>();
const capabilityListeners = new Set<() => void>();
let capabilityResetGen = 0;
const pendingKey = () => storageKey + '.pending';
const MAX_UNDO_STACK = 20;

function normalizeGatewayOrigin(origin?: string): string {
  return origin?.trim().replace(/\/+$/, '').toLowerCase() ?? '';
}

function legacyScopedKey(origin: string, account: string): string {
  return `legacy-${computeDeterministicPrefixHash(JSON.stringify([origin, account]))}`;
}

function capabilityScopeKey(scope: string, origin = activeGatewayOrigin): string {
  return origin ? `${origin}::${scope}` : scope;
}

function activeCapabilityKey(): string {
  return activeScopeKey ? capabilityScopeKey(activeScopeKey) : '';
}

function buildCapabilitySnapshot(): ArchiveSyncCapability {
  const key = activeCapabilityKey();
  const entry = key ? capabilityByScope.get(key) : undefined;
  const status: ArchiveSyncCapabilityStatus = entry?.status ?? 'unknown';
  const localOnly = storageKey === LEGACY_KEY || status === 'unsupported';
  const reason = status === 'unsupported'
    ? entry?.reason ?? 'unsupported_endpoint'
    : storageKey === LEGACY_KEY
      ? 'disconnected'
      : undefined;
  return { scope: storageKey, status, localOnly, ...(reason ? { reason } : {}) };
}

let cachedCapabilitySnapshot: ArchiveSyncCapability = buildCapabilitySnapshot();

function refreshCapabilitySnapshot(notify = true): void {
  const next = buildCapabilitySnapshot();
  const prev = cachedCapabilitySnapshot;
  if (
    prev.scope === next.scope
    && prev.status === next.status
    && prev.localOnly === next.localOnly
    && prev.reason === next.reason
  ) {
    return;
  }
  cachedCapabilitySnapshot = next;
  if (!notify) return;
  for (const fn of capabilityListeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

function setScopeCapability(capKey: string, status: ArchiveSyncCapabilityStatus, reason?: string): void {
  if (!capKey) return;
  const prev = capabilityByScope.get(capKey);
  if (prev?.status === status && prev?.reason === reason) return;
  capabilityByScope.set(capKey, reason ? { status, reason } : { status });
  refreshCapabilitySnapshot(true);
}

function extractErrorCodes(error: unknown): { status?: number; codes: string[] } {
  if (!error || typeof error !== 'object') return { codes: [] };
  const err = error as { status?: unknown; code?: unknown; message?: unknown; payload?: unknown };
  const status = typeof err.status === 'number' ? err.status : undefined;
  const codes: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) codes.push(value.trim());
  };
  push(err.code);
  push(err.message);
  if (err.payload && typeof err.payload === 'object') {
    const payload = err.payload as { code?: unknown; error?: unknown };
    push(payload.code);
    push(payload.error);
  }
  return { status, codes };
}

export function isUnsupportedArchiveGatewayError(error: unknown): boolean {
  const { status, codes } = extractErrorCodes(error);
  if (codes.some((code) => BUSINESS_NOT_FOUND_RE.test(code))) return false;
  if (status === 404 || status === 405 || status === 501) return true;
  return codes.some((code) => UNSUPPORTED_CODE_RE.test(code));
}

export function formatArchiveSyncFailureToast(
  kind?: ArchiveFailureKind,
  locale: DocumentLocale = resolveActiveLocale(),
): string {
  if (locale === 'en') {
    return kind === 'unsupported'
      ? 'This gateway does not support cross-device archive sync; archives are saved locally.'
      : 'Archive saved locally; sync will retry later.';
  }
  return kind === 'unsupported'
    ? '当前网关不支持跨设备归档同步，归档仅保存在本机'
    : '归档已保存在本机，稍后重试同步';
}

export function getArchiveSyncCapability(): ArchiveSyncCapability {
  return cachedCapabilitySnapshot;
}

export function subscribeArchiveSyncCapability(listener: () => void): () => void {
  capabilityListeners.add(listener);
  return () => { capabilityListeners.delete(listener); };
}

export function useArchiveSyncCapability(): ArchiveSyncCapability {
  return useSyncExternalStore(
    subscribeArchiveSyncCapability,
    getArchiveSyncCapability,
    getArchiveSyncCapability,
  );
}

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
      const opId = typeof (entry as PendingEntry).opId === 'string' && (entry as PendingEntry).opId
        ? (entry as PendingEntry).opId
        : undefined;
      const importedOfflineToken = typeof (entry as PendingEntry).importedOfflineToken === 'string'
        ? (entry as PendingEntry).importedOfflineToken
        : undefined;
      const acked = (entry as PendingEntry).acked === true && Boolean(importedOfflineToken) ? true : undefined;
      result[k] = {
        archived: (entry as PendingEntry).archived,
        seq,
        ...(opId ? { opId } : {}),
        ...(importedOfflineToken ? { importedOfflineToken } : {}),
        ...(acked ? { acked } : {}),
      };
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
  const activeCapKey = activeCapabilityKey();
  if (activeCapKey && capabilityByScope.get(activeCapKey)?.status === 'unsupported') {
    cacheKeys(next);
    return;
  }
  const previous = readArchivedRemoteSessionKeys();
  const targetPendingKey = storageKey === LEGACY_KEY ? OFFLINE_PENDING_KEY : pendingKey();
  const changes = readPendingMap(targetPendingKey);
  const isOfflineTarget = targetPendingKey === OFFLINE_PENDING_KEY;
  let mutated = false;
  for (const key of previous) {
    if (!next.has(key)) {
      const token = isOfflineTarget ? undefined : changes[key]?.importedOfflineToken;
      changes[key] = isOfflineTarget
        ? { archived: false, seq: allocateSeq(changes), opId: createOfflineOpId() }
        : token
          ? { archived: false, seq: allocateSeq(changes), importedOfflineToken: token }
          : { archived: false, seq: allocateSeq(changes) };
      mutated = true;
    }
  }
  for (const key of next) {
    if (!previous.has(key)) {
      const token = isOfflineTarget ? undefined : changes[key]?.importedOfflineToken;
      changes[key] = isOfflineTarget
        ? { archived: true, seq: allocateSeq(changes), opId: createOfflineOpId() }
        : token
          ? { archived: true, seq: allocateSeq(changes), importedOfflineToken: token }
          : { archived: true, seq: allocateSeq(changes) };
      mutated = true;
    }
  }
  if (mutated) writeLocalJson(targetPendingKey, changes);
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
    if (entry.acked) continue;
    if (entry.archived) keys.add(key);
    else keys.delete(key);
  }
  const current = readArchivedRemoteSessionKeys();
  if (keys.size !== current.size || [...keys].some(key => !current.has(key))) cacheKeys(keys);
}

export async function flushArchiveChanges(): Promise<ArchiveFlushStatus> {
  const activeCap = activeCapabilityKey();
  if (activeCap && capabilityByScope.get(activeCap)?.status === 'unsupported') {
    if (Object.keys(readPendingMap()).length > 0) writeLocalJson(pendingKey(), {});
    return 'unsupported';
  }
  if (!shared || !sendPatch) return 'noop';
  const scope = shared.scope;
  const capKey = capabilityScopeKey(scope);
  if (sending.has(capKey)) return 'noop';
  const keyForUpload = pendingKey();
  const dispatched = readPendingMap(keyForUpload);
  const entries = Object.entries(dispatched).filter(([, entry]) => !entry.acked);
  if (!entries.length) return 'noop';
  const wireChanges: Changes = {};
  for (const [key, entry] of entries) wireChanges[key] = entry.archived;
  const resetGen = capabilityResetGen;
  sending.add(capKey);
  let stale = false;
  try {
    const result = await sendPatch(scope, wireChanges);
    if (resetGen !== capabilityResetGen) return 'noop';
    if (result.scope !== scope || !Array.isArray(result.keys) || !Number.isSafeInteger(result.revision)) throw new Error('invalid_archive_response');
    setScopeCapability(capKey, 'supported');
    const sameActive = scope === shared?.scope && capKey === activeCapabilityKey();
    if (sameActive || scopeOwnerCapKey.get(scope) === capKey) {
      const undurableKeys = reconcileFlushedOfflineTokens(LEGACY_KEY + '.' + scope, entries, readPendingMap);
      const remaining = readPendingMap(keyForUpload);
      for (const [key, entry] of entries) {
        if (remaining[key]?.seq !== entry.seq) continue;
        if (entry.importedOfflineToken && undurableKeys.has(key)) {
          remaining[key] = { ...entry, acked: true };
        } else {
          delete remaining[key];
        }
      }
      writeLocalJson(keyForUpload, remaining);
    }
    if (!sameActive) {
      stale = true;
      return 'synced';
    }
    applyShared(result);
    failed = false;
  } catch (error) {
    if (resetGen !== capabilityResetGen) return 'noop';
    if (scope !== shared?.scope || capKey !== activeCapabilityKey()) {
      stale = true;
      return 'noop';
    }
    if (isUnsupportedArchiveGatewayError(error)) {
      const { status, codes } = extractErrorCodes(error);
      const reason = codes[0] || (status ? `HTTP_${status}` : 'unsupported_endpoint');
      writeLocalJson(keyForUpload, {});
      setScopeCapability(capKey, 'unsupported', reason);
      if (!unsupportedNotifiedScopes.has(capKey)) {
        unsupportedNotifiedScopes.add(capKey);
        onFailure?.('unsupported');
      }
      return 'unsupported';
    }
    if (!failed) onFailure?.('failed');
    failed = true;
    return 'failed';
  } finally {
    if (resetGen === capabilityResetGen) {
      sending.delete(capKey);
      if (stale) {
        const activeCap = activeCapabilityKey();
        if (
          activeCap
          && !sending.has(activeCap)
          && !failed
          && capabilityByScope.get(activeCap)?.status !== 'unsupported'
          && Object.values(readPendingMap()).some((entry) => !entry.acked)
        ) {
          void flushArchiveChanges();
        }
      }
    }
  }
  await flushArchiveChanges();
  return 'synced';
}

export function syncRemoteArchives(
  snapshot: ArchiveSnapshot | null,
  runners: readonly { id: string }[],
  send: SendPatch,
  warn?: (kind?: ArchiveFailureKind) => void,
  gatewayOrigin?: string,
  accountScope?: string,
): Promise<ArchiveFlushStatus> | void {
  const nextOrigin = normalizeGatewayOrigin(gatewayOrigin);
  const nextAccount = accountScope?.trim() ?? '';
  if (snapshot === null) {
    if (!nextOrigin && !nextAccount) return disconnectArchiveSync();
    const legacyScope = legacyScopedKey(nextOrigin, nextAccount);
    const nextStorageKey = LEGACY_KEY + '.' + legacyScope;
    const storageChanged = nextStorageKey !== storageKey;
    shared = undefined;
    sendPatch = undefined;
    onFailure = warn;
    failed = false;
    activeGatewayOrigin = nextOrigin;
    activeScopeKey = legacyScope;
    if (storageChanged) {
      writeLocalJson(LAST_SCOPE, legacyScope);
      storageKey = nextStorageKey;
      memoryCache = null;
    }
    const migrated = migrateOfflinePendingToLegacyScope({
      storageKey,
      runners,
      readPendingMap,
      readArchivedKeys: readArchivedRemoteSessionKeys,
      onUpdatedCache: (trimmed) => { memoryCache = new Set(trimmed); },
    });
    if (Object.keys(readPendingMap()).length > 0) writeLocalJson(pendingKey(), {});
    const capKey = capabilityScopeKey(legacyScope, nextOrigin);
    setScopeCapability(capKey, 'unsupported', 'missing_archives_capability');
    refreshCapabilitySnapshot(true);
    if (!unsupportedNotifiedScopes.has(capKey)) {
      unsupportedNotifiedScopes.add(capKey);
      onFailure?.('unsupported');
    }
    if (storageChanged || migrated) notifyAll();
    return Promise.resolve('unsupported');
  }
  if (!snapshot?.scope || !Array.isArray(snapshot.keys) || !Number.isSafeInteger(snapshot.revision)) return;
  const originChanged = nextOrigin !== activeGatewayOrigin;
  const scopeChanged = shared?.scope !== snapshot.scope || activeScopeKey !== snapshot.scope;
  sendPatch = send;
  onFailure = warn;
  activeGatewayOrigin = nextOrigin;
  activeScopeKey = snapshot.scope;
  if (scopeChanged || originChanged) {
    if (scopeChanged) {
      writeLocalJson(LAST_SCOPE, snapshot.scope);
      storageKey = LEGACY_KEY + '.' + snapshot.scope;
      memoryCache = null;
    }
    failed = false;
    shared = undefined;
  }
  const capKey = capabilityScopeKey(snapshot.scope, nextOrigin);
  scopeOwnerCapKey.set(snapshot.scope, capKey);
  if (capabilityByScope.get(capKey)?.status === 'unsupported') {
    shared = snapshot;
    if (Object.keys(readPendingMap()).length > 0) writeLocalJson(pendingKey(), {});
    refreshCapabilitySnapshot(true);
    return Promise.resolve('unsupported');
  }
  // Import legacy marks only for an uninitialized server scope (effective revision === 0);
  // once authoritative state exists (revision > 0, including an already-accepted higher revision
  // on the same gateway and scope), prune superseded legacy keys without re-queueing.
  const effectiveRevision = shared ? Math.max(shared.revision, snapshot.revision) : snapshot.revision;
  if (effectiveRevision >= 0) {
    const activePendingKey = pendingKey();
    mergeOfflinePendingIntoScope({ storageKey, pendingKey: activePendingKey, runners, readPendingMap, allocateSeq });
    const enqueueLegacy = effectiveRevision === 0;
    importLegacyKeysFrom({
      sourceKey: LEGACY_KEY, storageKey, pendingKey: activePendingKey, runners, enqueue: enqueueLegacy, readPendingMap, allocateSeq,
    });
    if (nextOrigin || nextAccount) {
      importLegacyKeysFrom({
        sourceKey: LEGACY_KEY + '.' + legacyScopedKey(nextOrigin, nextAccount),
        storageKey,
        pendingKey: activePendingKey,
        runners,
        enqueue: enqueueLegacy,
        readPendingMap,
        allocateSeq,
      });
    }
  }
  const initial = !shared;
  applyShared(snapshot);
  refreshCapabilitySnapshot(true);
  if (initial || retryMirror) notifyAll();
  retryMirror = false;
  return flushArchiveChanges();
}

export function resetArchiveCapabilities(): void {
  capabilityResetGen += 1;
  sending.clear();
  applying.clear();
  resetImportedOfflineCache();
  if (capabilityByScope.size === 0 && unsupportedNotifiedScopes.size === 0) return;
  capabilityByScope.clear();
  unsupportedNotifiedScopes.clear();
  refreshCapabilitySnapshot(true);
}

export function disconnectArchiveSync(): void {
  const prevCapKey = activeCapabilityKey();
  if (prevCapKey) {
    capabilityByScope.delete(prevCapKey);
    unsupportedNotifiedScopes.delete(prevCapKey);
  }
  activeGatewayOrigin = '';
  activeScopeKey = '';
  if (storageKey === LEGACY_KEY) {
    const hadMemory = Boolean(memoryCache?.size);
    shared = undefined;
    sendPatch = undefined;
    memoryCache = null;
    refreshCapabilitySnapshot(true);
    if (hadMemory) notifyAll();
    return;
  }
  shared = undefined;
  sendPatch = undefined;
  writeLocalJson(LAST_SCOPE, '');
  storageKey = LEGACY_KEY;
  memoryCache = null;
  refreshCapabilitySnapshot(true);
  notifyAll();
}

export function resetArchivedRemoteSessionCacheForTests(): void {
  capabilityResetGen += 1;
  shared = undefined;
  sendPatch = undefined;
  onFailure = undefined;
  activeGatewayOrigin = '';
  activeScopeKey = '';
  storageKey = cachedKey();
  memoryCache = null;
  failed = false;
  retryMirror = false;
  nextMutationSeq = 0;
  sending.clear();
  applying.clear();
  resetImportedOfflineCache();
  capabilityByScope.clear();
  scopeOwnerCapKey.clear();
  unsupportedNotifiedScopes.clear();
  refreshCapabilitySnapshot(false);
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
  const origin = activeGatewayOrigin;
  const resetGen = capabilityResetGen;
  const isSameContext = () => (
    resetGen === capabilityResetGen
    && shared?.scope === scope
    && activeGatewayOrigin === origin
  );
  const previousKey = storageKey + '.native';
  const previous = new Set(readLocalJson<string[]>(previousKey, []));
  const next = new Set(keys);
  let changed = false;
  for (const item of items) {
    if (item.kind !== 'local' || !item.mirror) continue;
    const id = item.session.sessionId;
    const applyingKey = `${resetGen}:${origin}:${scope}:${id}`;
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
        if (!isSameContext()) return;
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
        if (isSameContext()) retryMirror = true;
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
  const capability = useArchiveSyncCapability();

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
    localOnly: capability.localOnly,
    syncStatus: capability.status,
    localOnlyReason: capability.reason,
    isArchived,
    archiveOne,
    unarchiveOne,
    archiveMany,
    unarchiveMany,
  };
}

registerPlatformTenantCacheResetHook(() => {
  disconnectArchiveSync();
  resetArchiveCapabilities();
});
