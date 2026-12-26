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

export function clearScopedItemsInRecord<T extends { id: string }>(
  prev: Record<string, T[]>,
  scope: string,
  onlyIds?: ReadonlyArray<string>,
): Record<string, T[]> {
  const list = prev[scope];
  if (!list) return prev;
  if (!onlyIds) {
    const next = { ...prev };
    delete next[scope];
    return next;
  }
  const idSet = new Set(onlyIds);
  const kept = list.filter((item) => !idSet.has(item.id));
  if (kept.length === list.length) return prev;
  const next = { ...prev };
  if (kept.length > 0) next[scope] = kept;
  else delete next[scope];
  return next;
}

/**
 * Projects the active root-to-leaf conversation branch from a Pi append-only `SessionTreeEntry[]`.
 * Preserves 100% compatibility with flat legacy fixtures whose entries all have `parentId: null`.
 */
export function getSessionActiveBranchEntries(
  entries: ReadonlyArray<SessionTreeEntry>,
  activeLeafId?: string | null,
): SessionTreeEntry[] {
  if (entries.length === 0 || activeLeafId === null) return [];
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
function sameBranchSiblingInfo(a: BranchSiblingInfo, b: BranchSiblingInfo): boolean {
  if (
    a.index !== b.index ||
    a.total !== b.total ||
    a.prevLeafId !== b.prevLeafId ||
    a.nextLeafId !== b.nextLeafId ||
    a.siblings.length !== b.siblings.length
  ) {
    return false;
  }
  for (let i = 0; i < a.siblings.length; i += 1) {
    if (a.siblings[i]!.entryId !== b.siblings[i]!.entryId || a.siblings[i]!.leafId !== b.siblings[i]!.leafId) {
      return false;
    }
  }
  return true;
}

export function buildSiblingBranchIndex(
  entries: ReadonlyArray<SessionTreeEntry>,
  previousIndex?: ReadonlyMap<string, BranchSiblingInfo>,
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
    siblings.forEach(({ entryId }, position) => {
      const nextInfo: BranchSiblingInfo = {
        index: position, total: siblings.length, siblings,
        prevLeafId: siblings[position - 1]?.leafId ?? null,
        nextLeafId: siblings[position + 1]?.leafId ?? null,
      };
      const prevInfo = previousIndex?.get(entryId);
      index.set(entryId, prevInfo && sameBranchSiblingInfo(prevInfo, nextInfo) ? prevInfo : nextInfo);
    });
  }
  return index;
}

export interface EntryBranchResolution {
  found: boolean;
  onActiveBranch: boolean;
  targetLeafId: string | null;
}

/**
 * Resolves whether `entryId` is already on the active branch or lives on an inactive branch,
 * returning the deepest descendant leaf ID so jumping to `entryId` preserves downstream turns.
 */
export function resolveLeafIdContainingEntry(
  entries: ReadonlyArray<SessionTreeEntry>,
  entryId: string,
  activeLeafId?: string | null,
): EntryBranchResolution {
  const target = entryId.trim();
  if (!target || entries.length === 0) {
    return { found: false, onActiveBranch: false, targetLeafId: null };
  }
  if (!entries.some((e) => e.id === target)) {
    return { found: false, onActiveBranch: false, targetLeafId: null };
  }
  const activeBranch = getSessionActiveBranchEntries(entries, activeLeafId);
  if (activeBranch.some((e) => e.id === target)) {
    return { found: true, onActiveBranch: true, targetLeafId: null };
  }
  const lastChild = new Map<string, string>();
  for (const entry of entries) {
    if (entry.parentId) lastChild.set(entry.parentId, entry.id);
  }
  let current = target;
  const seen = new Set<string>();
  while (lastChild.has(current)) {
    seen.add(current);
    const next = lastChild.get(current)!;
    if (seen.has(next)) break;
    current = next;
  }
  return { found: true, onActiveBranch: false, targetLeafId: current };
}

function activeLeaf(session: PersistentChatSession): string | null {
  const { entries, activeLeafId } = session;
  if (activeLeafId === null) return null;
  if (activeLeafId && entries.some(e => e.id === activeLeafId)) return activeLeafId;
  return entries.at(-1)?.id ?? null;
}

export function resolveSubmittedUserParentId(
  curSession: Pick<PersistentChatSession, 'entries' | 'activeLeafId'> | undefined,
  activeBranchEntries: readonly SessionTreeEntry[],
  opts?: { branchParentId?: string | null; truncateBeforeEntryId?: string },
): string | null {
  if (opts?.branchParentId !== undefined) return opts.branchParentId;
  if (activeBranchEntries.length > 0) return activeBranchEntries[activeBranchEntries.length - 1]!.id;
  if (!opts?.truncateBeforeEntryId && (curSession?.entries.length ?? 0) === 0) {
    return curSession?.activeLeafId ?? null;
  }
  return null;
}

export function appendLiveEntry(session: PersistentChatSession, entry: SessionTreeEntry): PersistentChatSession {
  if (session.entries.some(e => e.id === entry.id)) return session;
  const fallback = entry.kind === 'tool_result' ? entry.toolCallId ?? null : null;
  const parentId = entry.kind === 'user' ? entry.parentId : entry.parentId ?? activeLeaf(session) ?? fallback;
  const linked = parentId === entry.parentId ? entry : { ...entry, parentId };
  return { ...session, activeLeafId: entry.id, entries: [...session.entries, linked], updatedAt: entry.timestamp };
}

// Only advance the server leaf along the current run. Cached siblings are not live output.
export function mergeStreamingSessionHistory(
  fresh: PersistentChatSession, existing: PersistentChatSession, liveEntries: readonly SessionTreeEntry[],
): PersistentChatSession {
  if (!fresh.entries.length) return { ...fresh, entries: existing.entries, activeLeafId: existing.activeLeafId };
  const liveIds = new Set(liveEntries.map(entry => entry.id));
  const first = liveEntries[0];
  const entries = mergeSessionEntriesPreservingLive(fresh.entries, existing.entries);
  let leaf = activeLeaf(fresh);
  for (let i = fresh.entries.length; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!liveIds.has(entry.id)) continue;
    const missingCall = entry.id === first?.id && entry.kind === 'tool_result' && entry.parentId === entry.toolCallId &&
      !entries.some(e => e.id === entry.toolCallId);
    if (entry.kind !== 'user' && (!entry.parentId || missingCall)) entries[i] = { ...entry, parentId: leaf };
    if (entries[i]!.parentId === leaf) leaf = entry.id;
  }
  return { ...fresh, entries, activeLeafId: leaf };
}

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

export function settleSessionQueue(queues: Record<string, QueuedFollowUpItem[]>, sid: string, paused: boolean) {
  const pending = queues[sid];
  if (paused && pending?.length) {
    return { queues: { ...queues, [sid]: pending.map(item => ({ ...item, paused: true })) }, next: undefined };
  }
  const heads = Object.values(queues).flatMap(items => items[0] && !items[0].paused ? [items[0]] : []);
  const next = pending?.[0] ?? heads.sort((left, right) => left.createdAt - right.createdAt)[0];
  return { queues, next: paused ? undefined : next };
}

export function mergeLoadedSessionIntoList(
  previous: readonly PersistentChatSession[],
  fresh: PersistentChatSession,
  before: PersistentChatSession | undefined,
  live: readonly SessionTreeEntry[] | null,
  isEntriesStale?: (entries: readonly SessionTreeEntry[]) => boolean,
): { sessions: PersistentChatSession[]; resolved: PersistentChatSession } {
  const id = fresh.sessionId;
  let resolved: PersistentChatSession = fresh;
  const exists = previous.some((session) => session.sessionId === id);
  const sessions = exists
    ? previous.map((session) => {
        if (session.sessionId !== id) return session;
        if (live) {
          resolved = mergeStreamingSessionHistory(fresh, session, live);
          return resolved;
        }
        if (session.activeLeafId !== before?.activeLeafId && session.entries.length && !isEntriesStale?.(session.entries)) {
          if (!before?.entries.length && session.entries[0]?.kind !== 'user') {
            resolved = mergeStreamingSessionHistory(fresh, session, session.entries);
            return resolved;
          }
          resolved = session;
          return session;
        }
        return fresh;
      })
    : [fresh, ...previous];
  return { sessions, resolved };
}

export function migrateScopedItemsInRecord<T>(
  record: Record<string, T[]>,
  fromScope: string,
  toScope: string,
): Record<string, T[]> {
  const source = record[fromScope];
  if (!source || source.length === 0) return record;
  const next = { ...record, [toScope]: [...(record[toScope] ?? []), ...source] };
  delete next[fromScope];
  return next;
}

export function buildLiveRunPlaceholderSession(
  live: { sessionId: string; startedAt?: string },
  defaults: {
    modelId: string;
    harnessMode: PersistentChatSession['harnessMode'];
    executionPlane: PersistentChatSession['executionPlane'];
  },
): PersistentChatSession {
  const nowIso = live.startedAt || new Date().toISOString();
  return {
    sessionId: live.sessionId,
    title: '正在执行的对话',
    createdAt: nowIso,
    updatedAt: nowIso,
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: defaults.modelId,
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: defaults.harnessMode,
    executionPlane: defaults.executionPlane,
    entries: [],
    todos: [],
  };
}

const MAX_RETAINED_SESSION_ENTRIES = 10;

/** Records a session as recently opened/hydrated (mutates caller-owned ref array outside React state updaters). */
export function recordHydratedSession(lruOrder: string[], sessionId: string): void {
  const idx = lruOrder.indexOf(sessionId);
  if (idx >= 0) lruOrder.splice(idx, 1);
  lruOrder.push(sessionId);
  if (lruOrder.length > 64) lruOrder.splice(0, lruOrder.length - 64);
}

/** Count loaded messages or the authoritative summary count, whichever is greater. */
export function knownSessionEntryCount(session: PersistentChatSession): number {
  const reported = (session as PersistentChatSession & { entryCount?: unknown }).entryCount;
  return typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= 0
    ? Math.max(reported, session.entries.length)
    : session.entries.length;
}

/** Pure helper keeping full message arrays for the active, streaming, and 10 most recent hydrated sessions (metadata preserved). */
export function pruneCachedSessionEntries(
  lruOrder: readonly string[],
  sessions: PersistentChatSession[],
  activeId: string,
  streamingId: string | null,
  enabled: boolean,
): PersistentChatSession[] {
  if (!enabled || sessions.length <= MAX_RETAINED_SESSION_ENTRIES) return sessions;
  const hydratedById = new Map<string, PersistentChatSession>();
  for (const s of sessions) if (s.entries.length > 0) hydratedById.set(s.sessionId, s);
  if (hydratedById.size <= MAX_RETAINED_SESSION_ENTRIES) return sessions;
  const keep = new Set<string>([activeId]);
  if (streamingId) keep.add(streamingId);
  for (let i = lruOrder.length - 1; i >= 0 && keep.size < MAX_RETAINED_SESSION_ENTRIES; i -= 1) {
    const sid = lruOrder[i]!;
    if (hydratedById.has(sid)) keep.add(sid);
  }
  if (keep.size < MAX_RETAINED_SESSION_ENTRIES) {
    for (const s of sessions) {
      if (keep.size >= MAX_RETAINED_SESSION_ENTRIES) break;
      if (s.entries.length > 0) keep.add(s.sessionId);
    }
  }
  let changed = false;
  const pruned = sessions.map((s) => {
    if (s.entries.length === 0 || keep.has(s.sessionId)) return s;
    changed = true;
    return { ...s, entryCount: knownSessionEntryCount(s), entries: [] };
  });
  return changed ? pruned : sessions;
}
