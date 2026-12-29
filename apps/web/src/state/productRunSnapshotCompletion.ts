/**
 * Osmat — Pure Structural Snapshot Completion Inspector (`productRunSnapshotCompletion.ts`).
 * Compares a canonical session snapshot against pre-run tree state without relying on client/server clocks.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { getSessionActiveBranchEntries } from './productSessionTree';

export type SnapshotRunCompletionStatus = 'none' | 'completed' | 'error';

export interface SnapshotCompletionBaseline {
  preRunEntryIds?: ReadonlySet<string>;
  userEntry?: SessionTreeEntry;
  adoptedUserEntryId?: string;
  activeLeafId?: string | null;
}

export interface SnapshotCompletionCheckParams extends SnapshotCompletionBaseline {
  canonical: PersistentChatSession;
}

export interface SnapshotCompletionResult {
  status: SnapshotRunCompletionStatus;
  assistantEntry?: SessionTreeEntry;
}

export function hasSnapshotCompletionBaseline(baseline: SnapshotCompletionBaseline): boolean {
  return (
    baseline.preRunEntryIds !== undefined
    || baseline.userEntry !== undefined
    || Boolean(baseline.adoptedUserEntryId)
    || baseline.activeLeafId !== undefined
  );
}

function findUserAnchorIndex(
  activeBranch: readonly SessionTreeEntry[],
  userEntry: SessionTreeEntry | undefined,
  adoptedUserEntryId: string | undefined,
  preRunEntryIds: ReadonlySet<string> | undefined,
): number {
  if (adoptedUserEntryId) {
    return activeBranch.findIndex((e) => e.id === adoptedUserEntryId);
  }
  if (!userEntry) return -1;
  const directIdx = activeBranch.findIndex((e) => e.id === userEntry.id);
  if (directIdx >= 0) return directIdx;
  const expectedParentId = userEntry.parentId ?? null;
  const expectedContent = userEntry.content ?? '';
  for (let i = activeBranch.length - 1; i >= 0; i -= 1) {
    const entry = activeBranch[i]!;
    if (
      (!preRunEntryIds || !preRunEntryIds.has(entry.id))
      && entry.kind === 'user'
      && (entry.parentId ?? null) === expectedParentId
      && (entry.content ?? '') === expectedContent
    ) {
      return i;
    }
  }
  return -1;
}

function resolveTailStartIndex(
  activeBranch: readonly SessionTreeEntry[],
  params: SnapshotCompletionBaseline,
): number {
  const { preRunEntryIds, userEntry, adoptedUserEntryId, activeLeafId } = params;
  if (adoptedUserEntryId || userEntry) {
    const userIdx = findUserAnchorIndex(activeBranch, userEntry, adoptedUserEntryId, preRunEntryIds);
    return userIdx >= 0 ? userIdx + 1 : -1;
  }
  if (activeLeafId) {
    const leafIdx = activeBranch.findIndex((e) => e.id === activeLeafId);
    if (leafIdx >= 0) return leafIdx + 1;
  }
  if (preRunEntryIds) {
    if (preRunEntryIds.size === 0) return 0;
    for (let i = activeBranch.length - 1; i >= 0; i -= 1) {
      if (preRunEntryIds.has(activeBranch[i]!.id)) return i + 1;
    }
    return activeLeafId ? -1 : 0;
  }
  return -1;
}

/**
 * Verifies structurally whether the canonical session snapshot contains a newly completed
 * assistant reply on the active branch after the pre-run baseline.
 */
export function inspectCanonicalSnapshotCompletion(
  params: SnapshotCompletionCheckParams,
): SnapshotCompletionResult {
  if (!hasSnapshotCompletionBaseline(params)) return { status: 'none' };
  const activeBranch = getSessionActiveBranchEntries(params.canonical.entries, params.canonical.activeLeafId);
  if (activeBranch.length === 0) return { status: 'none' };

  const startIdx = resolveTailStartIndex(activeBranch, params);
  if (startIdx < 0 || startIdx >= activeBranch.length) return { status: 'none' };
  const tail = activeBranch.slice(startIdx);
  if ((params.adoptedUserEntryId || params.userEntry) && tail.some(entry => entry.kind === 'user')) {
    return { status: 'none' };
  }

  const newEntries = params.preRunEntryIds
    ? tail.filter((entry) => !params.preRunEntryIds!.has(entry.id))
    : tail;
  const lastNew = newEntries.at(-1);
  if (!lastNew || lastNew.kind !== 'assistant') return { status: 'none' };
  if (lastNew.isError) return { status: 'error', assistantEntry: lastNew };
  if (Array.isArray(lastNew.toolCalls) && lastNew.toolCalls.length > 0) return { status: 'none' };
  return { status: 'completed', assistantEntry: lastNew };
}
