import { peekRemoteSession } from '../state/agentHubPreload';
import { hasLoadedHistory, readRemoteHistory } from '../state/agentHubHistory';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { PaletteEntry } from '../components/commandPaletteItems';
import { buildAgentHubSidebarModel, getAgentBrandMeta, sameProviderSessionId } from './agenthubSessionTree';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo } from './agenthubRemoteFold';
import { foldRemoteEvents, splitThinkingContent, type RemoteSessionInfo, type RemoteTranscriptItem } from './agenthubRemoteFold';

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
        agent: candidate.provider,
        badge: getAgentBrandMeta(candidate.provider).label, keywords: `${runner.deviceName} ${candidate.provider} ${candidate.workspacePath}`,
        run: () => open(runner, { ...candidate, resumable: false }),
      });
    }
  }
  return entries;
}

type MessageHit = { session: RemoteSessionInfo; snippet: string };

export function currentHistory(session: RemoteSessionInfo) {
  const cached = peekRemoteSession(session);
  const binding = cached?.bindingSnapshot?.binding;
  const generation = binding?.host_generation || cached?.preloadedFor?.hostGeneration;
  const nativeId = binding?.provider_session_id || cached?.preloadedFor?.providerSessionId;
  if ((binding?.hub_session_id && binding.hub_session_id !== session.hubSessionId) ||
      (generation && generation !== session.hostGeneration) ||
      (nativeId && !sameProviderSessionId(nativeId, session.providerSessionId))) return;
  return cached;
}

export async function readSyncedTranscript(hub: AgentHubGlobalStore, session: RemoteSessionInfo, signal: AbortSignal) {
  const source = () => ({ sessions: hub.sessions, runners: hub.runners, alreadyPreviewed: new Set<string>() });
  const result = await readRemoteHistory(session, currentHistory(session) ?? null, signal, source, undefined, false, true, true);
  if (!result || signal.aborted) return;
  const binding = result.detail?.binding;
  if ((binding?.hub_session_id && binding.hub_session_id !== session.hubSessionId) ||
      (binding?.host_generation && binding.host_generation !== session.hostGeneration) ||
      (binding?.provider_session_id && session.providerSessionId && !sameProviderSessionId(binding.provider_session_id, session.providerSessionId))) return;
  const events = result.events.filter(event => event.runner_id === session.runnerId);
  return foldRemoteEvents(events, session.hubSessionId, result.commands).items;
}

function messageMatcher(query: string, signal: AbortSignal) {
  const needle = query.toLowerCase();
  let deadline = performance.now() + 6;
  return async (items: readonly RemoteTranscriptItem[]) => {
    for (const item of items) {
      if (performance.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = performance.now() + 6;
      }
      if (signal.aborted) return;
      if (item.kind !== 'user' && item.kind !== 'assistant') continue;
      const text = splitThinkingContent(item.text, true).cleanText.replace(/\s+/g, ' ');
      const pos = text.toLowerCase().indexOf(needle);
      if (pos !== -1) return text.slice(Math.max(0, pos - 32), pos + needle.length + 70);
    }
  };
}

export async function searchSyncedMessages(hub: AgentHubGlobalStore, query: string, signal: AbortSignal) {
  const hits: MessageHit[] = [];
  const match = messageMatcher(query, signal);
  for (const session of hub.sessions) {
    if (signal.aborted) return [];
    const active = hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId;
    const cached = active ? undefined : currentHistory(session);
    const items = active ? hub.activeItems : cached?.prepared?.transcript.items ??
      (cached && foldRemoteEvents(cached.events, session.hubSessionId, cached.commands).items);
    if (!items) continue;
    const snippet = await match(items);
    if (snippet) hits.push({ session, snippet });
  }
  return hits;
}

export function unreadHistoryTargets(hub: AgentHubGlobalStore) {
  if (hub.fromCache || !hub.browserOnline || !hub.lastSyncedAt) return [];
  const online = new Set(hub.runners.filter(runner => runner.online).map(runner => runner.id));
  return hub.sessions.filter(session => {
    if (!online.has(session.runnerId) || !session.hubSessionId ||
        (hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId)) return false;
    const cached = currentHistory(session);
    return !cached?.fetchedAt || !hasLoadedHistory(cached.events) || (session.lastActivityAtMs ?? 0) > cached.fetchedAt;
  });
}

export async function searchWorkstationBatch(
  hub: AgentHubGlobalStore, targets: readonly RemoteSessionInfo[], query: string, signal: AbortSignal,
  latest: () => AgentHubGlobalStore | undefined = () => hub,
) {
  const hits: MessageHit[] = [];
  const match = messageMatcher(query, signal);
  const current = (target: RemoteSessionInfo) => {
    const live = latest();
    if (!live || live.fromCache || !live.browserOnline || live.endpointKey !== hub.endpointKey ||
        live.draftScope?.account !== hub.draftScope?.account || !live.runners.some(runner =>
          runner.id === target.runnerId && runner.online && (!runner.hostGeneration || runner.hostGeneration === target.hostGeneration))) return;
    return live.sessions.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId &&
      item.hostGeneration === target.hostGeneration && sameProviderSessionId(item.providerSessionId, target.providerSessionId));
  };
  let checked = 0;
  for (const target of targets.slice(0, 5)) {
    if (signal.aborted || hub.fromCache || !hub.browserOnline) break;
    const session = current(target);
    if (!session) { checked++; continue; }
    const items = await readSyncedTranscript(hub, session, signal);
    if (!items) break;
    const snippet = await match(items);
    if (signal.aborted) break;
    if (snippet) hits.push({ session, snippet });
    checked++;
  }
  return { hits: hits.filter(hit => current(hit.session)), checked };
}
