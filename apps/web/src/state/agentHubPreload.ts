import {
  buildSessionPreloadFingerprint,
  scheduleBackgroundTask,
  selectRecentPreloadSessions,
  SESSION_PRELOAD_TTL_MS,
  type SessionCursorMeta,
} from '@xiaoran7/agenthub-remote-core/cache';
import type { DiscoveryCandidate, RemoteCommandRecord, RemoteSession } from '@xiaoran7/agenthub-remote-core/fold';
import type { StreamFrame } from '@xiaoran7/agenthub-remote-core/transport';
import {
  foldRemoteEvents, parseDirectSseBatch,
  type RemoteEventEnvelope,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { isAnyLiveExecutionState } from '../lib/agenthubSessionTree';
import { firstPromptTitle } from '../lib/codexTranscript';
import { promptTitleFromEvents } from './remoteSessionTitles';
import { collectTurnRetries, type TurnRetries } from '../lib/remoteTurnRetry';
import { hasTranscriptContent, shouldRejectRegressiveBackgroundSnapshot } from './agentHubDiff';
import { isRemoteFrameForSession } from './agentHubFsm';
import { clearPromptImages, restorePromptImages } from './remotePromptImages';
import { mergeHistoryWithLiveEvents, mergeStreamFrames, readRemoteHistory, type HistorySource } from './agentHubHistory';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export interface CachedRemoteSessionEntry {
  direct?: boolean;
  retries?: TurnRetries;
  promptTitle?: string;
  events: RemoteEventEnvelope[];
  commands: RemoteCommandRecord[];
  cursor: number;
  cursorMeta: SessionCursorMeta;
  fetchedAt: number;
  prepared?: { turn: string | null; transcript: ReturnType<typeof foldRemoteEvents> };
}

export const REMOTE_PRELOAD_LIMIT = 3;
const MAX_PRELOAD_ENTRIES = 16;
const sessionEventCache = new Map<string, CachedRemoteSessionEntry>();
let cacheEpoch = 0;

export function getRemotePreloadCacheEpoch(): number {
  return cacheEpoch;
}

export function remoteSessionCacheKey(runnerId: string, hubSessionId: string): string {
  return `${runnerId}::${hubSessionId}`;
}

export function peekRemoteSession(target: ActiveRemoteTarget) {
  return sessionEventCache.get(remoteSessionCacheKey(target.runnerId, target.hubSessionId));
}

export function getCachedRemoteSessionEvents(
  runnerId: string,
  hubSessionId: string,
): CachedRemoteSessionEntry | null {
  const key = remoteSessionCacheKey(runnerId, hubSessionId);
  const hit = sessionEventCache.get(key);
  if (!hit) return null;
  sessionEventCache.delete(key);
  sessionEventCache.set(key, hit);
  return hit;
}

export function setCachedRemoteSessionEvents(
  runnerId: string,
  hubSessionId: string,
  events: RemoteEventEnvelope[],
  cursor: number,
  options?: {
    commands?: RemoteCommandRecord[];
    direct?: boolean;
    cursorMeta?: Partial<SessionCursorMeta>;
    /** Preserve HTTP-verified `cursorMeta.cursor` when updating cache from live SSE frames. */
    preserveHttpCursor?: boolean;
  },
): void {
  const key = remoteSessionCacheKey(runnerId, hubSessionId);
  const prev = sessionEventCache.get(key);
  const nextMeta: SessionCursorMeta = {
    cursor: options?.preserveHttpCursor
      ? (prev?.cursorMeta.cursor ?? 0)
      : (options?.cursorMeta?.cursor ?? cursor),
    lastPolledGlobalCursor:
      options?.cursorMeta?.lastPolledGlobalCursor ?? prev?.cursorMeta.lastPolledGlobalCursor ?? -1,
    replayEpoch:
      options?.cursorMeta && 'replayEpoch' in options.cursorMeta
        ? options.cursorMeta.replayEpoch
        : prev?.cursorMeta.replayEpoch,
  };
  const nextCommands = options?.commands ?? prev?.commands ?? [];
  let promptTitle = prev?.promptTitle;
  if (!promptTitle) {
    const launch = nextCommands.find(record => record.command.command?.action === 'connect' &&
      record.command.command.initial_prompt && record.receipt?.status === 'accepted')?.command.command;
    promptTitle = promptTitleFromEvents(events) ||
      (launch?.action === 'connect' ? firstPromptTitle(launch.initial_prompt?.text ?? '') : undefined);
  }
  const incremental = prev?.events.length && events[prev.events.length - 1] === prev.events.at(-1);
  const retries = collectTurnRetries(incremental ? events.slice(prev.events.length) : events, hubSessionId,
    prev?.direct || options?.direct || prev?.cursorMeta.replayEpoch === nextMeta.replayEpoch ? prev?.retries : undefined);
  sessionEventCache.delete(key);
  sessionEventCache.set(key, {
    direct: options?.direct ?? prev?.direct,
    retries,
    promptTitle,
    events,
    commands: nextCommands,
    cursor,
    cursorMeta: nextMeta,
    fetchedAt: Date.now(),
  });
  while (sessionEventCache.size > MAX_PRELOAD_ENTRIES) {
    const oldest = sessionEventCache.keys().next().value;
    if (oldest === undefined) break;
    sessionEventCache.delete(oldest);
  }
}

export function clearCachedRemoteSessionEvents(): void {
  cacheEpoch += 1;
  sessionEventCache.clear();
  clearPromptImages();
}

function recentSessions(sessions: readonly RemoteSessionInfo[], active: ActiveRemoteTarget | null) {
  const discovered = new Map<string, DiscoveryCandidate>();
  const bound: RemoteSession[] = [];
  for (const session of sessions) {
    if (!session.online || !session.providerSessionId ||
        (active?.runnerId === session.runnerId && active.hubSessionId === session.hubSessionId)) continue;
    discovered.set(`${session.runnerId}/${session.providerSessionId}`, {
      provider_session_id: session.providerSessionId, workspace_path: session.workspacePath,
      title: session.title, last_activity_at_ms: session.lastActivityAtMs,
    });
    bound.push({
      runner_id: session.runnerId, online: session.online, provider: session.agent,
      binding: {
        hub_session_id: session.hubSessionId, provider_session_id: session.providerSessionId,
        workspace_path: session.workspacePath, host_generation: session.hostGeneration,
        control_connected: session.controlConnected, execution_state: session.executionState,
        current_turn_id: session.currentTurnId ?? null,
      },
    });
  }
  return selectRecentPreloadSessions(bound, discovered, REMOTE_PRELOAD_LIMIT).map(session => {
    const { binding, runner_id: runnerId } = session;
    const candidate = discovered.get(`${runnerId}/${binding.provider_session_id}`);
    return {
      runnerId, hubSessionId: binding.hub_session_id,
      turn: binding.current_turn_id ?? null,
      live: isAnyLiveExecutionState(binding.execution_state),
      fingerprint: buildSessionPreloadFingerprint(session, candidate),
    };
  });
}

type WarmSession = ReturnType<typeof recentSessions>[number] & {
  request?: AbortController;
  reconcile?: ReturnType<typeof setTimeout>;
  refreshPending?: boolean;
};

export function createRemotePreloader(source: HistorySource) {
  const targets = new Map<string, WarmSession>();

  function load(target: WarmSession) {
    if (target.request) {
      target.refreshPending = true;
      return;
    }
    const epoch = cacheEpoch;
    const request = new AbortController();
    target.request = request;
    void scheduleBackgroundTask(async () => {
      const cached = peekRemoteSession(target) ?? null;
      const result = await readRemoteHistory(target, cached, request.signal, source);
      if (!result || request.signal.aborted || epoch !== cacheEpoch) return;
      const live = peekRemoteSession(target)?.events ?? [];
      const events = mergeHistoryWithLiveEvents(result.events, result.cursorMeta.cursor, cached, live,
        result.detail, result.truncatedReset || result.direct);
      if (shouldRejectRegressiveBackgroundSnapshot(live, events, result.direct || cached?.direct)) return;
      setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, events,
        Math.max(result.cursorMeta.cursor, events.at(-1)?.cursor ?? 0), result);
      const entry = peekRemoteSession(target)!;
      entry.prepared = {
        turn: target.turn,
        transcript: foldRemoteEvents(events, target.hubSessionId, entry.commands, target.turn, entry.retries),
      };
      const transcript = entry.prepared.transcript;
      transcript.items = restorePromptImages(transcript.items, target.runnerId, target.hubSessionId, entry.commands);
    }, request.signal).catch(() => {
      target.fingerprint = '';
    }).finally(() => {
      target.request = undefined;
      if (target.refreshPending && !request.signal.aborted && epoch === cacheEpoch) {
        target.refreshPending = false;
        load(target);
      }
    });
  }

  function update(sessions: readonly RemoteSessionInfo[], active: ActiveRemoteTarget | null) {
    const discovered = new Set(source().runners.filter(runner => runner.hasFullDiscovery).map(runner => runner.id));
    const recent = recentSessions(sessions.filter(item => item.lastActivityAtMs || discovered.has(item.runnerId)), active);
    const next = new Set(recent.map(item => remoteSessionCacheKey(item.runnerId, item.hubSessionId)));
    for (const [key, target] of targets) {
      if (next.has(key)) continue;
      target.request?.abort();
      clearTimeout(target.reconcile);
      targets.delete(key);
    }
    for (const item of recent) {
      const key = remoteSessionCacheKey(item.runnerId, item.hubSessionId);
      const prev = targets.get(key);
      const cached = peekRemoteSession(item);
      const changed = prev?.fingerprint !== item.fingerprint;
      const target: WarmSession = prev ? Object.assign(prev, item) : item;
      targets.set(key, target);
      const stale = !cached || Date.now() - cached.fetchedAt >= SESSION_PRELOAD_TTL_MS || !hasTranscriptContent(cached.events);
      if (changed || (!target.request && stale)) load(target);
    }
  }

  function accept(frames: readonly StreamFrame[]) {
    for (const target of targets.values()) {
      if (!target.live) continue;
      const { runnerId, hubSessionId } = target;
      const batch = parseDirectSseBatch(frames, runnerId, hubSessionId);
      if (!batch.relevant) continue;
      const incoming = batch.events.filter(event => isRemoteFrameForSession(event, target));
      if (incoming.length) {
        const cached = peekRemoteSession(target);
        const next = mergeStreamFrames(cached, cached?.events ?? [], incoming);
        if (next !== cached?.events) {
          setCachedRemoteSessionEvents(runnerId, hubSessionId, next, next.at(-1)?.cursor ?? 0, { preserveHttpCursor: true });
        }
      }
      if (batch.needsDetailReconcile) {
        clearTimeout(target.reconcile);
        target.reconcile = setTimeout(() => load(target), 120);
      }
    }
  }

  function resync() {
    for (const target of targets.values()) if (target.live) load(target);
  }

  return { update, accept, resync, clear: () => update([], null) };
}
