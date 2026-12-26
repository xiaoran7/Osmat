import type { SessionTreeEntry } from './harness.js';
import type { TodoChecklistItem, TodoChecklistStatus } from './v2-product.js';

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
  if (head && !hasNonEmptyParentId(head) && head.kind !== 'user') {
    const headIdx = entries.findIndex((e) => e.id === head.id);
    if (headIdx > 0 && entries.slice(0, headIdx).every((e) => !hasNonEmptyParentId(e))) {
      return [...entries.slice(0, headIdx), ...chain];
    }
  }
  return chain;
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
    const entry = branchEntries[i]!;
    if ((entry.kind === 'assistant' || entry.kind === 'user') && entry.content) {
      const normalized = entry.content.replace(/\s+/g, ' ').trim();
      if (normalized) {
        const end = Math.min(normalized.length, 140);
        const last = normalized.charCodeAt(end - 1);
        const next = normalized.charCodeAt(end);
        return normalized.slice(0, last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF ? end - 1 : end);
      }
    }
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

export function hasTodoWriteEntries(entries?: readonly SessionTreeEntry[]): boolean {
  if (!entries || entries.length === 0) return false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (isTodoWriteResultEntry(entry) && parseTodoWriteToolResult(entry.content) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Pure branch-scoped todo resolver:
 * - Walks the active branch from `effectiveLeafId` to root and extracts the latest valid `todo_write` snapshot.
 * - Falls back to `fallbackTodos` (`sessions.todos_json`) ONLY when the session tree contains zero `todo_write`
 *   entries, preserving legacy sessions while keeping sibling branches without `todo_write` strictly empty.
 */
export function resolveBranchTodos(
  entries: readonly SessionTreeEntry[],
  activeLeafId?: string | null,
  fallbackTodos?: readonly TodoChecklistItem[],
): TodoChecklistItem[] {
  if (!hasTodoWriteEntries(entries)) {
    return (fallbackTodos ?? []).map((t) => ({ ...t }));
  }
  const leafId = resolveEffectiveSessionLeafId(entries, activeLeafId);
  if (!leafId) return [];

  const byId = new Map<string, SessionTreeEntry>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
  }
  if (!byId.has(leafId)) return [];

  const visited = new Set<string>();
  let cursorId: string | null = leafId;
  while (cursorId !== null) {
    if (visited.has(cursorId)) break;
    const node = byId.get(cursorId);
    if (!node) break;
    visited.add(cursorId);
    if (isTodoWriteResultEntry(node)) {
      const parsed = parseTodoWriteToolResult(node.content);
      if (parsed !== null) return parsed;
    }
    cursorId = node.parentId;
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
