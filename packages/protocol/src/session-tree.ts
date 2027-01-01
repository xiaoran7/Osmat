import type { SessionTreeEntry } from './harness.js';
import type { TodoChecklistItem, TodoChecklistStatus } from './v2-product.js';

export interface SessionContextSummary {
  entryCount: number;
  snapshotLeafId: string | null;
  messagesTokens: number;
  toolsTokens: number;
  meterTokensAfter?: number;
  meterToolSchemaTokens?: number;
  postMeterSavedTokens?: number;
  keptToolsTokens?: number;
  meterFoldOnly?: boolean;
}

export const ROOT_BRANCH_PROMPT_KEY = '__root__';

export function resolveEffectiveSessionLeafId(
  entries?: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
): string | null {
  if (!entries || entries.length === 0) return null;
  if (activeLeafId === undefined) return entries[entries.length - 1]?.id ?? null;
  if (activeLeafId === null) return null;
  const trimmed = activeLeafId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function deriveBranchPromptKey(
  entries?: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
): string {
  const leafId = resolveEffectiveSessionLeafId(entries, activeLeafId);
  return leafId ?? ROOT_BRANCH_PROMPT_KEY;
}

function hasNonEmptyParentId(entry: SessionTreeEntry): boolean {
  return typeof entry.parentId === 'string' && entry.parentId.trim().length > 0;
}

/**
 * Returns the exclusive end index of the leading legacy flat prefix, or `0` if none exists.
 * A leading legacy flat prefix is a run of `>= 2` consecutive entries with unset `parentId`
 * containing at least one non-`user` entry, stopping before any `user` entry at `idx > 0`
 * that is already referenced as a parent by a tree-linked entry (an existing independent
 * root branch).
 */
function findLegacyFlatPrefixLength(entries: readonly SessionTreeEntry[]): number {
  let flatRunLen = 0;
  while (flatRunLen < entries.length && !hasNonEmptyParentId(entries[flatRunLen]!)) {
    flatRunLen += 1;
  }
  if (flatRunLen < 2) return 0;

  if (flatRunLen < entries.length) {
    const referencedParentIds = new Set<string>();
    for (let i = flatRunLen; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (hasNonEmptyParentId(entry)) {
        referencedParentIds.add(entry.parentId!.trim());
      }
    }
    for (let i = 1; i < flatRunLen; i += 1) {
      const entry = entries[i]!;
      if (entry.kind === 'user' && referencedParentIds.has(entry.id)) {
        flatRunLen = i;
        break;
      }
    }
  }

  if (flatRunLen < 2) return 0;
  for (let i = 0; i < flatRunLen; i += 1) {
    if (entries[i]!.kind !== 'user') return flatRunLen;
  }
  return 0;
}

/**
 * Pure active-branch projection shared across protocol consumers:
 * - Returns `[]` when `entries` is empty or `activeLeafId === null` (explicit root).
 * - Preserves legacy flat sessions (`!hasTreeLinks && activeLeafId === undefined`) as a shallow copy.
 * - Walks `parentId` links from `effectiveLeafId` with cycle protection, returns `[]` if missing,
 *   and preserves any leading flat legacy prefix before the walked root.
 */
export function projectActiveBranchEntries(
  entries: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
): SessionTreeEntry[] {
  if (entries.length === 0 || activeLeafId === null) return [];
  const hasTreeLinks = entries.some(hasNonEmptyParentId);
  if (!hasTreeLinks && activeLeafId === undefined) {
    return entries.slice();
  }

  const effectiveLeafId = resolveEffectiveSessionLeafId(entries, activeLeafId);
  if (!effectiveLeafId) return [];

  const byId = new Map<string, SessionTreeEntry>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
  }
  const leaf = byId.get(effectiveLeafId);
  if (!leaf) return [];

  const chain: SessionTreeEntry[] = [];
  const seen = new Set<string>();
  let cursor: SessionTreeEntry | undefined = leaf;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    const parentId: string = typeof cursor.parentId === 'string' ? cursor.parentId.trim() : '';
    cursor = parentId ? byId.get(parentId) : undefined;
  }
  chain.reverse();

  const head = chain[0];
  if (head && !hasNonEmptyParentId(head)) {
    const legacyFlatPrefixLen = findLegacyFlatPrefixLength(entries);
    if (legacyFlatPrefixLen > 0) {
      const headIdx = entries.findIndex((e) => e.id === head.id);
      if (headIdx > 0 && headIdx < legacyFlatPrefixLen) {
        return [...entries.slice(0, headIdx), ...chain];
      }
    }
  }
  return chain;
}

/**
 * Resolves the effective `branchParentId` for forking before `targetEntryId`.
 * Returns the entry's own `parentId` when non-empty; for legacy flat entries with unset
 * `parentId`, projects the active branch and returns the immediately preceding entry ID
 * (or `null` when at index 0 or not on the active branch).
 */
export function resolveBranchParentIdForEntry(
  entries: readonly SessionTreeEntry[],
  targetEntryId: string,
  activeLeafId?: string | null,
): string | null {
  const targetId = targetEntryId.trim();
  if (!targetId || entries.length === 0) return null;
  const target = entries.find((e) => e.id === targetId);
  if (!target) return null;
  if (hasNonEmptyParentId(target)) return target.parentId!.trim();
  const branch = projectActiveBranchEntries(entries, activeLeafId);
  const branchIdx = branch.findIndex((e) => e.id === targetId);
  return branchIdx > 0 ? branch[branchIdx - 1]!.id : null;
}

/**
 * Materializes linear `parentId` links for a leading legacy flat prefix (stopping before any
 * existing independent `user` root branch). Keeps `entries[0].parentId` as `null`, links each
 * flat entry `i > 0` in the prefix to `entries[i - 1].id`, and returns the original array
 * reference unchanged when no legacy flat prefix exists.
 */
export function normalizeLegacyFlatEntryParents(entries: SessionTreeEntry[]): SessionTreeEntry[];
export function normalizeLegacyFlatEntryParents(entries: readonly SessionTreeEntry[]): readonly SessionTreeEntry[];
export function normalizeLegacyFlatEntryParents(
  entries: readonly SessionTreeEntry[],
): readonly SessionTreeEntry[] {
  const legacyFlatPrefixLen = findLegacyFlatPrefixLength(entries);
  if (legacyFlatPrefixLen < 2) return entries;

  const next = entries.slice();
  if (next[0]!.parentId !== null) {
    next[0] = { ...next[0]!, parentId: null };
  }
  for (let i = 1; i < legacyFlatPrefixLen; i += 1) {
    next[i] = { ...next[i]!, parentId: next[i - 1]!.id };
  }
  return next;
}

/**
 * Formats a single-line sidebar preview (max 140 chars, surrogate-pair safe) for a single
 * `assistant` or `user` entry, or returns `''` when the entry carries no previewable text.
 */
export function formatSessionEntryPreview(entry: SessionTreeEntry): string {
  if ((entry.kind !== 'assistant' && entry.kind !== 'user') || !entry.content) return '';
  const limit = 140;
  if (entry.content.length <= limit) return entry.content.replace(/\s+/g, ' ').trim();
  const chars: string[] = [];
  let length = 0;
  let pendingSpace = false;
  for (const char of entry.content.trim()) {
    if (/\s/.test(char)) {
      pendingSpace = length > 0;
      continue;
    }
    if (pendingSpace) {
      chars.push(' ');
      length += 1;
      pendingSpace = false;
    }
    if (length + char.length > limit) break;
    chars.push(char);
    length += char.length;
    if (length === limit) break;
  }
  return chars.join('');
}

/**
 * Derives a single-line sidebar preview (max 140 chars) from the latest non-empty
 * `assistant` or `user` message on the active branch.
 */
export function deriveBranchPreview(
  entries: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
): string {
  const branchEntries = projectActiveBranchEntries(entries, activeLeafId);
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const preview = formatSessionEntryPreview(branchEntries[i]!);
    if (preview) return preview;
  }
  return '';
}

function parseTodoWriteToolResult(content: string | undefined): TodoChecklistItem[] | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as { ok?: boolean; todos?: unknown };
    if (!parsed || typeof parsed !== 'object' || parsed.ok === false || !Array.isArray(parsed.todos)) {
      return null;
    }
    return parsed.todos.map((item, idx) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const rawStatus = String(rec.status ?? 'pending');
      const status: TodoChecklistStatus =
        rawStatus === 'in_progress' || rawStatus === 'completed' ? rawStatus : 'pending';
      return {
        id: String(rec.id ?? `todo-${idx + 1}`).trim() || `todo-${idx + 1}`,
        title: String(rec.title ?? `Step ${idx + 1}`).trim(),
        status,
      };
    });
  } catch {
    return null;
  }
}

function isTodoWriteResultEntry(entry: SessionTreeEntry): boolean {
  return (
    entry.kind === 'tool_result' &&
    entry.toolName === 'todo_write' &&
    !entry.isError &&
    entry.toolStatus !== 'blocked' &&
    entry.toolStatus !== 'failed'
  );
}

/** Returns `true` when `entry` is a valid, non-error `todo_write` tool result carrying a checklist payload. */
export function isValidTodoWriteEntry(entry: SessionTreeEntry): boolean {
  return isTodoWriteResultEntry(entry) && parseTodoWriteToolResult(entry.content) !== null;
}

export function hasTodoWriteEntries(entries?: readonly SessionTreeEntry[]): boolean {
  if (!entries || entries.length === 0) return false;
  for (let i = 0; i < entries.length; i += 1) {
    if (isValidTodoWriteEntry(entries[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure branch-scoped todo resolver:
 * - Scans the shared active-branch projection newest-first, including the legacy flat prefix.
 * - Falls back to `fallbackTodos` (`sessions.todos_json`) ONLY when the session tree contains zero `todo_write`
 *   entries, preserving legacy sessions while keeping sibling branches without `todo_write` strictly empty.
 */
export function resolveBranchTodos(
  entries: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
  fallbackTodos?: readonly TodoChecklistItem[],
  activeBranch?: readonly SessionTreeEntry[],
): TodoChecklistItem[] {
  if (!hasTodoWriteEntries(entries)) {
    return (fallbackTodos ?? []).map((t) => ({ ...t }));
  }
  const branchEntries = activeBranch ?? projectActiveBranchEntries(entries, activeLeafId);
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i]!;
    if (!isTodoWriteResultEntry(entry)) continue;
    const parsed = parseTodoWriteToolResult(entry.content);
    if (parsed !== null) return parsed;
  }
  return [];
}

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

  const normalizedEntries = normalizeLegacyFlatEntryParents(entries);
  const childrenByParent = new Map<string, string[]>();
  for (let i = 0; i < normalizedEntries.length; i += 1) {
    const entry = normalizedEntries[i]!;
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
  const target = normalizedEntries[targetIdx]!;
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

export function sameBranchSiblingInfo(a: BranchSiblingInfo, b: BranchSiblingInfo): boolean {
  if (a === b) return true;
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

/**
 * Computes `< index+1 / total >` sibling branch navigation descriptors for `user` and `assistant`
 * entries after normalizing any leading legacy flat prefix.
 * - `user` entries group by immediate `parentId`.
 * - `assistant` entries walk upward past intermediate non-dialogue entries (`tool_call`,
 *   `tool_result`, `system_delta`, `compaction`, `context_edit`, `mode_handoff`, `approval_gate`)
 *   and intermediate `assistant` steps to their owning `user` ancestor (or root), filtering out
 *   strict ancestor assistants on the same linear chain so multi-step tool loops never create
 *   false sibling groups.
 * When `includedEntryIds` is provided, only descriptors for those entry IDs are materialized.
 */
export function indexSiblingBranches(
  entries: readonly SessionTreeEntry[],
  includedEntryIds?: ReadonlySet<string>,
): Map<string, BranchSiblingInfo> {
  const index = new Map<string, BranchSiblingInfo>();
  if (
    entries.length < 2 ||
    (includedEntryIds && includedEntryIds.size === 0) ||
    (!entries.some((entry) => entry.parentId) && entries.some((entry) => entry.kind !== 'user'))
  ) {
    return index;
  }

  const normalizedEntries = normalizeLegacyFlatEntryParents(entries);
  const byId = new Map<string, SessionTreeEntry>();
  const lastChild = new Map<string, string>();
  for (const entry of normalizedEntries) {
    byId.set(entry.id, entry);
    const parentId = typeof entry.parentId === 'string' ? entry.parentId.trim() : '';
    if (parentId) lastChild.set(parentId, entry.id);
  }

  interface AssistantOwnerMeta {
    ownerKey: string;
    parentAssistantId: string | null;
  }

  const ownerMetaByEntryId = new Map<string, AssistantOwnerMeta>();
  const resolveAssistantMeta = (start: SessionTreeEntry): AssistantOwnerMeta => {
    const cached = ownerMetaByEntryId.get(start.id);
    if (cached !== undefined) return cached;

    const path: string[] = [start.id];
    const seen = new Set<string>([start.id]);
    let current: SessionTreeEntry = start;
    let ownerKey = '';
    let baseAssistantId: string | null = null;
    let cycled = false;

    while (true) {
      const parentId = typeof current.parentId === 'string' ? current.parentId.trim() : '';
      if (!parentId) {
        ownerKey = '';
        break;
      }
      if (seen.has(parentId)) {
        cycled = true;
        ownerKey = '';
        break;
      }
      const parent = byId.get(parentId);
      if (!parent) {
        ownerKey = parentId;
        break;
      }
      if (parent.kind === 'user') {
        ownerKey = parent.id;
        break;
      }
      const parentCached = ownerMetaByEntryId.get(parent.id);
      if (parentCached !== undefined) {
        ownerKey = parentCached.ownerKey;
        baseAssistantId = parent.kind === 'assistant' ? parent.id : parentCached.parentAssistantId;
        break;
      }
      seen.add(parent.id);
      path.push(parent.id);
      current = parent;
    }

    if (cycled) {
      return { ownerKey: '', parentAssistantId: null };
    }

    let nearestAssistantId = baseAssistantId;
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const id = path[i]!;
      ownerMetaByEntryId.set(id, { ownerKey, parentAssistantId: nearestAssistantId });
      if (byId.get(id)?.kind === 'assistant') {
        nearestAssistantId = id;
      }
    }
    return ownerMetaByEntryId.get(start.id)!;
  };

  const resolveEntryGroupKey = (entry: SessionTreeEntry): string => {
    const ownerKey =
      entry.kind === 'assistant'
        ? resolveAssistantMeta(entry).ownerKey
        : (typeof entry.parentId === 'string' ? entry.parentId.trim() : '');
    return `${entry.kind}:${ownerKey}`;
  };

  const includedKeys = includedEntryIds
    ? new Set(
        normalizedEntries
          .filter((entry) => includedEntryIds.has(entry.id) && (entry.kind === 'user' || entry.kind === 'assistant'))
          .map((entry) => resolveEntryGroupKey(entry)),
      )
    : null;
  if (includedKeys && includedKeys.size === 0) return index;

  const groups = new Map<string, string[]>();
  for (const entry of normalizedEntries) {
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    const key = resolveEntryGroupKey(entry);
    if (includedKeys && !includedKeys.has(key)) continue;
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

  const getParentAssistantId = (entryId: string): string | null =>
    ownerMetaByEntryId.get(entryId)?.parentAssistantId ?? null;

  const hasSameTurnAssistantAncestorIn = (entryId: string, targets: ReadonlySet<string>): boolean => {
    let cursor = getParentAssistantId(entryId);
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      if (targets.has(cursor)) return true;
      seen.add(cursor);
      cursor = getParentAssistantId(cursor);
    }
    return false;
  };

  const filterAssistantGroup = (rawGroup: readonly string[]): string[] => {
    const nonTerminalInGroup = new Set<string>();
    for (const entryId of rawGroup) {
      const parentAssistantId = getParentAssistantId(entryId);
      if (parentAssistantId) nonTerminalInGroup.add(parentAssistantId);
    }
    if (!includedEntryIds) {
      return nonTerminalInGroup.size > 0
        ? rawGroup.filter((entryId) => !nonTerminalInGroup.has(entryId))
        : [...rawGroup];
    }

    const includedInGroup = rawGroup.filter((entryId) => includedEntryIds.has(entryId));
    if (includedInGroup.length === 0) return [];

    const nonTerminalOnIncluded = new Set<string>();
    for (const entryId of includedInGroup) {
      let cursor = getParentAssistantId(entryId);
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        nonTerminalOnIncluded.add(cursor);
        seen.add(cursor);
        cursor = getParentAssistantId(cursor);
      }
    }
    const includedTerminalIds = new Set(
      includedInGroup.filter((entryId) => !nonTerminalOnIncluded.has(entryId)),
    );

    return rawGroup.filter((entryId) => {
      if (includedEntryIds.has(entryId)) return includedTerminalIds.has(entryId);
      return !nonTerminalInGroup.has(entryId) && !hasSameTurnAssistantAncestorIn(entryId, includedTerminalIds);
    });
  };

  for (const [key, rawGroup] of groups) {
    const group = key.startsWith('assistant:') ? filterAssistantGroup(rawGroup) : rawGroup;
    if (group.length < 2) continue;
    if (includedEntryIds && !group.some((entryId) => includedEntryIds.has(entryId))) continue;
    const siblings = group.map((entryId) => ({ entryId, leafId: resolveDeepestLeafId(entryId) }));
    for (let position = 0; position < siblings.length; position += 1) {
      const entryId = siblings[position]!.entryId;
      if (includedEntryIds && !includedEntryIds.has(entryId)) continue;
      index.set(entryId, {
        index: position,
        total: siblings.length,
        prevLeafId: siblings[position - 1]?.leafId ?? null,
        nextLeafId: siblings[position + 1]?.leafId ?? null,
        siblings,
      });
    }
  }

  return index;
}
