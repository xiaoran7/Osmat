import { useSyncExternalStore } from 'react';
import {
  parseSharedComposer, requestRemoteV3Json, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import type { RemoteComposerChoice, SharedComposer } from '../lib/composerPermissions';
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
  gatewayEndpoint?: string;
  accountId?: string;
}

export type ComposerSyncStatus = 'unknown' | 'supported' | 'unsupported';

const LEGACY_PENDING_KEY = composerKey('pending');
const LEGACY_OWNER_KEY = composerKey('legacy-owner');
const PATCH_FIELDS: readonly PatchField[] = ['model', 'custom', 'effort', 'permissionMode'];
const UNSUPPORTED_HTTP_STATUSES = new Set([404, 405, 501]);

let activeScopeKey = 'default';
const inFlight = new Set<string>();
const capabilityByScope = new Map<string, ComposerSyncStatus>();
const statusListeners = new Set<() => void>();
let statusVersion = 0;

function notifyStatusListeners() {
  statusVersion += 1;
  for (const listener of statusListeners) {
    try { listener(); } catch { /* ignore listener errors */ }
  }
}

export function normalizePreferenceScopeKey(scope?: RemotePreferenceScope | string): string {
  if (typeof scope === 'string') {
    const trimmed = scope.trim();
    return trimmed || 'default';
  }
  if (!scope) return activeScopeKey;
  const endpoint = (scope.gatewayEndpoint ?? '').trim().replace(/\/+$/, '').toLowerCase();
  const account = (scope.accountId ?? '').trim();
  if (!endpoint && !account) return 'default';
  return `${endpoint}::${account}`;
}

export function getRemotePreferenceScope(): string {
  return activeScopeKey;
}

export function setRemotePreferenceScope(scope?: RemotePreferenceScope | string): string {
  const next = normalizePreferenceScopeKey(scope);
  if (next !== activeScopeKey) {
    activeScopeKey = next;
    notifyStatusListeners();
  }
  return activeScopeKey;
}

export function getRemoteComposerSyncStatus(scope?: RemotePreferenceScope | string): ComposerSyncStatus {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  return capabilityByScope.get(scopeKey) ?? 'unknown';
}

function setComposerSyncStatus(scopeKey: string, status: ComposerSyncStatus) {
  if ((capabilityByScope.get(scopeKey) ?? 'unknown') === status) return;
  capabilityByScope.set(scopeKey, status);
  notifyStatusListeners();
}

export function observeComposerSyncCapability(composer: SharedComposer | null | undefined, scope?: RemotePreferenceScope | string) {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  setComposerSyncStatus(scopeKey, composer === undefined ? 'unsupported' : 'supported');
}

export function subscribeRemoteComposerSyncStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

export function useRemoteComposerSyncCapability(scope?: RemotePreferenceScope | string): {
  scopeKey: string;
  status: ComposerSyncStatus;
  unsupported: boolean;
} {
  useSyncExternalStore(
    subscribeRemoteComposerSyncStatus,
    () => statusVersion,
    () => 0,
  );
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  const status = capabilityByScope.get(scopeKey) ?? 'unknown';
  return { scopeKey, status, unsupported: status === 'unsupported' };
}

export function remoteComposerSyncNotice(isEn: boolean): { title: string; detail: string; badge: string } {
  return isEn
    ? {
        title: 'Composer preference sync',
        detail: 'Older gateway detected: model, effort, and permission preferences stay on this device until the gateway is updated.',
        badge: 'Local only',
      }
    : {
        title: '模型与权限跨端同步',
        detail: '当前网关版本较旧，模型、思考强度与权限偏好仅保存在本机，升级网关后可跨设备同步。',
        badge: '仅本机保存',
      };
}

export function resetRemotePreferenceStateForTest() {
  activeScopeKey = 'default';
  inFlight.clear();
  capabilityByScope.clear();
  notifyStatusListeners();
}

const pendingStorageKey = (scopeKey: string) => composerKey('pending', scopeKey);
const sessionStorageKey = (scopeKey: string, runnerId: string, hubSessionId: string) =>
  composerKey('session', scopeKey, runnerId, hubSessionId);
const legacySessionStorageKey = (runnerId: string, hubSessionId: string) =>
  composerKey('session', runnerId, hubSessionId);
const pendingEntryId = (runnerId: string, hubSessionId: string) => `${runnerId}::${hubSessionId}`;

function canClaimLegacy(scopeKey: string): boolean {
  const owner = readLocalJson<string | null>(LEGACY_OWNER_KEY, null);
  return owner === null || owner === scopeKey;
}

function claimLegacy(scopeKey: string) {
  if (readLocalJson<string | null>(LEGACY_OWNER_KEY, null) === null) {
    writeLocalJson(LEGACY_OWNER_KEY, scopeKey);
  }
}

function sanitizePatch(raw: unknown): Patch {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: Patch = {};
  if (typeof src.model === 'string') out.model = src.model;
  if (typeof src.custom === 'boolean') out.custom = src.custom;
  if (typeof src.effort === 'string') out.effort = src.effort;
  if (src.permissionMode === 'auto' || src.permissionMode === 'bypassPermissions') {
    out.permissionMode = src.permissionMode;
  }
  return out;
}

function parseLegacyPendingKey(key: string): string | null {
  const prefix = 'osmat.composer.';
  if (!key.startsWith(prefix)) return null;
  try {
    const parsed = JSON.parse(key.slice(prefix.length)) as unknown;
    if (Array.isArray(parsed) && parsed[0] === 'session' && typeof parsed[1] === 'string' && typeof parsed[2] === 'string') {
      return pendingEntryId(parsed[1], parsed[2]);
    }
  } catch { /* ignore malformed legacy key */ }
  return null;
}

function normalizePendingStore(raw: unknown): PendingStore {
  if (!raw || typeof raw !== 'object') return { seq: 0, entries: {} };
  const record = raw as Record<string, unknown>;
  if (typeof record.seq === 'number' && record.entries && typeof record.entries === 'object') {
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
  // Legacy flat Record<legacyKey, Patch>
  let seq = 0;
  const entries: Record<string, PendingEntry> = {};
  for (const [key, value] of Object.entries(record)) {
    const entryId = parseLegacyPendingKey(key) ?? key;
    const patch = sanitizePatch(value);
    if (!Object.keys(patch).length) continue;
    const tokens: FieldTokens = {};
    for (const field of PATCH_FIELDS) {
      if (patch[field] !== undefined) {
        seq += 1;
        tokens[field] = seq;
      }
    }
    entries[entryId] = { patch, tokens };
  }
  return { seq, entries };
}

function readPendingStore(scopeKey: string): PendingStore {
  const scoped = readLocalJson<unknown>(pendingStorageKey(scopeKey), null);
  if (scoped !== null) return normalizePendingStore(scoped);
  if (!canClaimLegacy(scopeKey)) return { seq: 0, entries: {} };
  const legacy = readLocalJson<unknown>(LEGACY_PENDING_KEY, null);
  if (!legacy || typeof legacy !== 'object' || !Object.keys(legacy as object).length) {
    return { seq: 0, entries: {} };
  }
  const migrated = normalizePendingStore(legacy);
  claimLegacy(scopeKey);
  writeLocalJson(pendingStorageKey(scopeKey), migrated);
  return migrated;
}

function writePendingStore(scopeKey: string, store: PendingStore) {
  writeLocalJson(pendingStorageKey(scopeKey), store);
}

function readScopedSession(scopeKey: string, runnerId: string, hubSessionId: string): Saved {
  const scopedKey = sessionStorageKey(scopeKey, runnerId, hubSessionId);
  const scoped = readLocalJson<Saved | null>(scopedKey, null);
  if (scoped !== null) return scoped;
  if (!canClaimLegacy(scopeKey)) return {};
  const legacy = readLocalJson<Saved | null>(legacySessionStorageKey(runnerId, hubSessionId), null);
  if (!legacy || !Object.keys(legacy).length) return {};
  claimLegacy(scopeKey);
  writeLocalJson(scopedKey, legacy);
  return legacy;
}

function isUnsupportedGatewayError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const withStatus = error as { status?: unknown; message?: unknown };
  if (typeof withStatus.status === 'number' && UNSUPPORTED_HTTP_STATUSES.has(withStatus.status)) {
    return true;
  }
  const msg = typeof withStatus.message === 'string' ? withStatus.message : '';
  return /\bHTTP_(404|405|501)\b/.test(msg);
}

export function getPendingPreferenceCount(scope?: RemotePreferenceScope | string): number {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  return Object.keys(readPendingStore(scopeKey).entries).length;
}

export function sessionChoice(session: Session, scope?: RemotePreferenceScope | string): Saved {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  const local = readScopedSession(scopeKey, session.runnerId, session.hubSessionId);
  const pendingPatch = readPendingStore(scopeKey).entries[pendingEntryId(session.runnerId, session.hubSessionId)]?.patch;
  const shared = session.composer;
  if (!shared || shared.revision < (local?.revision ?? 0)) {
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
  const existing = readScopedSession(scopeKey, runnerId, hubSessionId);
  writeLocalJson(key, { ...choice, revision: existing?.revision });

  if (options?.observeCapability) {
    setComposerSyncStatus(scopeKey, options.composer === undefined ? 'unsupported' : 'supported');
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

export async function syncSessionChoice(
  session: Session,
  onFailure?: () => void,
  scope?: RemotePreferenceScope | string,
) {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  const entryId = pendingEntryId(session.runnerId, session.hubSessionId);
  const lockKey = `${scopeKey}::${entryId}`;
  if (session.composer === undefined) {
    setComposerSyncStatus(scopeKey, 'unsupported');
    return;
  }
  setComposerSyncStatus(scopeKey, 'supported');
  if (inFlight.has(lockKey)) return;
  const initialEntry = readPendingStore(scopeKey).entries[entryId];
  if (!initialEntry || !Object.keys(initialEntry.patch).length) return;
  const sentPatch: Patch = { ...initialEntry.patch };
  const sentTokens: FieldTokens = { ...initialEntry.tokens };
  inFlight.add(lockKey);
  try {
    const path = `/sessions/${encodeURIComponent(session.runnerId)}/${encodeURIComponent(session.hubSessionId)}/composer`;
    const result = await requestRemoteV3Json<{ composer: SharedComposer }>(
      path, sentPatch, undefined, undefined, AbortSignal.timeout(12_000),
    );
    const shared = parseSharedComposer(result.composer);
    if (!shared) throw new Error('invalid_composer');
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
    const cached = readScopedSession(scopeKey, session.runnerId, session.hubSessionId);
    const cachedRev = cached?.revision ?? 0;
    const base = shared.revision < cachedRev ? cached : { ...cached, ...shared };
    writeLocalJson(
      sessionStorageKey(scopeKey, session.runnerId, session.hubSessionId),
      remainingPatch ? { ...base, ...remainingPatch } : base,
    );
  } catch (error) {
    if (isUnsupportedGatewayError(error)) {
      setComposerSyncStatus(scopeKey, 'unsupported');
      const store = readPendingStore(scopeKey);
      if (store.entries[entryId]) {
        delete store.entries[entryId];
        writePendingStore(scopeKey, store);
      }
      return;
    }
    onFailure?.();
    return;
  } finally {
    inFlight.delete(lockKey);
  }
  if (readPendingStore(scopeKey).entries[entryId]) {
    await syncSessionChoice(session, onFailure, scopeKey);
  }
}

export function syncPendingChoices(sessions: readonly RemoteSessionInfo[], scope?: RemotePreferenceScope | string) {
  const scopeKey = scope === undefined ? activeScopeKey : normalizePreferenceScopeKey(scope);
  if (sessions.length > 0) {
    const anySupported = sessions.some((session) => session.composer !== undefined);
    setComposerSyncStatus(scopeKey, anySupported ? 'supported' : 'unsupported');
    if (!anySupported) return;
  }
  const { entries } = readPendingStore(scopeKey);
  if (!Object.keys(entries).length) return;
  for (const session of sessions) {
    if (session.composer !== undefined && entries[pendingEntryId(session.runnerId, session.hubSessionId)]) {
      void syncSessionChoice(session, undefined, scopeKey);
    }
  }
}
