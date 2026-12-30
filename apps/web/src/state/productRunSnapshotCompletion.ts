/**
 * Osmat — Pure Structural Snapshot Completion Classifier for Disconnected Runs (`productRunSnapshotCompletion.ts`).
 * Compares a canonical server session snapshot against pre-run tree state without relying on cross-clock timestamps.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { getSessionActiveBranchEntries } from './productSessionTree';

export type SnapshotRunCompletionStatus = 'completed' | 'error' | 'incomplete';

export interface SnapshotRunCompletionContext {
  preRunEntryIds: ReadonlySet<string>;
  preRunActiveLeafId?: string | null;
  userEntry?: SessionTreeEntry;
  adoptedUserEntryId?: string;
}

export interface SnapshotRunCompletionResult {
  status: SnapshotRunCompletionStatus;
  assistantEntry?: SessionTreeEntry;
}

/**
 * Finds the canonical server-persisted user entry corresponding to a submitted run,
 * preferring the adopted `run_start.userEntryId` and falling back to structural matching
 * beyond `preRunEntryIds` for older gateways that do not emit `userEntryId`.
 */
export function findCanonicalPersistedUserEntry(params: {
  entries: readonly SessionTreeEntry[];
  userEntry: SessionTreeEntry;
  adoptedUserEntryId?: string;
  preRunEntryIds: ReadonlySet<string>;
}): SessionTreeEntry | undefined {
  const { entries, userEntry, adoptedUserEntryId, preRunEntryIds } = params;
  if (adoptedUserEntryId) {
    const byAdopted = entries.find((e) => e.id === adoptedUserEntryId);
    if (byAdopted) return byAdopted;
  }
  const byClientId = entries.find((e) => e.id === userEntry.id);
  if (byClientId) return byClientId;
  const expectedParentId = userEntry.parentId ?? null;
  const expectedContent = userEntry.content ?? '';
  return entries.find(
    (e) =>
      !preRunEntryIds.has(e.id) &&
      e.kind === 'user' &&
      (e.parentId ?? null) === expectedParentId &&
      (e.content ?? '') === expectedContent,
  );
}

/**
 * Inspects a canonical session snapshot after a non-terminal SSE disconnect to determine
 * whether the server already persisted a terminal assistant reply on the active branch.
 */
export function inspectCanonicalSnapshotRunCompletion(
  canonical: PersistentChatSession | null | undefined,
  ctx?: SnapshotRunCompletionContext,
): SnapshotRunCompletionResult {
  if (!canonical || canonical.entries.length === 0 || !ctx) {
    return { status: 'incomplete' };
  }
  const activeBranch = getSessionActiveBranchEntries(canonical.entries, canonical.activeLeafId);
  if (activeBranch.length === 0) {
    return { status: 'incomplete' };
  }
  const leaf = activeBranch[activeBranch.length - 1]!;
  if (leaf.kind !== 'assistant') {
    return { status: 'incomplete' };
  }
  if (ctx.preRunEntryIds.has(leaf.id)) {
    return { status: 'incomplete' };
  }
  if (ctx.preRunActiveLeafId && leaf.id === ctx.preRunActiveLeafId) {
    return { status: 'incomplete' };
  }
  if (!leaf.isError && leaf.toolCalls && leaf.toolCalls.length > 0) {
    return { status: 'incomplete' };
  }
  if (ctx.adoptedUserEntryId || ctx.userEntry) {
    const expectedUserId = ctx.adoptedUserEntryId || (ctx.userEntry && findCanonicalPersistedUserEntry({
      entries: activeBranch,
      userEntry: ctx.userEntry,
      preRunEntryIds: ctx.preRunEntryIds,
    })?.id);
    if (!expectedUserId || activeBranch.findLast(entry => entry.kind === 'user')?.id !== expectedUserId) {
      return { status: 'incomplete' };
    }
  }
  if (leaf.isError) {
    return { status: 'error', assistantEntry: leaf };
  }
  return { status: 'completed', assistantEntry: leaf };
}
