/**
 * Osmat v2.6.5 — Pi Non-Destructive Session Tree Projection, Sibling Branch Navigation & Scoped Composer Queue (`productSessionTree.ts`).
 * Extracted from `useProductStore.ts` / `productRunActions.ts` to keep every file clean and <= 800 lines.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry, WireImageAttachment } from '@osmat/protocol';

export interface QueuedFollowUpItem {
  paused?: boolean;
  id: string;
  sessionId: string;
  text: string;
  images?: WireImageAttachment[];
  createdAt: number;
}

export interface BranchSiblingTarget {
  entryId: string;
  leafId: string;
}

export interface BranchSiblingInfo {
  index: number;
  total: number;
  prevLeafId: string | null;
  nextLeafId: string | null;
  siblings: BranchSiblingTarget[];
}

export const WELCOME_ATTACHMENT_SCOPE = '__welcome__';

export function resolveAttachmentScopeKey(sessionId?: string | null): string {
  const clean = (sessionId ?? '').trim();
  return clean || WELCOME_ATTACHMENT_SCOPE;
}

/**
 * Projects the active root-to-leaf conversation branch from a Pi append-only `SessionTreeEntry[]`.
 * Preserves 100% compatibility with flat legacy fixtures whose entries all have `parentId: null`.
 */
export function getSessionActiveBranchEntries(
  entries: ReadonlyArray<SessionTreeEntry>,
  activeLeafId?: string | null,
): SessionTreeEntry[] {
  if (entries.length === 0) return [];
  const hasAnyParentLink = entries.some((e) => e.parentId !== null && e.parentId !== undefined && e.parentId !== '');
  if (!hasAnyParentLink && !activeLeafId) {
    return [...entries];
  }

  const byId = new Map<string, SessionTreeEntry>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
  }

  const leaf = (activeLeafId ? byId.get(activeLeafId) : undefined) ?? entries[entries.length - 1]!;
  const chain: SessionTreeEntry[] = [];
  const seen = new Set<string>();
  let cursor: SessionTreeEntry | undefined = leaf;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  chain.reverse();
  // Preserve flat legacy prefix when a pre-tree session (all parentId: null) is continued with parent-linked turns.
  const head = chain[0];
  if (head && !head.parentId && head.kind !== 'user') {
    const headIdx = entries.findIndex((e) => e.id === head.id);
    if (headIdx > 0 && entries.slice(0, headIdx).every((e) => !e.parentId)) {
      return [...entries.slice(0, headIdx), ...chain];
    }
  }
  return chain;
}

/**
 * Computes `< index+1 / total >` sibling branch navigation targets for a user or assistant entry
 * when multiple non-destructive branches share the same `parentId`.
 */
export function buildSiblingBranchIndex(
  entries: ReadonlyArray<SessionTreeEntry>,
): Map<string, BranchSiblingInfo> {
  const index = new Map<string, BranchSiblingInfo>();
  if (entries.length < 2 || (!entries.some(entry => entry.parentId) && entries.some(entry => entry.kind !== 'user'))) {
    return index;
  }
  const lastChild = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.parentId) lastChild.set(entry.parentId, entry.id);
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    const key = `${entry.kind}:${entry.parentId ?? ''}`;
    const group = groups.get(key);
    if (group) group.push(entry.id);
    else groups.set(key, [entry.id]);
  }
  const leaves = new Map<string, string>();
  const resolveDeepestLeafId = (startId: string): string => {
    let current = startId;
    const seen = new Set<string>();
    while (!leaves.has(current) && lastChild.has(current)) {
      seen.add(current);
      const next = lastChild.get(current)!;
      if (seen.has(next)) return current;
      current = next;
    }
    const leaf = leaves.get(current) ?? current;
    for (const ancestor of seen) leaves.set(ancestor, leaf);
    return leaf;
  };
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const siblings = group.map(entryId => ({ entryId, leafId: resolveDeepestLeafId(entryId) }));
    siblings.forEach(({ entryId }, position) => index.set(entryId, {
      index: position, total: siblings.length, siblings,
      prevLeafId: siblings[position - 1]?.leafId ?? null,
      nextLeafId: siblings[position + 1]?.leafId ?? null,
    }));
  }
  return index;
}

/**
 * Resolves the active leaf entry ID for a session, falling back to the last entry
 * when `activeLeafId` is unset or no longer present in `entries`.
 */
export function resolveSessionActiveLeafId(
  entries: ReadonlyArray<SessionTreeEntry>,
  activeLeafId?: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (activeLeafId && entries.some((e) => e.id === activeLeafId)) return activeLeafId;
  return entries[entries.length - 1]!.id;
}

/**
 * Appends a live streaming entry to a session, resolving a null parentId from the
 * session's current active leaf so reattached runs stay linked to prior history.
 */
export function appendLiveEntryToSession(
  session: PersistentChatSession,
  entry: SessionTreeEntry,
): PersistentChatSession {
  if (session.entries.some((x) => x.id === entry.id)) return session;
  const parentId = entry.parentId ?? (entry.kind !== 'user' ? resolveSessionActiveLeafId(session.entries, session.activeLeafId) : null);
  const linked = parentId === entry.parentId ? entry : { ...entry, parentId };
  return {
    ...session,
    activeLeafId: linked.id,
    entries: [...session.entries, linked],
    updatedAt: linked.timestamp,
  };
}

/**
 * Merges a freshly fetched server session with any newer live-streaming local entries
 * so `selectSession` / `loadHistory` never wipes in-flight streaming entries and
 * re-anchors leading orphan non-user live entries onto the hydrated active leaf.
 */
export function mergeSessionEntriesPreservingLive(
  freshEntries: readonly SessionTreeEntry[],
  existingEntries: readonly SessionTreeEntry[],
  freshActiveLeafId?: string | null,
): SessionTreeEntry[] {
  if (existingEntries.length === 0) return [...freshEntries];
  if (freshEntries.length === 0) return [...existingEntries];
  const merged = [...freshEntries];
  const knownIds = new Set(freshEntries.map((e) => e.id));
  const anchorLeafId = resolveSessionActiveLeafId(freshEntries, freshActiveLeafId);
  let sawLiveEntry = false;
  for (const e of existingEntries) {
    if (!knownIds.has(e.id)) {
      knownIds.add(e.id);
      if (!sawLiveEntry) {
        sawLiveEntry = true;
        if (!e.parentId && e.kind !== 'user' && anchorLeafId) {
          merged.push({ ...e, parentId: anchorLeafId });
          continue;
        }
      }
      merged.push(e);
    }
  }
  return merged;
}

/**
 * Merges freshly loaded history into an active streaming session, re-anchoring orphan
 * live entries onto the hydrated active leaf and keeping `activeLeafId` on the latest live entry.
 */
export function mergeStreamingSessionHistory(
  fresh: PersistentChatSession,
  existing: PersistentChatSession,
): PersistentChatSession {
  const entries = mergeSessionEntriesPreservingLive(fresh.entries, existing.entries, fresh.activeLeafId);
  const hasPreservedLive = entries.length > fresh.entries.length;
  const activeLeafId = hasPreservedLive
    ? (entries.at(-1)?.id ?? existing.activeLeafId ?? fresh.activeLeafId)
    : (fresh.activeLeafId ?? existing.activeLeafId);
  return activeLeafId !== undefined ? { ...fresh, entries, activeLeafId } : { ...fresh, entries };
}

export function createQueuedFollowUpItem(
  sessionId: string,
  text: string,
  images?: WireImageAttachment[],
): QueuedFollowUpItem {
  return {
    id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    sessionId,
    text,
    ...(images && images.length > 0 ? { images: images.map((img) => ({ ...img })) } : {}),
    createdAt: Date.now(),
  };
}

export function appendQueuedItemToRecord(
  record: Record<string, QueuedFollowUpItem[]>,
  item: QueuedFollowUpItem,
): Record<string, QueuedFollowUpItem[]> {
  const prev = record[item.sessionId] ?? [];
  return { ...record, [item.sessionId]: [...prev, item] };
}

export function removeQueuedItemFromRecord(
  record: Record<string, QueuedFollowUpItem[]>,
  itemId: string,
): { next: Record<string, QueuedFollowUpItem[]>; removed: QueuedFollowUpItem | null } {
  let removed: QueuedFollowUpItem | null = null;
  let changed = false;
  const next: Record<string, QueuedFollowUpItem[]> = {};
  for (const [sid, items] of Object.entries(record)) {
    const filtered = items.filter((it) => {
      if (it.id === itemId) {
        removed = it;
        changed = true;
        return false;
      }
      return true;
    });
    if (filtered.length > 0) next[sid] = filtered;
  }
  return { next: changed ? next : record, removed };
}

export function clearSessionQueueInRecord(
  record: Record<string, QueuedFollowUpItem[]>,
  sessionId?: string,
): Record<string, QueuedFollowUpItem[]> {
  if (!sessionId) return {};
  if (!(sessionId in record)) return record;
  const next = { ...record };
  delete next[sessionId];
  return next;
}

export function shiftSessionQueueHead(
  record: Record<string, QueuedFollowUpItem[]>,
  sessionId: string,
): { head: QueuedFollowUpItem | null; next: Record<string, QueuedFollowUpItem[]> } {
  const list = record[sessionId];
  if (!list || list.length === 0) return { head: null, next: record };
  const [head, ...rest] = list;
  const next = { ...record };
  if (rest.length > 0) next[sessionId] = rest;
  else delete next[sessionId];
  return { head: head ?? null, next };
}

export function settleSessionQueue(queues: Record<string, QueuedFollowUpItem[]>, sid: string, paused: boolean) {
  const pending = queues[sid];
  if (paused && pending?.length) {
    return { queues: { ...queues, [sid]: pending.map(item => ({ ...item, paused: true })) }, next: undefined };
  }
  const heads = Object.values(queues).flatMap(items => items[0] && !items[0].paused ? [items[0]] : []);
  const next = pending?.[0] ?? heads.sort((left, right) => left.createdAt - right.createdAt)[0];
  return { queues, next: paused ? undefined : next };
}
