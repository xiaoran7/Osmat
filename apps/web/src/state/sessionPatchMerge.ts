/**
 * Confirmed session PATCH response merge & per-session sequencing helpers (`sessionPatchMerge.ts`).
 * - Preserves hydrated `entries` while applying server-confirmed `updatedAt` (and `todos` when opted in)
 *   only when the PATCH response is not older than the session's current server `updatedAt`.
 * - Guards fire-and-forget PATCH callers against out-of-order responses overwriting newer local edits.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import { sortSessionsList } from './productApiClient';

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
