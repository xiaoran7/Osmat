/**
 * Tail-first session pagination client & store hydration slice (`productSessionPagination.ts`).
 * - Fetches the newest active-branch tail page on session open in `server-hub` mode.
 * - Loads older pages on demand with deduplicated prepending and live-stream / branch-switch fencing.
 * - Keeps `productApiClient.ts` and `useProductStore.ts` well below the 800-line ceiling.
 * Author: Tanner
 */
import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  sameBranchSiblingInfo,
  type PersistentChatSession,
  type SessionContextSummary,
  type SessionTreeEntry,
} from '@osmat/protocol';
import type { ActiveStreamingRun } from '../types/product';
import { readHistoryStart } from '../utils/experienceContinuity';
import { sameEventValue } from './agentHubEventCompare';
import {
  fetchProductJson,
  fetchProductSession,
  getActiveConnectionInfo,
  resolveHubApiUrl,
  sortSessionsList,
} from './productApiClient';
import { captureGatewayScopeGuard } from './productGatewaySwitch';
import {
  mergeLoadedSessionIntoList,
  pruneCachedSessionEntries,
  recordHydratedSession,
  type BranchSiblingInfo,
  type BranchSiblingTarget,
} from './productSessionTree';
import { isHydratedEntriesStale } from './sessionPatchMerge';

export const DEFAULT_SESSION_PAGE_LIMIT = 100;

export interface SessionPaginationState {
  totalEntries: number;
  loadedOffset: number;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  olderHistoryError?: string | null;
  siblingBranches?: Record<string, BranchSiblingInfo>;
  contextSummary?: SessionContextSummary;
}

export interface FetchSessionPageOptions {
  branch?: 'active' | 'all';
  tail?: boolean;
  limit?: number;
  offset?: number;
}

export interface SessionPagePayload {
  session: PersistentChatSession;
  totalEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  siblingBranches?: Record<string, BranchSiblingInfo>;
  contextSummary?: SessionContextSummary;
}

function readNonNegativeInt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : undefined;
}

function readPositiveNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function parseSessionContextSummary(raw: unknown): SessionContextSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const entryCount = readNonNegativeInt(rec.entryCount);
  const messagesTokens = readNonNegativeInt(rec.messagesTokens);
  const toolsTokens = readNonNegativeInt(rec.toolsTokens);
  const snapshotLeafId = rec.snapshotLeafId === null
    ? null
    : typeof rec.snapshotLeafId === 'string' && rec.snapshotLeafId.trim()
      ? rec.snapshotLeafId
      : undefined;
  if (entryCount === undefined || messagesTokens === undefined || toolsTokens === undefined || snapshotLeafId === undefined) {
    return undefined;
  }
  const meterTokensAfter = readPositiveNumber(rec.meterTokensAfter);
  const meterToolSchemaTokens = readPositiveNumber(rec.meterToolSchemaTokens);
  const postMeterSavedTokens = readPositiveNumber(rec.postMeterSavedTokens);
  const keptToolsTokens = readPositiveNumber(rec.keptToolsTokens);
  return {
    entryCount,
    snapshotLeafId,
    messagesTokens,
    toolsTokens,
    ...(meterTokensAfter !== undefined ? { meterTokensAfter } : {}),
    ...(meterToolSchemaTokens !== undefined ? { meterToolSchemaTokens } : {}),
    ...(postMeterSavedTokens !== undefined ? { postMeterSavedTokens } : {}),
    ...(keptToolsTokens !== undefined ? { keptToolsTokens } : {}),
    ...(rec.meterFoldOnly === true ? { meterFoldOnly: true } : {}),
  };
}

export type CaptureRunPage = (sessionId: string) => (page: SessionPagePayload) => PersistentChatSession | null;

function joinLoadedHistory(
  page: SessionPagePayload,
  session?: PersistentChatSession,
  previous?: SessionPaginationState,
) {
  const prefixSize = previous ? page.offset - previous.loadedOffset : 0;
  const parentId = page.session.entries[0]?.parentId;
  let loaded = page.session;
  let loadedOffset = page.offset;
  let siblingBranches = page.siblingBranches;
  if (parentId && session && previous && prefixSize > 0 && page.offset <= previous.totalEntries &&
      session.entries[prefixSize - 1]?.id === parentId) {
    const unchanged = !isHydratedEntriesStale(session.entries) && session.entries.length === prefixSize + page.session.entries.length &&
      page.session.entries.every((entry, index) => sameEventValue(session.entries[prefixSize + index], entry));
    const entries = unchanged ? session.entries : session.entries.slice(0, prefixSize).concat(page.session.entries);
    loaded = { ...page.session, entries };
    loadedOffset = previous.loadedOffset;
    if (previous.siblingBranches) {
      siblingBranches = { ...page.siblingBranches };
      for (let index = 0; index < prefixSize; index++) {
        const id = entries[index]!.id;
        const info = previous.siblingBranches[id];
        if (info) siblingBranches[id] = info;
      }
    }
  }
  return {
    session: loaded,
    pagination: {
      totalEntries: page.totalEntries, loadedOffset, hasMoreOlder: loadedOffset === page.offset ? page.hasMore : loadedOffset > 0,
      loadingOlder: false, siblingBranches,
      ...(loadedOffset > 0 && page.contextSummary ? { contextSummary: page.contextSummary } : {}),
    },
  };
}

export async function fetchRunSnapshot(params: {
  sessionId: string;
  myEpoch: number;
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  captureRunPage?: CaptureRunPage;
  signal?: AbortSignal;
}): Promise<PersistentChatSession | null> {
  const { sessionId, myEpoch, runEpochRef, deletedSessionIdsRef, signal } = params;
  const accept = params.captureRunPage?.(sessionId);
  const page = await fetchProductSessionPage(
    sessionId, { branch: 'active', tail: true, limit: DEFAULT_SESSION_PAGE_LIMIT }, signal,
  ).catch(() => null);
  if (!page || page.session.sessionId !== sessionId || !Array.isArray(page.session.entries) ||
      signal?.aborted || myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(sessionId)) return null;
  return accept && page.session.entries.length ? accept(page) : page.session;
}

function parseSiblingBranchesRecord(raw: unknown): Record<string, BranchSiblingInfo> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, BranchSiblingInfo> = {};
  let hasAny = false;
  for (const [entryId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!entryId || !value || typeof value !== 'object') continue;
    const rec = value as Record<string, unknown>;
    if (typeof rec.index !== 'number' || typeof rec.total !== 'number' || !Array.isArray(rec.siblings)) continue;
    const siblings: BranchSiblingTarget[] = [];
    for (const item of rec.siblings) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).entryId === 'string' && typeof (item as Record<string, unknown>).leafId === 'string') {
        siblings.push({
          entryId: (item as Record<string, unknown>).entryId as string,
          leafId: (item as Record<string, unknown>).leafId as string,
        });
      }
    }
    if (siblings.length < 2) continue;
    out[entryId] = {
      index: rec.index,
      total: rec.total,
      prevLeafId: typeof rec.prevLeafId === 'string' ? rec.prevLeafId : null,
      nextLeafId: typeof rec.nextLeafId === 'string' ? rec.nextLeafId : null,
      siblings,
    };
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export async function fetchProductSessionPage(
  sessionId: string,
  opts?: FetchSessionPageOptions,
  signal?: AbortSignal,
): Promise<SessionPagePayload | null> {
  const mode = getActiveConnectionInfo().mode;
  if (mode !== 'server-hub') {
    const session = await fetchProductSession(sessionId, signal);
    if (!session) return null;
    return {
      session,
      totalEntries: session.entries.length,
      offset: 0,
      limit: session.entries.length,
      hasMore: false,
    };
  }

  const params = new URLSearchParams();
  if (opts?.branch === 'active') params.set('branch', 'active');
  if (opts?.tail) params.set('tail', '1');
  if (opts?.limit !== undefined) params.set('limit', String(Math.max(1, Math.trunc(opts.limit))));
  if (opts?.offset !== undefined) params.set('offset', String(Math.max(0, Math.trunc(opts.offset))));
  const qs = params.toString();
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`;
  const res = await fetchProductJson(resolveHubApiUrl(path), { signal }, 12_000);
  if (!res.ok || !res.data?.session) return null;

  const session = res.data.session as PersistentChatSession;
  const entriesLen = Array.isArray(session.entries) ? session.entries.length : 0;
  const totalEntries = typeof res.data.totalEntries === 'number' && Number.isFinite(res.data.totalEntries)
    ? Math.max(entriesLen, Math.trunc(res.data.totalEntries))
    : entriesLen;
  const offset = typeof res.data.offset === 'number' && Number.isFinite(res.data.offset)
    ? Math.max(0, Math.trunc(res.data.offset))
    : 0;
  const limit = typeof res.data.limit === 'number' && Number.isFinite(res.data.limit)
    ? Math.max(1, Math.trunc(res.data.limit))
    : Math.max(1, entriesLen);
  const hasMore = typeof res.data.hasMore === 'boolean' ? res.data.hasMore : offset > 0;
  const siblingBranches = parseSiblingBranchesRecord(res.data.siblingBranches);
  const contextSummary = parseSessionContextSummary(res.data.contextSummary);

  return {
    session,
    totalEntries,
    offset,
    limit,
    hasMore,
    ...(siblingBranches ? { siblingBranches } : {}),
    ...(contextSummary ? { contextSummary } : {}),
  };
}

/**
 * Prepends older page entries before currently loaded entries while deduplicating by `id`
 * and preserving any live streaming entries appended to the tail.
 */
export function prependOlderSessionEntries(
  olderEntries: readonly SessionTreeEntry[],
  currentEntries: readonly SessionTreeEntry[],
): SessionTreeEntry[] {
  if (olderEntries.length === 0) return currentEntries.slice();
  if (currentEntries.length === 0) return olderEntries.slice();
  const existingIds = new Set(currentEntries.map((entry) => entry.id));
  const toPrepend: SessionTreeEntry[] = [];
  const seenOlder = new Set<string>();
  for (const entry of olderEntries) {
    if (existingIds.has(entry.id) || seenOlder.has(entry.id)) continue;
    seenOlder.add(entry.id);
    toPrepend.push(entry);
  }
  if (toPrepend.length === 0) return currentEntries.slice();
  const merged = [...toPrepend];
  const seenCurrent = new Set<string>();
  for (const entry of currentEntries) {
    if (seenCurrent.has(entry.id)) continue;
    seenCurrent.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/**
 * Merges server-supplied sibling-fork descriptors for loaded active-branch entries with
 * locally computed sibling forks (local forks take precedence when present).
 */
export function mergeSiblingBranchDescriptors(
  localIndex: ReadonlyMap<string, BranchSiblingInfo>,
  serverDescriptors: Record<string, BranchSiblingInfo> | undefined,
  loadedEntries: readonly SessionTreeEntry[],
  previousIndex?: ReadonlyMap<string, BranchSiblingInfo>,
): Map<string, BranchSiblingInfo> {
  if (!serverDescriptors) return localIndex instanceof Map ? localIndex : new Map(localIndex);
  const merged = new Map<string, BranchSiblingInfo>();
  const loadedIds = new Set(loadedEntries.map((entry) => entry.id));
  for (const [entryId, info] of Object.entries(serverDescriptors)) {
    if (!loadedIds.has(entryId)) continue;
    const prev = previousIndex?.get(entryId);
    merged.set(entryId, prev && sameBranchSiblingInfo(prev, info) ? prev : info);
  }
  for (const [entryId, info] of localIndex.entries()) {
    merged.set(entryId, info);
  }
  if (previousIndex instanceof Map && previousIndex.size === merged.size &&
      [...merged].every(([entryId, info]) => previousIndex.get(entryId) === info)) return previousIndex;
  return merged;
}

export function useProductSessionPagination(deps: {
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  activeSessionIdRef: MutableRefObject<string>;
  selectSessionSeqRef: MutableRefObject<number>;
  gatewayScopeSeqRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  getLiveEntries: () => readonly SessionTreeEntry[];
  setHistory: Dispatch<SetStateAction<{ id: string; state: 'loading' | 'failed' } | null>>;
}) {
  const {
    sessionsRef,
    setSessions,
    activeSessionIdRef,
    selectSessionSeqRef,
    gatewayScopeSeqRef,
    deletedSessionIdsRef,
    streamingRunRef,
    getLiveEntries,
    setHistory,
  } = deps;

  const selectSessionAbortRef = useRef<AbortController | null>(null);
  const pendingTail = useRef<{ id: string; seq: number; result: Promise<PersistentChatSession | null> } | null>(null);
  const hydratedSessionLruRef = useRef<string[]>([]);
  const olderLoadSeqRef = useRef<number>(0);
  const getLiveEntriesRef = useRef(getLiveEntries);
  getLiveEntriesRef.current = getLiveEntries;
  const [paginationBySession, setPaginationBySessionState] = useState<Record<string, SessionPaginationState>>({});
  const paginationBySessionRef = useRef<Record<string, SessionPaginationState>>({});

  const updatePagination = useCallback(
    (updater: (prev: Record<string, SessionPaginationState>) => Record<string, SessionPaginationState>) => {
      setPaginationBySessionState((prev) => {
        const next = updater(prev);
        paginationBySessionRef.current = next;
        return next;
      });
    },
    [],
  );

  const resetPagination = useCallback(() => {
    olderLoadSeqRef.current += 1;
    paginationBySessionRef.current = {};
    setPaginationBySessionState({});
  }, []);

  const markSessionHistoryComplete = useCallback((sessionId: string, entryCount: number) => {
    const sid = sessionId.trim();
    if (!sid) return;
    const totalEntries = Number.isFinite(entryCount) ? Math.max(0, Math.trunc(entryCount)) : 0;
    const nextEntry: SessionPaginationState = {
      totalEntries,
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
    };
    paginationBySessionRef.current = { ...paginationBySessionRef.current, [sid]: nextEntry };
    updatePagination((prev) => {
      const existing = prev[sid];
      if (
        existing &&
        existing.totalEntries === totalEntries &&
        existing.loadedOffset === 0 &&
        !existing.hasMoreOlder &&
        !existing.loadingOlder &&
        !existing.siblingBranches &&
        !existing.contextSummary
      ) {
        return prev;
      }
      return { ...prev, [sid]: nextEntry };
    });
  }, [updatePagination]);

  const captureRunPage = useCallback<CaptureRunPage>((id) => {
    const scope = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const selection = selectSessionSeqRef.current;
    const current = () => sessionsRef.current.find((session) => session.sessionId === id);
    const leaf = current()?.activeLeafId;
    return (page) => {
      if (!scope.isCurrent()) return null;
      const session = current();
      if (activeSessionIdRef.current === id && selection !== selectSessionSeqRef.current) return null;
      if (session?.activeLeafId !== leaf && session?.activeLeafId !== page.session.activeLeafId) return null;
      const joined = joinLoadedHistory(page, session, paginationBySessionRef.current[id]);
      if (activeSessionIdRef.current === id) olderLoadSeqRef.current += 1;
      updatePagination((prev) => ({ ...prev, [id]: joined.pagination }));
      return joined.session;
    };
  }, [activeSessionIdRef, gatewayScopeSeqRef, selectSessionSeqRef, sessionsRef, updatePagination]);

  const commitLoadedSession = useCallback(
    (
      id: string,
      fresh: PersistentChatSession,
      before: PersistentChatSession | undefined,
      nextPagination: SessionPaginationState,
    ): PersistentChatSession => {
      setHistory(null);
      recordHydratedSession(hydratedSessionLruRef.current, id);
      const live = streamingRunRef.current?.sessionId === id ? getLiveEntriesRef.current() : null;
      const resolvedSession = mergeLoadedSessionIntoList(
        sessionsRef.current,
        fresh,
        before,
        live,
        isHydratedEntriesStale,
      ).resolved;
      setSessions((previous) => {
        const merged = mergeLoadedSessionIntoList(previous, fresh, before, live, isHydratedEntriesStale);
        return pruneCachedSessionEntries(
          hydratedSessionLruRef.current,
          sortSessionsList(merged.sessions),
          id,
          streamingRunRef.current?.sessionId ?? null,
          getActiveConnectionInfo().mode !== 'browser-local',
        );
      });
      if (resolvedSession.activeLeafId === fresh.activeLeafId || live) {
        let appendedLiveCount = 0;
        if (live && live.length > 0 && resolvedSession.entries.length > fresh.entries.length) {
          const freshIds = new Set(fresh.entries.map((entry) => entry.id));
          const liveIds = new Set(live.map((entry) => entry.id));
          for (const entry of resolvedSession.entries) {
            if (liveIds.has(entry.id) && !freshIds.has(entry.id)) appendedLiveCount += 1;
          }
        }
        const pagination = appendedLiveCount > 0
          ? { ...nextPagination, totalEntries: nextPagination.totalEntries + appendedLiveCount }
          : nextPagination;
        updatePagination((prev) => ({ ...prev, [id]: pagination }));
      }
      return resolvedSession;
    },
    [sessionsRef, setHistory, setSessions, streamingRunRef, updatePagination],
  );

  const readTail = useCallback(async (id: string, expectedLeafId?: string): Promise<PersistentChatSession | null> => {
    const seq = ++selectSessionSeqRef.current;
    olderLoadSeqRef.current += 1;
    selectSessionAbortRef.current?.abort();
    const ctrl = new AbortController();
    selectSessionAbortRef.current = ctrl;
    setHistory({ id, state: 'loading' });
    const before = sessionsRef.current.find((s) => s.sessionId === id);
    const page = await fetchProductSessionPage(
      id,
      { branch: 'active', tail: true, limit: DEFAULT_SESSION_PAGE_LIMIT },
      ctrl.signal,
    ).catch(() => null);
    if (seq !== selectSessionSeqRef.current || activeSessionIdRef.current !== id || deletedSessionIdsRef.current.has(id)) {
      return null;
    }
    if (!page || page.session.sessionId !== id || !Array.isArray(page.session.entries) ||
        (expectedLeafId && page.session.activeLeafId !== expectedLeafId)) {
      setHistory({ id, state: 'failed' });
      return null;
    }
    const resume = !expectedLeafId && before?.activeLeafId && !isHydratedEntriesStale(before.entries) &&
      readHistoryStart(`local:${id}`) !== undefined && page.session.entries.some(entry => entry.id === before.activeLeafId);
    const joined = joinLoadedHistory(page, resume ? before : undefined, paginationBySessionRef.current[id]);
    return commitLoadedSession(id, joined.session, before, joined.pagination);
  }, [activeSessionIdRef, commitLoadedSession, deletedSessionIdsRef, selectSessionSeqRef, sessionsRef, setHistory]);

  const loadHistory = useCallback((id: string, expectedLeafId?: string) => {
    const pending = pendingTail.current;
    if (!expectedLeafId && pending?.id === id && pending.seq === selectSessionSeqRef.current && !selectSessionAbortRef.current?.signal.aborted) {
      return pending.result;
    }
    const result = readTail(id, expectedLeafId).finally(() => {
      if (pendingTail.current?.result === result) pendingTail.current = null;
    });
    pendingTail.current = { id, seq: selectSessionSeqRef.current, result };
    return result;
  }, [readTail, selectSessionSeqRef]);

  const loadFullHistory = useCallback(async (sessionId?: string): Promise<PersistentChatSession | null> => {
    const id = (sessionId ?? activeSessionIdRef.current).trim();
    if (!id || deletedSessionIdsRef.current.has(id)) return null;
    const before = sessionsRef.current.find((s) => s.sessionId === id);
    const hasLoadedEntries = Boolean(before && before.entries.length > 0);
    if (hasLoadedEntries && paginationBySessionRef.current[id]?.loadingOlder) return null;

    const seq = ++selectSessionSeqRef.current;
    olderLoadSeqRef.current += 1;
    selectSessionAbortRef.current?.abort();
    const ctrl = new AbortController();
    selectSessionAbortRef.current = ctrl;

    const setInlinePaginationState = (loading: boolean, error: string | null) => {
      updatePagination((prev) => {
        const existing = prev[id];
        if (!existing && !loading && !error) return prev;
        return {
          ...prev,
          [id]: {
            totalEntries: existing?.totalEntries ?? before?.entries.length ?? 0,
            loadedOffset: existing?.loadedOffset ?? 0,
            hasMoreOlder: existing?.hasMoreOlder ?? true,
            ...(existing?.siblingBranches ? { siblingBranches: existing.siblingBranches } : {}),
            loadingOlder: loading,
            olderHistoryError: error,
          },
        };
      });
    };

    if (hasLoadedEntries) {
      setInlinePaginationState(true, null);
    } else {
      setHistory({ id, state: 'loading' });
    }

    const fresh = await fetchProductSession(id, ctrl.signal).catch(() => null);
    if (seq !== selectSessionSeqRef.current || activeSessionIdRef.current !== id || deletedSessionIdsRef.current.has(id)) {
      if (hasLoadedEntries) setInlinePaginationState(false, null);
      return null;
    }
    if (!fresh || fresh.sessionId !== id || !Array.isArray(fresh.entries)) {
      if (hasLoadedEntries) {
        setInlinePaginationState(false, 'load_failed');
      } else {
        setHistory({ id, state: 'failed' });
      }
      return null;
    }
    return commitLoadedSession(id, fresh, before, {
      totalEntries: fresh.entries.length,
      loadedOffset: 0,
      hasMoreOlder: false,
      loadingOlder: false,
      olderHistoryError: null,
    });
  }, [activeSessionIdRef, commitLoadedSession, deletedSessionIdsRef, selectSessionSeqRef, sessionsRef, setHistory, updatePagination]);

  const loadOlderHistory = useCallback(async (sessionId?: string): Promise<boolean> => {
    const sid = (sessionId ?? activeSessionIdRef.current).trim();
    if (!sid || deletedSessionIdsRef.current.has(sid) || getActiveConnectionInfo().mode !== 'server-hub') {
      return false;
    }
    const currentPage = paginationBySessionRef.current[sid];
    if (!currentPage || !currentPage.hasMoreOlder || currentPage.loadingOlder || currentPage.loadedOffset <= 0) {
      return false;
    }
    const currentSession = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!currentSession) return false;

    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const loadSeq = olderLoadSeqRef.current;
    const expectedLeafId = currentSession.activeLeafId;
    const nextOffset = Math.max(0, currentPage.loadedOffset - DEFAULT_SESSION_PAGE_LIMIT);
    const nextLimit = Math.max(1, currentPage.loadedOffset - nextOffset);

    updatePagination((prev) => {
      const existing = prev[sid];
      if (!existing) return prev;
      return { ...prev, [sid]: { ...existing, loadingOlder: true, olderHistoryError: null } };
    });

    const page = await fetchProductSessionPage(sid, {
      branch: 'active',
      offset: nextOffset,
      limit: nextLimit,
    }).catch(() => null);

    const clearLoading = (error: string | null = null) => {
      updatePagination((prev) => {
        const existing = prev[sid];
        if (!existing || (!existing.loadingOlder && (existing.olderHistoryError ?? null) === error)) return prev;
        return { ...prev, [sid]: { ...existing, loadingOlder: false, olderHistoryError: error } };
      });
    };

    if (!scopeGuard.isCurrent() || olderLoadSeqRef.current !== loadSeq || deletedSessionIdsRef.current.has(sid)) {
      clearLoading(null);
      return false;
    }
    if (!paginationBySessionRef.current[sid]?.hasMoreOlder) return false;
    if (!page || page.session.sessionId !== sid || !Array.isArray(page.session.entries)) {
      clearLoading('load_failed');
      return false;
    }

    const latestSession = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!latestSession || latestSession.activeLeafId !== expectedLeafId || page.session.activeLeafId !== expectedLeafId) {
      clearLoading(null);
      return false;
    }

    const existingIds = new Set(latestSession.entries.map((entry) => entry.id));
    const hasNewOlderEntry = page.session.entries.some((entry) => !existingIds.has(entry.id));
    if (!hasNewOlderEntry) {
      const alreadyComplete = latestSession.entries.length >= page.totalEntries;
      updatePagination((prev) => {
        const existing = prev[sid];
        if (!existing) return prev;
        const nextLoadedOffset = alreadyComplete ? 0 : Math.min(existing.loadedOffset, page.offset);
        return {
          ...prev,
          [sid]: {
            ...existing,
            totalEntries: Math.max(existing.totalEntries, page.totalEntries, latestSession.entries.length),
            loadedOffset: nextLoadedOffset,
            hasMoreOlder: alreadyComplete ? false : nextLoadedOffset > 0,
            loadingOlder: false,
          },
        };
      });
      return false;
    }

    setSessions((previous) =>
      previous.map((session) => {
        if (session.sessionId !== sid) return session;
        if (session.activeLeafId !== expectedLeafId) return session;
        return {
          ...session,
          entries: prependOlderSessionEntries(page.session.entries, session.entries),
        };
      }),
    );

    updatePagination((prev) => {
      const existing = prev[sid];
      const mergedSiblings = existing?.siblingBranches || page.siblingBranches
        ? { ...(existing?.siblingBranches ?? {}), ...(page.siblingBranches ?? {}) }
        : undefined;
      const contextSummary = page.offset > 0 ? (page.contextSummary ?? existing?.contextSummary) : undefined;
      return {
        ...prev,
        [sid]: {
          totalEntries: Math.max(existing?.totalEntries ?? 0, page.totalEntries),
          loadedOffset: page.offset,
          hasMoreOlder: page.offset > 0,
          loadingOlder: false,
          olderHistoryError: null,
          ...(mergedSiblings ? { siblingBranches: mergedSiblings } : {}),
          ...(contextSummary ? { contextSummary } : {}),
        },
      };
    });

    return true;
  }, [activeSessionIdRef, deletedSessionIdsRef, gatewayScopeSeqRef, sessionsRef, setSessions, updatePagination]);

  const refreshContextSummary = useCallback(async (sessionId?: string): Promise<boolean> => {
    const sid = (sessionId ?? activeSessionIdRef.current).trim();
    if (!sid || deletedSessionIdsRef.current.has(sid) || getActiveConnectionInfo().mode !== 'server-hub') {
      return false;
    }
    const currentPage = paginationBySessionRef.current[sid];
    if (!currentPage?.hasMoreOlder) return false;
    const currentSession = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!currentSession) return false;

    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const expectedLeafId = currentSession.activeLeafId;
    const page = await fetchProductSessionPage(sid, { branch: 'active', tail: true, limit: 1 }).catch(() => null);
    if (!scopeGuard.isCurrent() || deletedSessionIdsRef.current.has(sid) || !page?.contextSummary) {
      return false;
    }
    const latestSession = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!latestSession || latestSession.activeLeafId !== expectedLeafId) {
      return false;
    }
    let updated = false;
    updatePagination((prev) => {
      const existing = prev[sid];
      if (!existing?.hasMoreOlder) return prev;
      updated = true;
      return { ...prev, [sid]: { ...existing, contextSummary: page.contextSummary } };
    });
    return updated;
  }, [activeSessionIdRef, deletedSessionIdsRef, gatewayScopeSeqRef, sessionsRef, updatePagination]);

  return {
    selectSessionAbortRef,
    hydratedSessionLruRef,
    paginationBySession,
    captureRunPage,
    loadHistory,
    loadFullHistory,
    loadOlderHistory,
    refreshContextSummary,
    markSessionHistoryComplete,
    resetPagination,
  };
}
