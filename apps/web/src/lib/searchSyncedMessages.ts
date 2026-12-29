import { peekRemoteSession } from '../state/agentHubPreload';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { PaletteEntry } from '../components/commandPaletteItems';
import { buildAgentHubSidebarModel, getAgentBrandMeta } from './agenthubSessionTree';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo } from './agenthubRemoteFold';
import { foldRemoteEvents, splitThinkingContent, type RemoteSessionInfo } from './agenthubRemoteFold';

export function discoverySearchEntries(
  hub: AgentHubGlobalStore, open: (runner: RemoteRunnerInfo, candidate: RemoteDiscoveryCandidate) => void,
) {
  if (!hub.runners?.some(runner => runner.candidates?.length)) return [];
  const { items } = buildAgentHubSidebarModel({
    runners: hub.runners, sessions: hub.sessions, selectedRunnerId: 'all', selectedAgentId: 'all',
    pendingCountForSession: hub.pendingCountForSession ?? (() => 0), searchQuery: '',
  });
  const entries: PaletteEntry[] = [];
  for (const item of items) {
    const runner = hub.runners.find(candidate => candidate.id === item.runnerId);
    if (!runner?.online) continue;
    for (const row of [item, ...item.childItems ?? []]) {
      const candidate = row.candidate;
      if (!row.canOpen || row.kind !== 'candidate' || !candidate) continue;
      entries.push({
        id: row.key, group: 'remote', capBucket: 'remoteSessions', label: row.title, updated: row.lastActivityAtMs,
        badge: getAgentBrandMeta(candidate.provider).label, keywords: `${runner.deviceName} ${candidate.provider} ${candidate.workspacePath}`,
        run: () => open(runner, { ...candidate, resumable: false }),
      });
    }
  }
  return entries;
}

export function searchSyncedMessages(hub: AgentHubGlobalStore, query: string) {
  const hits: { session: RemoteSessionInfo; snippet: string }[] = [];
  const needle = query.toLowerCase();
  for (const session of hub.sessions) {
    const active = hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId;
    const cached = active ? undefined : peekRemoteSession(session);
    const items = active ? hub.activeItems : cached?.prepared?.transcript.items ??
      (cached && foldRemoteEvents(cached.events, session.hubSessionId, cached.commands).items);
    if (!items) continue;
    for (const item of items) {
      if (item.kind !== 'user' && item.kind !== 'assistant') continue;
      const text = splitThinkingContent(item.text, true).cleanText.replace(/\s+/g, ' ');
      const pos = text.toLowerCase().indexOf(needle);
      if (pos === -1) continue;
      hits.push({ session, snippet: text.slice(Math.max(0, pos - 32), pos + needle.length + 70) });
      break;
    }
  }
  return hits;
}
