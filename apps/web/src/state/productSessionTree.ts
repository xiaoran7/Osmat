/**
 * Osmat v2.6.5 — Pi Non-Destructive Session Tree Projection, Sibling Branch Navigation & Scoped Composer Queue (`productSessionTree.ts`).
 * Extracted from `useProductStore.ts` / `productRunActions.ts` to keep every file clean and <= 800 lines.
 * Author: Tanner
 */
import type { SessionTreeEntry, WireImageAttachment } from '@osmat/protocol';

export interface QueuedFollowUpItem {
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
export function getSiblingBranchesForEntry(
  entries: ReadonlyArray<SessionTreeEntry>,
  entryId: string,
): BranchSiblingInfo | null {
  if (entries.length < 2 || !entryId) return null;
  const hasAnyParentLink = entries.some((e) => e.parentId !== null && e.parentId !== undefined && e.parentId !== '');
  const isFlatLegacyTranscript = !hasAnyParentLink && entries.some((e) => !e.parentId && e.kind !== 'user');
  if (isFlatLegacyTranscript) return null;

  const byId = new Map<string, SessionTreeEntry>();
  const childrenByParent = new Map<string, SessionTreeEntry[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    byId.set(e.id, e);
    const key = e.parentId ?? '__root__';
    let list = childrenByParent.get(key);
    if (!list) {
      list = [];
      childrenByParent.set(key, list);
    }
    list.push(e);
  }

  const target = byId.get(entryId);
  if (!target || (target.kind !== 'user' && target.kind !== 'assistant')) return null;

  const parentKey = target.parentId ?? '__root__';
  const rawSiblings = childrenByParent.get(parentKey) ?? [];
  const siblings = rawSiblings.filter((e) => e.kind === target.kind);
  if (siblings.length <= 1) return null;

  const resolveDeepestLeafId = (startId: string): string => {
    let curId = startId;
    const seen = new Set<string>([curId]);
    while (true) {
      const kids = childrenByParent.get(curId);
      if (!kids || kids.length === 0) return curId;
      const next = kids[kids.length - 1]!;
      if (seen.has(next.id)) return curId;
      seen.add(next.id);
      curId = next.id;
    }
  };

  const targets: BranchSiblingTarget[] = siblings.map((sib) => ({
    entryId: sib.id,
    leafId: resolveDeepestLeafId(sib.id),
  }));
  const index = targets.findIndex((t) => t.entryId === entryId);
  if (index === -1) return null;

  return {
    index,
    total: targets.length,
    prevLeafId: index > 0 ? targets[index - 1]!.leafId : null,
    nextLeafId: index + 1 < targets.length ? targets[index + 1]!.leafId : null,
    siblings: targets,
  };
}

/**
 * Merges a freshly fetched server session with any newer live-streaming local entries
 * so `selectSession` never wipes in-flight streaming entries.
 */
export function mergeSessionEntriesPreservingLive(
  freshEntries: readonly SessionTreeEntry[],
  existingEntries: readonly SessionTreeEntry[],
): SessionTreeEntry[] {
  if (existingEntries.length === 0) return [...freshEntries];
  if (freshEntries.length === 0) return [...existingEntries];
  const merged = [...freshEntries];
  const knownIds = new Set(freshEntries.map((e) => e.id));
  for (const e of existingEntries) {
    if (!knownIds.has(e.id)) {
      knownIds.add(e.id);
      merged.push(e);
    }
  }
  return merged;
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
