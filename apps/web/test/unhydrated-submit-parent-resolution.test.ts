import { describe, expect, it } from 'vitest';
import { truncateSessionTreeEntries, type PersistentChatSession, type SessionTreeEntry } from '@osmat/protocol';
import {
  appendLiveEntry,
  getSessionActiveBranchEntries,
  mergeStreamingSessionHistory,
  resolveSubmittedUserParentId,
} from '../src/state/productSessionTree';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'] = 'assistant',
  content = id,
): SessionTreeEntry {
  return {
    id,
    parentId,
    kind,
    content,
    timestamp: '2026-12-24T00:00:00Z',
    harnessMode: 'pi-sovereign',
  };
}

function makeSession(
  entries: SessionTreeEntry[],
  activeLeafId?: string | null,
): PersistentChatSession {
  return {
    sessionId: 'sess-1',
    title: 'Test Session',
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'server',
    activeLeafId,
    entries,
    todos: [],
  };
}

function computeActiveBranchForSubmit(
  curSession: PersistentChatSession | undefined,
  truncateBeforeEntryId?: string,
): SessionTreeEntry[] {
  const baseEntries = curSession?.entries ?? [];
  const rawBranch = curSession ? getSessionActiveBranchEntries(baseEntries, curSession.activeLeafId) : [];
  if (!truncateBeforeEntryId) return rawBranch;
  const bCut = rawBranch.findIndex((e) => e.id === truncateBeforeEntryId);
  if (bCut >= 0) return rawBranch.slice(0, bCut);
  const pruned = truncateSessionTreeEntries(baseEntries, { beforeEntryId: truncateBeforeEntryId });
  return pruned ? getSessionActiveBranchEntries(pruned.entries, pruned.activeLeafId) : rawBranch;
}

describe('resolveSubmittedUserParentId and unhydrated streaming history merge', () => {
  it('links unhydrated submit to curSession.activeLeafId and keeps live turn visible after mergeStreamingSessionHistory', () => {
    const e1 = makeEntry('e1', null, 'user', 'first prompt');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'first reply');

    // Summary-only or LRU-pruned session has empty entries but preserves server activeLeafId.
    const unhydrated = makeSession([], 'e2');
    const activeBranchEntries = computeActiveBranchForSubmit(unhydrated);
    const parentId = resolveSubmittedUserParentId(unhydrated, activeBranchEntries);
    expect(parentId).toBe('e2');

    const run1User = makeEntry('run1_user', parentId, 'user', 'follow-up prompt');
    const run1Tool = makeEntry('run1_tool', 'run1_user', 'tool_call', 'running tool');
    const existing = appendLiveEntry(appendLiveEntry(unhydrated, run1User), run1Tool);

    // Server history finishes hydrating with [e1, e2] while run1 is streaming.
    const fresh = makeSession([e1, e2], 'e2');
    const merged = mergeStreamingSessionHistory(fresh, existing, [run1User, run1Tool]);

    expect(merged.activeLeafId).toBe('run1_tool');
    expect(getSessionActiveBranchEntries(merged.entries, merged.activeLeafId).map((e) => e.id)).toEqual([
      'e1',
      'e2',
      'run1_user',
      'run1_tool',
    ]);
  });

  it('returns null on full-branch truncateBeforeEntryId targeting root without falling back to activeLeafId', () => {
    const e1 = makeEntry('e1', null, 'user', 'root prompt');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'reply');
    const hydrated = makeSession([e1, e2], 'e2');
    const hydratedCut = computeActiveBranchForSubmit(hydrated, 'e1');
    expect(hydratedCut).toEqual([]);
    expect(resolveSubmittedUserParentId(hydrated, hydratedCut, { truncateBeforeEntryId: 'e1' })).toBeNull();

    const unhydrated = makeSession([], 'e2');
    expect(resolveSubmittedUserParentId(unhydrated, [], { truncateBeforeEntryId: 'e1' })).toBeNull();
  });

  it('returns the preceding entry ID on partial-branch truncateBeforeEntryId', () => {
    const e1 = makeEntry('e1', null, 'user', 'first');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'reply');
    const e3 = makeEntry('e3', 'e2', 'user', 'second');
    const hydrated = makeSession([e1, e2, e3], 'e3');
    const partialCut = computeActiveBranchForSubmit(hydrated, 'e3');
    expect(partialCut.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(resolveSubmittedUserParentId(hydrated, partialCut, { truncateBeforeEntryId: 'e3' })).toBe('e2');
  });

  it('respects explicit branchParentId including null and non-null overrides', () => {
    const e1 = makeEntry('e1', null, 'user', 'first');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'reply');
    const hydrated = makeSession([e1, e2], 'e2');
    const unhydrated = makeSession([], 'e2');

    expect(resolveSubmittedUserParentId(hydrated, [e1, e2], { branchParentId: null })).toBeNull();
    expect(resolveSubmittedUserParentId(unhydrated, [], { branchParentId: null })).toBeNull();
    expect(resolveSubmittedUserParentId(hydrated, [e1, e2], { branchParentId: 'e1' })).toBe('e1');
    expect(resolveSubmittedUserParentId(unhydrated, [], { branchParentId: 'e1' })).toBe('e1');
  });

  it('returns null when activeLeafId is explicitly null or session is missing', () => {
    const e1 = makeEntry('e1', null, 'user', 'first');
    const hydratedCleared = makeSession([e1], null);
    const unhydratedCleared = makeSession([], null);

    expect(resolveSubmittedUserParentId(hydratedCleared, [])).toBeNull();
    expect(resolveSubmittedUserParentId(unhydratedCleared, [])).toBeNull();
    expect(resolveSubmittedUserParentId(undefined, [])).toBeNull();
  });
});
