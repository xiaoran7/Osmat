import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import {
  deriveAgentHubSessionStatus, getAgentBrandMeta, normalizeAgentProviderId,
  type AgentHubSidebarItem, type AgentHubSidebarSubItem,
} from './agenthubSessionTree';
import { subItemMatchesQuery } from './agenthubSubagentTree';
import { normalizeReadableWorkspacePath } from './agenthubWorkspaceFormat';
import {
  buildWorkspaceFilterOptions,
  canonicalWorkspaceKey,
  conversationWorkspaceKey,
  shouldShowWorkspaceFilter,
  type WorkspaceFilterOption,
} from './sidebarWorkspaceFilter';

export {
  buildWorkspaceFilterOptions,
  canonicalWorkspaceKey,
  conversationWorkspaceKey,
  shouldShowWorkspaceFilter,
  type WorkspaceFilterOption,
};

export const LOCAL_DEVICE = 'local:';

type LocalConversation = Pick<AgentHubSidebarItem,
  'key' | 'runnerId' | 'runnerLabel' | 'title' | 'agent' | 'normalizedAgent' | 'workspacePath' |
  'workspaceLeaf' | 'model' | 'lastActivityAtMs' | 'status' | 'pendingCount' | 'canOpen'
> & {
  kind: 'local';
  session: PersistentChatSession;
  mirror?: AgentHubSidebarItem;
};
export type Conversation = AgentHubSidebarItem | LocalConversation;

export interface ClusterGroup {
  kind: 'cluster';
  key: string;
  members: AgentHubSidebarItem[];
}

export function sidebarEntryKey(item: Conversation | ClusterGroup) {
  return item.kind === 'cluster' ? item.key : conversationSelectionKey(item);
}

export function groupClusterTasks(items: readonly Conversation[]): (Conversation | ClusterGroup)[] {
  const groups = new Map<string, ClusterGroup>();
  const entries: (Conversation | ClusterGroup)[] = [];
  for (const item of items) {
    const normalizedPath = normalizeReadableWorkspacePath(item.workspacePath);
    if (item.kind === 'local' || item.normalizedAgent !== 'antigravity' || item.parentProviderSessionId ||
        item.childItems?.length || !normalizedPath || normalizedPath === '.' || !/^Cluster:\s+\S/i.test(item.title)) {
      entries.push(item);
      continue;
    }
    const pathKey = /^[A-Za-z]:\//.test(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath;
    const key = JSON.stringify(['cluster', item.runnerId, pathKey]);
    const group = groups.get(key);
    if (group) group.members.push(item);
    else {
      const first: ClusterGroup = { kind: 'cluster', key, members: [item] };
      groups.set(key, first);
      entries.push(first);
    }
  }
  return entries.map(entry => entry.kind === 'cluster' && entry.members.length === 1 ? entry.members[0]! : entry);
}

export function nativeSessionId(
  nativeIds: ReadonlySet<string>, localRunnerId: string | undefined,
  item?: Pick<RemoteSessionInfo, 'providerSessionId' | 'runnerId' | 'agent'>,
) {
  if (!item?.providerSessionId || item.runnerId !== localRunnerId || normalizeAgentProviderId(item.agent) !== 'osmat') return;
  const id = item.providerSessionId;
  if (nativeIds.has(id)) return id;
  const unprefixed = id.replace(/^osmat_/, '');
  return nativeIds.has(unprefixed) ? unprefixed : undefined;
}

function priority(item: Conversation, status = item.status) {
  if (status.dotClass === 'waiting') return 3;
  if (status.dotClass === 'running') return 2;
  return item.kind === 'local' && item.session.pinned ? 1 : 0;
}

function resolveNativePendingCount(
  approvalIds: string | ReadonlySet<string> | ReadonlyMap<string, number> | undefined,
  sessionId: string,
): number {
  if (!approvalIds) return 0;
  if (typeof approvalIds === 'string') return approvalIds === sessionId ? 1 : 0;
  if ('get' in approvalIds && typeof approvalIds.get === 'function') {
    const count = approvalIds.get(sessionId);
    return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  }
  return approvalIds.has(sessionId) ? 1 : 0;
}

export function combineConversations(
  sessions: readonly PersistentChatSession[], remote: readonly AgentHubSidebarItem[],
  localRunner: RemoteRunnerInfo | undefined, runningId: string | undefined,
  approvalIds: string | ReadonlySet<string> | ReadonlyMap<string, number> | undefined,
  isEn: boolean,
): Conversation[] {
  const local = new Map<string, LocalConversation>();
  for (const session of sessions) {
    const agent = session.agentId || 'osmat';
    const pendingCount = resolveNativePendingCount(approvalIds, session.sessionId);
    const executionState = runningId === session.sessionId ? 'running' : 'idle';
    local.set(session.sessionId, {
      kind: 'local', session, key: `local:${session.sessionId}`, title: session.title,
      runnerId: localRunner?.id ?? LOCAL_DEVICE, runnerLabel: isEn ? 'This device' : '本机',
      agent, normalizedAgent: normalizeAgentProviderId(agent), model: session.modelId,
      workspacePath: session.workspacePath ?? '', workspaceLeaf: session.workspaceLabel,
      lastActivityAtMs: Date.parse(session.updatedAt) || 0, canOpen: true, pendingCount,
      status: deriveAgentHubSessionStatus({ executionState, pendingCount, isEn }),
    });
  }
  const items: Conversation[] = [...local.values()];
  const nativeIds = new Set(local.keys());
  for (const item of remote) {
    const nativeId = nativeSessionId(nativeIds, localRunner?.id, item);
    const match = nativeId ? local.get(nativeId) : undefined;
    if (!match) {
      items.push(item);
      continue;
    }
    match.mirror = item;
    const { status, pendingCount } = item.ownActivity ?? item;
    if (priority(item, status) > priority(match)) match.status = status;
    match.pendingCount = Math.max(match.pendingCount, pendingCount);
    match.lastActivityAtMs = Math.max(match.lastActivityAtMs ?? 0, item.lastActivityAtMs ?? 0);
  }
  return items.sort(
    (left, right) =>
      priority(right) - priority(left) ||
      (right.lastActivityAtMs ?? 0) - (left.lastActivityAtMs ?? 0) ||
      (left.title ?? '').localeCompare(right.title ?? '') ||
      left.key.localeCompare(right.key),
  );
}

export function resolveDeviceFilter(params: {
  selectedRunnerId: string;
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
  hasSeparateLocal: boolean;
  lastLocalRunnerId?: string;
}): string {
  const { selectedRunnerId, runners, hasSeparateLocal, lastLocalRunnerId } = params;
  if (!selectedRunnerId || selectedRunnerId === 'all') return 'all';
  const localRunner = runners.find(runner => runner.localDirect);
  if (selectedRunnerId === LOCAL_DEVICE) {
    return localRunner?.id ?? LOCAL_DEVICE;
  }
  if (runners.some(runner => runner.id === selectedRunnerId)) {
    return selectedRunnerId;
  }
  if (lastLocalRunnerId && selectedRunnerId === lastLocalRunnerId) {
    if (localRunner) return localRunner.id;
    if (hasSeparateLocal) return LOCAL_DEVICE;
  }
  return selectedRunnerId;
}

export function isSidebarScopeHydrating(params: {
  loading: boolean;
  device: string;
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'online' | 'localDirect' | 'discoveryPending'>[];
  hydratingRunnerIds?: ReadonlySet<string>;
  showArchived?: boolean;
  showPinned?: boolean;
}): boolean {
  if (params.showArchived || params.showPinned) return false;
  const isRunnerHydrating = (runner: Pick<RemoteRunnerInfo, 'id' | 'online' | 'discoveryPending'>): boolean =>
    Boolean(runner.online && (runner.discoveryPending || params.hydratingRunnerIds?.has(runner.id)));
  if (params.device === LOCAL_DEVICE) {
    const localRunner = params.runners.find((runner) => runner.localDirect);
    return localRunner ? isRunnerHydrating(localRunner) : false;
  }
  if (params.device === 'all') {
    return params.loading || params.runners.some(isRunnerHydrating);
  }
  const selected = params.runners.find((runner) => runner.id === params.device);
  if (!selected) return params.loading;
  return selected.online && (params.loading || isRunnerHydrating(selected));
}

export function conversationSelectionKey(item: Conversation | AgentHubSidebarSubItem): string {
  return item.kind !== 'local' && item.providerSessionId
    ? [item.runnerId, item.providerSessionId.toLowerCase()].join('/')
    : item.key;
}

export function partitionConversationsByTab(
  items: readonly Conversation[],
  isRemoteArchived: (item: AgentHubSidebarItem) => boolean,
  isRemotePinned?: (item: AgentHubSidebarItem) => boolean,
): { active: Conversation[]; pinned: Conversation[]; archived: Conversation[] } {
  const active: Conversation[] = [];
  const pinned: Conversation[] = [];
  const archived: Conversation[] = [];
  for (const item of items) {
    if (item.kind === 'local' ? item.session.archived : isRemoteArchived(item)) {
      archived.push(item);
    } else {
      active.push(item);
      if (item.kind === 'local' ? item.session.pinned : isRemotePinned?.(item)) pinned.push(item);
    }
  }
  return { active, pinned, archived };
}

export function pickVisibleBatchItems(
  visibleItems: readonly Conversation[],
  selectedKeys: ReadonlySet<string>,
): Conversation[] {
  return visibleItems.filter((item) => selectedKeys.has(conversationSelectionKey(item)));
}

export interface BatchSelectionSummary {
  selectedItems: Conversation[];
  selectedCount: number;
  localSelectedCount: number;
  remoteSelectedCount: number;
  allVisibleSelected: boolean;
}

export function resolveBatchSelection(
  poolItems: readonly Conversation[],
  visibleItems: readonly (Conversation | ClusterGroup)[],
  selectedKeys: ReadonlySet<string>,
): BatchSelectionSummary {
  if (selectedKeys.size === 0) {
    return {
      selectedItems: [],
      selectedCount: 0,
      localSelectedCount: 0,
      remoteSelectedCount: 0,
      allVisibleSelected: false,
    };
  }
  const selectedItems: Conversation[] = [];
  let localSelectedCount = 0;
  for (const item of poolItems) {
    if (!selectedKeys.has(conversationSelectionKey(item))) continue;
    selectedItems.push(item);
    if (item.kind === 'local') localSelectedCount += 1;
  }
  const allVisibleSelected = visibleItems.length > 0
    && visibleItems.every((entry) => selectedKeys.has(sidebarEntryKey(entry)));
  return {
    selectedItems,
    selectedCount: selectedItems.length,
    localSelectedCount,
    remoteSelectedCount: selectedItems.length - localSelectedCount,
    allVisibleSelected,
  };
}

export interface CrossSessionSearchScope {
  enabled: boolean;
  allowedSessionIds: ReadonlySet<string> | null;
}

export function resolveCrossSessionSearchScope(params: {
  device: string;
  localRunnerId?: string;
  selectedAgentId: string;
  selectedWorkspaceKey?: string;
  hostPlatform?: string | null;
  tabPool: readonly Conversation[];
}): CrossSessionSearchScope {
  const { device, localRunnerId, selectedAgentId, selectedWorkspaceKey = 'all', hostPlatform, tabPool } = params;
  const isLocalDevice = device === 'all' || device === LOCAL_DEVICE || (Boolean(localRunnerId) && device === localRunnerId);
  if (!isLocalDevice) {
    return { enabled: false, allowedSessionIds: null };
  }
  const targetAgent = selectedAgentId === 'all' ? 'all' : normalizeAgentProviderId(selectedAgentId);
  const targetWorkspace = selectedWorkspaceKey && selectedWorkspaceKey !== 'all' ? selectedWorkspaceKey : 'all';
  const allowed = new Set<string>();
  for (const item of tabPool) {
    if (item.kind !== 'local') continue;
    if (targetAgent !== 'all' && item.normalizedAgent !== targetAgent) continue;
    if (targetWorkspace !== 'all' && conversationWorkspaceKey(item, hostPlatform) !== targetWorkspace) continue;
    allowed.add(item.session.sessionId);
  }
  if (allowed.size === 0) {
    return { enabled: false, allowedSessionIds: null };
  }
  return { enabled: true, allowedSessionIds: allowed };
}

export function filterConversations(
  items: readonly Conversation[],
  device: string,
  agent: string,
  query: string,
  isEn: boolean,
  workspace = 'all',
  hostPlatform?: string | null,
) {
  const devicePool = device === 'all' ? items : items.filter(item => item.runnerId === device);
  const targetWorkspace = workspace && workspace !== 'all' ? workspace : 'all';
  const workspaceOptions = buildWorkspaceFilterOptions(devicePool, targetWorkspace, isEn, hostPlatform);
  const pool = targetWorkspace === 'all'
    ? devicePool
    : devicePool.filter(item => conversationWorkspaceKey(item, hostPlatform) === targetWorkspace);
  const counts = new Map<string, number>();
  for (const item of pool) counts.set(item.normalizedAgent, (counts.get(item.normalizedAgent) ?? 0) + 1);
  if (agent !== 'all' && !counts.has(agent)) counts.set(agent, 0);
  const agentOptions = [
    { id: 'all', label: isEn ? 'All agents' : '全部 Agent', count: pool.length },
    ...Array.from(counts, ([id, count]) => ({ id, label: getAgentBrandMeta(id).label, count })),
  ];
  const search = query.trim().toLowerCase();
  return {
    agentOptions,
    workspaceOptions,
    items: pool.filter(item => {
      if (agent !== 'all' && agent !== item.normalizedAgent) return false;
      return !search || [item.title, item.workspaceLeaf, item.workspacePath, item.runnerLabel, item.agent,
        getAgentBrandMeta(item.agent).label, item.model].join(' ').toLowerCase().includes(search) ||
        Boolean((item.kind === 'local' ? item.mirror : item)?.childItems?.some(sub => subItemMatchesQuery(sub, search)));
    }),
  };
}
