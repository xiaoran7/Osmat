/**
 * O(k) incremental append fast-path helpers for `ProductStore.appendSessionEntriesFast`.
 * - Detects strict active-leaf appends so streamed turns avoid O(N) full-tree rescans.
 * - Maintains incremental `lastPreview` and `hasBranches` metadata in O(k).
 * Author: Tanner
 */
import {
  deriveBranchPreview,
  estimateSessionEntryBytes,
  formatSessionEntryPreview,
  isValidTodoWriteEntry,
  resolveEffectiveSessionLeafId,
  type PersistentChatSession,
  type SessionTreeEntry,
  type TodoChecklistItem,
} from '@osmat/protocol';
import type { SessionSummaryRow } from './product-sqlite-schema.js';
import { cloneEntry, syncBranchTodosToSessionAndMeta } from './product-store-helpers.js';

function hasNonEmptyParentId(entry: SessionTreeEntry): boolean {
  return typeof entry.parentId === 'string' && entry.parentId.trim().length > 0;
}

export interface ActiveLeafAppendFastPathInput {
  existingEntries: readonly SessionTreeEntry[];
  existingActiveLeafId?: string | null;
  indexById: ReadonlyMap<string, number>;
  incomingEntries: readonly SessionTreeEntry[];
  preserveActiveLeaf: boolean;
}

/**
 * Returns `true` only when `incomingEntries` strictly extends the previous active leaf
 * (or starts a new root chain on an empty session) with no ID overwrites and no valid
 * `todo_write` results, guaranteeing active-branch todos are unchanged and `lastPreview`
 * can be derived from `incomingEntries` alone in O(k).
 */
export function canUseActiveLeafAppendFastPath(input: ActiveLeafAppendFastPathInput): boolean {
  const { existingEntries, existingActiveLeafId, indexById, incomingEntries, preserveActiveLeaf } = input;
  if (incomingEntries.length === 0 || preserveActiveLeaf) return false;

  const seenIncoming = new Set<string>();
  if (existingEntries.length === 0) {
    let expectedParentId: string | null = null;
    for (let i = 0; i < incomingEntries.length; i += 1) {
      const entry = incomingEntries[i]!;
      if (indexById.has(entry.id) || seenIncoming.has(entry.id)) return false;
      if (isValidTodoWriteEntry(entry)) return false;
      if (i === 0) {
        if (hasNonEmptyParentId(entry)) return false;
      } else {
        if (typeof entry.parentId !== 'string' || !expectedParentId || entry.parentId.trim() !== expectedParentId) {
          return false;
        }
      }
      seenIncoming.add(entry.id);
      expectedParentId = entry.id;
    }
    return true;
  }

  const prevLeafId = resolveEffectiveSessionLeafId(existingEntries, existingActiveLeafId);
  if (!prevLeafId) return false;
  const prevLeafIdx = indexById.get(prevLeafId);
  if (prevLeafIdx === undefined) return false;
  // Exclude legacy flat / multi-root leaves at index > 0 where adding a tree link could shift flat-prefix rules.
  if (prevLeafIdx > 0 && !hasNonEmptyParentId(existingEntries[prevLeafIdx]!)) return false;

  let expectedParentId = prevLeafId;
  for (let i = 0; i < incomingEntries.length; i += 1) {
    const entry = incomingEntries[i]!;
    if (indexById.has(entry.id) || seenIncoming.has(entry.id)) return false;
    if (isValidTodoWriteEntry(entry)) return false;
    if (typeof entry.parentId !== 'string' || !expectedParentId || entry.parentId.trim() !== expectedParentId) {
      return false;
    }
    seenIncoming.add(entry.id);
    expectedParentId = entry.id;
  }
  return true;
}

/** Computes the next sidebar preview in O(k) by scanning `incomingEntries` newest-first. */
export function deriveIncrementalAppendPreview(
  prevPreview: string,
  incomingEntries: readonly SessionTreeEntry[],
): string {
  for (let i = incomingEntries.length - 1; i >= 0; i -= 1) {
    const preview = formatSessionEntryPreview(incomingEntries[i]!);
    if (preview) return preview;
  }
  return prevPreview;
}

/**
 * O(1) linearity check before pushing `incoming` onto an already strictly-linear `existingEntries`.
 * Returns `true` if pushing `incoming` breaks strict linearity (so `hasBranches` must become `true`).
 */
export function doesPushBreakStrictLinearity(
  existingEntries: readonly SessionTreeEntry[],
  incoming: SessionTreeEntry,
): boolean {
  const len = existingEntries.length;
  if (len === 0) return false;
  if (len === 1) {
    const first = existingEntries[0]!;
    if (first.parentId) return true;
    if (incoming.parentId === first.id && first.id.trim().length > 0) return false;
    if (!incoming.parentId && (first.kind !== 'user' || incoming.kind !== 'user')) return false;
    return true;
  }
  const prev = existingEntries[len - 1]!;
  if (prev.parentId) {
    return !(incoming.parentId === prev.id && prev.id.trim().length > 0);
  }
  return Boolean(incoming.parentId);
}

/** Applies incoming entries in O(k) to `entries` + `indexById` while maintaining `hasBranches` in O(k). */
export function applyIncomingEntriesToSession(
  entries: SessionTreeEntry[],
  indexById: Map<string, number>,
  incomingEntries: readonly SessionTreeEntry[],
  prevHasBranches: boolean,
): { deltaRows: Array<{ seq: number; entry: SessionTreeEntry }>; nextHasBranches: boolean; byteDelta: number } {
  let nextHasBranches = prevHasBranches;
  let byteDelta = 0;
  const deltaRows: Array<{ seq: number; entry: SessionTreeEntry }> = [];
  for (let i = 0; i < incomingEntries.length; i += 1) {
    const cloned = cloneEntry(incomingEntries[i]!);
    byteDelta += estimateSessionEntryBytes(cloned);
    const prevIdx = indexById.get(cloned.id);
    if (prevIdx !== undefined) {
      const prevEntry = entries[prevIdx]!;
      byteDelta -= estimateSessionEntryBytes(prevEntry);
      if (
        !nextHasBranches &&
        entries.length > 1 &&
        (prevEntry.parentId !== cloned.parentId || prevEntry.kind !== cloned.kind)
      ) {
        nextHasBranches = true;
      }
      entries[prevIdx] = cloned;
      deltaRows.push({ seq: prevIdx, entry: cloned });
    } else {
      if (!nextHasBranches && doesPushBreakStrictLinearity(entries, cloned)) {
        nextHasBranches = true;
      }
      const nextSeq = entries.length;
      indexById.set(cloned.id, nextSeq);
      entries.push(cloned);
      deltaRows.push({ seq: nextSeq, entry: cloned });
    }
  }
  return { deltaRows, nextHasBranches, byteDelta };
}

/**
 * Applies incoming entries, active-leaf pointer, branch todos, preview, and linearity updates
 * to `existing` + `meta`, using the O(k) active-leaf fast path whenever eligible.
 */
export function applySessionAppendMutation(
  existing: PersistentChatSession,
  meta: SessionSummaryRow,
  indexes: Map<string, Map<string, number>>,
  incomingEntries: readonly SessionTreeEntry[],
  todos: readonly TodoChecklistItem[] | undefined,
  preserveActiveLeaf: boolean,
  now: string,
) {
  let indexById = indexes.get(existing.sessionId);
  if (!indexById) {
    indexById = new Map();
    for (let index = 0; index < existing.entries.length; index += 1) indexById.set(existing.entries[index]!.id, index);
    indexes.set(existing.sessionId, indexById);
  }
  const useFastPath = canUseActiveLeafAppendFastPath({
    existingEntries: existing.entries,
    existingActiveLeafId: existing.activeLeafId,
    indexById,
    incomingEntries,
    preserveActiveLeaf,
  });
  const { deltaRows, nextHasBranches, byteDelta } = applyIncomingEntriesToSession(
    existing.entries,
    indexById,
    incomingEntries,
    meta.hasBranches ?? true,
  );
  if (incomingEntries.length > 0 && !preserveActiveLeaf) {
    const lastAppendedId = incomingEntries[incomingEntries.length - 1]!.id;
    existing.activeLeafId = lastAppendedId;
    meta.activeLeafId = lastAppendedId;
  }
  if (Array.isArray(todos)) {
    const clonedTodos = todos.map((t) => ({ ...t }));
    existing.todos = clonedTodos;
    meta.todos = clonedTodos;
  } else if (incomingEntries.length > 0 && !useFastPath) {
    syncBranchTodosToSessionAndMeta(existing, meta, existing.todos);
  }
  existing.updatedAt = now;
  meta.updatedAt = now;
  meta.entryCount = existing.entries.length;
  meta.hasBranches = nextHasBranches;
  meta.lastPreview = useFastPath
    ? deriveIncrementalAppendPreview(meta.lastPreview, incomingEntries)
    : deriveBranchPreview(existing.entries, existing.activeLeafId);
  return { deltaRows, byteDelta };
}
