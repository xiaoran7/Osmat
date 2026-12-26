/**
 * Cross-session search jump hook for Osmat product store (`useSessionSearchJump.ts`).
 * - Owns `searchJumpTarget`, `clearSearchJumpTarget`, and `jumpToSessionEntry` (with inactive-branch resolution).
 * - Split from `useProductStore.ts` to keep every file well below the 800-line limit.
 * Author: Tanner
 */
import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import type { ActiveStreamingRun, SearchJumpTarget } from '../types/product';
import { resolveLeafIdContainingEntry } from './productSessionTree';

type PendingBranchSwitch = {
  targetLeafId: string;
  settled: Promise<void>;
};

export function useSessionSearchJump(deps: {
  applySessionSelection: (sessionId: string) => void;
  loadHistory: (sessionId: string) => Promise<PersistentChatSession | null>;
  switchSessionBranchLeaf: (sessionId: string, leafId: string) => Promise<boolean | void>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
}) {
  const {
    applySessionSelection,
    loadHistory,
    switchSessionBranchLeaf,
    sessionsRef,
    activeSessionIdRef,
    streamingRunRef,
  } = deps;
  const jumpSeqRef = useRef(0);
  const pendingBranchSwitchRef = useRef(new Map<string, PendingBranchSwitch>());
  const [searchJumpTarget, setSearchJumpTarget] = useState<SearchJumpTarget | null>(null);
  const clearSearchJumpTarget = useCallback(() => {
    jumpSeqRef.current += 1;
    setSearchJumpTarget(null);
  }, []);

  const jumpToSessionEntry = useCallback(async (sessionId: string, entryId?: string, query?: string) => {
    const sid = sessionId.trim();
    if (!sid) return;
    const seq = ++jumpSeqRef.current;
    const cleanEntryId = entryId?.trim() ?? '';
    const cleanQuery = query?.trim() ?? '';
    setSearchJumpTarget(null);
    applySessionSelection(sid);
    let observedTargetLeafId: string | null = pendingBranchSwitchRef.current.get(sid)?.targetLeafId ?? null;
    const history = await loadHistory(sid);
    if (jumpSeqRef.current !== seq || activeSessionIdRef.current !== sid) return;
    let loaded = history ?? sessionsRef.current.find((s) => s.sessionId === sid) ?? null;
    if (!cleanEntryId || !loaded) return;

    while (true) {
      const pending = pendingBranchSwitchRef.current.get(sid);
      if (!pending) break;
      observedTargetLeafId = pending.targetLeafId;
      await pending.settled;
      if (jumpSeqRef.current !== seq || activeSessionIdRef.current !== sid) return;
    }

    if (observedTargetLeafId) {
      const latest = sessionsRef.current.find((s) => s.sessionId === sid);
      if (latest) loaded = { ...loaded, activeLeafId: latest.activeLeafId };
    }

    let resolved = resolveLeafIdContainingEntry(loaded.entries, cleanEntryId, loaded.activeLeafId);
    if (resolved.found && resolved.onActiveBranch && observedTargetLeafId && observedTargetLeafId !== loaded.activeLeafId) {
      resolved = resolveLeafIdContainingEntry(loaded.entries, cleanEntryId, observedTargetLeafId);
    }
    if (resolved.found && !resolved.onActiveBranch && resolved.targetLeafId && streamingRunRef.current?.sessionId !== sid) {
      const targetLeafId = resolved.targetLeafId;
      const switchPromise = switchSessionBranchLeaf(sid, targetLeafId);
      const pendingEntry: PendingBranchSwitch = {
        targetLeafId,
        settled: Promise.resolve(),
      };
      const cleanup = () => {
        if (pendingBranchSwitchRef.current.get(sid) === pendingEntry) {
          pendingBranchSwitchRef.current.delete(sid);
        }
      };
      pendingEntry.settled = switchPromise.then(cleanup, cleanup);
      pendingBranchSwitchRef.current.set(sid, pendingEntry);
      const switched = await switchPromise;
      if (switched === false) return;
    }
    if (jumpSeqRef.current === seq && activeSessionIdRef.current === sid) {
      setSearchJumpTarget({ sessionId: sid, entryId: cleanEntryId, ...(cleanQuery ? { query: cleanQuery } : {}) });
    }
  }, [applySessionSelection, loadHistory, switchSessionBranchLeaf, sessionsRef, activeSessionIdRef, streamingRunRef]);

  return { searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry };
}
