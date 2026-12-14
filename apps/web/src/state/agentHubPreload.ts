/**
 * Osmat — Recent-10 Remote Session Background Preloader & LRU Cache (`agentHubPreload.ts`).
 * Delegates recency ranking, `detail.resume` fast-jump, `replay_epoch` reset, `has_more`
 * pagination, fingerprinting, and `scheduler.postTask` background workers directly to
 * `@xiaoran7/agenthub-remote-core/cache` (`runRecentSessionPreloadBatch`).
 * Author: Tanner
 */
import {
  SESSION_PRELOAD_CONCURRENCY,
  SESSION_PRELOAD_LIMIT,
  SESSION_PRELOAD_TTL_MS,
  runRecentSessionPreloadBatch,
  type PreloadFreshnessEntry,
  type SessionCursorMeta,
} from '@xiaoran7/agenthub-remote-core/cache';
import type {
  DiscoveryCandidate,
  RemoteCommandRecord,
  RemoteEvent,
  RemoteSession,
} from '@xiaoran7/agenthub-remote-core/fold';
import {
  requestRemoteV3Json,
  trimSupersededEvents,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';

export interface CachedRemoteSessionEntry {
  events: RemoteEventEnvelope[];
  commands: RemoteCommandRecord[];
  cursor: number;
  cursorMeta: SessionCursorMeta;
  fetchedAt: number;
}

const MAX_PRELOAD_ENTRIES = 16;
const sessionEventCache = new Map<string, CachedRemoteSessionEntry>();
const preloadFreshness = new Map<string, PreloadFreshnessEntry>();
const inFlightKeys = new Set<string>();
let activePreloadAbort: AbortController | null = null;
let cacheEpoch = 0;

export function getRemotePreloadCacheEpoch(): number {
  return cacheEpoch;
}

export function remoteSessionCacheKey(runnerId: string, hubSessionId: string): string {
  return `${runnerId}::${hubSessionId}`;
}

function coreSessionKeyToCacheKey(sessionKey: string): string {
  const slash = sessionKey.indexOf('/');
  if (slash <= 0) return sessionKey;
  return remoteSessionCacheKey(sessionKey.slice(0, slash), sessionKey.slice(slash + 1));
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
  sessionEventCache.delete(key);
  sessionEventCache.set(key, {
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

export function cancelInFlightRemotePreloads(): void {
  if (activePreloadAbort) {
    activePreloadAbort.abort();
    activePreloadAbort = null;
  }
}

export function clearCachedRemoteSessionEvents(): void {
  cacheEpoch += 1;
  cancelInFlightRemotePreloads();
  sessionEventCache.clear();
  preloadFreshness.clear();
  inFlightKeys.clear();
}

/**
 * Background-preloads up to `SESSION_PRELOAD_LIMIT` (10) recent bound sessions via
 * `@xiaoran7/agenthub-remote-core/cache`'s `runRecentSessionPreloadBatch`.
 */
export function warmRecentRemoteSessions(
  sessions: ReadonlyArray<RemoteSessionInfo>,
  activeKey?: string | null,
  runners: ReadonlyArray<RemoteRunnerInfo> = [],
): void {
  const coreSessions: RemoteSession[] = sessions
    .filter((s) => s.online)
    .map((s) => ({
      runner_id: s.runnerId,
      online: s.online,
      provider: s.agent,
      binding: {
        hub_session_id: s.hubSessionId,
        provider_session_id: s.providerSessionId ?? s.hubSessionId,
        workspace_path: s.workspacePath,
        host_generation: s.hostGeneration,
        control_connected: s.controlConnected,
        execution_state: s.executionState,
        current_turn_id: s.currentTurnId ?? null,
      },
    }));
  if (coreSessions.length === 0) return;

  const discovered = new Map<string, DiscoveryCandidate>();
  for (const runner of runners) {
    for (const c of runner.candidates) {
      discovered.set(`${runner.id}/${c.providerSessionId}`, {
        provider_session_id: c.providerSessionId,
        workspace_path: c.workspacePath,
        title: c.title,
        provider: c.provider,
        model: c.model,
        total_tokens: c.totalTokens,
        execution_state: c.executionState,
        last_activity_at_ms: c.lastActivityAtMs,
      });
    }
  }

  cancelInFlightRemotePreloads();
  const abort = new AbortController();
  activePreloadAbort = abort;
  const startEpoch = cacheEpoch;
  const activeCoreKey = activeKey ? activeKey.replace('::', '/') : '';

  void runRecentSessionPreloadBatch({
    sessions: coreSessions,
    discovered,
    requestWithIdentity: requestRemoteV3Json,
    getSelectedKey: () => activeCoreKey,
    getExistingEvents: (sessionKey) => {
      const hit = sessionEventCache.get(coreSessionKeyToCacheKey(sessionKey));
      return hit ? (hit.events as unknown as RemoteEvent[]) : undefined;
    },
    getExistingCursorMeta: (sessionKey) =>
      sessionEventCache.get(coreSessionKeyToCacheKey(sessionKey))?.cursorMeta,
    freshness: preloadFreshness,
    inFlight: inFlightKeys,
    signal: abort.signal,
    limit: SESSION_PRELOAD_LIMIT,
    concurrency: SESSION_PRELOAD_CONCURRENCY,
    ttlMs: SESSION_PRELOAD_TTL_MS,
    onLoaded: (result) => {
      if (cacheEpoch !== startEpoch || abort.signal.aborted) return;
      const trimmed = trimSupersededEvents(result.events);
      const maxCur = Math.max(
        result.cursorMeta.cursor,
        ...trimmed.map((e) => e.cursor || 0),
      );
      setCachedRemoteSessionEvents(
        result.runnerId,
        result.hubSessionId,
        trimmed as unknown as RemoteEventEnvelope[],
        maxCur,
        {
          commands: result.detail.commands ?? [],
          cursorMeta: result.cursorMeta,
        },
      );
    },
  }).catch(() => {
    /* silent best-effort background preload */
  });
}
