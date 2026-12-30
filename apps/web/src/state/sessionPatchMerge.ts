/**
 * Confirmed session PATCH response merge, per-session sequencing, and wake freshness helpers (`sessionPatchMerge.ts`).
 * - Preserves hydrated `entries` while applying server-confirmed `updatedAt` (and `todos` when opted in)
 *   only when the PATCH response is not older than the session's current server `updatedAt`.
 * - Tracks staleness of wake-preserved active `entries` independently of summary `updatedAt` so
 *   same-leaf content updates continue retrying `loadHistory` after transient failures.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import { sortSessionsList } from './productApiClient';
import { knownSessionEntryCount } from './productSessionTree';

type SessionEntries = PersistentChatSession['entries'];
const stalePreservedEntries = new WeakSet<readonly SessionEntries[number][]>();

export function isHydratedEntriesStale(entries: readonly SessionEntries[number][] | undefined): boolean {
  return Boolean(entries && stalePreservedEntries.has(entries));
}

function retainStaleHydratedEntries(entries: SessionEntries): SessionEntries {
  if (stalePreservedEntries.has(entries)) return entries;
  const copy = entries.slice();
  stalePreservedEntries.add(copy);
  return copy;
}

function sameAllowedTools(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export interface MergeBootstrapSessionsOptions {
  preserveEntriesSessionId?: string;
  streamingSessionId?: string;
  deletedSessionIds?: ReadonlySet<string>;
  knownSessionIdsBeforeFetch?: ReadonlySet<string>;
}

export function mergeBootstrapSessionsPreservingEntries(
  prev: PersistentChatSession[],
  incoming: PersistentChatSession[],
  options?: MergeBootstrapSessionsOptions,
): PersistentChatSession[] {
  const deletedSessionIds = options?.deletedSessionIds;
  const filteredIncoming = deletedSessionIds && deletedSessionIds.size > 0
    ? incoming.filter((s) => !deletedSessionIds.has(s.sessionId))
    : incoming;
  if (prev.length === 0) return filteredIncoming;
  const preserveEntriesSessionId = options?.preserveEntriesSessionId;
  const streamingSessionId = options?.streamingSessionId;
  const knownSessionIdsBeforeFetch = options?.knownSessionIdsBeforeFetch;
  const prevById = new Map(prev.map((s) => [s.sessionId, s]));
  const incomingIds = new Set<string>();
  let anyChanged = prev.length !== filteredIncoming.length;
  const merged = filteredIncoming.map((item, idx) => {
    incomingIds.add(item.sessionId);
    const existing = prevById.get(item.sessionId);
    if (streamingSessionId && item.sessionId === streamingSessionId && existing) {
      if (isServerTimestampNotOlder(existing.updatedAt, item.updatedAt) && !sameAllowedTools(existing.allowedTools, item.allowedTools)) {
        anyChanged = true;
        const { allowedTools: _prevAllowed, ...rest } = existing;
        return {
          ...rest,
          ...(item.allowedTools !== undefined ? { allowedTools: item.allowedTools } : {}),
          updatedAt: item.updatedAt,
        };
      }
      if (prev[idx] !== existing) anyChanged = true;
      return existing;
    }
    if (existing && !isServerTimestampNotOlder(existing.updatedAt, item.updatedAt)) {
      if (prev[idx] !== existing) anyChanged = true;
      return existing;
    }
    const hasExistingEntries = item.entries.length === 0 && Boolean(existing?.entries.length);
    const entriesFresh = hasExistingEntries
      && !isHydratedEntriesStale(existing!.entries)
      && existing!.updatedAt === item.updatedAt
      && existing!.activeLeafId === item.activeLeafId
      && (!item.activeLeafId || existing!.entries.some((e) => e.id === item.activeLeafId));
    const nextEntries = entriesFresh
      ? existing!.entries
      : hasExistingEntries && Boolean(preserveEntriesSessionId) && item.sessionId === preserveEntriesSessionId
        ? retainStaleHydratedEntries(existing!.entries)
        : null;
    const nextItem = nextEntries ? { ...item, entries: nextEntries } : item;
    if (
      existing &&
      existing.title === nextItem.title &&
      existing.activeLeafId === nextItem.activeLeafId &&
      existing.updatedAt === nextItem.updatedAt &&
      existing.pinned === nextItem.pinned &&
      existing.archived === nextItem.archived &&
      existing.modelId === nextItem.modelId &&
      existing.agentId === nextItem.agentId &&
      existing.workspacePath === nextItem.workspacePath &&
      existing.workspaceLabel === nextItem.workspaceLabel &&
      existing.harnessMode === nextItem.harnessMode &&
      existing.permissionPolicy === nextItem.permissionPolicy &&
      existing.executionPlane === nextItem.executionPlane &&
      existing.strengthProfile === nextItem.strengthProfile &&
      existing.generationParams?.temperature === nextItem.generationParams?.temperature &&
      existing.generationParams?.topP === nextItem.generationParams?.topP &&
      existing.generationParams?.maxOutputTokens === nextItem.generationParams?.maxOutputTokens &&
      sameAllowedTools(existing.allowedTools, nextItem.allowedTools) &&
      knownSessionEntryCount(existing) === knownSessionEntryCount(nextItem) &&
      existing.entries === nextItem.entries
    ) {
      if (prev[idx] !== existing) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return nextItem;
  });
  const preservedMissing = prev.filter((s) => {
    if (incomingIds.has(s.sessionId) || deletedSessionIds?.has(s.sessionId)) return false;
    if (streamingSessionId && s.sessionId === streamingSessionId) return true;
    return Boolean(knownSessionIdsBeforeFetch && !knownSessionIdsBeforeFetch.has(s.sessionId));
  });
  if (preservedMissing.length > 0) {
    return sortSessionsList([...preservedMissing, ...merged]);
  }
  return anyChanged ? merged : prev;
}

export interface BootstrapActiveSessionReloadParams {
  activeSessionId: string;
  sessionsUnavailable?: boolean;
  deletedSessionIds: ReadonlySet<string>;
  streamingSessionId?: string | null;
  startingRun?: boolean;
  historyFailed?: boolean;
  beforeActive: PersistentChatSession | undefined;
  incomingActive: PersistentChatSession | undefined;
  currentActive?: PersistentChatSession | undefined;
}

export function shouldReloadActiveSessionAfterBootstrap(
  params: BootstrapActiveSessionReloadParams,
): boolean {
  const {
    activeSessionId,
    sessionsUnavailable,
    deletedSessionIds,
    streamingSessionId,
    startingRun,
    historyFailed,
    beforeActive,
    incomingActive,
    currentActive,
  } = params;
  if (!activeSessionId || sessionsUnavailable || deletedSessionIds.has(activeSessionId)) return false;
  if (startingRun || streamingSessionId === activeSessionId) return false;
  if (historyFailed) return true;
  return shouldReloadActiveSessionOnWake(beforeActive, incomingActive, currentActive);
}

export function shouldReloadActiveSessionOnWake(
  before: PersistentChatSession | undefined,
  incoming: PersistentChatSession | undefined,
  current: PersistentChatSession | undefined,
): boolean {
  const target = current ?? before;
  if (!incoming) return Boolean(target && (target.entries.length === 0 || isHydratedEntriesStale(target.entries)));
  if (!before) return incoming.entries.length === 0;
  if (before.updatedAt !== incoming.updatedAt || before.activeLeafId !== incoming.activeLeafId) {
    return incoming.entries.length === 0;
  }
  if (!target || target.entries.length === 0 || isHydratedEntriesStale(target.entries)) return true;
  if (incoming.activeLeafId && !target.entries.some((e) => e.id === incoming.activeLeafId)) return true;
  return false;
}

export type SessionPatchOverride = Partial<Omit<PersistentChatSession, 'sessionId' | 'entries'>>;

export interface MergeConfirmedSessionPatchOptions {
  fields?: SessionPatchOverride;
  /** Copy server-projected `todos` (only for PATCHes that re-project todos, e.g. branch leaf switches). */
  syncTodos?: boolean;
}

export function isServerTimestampNotOlder(
  existingUpdatedAt: string | undefined,
  incomingUpdatedAt: string | undefined,
): boolean {
  const incoming = incomingUpdatedAt?.trim() ?? '';
  if (!incoming) return false;
  const existing = existingUpdatedAt?.trim() ?? '';
  if (!existing) return true;
  const existingMs = Date.parse(existing);
  const incomingMs = Date.parse(incoming);
  if (Number.isFinite(existingMs) && Number.isFinite(incomingMs)) {
    return incomingMs >= existingMs;
  }
  if (Number.isFinite(existingMs) && !Number.isFinite(incomingMs)) return false;
  if (!Number.isFinite(existingMs) && Number.isFinite(incomingMs)) return true;
  return incoming >= existing;
}

export function mergeConfirmedSessionPatch(
  existing: PersistentChatSession,
  updated: PersistentChatSession,
  options?: MergeConfirmedSessionPatchOptions,
): PersistentChatSession {
  const fields = options?.fields;
  const hasFields = Boolean(fields && Object.keys(fields).length > 0);
  const canApplyGlobalMeta = isServerTimestampNotOlder(existing.updatedAt, updated.updatedAt);
  const nextUpdatedAt = canApplyGlobalMeta && updated.updatedAt !== existing.updatedAt ? updated.updatedAt : undefined;
  const nextTodos = canApplyGlobalMeta && options?.syncTodos && Array.isArray(updated.todos) ? updated.todos : undefined;
  if (!hasFields && nextUpdatedAt === undefined && nextTodos === undefined) {
    return existing;
  }
  return {
    ...existing,
    ...(fields ?? {}),
    ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
    ...(nextTodos !== undefined ? { todos: nextTodos } : {}),
  };
}

export function applyConfirmedSessionPatch(
  sessions: PersistentChatSession[],
  sessionId: string,
  updated: PersistentChatSession,
  options?: MergeConfirmedSessionPatchOptions & { sort?: boolean },
): PersistentChatSession[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.sessionId !== sessionId) return s;
    const merged = mergeConfirmedSessionPatch(s, updated, options);
    if (merged !== s) changed = true;
    return merged;
  });
  if (!changed) return sessions;
  return options?.sort ? sortSessionsList(next) : next;
}

export interface SessionPatchSequence {
  next(sessionId: string): number;
  isCurrent(sessionId: string, token: number): boolean;
}

export function createSessionPatchSequence(): SessionPatchSequence {
  const tokens = new Map<string, number>();
  return {
    next(sessionId: string): number {
      const nextToken = (tokens.get(sessionId) ?? 0) + 1;
      tokens.set(sessionId, nextToken);
      return nextToken;
    },
    isCurrent(sessionId: string, token: number): boolean {
      return tokens.get(sessionId) === token;
    },
  };
}
