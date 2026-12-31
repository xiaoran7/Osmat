import { describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import type { Conversation } from '../src/lib/conversationList';
import {
  areAllVisibleBatchItemsSelected,
  buildGroupedSidebarEntries,
  resolveConversationGroupId,
  resolveSelectedBatchConversations,
  sidebarGroupedEntryKey,
  toggleVisibleBatchSelection,
} from '../src/lib/sidebarSessionGroups';
import { conversationSelectionKey, partitionConversationsByTab } from '../src/lib/conversationList';

function makeLocal(id: string, title: string, groupId?: string | null): Conversation {
  const session: PersistentChatSession = {
    sessionId: id,
    title,
    pinned: false,
    archived: false,
    ...(groupId ? { groupId } : {}),
    workspaceLabel: 'ws',
    modelId: 'm1',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    entries: [],
    todos: [],
  };
  return {
    kind: 'local',
    key: `local:${id}`,
    runnerId: 'local:',
    runnerLabel: 'This device',
    title,
    agent: 'osmat',
    normalizedAgent: 'osmat',
    workspacePath: '/repo',
    workspaceLeaf: 'repo',
    model: 'm1',
    lastActivityAtMs: 1000,
    canOpen: true,
    pendingCount: 0,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    session,
  };
}

function makeRemote(id: string, title: string, extra?: Partial<AgentHubSidebarItem>): AgentHubSidebarItem {
  return {
    kind: 'session',
    key: `r1:${id}`,
    runnerId: 'r1',
    runnerLabel: 'Workstation',
    runnerOnline: true,
    hubSessionId: id,
    providerSessionId: `p_${id}`,
    title,
    agent: 'codex',
    normalizedAgent: 'codex',
    workspacePath: '/repo/app',
    workspaceLeaf: 'app',
    model: 'gpt-5',
    lastActivityAtMs: 1000,
    canOpen: true,
    pendingCount: 0,
    executionState: 'idle',
    controlConnected: true,
    desktopActive: false,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    ...extra,
  };
}

const GROUPS: SessionGroup[] = [
  { id: 'g_front', name: 'Frontend', order: 0, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
  { id: 'g_infra', name: 'Infra', order: 1, createdAt: '2026-12-26T00:00:01Z', updatedAt: '2026-12-26T00:00:01Z' },
];

describe('buildGroupedSidebarEntries', () => {
  it('keeps empty folders manageable after archiving the last session, except in search and Archived', () => {
    const params = {
      items: [], groups: GROUPS, collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null, batchMode: false, searchQuery: '', showArchived: false, isEn: false,
    };
    const result = buildGroupedSidebarEntries(params);
    expect(result.hasGroups).toBe(true);
    expect(result.entries).toMatchObject([
      { kind: 'group-header', group: GROUPS[0], count: 0, collapsed: true, index: 0 },
      { kind: 'group-header', group: GROUPS[1], count: 0, collapsed: false, index: 1 },
    ]);
    expect(buildGroupedSidebarEntries({ ...params, searchQuery: 'missing' }).entries).toEqual([]);
    expect(buildGroupedSidebarEntries({ ...params, showArchived: true }).entries).toEqual([]);
  });

  it('keeps ungrouped pinned sessions at top while placing grouped pinned sessions inside their assigned folder', () => {
    const groupedPinnedLocal = makeLocal('native', 'Local', 'g_front');
    if (groupedPinnedLocal.kind === 'local') groupedPinnedLocal.session.pinned = true;
    const unpinnedInFront = makeLocal('front2', 'Front Unpinned', 'g_front');
    const ungroupedPinnedRemote = makeRemote('remote_pin', 'Remote Pin');
    const groupedPinnedRemote = makeRemote('remote_grp', 'Remote Grouped');
    const archived = makeRemote('archived', 'Archived');
    const normal = makeLocal('normal', 'Normal');
    const tabs = partitionConversationsByTab(
      [normal, unpinnedInFront, groupedPinnedLocal, ungroupedPinnedRemote, groupedPinnedRemote, archived],
      item => item === archived,
      item => item === ungroupedPinnedRemote || item === groupedPinnedRemote,
    );
    expect(tabs.pinned).toEqual([groupedPinnedLocal, ungroupedPinnedRemote, groupedPinnedRemote]);
    expect(tabs.archived).toEqual([archived]);
    const grouped = buildGroupedSidebarEntries({
      items: tabs.active,
      pinned: new Set(tabs.pinned),
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: (ref) => (ref.hubSessionId === 'remote_grp' ? 'g_infra' : null),
      batchMode: false, searchQuery: '', showArchived: false, isEn: true,
    });
    // Ungrouped pinned session leads above folders; grouped pinned sessions stay inside their folders (sorted first).
    expect(grouped.entries[0]).toBe(ungroupedPinnedRemote);
    const frontIdx = grouped.entries.findIndex((e) => e.kind === 'group-header' && e.groupId === 'g_front');
    expect(grouped.entries[frontIdx + 1]).toBe(groupedPinnedLocal);
    expect(grouped.entries[frontIdx + 2]).toBe(unpinnedInFront);
    const infraIdx = grouped.entries.findIndex((e) => e.kind === 'group-header' && e.groupId === 'g_infra');
    expect(grouped.entries[infraIdx + 1]).toBe(groupedPinnedRemote);
  });

  it('returns flat list when no groups exist or when viewing Archived tab', () => {
    const items = [makeLocal('s1', 'One', 'g_front'), makeRemote('r1', 'Two')];
    const noGroups = buildGroupedSidebarEntries({
      items,
      groups: [],
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => 'g_infra',
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });
    expect(noGroups.hasGroups).toBe(false);
    expect(noGroups.entries.map(sidebarGroupedEntryKey)).toEqual(['local:s1', 'r1/p_r1']);

    const archived = buildGroupedSidebarEntries({
      items,
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => 'g_infra',
      batchMode: false,
      searchQuery: '',
      showArchived: true,
      isEn: true,
    });
    expect(archived.hasGroups).toBe(false);
    expect(archived.entries).toHaveLength(2);
  });

  it('partitions local and remote sessions into ordered groups + Ungrouped and preserves Cluster grouping', () => {
    const clusterA = makeRemote('c1', 'Cluster: Build A', { agent: 'antigravity', normalizedAgent: 'antigravity' });
    const clusterB = makeRemote('c2', 'Cluster: Build B', { agent: 'antigravity', normalizedAgent: 'antigravity' });
    const localFront = makeLocal('l1', 'UI polish', 'g_front');
    const dangling = makeLocal('l2', 'Orphaned', 'deleted_group');

    const remoteMap: Record<string, string> = { c1: 'g_infra', c2: 'g_infra' };
    const result = buildGroupedSidebarEntries({
      items: [localFront, clusterA, clusterB, dangling],
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: (ref) => (ref.hubSessionId ? remoteMap[ref.hubSessionId] ?? null : null),
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });

    expect(result.hasGroups).toBe(true);
    expect(result.entries.map((e) => e.kind)).toEqual([
      'group-header', // Frontend (1)
      'local',        // l1
      'group-header', // Infra (2)
      'cluster',      // clusterA + clusterB preserved!
      'group-header', // Ungrouped (1)
      'local',        // l2 (deleted_group falls back to Ungrouped)
    ]);
    expect(resolveConversationGroupId(dangling, new Set(['g_front', 'g_infra']), () => null)).toBeNull();
  });

  it('hides collapsed group members normally but auto-expands matching groups during search', () => {
    const items = [makeLocal('l1', 'Auth fix', 'g_front'), makeLocal('l2', 'Docker deploy', 'g_infra')];

    const collapsed = buildGroupedSidebarEntries({
      items,
      groups: GROUPS,
      collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null,
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: false,
    });
    expect(collapsed.entries.map((e) => (e.kind === 'group-header' ? `${e.label}:${e.collapsed}` : e.title))).toEqual([
      'Frontend:true',
      'Infra:false',
      'Docker deploy',
    ]);

    const searching = buildGroupedSidebarEntries({
      items: [items[0]!], // filtered by search to only match 'Auth fix'
      groups: GROUPS,
      collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null,
      batchMode: false,
      searchQuery: 'auth',
      showArchived: false,
      isEn: false,
    });
    expect(searching.entries.map((e) => (e.kind === 'group-header' ? `${e.label}:${e.collapsed}` : e.title))).toEqual([
      'Frontend:false',
      'Auth fix',
    ]);
  });
});

describe('batch selection across folder collapse, expand, and live reorder', () => {
  it('preserves selected sessions in collapsed folders while keeping Select Visible scoped to visible rows', () => {
    const sFront = makeLocal('l1', 'Auth fix', 'g_front');
    const sInfra = makeLocal('l2', 'Docker deploy', 'g_infra');
    const sExtra = makeLocal('l3', 'Metrics', 'g_infra');
    const filteredItems = [sFront, sInfra, sExtra];

    // User selects one session in Frontend and one in Infra
    let selectedKeys = new Set([conversationSelectionKey(sFront), conversationSelectionKey(sInfra)]);

    // Collapse Frontend: visible rows drop to [sInfra, sExtra], but resolved batch target stays [sFront, sInfra]
    const collapsed = buildGroupedSidebarEntries({
      items: filteredItems,
      groups: GROUPS,
      collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null,
      batchMode: true,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });
    const visibleCollapsed = collapsed.entries.filter(
      (entry): entry is Conversation => entry.kind !== 'group-header' && entry.kind !== 'cluster',
    );
    expect(visibleCollapsed.map((it) => it.key)).toEqual(['local:l2', 'local:l3']);
    expect(resolveSelectedBatchConversations(filteredItems, selectedKeys).map((it) => it.key)).toEqual([
      'local:l1',
      'local:l2',
    ]);
    expect(areAllVisibleBatchItemsSelected(visibleCollapsed, selectedKeys)).toBe(false);

    // "Select visible" selects only visible rows (adding l3) without dropping collapsed l1
    selectedKeys = toggleVisibleBatchSelection(selectedKeys, visibleCollapsed);
    expect(areAllVisibleBatchItemsSelected(visibleCollapsed, selectedKeys)).toBe(true);
    expect(resolveSelectedBatchConversations(filteredItems, selectedKeys).map((it) => it.key)).toEqual([
      'local:l1',
      'local:l2',
      'local:l3',
    ]);

    // Expand Frontend again: all three remain selected and visible
    const expanded = buildGroupedSidebarEntries({
      items: filteredItems,
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => null,
      batchMode: true,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });
    const visibleExpanded = expanded.entries.filter(
      (entry): entry is Conversation => entry.kind !== 'group-header' && entry.kind !== 'cluster',
    );
    expect(visibleExpanded.map((it) => it.key)).toEqual(['local:l1', 'local:l2', 'local:l3']);
    expect(areAllVisibleBatchItemsSelected(visibleExpanded, selectedKeys)).toBe(true);

    // Clicking "Clear" when all visible are selected clears the entire selection
    selectedKeys = toggleVisibleBatchSelection(selectedKeys, visibleExpanded);
    expect(selectedKeys.size).toBe(0);
    expect(resolveSelectedBatchConversations(filteredItems, selectedKeys)).toEqual([]);
  });

  it('keeps checked sessions pushed past PAGE_SIZE = 24 by live reorder in the batch target set', () => {
    const PAGE_SIZE = 24;
    const initial = Array.from({ length: 26 }, (_, i) => makeLocal(`s${i}`, `Session ${i}`, 'g_front'));
    const selectedKeys = new Set([
      conversationSelectionKey(initial[0]!),
      conversationSelectionKey(initial[23]!),
    ]);

    // Live reorder inserts a new session at the top, pushing s23 past the first 24 visible entries
    const reordered = [makeLocal('s_new', 'Incoming', 'g_front'), ...initial];
    const grouped = buildGroupedSidebarEntries({
      items: reordered,
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => null,
      batchMode: true,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });
    const visiblePage1 = grouped.entries
      .slice(0, PAGE_SIZE)
      .filter((entry): entry is Conversation => entry.kind !== 'group-header' && entry.kind !== 'cluster');
    expect(visiblePage1.some((it) => it.key === 'local:s23')).toBe(false);

    // Resolving against full filtered items preserves both s0 and s23 so neither is silently dropped
    const resolved = resolveSelectedBatchConversations(reordered, selectedKeys);
    expect(resolved.map((it) => it.key)).toEqual(['local:s0', 'local:s23']);
  });
});
