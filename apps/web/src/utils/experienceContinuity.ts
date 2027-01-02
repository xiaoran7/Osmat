/**
 * Osmat v2.5.0 — Experience Continuity, Scroll Restoration, Per-Session Drafts,
 * View Transitions + Accessibility Focus Routing, Offline Awareness & Idempotency Guard (`experienceContinuity.ts`).
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';

export type PrimaryStageId = 'local' | (string & {});

export interface PersistedStageState {
  stage: PrimaryStageId;
  lastRemoteTarget: { runnerId: string; hubSessionId: string } | null;
  lastLocalSessionId: string | null;
}

const STAGE_STORAGE_KEY = 'osmat.v25.stage-state';
const DRAFTS_STORAGE_KEY = 'osmat.v25.session-drafts';
const SCROLL_STORAGE_KEY = 'osmat.v25.scroll-positions';
const MAX_STORED_DRAFTS = 36;
const MAX_SCROLL_ENTRIES = 48;

export interface MessageAnchor { id: string | number; offset: number; blockIndex?: number; blockOffset?: number }
type ScrollPosition = number | { top: number; historyStart?: number; anchor?: MessageAnchor };
const memoryScrollMap = new Map<string, ScrollPosition>();
let scrollPersistTimer: number | null = null;
let scrollFlushBound = false;
let scrollDirty = false;

export type PreReleaseFlushHandler = () => void | Promise<void>;
const preReleaseFlushHandlers = new Set<PreReleaseFlushHandler>();

export function registerPreReleaseFlushHandler(handler: PreReleaseFlushHandler): () => void {
  preReleaseFlushHandlers.add(handler);
  return () => {
    preReleaseFlushHandlers.delete(handler);
  };
}

export function flushPreReleaseSync(): void {
  flushPendingScrollPersistence();
  for (const handler of Array.from(preReleaseFlushHandlers)) {
    try {
      const maybePromise = handler();
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        void (maybePromise as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      /* best-effort flush must never block window release */
    }
  }
}

export async function runPreReleaseFlush(timeoutMs = 180): Promise<void> {
  flushPendingScrollPersistence();
  const pending: Promise<unknown>[] = [];
  for (const handler of Array.from(preReleaseFlushHandlers)) {
    try {
      const result = handler();
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        pending.push(Promise.resolve(result).catch(() => undefined));
      }
    } catch {
      /* best-effort flush must never throw */
    }
  }
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = globalThis.setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== null) globalThis.clearTimeout(timer);
  }
}

export function flushPendingScrollPersistence(): void {
  if (scrollPersistTimer !== null) {
    globalThis.clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
  }
  if (!scrollDirty) {
    if (!scrollMapHydrated && (safeGetStorage('local', SCROLL_STORAGE_KEY) ?? safeGetStorage('session', SCROLL_STORAGE_KEY)) !== null) {
      return;
    }
    safeSetStorage('session', SCROLL_STORAGE_KEY, JSON.stringify(Object.fromEntries(memoryScrollMap)));
    return;
  }
  scrollDirty = false;
  const serialized = JSON.stringify(Object.fromEntries(memoryScrollMap));
  safeSetStorage('local', SCROLL_STORAGE_KEY, serialized);
  safeSetStorage('session', SCROLL_STORAGE_KEY, serialized);
}

function scheduleScrollPersistence(): void {
  if (typeof window === 'undefined') return;
  if (!scrollFlushBound) {
    scrollFlushBound = true;
    const onFlush = () => flushPendingScrollPersistence();
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onFlush, { passive: true });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) flushPendingScrollPersistence();
      });
    }
  }
  if (scrollPersistTimer !== null) {
    globalThis.clearTimeout(scrollPersistTimer);
  }
  scrollPersistTimer = Number(
    globalThis.setTimeout(() => {
      scrollPersistTimer = null;
      flushPendingScrollPersistence();
    }, 320),
  );
}

/**
 * Yields back to the browser main thread using `scheduler.yield()` when supported,
 * falling back to `setTimeout(0)` so long UI tasks stay below the 50ms INP budget
 * (per `modern-web-guidance: break-up-long-tasks`).
 */
export function yieldToMain(): Promise<void> {
  if (typeof globalThis !== 'undefined') {
    const sched = (globalThis as unknown as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (sched && typeof sched.yield === 'function') {
      return sched.yield();
    }
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export function safeGetStorage(kind: 'local' | 'session', key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function safeSetStorage(kind: 'local' | 'session', key: string, value: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/* ==========================================================================
   1. Primary Stage Persistence & Cold-Start Restoration
   ========================================================================== */
export function readPersistedStageState(): PersistedStageState {
  const fallback: PersistedStageState = {
    stage: 'local',
    lastRemoteTarget: null,
    lastLocalSessionId: null,
  };
  const raw = safeGetStorage('local', STAGE_STORAGE_KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Omit<Partial<PersistedStageState>, 'stage'> & { stage?: string };
    const rawStage = typeof parsed.stage === 'string' ? parsed.stage.trim() : '';
    const stage: PrimaryStageId =
      rawStage && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawStage)
        ? rawStage
        : 'local';
    const tgt = parsed.lastRemoteTarget;
    const lastRemoteTarget =
      tgt && typeof tgt.runnerId === 'string' && tgt.runnerId && typeof tgt.hubSessionId === 'string' && tgt.hubSessionId
        ? { runnerId: tgt.runnerId, hubSessionId: tgt.hubSessionId }
        : null;
    const rawLocalId = typeof parsed.lastLocalSessionId === 'string' ? parsed.lastLocalSessionId.trim() : '';
    return { stage, lastRemoteTarget, lastLocalSessionId: rawLocalId || null };
  } catch {
    return fallback;
  }
}

export function writePersistedStageState(next: PersistedStageState): void {
  const rawLocalId = typeof next.lastLocalSessionId === 'string' ? next.lastLocalSessionId.trim() : '';
  safeSetStorage('local', STAGE_STORAGE_KEY, JSON.stringify({
    stage: next.stage,
    lastRemoteTarget: next.lastRemoteTarget,
    lastLocalSessionId: rawLocalId || null,
  }));
}

/* ==========================================================================
   2. Per-Session Draft Persistence (Zero Viscosity / Zero Lost Input)
   ========================================================================== */
const persistedDraftMirror = new Map<string, string>();
let persistedDraftMirrorHydrated = false;
let draftMirrorRevision = 0;
let draftGlobalRevision = 0;
let draftInvalidationEpoch = 0;
let lastActiveDraft: { key: string; text: string; revision: number } | null = null;
const draftScopeRevisions = new Map<string, number>();
let boundDraftStorageWindow: Window | null = null;

function bumpDraftScopeRevision(scopeKey: string): void {
  draftMirrorRevision += 1;
  draftScopeRevisions.delete(scopeKey);
  draftScopeRevisions.set(scopeKey, draftMirrorRevision);
  if (draftScopeRevisions.size > MAX_STORED_DRAFTS * 4) {
    const oldest = draftScopeRevisions.keys().next().value;
    if (oldest !== undefined) draftScopeRevisions.delete(oldest);
  }
}

function getDraftScopeRevision(scopeKey: string): number {
  return Math.max(draftGlobalRevision, draftScopeRevisions.get(scopeKey) ?? 0);
}

function syncDraftMirrorFromMap(map: Record<string, string>): void {
  persistedDraftMirror.clear();
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string' && value) {
      persistedDraftMirror.set(key, value);
    }
  }
  persistedDraftMirrorHydrated = true;
}

function clearDraftMirrorCache(): void {
  persistedDraftMirror.clear();
  persistedDraftMirrorHydrated = false;
  draftMirrorRevision += 1;
  draftGlobalRevision = draftMirrorRevision;
  draftScopeRevisions.clear();
}

export function resetComposerDraftScope(): void {
  lastActiveDraft = null;
}

export function syncComposerDraftScope(
  nextScopeKey: string,
  currentText: string,
  setComposerText: (next: string) => void,
): void {
  const previous = lastActiveDraft;
  if (previous?.key === nextScopeKey) {
    if (previous.text !== currentText) {
      lastActiveDraft = { key: nextScopeKey, text: currentText, revision: getDraftScopeRevision(nextScopeKey) };
    }
    return;
  }
  if (previous && (previous.text !== currentText || previous.revision === getDraftScopeRevision(previous.key))) {
    writeSessionDraft(previous.key, currentText);
  }
  const restored = previous === null && currentText ? currentText : readSessionDraft(nextScopeKey);
  lastActiveDraft = { key: nextScopeKey, text: restored, revision: getDraftScopeRevision(nextScopeKey) };
  if (restored !== currentText) setComposerText(restored);
}

export function invalidateSessionDraftMirror(): void {
  clearDraftMirrorCache();
  lastActiveDraft = null;
  draftInvalidationEpoch += 1;
}

function parseDraftMap(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
}

function handleDraftStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== DRAFTS_STORAGE_KEY) return;
  if (event.key === null || event.newValue === null) {
    clearDraftMirrorCache();
    return;
  }
  // Only scopes the other tab actually changed become stale; unsaved input elsewhere must survive.
  const before = parseDraftMap(event.oldValue);
  const after = parseDraftMap(event.newValue);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) bumpDraftScopeRevision(key);
  }
  syncDraftMirrorFromMap(after);
}

function ensureDraftStorageListener(): void {
  if (boundDraftStorageWindow !== null || typeof window === 'undefined') return;
  if (typeof window.addEventListener !== 'function') return;
  boundDraftStorageWindow = window;
  window.addEventListener('storage', handleDraftStorageEvent);
}

export function resetSessionDraftCacheForTest(): void {
  if (boundDraftStorageWindow && typeof boundDraftStorageWindow.removeEventListener === 'function') {
    boundDraftStorageWindow.removeEventListener('storage', handleDraftStorageEvent);
  }
  boundDraftStorageWindow = null;
  persistedDraftMirror.clear();
  persistedDraftMirrorHydrated = false;
  draftMirrorRevision = 0;
  draftGlobalRevision = 0;
  draftInvalidationEpoch = 0;
  lastActiveDraft = null;
  draftScopeRevisions.clear();
}

function getMirroredSessionDraft(scopeKey: string): string {
  if (!scopeKey) return '';
  if (!persistedDraftMirrorHydrated) {
    readSessionDraft(scopeKey);
  }
  return persistedDraftMirror.get(scopeKey) ?? '';
}

function readDraftMap(): Record<string, string> {
  return parseDraftMap(safeGetStorage('local', DRAFTS_STORAGE_KEY));
}

export function readSessionDraft(scopeKey: string): string {
  if (!scopeKey) return '';
  ensureDraftStorageListener();
  const map = readDraftMap();
  syncDraftMirrorFromMap(map);
  return typeof map[scopeKey] === 'string' ? map[scopeKey]! : '';
}

export function writeSessionDraft(scopeKey: string, text: string): boolean {
  if (!scopeKey) return false;
  ensureDraftStorageListener();
  const map = readDraftMap();
  if (!text) {
    if (!(scopeKey in map)) {
      bumpDraftScopeRevision(scopeKey);
      syncDraftMirrorFromMap(map);
      return true;
    }
    delete map[scopeKey];
  } else {
    const existingKeys = Object.keys(map);
    if (
      map[scopeKey] === text &&
      existingKeys[existingKeys.length - 1] === scopeKey &&
      existingKeys.length <= MAX_STORED_DRAFTS
    ) {
      bumpDraftScopeRevision(scopeKey);
      syncDraftMirrorFromMap(map);
      return true;
    }
    delete map[scopeKey];
    map[scopeKey] = text;
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_DRAFTS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_STORED_DRAFTS)) {
        delete map[oldKey];
      }
    }
  }
  const wrote = safeSetStorage('local', DRAFTS_STORAGE_KEY, JSON.stringify(map));
  if (!wrote) {
    syncDraftMirrorFromMap(readDraftMap());
    return false;
  }
  bumpDraftScopeRevision(scopeKey);
  syncDraftMirrorFromMap(map);
  return true;
}

export function migrateSessionDraft(fromKey: string, toKey: string, overwriteIfPresent = false): boolean {
  if (!fromKey || !toKey || fromKey === toKey) return false;
  ensureDraftStorageListener();
  const map = readDraftMap();
  const source = typeof map[fromKey] === 'string' ? map[fromKey]! : '';
  if (!source) {
    syncDraftMirrorFromMap(map);
    return false;
  }
  const target = typeof map[toKey] === 'string' ? map[toKey]! : '';
  if (target && !overwriteIfPresent) {
    syncDraftMirrorFromMap(map);
    return false;
  }
  delete map[toKey];
  map[toKey] = source;
  delete map[fromKey];
  const keys = Object.keys(map);
  if (keys.length > MAX_STORED_DRAFTS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_STORED_DRAFTS)) {
      delete map[oldKey];
    }
  }
  const wrote = safeSetStorage('local', DRAFTS_STORAGE_KEY, JSON.stringify(map));
  if (!wrote) {
    syncDraftMirrorFromMap(readDraftMap());
    return false;
  }
  bumpDraftScopeRevision(fromKey);
  bumpDraftScopeRevision(toKey);
  syncDraftMirrorFromMap(map);
  return true;
}

export function useDraftPersistence(
  scopeKey: string,
  text: string,
  latest: { current: string },
  enabled = true,
) {
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const invalidationEpochRef = useRef(draftInvalidationEpoch);
  const scopeKeyRef = useRef(scopeKey);
  const pendingScopeTransitionRef = useRef(false);
  const migratedScopeRef = useRef<string | null>(null);
  const scopeSnapshotRef = useRef<{
    scopeKey: string;
    text: string;
    revision: number;
    awaitingScopeEdit: boolean;
  }>({
    scopeKey,
    text,
    revision: getDraftScopeRevision(scopeKey),
    awaitingScopeEdit: false,
  });
  if (scopeKeyRef.current !== scopeKey) {
    pendingScopeTransitionRef.current = true;
    if (migratedScopeRef.current !== scopeKey) migratedScopeRef.current = null;
  } else if (scopeSnapshotRef.current.text !== text) {
    migratedScopeRef.current = null;
    scopeSnapshotRef.current = {
      scopeKey,
      text,
      revision: getDraftScopeRevision(scopeKey),
      awaitingScopeEdit: false,
    };
  }
  scopeKeyRef.current = scopeKey;
  const timerRef = useRef<number | null>(null);

  const isInvalidated = () => invalidationEpochRef.current !== draftInvalidationEpoch;

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const flushScope = (targetScope: string, nextText: string) => {
    clearTimer();
    if (!targetScope || isInvalidated() || migratedScopeRef.current === targetScope) return;
    const snapshot = scopeSnapshotRef.current;
    if (snapshot.scopeKey !== targetScope) return;
    if (snapshot.awaitingScopeEdit && snapshot.text === nextText) {
      return;
    }
    if (snapshot.revision !== getDraftScopeRevision(targetScope) && snapshot.text === nextText) {
      return;
    }
    if (getMirroredSessionDraft(targetScope) === nextText) {
      return;
    }
    if (writeSessionDraft(targetScope, nextText)) {
      snapshot.text = nextText;
      snapshot.revision = getDraftScopeRevision(targetScope);
      snapshot.awaitingScopeEdit = false;
    }
  };

  const flush = () => {
    const currentScope = scopeKeyRef.current;
    if (!currentScope) return;
    flushScope(currentScope, latestRef.current.current);
  };

  useEffect(() => {
    if (!enabled || !scopeKey) return;
    const transitionedWhileMounted = pendingScopeTransitionRef.current;
    pendingScopeTransitionRef.current = false;
    invalidationEpochRef.current = draftInvalidationEpoch;
    readSessionDraft(scopeKey);
    scopeSnapshotRef.current = {
      scopeKey,
      text,
      revision: getDraftScopeRevision(scopeKey),
      awaitingScopeEdit: transitionedWhileMounted,
    };
    const onVisibility = () => {
      if (document.hidden) flush();
    };
    const unregisterPreRelease = registerPreReleaseFlushHandler(flush);
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      flushScope(
        scopeKey,
        scopeKeyRef.current === scopeKey ? latestRef.current.current : scopeSnapshotRef.current.text,
      );
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      unregisterPreRelease();
    };
  }, [scopeKey, enabled]);

  useEffect(() => {
    if (!enabled || !scopeKey) {
      clearTimer();
      return;
    }
    if (isInvalidated()) {
      clearTimer();
      invalidationEpochRef.current = draftInvalidationEpoch;
      scopeSnapshotRef.current = {
        scopeKey,
        text: '',
        revision: getDraftScopeRevision(scopeKey),
        awaitingScopeEdit: true,
      };
      return;
    }
    if (
      scopeSnapshotRef.current.scopeKey === scopeKey &&
      scopeSnapshotRef.current.awaitingScopeEdit &&
      scopeSnapshotRef.current.text === text
    ) {
      clearTimer();
      return;
    }
    if (migratedScopeRef.current === scopeKey) {
      clearTimer();
      return;
    }
    if (getMirroredSessionDraft(scopeKey) === text) {
      clearTimer();
      return;
    }
    clearTimer();
    timerRef.current = window.setTimeout(flush, 180);
    return clearTimer;
  }, [scopeKey, text, enabled]);

  const handleRef = useRef<{ markMigrated: () => void } | null>(null);
  if (!handleRef.current) {
    handleRef.current = {
      markMigrated: () => {
        clearTimer();
        migratedScopeRef.current = scopeKeyRef.current;
      },
    };
  }
  return handleRef.current;
}

/* ==========================================================================
   3. Scroll Position Memory + LocalStorage / SessionStorage Restoration
   ========================================================================== */
let scrollMapHydrated = false;

export function resetScrollMapCacheForTest(): void {
  if (scrollPersistTimer !== null) {
    globalThis.clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
  }
  memoryScrollMap.clear();
  scrollMapHydrated = false;
  scrollDirty = false;
}

function hydrateScrollMap(): void {
  if (scrollMapHydrated) return;
  scrollMapHydrated = true;
  const raw = safeGetStorage('local', SCROLL_STORAGE_KEY) ?? safeGetStorage('session', SCROLL_STORAGE_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, ScrollPosition>;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        memoryScrollMap.set(k, v);
      } else if (v && typeof v === 'object' && Number.isFinite(v.top) && v.top >= 0) {
        const { anchor, historyStart } = v;
        const validId = typeof anchor?.id === 'string' ? !!anchor.id : Number.isSafeInteger(anchor?.id);
        const validSubBlock = anchor
          && anchor.blockIndex !== undefined && Number.isSafeInteger(anchor.blockIndex) && anchor.blockIndex >= 0
          && anchor.blockOffset !== undefined && Number.isFinite(anchor.blockOffset);
        const normalizedAnchor = anchor && validId && Number.isFinite(anchor.offset)
          ? (validSubBlock
            ? { id: anchor.id, offset: anchor.offset, blockIndex: anchor.blockIndex, blockOffset: anchor.blockOffset }
            : { id: anchor.id, offset: anchor.offset })
          : undefined;
        memoryScrollMap.set(k, {
          top: v.top,
          historyStart: historyStart !== undefined && Number.isSafeInteger(historyStart) && historyStart >= 0 ? historyStart : undefined,
          anchor: normalizedAnchor,
        });
      }
    }
    while (memoryScrollMap.size > MAX_SCROLL_ENTRIES) {
      const first = memoryScrollMap.keys().next().value;
      if (first !== undefined) memoryScrollMap.delete(first);
      else break;
    }
  } catch { /* ignore */ }
}

export function saveScrollPosition(scopeKey: string, scrollTop: number | null, historyStart?: number, anchor?: MessageAnchor): void {
  if (!scopeKey || (scrollTop !== null && !Number.isFinite(scrollTop))) return;
  hydrateScrollMap();
  const removed = memoryScrollMap.delete(scopeKey);
  if (scrollTop === null) {
    if (removed) {
      scrollDirty = true;
      scheduleScrollPersistence();
    }
    return;
  }
  const top = Math.max(0, Math.round(scrollTop));
  memoryScrollMap.set(scopeKey, historyStart === undefined && !anchor ? top : { top, historyStart, anchor });
  while (memoryScrollMap.size > MAX_SCROLL_ENTRIES) {
    const first = memoryScrollMap.keys().next().value;
    if (first !== undefined) memoryScrollMap.delete(first);
    else break;
  }
  scrollDirty = true;
  scheduleScrollPersistence();
}

export function readScrollPosition(scopeKey: string): number | null {
  if (!scopeKey) return null;
  hydrateScrollMap();
  const val = memoryScrollMap.get(scopeKey);
  return typeof val === 'number' ? val : val?.top ?? null;
}

export function readHistoryStart(scopeKey: string): number | undefined {
  hydrateScrollMap();
  const val = memoryScrollMap.get(scopeKey);
  return typeof val === 'object' ? val.historyStart : undefined;
}

export function readMessageAnchor(scopeKey: string): MessageAnchor | undefined {
  hydrateScrollMap();
  const val = memoryScrollMap.get(scopeKey);
  return typeof val === 'object' ? val.anchor : undefined;
}

export function rekeyMessageAnchor(scopeKey: string, fromId: string, toId: string): void {
  if (fromId === toId) return;
  const anchor = readMessageAnchor(scopeKey);
  if (anchor?.id !== fromId) return;
  saveScrollPosition(scopeKey, readScrollPosition(scopeKey), readHistoryStart(scopeKey), { ...anchor, id: toId });
}

export function migrateScrollPosition(
  fromScopeKey: string,
  toScopeKey: string,
  transformAnchor?: (anchor: MessageAnchor) => MessageAnchor,
  overwriteIfPresent = false,
): boolean {
  if (!fromScopeKey || !toScopeKey || fromScopeKey === toScopeKey) return false;
  hydrateScrollMap();
  const source = memoryScrollMap.get(fromScopeKey);
  if (source === undefined || (!overwriteIfPresent && memoryScrollMap.has(toScopeKey))) return false;
  memoryScrollMap.delete(fromScopeKey);
  const nextValue =
    transformAnchor && typeof source === 'object' && source.anchor
      ? { ...source, anchor: transformAnchor(source.anchor) }
      : source;
  memoryScrollMap.set(toScopeKey, nextValue);
  while (memoryScrollMap.size > MAX_SCROLL_ENTRIES) {
    const first = memoryScrollMap.keys().next().value;
    if (first !== undefined) memoryScrollMap.delete(first);
    else break;
  }
  scrollDirty = true;
  scheduleScrollPersistence();
  return true;
}

export function clearScrollPositions(prefix: string): void {
  hydrateScrollMap();
  for (const key of memoryScrollMap.keys()) {
    if (key.startsWith(prefix)) saveScrollPosition(key, null);
  }
}

export function resetScrollPositionMemory(): void {
  if (scrollPersistTimer !== null) {
    globalThis.clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
  }
  memoryScrollMap.clear();
  scrollMapHydrated = false;
  scrollDirty = false;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem(SCROLL_STORAGE_KEY);
      window.sessionStorage?.removeItem(SCROLL_STORAGE_KEY);
    } catch { /* ignore */ }
  }
}

/* ==========================================================================
   4. Idempotency Guard (Deduplicates Double-Click / Concurrent Remote Actions)
   ========================================================================== */
export function createIdempotencyGuard(cooldownMs = 1200) {
  const inFlight = new Set<string>();
  const recentCompleted = new Map<string, number>();

  return {
    tryAcquire(key: string, now = Date.now()): boolean {
      if (inFlight.has(key)) return false;
      const lastDone = recentCompleted.get(key);
      if (lastDone !== undefined && now - lastDone < cooldownMs) return false;
      inFlight.add(key);
      return true;
    },
    release(key: string, succeeded: boolean, now = Date.now()): void {
      inFlight.delete(key);
      if (succeeded) {
        recentCompleted.set(key, now);
        if (recentCompleted.size > 64) {
          for (const [k, ts] of recentCompleted.entries()) {
            if (now - ts >= cooldownMs) recentCompleted.delete(k);
          }
        }
      }
    },
    isBusy(key: string): boolean {
      return inFlight.has(key);
    },
    clear(): void {
      inFlight.clear();
      recentCompleted.clear();
    },
  };
}

/* ==========================================================================
   6. Offline-First Network Status Hook
   ========================================================================== */
export const OSMAT_POWER_RESUMED_EVENT = 'osmat:power-resumed';

export function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export interface NetworkStatusState {
  online: boolean;
  lastChangedAt: number | null;
}

export function useNetworkStatus(): NetworkStatusState {
  const [status, setStatus] = useState<NetworkStatusState>(() => ({
    online: isBrowserOnline(),
    lastChangedAt: null,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      const online = isBrowserOnline();
      setStatus((prev) => (!online && !prev.online ? prev : { online, lastChangedAt: Date.now() }));
    };
    const onOffline = () => setStatus({ online: false, lastChangedAt: Date.now() });
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  return status;
}

registerPlatformTenantCacheResetHook(() => {
  resetScrollPositionMemory();
  invalidateSessionDraftMirror();
});
