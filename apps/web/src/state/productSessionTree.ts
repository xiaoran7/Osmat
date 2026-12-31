/**
 * Osmat v2.6.5 — Pi Non-Destructive Session Tree Projection, Sibling Branch Navigation & Scoped Composer Queue (`productSessionTree.ts`).
 * Extracted from `useProductStore.ts` / `productRunActions.ts` to keep every file clean and <= 800 lines.
 * Author: Tanner
 */
import {
  estimateSessionEntryBytes,
  indexSiblingBranches,
  normalizeGenerationParams,
  normalizeLegacyFlatEntryParents,
  projectActiveBranchEntries,
  resolveBranchTodos,
  sameBranchSiblingInfo,
  type BranchSiblingInfo,
  type BranchSiblingTarget,
  type ModelGenerationParams,
  type PermissionPolicy,
  type PersistentChatSession,
  type SessionTreeEntry,
  type TodoChecklistItem,
  type WireDocumentAttachment,
  type WireImageAttachment,
} from '@osmat/protocol';

export type { BranchSiblingInfo, BranchSiblingTarget };

export interface QueuedFollowUpItem {
  paused?: boolean | 'payload_too_large';
  steerRunId?: string;
  id: string;
  sessionId: string;
  text: string;
  images?: WireImageAttachment[];
  documents?: WireDocumentAttachment[];
  createdAt: number;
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
  return projectActiveBranchEntries(entries, activeLeafId);
}

/**
 * Computes `< index+1 / total >` sibling branch navigation targets for a user or assistant entry
 * when multiple non-destructive branches share the same `parentId`, preserving `previousIndex`
 * and unchanged descriptor object references when branch topology has not changed.
 */
export function buildSiblingBranchIndex(
  entries: ReadonlyArray<SessionTreeEntry>,
  previousIndex?: ReadonlyMap<string, BranchSiblingInfo>,
): Map<string, BranchSiblingInfo> {
  const index = indexSiblingBranches(entries);
  if (index.size === 0) {
    return previousIndex instanceof Map && previousIndex.size === 0 ? previousIndex : index;
  }
  if (!previousIndex) return index;

  let unchanged = previousIndex instanceof Map && previousIndex.size === index.size;
  for (const [entryId, nextInfo] of index) {
    const prevInfo = previousIndex.get(entryId);
    if (prevInfo && sameBranchSiblingInfo(prevInfo, nextInfo)) {
      index.set(entryId, prevInfo);
    } else {
      unchanged = false;
    }
  }
  if (unchanged && previousIndex instanceof Map) return previousIndex;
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
  const normalizedEntries = normalizeLegacyFlatEntryParents(entries);
  const lastChild = new Map<string, string>();
  for (const entry of normalizedEntries) {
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
  documents?: WireDocumentAttachment[],
): QueuedFollowUpItem {
  return {
    id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    sessionId,
    text,
    ...(images && images.length > 0 ? { images: images.map((img) => ({ ...img })) } : {}),
    ...(documents && documents.length > 0 ? { documents: documents.map((doc) => ({ ...doc })) } : {}),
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

export function settleSessionQueue(queues: Record<string, QueuedFollowUpItem[]>, sid: string, paused: boolean, oversizedId?: string) {
  const pending = queues[sid];
  if (pending?.length && (paused || pending.some(item => item.steerRunId && !item.paused))) {
    const held = pending.map<QueuedFollowUpItem>(item => {
      if (item.id === oversizedId) return { ...item, paused: 'payload_too_large' };
      return item.paused ? item : { ...item, paused: true };
    });
    return { queues: { ...queues, [sid]: held }, next: undefined };
  }
  const heads = Object.values(queues).flatMap(items => items[0] && !items[0].paused && !items[0].steerRunId ? [items[0]] : []);
  const head = pending?.[0];
  const next = head && !head.steerRunId && head.paused !== 'payload_too_large'
    ? head : heads.sort((left, right) => left.createdAt - right.createdAt)[0];
  return { queues, next: paused ? undefined : next };
}

function isTimestampNewer(candidate: string | undefined, baseline: string | undefined): boolean {
  const nextMs = Date.parse(candidate?.trim() ?? '');
  const baseMs = Date.parse(baseline?.trim() ?? '');
  return Number.isFinite(nextMs) && Number.isFinite(baseMs) && nextMs > baseMs;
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
        if (session.activeLeafId !== before?.activeLeafId) {
          const sessionHasActiveLeaf =
            !session.activeLeafId || session.entries.some((entry) => entry.id === session.activeLeafId);
          if (session.entries.length && sessionHasActiveLeaf && !isEntriesStale?.(session.entries)) {
            if (!before?.entries.length && session.entries[0]?.kind !== 'user') {
              resolved = mergeStreamingSessionHistory(fresh, session, session.entries);
              return resolved;
            }
            resolved = session;
            return session;
          }
          const leafValid = session.activeLeafId !== fresh.activeLeafId && (
            session.activeLeafId === null ||
            (Boolean(session.activeLeafId) && fresh.entries.some((entry) => entry.id === session.activeLeafId))
          );
          if (leafValid && isTimestampNewer(session.updatedAt, fresh.updatedAt)) {
            resolved = {
              ...fresh,
              activeLeafId: session.activeLeafId,
              todos: session.todos,
              updatedAt: session.updatedAt,
            };
            return resolved;
          }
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
const MAX_CACHED_SESSION_BYTES = 8 * 1024 * 1024;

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

export function pruneCachedSessionEntries(
  lruOrder: readonly string[],
  sessions: PersistentChatSession[],
  activeId: string,
  streamingId: string | null,
  enabled: boolean,
): PersistentChatSession[] {
  if (!enabled || sessions.length <= 1) return sessions;
  const hydratedById = new Map<string, PersistentChatSession>();
  for (const session of sessions) {
    if (session.entries.length) hydratedById.set(session.sessionId, session);
  }
  const keep = new Set<string>();
  let remaining = MAX_CACHED_SESSION_BYTES;
  const retain = (id: string, pinned = false) => {
    const session = hydratedById.get(id);
    if (!session) return;
    hydratedById.delete(id);
    let bytes = 0;
    for (const entry of session.entries) {
      bytes += estimateSessionEntryBytes(entry);
      if (bytes > remaining) break;
    }
    if (!pinned && bytes > remaining) return;
    remaining -= bytes;
    keep.add(id);
  };
  const hasSpace = () => keep.size < MAX_RETAINED_SESSION_ENTRIES && remaining > 0;
  retain(activeId, true);
  if (streamingId) retain(streamingId, true);
  for (let index = lruOrder.length - 1; index >= 0 && hasSpace(); index--) retain(lruOrder[index]!);
  for (const id of hydratedById.keys()) {
    if (!hasSpace()) break;
    retain(id);
  }
  let changed = false;
  const pruned = sessions.map((s) => {
    if (s.entries.length === 0 || keep.has(s.sessionId)) return s;
    changed = true;
    return { ...s, entryCount: knownSessionEntryCount(s), entries: [] };
  });
  return changed ? pruned : sessions;
}

export type LocalSessionPatch = Partial<
  Pick<
    PersistentChatSession,
    | 'title'
    | 'pinned'
    | 'archived'
    | 'groupId'
    | 'workspacePath'
    | 'workspaceLabel'
    | 'agentId'
    | 'strengthProfile'
    | 'modelId'
    | 'effort'
    | 'harnessMode'
    | 'executionPlane'
    | 'todos'
    | 'activeLeafId'
    | 'allowedTools'
  >
> & {
  generationParams?: ModelGenerationParams | null;
  permissionPolicy?: PermissionPolicy | null;
  assistantId?: string | null;
  assistantInstruction?: string | null;
};

/**
 * Mirrors server-hub `assertValidPatchActiveLeafId` + `applySessionMetaPatch` + branch todo projection
 * for browser-local `updateProductSession`. Returns `null` when `patch.activeLeafId` is invalid.
 */
export function applyLocalSessionPatch(
  session: PersistentChatSession,
  patch: LocalSessionPatch,
  updatedAt = new Date().toISOString(),
): PersistentChatSession | null {
  const {
    activeLeafId: patchActiveLeafId, generationParams: patchGenParams, permissionPolicy: patchPermPolicy,
    assistantId: patchAssistantId, assistantInstruction: patchAssistantInstruction, ...restPatch
  } = patch;
  let nextActiveLeafId = session.activeLeafId;
  if (patchActiveLeafId !== undefined) {
    if (patchActiveLeafId === null) {
      nextActiveLeafId = null;
    } else if (typeof patchActiveLeafId === 'string') {
      const trimmed = patchActiveLeafId.trim();
      if (trimmed) {
        if (!session.entries.some((e) => e.id === trimmed)) return null;
        nextActiveLeafId = trimmed;
      } else {
        nextActiveLeafId = undefined;
      }
    } else {
      nextActiveLeafId = undefined;
    }
  }
  const leafChanged = nextActiveLeafId !== session.activeLeafId;
  const next: PersistentChatSession = { ...session, ...restPatch, updatedAt };
  if (Object.prototype.hasOwnProperty.call(patch, 'generationParams')) {
    const cleanGen = normalizeGenerationParams(patchGenParams);
    if (cleanGen) next.generationParams = cleanGen;
    else delete next.generationParams;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'permissionPolicy')) {
    if (patchPermPolicy) next.permissionPolicy = patchPermPolicy;
    else delete next.permissionPolicy;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'assistantId')) {
    const cleanId = typeof patchAssistantId === 'string' ? patchAssistantId.trim() : '';
    if (cleanId) next.assistantId = cleanId;
    else delete next.assistantId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'assistantInstruction')) {
    const cleanInstr = typeof patchAssistantInstruction === 'string' ? patchAssistantInstruction.trim() : '';
    if (cleanInstr) next.assistantInstruction = cleanInstr;
    else delete next.assistantInstruction;
  }
  if (patchActiveLeafId !== undefined) {
    if (nextActiveLeafId !== undefined) next.activeLeafId = nextActiveLeafId;
    else delete next.activeLeafId;
  }
  if (Array.isArray(patch.todos)) {
    next.todos = patch.todos.map((t) => ({ ...t }));
  } else if (leafChanged) {
    next.todos = resolveBranchTodos(session.entries, nextActiveLeafId, session.todos);
  }
  return next;
}

function isPlainSessionObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSessionEntriesArray(raw: unknown): { entries: SessionTreeEntry[]; repaired: boolean } {
  if (!Array.isArray(raw)) return { entries: [], repaired: true };
  let repaired = false;
  const entries: SessionTreeEntry[] = [];
  for (const item of raw) {
    if (isPlainSessionObject(item) && typeof item.id === 'string' && item.id.length > 0) {
      entries.push(item as unknown as SessionTreeEntry);
    } else {
      repaired = true;
    }
  }
  return { entries: repaired ? entries : (raw as SessionTreeEntry[]), repaired };
}

function normalizeSessionTodosArray(raw: unknown): { todos: TodoChecklistItem[]; repaired: boolean } {
  if (!Array.isArray(raw)) return { todos: [], repaired: true };
  let repaired = false;
  const todos: TodoChecklistItem[] = [];
  for (const item of raw) {
    if (isPlainSessionObject(item)) {
      todos.push(item as unknown as TodoChecklistItem);
    } else {
      repaired = true;
    }
  }
  return { todos: repaired ? todos : (raw as TodoChecklistItem[]), repaired };
}

export function normalizeSessionRecord(raw: unknown): PersistentChatSession | null {
  if (!isPlainSessionObject(raw) || typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
    return null;
  }
  const { entries, repaired: entriesRepaired } = normalizeSessionEntriesArray(raw.entries);
  const { todos, repaired: todosRepaired } = normalizeSessionTodosArray(raw.todos);
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : updatedAt;
  const title = typeof raw.title === 'string' ? raw.title : '新建对话';
  const workspaceLabel = typeof raw.workspaceLabel === 'string' ? raw.workspaceLabel : '';
  const pinned = Boolean(raw.pinned);
  const archived = Boolean(raw.archived);

  if (
    !entriesRepaired &&
    !todosRepaired &&
    typeof raw.updatedAt === 'string' &&
    typeof raw.createdAt === 'string' &&
    typeof raw.title === 'string' &&
    typeof raw.workspaceLabel === 'string' &&
    typeof raw.pinned === 'boolean' &&
    typeof raw.archived === 'boolean'
  ) {
    return raw as unknown as PersistentChatSession;
  }

  return {
    ...(raw as unknown as PersistentChatSession),
    sessionId: raw.sessionId,
    title,
    pinned,
    archived,
    workspaceLabel,
    createdAt,
    updatedAt,
    entries,
    todos,
  };
}

export function normalizeSessionsList(list: unknown): PersistentChatSession[] {
  if (!Array.isArray(list)) return [];
  const normalized: PersistentChatSession[] = [];
  let quarantinedCount = 0;
  for (const item of list) {
    const record = normalizeSessionRecord(item);
    if (record) normalized.push(record);
    else quarantinedCount += 1;
  }
  if (quarantinedCount > 0) {
    console.warn(`[osmat] Quarantined ${quarantinedCount} malformed session record(s) during local hydration`);
  }
  return normalized;
}
