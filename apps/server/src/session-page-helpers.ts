/**
 * Session pagination & sibling-fork descriptor helpers (`session-page-helpers.ts`).
 * - Supports backward-compatible head-first (`offset`/`limit`) and tail-first (`tail=1`) slicing.
 * - Computes lightweight sibling-fork descriptors for loaded active-branch entries so web clients
 *   preserve branch switcher indicators without downloading inactive branches.
 * Author: Tanner
 */
import { computeActiveBranchContextSummary } from '@osmat/harness';
import {
  indexSiblingBranches,
  projectActiveBranchEntries,
  type BranchSiblingInfo,
  type BranchSiblingTarget,
  type PersistentChatSession,
  type SessionContextSummary,
  type SessionTreeEntry,
} from '@osmat/protocol';
import type { SessionSummaryRow, SqliteDatabaseLike } from './product-sqlite-schema.js';
import { cloneEntry, summaryRowToSession } from './product-store-helpers.js';

export const DEFAULT_SESSION_PAGE_LIMIT = 100;
export const MAX_SESSION_PAGE_LIMIT = 500;

export type SessionBranchSiblingTarget = BranchSiblingTarget;
export type SessionBranchSiblingInfo = BranchSiblingInfo;

export interface SessionPageOptions {
  offset?: number;
  limit?: number;
  activeBranchOnly?: boolean;
  tail?: boolean;
}

export interface SessionPageResult {
  session: PersistentChatSession & { entryCount: number };
  totalEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  siblingBranches?: Record<string, SessionBranchSiblingInfo>;
  contextSummary?: SessionContextSummary;
}

export interface ColdSessionPageReader {
  getSessionEntries(sessionId: string, opts?: { offset?: number; limit?: number; tail?: boolean }): SessionTreeEntry[];
  getLatestSessionEntryId(sessionId: string): string | undefined;
  getBranchPage(meta: SessionSummaryRow, opts: SessionPageOptions, summary?: SessionContextSummary): SessionPageResult | undefined;
}

export const BRANCH_NODE_SQL = `CASE WHEN json_valid(payload_json) THEN json_object(
  'id', entry_id, 'kind', kind, 'parentId', json_extract(payload_json, '$.parentId'),
  'timestamp', json_extract(payload_json, '$.timestamp'), 'harnessMode', json_extract(payload_json, '$.harnessMode'),
  'toolName', json_extract(payload_json, '$.toolName')
) END`;

export function readColdBranchPage(
  db: SqliteDatabaseLike,
  meta: SessionSummaryRow,
  opts: SessionPageOptions,
  summary?: SessionContextSummary,
): SessionPageResult | undefined {
  const row = db.prepare(`SELECT group_concat(node) AS nodes FROM (
    SELECT ${BRANCH_NODE_SQL} AS node FROM session_entries INDEXED BY idx_entries_branch_nodes
    WHERE session_id = ? ORDER BY seq
  )`).get(meta.sessionId);
  const nodes = JSON.parse(`[${row?.nodes ?? ''}]`) as SessionTreeEntry[];
  if (nodes.length !== meta.entryCount) return undefined;
  const branch = projectActiveBranchEntries(nodes, meta.activeLeafId);
  const { slice, ...page } = computeSessionPageSlice(branch, opts);
  const ids = new Set((summary ? slice : branch).map((node) => node.id));
  const payloads = db.prepare(`SELECT payload_json FROM session_entries
    WHERE session_id = ? AND entry_id IN (SELECT value FROM json_each(?))`).all(meta.sessionId, JSON.stringify([...ids]));
  const byId = new Map(parseSessionEntryRows(meta.sessionId, payloads).map((entry) => [entry.id, entry]));
  for (const id of ids) if (!byId.has(id)) return undefined;
  const entries = slice.map((node) => byId.get(node.id)!);
  const session = summaryRowToSession(meta, entries);
  return {
    ...page,
    session: { ...session, entryCount: meta.entryCount },
    siblingBranches: computeSiblingBranchDescriptors(nodes, entries),
    contextSummary: summary ?? computeActiveBranchContextSummary(branch.map((node) => byId.get(node.id)!)),
  };
}

export function clampSessionPageLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SESSION_PAGE_LIMIT;
  return Math.max(1, Math.min(MAX_SESSION_PAGE_LIMIT, Math.trunc(raw)));
}

export function clampSessionPageOffset(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

/**
 * Returns `true` when `entries` is strictly linear (matching `packages/protocol/src/session-tree.ts`):
 * - 0 or 1 entries,
 * - legacy flat session with no `parentId` links and at least one non-`user` entry, or
 * - entry 0 has no `parentId` and every entry `i >= 1` sets `parentId` to `entries[i - 1].id`.
 */
export function isStrictlyLinearSessionEntries(entries: readonly SessionTreeEntry[]): boolean {
  if (entries.length <= 1) return true;
  let hasAnyParentId = false;
  let hasNonUser = false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.parentId) hasAnyParentId = true;
    if (entry.kind !== 'user') hasNonUser = true;
  }
  if (!hasAnyParentId) return hasNonUser;
  if (entries[0]!.parentId) return false;
  for (let i = 1; i < entries.length; i += 1) {
    const prevId = entries[i - 1]!.id;
    if (!prevId || !prevId.trim() || entries[i]!.parentId !== prevId) return false;
  }
  return true;
}

export function hasSessionBranches(entries: readonly SessionTreeEntry[]): boolean {
  return !isStrictlyLinearSessionEntries(entries);
}

/** Parses `session_entries` JSON rows while isolating malformed rows with warnings. */
export function parseSessionEntryRows(
  sessionId: string,
  rows: readonly Record<string, unknown>[],
): SessionTreeEntry[] {
  const out: SessionTreeEntry[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    try {
      const parsed: unknown = JSON.parse(String(rows[i]!.payload_json));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn(
          `[product-sqlite] Malformed payload_json for session "${sessionId}" row ${i}; skipping non-object entry`,
        );
        continue;
      }
      out.push(parsed as SessionTreeEntry);
    } catch {
      console.warn(`[product-sqlite] Malformed payload_json for session "${sessionId}" row ${i}; skipping entry`);
    }
  }
  return out;
}

/** Backfills `sessions.has_branches` during the SQLite v12 -> v13 schema migration. */
export function backfillSessionHasBranches(db: SqliteDatabaseLike): void {
  const sessionRows = db.prepare('SELECT session_id FROM sessions').all();
  if (sessionRows.length === 0) return;
  const stEntries = db.prepare('SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC');
  const stUpdate = db.prepare('UPDATE sessions SET has_branches = ? WHERE session_id = ?');
  for (let i = 0; i < sessionRows.length; i += 1) {
    const sessionId = String(sessionRows[i]!.session_id);
    const entryRows = stEntries.all(sessionId);
    let malformed = false;
    const entries: SessionTreeEntry[] = [];
    for (let j = 0; j < entryRows.length; j += 1) {
      try {
        const parsed: unknown = JSON.parse(String(entryRows[j]!.payload_json));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          malformed = true;
          break;
        }
        entries.push(parsed as SessionTreeEntry);
      } catch {
        malformed = true;
        break;
      }
    }
    const flag = malformed || hasSessionBranches(entries) ? 1 : 0;
    stUpdate.run(flag, sessionId);
  }
}

export function computeSessionPageSlice(
  sourceEntries: readonly SessionTreeEntry[],
  opts?: { offset?: number; limit?: number; tail?: boolean },
): { slice: SessionTreeEntry[]; totalEntries: number; offset: number; limit: number; hasMore: boolean } {
  const totalEntries = sourceEntries.length;
  const reqOffset = clampSessionPageOffset(opts?.offset);
  const hasExplicitLimit = opts?.limit !== undefined;
  const limit = hasExplicitLimit ? clampSessionPageLimit(opts?.limit) : (opts?.tail ? DEFAULT_SESSION_PAGE_LIMIT : totalEntries);

  if (opts?.tail) {
    const end = Math.max(0, totalEntries - reqOffset);
    const start = Math.max(0, end - limit);
    return {
      slice: sourceEntries.slice(start, end),
      totalEntries,
      offset: start,
      limit,
      hasMore: start > 0,
    };
  }

  if (!hasExplicitLimit) {
    return {
      slice: sourceEntries.slice(),
      totalEntries,
      offset: 0,
      limit: totalEntries,
      hasMore: false,
    };
  }

  const slice = sourceEntries.slice(reqOffset, reqOffset + limit);
  return {
    slice,
    totalEntries,
    offset: reqOffset,
    limit,
    hasMore: reqOffset + slice.length < totalEntries,
  };
}

export function tryBuildColdSessionPage(
  sqlite: ColdSessionPageReader,
  meta: SessionSummaryRow,
  opts?: SessionPageOptions,
  summary?: SessionContextSummary,
): SessionPageResult | undefined {
  if (!opts || (opts.limit === undefined && !opts.tail)) return undefined;

  if (opts.activeBranchOnly && meta.activeLeafId === null) {
    const { slice, ...page } = computeSessionPageSlice([], opts);
    return {
      ...page, session: { ...summaryRowToSession(meta, slice), entryCount: meta.entryCount },
      siblingBranches: {}, contextSummary: computeActiveBranchContextSummary([]),
    };
  }
  if (opts.activeBranchOnly && (meta.hasBranches !== false ||
      (meta.activeLeafId !== undefined && sqlite.getLatestSessionEntryId(meta.sessionId) !== meta.activeLeafId))) {
    return sqlite.getBranchPage(meta, opts, summary);
  }

  const totalEntries = meta.entryCount;
  const reqOffset = clampSessionPageOffset(opts.offset);
  const limit = opts.limit !== undefined ? clampSessionPageLimit(opts.limit) : DEFAULT_SESSION_PAGE_LIMIT;

  let start: number;
  let expectedCount: number;
  let offset: number;
  let hasMore: boolean;

  if (opts.tail) {
    const end = Math.max(0, totalEntries - reqOffset);
    start = Math.max(0, end - limit);
    expectedCount = end - start;
    offset = start;
    hasMore = start > 0;
  } else {
    start = reqOffset;
    const end = Math.min(totalEntries, reqOffset + limit);
    expectedCount = Math.max(0, end - start);
    offset = reqOffset;
    hasMore = reqOffset + expectedCount < totalEntries;
  }

  let pageEntries: SessionTreeEntry[];
  if (expectedCount === 0) {
    pageEntries = [];
  } else {
    pageEntries = opts.tail
      ? sqlite.getSessionEntries(meta.sessionId, { offset: reqOffset, limit: expectedCount, tail: true })
      : sqlite.getSessionEntries(meta.sessionId, { offset: start, limit });
    if (pageEntries.length !== expectedCount) return undefined;
  }

  let contextSummary = summary;
  if (totalEntries === 0 || meta.activeLeafId === null) {
    contextSummary = computeActiveBranchContextSummary([]);
  } else if (!contextSummary) {
    const allEntries = offset === 0 && !hasMore && pageEntries.length === totalEntries
      ? pageEntries
      : sqlite.getSessionEntries(meta.sessionId);
    if (allEntries.length !== totalEntries) return undefined;
    const atTip = meta.activeLeafId === undefined || meta.activeLeafId === allEntries.at(-1)?.id;
    const activeEntries = meta.hasBranches === false && atTip
      ? allEntries
      : projectActiveBranchEntries(allEntries, meta.activeLeafId);
    contextSummary = computeActiveBranchContextSummary(activeEntries);
  }

  return {
    session: { ...summaryRowToSession(meta, pageEntries, false), entryCount: totalEntries },
    totalEntries,
    offset,
    limit,
    hasMore,
    ...(opts.activeBranchOnly ? { siblingBranches: {} } : {}),
    contextSummary,
  };
}

/**
 * Computes lightweight sibling-fork descriptors for `loadedEntries` from the full session tree.
 * Delegates to `@osmat/protocol` `indexSiblingBranches` so server and web share identical semantics.
 */
export function computeSiblingBranchDescriptors(
  fullEntries: readonly SessionTreeEntry[],
  loadedEntries: readonly SessionTreeEntry[],
): Record<string, SessionBranchSiblingInfo> {
  if (loadedEntries.length === 0) return {};
  const loadedIds = new Set(loadedEntries.map((entry) => entry.id));
  return Object.fromEntries(indexSiblingBranches(fullEntries, loadedIds));
}

export function isActiveLinearTail(full: PersistentChatSession, meta: SessionSummaryRow): boolean {
  return meta.hasBranches === false && meta.entryCount === full.entries.length &&
    (full.activeLeafId === undefined || full.activeLeafId === full.entries.at(-1)?.id);
}

export function prepareLinearSummary(full: PersistentChatSession, meta: SessionSummaryRow, index?: Map<string, number>) {
  if (meta.entryCount <= DEFAULT_SESSION_PAGE_LIMIT || !isActiveLinearTail(full, meta)) return;
  if ((index?.size ?? new Set(full.entries.map(entry => entry.id)).size) !== meta.entryCount) return;
  try {
    return computeActiveBranchContextSummary(full.entries);
  } catch {
    console.warn('[ProductStore] Skipped summary precomputation for malformed history');
  }
}

export function buildSessionPageFromFull(
  full: PersistentChatSession,
  opts?: SessionPageOptions,
  meta?: SessionSummaryRow,
  summary?: SessionContextSummary,
): SessionPageResult {
  const linear = meta && isActiveLinearTail(full, meta);
  const activeEntries = !linear && (opts?.activeBranchOnly || !summary)
    ? projectActiveBranchEntries(full.entries, full.activeLeafId)
    : full.entries;
  const page = computeSessionPageSlice(opts?.activeBranchOnly ? activeEntries : full.entries, opts);
  return {
    session: {
      ...full,
      entryCount: full.entries.length,
      entries: page.slice.map(cloneEntry),
      todos: full.todos.map((t) => ({ ...t })),
    },
    totalEntries: page.totalEntries,
    offset: page.offset,
    limit: page.limit,
    hasMore: page.hasMore,
    contextSummary: summary ?? computeActiveBranchContextSummary(activeEntries),
    ...(opts?.activeBranchOnly
      ? { siblingBranches: linear ? {} : computeSiblingBranchDescriptors(full.entries, page.slice) }
      : {}),
  };
}
