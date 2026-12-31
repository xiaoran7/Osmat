import { peekRemoteSession } from '../state/agentHubPreload';
import { hasLoadedHistory, readRemoteHistory } from '../state/agentHubHistory';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { SessionSearchRoleFilter } from '../state/sessionSearchClient';
import type { PaletteEntry } from '../components/commandPaletteItems';
import { buildAgentHubSidebarModel, getAgentBrandMeta, sameProviderSessionId } from './agenthubSessionTree';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo } from './agenthubRemoteFold';
import { foldRemoteEvents, splitThinkingContent, type RemoteSessionInfo, type RemoteTranscriptItem } from './agenthubRemoteFold';

export interface SyncedMessageSearchOptions {
  role?: SessionSearchRoleFilter;
  updatedAfterMs?: number;
  hitsPerSession?: number;
}

export interface SyncedMessageMatch {
  itemId: string;
  role: 'user' | 'assistant' | 'tool';
  snippet: string;
}

export interface SyncedMessageSessionHit {
  session: RemoteSessionInfo;
  snippet: string;
  role?: 'user' | 'assistant' | 'tool';
  matchCount: number;
  matches: SyncedMessageMatch[];
}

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

function matchesSyncedRole(kind: string, role?: SessionSearchRoleFilter): kind is 'user' | 'assistant' | 'tool' {
  if (!role || role === 'all') return kind === 'user' || kind === 'assistant' || kind === 'tool';
  return kind === role;
}

function extractSyncedItemText(item: {
  kind: string;
  text: string;
  title?: string;
  command?: string;
  description?: string;
  output?: string;
}): string {
  if (item.kind === 'tool') {
    return [item.title, item.command, item.description, item.output, item.text]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .replace(/\s+/g, ' ');
  }
  const visible = item.kind === 'user' ? item.text : splitThinkingContent(item.text, true).cleanText;
  return visible.replace(/\s+/g, ' ');
}

function inSearchWindow(session: RemoteSessionInfo, after?: number) {
  return after === undefined || (session.lastActivityAtMs !== undefined && session.lastActivityAtMs >= after);
}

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

type TranscriptReadOutcome =
  | { kind: 'ok'; items: RemoteTranscriptItem[] }
  | { kind: 'skip' }
  | { kind: 'pause' };

async function readSyncedTranscriptOutcome(
  hub: AgentHubGlobalStore,
  session: RemoteSessionInfo,
  signal: AbortSignal,
): Promise<TranscriptReadOutcome> {
  if (signal.aborted) return { kind: 'pause' };
  let paused = false;
  let failureStatus: number | undefined;
  const source = () => ({ sessions: hub.sessions, runners: hub.runners, alreadyPreviewed: new Set<string>() });
  const result = await readRemoteHistory(
    session,
    currentHistory(session) ?? null,
    signal,
    source,
    undefined,
    false,
    true,
    true,
    {
      onAuthError: () => { paused = true; },
      onRateLimited: () => { paused = true; },
      onHeaderlessRateLimited: () => { paused = true; },
      onReadFailure: (status) => { failureStatus = status; },
    },
  );
  if (signal.aborted || paused) return { kind: 'pause' };
  if (!result) {
    return failureStatus !== undefined && (failureStatus < 400 || failureStatus === 408 || failureStatus >= 499)
      ? { kind: 'pause' }
      : { kind: 'skip' };
  }
  const binding = result.detail?.binding;
  if ((binding?.hub_session_id && binding.hub_session_id !== session.hubSessionId) ||
      (binding?.host_generation && binding.host_generation !== session.hostGeneration) ||
      (binding?.provider_session_id && session.providerSessionId && !sameProviderSessionId(binding.provider_session_id, session.providerSessionId))) {
    return { kind: 'skip' };
  }
  const events = result.events.filter(event => event.runner_id === session.runnerId);
  return { kind: 'ok', items: foldRemoteEvents(events, session.hubSessionId, result.commands).items };
}

export async function readSyncedTranscript(hub: AgentHubGlobalStore, session: RemoteSessionInfo, signal: AbortSignal) {
  const outcome = await readSyncedTranscriptOutcome(hub, session, signal);
  return outcome.kind === 'ok' ? outcome.items : undefined;
}

function messageMatcher(query: string, signal: AbortSignal, options?: SyncedMessageSearchOptions) {
  const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
  const hitsPerSession = Math.max(1, Math.min(20, Math.trunc(options?.hitsPerSession ?? 1)));
  let deadline = performance.now() + 6;
  return async (session: RemoteSessionInfo, items: readonly RemoteTranscriptItem[]) => {
    if (!needle) return;
    const matches: SyncedMessageMatch[] = [];
    let matchCount = 0;
    for (let index = items.length - 1; index >= 0; index--) {
      if (performance.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = performance.now() + 6;
      }
      if (signal.aborted) return;
      const item = items[index]!;
      if (!matchesSyncedRole(item.kind, options?.role)) continue;
      const text = extractSyncedItemText(item);
      const pos = text.toLowerCase().indexOf(needle);
      if (pos === -1) continue;
      matchCount++;
      if (matches.length < hitsPerSession) {
        matches.push({ itemId: item.id, role: item.kind, snippet: text.slice(Math.max(0, pos - 32), pos + needle.length + 70) });
      }
    }
    const primary = matches[0];
    if (primary) return { session, snippet: primary.snippet, role: primary.role, matchCount, matches };
  };
}

export async function searchSyncedMessages(
  hub: AgentHubGlobalStore, query: string, signal: AbortSignal, options?: SyncedMessageSearchOptions,
) {
  const hits: SyncedMessageSessionHit[] = [];
  if (!query.trim()) return hits;
  const match = messageMatcher(query, signal, options);
  for (const session of hub.sessions) {
    if (signal.aborted) return [];
    if (!inSearchWindow(session, options?.updatedAfterMs)) continue;
    const active = hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId;
    const cached = active ? undefined : currentHistory(session);
    const items = active ? hub.activeItems : cached?.prepared?.transcript.items ??
      (cached && foldRemoteEvents(cached.events, session.hubSessionId, cached.commands).items);
    if (!items) continue;
    const hit = await match(session, items);
    if (signal.aborted) return [];
    if (hit) hits.push(hit);
  }
  return hits;
}

export function unreadHistoryTargets(hub: AgentHubGlobalStore, updatedAfterMs?: number) {
  if (hub.fromCache || !hub.browserOnline || !hub.lastSyncedAt) return [];
  const online = new Set(hub.runners.filter(runner => runner.online).map(runner => runner.id));
  return hub.sessions.filter(session => {
    if (!inSearchWindow(session, updatedAfterMs) || !online.has(session.runnerId) || !session.hubSessionId ||
        (hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId)) return false;
    const cached = currentHistory(session);
    return !cached?.fetchedAt || !hasLoadedHistory(cached.events) || (session.lastActivityAtMs ?? 0) > cached.fetchedAt;
  });
}

export async function searchWorkstationBatch(
  hub: AgentHubGlobalStore, targets: readonly RemoteSessionInfo[], query: string, signal: AbortSignal,
  latest: () => AgentHubGlobalStore | undefined = () => hub,
  options?: SyncedMessageSearchOptions,
) {
  const hits: SyncedMessageSessionHit[] = [];
  const match = messageMatcher(query, signal, options);
  const isLiveScope = (live: AgentHubGlobalStore | undefined): live is AgentHubGlobalStore => Boolean(
    live && !live.fromCache && live.browserOnline &&
    live.endpointKey === hub.endpointKey &&
    live.draftScope?.account === hub.draftScope?.account,
  );
  const current = (target: RemoteSessionInfo, live = latest()) => {
    if (!isLiveScope(live) || !live.runners.some(runner =>
          runner.id === target.runnerId && runner.online && (!runner.hostGeneration || runner.hostGeneration === target.hostGeneration))) return;
    return live.sessions.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId &&
      item.hostGeneration === target.hostGeneration && sameProviderSessionId(item.providerSessionId, target.providerSessionId));
  };
  let checked = 0;
  for (const target of targets.slice(0, 5)) {
    const live = latest();
    if (signal.aborted || !isLiveScope(live)) break;
    const session = current(target, live);
    if (!session || !inSearchWindow(session, options?.updatedAfterMs)) { checked++; continue; }
    const outcome = await readSyncedTranscriptOutcome(live, session, signal);
    if (outcome.kind === 'pause') break;
    if (outcome.kind === 'skip') { checked++; continue; }
    const hit = await match(session, outcome.items);
    if (signal.aborted) break;
    if (hit) hits.push(hit);
    checked++;
  }
  return { hits: hits.filter(hit => current(hit.session)), checked };
}
