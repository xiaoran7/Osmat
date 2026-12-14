/**
 * Osmat v2.5.0 — Experience Continuity, Scroll Restoration, Per-Session Drafts,
 * View Transitions + Accessibility Focus Routing, Offline Awareness & Idempotency Guard (`experienceContinuity.ts`).
 * Author: Tanner
 */
import { useEffect, useState } from 'react';

export type PrimaryStageId = 'local' | 'dovet' | 'magpie';
export type SidebarTabId = 'osmat' | 'agenthub';

export interface PersistedStageState {
  stage: PrimaryStageId;
  sidebarTab: SidebarTabId;
  lastRemoteTarget: { runnerId: string; hubSessionId: string } | null;
}

const STAGE_STORAGE_KEY = 'osmat.v25.stage-state';
const DRAFTS_STORAGE_KEY = 'osmat.v25.session-drafts';
const SCROLL_STORAGE_KEY = 'osmat.v25.scroll-positions';
const MAX_STORED_DRAFTS = 36;
const MAX_SCROLL_ENTRIES = 48;

const memoryScrollMap = new Map<string, number>();
let scrollPersistTimer: number | null = null;
let scrollFlushBound = false;

export function flushPendingScrollPersistence(): void {
  if (scrollPersistTimer !== null) {
    globalThis.clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
  }
  if (memoryScrollMap.size === 0) return;
  safeSetStorage('session', SCROLL_STORAGE_KEY, JSON.stringify(Object.fromEntries(memoryScrollMap)));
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

function safeGetStorage(kind: 'local' | 'session', key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeSetStorage(kind: 'local' | 'session', key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    store?.setItem(key, value);
  } catch { /* ignore quota or private mode */ }
}

/* ==========================================================================
   1. Primary Stage Persistence & Cold-Start Restoration
   ========================================================================== */
export function readPersistedStageState(): PersistedStageState {
  const fallback: PersistedStageState = {
    stage: 'local',
    sidebarTab: 'osmat',
    lastRemoteTarget: null,
  };
  const raw = safeGetStorage('local', STAGE_STORAGE_KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Omit<Partial<PersistedStageState>, 'stage'> & { stage?: string };
    const wasLegacyAgentHub = parsed.stage === 'agenthub';
    const stage: PrimaryStageId =
      parsed.stage === 'dovet'
        ? 'dovet'
        : parsed.stage === 'magpie'
          ? 'magpie'
          : 'local';
    const sidebarTab: SidebarTabId =
      parsed.sidebarTab === 'agenthub' || wasLegacyAgentHub ? 'agenthub' : 'osmat';
    const tgt = parsed.lastRemoteTarget;
    const lastRemoteTarget =
      tgt && typeof tgt.runnerId === 'string' && tgt.runnerId && typeof tgt.hubSessionId === 'string' && tgt.hubSessionId
        ? { runnerId: tgt.runnerId, hubSessionId: tgt.hubSessionId }
        : null;
    return { stage, sidebarTab, lastRemoteTarget };
  } catch {
    return fallback;
  }
}

export function writePersistedStageState(next: PersistedStageState): void {
  safeSetStorage('local', STAGE_STORAGE_KEY, JSON.stringify(next));
}

/* ==========================================================================
   2. Per-Session Draft Persistence (Zero Viscosity / Zero Lost Input)
   ========================================================================== */
function readDraftMap(): Record<string, string> {
  const raw = safeGetStorage('local', DRAFTS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, string>;
  } catch {
    return {};
  }
}

export function readSessionDraft(scopeKey: string): string {
  if (!scopeKey) return '';
  const map = readDraftMap();
  return typeof map[scopeKey] === 'string' ? map[scopeKey]! : '';
}

export function writeSessionDraft(scopeKey: string, text: string): void {
  if (!scopeKey) return;
  const map = readDraftMap();
  if (!text) {
    if (!(scopeKey in map)) return;
    delete map[scopeKey];
  } else {
    map[scopeKey] = text;
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_DRAFTS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_STORED_DRAFTS)) {
        delete map[oldKey];
      }
    }
  }
  safeSetStorage('local', DRAFTS_STORAGE_KEY, JSON.stringify(map));
}

/* ==========================================================================
   3. Scroll Position Memory + SessionStorage Restoration
   ========================================================================== */
function hydrateScrollMap(): void {
  if (memoryScrollMap.size > 0) return;
  const raw = safeGetStorage('session', SCROLL_STORAGE_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, number>;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        memoryScrollMap.set(k, v);
      }
    }
  } catch { /* ignore */ }
}

export function saveScrollPosition(scopeKey: string, scrollTop: number): void {
  if (!scopeKey || !Number.isFinite(scrollTop)) return;
  hydrateScrollMap();
  memoryScrollMap.delete(scopeKey);
  memoryScrollMap.set(scopeKey, Math.max(0, Math.round(scrollTop)));
  while (memoryScrollMap.size > MAX_SCROLL_ENTRIES) {
    const first = memoryScrollMap.keys().next().value;
    if (first !== undefined) memoryScrollMap.delete(first);
    else break;
  }
  scheduleScrollPersistence();
}

export function readScrollPosition(scopeKey: string): number | null {
  if (!scopeKey) return null;
  hydrateScrollMap();
  const val = memoryScrollMap.get(scopeKey);
  return typeof val === 'number' ? val : null;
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
  };
}

/* ==========================================================================
   6. Offline-First Network Status Hook
   ========================================================================== */
export interface NetworkStatusState {
  online: boolean;
  lastChangedAt: number | null;
}

export function useNetworkStatus(): NetworkStatusState {
  const [status, setStatus] = useState<NetworkStatusState>(() => ({
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    lastChangedAt: null,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setStatus({ online: true, lastChangedAt: Date.now() });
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
