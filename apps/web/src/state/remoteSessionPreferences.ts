import { useSyncExternalStore } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import {
  parseSharedComposer, requestRemoteV3Json, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { isComposerPermission, type RemoteComposerChoice, type SharedComposer } from '../lib/composerPermissions';
import { composerKey } from './composerPreferences';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

type Patch = Partial<RemoteComposerChoice>;
type PatchField = keyof Patch;
type Session = Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'composer'>;
type Saved = Patch & { revision?: number };
type FieldTokens = Partial<Record<PatchField, number>>;

interface PendingEntry {
  patch: Patch;
  tokens: FieldTokens;
}

interface PendingStore {
  seq: number;
  entries: Record<string, PendingEntry>;
}

export interface RemotePreferenceScope {
  endpoint?: string;
  account?: string;
  gatewayEndpoint?: string;
  accountId?: string;
  explicitAccount?: boolean;
}

export type ComposerSyncStatus = 'unknown' | 'supported' | 'unsupported';

const PATCH_FIELDS: readonly PatchField[] = ['model', 'custom', 'effort', 'permissionMode'];
const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;
const UNSUPPORTED_CODE_RE = /^(?:HTTP_(?:404|405|501)|not_found|route_not_found|method_not_allowed|not_implemented|unsupported|unsupported_endpoint|capability_unsupported)$/i;

let activeScopeKey = 'default';
let activeExplicitAccount = false;
const scopeListeners = new Set<() => void>();
const inFlight = new Set<string>();
const capabilityByScope = new Map<string, ComposerSyncStatus>();
const capabilityListeners = new Set<() => void>();
let capabilityResetGen = 0;
let scopeGen = 0;

function notifyCapabilityListeners() {
  for (const listener of capabilityListeners) listener();
}

function setRemoteComposerCapability(scopeKey: string, status: ComposerSyncStatus) {
  if (capabilityByScope.get(scopeKey) === status) return;
  capabilityByScope.set(scopeKey, status);
  notifyCapabilityListeners();
}

function resolveExplicitAccount(scope?: RemotePreferenceScope | string): boolean {
  if (!scope) return false;
  if (typeof scope === 'string') {
    const trimmed = scope.trim();
    if (!trimmed || trimmed === 'default') return false;
    const sep = trimmed.lastIndexOf('::');
    const account = (sep >= 0 ? trimmed.slice(sep + 2) : trimmed).trim().toLowerCase();
    return Boolean(account && account !== 'anonymous' && account !== 'local');
  }
  if (typeof scope.explicitAccount === 'boolean') return scope.explicitAccount;
  const account = (scope.account ?? scope.accountId ?? '').trim().toLowerCase();
  return Boolean(account && account !== 'anonymous' && account !== 'local');
}

function notifyScopeListeners() {
  for (const listener of scopeListeners) listener();
}

export function normalizePreferenceScopeKey(scope?: RemotePreferenceScope | string): string {
  if (typeof scope === 'string') return scope.trim() || 'default';
  if (!scope) return activeScopeKey;
  const endpoint = (scope.endpoint ?? scope.gatewayEndpoint ?? '').trim().replace(/\/+$/, '').toLowerCase();
  const account = (scope.account ?? scope.accountId ?? '').trim();
  if (!endpoint && !account) return 'default';
  return `${endpoint}::${account}`;
}

export function getRemotePreferenceScope(): string {
  return activeScopeKey;
}

export function hasExplicitRemotePreferenceAccount(): boolean {
  return activeExplicitAccount;
}

export function setRemotePreferenceScope(scope?: RemotePreferenceScope | string): string {
  const nextScopeKey = normalizePreferenceScopeKey(scope);
  const nextExplicit = scope === undefined ? activeExplicitAccount : resolveExplicitAccount(scope);
  const scopeKeyChanged = nextScopeKey !== activeScopeKey;
  const explicitChanged = nextExplicit !== activeExplicitAccount;
  activeScopeKey = nextScopeKey;
  activeExplicitAccount = nextExplicit;
  if (scopeKeyChanged) {
    scopeGen += 1;
    inFlight.clear();
  }
  if (scopeKeyChanged || explicitChanged) notifyScopeListeners();
  if (scopeKeyChanged) notifyCapabilityListeners();
  return activeScopeKey;
}

export function subscribeRemotePreferenceScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => { scopeListeners.delete(listener); };
}

const getRemotePreferenceScopeSnapshot = () => `${activeScopeKey}\0${activeExplicitAccount ? '1' : '0'}`;

export function useRemotePreferenceScope(): string {
  useSyncExternalStore(
    subscribeRemotePreferenceScope,
    getRemotePreferenceScopeSnapshot,
    getRemotePreferenceScopeSnapshot,
  );
  return activeScopeKey;
}

export function getRemoteComposerSyncStatus(scope?: RemotePreferenceScope | string): ComposerSyncStatus {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  return capabilityByScope.get(scopeKey) ?? 'unknown';
}

export function subscribeRemoteComposerSyncStatus(listener: () => void): () => void {
  capabilityListeners.add(listener);
  return () => { capabilityListeners.delete(listener); };
}

export function useRemoteComposerSyncStatus(scope?: RemotePreferenceScope | string): ComposerSyncStatus {
  const scopeKey = scope === undefined ? undefined : normalizePreferenceScopeKey(scope);
  const getSnapshot = () => getRemoteComposerSyncStatus(scopeKey);
  return useSyncExternalStore(subscribeRemoteComposerSyncStatus, getSnapshot, getSnapshot);
}

export function resetRemoteComposerCapabilities(): void {
  capabilityResetGen += 1;
  inFlight.clear();
  if (capabilityByScope.size === 0) return;
  capabilityByScope.clear();
  notifyCapabilityListeners();
}

export function resetRemotePreferenceStateForTest() {
  const scopeChanged = activeScopeKey !== 'default' || activeExplicitAccount !== false;
  const capabilityChanged = activeScopeKey !== 'default' || capabilityByScope.size > 0;
  capabilityResetGen += 1;
  scopeGen += 1;
  activeScopeKey = 'default';
  activeExplicitAccount = false;
  inFlight.clear();
  capabilityByScope.clear();
  if (scopeChanged) notifyScopeListeners();
  if (capabilityChanged) notifyCapabilityListeners();
}

const pendingStorageKey = (scopeKey: string) => composerKey('pending', scopeKey);
const sessionStorageKey = (scopeKey: string, runnerId: string, hubSessionId: string) =>
  composerKey('session', scopeKey, runnerId, hubSessionId);
const pendingEntryId = (runnerId: string, hubSessionId: string) => `${runnerId}::${hubSessionId}`;

function sanitizePatch(raw: unknown): Patch {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: Patch = {};
  if (typeof src.model === 'string') out.model = src.model;
  if (typeof src.custom === 'boolean') out.custom = src.custom;
  if (typeof src.effort === 'string') out.effort = src.effort;
  if (isComposerPermission(src.permissionMode)) {
    out.permissionMode = src.permissionMode;
  }
  return out;
}

function readPendingStore(scopeKey: string): PendingStore {
  const raw = readLocalJson<unknown>(pendingStorageKey(scopeKey), null);
  if (!raw || typeof raw !== 'object') return { seq: 0, entries: {} };
  const record = raw as { seq?: unknown; entries?: unknown };
  if (typeof record.seq !== 'number' || !record.entries || typeof record.entries !== 'object') {
    return { seq: 0, entries: {} };
  }
  const entries: Record<string, PendingEntry> = {};
  let maxSeq = Number.isSafeInteger(record.seq) && record.seq >= 0 ? record.seq : 0;
  for (const [id, value] of Object.entries(record.entries as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const item = value as { patch?: unknown; tokens?: Record<string, unknown> };
    const patch = sanitizePatch(item.patch);
    if (!Object.keys(patch).length) continue;
    const tokens: FieldTokens = {};
    for (const field of PATCH_FIELDS) {
      if (patch[field] === undefined) continue;
      const tok = item.tokens?.[field];
      if (typeof tok === 'number' && Number.isSafeInteger(tok) && tok > 0) {
        tokens[field] = tok;
        if (tok > maxSeq) maxSeq = tok;
      } else {
        maxSeq += 1;
        tokens[field] = maxSeq;
      }
    }
    entries[id] = { patch, tokens };
  }
  return { seq: maxSeq, entries };
}

function writePendingStore(scopeKey: string, store: PendingStore) {
  writeLocalJson(pendingStorageKey(scopeKey), store);
}

function clearPendingStore(scopeKey: string) {
  const store = readPendingStore(scopeKey);
  if (Object.keys(store.entries).length > 0) {
    writePendingStore(scopeKey, { seq: store.seq, entries: {} });
  }
}

export function isUnsupportedComposerGatewayError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof err.status === 'number' ? err.status : undefined;
  const code = (typeof err.code === 'string' && err.code.trim())
    || (typeof err.message === 'string' ? err.message.trim() : '');
  // Business 404s (e.g. a single unbound session/device) must NEVER blacklist the whole gateway.
  if (BUSINESS_NOT_FOUND_RE.test(code)) return false;
  if (status === 405 || status === 501) return true;
  if (status === 404) return true;
  return UNSUPPORTED_CODE_RE.test(code);
}

export function getPendingPreferenceCount(scope?: RemotePreferenceScope | string): number {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  return Object.keys(readPendingStore(scopeKey).entries).length;
}

export function sessionChoice(session: Session, scope?: RemotePreferenceScope | string): Saved {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  const local = readLocalJson<Saved>(sessionStorageKey(scopeKey, session.runnerId, session.hubSessionId), {}) ?? {};
  const pendingPatch = readPendingStore(scopeKey).entries[pendingEntryId(session.runnerId, session.hubSessionId)]?.patch;
  const shared = session.composer;
  if (!shared || shared.revision < (local.revision ?? 0)) {
    return pendingPatch ? { ...local, ...pendingPatch } : local;
  }
  return { ...local, ...shared, ...pendingPatch };
}

export interface RememberRemoteSessionOptions {
  scope?: RemotePreferenceScope | string;
  composer?: SharedComposer | null;
  observeCapability?: boolean;
}

export function rememberRemoteSession(
  runnerId: string,
  hubSessionId: string,
  choice: RemoteComposerChoice,
  patch: Patch = choice,
  options?: RememberRemoteSessionOptions,
) {
  const scopeKey = options?.scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(options.scope);
  const key = sessionStorageKey(scopeKey, runnerId, hubSessionId);
  const existing = readLocalJson<Saved>(key, {}) ?? {};
  writeLocalJson(key, { ...choice, revision: existing.revision });

  if (options?.observeCapability) {
    if (options.composer === undefined) {
      setRemoteComposerCapability(scopeKey, 'unsupported');
      clearPendingStore(scopeKey);
    } else if (options.composer !== null) {
      setRemoteComposerCapability(scopeKey, 'supported');
    }
  }
  if (capabilityByScope.get(scopeKey) === 'unsupported') return;

  const cleanPatch = sanitizePatch(patch);
  if (!Object.keys(cleanPatch).length) return;
  const store = readPendingStore(scopeKey);
  const entryId = pendingEntryId(runnerId, hubSessionId);
  const entry: PendingEntry = store.entries[entryId] ?? { patch: {}, tokens: {} };
  for (const field of PATCH_FIELDS) {
    const val = cleanPatch[field];
    if (val === undefined) continue;
    store.seq += 1;
    (entry.patch as Record<string, unknown>)[field] = val;
    entry.tokens[field] = store.seq;
  }
  store.entries[entryId] = entry;
  writePendingStore(scopeKey, store);
}

function removeLocalItem(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.removeItem?.(key);
  } catch {
    /* ignore storage restrictions */
  }
}

export function migrateRemoteSessionPreference(
  runnerId: string,
  fromHubSessionId: string,
  toHubSessionId: string,
  scope?: RemotePreferenceScope | string,
): boolean {
  if (!runnerId || !fromHubSessionId || !toHubSessionId || fromHubSessionId === toHubSessionId) return false;
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  let migrated = false;

  const fromKey = sessionStorageKey(scopeKey, runnerId, fromHubSessionId);
  const toKey = sessionStorageKey(scopeKey, runnerId, toHubSessionId);
  const fromSaved = readLocalJson<Saved | null>(fromKey, null);
  if (fromSaved && typeof fromSaved === 'object' && !Array.isArray(fromSaved)) {
    migrated = true;
    const toSaved = readLocalJson<Saved | null>(toKey, null);
    const hasToSaved = Boolean(toSaved && typeof toSaved === 'object' && !Array.isArray(toSaved));
    const fromRev = typeof fromSaved.revision === 'number' && Number.isFinite(fromSaved.revision) ? fromSaved.revision : 0;
    const toRev = hasToSaved && typeof toSaved!.revision === 'number' && Number.isFinite(toSaved!.revision)
      ? toSaved!.revision
      : 0;
    if (Object.keys(fromSaved).length > 0 && (!hasToSaved || fromRev >= toRev)) {
      const merged: Saved = hasToSaved ? { ...toSaved!, ...fromSaved } : { ...fromSaved };
      if (fromSaved.revision !== undefined) {
        merged.revision = fromSaved.revision;
      } else if (hasToSaved && toSaved!.revision !== undefined) {
        merged.revision = toSaved!.revision;
      }
      writeLocalJson(toKey, merged);
    }
    removeLocalItem(fromKey);
  }

  const store = readPendingStore(scopeKey);
  const fromEntryId = pendingEntryId(runnerId, fromHubSessionId);
  const toEntryId = pendingEntryId(runnerId, toHubSessionId);
  const fromEntry = store.entries[fromEntryId];
  if (fromEntry) {
    migrated = true;
    const toEntry = store.entries[toEntryId];
    if (!toEntry) {
      store.entries[toEntryId] = fromEntry;
    } else {
      const mergedPatch: Patch = { ...toEntry.patch };
      const mergedTokens: FieldTokens = { ...toEntry.tokens };
      for (const field of PATCH_FIELDS) {
        const fromVal = fromEntry.patch[field];
        if (fromVal === undefined) continue;
        const fromTok = fromEntry.tokens[field] ?? 0;
        const toTok = toEntry.tokens[field] ?? 0;
        if (mergedPatch[field] === undefined || fromTok > toTok) {
          (mergedPatch as Record<string, unknown>)[field] = fromVal;
          mergedTokens[field] = fromTok;
        }
      }
      store.entries[toEntryId] = { patch: mergedPatch, tokens: mergedTokens };
    }
    delete store.entries[fromEntryId];
    writePendingStore(scopeKey, store);
  }

  return migrated;
}

export async function syncSessionChoice(
  session: Session,
  onFailure?: () => void,
  scope?: RemotePreferenceScope | string,
) {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  if (scopeKey !== activeScopeKey) return;
  const entryId = pendingEntryId(session.runnerId, session.hubSessionId);
  const lockKey = `${scopeKey}::${entryId}`;
  if (session.composer === undefined) {
    setRemoteComposerCapability(scopeKey, 'unsupported');
    clearPendingStore(scopeKey);
    return;
  }
  if (session.composer === null) {
    if (capabilityByScope.get(scopeKey) === 'unsupported') return;
  } else {
    setRemoteComposerCapability(scopeKey, 'supported');
  }
  if (inFlight.has(lockKey)) return;
  const initialEntry = readPendingStore(scopeKey).entries[entryId];
  if (!initialEntry || !Object.keys(initialEntry.patch).length) return;
  const sentPatch: Patch = { ...initialEntry.patch };
  const sentTokens: FieldTokens = { ...initialEntry.tokens };
  const resetGen = capabilityResetGen;
  const capturedScopeGen = scopeGen;
  const isStaleSync = () => (
    resetGen !== capabilityResetGen
    || scopeKey !== activeScopeKey
    || capturedScopeGen !== scopeGen
  );
  inFlight.add(lockKey);
  try {
    const path = `/sessions/${encodeURIComponent(session.runnerId)}/${encodeURIComponent(session.hubSessionId)}/composer`;
    const result = await requestRemoteV3Json<{ composer: SharedComposer }>(
      path, sentPatch, undefined, undefined, AbortSignal.timeout(12_000),
    );
    if (isStaleSync()) return;
    const shared = parseSharedComposer(result.composer);
    if (!shared) throw new Error('invalid_composer');
    setRemoteComposerCapability(scopeKey, 'supported');
    const store = readPendingStore(scopeKey);
    const currentEntry = store.entries[entryId];
    if (currentEntry) {
      const modelMatched = sentTokens.model !== undefined
        && currentEntry.tokens.model === sentTokens.model
        && (sentTokens.custom === undefined || currentEntry.tokens.custom === sentTokens.custom);
      if (modelMatched) {
        delete currentEntry.patch.model;
        delete currentEntry.tokens.model;
        delete currentEntry.patch.custom;
        delete currentEntry.tokens.custom;
      } else if (sentTokens.custom !== undefined && sentTokens.model === undefined && currentEntry.tokens.custom === sentTokens.custom) {
        delete currentEntry.patch.custom;
        delete currentEntry.tokens.custom;
      }
      for (const field of ['effort', 'permissionMode'] as const) {
        if (sentTokens[field] !== undefined && currentEntry.tokens[field] === sentTokens[field]) {
          delete currentEntry.patch[field];
          delete currentEntry.tokens[field];
        }
      }
      if (!Object.keys(currentEntry.patch).length) delete store.entries[entryId];
      writePendingStore(scopeKey, store);
    }
    const remainingPatch = store.entries[entryId]?.patch;
    const storageKey = sessionStorageKey(scopeKey, session.runnerId, session.hubSessionId);
    const cached = readLocalJson<Saved>(storageKey, {}) ?? {};
    const base = shared.revision < (cached.revision ?? 0) ? cached : { ...cached, ...shared };
    writeLocalJson(storageKey, remainingPatch ? { ...base, ...remainingPatch } : base);
  } catch (error) {
    if (isStaleSync()) return;
    if (isUnsupportedComposerGatewayError(error)) {
      setRemoteComposerCapability(scopeKey, 'unsupported');
      clearPendingStore(scopeKey);
      return;
    }
    onFailure?.();
    return;
  } finally {
    if (resetGen === capabilityResetGen && capturedScopeGen === scopeGen) {
      inFlight.delete(lockKey);
    }
  }
  if (isStaleSync()) return;
  if (readPendingStore(scopeKey).entries[entryId]) {
    await syncSessionChoice(session, onFailure, scopeKey);
  }
}

export function syncPendingChoices(sessions: readonly RemoteSessionInfo[], scope?: RemotePreferenceScope | string) {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  if (scopeKey !== activeScopeKey) return;
  if (sessions.length > 0) {
    if (sessions.some((session) => session.composer != null)) {
      setRemoteComposerCapability(scopeKey, 'supported');
    } else if (sessions.every((session) => session.composer === undefined)) {
      setRemoteComposerCapability(scopeKey, 'unsupported');
    }
  }
  if (capabilityByScope.get(scopeKey) === 'unsupported') {
    clearPendingStore(scopeKey);
    return;
  }
  const { entries } = readPendingStore(scopeKey);
  if (!Object.keys(entries).length) return;
  for (const session of sessions) {
    if (session.composer !== undefined && entries[pendingEntryId(session.runnerId, session.hubSessionId)]) {
      void syncSessionChoice(session, undefined, scopeKey);
    }
  }
}

registerPlatformTenantCacheResetHook(resetRemoteComposerCapabilities);
