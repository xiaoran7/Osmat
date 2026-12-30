/**
 * Pure sidebar session group partitioning helper (`sidebarSessionGroups.ts`).
 * Partitions visible conversations into ordered collapsible group sections plus an Ungrouped section
 * while preserving `groupClusterTasks`, `SidebarVirtualList` windowing, flat Archived view,
 * and automatic expansion of matching groups during search.
 * Author: Tanner
 */
import type { SessionGroup } from '@osmat/protocol';
import type { RemoteArchivableRef } from '../state/archivedSessionsStore';
import {
  conversationSelectionKey,
  groupClusterTasks,
  sidebarEntryKey,
  type ClusterGroup,
  type Conversation,
} from './conversationList';

export const UNGROUPED_SECTION_KEY = '__ungrouped__';

export function resolveSelectedBatchConversations(
  filteredItems: readonly Conversation[],
  selectedKeys: ReadonlySet<string>,
): Conversation[] {
  if (selectedKeys.size === 0 || filteredItems.length === 0) return [];
  return filteredItems.filter((item) => selectedKeys.has(conversationSelectionKey(item)));
}

export function areAllVisibleBatchItemsSelected(
  visibleConversations: readonly Conversation[],
  selectedKeys: ReadonlySet<string>,
): boolean {
  if (visibleConversations.length === 0) return false;
  return visibleConversations.every((item) => selectedKeys.has(conversationSelectionKey(item)));
}

export function toggleVisibleBatchSelection(
  prevKeys: ReadonlySet<string>,
  visibleConversations: readonly Conversation[],
): Set<string> {
  if (areAllVisibleBatchItemsSelected(visibleConversations, prevKeys)) {
    return new Set();
  }
  const next = new Set(prevKeys);
  for (const item of visibleConversations) {
    next.add(conversationSelectionKey(item));
  }
  return next;
}

export interface SidebarGroupHeaderEntry {
  kind: 'group-header';
  key: string;
  groupId: string | null;
  label: string;
  count: number;
  collapsed: boolean;
  group?: SessionGroup;
  index?: number;
  totalGroups?: number;
}

export type SidebarGroupedEntry = SidebarGroupHeaderEntry | Conversation | ClusterGroup;

export function sidebarGroupedEntryKey(entry: SidebarGroupedEntry): string {
  return entry.kind === 'group-header' ? entry.key : sidebarEntryKey(entry);
}

export function resolveConversationGroupId(
  item: Conversation,
  validGroupIds: ReadonlySet<string>,
  getRemoteGroupId: (ref: RemoteArchivableRef) => string | null,
): string | null {
  if (validGroupIds.size === 0) return null;
  if (item.kind === 'local') {
    const localRaw = typeof item.session.groupId === 'string' ? item.session.groupId.trim() : '';
    if (localRaw && validGroupIds.has(localRaw)) return localRaw;
    if (item.mirror) {
      const mirrorRaw = getRemoteGroupId(item.mirror) ?? '';
      if (mirrorRaw && validGroupIds.has(mirrorRaw)) return mirrorRaw;
    }
    return null;
  }
  const raw = getRemoteGroupId(item) ?? '';
  return raw && validGroupIds.has(raw) ? raw : null;
}

export interface BuildGroupedSidebarEntriesParams {
  items: readonly Conversation[];
  pinned?: ReadonlySet<Conversation>;
  groups: readonly SessionGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  getRemoteGroupId: (ref: RemoteArchivableRef) => string | null;
  batchMode: boolean;
  searchQuery: string;
  showArchived: boolean;
  isEn: boolean;
}

export interface BuildGroupedSidebarEntriesResult {
  entries: SidebarGroupedEntry[];
  hasGroups: boolean;
}

export function buildGroupedSidebarEntries(
  params: BuildGroupedSidebarEntriesParams,
): BuildGroupedSidebarEntriesResult {
  const {
    items,
    groups,
    collapsedGroupIds,
    getRemoteGroupId,
    batchMode,
    searchQuery,
    showArchived,
    isEn,
  } = params;

  const pinned = params.pinned;
  const hasGroups = groups.length > 0 && !showArchived && items.length > 0;
  if (!hasGroups) {
    const leading = pinned?.size ? items.filter(item => pinned.has(item)) : [];
    const remaining = pinned?.size ? items.filter(item => !pinned.has(item)) : items;
    return {
      entries: [...leading, ...(batchMode ? remaining : groupClusterTasks(remaining))],
      hasGroups: false,
    };
  }

  const orderedGroups = [...groups].sort(
    (a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  const validGroupIds = new Set(orderedGroups.map((g) => g.id));
  const buckets = new Map<string, Conversation[]>();
  for (const g of orderedGroups) buckets.set(g.id, []);
  const leading: Conversation[] = [];
  const ungrouped: Conversation[] = [];

  for (const item of items) {
    const gid = resolveConversationGroupId(item, validGroupIds, getRemoteGroupId);
    if (gid && buckets.has(gid)) {
      buckets.get(gid)!.push(item);
    } else if (pinned?.has(item)) {
      leading.push(item);
    } else {
      ungrouped.push(item);
    }
  }

  if (pinned?.size) {
    for (const members of buckets.values()) {
      if (members.length > 1) {
        members.sort((a, b) => Number(pinned.has(b)) - Number(pinned.has(a)));
      }
    }
  }

  const isSearching = searchQuery.trim().length > 0;
  const entries: SidebarGroupedEntry[] = [...leading];

  for (let i = 0; i < orderedGroups.length; i += 1) {
    const group = orderedGroups[i]!;
    const members = buckets.get(group.id) ?? [];
    if (isSearching && members.length === 0) continue;
    const collapsed = isSearching ? false : collapsedGroupIds.has(group.id);
    entries.push({
      kind: 'group-header',
      key: `group:${group.id}`,
      groupId: group.id,
      label: group.name,
      count: members.length,
      collapsed,
      group,
      index: i,
      totalGroups: orderedGroups.length,
    });
    if (!collapsed && members.length > 0) {
      const groupedRows = batchMode ? members : groupClusterTasks(members);
      for (const row of groupedRows) entries.push(row);
    }
  }

  if (ungrouped.length > 0) {
    const collapsed = isSearching ? false : collapsedGroupIds.has(UNGROUPED_SECTION_KEY);
    entries.push({
      kind: 'group-header',
      key: `group:${UNGROUPED_SECTION_KEY}`,
      groupId: null,
      label: isEn ? 'Ungrouped' : '未分组',
      count: ungrouped.length,
      collapsed,
    });
    if (!collapsed) {
      const groupedRows = batchMode ? ungrouped : groupClusterTasks(ungrouped);
      for (const row of groupedRows) entries.push(row);
    }
  }

  return { entries, hasGroups: true };
}
