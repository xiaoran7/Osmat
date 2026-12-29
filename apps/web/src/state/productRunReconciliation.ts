/**
 * Osmat — Post-Run Server-Hub Reconciliation & Live Entry ID Re-Keying (`productRunReconciliation.ts`).
 * Extracted from `productRunActions.ts` to keep run orchestration concise and <= 800 lines.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { PersistentChatSession, SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import type { ConnectionRuntimeMode } from '../types/product';
import { fetchProductSession, persistLocalSessionTurn, sortSessionsList } from './productApiClient';
import { mergeSessionEntriesPreservingLive } from './productSessionTree';
import { fetchRunSnapshot, type CaptureRunPage } from './productSessionPagination';
import { syncAndroidSessionOverlay } from './productSseClient';

/**
 * Re-keys an optimistic client entry ID to its canonical server-assigned ID within a session,
 * updating `activeLeafId` and any child `parentId` references without creating duplicates.
 */
export function rekeySessionEntryId(
  session: PersistentChatSession,
  oldId: string,
  newId: string,
): PersistentChatSession {
  if (!oldId || !newId || oldId === newId) return session;
  const hasNewId = session.entries.some((e) => e.id === newId);
  let changed = session.activeLeafId === oldId;
  const nextEntries: SessionTreeEntry[] = [];
  for (const entry of session.entries) {
    if (entry.id === oldId) {
      changed = true;
      if (!hasNewId) nextEntries.push({ ...entry, id: newId });
      continue;
    }
    if (entry.parentId === oldId) {
      changed = true;
      nextEntries.push({ ...entry, parentId: newId });
      continue;
    }
    nextEntries.push(entry);
  }
  if (!changed) return session;
  return {
    ...session,
    entries: nextEntries,
    ...(session.activeLeafId === oldId ? { activeLeafId: newId } : {}),
  };
}

/**
 * Checks whether the canonical server snapshot already persisted the run's user entry,
 * using the adopted `run_start.userEntryId` first and falling back to structural matching
 * beyond `preRunEntryIds` for older gateways that do not emit `userEntryId`.
 */
function hasCanonicalPersistedUserEntry(params: {
  canonicalEntries: readonly SessionTreeEntry[];
  userEntry: SessionTreeEntry;
  adoptedUserEntryId?: string;
  preRunEntryIds: ReadonlySet<string>;
}): boolean {
  const { canonicalEntries, userEntry, adoptedUserEntryId, preRunEntryIds } = params;
  if (adoptedUserEntryId && canonicalEntries.some((e) => e.id === adoptedUserEntryId)) {
    return true;
  }
  if (canonicalEntries.some((e) => e.id === userEntry.id)) {
    return true;
  }
  const expectedParentId = userEntry.parentId ?? null;
  const expectedContent = userEntry.content ?? '';
  return canonicalEntries.some(
    (e) =>
      !preRunEntryIds.has(e.id) &&
      e.kind === 'user' &&
      (e.parentId ?? null) === expectedParentId &&
      (e.content ?? '') === expectedContent,
  );
}

/**
 * Reconciles a `server-hub` session after a run settles.
 * Preserves client-side `liveEntries` only when the run failed before the server persisted
 * the user prompt; otherwise adopts the canonical server tree directly to prevent phantom branches.
 */
export function reconcileServerHubPostRunSession(params: {
  canonical: PersistentChatSession;
  liveEntries: readonly SessionTreeEntry[];
  sawRunError: boolean;
  userEntry: SessionTreeEntry;
  adoptedUserEntryId?: string;
  preRunEntryIds: ReadonlySet<string>;
}): PersistentChatSession {
  const { canonical, liveEntries, sawRunError, userEntry, adoptedUserEntryId, preRunEntryIds } = params;
  if (!sawRunError) return canonical;
  const persisted = hasCanonicalPersistedUserEntry({
    canonicalEntries: canonical.entries,
    userEntry,
    adoptedUserEntryId,
    preRunEntryIds,
  });
  if (persisted || (canonical.entries[0]?.parentId && canonical.activeLeafId &&
      canonical.activeLeafId !== userEntry.parentId && !preRunEntryIds.has(canonical.activeLeafId))) return canonical;
  return {
    ...canonical,
    entries: mergeSessionEntriesPreservingLive(canonical.entries, liveEntries),
    activeLeafId: liveEntries.at(-1)?.id ?? adoptedUserEntryId ?? userEntry.id,
  };
}

export async function settlePostRunSession(params: {
  captureRunPage?: CaptureRunPage;
  connectionMode: ConnectionRuntimeMode;
  sessionId: string;
  myEpoch: number;
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  liveEntries: readonly SessionTreeEntry[];
  accTodos: TodoChecklistItem[] | undefined;
  autoTitle: string;
  mutatedStateTools: boolean;
  sawRunError: boolean;
  userEntry: SessionTreeEntry;
  adoptedUserEntryId?: string;
  preRunEntryIds: ReadonlySet<string>;
  runAgentId: string;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  refreshAgentHub: (force?: boolean) => Promise<void>;
  refreshBootstrap: () => Promise<unknown>;
  prefetchedCanonical?: PersistentChatSession | null;
}): Promise<void> {
  const {
    connectionMode, sessionId, myEpoch, runEpochRef, deletedSessionIdsRef,
    liveEntries, accTodos, autoTitle, mutatedStateTools, sawRunError,
    userEntry, adoptedUserEntryId, preRunEntryIds, runAgentId,
    setSessions, refreshAgentHub, refreshBootstrap, prefetchedCanonical,
  } = params;
  if (connectionMode === 'server-hub') {
    const canonical = prefetchedCanonical ?? await fetchRunSnapshot(params);
    if (myEpoch === runEpochRef.current) {
      if (!deletedSessionIdsRef.current.has(sessionId) && canonical) {
        const nextSess = reconcileServerHubPostRunSession({
          canonical, liveEntries, sawRunError, userEntry, adoptedUserEntryId, preRunEntryIds,
        });
        if (nextSess.entries.length > 0) {
          setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sessionId ? nextSess : s))));
        }
      }
      if (runAgentId !== 'osmat') void refreshAgentHub(false);
      if (mutatedStateTools) void refreshBootstrap();
    }
  } else if (connectionMode === 'android-standalone') {
    if (!prefetchedCanonical) persistLocalSessionTurn(sessionId, [...liveEntries], accTodos, autoTitle);
    const canonical = prefetchedCanonical ?? await fetchProductSession(sessionId);
    if (myEpoch === runEpochRef.current) {
      if (!deletedSessionIdsRef.current.has(sessionId) && canonical && canonical.entries.length > 0) {
        syncAndroidSessionOverlay(canonical);
        setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sessionId ? canonical : s))));
      }
      if (mutatedStateTools) void refreshBootstrap();
    }
  } else {
    const saved = persistLocalSessionTurn(sessionId, [...liveEntries], accTodos, autoTitle);
    if (myEpoch === runEpochRef.current && !deletedSessionIdsRef.current.has(sessionId) && saved) {
      setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sessionId ? saved : s))));
    }
  }
}
