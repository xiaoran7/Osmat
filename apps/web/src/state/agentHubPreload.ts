import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { remoteRequestSignal } from '../lib/agenthubRemoteFetch';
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
  type SnapshotBindingUpdate,
} from '../lib/agenthubRemoteClient';
import { isAnyLiveExecutionState } from '../lib/agenthubSessionTree';
import { firstPromptTitle } from '../lib/codexTranscript';
import { promptTitleFromEvents } from './remoteSessionTitles';
import { collectTurnRetries, type TurnRetries } from '../lib/remoteTurnRetry';
import { shouldRejectRegressiveBackgroundSnapshot } from './agentHubDiff';
import { isRemoteFrameForSession } from './agentHubFsm';
import { normalizePositiveCursor } from './sessionStateFence';
import { clearPromptImages, restorePromptImages } from './remotePromptImages';
import { clearRemoteFoldLineageCache } from '../lib/remoteFoldLineage';
import { canReadPureLocalHistory, hasLoadedHistory, mergeHistoryWithLiveEvents, mergeStreamFrames, readRemoteHistory,
  settleHistoryFailure, waitForHistoryPreload, type HistoryPageHandler, type HistorySource, type InFlightPreload } from './agentHubHistory';
import type { BoundRateLimitCooldown } from '../lib/rateLimitCooldown';
import type { RemoteReadGuardCallbacks } from '../lib/remoteReadGuard';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export interface CachedRemoteBindingSnapshot extends SnapshotBindingUpdate {
  requestedAt: number;
}

export interface CachedRemoteSessionEntry {
  direct?: boolean;
  retries?: TurnRetries;
  promptTitle?: string;
  events: RemoteEventEnvelope[];
  commands: RemoteCommandRecord[];
  cursor: number;
  cursorMeta: SessionCursorMeta;
  fetchedAt: number;
  preloadedFor?: RemoteSessionInfo;
  bindingSnapshot?: CachedRemoteBindingSnapshot;
  prepared?: { turn: string | null; transcript: ReturnType<typeof foldRemoteEvents> };
}

export const REMOTE_PRELOAD_LIMIT = 3;
const MAX_PRELOAD_ENTRIES = 16;
const MAX_PRELOAD_BYTES = 12 * 1024 * 1024;
const MAX_PRELOAD_CONCURRENCY = 2;
const INTENT_PRELOAD_FRESH_MS = 15_000;
const sessionEventCache = new Map<string, CachedRemoteSessionEntry & { estBytes?: number }>();
let totalCacheBytes = 0;
let cacheEpoch = 0;
let activeCacheKey: string | null = null;
let promptTitleVersion = 0;

export function setActiveRemoteCacheKey(key: string | null): void {
  activeCacheKey = key || null;
}
const promptTitleListeners = new Set<() => void>();

function bumpPromptTitleVersion(): void {
  promptTitleVersion += 1;
  for (const listener of promptTitleListeners) listener();
}

export function getPromptTitleVersion(): number {
  return promptTitleVersion;
}

export function subscribePromptTitleVersion(listener: () => void): () => void {
  promptTitleListeners.add(listener);
  return () => { promptTitleListeners.delete(listener); };
}

function estimateItemBytes(item: unknown): number {
  if (!item || typeof item !== 'object') return 0;
  const rec = item as Record<string, unknown>;
  let bytes = 256;
  for (const field of ['text', 'output', 'content', 'diff', 'patch', 'command', 'arguments', 'input', 'data']) {
    const v = rec[field];
    if (typeof v === 'string') bytes += v.length * 2;
  }
  if (Array.isArray(rec.content)) {
    for (const part of rec.content as Array<{ text?: unknown }>) {
      if (typeof part?.text === 'string') bytes += part.text.length * 2;
    }
  }
  if (Array.isArray(rec.images)) {
    for (const img of rec.images as Array<{ data?: unknown; url?: unknown }>) {
      if (typeof img?.data === 'string') bytes += img.data.length * 2;
      else if (typeof img?.url === 'string') bytes += img.url.length * 2;
    }
  }
  return bytes;
}

function estimateEventsBytes(events: readonly RemoteEventEnvelope[]): number {
  let bytes = 0;
  for (const ev of events) {
    bytes += 512;
    const body = ev.payload?.event as { items?: unknown[]; raw?: { params?: { items?: unknown[]; item?: unknown; text?: string; delta?: string } } } | undefined;
    if (Array.isArray(body?.items)) for (const item of body.items) bytes += estimateItemBytes(item);
    const raw = body?.raw?.params;
    if (!raw) continue;
    if (typeof raw.delta === 'string') bytes += raw.delta.length * 2;
    if (typeof raw.text === 'string') bytes += raw.text.length * 2;
    if (raw.item) bytes += estimateItemBytes(raw.item);
    if (Array.isArray(raw.items)) for (const item of raw.items) bytes += estimateItemBytes(item);
  }
  return bytes;
}

export function cachePreparedTranscript(
  runnerId: string,
  hubSessionId: string,
  events: RemoteEventEnvelope[],
  commands: RemoteCommandRecord[],
  turn: string | null,
  transcript: ReturnType<typeof foldRemoteEvents>,
): void {
  const entry = sessionEventCache.get(remoteSessionCacheKey(runnerId, hubSessionId));
  if (entry && entry.events === events && entry.commands === commands) {
    entry.prepared = { turn, transcript };
  }
}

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
    bindingSnapshot?: CachedRemoteBindingSnapshot;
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
  const prevPromptTitle = prev?.promptTitle;
  let promptTitle = prevPromptTitle;
  if (!promptTitle) {
    const launch = nextCommands.find(record => record.command.command?.action === 'connect' &&
      record.command.command.initial_prompt && record.receipt?.status === 'accepted')?.command.command;
    promptTitle = promptTitleFromEvents(events) ||
      (launch?.action === 'connect' ? firstPromptTitle(launch.initial_prompt?.text ?? '') : undefined);
  }
  const incremental = Boolean(prev?.events.length && events[prev.events.length - 1] === prev.events.at(-1));
  const reuseRetries = incremental
    ? Boolean(prev?.direct || options?.direct || prev?.cursorMeta.replayEpoch === nextMeta.replayEpoch)
    : Boolean(!prev?.direct && !options?.direct && prev?.cursorMeta.replayEpoch === nextMeta.replayEpoch && !events.some(ev => ev.cursor <= 0));
  const retries = collectTurnRetries(
    incremental ? events.slice(prev!.events.length) : events,
    hubSessionId,
    reuseRetries ? prev?.retries : undefined,
  );
  const estBytes = prev?.events === events ? (prev.estBytes ?? estimateEventsBytes(events)) : estimateEventsBytes(events);
  const preservedPrepared = prev && prev.events === events && prev.commands === nextCommands ? prev.prepared : undefined;
  const bindingSnapshot = options && 'bindingSnapshot' in options
    ? options.bindingSnapshot
    : (options?.preserveHttpCursor ? prev?.bindingSnapshot : undefined);
  const nextDirect = options?.direct ?? (events.length > 0 && events[0]!.cursor > 0 ? false : prev?.direct);
  if (prev) totalCacheBytes = Math.max(0, totalCacheBytes - (prev.estBytes ?? 0));
  sessionEventCache.delete(key);
  sessionEventCache.set(key, {
    direct: nextDirect,
    retries,
    promptTitle,
    events,
    commands: nextCommands,
    cursor,
    cursorMeta: nextMeta,
    fetchedAt: options?.preserveHttpCursor ? (prev?.fetchedAt ?? 0) : Date.now(),
    preloadedFor: options?.preserveHttpCursor ? prev?.preloadedFor : undefined,
    bindingSnapshot,
    prepared: preservedPrepared,
    estBytes,
  });
  totalCacheBytes += estBytes;
  while (sessionEventCache.size > 1 && (sessionEventCache.size > MAX_PRELOAD_ENTRIES || totalCacheBytes > MAX_PRELOAD_BYTES)) {
    let victim: [string, CachedRemoteSessionEntry & { estBytes?: number }] | undefined;
    for (const entry of sessionEventCache.entries()) {
      if (entry[0] !== activeCacheKey) {
        victim = entry;
        break;
      }
    }
    if (!victim) break;
    sessionEventCache.delete(victim[0]);
    totalCacheBytes = Math.max(0, totalCacheBytes - (victim[1].estBytes ?? 0));
  }
  if (promptTitle !== prevPromptTitle) bumpPromptTitleVersion();
}

function rewriteHubField<T extends Record<string, unknown>>(
  rec: T | undefined,
  fromHubSessionId: string,
  toHubSessionId: string,
): T | undefined {
  if (!rec || rec.hub_session_id !== fromHubSessionId) return rec;
  return { ...rec, hub_session_id: toHubSessionId };
}

function rewriteMigratedEvent(
  env: RemoteEventEnvelope,
  fromHubSessionId: string,
  toHubSessionId: string,
): RemoteEventEnvelope {
  const payload = env.payload;
  const rawEvent = payload?.event as Record<string, unknown> | undefined;
  let nextEvent = rawEvent;
  if (rawEvent && typeof rawEvent === 'object') {
    const rawBinding = rawEvent.binding as Record<string, unknown> | undefined;
    const nextBinding = rawBinding && typeof rawBinding === 'object'
      ? rewriteHubField(rawBinding, fromHubSessionId, toHubSessionId)
      : rawBinding;
    const hubChanged = rawEvent.hub_session_id === fromHubSessionId;
    if (hubChanged || nextBinding !== rawBinding) {
      nextEvent = {
        ...rawEvent,
        ...(hubChanged ? { hub_session_id: toHubSessionId } : {}),
        ...(nextBinding !== rawBinding ? { binding: nextBinding } : {}),
      };
    }
  }
  const rawReceipt = payload?.receipt as Record<string, unknown> | undefined;
  let nextReceipt = rawReceipt;
  if (rawReceipt && typeof rawReceipt === 'object') {
    const rawResult = rawReceipt.result as Record<string, unknown> | undefined;
    let nextResult = rawResult;
    if (rawResult && typeof rawResult === 'object') {
      const rawBinding = rawResult.binding as Record<string, unknown> | undefined;
      const nextBinding = rawBinding && typeof rawBinding === 'object'
        ? rewriteHubField(rawBinding, fromHubSessionId, toHubSessionId)
        : rawBinding;
      const resultHubChanged = rawResult.hub_session_id === fromHubSessionId;
      if (resultHubChanged || nextBinding !== rawBinding) {
        nextResult = {
          ...rawResult,
          ...(resultHubChanged ? { hub_session_id: toHubSessionId } : {}),
          ...(nextBinding !== rawBinding ? { binding: nextBinding } : {}),
        };
      }
    }
    const receiptHubChanged = rawReceipt.hub_session_id === fromHubSessionId;
    if (receiptHubChanged || nextResult !== rawResult) {
      nextReceipt = {
        ...rawReceipt,
        ...(receiptHubChanged ? { hub_session_id: toHubSessionId } : {}),
        ...(nextResult !== rawResult ? { result: nextResult } : {}),
      };
    }
  }
  const payloadHubChanged = payload?.hub_session_id === fromHubSessionId;
  const nextPayload = payloadHubChanged || nextEvent !== rawEvent || nextReceipt !== rawReceipt
    ? {
      ...payload,
      ...(payloadHubChanged ? { hub_session_id: toHubSessionId } : {}),
      ...(nextEvent !== rawEvent ? { event: nextEvent } : {}),
      ...(nextReceipt !== rawReceipt ? { receipt: nextReceipt } : {}),
    }
    : payload;
  const topHubChanged = (env as RemoteEventEnvelope & { hub_session_id?: unknown }).hub_session_id === fromHubSessionId;
  const cursorChanged = env.cursor !== 0;
  if (!topHubChanged && !cursorChanged && nextPayload === payload) return env;
  return {
    ...env,
    ...(cursorChanged ? { cursor: 0 } : {}),
    ...(topHubChanged ? { hub_session_id: toHubSessionId } : {}),
    ...(nextPayload !== payload ? { payload: nextPayload } : {}),
  };
}

function rewriteMigratedCommand(
  record: RemoteCommandRecord,
  fromHubSessionId: string,
  toHubSessionId: string,
): RemoteCommandRecord {
  const cmdChanged = record.command.hub_session_id === fromHubSessionId;
  const rawBinding = record.receipt?.result?.binding;
  const bindingChanged = rawBinding?.hub_session_id === fromHubSessionId;
  if (!cmdChanged && !bindingChanged) return record;
  return {
    ...record,
    ...(cmdChanged ? { command: { ...record.command, hub_session_id: toHubSessionId } } : {}),
    ...(bindingChanged && record.receipt?.result && rawBinding
      ? {
        receipt: {
          ...record.receipt,
          result: { ...record.receipt.result, binding: { ...rawBinding, hub_session_id: toHubSessionId } },
        },
      }
      : {}),
  };
}

export function migrateCachedRemoteSessionEvents(
  runnerId: string,
  fromHubSessionId: string,
  toHubSessionId: string,
  overwriteIfPresent = false,
): boolean {
  if (!fromHubSessionId || !toHubSessionId || fromHubSessionId === toHubSessionId) return false;
  const sourceKey = remoteSessionCacheKey(runnerId, fromHubSessionId);
  const source = sessionEventCache.get(sourceKey);
  if (!source || (source.events.length === 0 && source.commands.length === 0)) return false;
  const targetKey = remoteSessionCacheKey(runnerId, toHubSessionId);
  const target = sessionEventCache.get(targetKey);
  if (target && (target.events.length > 0 || target.commands.length > 0)) {
    const sourceIsFresher = overwriteIfPresent && (
      source.events.length > target.events.length
      || source.commands.length > target.commands.length
      || source.fetchedAt > target.fetchedAt
    );
    if (!sourceIsFresher) return false;
  }
  if (target) {
    sessionEventCache.delete(targetKey);
    totalCacheBytes = Math.max(0, totalCacheBytes - (target.estBytes ?? 0));
  }
  const migratedEvents = source.events.map(ev => rewriteMigratedEvent(ev, fromHubSessionId, toHubSessionId));
  const migratedCommands = source.commands.map(cmd => rewriteMigratedCommand(cmd, fromHubSessionId, toHubSessionId));
  if (activeCacheKey === sourceKey) {
    activeCacheKey = targetKey;
  }
  setCachedRemoteSessionEvents(runnerId, toHubSessionId, migratedEvents, 0, {
    commands: migratedCommands,
    direct: source.direct,
    cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1, replayEpoch: undefined },
    preserveHttpCursor: true,
    bindingSnapshot: undefined,
  });
  return sessionEventCache.has(targetKey);
}

export function clearCachedRemoteSessionEvents(): void {
  cacheEpoch += 1;
  activeCacheKey = null;
  sessionEventCache.clear();
  totalCacheBytes = 0;
  clearPromptImages();
  clearRemoteFoldLineageCache();
  bumpPromptTitleVersion();
}

export function remoteTargetCacheKey(target: ActiveRemoteTarget | null | undefined): string | null {
  return target ? remoteSessionCacheKey(target.runnerId, target.hubSessionId) : null;
}

export function resolveActiveEventsOwnerKey(
  activeTarget: ActiveRemoteTarget | null,
  historyOwner: ActiveRemoteTarget | null,
  hasSelectedCache: boolean,
): string | null {
  return remoteTargetCacheKey(hasSelectedCache ? activeTarget : historyOwner);
}

export function syncActiveEventsRefs(
  nextTarget: ActiveRemoteTarget | null,
  activeEventsRef: { current: RemoteEventEnvelope[] },
  activeEventsOwnerKeyRef: { current: string | null },
): void {
  activeEventsRef.current = nextTarget ? (peekRemoteSession(nextTarget)?.events ?? []) : [];
  activeEventsOwnerKeyRef.current = remoteTargetCacheKey(nextTarget);
}

export interface TaggedRemoteFrame {
  runnerId: string;
  hubSessionId: string;
  targetKey: string;
  frame: RemoteEventEnvelope;
}

export function enqueueTaggedRemoteFrames(
  events: readonly { runner_id?: string; runnerId?: string; payload?: Record<string, unknown> }[],
  target: ActiveRemoteTarget,
  push: (frame: TaggedRemoteFrame) => void,
): void {
  if (events.length === 0) return;
  const targetKey = remoteSessionCacheKey(target.runnerId, target.hubSessionId);
  for (const ev of events) {
    if (isRemoteFrameForSession(ev, target)) {
      push({ runnerId: target.runnerId, hubSessionId: target.hubSessionId, targetKey, frame: ev as unknown as RemoteEventEnvelope });
    }
  }
}

export function flushTaggedRemoteFrames(
  batch: readonly TaggedRemoteFrame[],
  activeTarget: ActiveRemoteTarget | null,
  activeEvents: RemoteEventEnvelope[],
  globalCursor: number,
  activeEventsOwnerKey?: string | null,
): RemoteEventEnvelope[] | null {
  if (batch.length === 0) return null;
  const activeKey = remoteTargetCacheKey(activeTarget);
  const grouped = new Map<string, { runnerId: string; hubSessionId: string; frames: RemoteEventEnvelope[] }>();
  for (const item of batch) {
    let group = grouped.get(item.targetKey);
    if (!group) {
      group = { runnerId: item.runnerId, hubSessionId: item.hubSessionId, frames: [] };
      grouped.set(item.targetKey, group);
    }
    group.frames.push(item.frame);
  }
  let nextActiveEvents: RemoteEventEnvelope[] | null = null;
  for (const [targetKey, group] of grouped) {
    if (targetKey === activeKey) {
      const cached = getCachedRemoteSessionEvents(group.runnerId, group.hubSessionId);
      const activeEventsOwned = activeEventsOwnerKey !== undefined
        ? activeEventsOwnerKey === targetKey
        : activeEvents.length > 0 && isRemoteFrameForSession(activeEvents[0]!, group);
      const baseEvents = activeEventsOwned ? activeEvents : (cached?.events ?? []);
      const next = mergeStreamFrames(cached, baseEvents, group.frames);
      if (next !== baseEvents) {
        // Preserve HTTP-verified cursorMeta.cursor so live SSE bursts never advance httpCursor past an unfetched snapshot.
        setCachedRemoteSessionEvents(group.runnerId, group.hubSessionId, next, globalCursor, {
          preserveHttpCursor: true,
        });
        nextActiveEvents = next;
      }
      continue;
    }
    const cached = peekRemoteSession({ runnerId: group.runnerId, hubSessionId: group.hubSessionId });
    const baseEvents = cached?.events ?? [];
    const next = mergeStreamFrames(cached, baseEvents, group.frames);
    if (next !== baseEvents) {
      setCachedRemoteSessionEvents(
        group.runnerId,
        group.hubSessionId,
        next,
        Math.max(cached?.cursor ?? 0, next.at(-1)?.cursor ?? 0),
        { preserveHttpCursor: true },
      );
    }
  }
  return nextActiveEvents;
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
  reconcileGapPending?: boolean;
};

function isSaveDataEnabled(): boolean {
  const conn = typeof navigator !== 'undefined' ? (navigator as unknown as { connection?: { saveData?: boolean } }).connection : undefined;
  return Boolean(conn?.saveData);
}

export function createRemotePreloader(
  source: HistorySource,
  rateLimit?: Pick<BoundRateLimitCooldown, 'isCoolingDown'> & { isAuthPaused?: () => boolean } & RemoteReadGuardCallbacks,
) {
  const targets = new Map<string, WarmSession>();
  const inFlight = new Map<string, InFlightPreload>();
  const queue: string[] = [];
  let activeCount = 0;
  let lastActiveKey = '';

  function resolveRateLimitGate(target: ActiveRemoteTarget): { blocked: boolean; localOnly: boolean } {
    const paused = Boolean(rateLimit?.isAuthPaused?.() || rateLimit?.isCoolingDown());
    if (!paused) return { blocked: false, localOnly: false };
    const context = source();
    const localOnly = canReadPureLocalHistory(target, context.runners, context.sessions);
    return { blocked: !localOnly, localOnly };
  }

  async function fetchAndCommit(target: ActiveRemoteTarget, turn: string | null, signal: AbortSignal, reconcileGap = false): Promise<boolean> {
    const { blocked, localOnly } = resolveRateLimitGate(target);
    if (blocked) return false;
    const epoch = cacheEpoch;
    const cached = peekRemoteSession(target) ?? null;
    const session = source().sessions.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId);
    const detailRequestedAt = Date.now();
    const guardAlive = () => !signal.aborted && epoch === cacheEpoch;
    const onPage: HistoryPageHandler = (events, cursor) => {
      const pending = inFlight.get(remoteSessionCacheKey(target.runnerId, target.hubSessionId));
      if (!guardAlive() || pending?.controller.signal !== signal || !hasLoadedHistory(events)) return;
      pending.page = [events, cursor];
      pending.onPage?.(events, cursor);
    };
    const result = await readRemoteHistory(target, cached, remoteRequestSignal(signal), source, onPage, false, true, reconcileGap, {
      localOnly,
      onAuthError: (s) => { if (guardAlive()) rateLimit?.onAuthError?.(s); },
      onRateLimited: (ms) => { if (guardAlive()) rateLimit?.onRateLimited?.(ms); },
      onHeaderlessRateLimited: () => { if (guardAlive()) rateLimit?.onHeaderlessRateLimited?.(); },
    });
    if (!result || signal.aborted || epoch !== cacheEpoch) return false;
    const live = peekRemoteSession(target)?.events ?? [];
    const events = mergeHistoryWithLiveEvents(result, cached, live);
    if (!events || (!result.truncatedReset && shouldRejectRegressiveBackgroundSnapshot(live, events, result.direct || cached?.direct))) return false;
    settleHistoryFailure(source, target, events);
    const detailCursor = normalizePositiveCursor(result.detail?.cursor);
    const bindingSnapshot: CachedRemoteBindingSnapshot | undefined = result.detail?.binding
      ? {
          runnerId: target.runnerId,
          binding: result.detail.binding,
          provider: result.detail.provider,
          ...(detailCursor !== undefined ? { cursor: detailCursor } : {}),
          requestedAt: detailRequestedAt,
        }
      : undefined;
    setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, events,
      Math.max(result.cursorMeta.cursor, events.at(-1)?.cursor ?? 0), {
        commands: result.commands,
        direct: result.direct,
        cursorMeta: result.cursorMeta,
        bindingSnapshot,
      });
    const entry = peekRemoteSession(target);
    if (!entry) return false;
    entry.preloadedFor = session;
    entry.prepared = { turn, transcript: foldRemoteEvents(events, target.hubSessionId, entry.commands, turn, entry.retries) };
    const transcript = entry.prepared.transcript;
    transcript.items = restorePromptImages(transcript.items, target.runnerId, target.hubSessionId, entry.commands);
    return true;
  }

  function drain() {
    while (activeCount < MAX_PRELOAD_CONCURRENCY && queue.length > 0) {
      const nextKey = queue.shift()!;
      const nextTarget = targets.get(nextKey);
      if (nextTarget && !nextTarget.request && !inFlight.has(nextKey)) {
        const nextGap = Boolean(nextTarget.reconcileGapPending);
        nextTarget.reconcileGapPending = false;
        startLoad(nextKey, nextTarget, nextGap);
      }
    }
  }

  function startLoad(key: string, target: WarmSession, reconcileGap = false) {
    const epoch = cacheEpoch;
    const request = new AbortController();
    target.request = request;
    activeCount += 1;
    const promise = scheduleBackgroundTask(() => fetchAndCommit(target, target.turn, request.signal, reconcileGap), request.signal)
      .catch(() => { target.fingerprint = ''; return false; })
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1);
        target.request = undefined;
        if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
        if (target.refreshPending && !request.signal.aborted && epoch === cacheEpoch && targets.get(key) === target) {
          const nextGap = Boolean(target.reconcileGapPending);
          target.refreshPending = false;
          target.reconcileGapPending = false;
          load(target, nextGap);
        } else {
          drain();
        }
      });
    inFlight.set(key, { promise, controller: request, kind: 'pool' });
  }

  function load(target: WarmSession, reconcileGap = false) {
    if (resolveRateLimitGate(target).blocked) {
      target.fingerprint = '';
      return;
    }
    if (target.request) {
      target.refreshPending = true;
      if (reconcileGap) target.reconcileGapPending = true;
      return;
    }
    const key = remoteSessionCacheKey(target.runnerId, target.hubSessionId);
    if (inFlight.has(key)) {
      target.refreshPending = true;
      if (reconcileGap) target.reconcileGapPending = true;
      return;
    }
    if (activeCount >= MAX_PRELOAD_CONCURRENCY) {
      if (reconcileGap) target.reconcileGapPending = true;
      if (!queue.includes(key)) queue.push(key);
      return;
    }
    const effectiveGap = reconcileGap || Boolean(target.reconcileGapPending);
    target.reconcileGapPending = false;
    startLoad(key, target, effectiveGap);
  }

  function update(sessions: readonly RemoteSessionInfo[], active: ActiveRemoteTarget | null) {
    const discovered = new Set(source().runners.filter(runner => runner.hasFullDiscovery).map(runner => runner.id));
    const recent = isSaveDataEnabled()
      ? []
      : recentSessions(sessions.filter(item => item.lastActivityAtMs || discovered.has(item.runnerId)), active);
    const next = new Set(recent.map(item => remoteSessionCacheKey(item.runnerId, item.hubSessionId)));
    const activeKey = active ? remoteSessionCacheKey(active.runnerId, active.hubSessionId) : '';
    lastActiveKey = activeKey;
    setActiveRemoteCacheKey(activeKey || null);
    for (const [key, target] of targets) {
      if (next.has(key)) continue;
      // Preserve an in-flight preload when the user clicks that exact session so refreshActiveHistory can adopt it.
      if (key !== activeKey) {
        target.request?.abort();
        inFlight.delete(key);
      }
      clearTimeout(target.reconcile);
      targets.delete(key);
    }
    for (const [key, entry] of inFlight) {
      if (key === activeKey || next.has(key)) continue;
      if (entry.kind === 'warm' && (sessions.length > 0 || active !== null)) continue;
      entry.controller.abort();
      inFlight.delete(key);
    }
    for (const item of recent) {
      const key = remoteSessionCacheKey(item.runnerId, item.hubSessionId);
      const prev = targets.get(key);
      const cached = peekRemoteSession(item);
      const changed = prev?.fingerprint !== item.fingerprint;
      const target: WarmSession = prev ? Object.assign(prev, item) : item;
      targets.set(key, target);
      const stale = !cached || Date.now() - cached.fetchedAt >= SESSION_PRELOAD_TTL_MS || !hasLoadedHistory(cached.events);
      if (changed || (!target.request && stale)) load(target);
    }
  }

  function warm(target: ActiveRemoteTarget) {
    if (isSaveDataEnabled() || resolveRateLimitGate(target).blocked) return;
    const key = remoteSessionCacheKey(target.runnerId, target.hubSessionId);
    if (inFlight.has(key) || targets.get(key)?.request) return;
    const cached = peekRemoteSession(target);
    if (cached && hasLoadedHistory(cached.events) && Date.now() - cached.fetchedAt < INTENT_PRELOAD_FRESH_MS) return;
    const session = source().sessions.find(s => s.runnerId === target.runnerId && s.hubSessionId === target.hubSessionId);
    if (!session?.online || !session.providerSessionId) return;
    for (const [prevKey, prevEntry] of inFlight) {
      if (prevEntry.kind === 'warm' && prevKey !== lastActiveKey) {
        prevEntry.controller.abort();
        inFlight.delete(prevKey);
      }
    }
    const epoch = cacheEpoch;
    const request = new AbortController();
    const promise = fetchAndCommit(target, session.currentTurnId ?? null, request.signal)
      .catch(() => false)
      .finally(() => {
        if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
        const pendingTarget = targets.get(key);
        if (pendingTarget?.refreshPending && !request.signal.aborted && epoch === cacheEpoch) {
          const nextGap = Boolean(pendingTarget.reconcileGapPending);
          pendingTarget.refreshPending = false;
          pendingTarget.reconcileGapPending = false;
          load(pendingTarget, nextGap);
        } else {
          drain();
        }
      });
    inFlight.set(key, { promise, controller: request, kind: 'warm' });
  }

  function waitInFlight(target: ActiveRemoteTarget, signal?: AbortSignal, onPage?: HistoryPageHandler) {
    const pending = inFlight.get(remoteSessionCacheKey(target.runnerId, target.hubSessionId));
    return waitForHistoryPreload(pending, signal, onPage);
  }

  function accept(frames: readonly StreamFrame[]) {
    if (!frames.length) return;
    let hasLiveTarget = false;
    for (const target of targets.values()) if (target.live) { hasLiveTarget = true; break; }
    if (!hasLiveTarget) return;
    const seenTargetKeys = new Set<string>();
    let mustPassAll = false;
    for (const frame of frames) {
      if (!frame.data) { mustPassAll = true; break; }
      try {
        const parsed = JSON.parse(frame.data) as {
          runner_id?: unknown;
          payload?: {
            type?: unknown;
            event?: { hub_session_id?: unknown };
            receipt?: { hub_session_id?: unknown };
          };
        };
        const runnerId = parsed?.runner_id;
        const payload = parsed?.payload;
        const hubSessionId =
          payload?.type === 'event' ? payload.event?.hub_session_id
            : payload?.type === 'receipt' ? payload.receipt?.hub_session_id
              : undefined;
        if (typeof runnerId === 'string' && typeof hubSessionId === 'string' && hubSessionId) {
          seenTargetKeys.add(remoteSessionCacheKey(runnerId, hubSessionId));
        } else {
          mustPassAll = true; break;
        }
      } catch {
        mustPassAll = true; break;
      }
    }
    for (const target of targets.values()) {
      if (!target.live) continue;
      const { runnerId, hubSessionId } = target;
      if (!mustPassAll && !seenTargetKeys.has(remoteSessionCacheKey(runnerId, hubSessionId))) continue;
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
        target.reconcile = setTimeout(() => load(target, true), 120);
      }
    }
  }

  function resync() {
    for (const target of targets.values()) if (target.live) load(target, true);
  }

  return { update, accept, resync, warm, waitInFlight, clear: () => { queue.length = 0; for (const e of inFlight.values()) e.controller.abort(); inFlight.clear(); update([], null); } };
}

registerPlatformTenantCacheResetHook(clearCachedRemoteSessionEvents);
