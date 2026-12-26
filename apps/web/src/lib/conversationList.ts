import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import {
  deriveAgentHubSessionStatus, getAgentBrandMeta, normalizeAgentProviderId,
  type AgentHubSidebarItem,
} from './agenthubSessionTree';
import { subItemMatchesQuery } from './agenthubSubagentTree';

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

function priority(item: Conversation) {
  if (item.status.dotClass === 'waiting') return 3;
  if (item.status.dotClass === 'running') return 2;
  return item.kind === 'local' && item.session.pinned ? 1 : 0;
}

export function combineConversations(
  sessions: readonly PersistentChatSession[], remote: readonly AgentHubSidebarItem[],
  localRunner: RemoteRunnerInfo | undefined, runningId: string | undefined, approvalIds: string | ReadonlySet<string> | undefined,
  isEn: boolean,
): Conversation[] {
  const local = new Map<string, LocalConversation>();
  for (const session of sessions) {
    const agent = session.agentId || 'osmat';
    const pendingCount = Number(
      typeof approvalIds === 'string' ? approvalIds === session.sessionId : Boolean(approvalIds?.has(session.sessionId)),
    );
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
    if (priority(item) > priority(match)) match.status = item.status;
    match.pendingCount = Math.max(match.pendingCount, item.pendingCount);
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

export function conversationSelectionKey(item: Conversation): string {
  return item.kind !== 'local' && item.providerSessionId
    ? [item.runnerId, item.providerSessionId.toLowerCase()].join('/')
    : item.key;
}

export function partitionConversationsByTab(
  items: readonly Conversation[],
  isRemoteArchived: (item: AgentHubSidebarItem) => boolean,
): { active: Conversation[]; pinned: Conversation[]; archived: Conversation[] } {
  const active: Conversation[] = [];
  const pinned: Conversation[] = [];
  const archived: Conversation[] = [];
  for (const item of items) {
    if (item.kind === 'local' ? item.session.archived : isRemoteArchived(item)) {
      archived.push(item);
    } else {
      active.push(item);
      if (item.kind === 'local' && item.session.pinned) pinned.push(item);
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

export interface CrossSessionSearchScope {
  enabled: boolean;
  allowedSessionIds: ReadonlySet<string> | null;
}

export function resolveCrossSessionSearchScope(params: {
  device: string;
  localRunnerId?: string;
  selectedAgentId: string;
  tabPool: readonly Conversation[];
}): CrossSessionSearchScope {
  const { device, localRunnerId, selectedAgentId, tabPool } = params;
  const isLocalDevice = device === 'all' || device === LOCAL_DEVICE || (Boolean(localRunnerId) && device === localRunnerId);
  if (!isLocalDevice) {
    return { enabled: false, allowedSessionIds: null };
  }
  const targetAgent = selectedAgentId === 'all' ? 'all' : normalizeAgentProviderId(selectedAgentId);
  const allowed = new Set<string>();
  for (const item of tabPool) {
    if (item.kind !== 'local') continue;
    if (targetAgent !== 'all' && item.normalizedAgent !== targetAgent) continue;
    allowed.add(item.session.sessionId);
  }
  if (allowed.size === 0) {
    return { enabled: false, allowedSessionIds: null };
  }
  return { enabled: true, allowedSessionIds: allowed };
}

export function filterConversations(items: readonly Conversation[], device: string, agent: string, query: string, isEn: boolean) {
  const pool = device === 'all' ? items : items.filter(item => item.runnerId === device);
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
    items: pool.filter(item => {
      if (agent !== 'all' && agent !== item.normalizedAgent) return false;
      return !search || [item.title, item.workspaceLeaf, item.workspacePath, item.runnerLabel, item.agent,
        getAgentBrandMeta(item.agent).label, item.model].join(' ').toLowerCase().includes(search) ||
        (item.kind !== 'local' && Boolean(item.childItems?.some(sub => subItemMatchesQuery(sub, search))));
    }),
  };
}
