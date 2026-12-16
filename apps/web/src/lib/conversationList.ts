import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo } from './agenthubRemoteClient';
import {
  deriveAgentHubSessionStatus, getAgentBrandMeta, normalizeAgentProviderId,
  type AgentHubSidebarItem,
} from './agenthubSessionTree';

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

function priority(item: Conversation) {
  if (item.status.dotClass === 'waiting') return 3;
  if (item.status.dotClass === 'running') return 2;
  return item.kind === 'local' && item.session.pinned ? 1 : 0;
}

export function combineConversations(
  sessions: readonly PersistentChatSession[], remote: readonly AgentHubSidebarItem[],
  localRunner: RemoteRunnerInfo | undefined, runningId: string | undefined, approvalId: string | undefined,
  isEn: boolean,
): Conversation[] {
  const local = new Map<string, LocalConversation>();
  for (const session of sessions) {
    const agent = session.agentId || 'osmat';
    const pendingCount = Number(approvalId === session.sessionId);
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
  for (const item of remote) {
    const nativeId = item.providerSessionId;
    const match = nativeId && item.runnerId === localRunner?.id && item.normalizedAgent === 'osmat'
      ? local.get(nativeId) ?? local.get(nativeId.replace(/^osmat_/, '')) : undefined;
    if (!match) {
      items.push(item);
      continue;
    }
    match.mirror = item;
    if (priority(item) > priority(match)) match.status = item.status;
    match.pendingCount = Math.max(match.pendingCount, item.pendingCount);
    match.lastActivityAtMs = Math.max(match.lastActivityAtMs ?? 0, item.lastActivityAtMs ?? 0);
  }
  return items.sort((left, right) => priority(right) - priority(left) ||
    (right.lastActivityAtMs ?? 0) - (left.lastActivityAtMs ?? 0));
}

export function filterConversations(items: readonly Conversation[], device: string, agent: string, query: string, isEn: boolean) {
  const pool = device === 'all' ? items : items.filter(item => item.runnerId === device);
  const counts = new Map<string, number>();
  for (const item of pool) counts.set(item.normalizedAgent, (counts.get(item.normalizedAgent) ?? 0) + 1);
  const agentOptions = [
    { id: 'all', label: isEn ? 'All agents' : '全部 Agent', count: pool.length },
    ...Array.from(counts, ([id, count]) => ({ id, label: getAgentBrandMeta(id).label, count })),
  ];
  const search = query.trim().toLowerCase();
  return {
    agentOptions,
    items: pool.filter(item => {
      if (counts.has(agent) && agent !== item.normalizedAgent) return false;
      return !search || [item.title, item.workspaceLeaf, item.workspacePath, item.runnerLabel, item.agent,
        getAgentBrandMeta(item.agent).label, item.model].join(' ').toLowerCase().includes(search);
    }),
  };
}
