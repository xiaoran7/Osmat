import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { registerPlatformTenantResetHook } from '../lib/platformCacheReset';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT, readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import { remoteQueuePath } from './useRemotePromptQueue';

export type SharedDraftSnapshot = { revision: number; text: string };
type Sync = { revision: number; dirty: boolean };

export interface DraftScopeIdentity {
  endpoint?: string;
  account?: string;
  explicitAccount?: boolean;
}

export type DraftEndpointCapability = 'unknown' | 'supported' | 'unsupported';
export type SharedDraftErrorKind = 'unsupported' | 'conflict' | 'auth' | 'network' | 'server';
export type SharedDraftStatus = 'disabled' | 'idle' | 'syncing' | 'synced' | 'conflict' | 'unsupported' | 'error';

export interface ClassifiedDraftError {
  kind: SharedDraftErrorKind;
  status?: number;
  code: string;
  remoteDraft?: SharedDraftSnapshot;
}

const DEFAULT_ENDPOINT_SCOPE = 'default';
const ANONYMOUS_ACCOUNT_SCOPE = 'anonymous';
const DRAFT_SYNC_KEY_PREFIX = 'osmat.draft-sync:';
const DRAFT_SYNC_LRU_KEY = 'osmat.draft-sync-lru';
const MAX_DRAFT_SYNC_ENTRIES = 64;
const DRAFT_POLL_INTERVAL_MS = 20_000;
const DRAFT_DEBOUNCE_MS = 650;
const DRAFT_TIMEOUT_MS = 12_000;
const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;
const UNSUPPORTED_CODE_RE = /^(HTTP_(404|405|501)|not_found|route_not_found|method_not_allowed|not_implemented|unsupported|draft_unsupported|capability_unsupported|unknown_action|invalid_action)$/i;

export function normalizeDraftEndpoint(endpoint?: string): string {
  const raw = (endpoint ?? '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_ENDPOINT_SCOPE;
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return raw.toLowerCase();
  }
}

export function normalizeDraftAccount(account?: string): string {
  const raw = (account ?? '').trim();
  return raw || ANONYMOUS_ACCOUNT_SCOPE;
}

export function hasExplicitDraftAccount(scope?: DraftScopeIdentity): boolean {
  if (typeof scope?.explicitAccount === 'boolean') return scope.explicitAccount;
  const normalized = normalizeDraftAccount(scope?.account);
  return normalized !== ANONYMOUS_ACCOUNT_SCOPE && normalized !== 'local';
}

export function buildDraftStorageKey(path: string, scope?: DraftScopeIdentity): string {
  return `${DRAFT_SYNC_KEY_PREFIX}${JSON.stringify([
    normalizeDraftEndpoint(scope?.endpoint),
    normalizeDraftAccount(scope?.account),
    path,
  ])}`;
}

function readDraftSyncState(storageKey: string): Sync | null {
  return readLocalJson<Sync | null>(storageKey, null);
}

function writeDraftSyncState(storageKey: string, value: Sync): void {
  writeLocalJson(storageKey, value);
  if (typeof window === 'undefined') return;
  let storage: Storage | undefined;
  try { storage = window.localStorage; } catch { return; }
  if (!storage) return;

  const tracked = readLocalJson<string[]>(DRAFT_SYNC_LRU_KEY, []).filter(
    (key) => typeof key === 'string' && key.startsWith(DRAFT_SYNC_KEY_PREFIX) && key !== storageKey,
  );
  const existingTracked = new Set<string>(tracked);
  const untrackedLegacy: string[] = [];
  if (typeof storage.length === 'number' && typeof storage.key === 'function') {
    try {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(DRAFT_SYNC_KEY_PREFIX) && key !== storageKey && !existingTracked.has(key)) {
          untrackedLegacy.push(key);
        }
      }
    } catch { /* ignore storage enumeration restrictions */ }
  }
  const ordered = [
    ...untrackedLegacy,
    ...tracked.filter((key) => {
      try { return storage!.getItem(key) !== null; } catch { return true; }
    }),
    storageKey,
  ];
  while (ordered.length > MAX_DRAFT_SYNC_ENTRIES) {
    const oldest = ordered.shift();
    if (!oldest) break;
    try { storage.removeItem?.(oldest); } catch { /* ignore */ }
  }
  writeLocalJson(DRAFT_SYNC_LRU_KEY, ordered);
}

function removeDraftSyncState(storageKey: string): void {
  if (typeof window === 'undefined') return;
  let storage: Storage | undefined;
  try { storage = window.localStorage; } catch { return; }
  if (!storage) return;
  try { storage.removeItem?.(storageKey); } catch { /* ignore */ }
  const tracked = readLocalJson<string[]>(DRAFT_SYNC_LRU_KEY, []);
  const nextTracked = tracked.filter((key) => typeof key === 'string' && key !== storageKey);
  if (nextTracked.length !== tracked.length) {
    writeLocalJson(DRAFT_SYNC_LRU_KEY, nextTracked);
  }
}

export function migrateSharedDraftSyncState(
  runnerId: string,
  fromHubSessionId: string,
  toHubSessionId: string,
  scope?: DraftScopeIdentity,
): boolean {
  if (!runnerId || !fromHubSessionId || !toHubSessionId || fromHubSessionId === toHubSessionId) return false;
  const fromKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: fromHubSessionId }), scope);
  const toKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: toHubSessionId }), scope);
  if (fromKey === toKey) return false;
  const fromSync = readDraftSyncState(fromKey);
  if (!fromSync || typeof fromSync !== 'object') return false;
  const fromRev = typeof fromSync.revision === 'number' && Number.isFinite(fromSync.revision) ? fromSync.revision : 0;
  const fromDirty = Boolean(fromSync.dirty);
  const toSync = readDraftSyncState(toKey);
  const hasToSync = Boolean(toSync && typeof toSync === 'object');
  const toRev = hasToSync && typeof toSync!.revision === 'number' && Number.isFinite(toSync!.revision)
    ? toSync!.revision
    : 0;
  const toDirty = hasToSync && Boolean(toSync!.dirty);

  removeDraftSyncState(fromKey);
  if (!hasToSync || fromRev >= toRev) {
    const nextDirty = hasToSync && toRev === fromRev ? (toDirty || fromDirty) : fromDirty;
    writeDraftSyncState(toKey, { revision: fromRev, dirty: nextDirty });
    bumpDraftEditGeneration(toKey);
  }
  return true;
}

export function legacySessionDraftScopeKey(session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>): string {
  return `ah:${session.runnerId}::${session.hubSessionId}`;
}

export function buildSessionDraftScopeKey(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
): string {
  return `ah:${JSON.stringify([
    normalizeDraftEndpoint(scope?.endpoint),
    normalizeDraftAccount(scope?.account),
    session.runnerId,
    session.hubSessionId,
  ])}`;
}

export function readScopedSessionDraft(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
): string {
  const scoped = readSessionDraft(buildSessionDraftScopeKey(session, scope));
  if (scoped) return scoped;
  if (hasExplicitDraftAccount(scope)) return '';
  return readSessionDraft(legacySessionDraftScopeKey(session));
}

export function clearScopedSessionDraft(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
  expectedText?: string,
): void {
  const scopedKey = buildSessionDraftScopeKey(session, scope);
  const scoped = readSessionDraft(scopedKey);
  if (expectedText !== undefined && scoped && scoped !== expectedText) return;
  writeSessionDraft(scopedKey, '');
  if (!hasExplicitDraftAccount(scope)) {
    writeSessionDraft(legacySessionDraftScopeKey(session), '');
  }
}

const endpointCapabilities = new Map<string, DraftEndpointCapability>();
const capabilityListeners = new Set<() => void>();
let capabilityResetGen = 0;
const draftEditGenerations = new Map<string, number>();
let nextDraftEditGeneration = 0;

function getDraftEditGeneration(storageKey: string): number {
  return draftEditGenerations.get(storageKey) ?? 0;
}

function bumpDraftEditGeneration(storageKey: string): number {
  nextDraftEditGeneration += 1;
  draftEditGenerations.set(storageKey, nextDraftEditGeneration);
  return nextDraftEditGeneration;
}

function markStorageKeyDirty(storageKey: string, ensureEntry: boolean): void {
  bumpDraftEditGeneration(storageKey);
  const existing = readDraftSyncState(storageKey);
  if (existing) {
    if (!existing.dirty) writeDraftSyncState(storageKey, { revision: existing.revision, dirty: true });
  } else if (ensureEntry) {
    writeDraftSyncState(storageKey, { revision: 0, dirty: true });
  }
}

export function markSharedDraftDirty(
  targetSession: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  draftScope?: DraftScopeIdentity,
  ensureEntry = true,
): void {
  markStorageKeyDirty(buildDraftStorageKey(remoteQueuePath(targetSession), draftScope), ensureEntry);
}

function notifyDraftCapabilityListeners(): void {
  for (const listener of capabilityListeners) listener();
}

export function getDraftEndpointCapability(endpoint?: string): DraftEndpointCapability {
  return endpointCapabilities.get(normalizeDraftEndpoint(endpoint)) ?? 'unknown';
}

export function setDraftEndpointCapability(endpoint: string | undefined, capability: DraftEndpointCapability): void {
  const key = normalizeDraftEndpoint(endpoint);
  if (endpointCapabilities.get(key) === capability) return;
  endpointCapabilities.set(key, capability);
  notifyDraftCapabilityListeners();
}

export function resetDraftEndpointCapabilities(): void {
  capabilityResetGen += 1;
  if (endpointCapabilities.size === 0) return;
  endpointCapabilities.clear();
  notifyDraftCapabilityListeners();
}

export function subscribeDraftEndpointCapability(listener: () => void): () => void {
  capabilityListeners.add(listener);
  return () => { capabilityListeners.delete(listener); };
}

export function useDraftEndpointCapability(endpoint?: string): DraftEndpointCapability {
  const normalized = normalizeDraftEndpoint(endpoint);
  const getSnapshot = () => getDraftEndpointCapability(normalized);
  return useSyncExternalStore(subscribeDraftEndpointCapability, getSnapshot, getSnapshot);
}

function extractDraftSnapshot(payload?: Record<string, unknown>): SharedDraftSnapshot | undefined {
  if (!payload) return undefined;
  const candidate = payload.draft && typeof payload.draft === 'object'
    ? (payload.draft as Record<string, unknown>)
    : payload;
  if (typeof candidate.text === 'string' && typeof candidate.revision === 'number' && Number.isFinite(candidate.revision)) {
    return { text: candidate.text, revision: candidate.revision };
  }
  return undefined;
}

export function classifyDraftError(error: unknown): ClassifiedDraftError {
  const errObj = error && typeof error === 'object'
    ? (error as { status?: unknown; code?: unknown; message?: unknown; name?: unknown; payload?: unknown })
    : null;
  const message = typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const code = (typeof errObj?.code === 'string' && errObj.code.trim()) || message;
  const statusFromMsg = /^HTTP_(\d{3})$/i.exec(code)?.[1];
  const status = typeof errObj?.status === 'number' ? errObj.status : (statusFromMsg ? Number(statusFromMsg) : undefined);
  const payload = errObj?.payload && typeof errObj.payload === 'object'
    ? (errObj.payload as Record<string, unknown>)
    : undefined;
  const remoteDraft = extractDraftSnapshot(payload);

  // Business 404s (e.g. an unbound session/device) must NEVER mark the whole gateway unsupported.
  if (BUSINESS_NOT_FOUND_RE.test(code)) {
    return { kind: 'server', status, code };
  }
  if (status === 404 || status === 405 || status === 501 || UNSUPPORTED_CODE_RE.test(code)) {
    return { kind: 'unsupported', status, code };
  }
  if (status === 409 || /^(HTTP_409|conflict|draft_conflict|revision_conflict|version_conflict|stale_revision)$/i.test(code)) {
    return { kind: 'conflict', status, code, remoteDraft };
  }
  if (status === 401 || status === 403 || code === 'authentication_required') {
    return { kind: 'auth', status, code };
  }
  if (
    error instanceof TypeError ||
    errObj?.name === 'AbortError' ||
    errObj?.name === 'TimeoutError' ||
    /network|fetch|timeout|abort|offline/i.test(code)
  ) {
    return { kind: 'network', status, code };
  }
  return { kind: 'server', status, code };
}

export function draftAction(local: string, remote: SharedDraftSnapshot, sync: Sync | null) {
  if (local === remote.text) return 'match';
  if (!sync) return !local ? 'pull' : !remote.revision ? 'push' : 'conflict';
  if (sync.revision === remote.revision) return sync.dirty ? 'push' : 'pull';
  return sync.dirty ? 'conflict' : 'pull';
}

export interface SharedDraftSyncEngineOptions {
  path: string;
  storageKey: string;
  endpoint: string;
  getText: () => string;
  setText: (value: string) => void;
  isInputActive?: () => boolean;
  onConflict: (draft: SharedDraftSnapshot | null) => void;
  onStatus: (status: SharedDraftStatus, errorKind: SharedDraftErrorKind | null) => void;
  requestFn?: (path: string, body: object) => Promise<SharedDraftSnapshot>;
  pollIntervalMs?: number;
  debounceMs?: number;
}

export function createSharedDraftSync(opts: SharedDraftSyncEngineOptions) {
  const {
    path, storageKey, endpoint, getText, setText, isInputActive, onConflict, onStatus,
    pollIntervalMs = DRAFT_POLL_INTERVAL_MS, debounceMs = DRAFT_DEBOUNCE_MS,
  } = opts;
  const request = opts.requestFn
    ?? ((reqPath: string, body: object) =>
      requestRemoteV3Json<SharedDraftSnapshot>(reqPath, body, undefined, undefined, AbortSignal.timeout(DRAFT_TIMEOUT_MS)));

  let active = true;
  let busy = false;
  let blocked = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deferredPullTimer: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let sync: Sync | null = null;

  const refreshFromStorage = (): Sync | null => {
    sync = readDraftSyncState(storageKey);
    return sync;
  };
  const remember = (revision: number, dirty: boolean) => {
    if (sync && sync.revision === revision && sync.dirty === dirty) return;
    sync = { revision, dirty };
    writeDraftSyncState(storageKey, sync);
  };
  const clearDeferredPull = () => {
    if (deferredPullTimer !== null) { clearTimeout(deferredPullTimer); deferredPullTimer = null; }
  };
  const clearTimers = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    clearDeferredPull();
    if (interval !== null) { clearInterval(interval); interval = null; }
  };
  const resetPollInterval = () => {
    if (!active || blocked || getDraftEndpointCapability(endpoint) === 'unsupported') return;
    if (interval !== null) clearInterval(interval);
    interval = setInterval(refresh, pollIntervalMs);
  };
  const schedule = () => {
    if (!active || blocked || getDraftEndpointCapability(endpoint) === 'unsupported') return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void reconcile(); }, debounceMs);
  };
  const scheduleDeferredPull = () => {
    if (!active || blocked || getDraftEndpointCapability(endpoint) === 'unsupported') return;
    clearDeferredPull();
    deferredPullTimer = setTimeout(() => {
      deferredPullTimer = null;
      if (!active || blocked) return;
      if (isInputActive?.()) {
        scheduleDeferredPull();
        return;
      }
      void reconcile();
    }, debounceMs);
  };
  const persistSavedRevision = (saved: SharedDraftSnapshot, initial: string, editGen: number): boolean => {
    if (typeof saved.text === 'string' && saved.text !== initial) return false;
    const latestStored = refreshFromStorage();
    if (latestStored && latestStored.revision > saved.revision) return true;
    const hasNewerEdit = getDraftEditGeneration(storageKey) !== editGen;
    const dirty = hasNewerEdit
      || getText() !== initial
      || Boolean(latestStored && latestStored.revision === saved.revision && latestStored.dirty);
    remember(saved.revision, dirty);
    return true;
  };
  const handleConflictSnapshot = (remote: SharedDraftSnapshot, initial: string) => {
    if (remote.text === initial) {
      remember(remote.revision, getText() !== initial);
      onConflict(null);
      onStatus('synced', null);
      return;
    }
    blocked = true;
    onConflict(remote);
    onStatus('conflict', null);
  };

  const reconcile = async () => {
    if (busy || !active || blocked) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (getDraftEndpointCapability(endpoint) === 'unsupported') {
      blocked = true;
      clearTimers();
      onStatus('unsupported', 'unsupported');
      return;
    }
    busy = true;
    clearDeferredPull();
    onStatus('syncing', null);
    const initial = getText();
    const editGen = getDraftEditGeneration(storageKey);
    const resetGen = capabilityResetGen;
    const currentSync = refreshFromStorage();
    let deferPull = false;
    try {
      if (currentSync !== null && currentSync.dirty) {
        const saved = await request(path, { action: 'save_draft', text: initial, revision: currentSync.revision });
        if (resetGen !== capabilityResetGen) return;
        const matched = persistSavedRevision(saved, initial, editGen);
        if (!active) return;
        setDraftEndpointCapability(endpoint, 'supported');
        if (!matched) {
          handleConflictSnapshot(saved, initial);
          return;
        }
        resetPollInterval();
        onConflict(null);
        onStatus('synced', null);
        return;
      }

      const remote = await request(path, { action: 'draft' });
      if (!active || resetGen !== capabilityResetGen) return;
      setDraftEndpointCapability(endpoint, 'supported');
      if (initial !== getText()) {
        const latestSync = refreshFromStorage();
        if (
          remote.text === initial
          && remote.revision > 0
          && (currentSync === null || currentSync.revision === 0)
          && (latestSync === null || latestSync.revision === 0)
        ) {
          remember(remote.revision, true);
        }
        return;
      }
      const action = draftAction(initial, remote, refreshFromStorage());
      if (action === 'conflict') {
        blocked = true;
        onConflict(remote);
        onStatus('conflict', null);
        return;
      }
      if (action === 'pull') {
        if (isInputActive?.()) {
          deferPull = true;
          onStatus('idle', null);
          return;
        }
        setText(remote.text);
        remember(remote.revision, false);
        onConflict(null);
        onStatus('synced', null);
        return;
      }
      if (action === 'push') {
        const saved = await request(path, { action: 'save_draft', text: initial, revision: remote.revision });
        if (resetGen !== capabilityResetGen) return;
        const matched = persistSavedRevision(saved, initial, editGen);
        if (!active) return;
        if (!matched) {
          handleConflictSnapshot(saved, initial);
          return;
        }
        onConflict(null);
        onStatus('synced', null);
        return;
      }
      remember(remote.revision, false);
      onConflict(null);
      onStatus('synced', null);
    } catch (error) {
      if (!active || resetGen !== capabilityResetGen) return;
      const classified = classifyDraftError(error);
      if (classified.kind === 'unsupported') {
        setDraftEndpointCapability(endpoint, 'unsupported');
        blocked = true;
        clearTimers();
        onConflict(null);
        onStatus('unsupported', 'unsupported');
        return;
      }
      if (classified.kind === 'conflict') {
        if (classified.remoteDraft) {
          handleConflictSnapshot(classified.remoteDraft, initial);
          return;
        }
        try {
          const remote = await request(path, { action: 'draft' });
          if (!active || resetGen !== capabilityResetGen) return;
          handleConflictSnapshot(remote, initial);
        } catch (followUp) {
          if (!active || resetGen !== capabilityResetGen) return;
          const next = classifyDraftError(followUp);
          onStatus(next.kind === 'unsupported' ? 'unsupported' : 'error', next.kind);
        }
        return;
      }
      onStatus('error', classified.kind);
    } finally {
      busy = false;
      if (active && !blocked && resetGen === capabilityResetGen) {
        if (initial !== getText()) schedule();
        else if (deferPull) scheduleDeferredPull();
      }
    }
  };

  const refresh = () => { void reconcile(); };
  const onPowerResumed = () => { if (isBrowserOnline()) refresh(); };
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== storageKey) return;
    sync = null;
  };
  const start = () => {
    refreshFromStorage();
    if (getDraftEndpointCapability(endpoint) === 'unsupported') {
      blocked = true;
      onStatus('unsupported', 'unsupported');
      return;
    }
    refresh();
    interval = setInterval(refresh, pollIntervalMs);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', refresh);
      window.addEventListener(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
      window.addEventListener('storage', onStorage);
    }
  };
  const notifyLocalChange = (hasConflict: boolean) => {
    clearDeferredPull();
    bumpDraftEditGeneration(storageKey);
    const current = refreshFromStorage();
    remember(current?.revision ?? 0, true);
    if (!hasConflict && !blocked) schedule();
  };
  const resolveKeepLocal = (revision: number) => {
    clearDeferredPull();
    bumpDraftEditGeneration(storageKey);
    remember(revision, true);
    blocked = false;
    onConflict(null);
    schedule();
  };
  const resolveUseRemote = (remote: SharedDraftSnapshot) => {
    clearDeferredPull();
    setText(remote.text);
    remember(remote.revision, false);
    blocked = false;
    onConflict(null);
    onStatus('synced', null);
  };
  const stop = () => {
    active = false;
    clearTimers();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', refresh);
      window.removeEventListener(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
      window.removeEventListener('storage', onStorage);
    }
  };

  return { start, stop, reconcile, notifyLocalChange, resolveKeepLocal, resolveUseRemote };
}

export function useSharedDraft(
  session: RemoteSessionInfo,
  enabled: boolean,
  text: string,
  setText: (value: string) => void,
  scope?: DraftScopeIdentity,
  isInputActive?: () => boolean,
) {
  const path = remoteQueuePath(session);
  const endpoint = normalizeDraftEndpoint(scope?.endpoint);
  const capability = useDraftEndpointCapability(endpoint);
  const storage = buildDraftStorageKey(path, scope);
  const [conflict, setConflict] = useState<SharedDraftSnapshot | null>(null);
  const [status, setStatus] = useState<SharedDraftStatus>(() =>
    !enabled ? 'disabled' : capability === 'unsupported' ? 'unsupported' : 'idle',
  );
  const [errorKind, setErrorKind] = useState<SharedDraftErrorKind | null>(null);
  const conflictRef = useRef<SharedDraftSnapshot | null>(null);
  conflictRef.current = conflict;
  const latest = useRef(text);
  const setTextRef = useRef(setText);
  setTextRef.current = setText;
  const isInputActiveRef = useRef(isInputActive);
  isInputActiveRef.current = isInputActive;
  const engineRef = useRef<ReturnType<typeof createSharedDraftSync> | null>(null);

  useEffect(() => {
    if (!enabled) {
      engineRef.current = null;
      latest.current = text;
      setConflict(null);
      setStatus('disabled');
      setErrorKind(null);
      return;
    }
    const engine = createSharedDraftSync({
      path,
      storageKey: storage,
      endpoint,
      getText: () => latest.current,
      setText: (next) => { latest.current = next; setTextRef.current(next); },
      isInputActive: () => Boolean(isInputActiveRef.current?.()),
      onConflict: setConflict,
      onStatus: (nextStatus, nextErrorKind) => { setStatus(nextStatus); setErrorKind(nextErrorKind); },
    });
    engineRef.current = engine;
    engine.start();
    return () => {
      engine.stop();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [enabled, endpoint, path, storage]);

  const change = useCallback((value: string) => {
    latest.current = value;
    const engine = engineRef.current;
    if (!enabled || !engine) {
      markStorageKeyDirty(storage, enabled);
      return;
    }
    engine.notifyLocalChange(Boolean(conflictRef.current));
  }, [enabled, storage]);

  useEffect(() => {
    if (latest.current !== text) change(text);
  }, [change, text]);

  const clear = useCallback(() => change(''), [change]);
  const keepLocal = useCallback(() => {
    const cur = conflictRef.current;
    if (cur) engineRef.current?.resolveKeepLocal(cur.revision);
  }, []);
  const useRemote = useCallback(() => {
    const cur = conflictRef.current;
    if (cur) engineRef.current?.resolveUseRemote(cur);
  }, []);

  const effectiveStatus: SharedDraftStatus = !enabled
    ? 'disabled'
    : capability === 'unsupported'
      ? 'unsupported'
      : status;

  return useMemo(
    () => ({ conflict, status: effectiveStatus, capability, errorKind, clear, keepLocal, useRemote }),
    [conflict, effectiveStatus, capability, errorKind, clear, keepLocal, useRemote],
  );
}

registerPlatformTenantResetHook('draftEndpointCapabilities', resetDraftEndpointCapabilities, 'after-storage');
