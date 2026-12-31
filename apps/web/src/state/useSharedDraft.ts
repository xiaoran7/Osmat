import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  classifyDraftError,
  clearScopedSessionDraft,
  draftAction,
  getOrCreateDraftTabId,
  hasExplicitDraftAccount,
  hashDraftText,
  legacySessionDraftScopeKey,
  normalizeDraftAccount,
  normalizeDraftEndpoint,
  readDraftSyncState,
  readScopedSessionDraft,
  removeDraftSyncState,
  writeDraftSyncState,
  type ClassifiedDraftError,
  type DraftEndpointCapability,
  type DraftScopeIdentity,
  type DraftSyncMeta,
  type SharedDraftErrorKind,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../lib/sharedDraftStorage';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';
import { remoteQueuePath } from './useRemotePromptQueue';

export {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  classifyDraftError,
  clearScopedSessionDraft,
  draftAction,
  hasExplicitDraftAccount,
  legacySessionDraftScopeKey,
  normalizeDraftAccount,
  normalizeDraftEndpoint,
  readScopedSessionDraft,
  type ClassifiedDraftError,
  type DraftEndpointCapability,
  type DraftScopeIdentity,
  type SharedDraftErrorKind,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
};

type Sync = DraftSyncMeta;

const DRAFT_POLL_INTERVAL_MS = 20_000;
const DRAFT_DEBOUNCE_MS = 650;
const DRAFT_TIMEOUT_MS = 12_000;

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
    const ownerTabId = nextDirty ? (fromSync.ownerTabId ?? toSync?.ownerTabId) : undefined;
    const textHash = nextDirty ? (fromSync.textHash ?? toSync?.textHash) : undefined;
    writeDraftSyncState(toKey, {
      revision: fromRev,
      dirty: nextDirty,
      ...(ownerTabId ? { ownerTabId } : {}),
      ...(textHash ? { textHash } : {}),
    });
    bumpDraftEditGeneration(toKey);
  }
  return true;
}

const endpointCapabilities = new Map<string, DraftEndpointCapability>();
const inferredUnsupportedEndpoints = new Set<string>();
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

function markStorageKeyDirty(
  storageKey: string,
  ensureEntry: boolean,
  meta?: { ownerTabId?: string; textHash?: string },
): void {
  bumpDraftEditGeneration(storageKey);
  const existing = readDraftSyncState(storageKey);
  const nextMeta = {
    ...(meta?.ownerTabId ? { ownerTabId: meta.ownerTabId } : {}),
    ...(meta?.textHash ? { textHash: meta.textHash } : {}),
  };
  if (existing) {
    writeDraftSyncState(storageKey, { revision: existing.revision, dirty: true, ...nextMeta });
  } else if (ensureEntry) {
    writeDraftSyncState(storageKey, { revision: 0, dirty: true, ...nextMeta });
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
  inferredUnsupportedEndpoints.delete(key);
  if (endpointCapabilities.get(key) === capability) return;
  endpointCapabilities.set(key, capability);
  notifyDraftCapabilityListeners();
}

export function syncDraftEndpointCapabilityFromSnapshot(
  endpoint: string | undefined,
  snapshot: {
    gateway?: unknown;
    error?: unknown;
    archives?: unknown;
    sessions?: ReadonlyArray<{ composer?: unknown }>;
  },
): void {
  if (snapshot.gateway || snapshot.error || snapshot.archives === undefined) return;
  const key = normalizeDraftEndpoint(endpoint);
  const current = endpointCapabilities.get(key) ?? 'unknown';
  if (snapshot.archives === null) {
    const hasComposerField = Boolean(snapshot.sessions?.some((session) => session.composer !== undefined));
    if (!hasComposerField && current === 'unknown') {
      inferredUnsupportedEndpoints.add(key);
      endpointCapabilities.set(key, 'unsupported');
      notifyDraftCapabilityListeners();
    }
    return;
  }
  if (current === 'unsupported' && inferredUnsupportedEndpoints.has(key)) {
    inferredUnsupportedEndpoints.delete(key);
    endpointCapabilities.delete(key);
    notifyDraftCapabilityListeners();
  }
}

export function resetDraftEndpointCapabilities(): void {
  capabilityResetGen += 1;
  inferredUnsupportedEndpoints.clear();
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

export interface SharedDraftSyncEngineOptions {
  path: string;
  storageKey: string;
  endpoint: string;
  getText: () => string;
  setText: (value: string) => void;
  isInputActive?: () => boolean;
  onConflict: (draft: SharedDraftSnapshot | null) => void;
  onStatus: (status: SharedDraftStatus, errorKind: SharedDraftErrorKind | null) => void;
  requestFn?: (path: string, body: object, keepalive?: boolean) => Promise<SharedDraftSnapshot>;
  pollIntervalMs?: number;
  debounceMs?: number;
  tabId?: string;
}

export function createSharedDraftSync(opts: SharedDraftSyncEngineOptions) {
  const {
    path, storageKey, endpoint, getText, setText, isInputActive, onConflict, onStatus,
    pollIntervalMs = DRAFT_POLL_INTERVAL_MS, debounceMs = DRAFT_DEBOUNCE_MS,
  } = opts;
  const tabId = opts.tabId ?? getOrCreateDraftTabId();
  const request = opts.requestFn
    ?? ((reqPath: string, body: object, keepalive?: boolean) =>
      requestRemoteV3Json<SharedDraftSnapshot>(reqPath, body, undefined, undefined, AbortSignal.timeout(DRAFT_TIMEOUT_MS), keepalive));

  let active = true;
  let busy = false;
  let blocked = false;
  let localDirty = false;
  let pendingClearFlush = false;
  let localEditGen = 0;
  let baseRevision: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deferredPullTimer: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let sync: Sync | null = null;

  const isOtherTabDirty = (entry: Sync | null): boolean =>
    Boolean(entry?.dirty && entry.ownerTabId && entry.ownerTabId !== tabId);
  // Draft text can be evicted before its sync metadata. Only replay the edit that was recorded.
  const syncForText = (entry: Sync | null, text: string): Sync | null =>
    !localDirty && entry?.dirty && !isOtherTabDirty(entry) && entry.textHash && entry.textHash !== hashDraftText(text)
      ? null : entry;

  const refreshFromStorage = (): Sync | null => {
    sync = readDraftSyncState(storageKey);
    return sync;
  };
  const remember = (revision: number, dirty: boolean, meta?: { ownerTabId?: string; textHash?: string }) => {
    if (!dirty) {
      localDirty = false;
      pendingClearFlush = false;
      baseRevision = revision;
      const latest = readDraftSyncState(storageKey);
      if (isOtherTabDirty(latest) && latest!.revision >= revision) {
        sync = latest;
        return;
      }
      if (sync && sync.revision === revision && !sync.dirty && !sync.ownerTabId && !sync.textHash) return;
      sync = { revision, dirty: false };
      writeDraftSyncState(storageKey, sync);
      return;
    }
    const next: Sync = {
      revision,
      dirty: true,
      ...(meta?.ownerTabId ? { ownerTabId: meta.ownerTabId } : {}),
      ...(meta?.textHash ? { textHash: meta.textHash } : {}),
    };
    if (
      sync
      && sync.revision === next.revision
      && sync.dirty === next.dirty
      && sync.ownerTabId === next.ownerTabId
      && sync.textHash === next.textHash
    ) return;
    sync = next;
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
  const persistSavedRevision = (
    saved: SharedDraftSnapshot,
    initial: string,
    editGen: number,
    startedLocalEditGen: number,
  ): boolean => {
    if (typeof saved.text === 'string' && saved.text !== initial) return false;
    const latestStored = refreshFromStorage();
    if (latestStored && latestStored.revision > saved.revision) return true;
    const hasNewerLocalEdit = localEditGen !== startedLocalEditGen || getText() !== initial;
    const hasNewerUnmountedEdit = !active && getDraftEditGeneration(storageKey) !== editGen;
    const sameRevStoredDirty = Boolean(latestStored && latestStored.revision === saved.revision && latestStored.dirty);
    if (hasNewerLocalEdit) {
      localDirty = true;
      baseRevision = saved.revision;
      remember(saved.revision, true, {
        ...(active ? { ownerTabId: tabId, textHash: hashDraftText(getText()) } : {}),
      });
      return true;
    }
    if (hasNewerUnmountedEdit || sameRevStoredDirty) {
      localDirty = false;
      baseRevision = saved.revision;
      remember(saved.revision, true, {
        ...(latestStored?.ownerTabId ? { ownerTabId: latestStored.ownerTabId } : {}),
        ...(latestStored?.textHash ? { textHash: latestStored.textHash } : {}),
      });
      return true;
    }
    remember(saved.revision, false);
    return true;
  };
  const handleConflictSnapshot = (remote: SharedDraftSnapshot, initial: string) => {
    if (remote.text === initial) {
      const stillDirty = getText() !== initial;
      if (stillDirty) {
        localDirty = true;
        baseRevision = remote.revision;
        remember(remote.revision, true, { ownerTabId: tabId, textHash: hashDraftText(getText()) });
      } else {
        remember(remote.revision, false);
      }
      onConflict(null);
      onStatus('synced', null);
      return;
    }
    blocked = true;
    pendingClearFlush = false;
    onConflict(remote);
    onStatus('conflict', null);
  };

  const reconcile = async (allowHidden = false) => {
    if (busy || !active || blocked) return;
    if (!allowHidden && typeof document !== 'undefined' && document.hidden) return;
    if (getDraftEndpointCapability(endpoint) === 'unsupported') {
      blocked = true;
      pendingClearFlush = false;
      clearTimers();
      onStatus('unsupported', 'unsupported');
      return;
    }
    busy = true;
    clearDeferredPull();
    onStatus('syncing', null);
    const initial = getText();
    const editGen = getDraftEditGeneration(storageKey);
    const startedLocalEditGen = localEditGen;
    const resetGen = capabilityResetGen;
    const currentSync = syncForText(refreshFromStorage(), initial);
    let deferPull = false;
    try {
      if (localDirty || (currentSync?.dirty && !isOtherTabDirty(currentSync))) {
        const pushRevision = localDirty
          ? (currentSync?.dirty && currentSync.ownerTabId === tabId
            ? Math.max(baseRevision ?? 0, currentSync.revision)
            : (baseRevision ?? 0))
          : (currentSync?.revision ?? 0);
        if (allowHidden && initial === '') pendingClearFlush = false;
        const saved = initial === ''
          ? await request(path, { action: 'save_draft', text: initial, revision: pushRevision }, true)
          : await request(path, { action: 'save_draft', text: initial, revision: pushRevision });
        if (resetGen !== capabilityResetGen) return;
        const matched = persistSavedRevision(saved, initial, editGen, startedLocalEditGen);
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
        const knownRevision = Math.max(baseRevision ?? 0, currentSync?.revision ?? 0, latestSync?.revision ?? 0);
        if (
          remote.text === initial
          && !isOtherTabDirty(latestSync)
          && remote.revision > knownRevision
        ) {
          localDirty = true;
          baseRevision = remote.revision;
          remember(remote.revision, true, { ownerTabId: tabId, textHash: hashDraftText(getText()) });
        }
        return;
      }
      const latestSync = syncForText(refreshFromStorage(), initial);
      const otherTabDirty = !localDirty && isOtherTabDirty(latestSync);
      if (otherTabDirty && initial !== remote.text) {
        if (remote.revision === latestSync!.revision) {
          onStatus('idle', null);
          return;
        }
        if (latestSync!.textHash && latestSync!.textHash === hashDraftText(initial)) {
          blocked = true;
          pendingClearFlush = false;
          onConflict(remote);
          onStatus('conflict', null);
          return;
        }
      }
      const effectiveSync: Sync | null = localDirty
        ? { revision: baseRevision ?? 0, dirty: true }
        : otherTabDirty
          ? { revision: latestSync!.revision, dirty: false }
          : latestSync;
      const action = draftAction(initial, remote, effectiveSync);
      if (action === 'conflict') {
        blocked = true;
        pendingClearFlush = false;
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
        if (allowHidden && initial === '') pendingClearFlush = false;
        const saved = initial === ''
          ? await request(path, { action: 'save_draft', text: initial, revision: remote.revision }, true)
          : await request(path, { action: 'save_draft', text: initial, revision: remote.revision });
        if (resetGen !== capabilityResetGen) return;
        const matched = persistSavedRevision(saved, initial, editGen, startedLocalEditGen);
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
        pendingClearFlush = false;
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
          if (next.kind === 'unsupported') pendingClearFlush = false;
          onStatus(next.kind === 'unsupported' ? 'unsupported' : 'error', next.kind);
        }
        return;
      }
      onStatus('error', classified.kind);
    } finally {
      busy = false;
      if (active && !blocked && resetGen === capabilityResetGen) {
        if (pendingClearFlush && getText() === '') {
          pendingClearFlush = false;
          void reconcile(true);
        } else if (initial !== getText()) {
          schedule();
        } else if (deferPull) {
          scheduleDeferredPull();
        }
      } else {
        pendingClearFlush = false;
      }
    }
  };

  const refresh = () => { void reconcile(); };
  const onPowerResumed = () => { if (isBrowserOnline()) refresh(); };
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== storageKey) return;
    sync = null;
  };
  const flushClear = () => {
    if (!active || blocked || getDraftEndpointCapability(endpoint) === 'unsupported') return;
    if (getText() !== '') return;
    clearDeferredPull();
    if (timer !== null) { clearTimeout(timer); timer = null; }
    const clearHash = hashDraftText('');
    if (!localDirty || sync?.ownerTabId !== tabId || sync?.textHash !== clearHash) {
      localEditGen += 1;
      bumpDraftEditGeneration(storageKey);
      const current = refreshFromStorage();
      if (!localDirty && current && !isOtherTabDirty(current)) baseRevision = current.revision;
      localDirty = true;
      remember(baseRevision ?? current?.revision ?? 0, true, { ownerTabId: tabId, textHash: clearHash });
    }
    if (busy) {
      pendingClearFlush = true;
      return;
    }
    void reconcile(true);
  };
  const onPageHide = () => {
    if (localDirty && getText() === '') flushClear();
  };
  const start = () => {
    const stored = refreshFromStorage();
    if (stored && !isOtherTabDirty(stored)) baseRevision = stored.revision;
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
      window.addEventListener('pagehide', onPageHide);
    }
  };
  const notifyLocalChange = (hasConflict: boolean) => {
    clearDeferredPull();
    const currentText = getText();
    if (currentText !== '') pendingClearFlush = false;
    localEditGen += 1;
    bumpDraftEditGeneration(storageKey);
    const current = refreshFromStorage();
    if (!localDirty && current && !isOtherTabDirty(current)) {
      baseRevision = current.revision;
    }
    localDirty = true;
    const rev = baseRevision ?? (current && !isOtherTabDirty(current) ? current.revision : 0);
    remember(rev, true, { ownerTabId: tabId, textHash: hashDraftText(currentText) });
    if (!hasConflict && !blocked) schedule();
  };
  const resolveKeepLocal = (revision: number) => {
    clearDeferredPull();
    pendingClearFlush = false;
    localEditGen += 1;
    bumpDraftEditGeneration(storageKey);
    localDirty = true;
    baseRevision = revision;
    remember(revision, true, { ownerTabId: tabId, textHash: hashDraftText(getText()) });
    blocked = false;
    onConflict(null);
    schedule();
  };
  const resolveUseRemote = (remote: SharedDraftSnapshot) => {
    clearDeferredPull();
    pendingClearFlush = false;
    setText(remote.text);
    remember(remote.revision, false);
    blocked = false;
    onConflict(null);
    onStatus('synced', null);
  };
  const stop = () => {
    active = false;
    pendingClearFlush = false;
    clearTimers();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', refresh);
      window.removeEventListener(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pagehide', onPageHide);
    }
  };

  return { start, stop, reconcile, notifyLocalChange, resolveKeepLocal, resolveUseRemote, flushClear };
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
      markStorageKeyDirty(storage, enabled, {
        ownerTabId: getOrCreateDraftTabId(),
        textHash: hashDraftText(value),
      });
      return;
    }
    engine.notifyLocalChange(Boolean(conflictRef.current));
  }, [enabled, storage]);

  useEffect(() => {
    if (latest.current !== text) change(text);
  }, [change, text]);

  const clear = useCallback(() => {
    change('');
    engineRef.current?.flushClear();
  }, [change]);
  const flushClear = useCallback(() => {
    latest.current = '';
    const engine = engineRef.current;
    if (!enabled || !engine) {
      markStorageKeyDirty(storage, enabled, {
        ownerTabId: getOrCreateDraftTabId(),
        textHash: hashDraftText(''),
      });
      return;
    }
    engine.flushClear();
  }, [enabled, storage]);
  const restoreLocal = useCallback((value: string) => {
    change(value);
  }, [change]);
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
    () => ({ conflict, status: effectiveStatus, capability, errorKind, clear, flushClear, restoreLocal, keepLocal, useRemote }),
    [conflict, effectiveStatus, capability, errorKind, clear, flushClear, restoreLocal, keepLocal, useRemote],
  );
}

registerPlatformTenantCacheResetHook(resetDraftEndpointCapabilities);
