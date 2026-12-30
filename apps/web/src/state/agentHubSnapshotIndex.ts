/**
 * Ephemeral per-call lookup index over snapshot HistoryItem arrays.
 * Avoids O(M) nested scans during snapshot reconciliation without retaining
 * cross-call mutable caches that could go stale if callers mutate arrays.
 * Author: Tanner
 */
import {
  completedMessageEntryMatches,
  getToolArgsSignature,
  getToolNameTokens,
} from './agentHubEventCompare';
import type { HistoryItem } from './agentHubSnapshotGuard';

type EntryBucket = HistoryItem | HistoryItem[];

interface ToolIndexList {
  indices: number[];
  cursor: number;
}

interface ToolFallbackEntry {
  idx: number;
  entry: HistoryItem;
  hasId: boolean;
}

interface ToolFallbackBucket {
  entries: ToolFallbackEntry[];
  firstUnclaimed: number;
}

export interface SnapshotIndex {
  findFirstByIdForTurn(itemId: string, turnId: string | undefined): HistoryItem | undefined;
  hasCompletedMessageByIdForTurn(
    itemId: string,
    turnId: string | undefined,
    role: 'assistant' | 'user',
    text: string,
  ): boolean;
  findCompletedToolById(itemId: string, turnId: string | undefined): number;
  claimCompletedToolById(itemId: string, turnId: string | undefined, claimedToolIndices: Set<number>): number;
  hasMessageByTurnRoleText(turnId: string, role: string, text: string): boolean;
  claimCompletedToolByFallback(
    query: Record<string, unknown>,
    queryId: string | undefined,
    turnId: string,
    claimedToolIndices: Set<number>,
  ): number;
}

function appendEntry(map: Map<string, EntryBucket>, key: string, entry: HistoryItem): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, entry);
  } else if (Array.isArray(existing)) {
    existing.push(entry);
  } else {
    map.set(key, [existing, entry]);
  }
}

function anyMessageMatches(
  bucket: EntryBucket | undefined,
  role: 'assistant' | 'user',
  text: string,
  turnId: string | undefined,
): boolean {
  if (!bucket) return false;
  if (!Array.isArray(bucket)) {
    return completedMessageEntryMatches(bucket as Record<string, unknown>, role, text, true, turnId);
  }
  for (let i = 0; i < bucket.length; i++) {
    if (completedMessageEntryMatches(bucket[i] as Record<string, unknown>, role, text, true, turnId)) {
      return true;
    }
  }
  return false;
}

function appendToolIndex(map: Map<string, ToolIndexList>, key: string, idx: number): void {
  let list = map.get(key);
  if (!list) {
    list = { indices: [idx], cursor: 0 };
    map.set(key, list);
  } else {
    list.indices.push(idx);
  }
}

function firstUnclaimedInList(list: ToolIndexList | undefined, claimed: ReadonlySet<number>): number {
  if (!list) return -1;
  while (list.cursor < list.indices.length && claimed.has(list.indices[list.cursor]!)) {
    list.cursor++;
  }
  return list.cursor < list.indices.length ? list.indices[list.cursor]! : -1;
}

function minValidIndex(a: number, b: number): number {
  if (a >= 0 && b >= 0) return Math.min(a, b);
  return a >= 0 ? a : b;
}

function hasSharedToken(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) return true;
  }
  return false;
}

export function createSnapshotIndex(items: readonly HistoryItem[]): SnapshotIndex {
  const firstIndexById = new Map<string, number>();
  const firstIndexByTurnAndId = new Map<string, Map<string, number>>();
  const firstTurnlessIndexById = new Map<string, number>();

  const messagesById = new Map<string, EntryBucket>();
  const messagesByTurnAndId = new Map<string, Map<string, EntryBucket>>();
  const messagesTurnlessById = new Map<string, EntryBucket>();

  const completedToolsById = new Map<string, ToolIndexList>();
  const completedToolsByTurnAndId = new Map<string, Map<string, ToolIndexList>>();
  const completedToolsTurnlessById = new Map<string, ToolIndexList>();

  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (!entry) continue;
    const id = entry.id;
    if (!id) continue;

    if (!firstIndexById.has(id)) firstIndexById.set(id, i);
    const turn = entry.turn_id;
    if (turn) {
      let byId = firstIndexByTurnAndId.get(turn);
      if (!byId) {
        byId = new Map<string, number>();
        firstIndexByTurnAndId.set(turn, byId);
      }
      if (!byId.has(id)) byId.set(id, i);
    } else if (!firstTurnlessIndexById.has(id)) {
      firstTurnlessIndexById.set(id, i);
    }

    if (entry.kind !== 'tool') {
      appendEntry(messagesById, id, entry);
      if (turn) {
        let byId = messagesByTurnAndId.get(turn);
        if (!byId) {
          byId = new Map<string, EntryBucket>();
          messagesByTurnAndId.set(turn, byId);
        }
        appendEntry(byId, id, entry);
      } else {
        appendEntry(messagesTurnlessById, id, entry);
      }
    } else if (entry.status !== 'running') {
      appendToolIndex(completedToolsById, id, i);
      if (turn) {
        let byId = completedToolsByTurnAndId.get(turn);
        if (!byId) {
          byId = new Map<string, ToolIndexList>();
          completedToolsByTurnAndId.set(turn, byId);
        }
        appendToolIndex(byId, id, i);
      } else {
        appendToolIndex(completedToolsTurnlessById, id, i);
      }
    }
  }

  let messageFallbackByTurn: Map<string, Map<string, Set<string>>> | null = null;
  let toolFallbackByTurn: Map<string, Map<string | null, ToolFallbackBucket>> | null = null;
  const queryArgsCache = new Map<Record<string, unknown>, string | null>();
  const nameTokensCache = new Map<Record<string, unknown>, Set<string>>();

  const getCachedQueryArgs = (query: Record<string, unknown>): string | null => {
    if (queryArgsCache.has(query)) return queryArgsCache.get(query)!;
    const sig = getToolArgsSignature(query, false);
    queryArgsCache.set(query, sig);
    return sig;
  };

  const getCachedNameTokens = (obj: Record<string, unknown>): Set<string> => {
    let tokens = nameTokensCache.get(obj);
    if (!tokens) {
      tokens = getToolNameTokens(obj);
      nameTokensCache.set(obj, tokens);
    }
    return tokens;
  };

  const ensureMessageFallbackIndex = (): Map<string, Map<string, Set<string>>> => {
    if (messageFallbackByTurn) return messageFallbackByTurn;
    messageFallbackByTurn = new Map();
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (!entry || entry.kind === 'tool' || !entry.turn_id || !entry.role || !entry.text) continue;
      let byRole = messageFallbackByTurn.get(entry.turn_id);
      if (!byRole) {
        byRole = new Map();
        messageFallbackByTurn.set(entry.turn_id, byRole);
      }
      let texts = byRole.get(entry.role);
      if (!texts) {
        texts = new Set();
        byRole.set(entry.role, texts);
      }
      texts.add(entry.text);
    }
    return messageFallbackByTurn;
  };

  const ensureToolFallbackIndex = (): Map<string, Map<string | null, ToolFallbackBucket>> => {
    if (toolFallbackByTurn) return toolFallbackByTurn;
    toolFallbackByTurn = new Map();
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (!entry || entry.kind !== 'tool' || entry.status === 'running' || !entry.turn_id) continue;
      const argsSig = getToolArgsSignature(entry as Record<string, unknown>, true);
      let byArgs = toolFallbackByTurn.get(entry.turn_id);
      if (!byArgs) {
        byArgs = new Map();
        toolFallbackByTurn.set(entry.turn_id, byArgs);
      }
      let bucket = byArgs.get(argsSig);
      if (!bucket) {
        bucket = { entries: [], firstUnclaimed: 0 };
        byArgs.set(argsSig, bucket);
      }
      bucket.entries.push({ idx: i, entry, hasId: Boolean(entry.id) });
    }
    return toolFallbackByTurn;
  };

  return {
    findFirstByIdForTurn(itemId, turnId) {
      if (!turnId) {
        const idx = firstIndexById.get(itemId);
        return idx !== undefined ? items[idx] : undefined;
      }
      const turnIdx = firstIndexByTurnAndId.get(turnId)?.get(itemId) ?? -1;
      const turnlessIdx = firstTurnlessIndexById.get(itemId) ?? -1;
      const idx = minValidIndex(turnIdx, turnlessIdx);
      return idx >= 0 ? items[idx] : undefined;
    },

    hasCompletedMessageByIdForTurn(itemId, turnId, role, text) {
      if (!turnId) {
        return anyMessageMatches(messagesById.get(itemId), role, text, turnId);
      }
      return (
        anyMessageMatches(messagesByTurnAndId.get(turnId)?.get(itemId), role, text, turnId) ||
        anyMessageMatches(messagesTurnlessById.get(itemId), role, text, turnId)
      );
    },

    findCompletedToolById(itemId, turnId) {
      if (!turnId) {
        return completedToolsById.get(itemId)?.indices[0] ?? -1;
      }
      const turnIdx = completedToolsByTurnAndId.get(turnId)?.get(itemId)?.indices[0] ?? -1;
      const turnlessIdx = completedToolsTurnlessById.get(itemId)?.indices[0] ?? -1;
      return minValidIndex(turnIdx, turnlessIdx);
    },

    claimCompletedToolById(itemId, turnId, claimedToolIndices) {
      let idx: number;
      if (!turnId) {
        idx = firstUnclaimedInList(completedToolsById.get(itemId), claimedToolIndices);
      } else {
        const turnIdx = firstUnclaimedInList(completedToolsByTurnAndId.get(turnId)?.get(itemId), claimedToolIndices);
        const turnlessIdx = firstUnclaimedInList(completedToolsTurnlessById.get(itemId), claimedToolIndices);
        idx = minValidIndex(turnIdx, turnlessIdx);
      }
      if (idx >= 0) claimedToolIndices.add(idx);
      return idx;
    },

    hasMessageByTurnRoleText(turnId, role, text) {
      return Boolean(ensureMessageFallbackIndex().get(turnId)?.get(role)?.has(text));
    },

    claimCompletedToolByFallback(query, queryId, turnId, claimedToolIndices) {
      const byArgs = ensureToolFallbackIndex().get(turnId);
      if (!byArgs) return -1;
      const queryArgs = getCachedQueryArgs(query);
      const bucket = byArgs.get(queryArgs);
      if (!bucket) return -1;

      while (
        bucket.firstUnclaimed < bucket.entries.length &&
        claimedToolIndices.has(bucket.entries[bucket.firstUnclaimed]!.idx)
      ) {
        bucket.firstUnclaimed++;
      }
      if (bucket.firstUnclaimed >= bucket.entries.length) return -1;

      const queryNames = getCachedNameTokens(query);
      for (let i = bucket.firstUnclaimed; i < bucket.entries.length; i++) {
        const candidate = bucket.entries[i]!;
        if (claimedToolIndices.has(candidate.idx)) continue;
        if (queryId && candidate.hasId) continue;

        const entryNames = getCachedNameTokens(candidate.entry as Record<string, unknown>);
        const matches = queryNames.size > 0 && entryNames.size > 0
          ? hasSharedToken(queryNames, entryNames)
          : queryArgs !== null;
        if (!matches) continue;

        claimedToolIndices.add(candidate.idx);
        return candidate.idx;
      }
      return -1;
    },
  };
}
