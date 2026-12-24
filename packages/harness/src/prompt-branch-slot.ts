import {
  deriveBranchPromptKey,
  type PromptCachePort,
  type SessionTreeEntry,
} from '@osmat/protocol';

function countDirectChildren(entries: readonly SessionTreeEntry[], parentId: string | null): number {
  let count = 0;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]!.parentId === parentId) count += 1;
  }
  return count;
}

/**
 * Tracks the active branch prompt-cache slot across a single `runAdaptiveAgentLoop` execution:
 * - Preserves pre-fork and sibling branch slots on compaction or mid-run prompt configuration
 *   changes (tool discovery, skill edits, or OMO-DAG model switches).
 * - Advances the slot tip to the new leaf on exit so consecutive turns hit the cache without
 *   accumulating stale linear keys or evicting sibling branches.
 */
export function createBranchPromptSlotTracker(params: {
  promptCache: PromptCachePort;
  sessionId: string;
  entries: readonly SessionTreeEntry[];
  startLeafId: string | null;
}) {
  const { promptCache, sessionId, startLeafId } = params;
  const startBranchKey = deriveBranchPromptKey(params.entries, startLeafId);
  let activeBranchKey = startBranchKey;
  let detached = false;

  return {
    currentKey(): string {
      return activeBranchKey;
    },
    hasCurrent(): boolean {
      return promptCache.has(sessionId, activeBranchKey);
    },
    detachForPromptChange(entries: readonly SessionTreeEntry[], currentLeafId: string | null): void {
      if (detached) return;
      const nextKey = deriveBranchPromptKey(entries, currentLeafId);
      if (nextKey !== startBranchKey) {
        promptCache.advanceBranchKey?.(sessionId, activeBranchKey, nextKey, { keepFrom: true });
        activeBranchKey = nextKey;
        detached = true;
      }
    },
    detachForCompaction(entries: readonly SessionTreeEntry[], currentLeafId: string | null): void {
      const nextKey = deriveBranchPromptKey(entries, currentLeafId);
      if (detached && activeBranchKey !== nextKey) {
        promptCache.invalidate(sessionId, activeBranchKey);
      }
      activeBranchKey = nextKey;
      detached = true;
      promptCache.invalidate(sessionId, activeBranchKey);
    },
    finalize(entries: readonly SessionTreeEntry[], currentLeafId: string | null): void {
      const finalKey = deriveBranchPromptKey(entries, currentLeafId);
      if (finalKey === activeBranchKey) return;
      const keepFrom = !detached && activeBranchKey === startBranchKey && countDirectChildren(entries, startLeafId) > 1;
      promptCache.advanceBranchKey?.(sessionId, activeBranchKey, finalKey, { keepFrom });
      activeBranchKey = finalKey;
    },
  };
}
