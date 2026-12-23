import type { SessionTreeEntry } from './harness.js';

export interface TruncateSessionEntriesOptions {
  keepCount?: number;
  beforeEntryId?: string;
  afterEntryId?: string;
}

export interface TruncateSessionEntriesResult {
  entries: SessionTreeEntry[];
  activeLeafId: string | null | undefined;
}

/**
 * Pure O(N) tree-aware session truncation helper shared by server and web clients.
 * - Numeric `keepCount` or legacy flat sessions (no non-empty `parentId` links) use prefix slicing.
 * - Tree sessions prune only the targeted node/descendants (`beforeEntryId`) or strict descendants
 *   (`afterEntryId`), preserving all sibling branches in their original relative order.
 */
export function truncateSessionTreeEntries(
  entries: readonly SessionTreeEntry[],
  opts: TruncateSessionEntriesOptions,
): TruncateSessionEntriesResult | null {
  if (typeof opts.keepCount === 'number' && Number.isFinite(opts.keepCount)) {
    const nextLen = Math.max(0, Math.min(entries.length, Math.floor(opts.keepCount)));
    const nextEntries = entries.slice(0, nextLen);
    return {
      entries: nextEntries,
      activeLeafId: nextEntries.length > 0 ? nextEntries[nextEntries.length - 1]!.id : undefined,
    };
  }

  const beforeId = opts.beforeEntryId?.trim() || '';
  const afterId = beforeId ? '' : (opts.afterEntryId?.trim() || '');
  if (!beforeId && !afterId) {
    const nextEntries = entries.slice();
    return {
      entries: nextEntries,
      activeLeafId: nextEntries.length > 0 ? nextEntries[nextEntries.length - 1]!.id : undefined,
    };
  }

  const targetId = beforeId || afterId;
  const targetIdx = entries.findIndex((e) => e.id === targetId);
  if (targetIdx === -1) return null;

  const hasTreeLinks = entries.some((e) => typeof e.parentId === 'string' && e.parentId.trim().length > 0);
  if (!hasTreeLinks) {
    const nextLen = beforeId ? targetIdx : targetIdx + 1;
    const nextEntries = entries.slice(0, nextLen);
    return {
      entries: nextEntries,
      activeLeafId: nextEntries.length > 0 ? nextEntries[nextEntries.length - 1]!.id : undefined,
    };
  }

  const childrenByParent = new Map<string, string[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const parentId = typeof entry.parentId === 'string' ? entry.parentId.trim() : '';
    if (!parentId) continue;
    let children = childrenByParent.get(parentId);
    if (!children) {
      children = [];
      childrenByParent.set(parentId, children);
    }
    children.push(entry.id);
  }

  const removedIds = new Set<string>();
  const visited = new Set<string>([targetId]);
  const queue: string[] = [];

  if (beforeId) removedIds.add(targetId);
  const directChildren = childrenByParent.get(targetId);
  if (directChildren) {
    for (let i = 0; i < directChildren.length; i += 1) queue.push(directChildren[i]!);
  }

  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head]!;
    if (visited.has(id)) continue;
    visited.add(id);
    removedIds.add(id);
    const children = childrenByParent.get(id);
    if (children) {
      for (let i = 0; i < children.length; i += 1) queue.push(children[i]!);
    }
  }

  const nextEntries = entries.filter((e) => !removedIds.has(e.id));
  const target = entries[targetIdx]!;
  const targetParent = typeof target.parentId === 'string' && target.parentId.trim() ? target.parentId.trim() : null;
  let activeLeafId: string | null;
  if (beforeId) {
    if (targetParent === null) {
      activeLeafId = null;
    } else if (nextEntries.some((e) => e.id === targetParent)) {
      activeLeafId = targetParent;
    } else {
      activeLeafId = nextEntries.length > 0 ? nextEntries[nextEntries.length - 1]!.id : null;
    }
  } else {
    activeLeafId = target.id;
  }

  return { entries: nextEntries, activeLeafId };
}
