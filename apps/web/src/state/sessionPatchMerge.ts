/**
 * Confirmed session PATCH response merge & per-session sequencing helpers (`sessionPatchMerge.ts`).
 * - Preserves hydrated `entries` while applying server-confirmed `updatedAt` (and `todos` when present).
 * - Guards fire-and-forget PATCH callers against out-of-order responses overwriting newer local edits.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import { sortSessionsList } from './productApiClient';

export type SessionPatchOverride = Partial<Omit<PersistentChatSession, 'sessionId' | 'entries'>>;

export function mergeConfirmedSessionPatch(
  existing: PersistentChatSession,
  updated: PersistentChatSession,
  fields?: SessionPatchOverride,
): PersistentChatSession {
  return {
    ...existing,
    ...(fields ?? {}),
    ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
    ...(Array.isArray(updated.todos) ? { todos: updated.todos } : {}),
  };
}

export function applyConfirmedSessionPatch(
  sessions: PersistentChatSession[],
  sessionId: string,
  updated: PersistentChatSession,
  options?: { fields?: SessionPatchOverride; sort?: boolean },
): PersistentChatSession[] {
  let matched = false;
  const next = sessions.map((s) => {
    if (s.sessionId !== sessionId) return s;
    matched = true;
    return mergeConfirmedSessionPatch(s, updated, options?.fields);
  });
  if (!matched) return sessions;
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
