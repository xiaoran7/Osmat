/**
 * Osmat — Browser-Local Storage Recovery, Session Normalization & Quota Compaction (`localStorageRecovery.ts`).
 * Extracted as a cohesive module under `apps/web/src/state/` to keep `productAndroidBridge.ts`,
 * `productSseClient.ts`, and `productApiClient.ts` strictly <= 800 lines.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import { normalizeSessionRecord, normalizeSessionsList } from './productSessionTree';

export { normalizeSessionRecord, normalizeSessionsList };

const SESSIONS_STORAGE_KEY = 'osmat.v2.sessions';
const BOOTSTRAP_SWR_STORAGE_KEY = 'osmat.v25.bootstrap-swr';
const MAX_COMPACTION_PASSES = 32;

export const OSMAT_LOCAL_STORAGE_QUOTA_EVENT = 'osmat:local-storage-quota-exceeded';

export type LocalJsonWriteStatus = 'saved' | 'compacted' | 'quota_exceeded' | 'unavailable' | 'error';

export interface LocalJsonWriteResult {
  ok: boolean;
  status: LocalJsonWriteStatus;
  key: string;
  compactedSessions?: number;
  compactedEntries?: number;
  error?: unknown;
}

export interface LocalJsonWriteOptions {
  activeSessionId?: string;
  silentQuotaWarning?: boolean;
}

export interface LocalStorageQuotaWarningDetail {
  key: string;
  activeSessionId?: string;
}

export interface SessionCompactionResult {
  sessions: PersistentChatSession[];
  compactedSessions: number;
  compactedEntries: number;
  evictedSessions: number;
  freedBytes: number;
}

type QuotaWarningListener = (detail: LocalStorageQuotaWarningDetail) => void;
const quotaWarningListeners = new Set<QuotaWarningListener>();

export function onLocalStorageQuotaWarning(listener: QuotaWarningListener): () => void {
  quotaWarningListeners.add(listener);
  return () => {
    quotaWarningListeners.delete(listener);
  };
}

export function emitLocalStorageQuotaWarning(detail: LocalStorageQuotaWarningDetail): void {
  for (const listener of quotaWarningListeners) {
    try {
      listener(detail);
    } catch {
      /* isolate listener errors */
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent<LocalStorageQuotaWarningDetail>(OSMAT_LOCAL_STORAGE_QUOTA_EVENT, { detail }));
    } catch {
      /* ignore non-DOM environments */
    }
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
  if (e.code === 22 || e.code === 1014) return true;
  if (typeof e.message === 'string' && /quota/i.test(e.message)) return true;
  return false;
}

export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  return !trimmed || trimmed === 'New Session' || trimmed === '新建对话' || trimmed === 'Untitled';
}

function estimateJsonSize(value: unknown): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

/**
 * Deterministically compacts older unpinned, non-active sessions to reclaim `localStorage` space.
 * Stage 1 clears entries of oldest unpinned non-active sessions (oldest `updatedAt` first,
 * tie-broken by largest serialized size, then `sessionId`).
 * Stage 2 evicts oldest unpinned non-active sessions if Stage 1 did not free enough bytes.
 * Never compacts or evicts pinned sessions or the active session.
 */
export function compactSessionsForQuota(
  list: PersistentChatSession[],
  activeSessionId?: string,
): SessionCompactionResult {
  const normalized = normalizeSessionsList(list);
  const totalBytes = estimateJsonSize(normalized);
  const activeSession = activeSessionId ? normalized.find((s) => s.sessionId === activeSessionId) : undefined;
  const targetFreeBytes = Math.max(Math.ceil(totalBytes * 0.35), activeSession ? estimateJsonSize(activeSession) : 0, 1);

  const candidates = normalized
    .map((session, index) => ({
      session,
      index,
      sizeBytes: estimateJsonSize(session),
      entriesBytes: session.entries.length > 0 ? estimateJsonSize(session.entries) : 0,
    }))
    .filter((c) => !c.session.pinned && c.session.sessionId !== activeSessionId)
    .sort((a, b) => {
      const aUpdated = a.session.updatedAt || '';
      const bUpdated = b.session.updatedAt || '';
      if (aUpdated !== bUpdated) return aUpdated < bUpdated ? -1 : 1;
      if (a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
      return a.session.sessionId < b.session.sessionId ? -1 : a.session.sessionId > b.session.sessionId ? 1 : 0;
    });

  if (candidates.length === 0) {
    return { sessions: normalized, compactedSessions: 0, compactedEntries: 0, evictedSessions: 0, freedBytes: 0 };
  }

  const next = [...normalized];
  const compactedIndices = new Set<number>();
  const evictedIndices = new Set<number>();
  let freedBytes = 0;
  let compactedEntries = 0;

  // Stage 1: trim entries from oldest unpinned non-active sessions that have entries
  for (const candidate of candidates) {
    if (freedBytes >= targetFreeBytes) break;
    if (candidate.session.entries.length === 0) continue;
    compactedEntries += candidate.session.entries.length;
    freedBytes += Math.max(candidate.entriesBytes - 2, 1);
    compactedIndices.add(candidate.index);
    next[candidate.index] = {
      ...candidate.session,
      entries: [],
      activeLeafId: null,
    };
  }

  // Stage 2: evict oldest unpinned non-active sessions if still short of target
  if (freedBytes < targetFreeBytes) {
    for (const candidate of candidates) {
      if (freedBytes >= targetFreeBytes) break;
      evictedIndices.add(candidate.index);
      const residualBytes = compactedIndices.has(candidate.index)
        ? Math.max(candidate.sizeBytes - candidate.entriesBytes, 1)
        : Math.max(candidate.sizeBytes, 1);
      freedBytes += residualBytes;
    }
  }

  const finalSessions = evictedIndices.size > 0
    ? next.filter((_, idx) => !evictedIndices.has(idx))
    : next;
  const touchedCount = new Set<number>([...compactedIndices, ...evictedIndices]).size;

  return {
    sessions: finalSessions,
    compactedSessions: touchedCount,
    compactedEntries,
    evictedSessions: evictedIndices.size,
    freedBytes,
  };
}

function evictBootstrapSwrCache(): boolean {
  try {
    if (window.localStorage.getItem(BOOTSTRAP_SWR_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(BOOTSTRAP_SWR_STORAGE_KEY);
      return true;
    }
  } catch {
    /* ignore storage removal failures so recovery can still escalate */
  }
  return false;
}

function recordTouchedSessionIds(
  before: PersistentChatSession[],
  after: PersistentChatSession[],
  touchedIds: Set<string>,
): void {
  const afterById = new Map<string, PersistentChatSession>();
  for (const session of after) {
    afterById.set(session.sessionId, session);
  }
  for (const session of before) {
    const next = afterById.get(session.sessionId);
    if (!next || next.entries.length < session.entries.length) {
      touchedIds.add(session.sessionId);
    }
  }
}

type AuxiliaryRecoveryOutcome =
  | { kind: 'saved'; compactedSessions: number; compactedEntries: number }
  | { kind: 'error'; error: unknown }
  | { kind: 'quota_exceeded'; compactedSessions: number; compactedEntries: number; error: unknown };

interface SessionCompactionCandidate {
  serialized: string;
  compactedSessions: number;
  compactedEntries: number;
}

function buildSessionCompactionCandidates(
  initialSessions: PersistentChatSession[],
  initialLength: number,
  activeSessionId?: string,
): SessionCompactionCandidate[] {
  const candidates: SessionCompactionCandidate[] = [];
  const touchedSessionIds = new Set<string>();
  let currentSessions = initialSessions;
  let prevLength = initialLength;
  let compactedEntries = 0;

  for (let pass = 0; pass < MAX_COMPACTION_PASSES; pass += 1) {
    const compacted = compactSessionsForQuota(currentSessions, activeSessionId);
    if (compacted.compactedSessions === 0) break;
    const nextSerialized = JSON.stringify(compacted.sessions);
    if (nextSerialized.length >= prevLength) break;

    recordTouchedSessionIds(currentSessions, compacted.sessions, touchedSessionIds);
    compactedEntries += compacted.compactedEntries;
    currentSessions = compacted.sessions;
    prevLength = nextSerialized.length;

    candidates.push({
      serialized: nextSerialized,
      compactedSessions: touchedSessionIds.size,
      compactedEntries,
    });
  }

  return candidates;
}

function restoreLeastCompactedCandidate(
  candidates: SessionCompactionCandidate[],
  mostCompactedIndex: number,
): SessionCompactionCandidate {
  let bestIndex = mostCompactedIndex;
  let low = 0;
  let high = mostCompactedIndex - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = candidates[mid]!;
    try {
      window.localStorage.setItem(SESSIONS_STORAGE_KEY, candidate.serialized);
      bestIndex = mid;
      high = mid - 1;
    } catch (restoreErr) {
      if (!isQuotaExceededError(restoreErr)) {
        break;
      }
      low = mid + 1;
    }
  }
  return candidates[bestIndex]!;
}

function tryCompactAuxiliaryStorageForQuota(
  key: string,
  serialized: string,
  initialQuotaErr: unknown,
  activeSessionId?: string,
): AuxiliaryRecoveryOutcome {
  let lastQuotaErr: unknown = initialQuotaErr;
  if (key !== BOOTSTRAP_SWR_STORAGE_KEY && evictBootstrapSwrCache()) {
    try {
      window.localStorage.setItem(key, serialized);
      return { kind: 'saved', compactedSessions: 0, compactedEntries: 0 };
    } catch (swrRetryErr) {
      if (!isQuotaExceededError(swrRetryErr)) {
        return { kind: 'error', error: swrRetryErr };
      }
      lastQuotaErr = swrRetryErr;
    }
  }

  if (key !== SESSIONS_STORAGE_KEY) {
    let raw: string | null = null;
    let parsed: unknown = null;
    try {
      raw = window.localStorage.getItem(SESSIONS_STORAGE_KEY);
      if (raw) {
        parsed = JSON.parse(raw);
      }
    } catch {
      raw = null;
      parsed = null;
    }

    if (raw && Array.isArray(parsed)) {
      const candidates = buildSessionCompactionCandidates(
        normalizeSessionsList(parsed as PersistentChatSession[]),
        raw.length,
        activeSessionId,
      );

      if (candidates.length > 0) {
        const mostCompactedIndex = candidates.length - 1;
        const mostCompacted = candidates[mostCompactedIndex]!;
        let sessionsMutated = false;

        try {
          window.localStorage.setItem(SESSIONS_STORAGE_KEY, mostCompacted.serialized);
          sessionsMutated = true;
        } catch {
          sessionsMutated = false;
        }

        if (sessionsMutated) {
          try {
            window.localStorage.setItem(key, serialized);
          } catch (retryErr) {
            let compactedSessions = 0;
            let compactedEntries = 0;
            try {
              window.localStorage.setItem(SESSIONS_STORAGE_KEY, raw);
            } catch (restoreRawErr) {
              const fallback = isQuotaExceededError(restoreRawErr)
                ? restoreLeastCompactedCandidate(candidates, mostCompactedIndex)
                : mostCompacted;
              compactedSessions = fallback.compactedSessions;
              compactedEntries = fallback.compactedEntries;
            }
            if (!isQuotaExceededError(retryErr)) {
              return { kind: 'error', error: retryErr };
            }
            return {
              kind: 'quota_exceeded',
              compactedSessions,
              compactedEntries,
              error: retryErr,
            };
          }

          const chosen = restoreLeastCompactedCandidate(candidates, mostCompactedIndex);
          return {
            kind: 'saved',
            compactedSessions: chosen.compactedSessions,
            compactedEntries: chosen.compactedEntries,
          };
        }
      }
    }
  }

  return {
    kind: 'quota_exceeded',
    compactedSessions: 0,
    compactedEntries: 0,
    error: lastQuotaErr,
  };
}

export function writeLocalJsonWithRecovery(
  key: string,
  value: unknown,
  options?: LocalJsonWriteOptions,
): LocalJsonWriteResult {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ok: false, status: 'unavailable', key };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    return { ok: false, status: 'error', key, error };
  }

  try {
    window.localStorage.setItem(key, serialized);
    return { ok: true, status: 'saved', key };
  } catch (firstErr) {
    if (!isQuotaExceededError(firstErr)) {
      return { ok: false, status: 'error', key, error: firstErr };
    }

    let lastQuotaErr: unknown = firstErr;
    let compactedSessions = 0;
    let compactedEntries = 0;

    if (key === SESSIONS_STORAGE_KEY && Array.isArray(value)) {
      if (evictBootstrapSwrCache()) {
        try {
          window.localStorage.setItem(key, serialized);
          return { ok: true, status: 'compacted', key, compactedSessions: 0, compactedEntries: 0 };
        } catch (stage1Err) {
          if (!isQuotaExceededError(stage1Err)) {
            return { ok: false, status: 'error', key, error: stage1Err };
          }
          lastQuotaErr = stage1Err;
        }
      }

      let currentSessions = normalizeSessionsList(value as PersistentChatSession[]);
      let prevLength = serialized.length;
      const touchedSessionIds = new Set<string>();

      for (let pass = 0; pass < MAX_COMPACTION_PASSES; pass += 1) {
        const compacted = compactSessionsForQuota(currentSessions, options?.activeSessionId);
        if (compacted.compactedSessions === 0) break;
        const nextSerialized = JSON.stringify(compacted.sessions);
        if (nextSerialized.length >= prevLength) break;

        recordTouchedSessionIds(currentSessions, compacted.sessions, touchedSessionIds);
        compactedSessions = touchedSessionIds.size;
        compactedEntries += compacted.compactedEntries;
        currentSessions = compacted.sessions;
        prevLength = nextSerialized.length;

        try {
          window.localStorage.setItem(key, nextSerialized);
          return { ok: true, status: 'compacted', key, compactedSessions, compactedEntries };
        } catch (stage2Err) {
          if (!isQuotaExceededError(stage2Err)) {
            return { ok: false, status: 'error', key, error: stage2Err };
          }
          lastQuotaErr = stage2Err;
        }
      }
    } else {
      const aux = tryCompactAuxiliaryStorageForQuota(key, serialized, lastQuotaErr, options?.activeSessionId);
      if (aux.kind === 'saved') {
        return {
          ok: true,
          status: 'compacted',
          key,
          compactedSessions: aux.compactedSessions,
          compactedEntries: aux.compactedEntries,
        };
      }
      if (aux.kind === 'error') {
        return { ok: false, status: 'error', key, error: aux.error };
      }
      compactedSessions = aux.compactedSessions;
      compactedEntries = aux.compactedEntries;
      lastQuotaErr = aux.error;
    }

    if (!options?.silentQuotaWarning) {
      emitLocalStorageQuotaWarning({ key, activeSessionId: options?.activeSessionId });
    }
    return {
      ok: false,
      status: 'quota_exceeded',
      key,
      ...(compactedSessions > 0 || compactedEntries > 0 ? { compactedSessions, compactedEntries } : {}),
      error: lastQuotaErr,
    };
  }
}
