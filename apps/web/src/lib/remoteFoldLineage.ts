/**
 * Osmat — Incremental AgentHub Remote Fold Lineage, Context Usage & Live Progress Stabilization.
 * Preserves `AppendNode` lineage from `@xiaoran7/agenthub-remote-core/transport` across streaming
 * frames, WeakMap-caches normalized envelopes, scans only appended tail events, and stabilizes
 * `LiveTurnProgress` inputs on text-only assistant deltas.
 * Author: Tanner
 */
import {
  extractEventTurnId,
  latestContextUsage,
  latestTurnFailure,
  pendingApprovals as extractCorePendingApprovals,
  pendingQuestions as extractCorePendingQuestions,
  type DiscoveryCandidate,
  type RemoteEvent,
} from '@xiaoran7/agenthub-remote-core/fold';
import type {
  RemotePendingApproval as CoreRemotePendingApproval,
  RemotePendingQuestion as CoreRemotePendingQuestion,
} from '@xiaoran7/agenthub-remote-core/protocol';
import { mergeMonotonicEvents } from '@xiaoran7/agenthub-remote-core/transport';
import { readRemoteTimestamp, withHistoryIds } from './remoteHistoryIds';
import { interruptedTurnIds } from './remoteFollowUps';
import { clearRemoteTranscriptStabilityCache } from './remoteTranscriptStability';
import type {
  RemoteDiscoveryCandidate,
  RemoteEventEnvelope,
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteTranscriptItem,
} from './agenthubRemoteFold';

type TurnFailure = ReturnType<typeof latestTurnFailure>;
type ContextUsage = ReturnType<typeof latestContextUsage>;
type MessageMeta = Pick<RemoteTranscriptItem, 'turnId' | 'phase' | 'timestamp'>;
type HistoryEntry = {
  id: string;
  role?: string;
  kind?: string;
  status?: string;
  duration_ms?: number;
  turn_id?: string;
  phase?: string;
};

const MAX_CACHED_SESSIONS = 16;

const normalizedCoreEvents = new WeakMap<RemoteEventEnvelope, RemoteEvent>();

export function toCoreRemoteEvent(env: RemoteEventEnvelope): RemoteEvent {
  const rawPayload = (env.payload ?? {}) as Record<string, unknown>;
  if (typeof rawPayload.type === 'string' && rawPayload.type.length > 0) {
    return env as unknown as RemoteEvent;
  }
  const cached = normalizedCoreEvents.get(env);
  if (cached) return cached;
  const inferredType = rawPayload.event ? 'event' : rawPayload.receipt ? 'receipt' : '';
  const normalized: RemoteEvent = {
    cursor: env.cursor,
    runner_id: env.runner_id,
    payload: { ...rawPayload, type: inferredType } as RemoteEvent['payload'],
  };
  normalizedCoreEvents.set(env, normalized);
  return normalized;
}

interface SessionFoldCache {
  prevEvents: ReadonlyArray<RemoteEventEnvelope>;
  prevLength: number;
  firstEvent: RemoteEventEnvelope | undefined;
  lastEvent: RemoteEventEnvelope | undefined;
  coreEvents: RemoteEvent[];
  monotonic: boolean;
  maxCoreCursor: number;
  runnerScope: string | undefined;
  interruptedTurns: Set<string>;
  historyIds: Set<string>;
  notices: Map<string, 'completed' | 'failed'>;
  messageMeta: Map<string, MessageMeta>;
  lastAnswer: Map<string, string>;
  durations: Map<string, number>;
  planTurnId: string | undefined;
  rawNativeCommands: unknown;
  failure: TurnFailure;
  pendingApprovals: RemotePendingApproval[];
  pendingQuestions: RemotePendingQuestion[];
}

export interface IncrementalFoldSnapshot {
  readonly coreEvents: RemoteEvent[];
  readonly runnerScope: string;
  readonly interruptedTurns: ReadonlySet<string>;
  readonly historyIds: ReadonlySet<string>;
  readonly notices: ReadonlyMap<string, 'completed' | 'failed'>;
  readonly messageMeta: ReadonlyMap<string, MessageMeta>;
  readonly durations: ReadonlyMap<string, number>;
  readonly planTurnId: string | undefined;
  readonly rawNativeCommands: unknown;
  readonly failure: TurnFailure;
  readonly pendingApprovals: RemotePendingApproval[];
  readonly pendingQuestions: RemotePendingQuestion[];
}

const sessionFoldCaches = new Map<string, SessionFoldCache>();

function touchLru<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function isNonEmptySnapshot(core: RemoteEvent): boolean {
  const native = core.payload.event;
  return (
    native?.kind === 'history/snapshot' &&
    Array.isArray(native.raw?.params?.items) &&
    native.raw.params.items.length > 0
  );
}

function belongsToSession(native: NonNullable<RemoteEvent['payload']['event']>, hubSessionId: string): boolean {
  const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
  return !(typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId);
}

function affectsFailure(core: RemoteEvent): boolean {
  if (core.payload.type === 'host_lost') return true;
  const kind = core.payload.event?.kind;
  return kind === 'turn/started' || kind === 'turn/completed' || kind === 'error';
}

function affectsApprovals(core: RemoteEvent): boolean {
  const type = core.payload.type;
  if (type === 'ready' || type === 'host_lost') return true;
  const kind = core.payload.event?.kind;
  if (kind === 'approval_requested' || kind === 'approval_resolved' || kind === 'turn/completed') return true;
  const receipt = core.payload.receipt;
  return Boolean(
    receipt?.status === 'accepted' &&
    receipt.result?.response_sent === true &&
    typeof receipt.result.approval_id === 'string',
  );
}

function affectsQuestions(core: RemoteEvent): boolean {
  const type = core.payload.type;
  if (type === 'ready' || type === 'host_lost') return true;
  const kind = core.payload.event?.kind;
  if (kind === 'question_requested' || kind === 'question_resolved' || kind === 'turn/completed') return true;
  const receipt = core.payload.receipt;
  return Boolean(
    receipt?.status === 'accepted' &&
    receipt.result?.response_sent === true &&
    typeof receipt.result.question_id === 'string',
  );
}

function samePendingApprovals(a: readonly RemotePendingApproval[], b: readonly RemotePendingApproval[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.approvalId !== y.approvalId || x.hubSessionId !== y.hubSessionId ||
      x.hostGeneration !== y.hostGeneration || x.turnId !== y.turnId ||
      x.canApprove !== y.canApprove || x.canDecline !== y.canDecline ||
      x.toolName !== y.toolName || x.commandPreview !== y.commandPreview ||
      x.path !== y.path || x.diff !== y.diff || x.description !== y.description ||
      x.riskLevel !== y.riskLevel
    ) {
      return false;
    }
  }
  return true;
}

function samePendingQuestions(a: readonly RemotePendingQuestion[], b: readonly RemotePendingQuestion[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.questionId !== y.questionId || x.hubSessionId !== y.hubSessionId ||
      x.hostGeneration !== y.hostGeneration || x.turnId !== y.turnId ||
      x.prompt !== y.prompt || x.header !== y.header ||
      x.multiSelect !== y.multiSelect || x.options.length !== y.options.length
    ) {
      return false;
    }
    for (let j = 0; j < x.options.length; j += 1) {
      if (x.options[j]!.label !== y.options[j]!.label || x.options[j]!.description !== y.options[j]!.description) {
        return false;
      }
    }
  }
  return true;
}

function applyNativeMetadata(
  cache: Pick<
    SessionFoldCache,
    'interruptedTurns' | 'historyIds' | 'notices' | 'messageMeta' | 'lastAnswer' | 'durations' | 'planTurnId' | 'rawNativeCommands'
  >,
  native: NonNullable<RemoteEvent['payload']['event']>,
  copyInterruptedOnWrite: boolean,
): void {
  if (native.kind === 'turn/completed' || native.kind === 'history/snapshot') {
    const ids = interruptedTurnIds(native);
    if (ids.length > 0) {
      let cloned = false;
      for (const id of ids) {
        if (cache.interruptedTurns.has(id)) continue;
        if (copyInterruptedOnWrite && !cloned) {
          cache.interruptedTurns = new Set(cache.interruptedTurns);
          cloned = true;
        }
        cache.interruptedTurns.add(id);
      }
    }
  }
  const params = native.raw?.params;
  const entries = params?.items;
  const turnId = params && extractEventTurnId(params);
  if (native.kind === 'turn/plan/updated') cache.planTurnId = turnId;
  if (native.kind === 'history/snapshot' && Array.isArray(entries) && entries.length) {
    cache.historyIds.clear();
    cache.notices.clear();
    cache.messageMeta.clear();
    cache.durations.clear();
    cache.lastAnswer.clear();
    for (const entry of entries as HistoryEntry[]) {
      const { id } = entry;
      cache.historyIds.add(id);
      const timestamp = readRemoteTimestamp(entry);
      const entryTurnId = entry.turn_id || (id.startsWith('user:') ? id.slice(5) : undefined);
      if (entry.kind === 'message' && (entryTurnId || entry.phase || timestamp !== undefined)) {
        const phase = entry.phase === 'commentary' || entry.phase === 'final_answer' ? entry.phase : undefined;
        cache.messageMeta.set(id, { turnId: entryTurnId, phase, timestamp });
      }
      if (entry.role === 'system' && entry.kind === 'status') {
        cache.notices.set(id, entry.status === 'failed' ? 'failed' : 'completed');
      } else if (entry.role === 'assistant' && typeof entry.duration_ms === 'number' && entry.duration_ms >= 0) {
        cache.durations.set(id, entry.duration_ms);
      }
    }
  } else if (native.kind === 'item/started' || native.kind === 'item/completed') {
    const item = params?.item as { type?: string; id?: string; phase?: string } | undefined;
    if (item?.id && (item.type === 'userMessage' || item.type === 'agentMessage')) {
      const prevMeta = cache.messageMeta.get(item.id);
      const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : prevMeta?.phase;
      const messageTurn = turnId || prevMeta?.turnId || native.binding?.current_turn_id || undefined;
      const timestamp = readRemoteTimestamp(item) ?? readRemoteTimestamp(params) ?? readRemoteTimestamp(native) ?? prevMeta?.timestamp;
      cache.messageMeta.set(item.id, { turnId: messageTurn, phase, timestamp });
      if (messageTurn && native.kind === 'item/completed' && item.type === 'agentMessage' && phase !== 'commentary') {
        cache.lastAnswer.set(messageTurn, item.id);
      }
    }
  } else if (native.kind === 'turn/completed') {
    const turn = params?.turn as { id?: string; durationMs?: number } | undefined;
    const answer = turn?.id && cache.lastAnswer.get(turn.id);
    if (answer && typeof turn?.durationMs === 'number' && turn.durationMs >= 0) {
      cache.durations.set(answer, turn.durationMs);
    }
  }
}

function isVerifiedPrefix(
  prevEvents: ReadonlyArray<RemoteEventEnvelope>,
  prevLength: number,
  firstEvent: RemoteEventEnvelope | undefined,
  lastEvent: RemoteEventEnvelope | undefined,
  nextEvents: ReadonlyArray<RemoteEventEnvelope>,
): boolean {
  if (nextEvents.length < prevLength) return false;
  if (prevEvents.length !== prevLength) return false;
  if (prevLength === 0) return true;
  if (prevEvents[0] !== firstEvent || prevEvents[prevLength - 1] !== lastEvent) return false;
  if (nextEvents === prevEvents) return true;
  if (nextEvents[0] !== firstEvent || nextEvents[prevLength - 1] !== lastEvent) return false;
  for (let i = 1; i < prevLength - 1; i += 1) {
    if (prevEvents[i] !== nextEvents[i]) return false;
  }
  return true;
}

function toSnapshot(cache: SessionFoldCache): IncrementalFoldSnapshot {
  return {
    coreEvents: cache.coreEvents,
    runnerScope: cache.runnerScope ?? 'remote',
    interruptedTurns: cache.interruptedTurns,
    historyIds: cache.historyIds,
    notices: cache.notices,
    messageMeta: cache.messageMeta,
    durations: cache.durations,
    planTurnId: cache.planTurnId,
    rawNativeCommands: cache.rawNativeCommands,
    failure: cache.failure,
    pendingApprovals: cache.pendingApprovals,
    pendingQuestions: cache.pendingQuestions,
  };
}

export function advanceRemoteFoldState(
  events: ReadonlyArray<RemoteEventEnvelope>,
  hubSessionId: string,
  mapApproval: (raw: CoreRemotePendingApproval | Record<string, unknown>, fallbackHubId?: string) => RemotePendingApproval | null,
  mapQuestion: (raw: CoreRemotePendingQuestion | Record<string, unknown>, fallbackHubId?: string) => RemotePendingQuestion | null,
): IncrementalFoldSnapshot {
  const prev = sessionFoldCaches.get(hubSessionId);
  if (
    prev &&
    prev.monotonic &&
    isVerifiedPrefix(prev.prevEvents, prev.prevLength, prev.firstEvent, prev.lastEvent, events)
  ) {
    if (events.length === prev.prevLength) {
      prev.prevEvents = events;
      touchLru(sessionFoldCaches, hubSessionId, prev);
      return toSnapshot(prev);
    }

    const tailCore: RemoteEvent[] = [];
    const tailAll: RemoteEvent[] = [];
    let tailMaxCursor = prev.maxCoreCursor;
    let canAppend = true;
    let dirtyFailure = false;
    let dirtyApprovals = false;
    let dirtyQuestions = false;

    for (let i = prev.prevLength; i < events.length; i += 1) {
      const core = withHistoryIds(toCoreRemoteEvent(events[i]!));
      const native = core.payload.event;
      if (native) {
        if (!belongsToSession(native, hubSessionId)) continue;
        if (isNonEmptySnapshot(core)) {
          canAppend = false;
          break;
        }
        if (native.kind === 'thread/availableCommands/updated') {
          tailAll.push(core);
          continue;
        }
      }
      if (!Number.isFinite(core.cursor) || core.cursor <= tailMaxCursor) {
        canAppend = false;
        break;
      }
      tailMaxCursor = core.cursor;
      tailCore.push(core);
      tailAll.push(core);
      if (!dirtyFailure && affectsFailure(core)) dirtyFailure = true;
      if (!dirtyApprovals && affectsApprovals(core)) dirtyApprovals = true;
      if (!dirtyQuestions && affectsQuestions(core)) dirtyQuestions = true;
    }

    if (canAppend) {
      if (tailCore.length > 0) {
        const merged = mergeMonotonicEvents(prev.coreEvents, tailCore, prev.maxCoreCursor);
        prev.coreEvents = merged.nextEvents;
        prev.maxCoreCursor = merged.nextCursor;
        if (!prev.runnerScope) {
          for (const ev of tailCore) {
            if (ev.runner_id) {
              prev.runnerScope = ev.runner_id;
              break;
            }
          }
        }
      }
      for (const core of tailAll) {
        const native = core.payload.event;
        if (!native) continue;
        if (native.kind === 'thread/availableCommands/updated') {
          prev.rawNativeCommands = native.raw?.params?.commands;
          continue;
        }
        applyNativeMetadata(prev, native, true);
      }
      prev.prevEvents = events;
      prev.prevLength = events.length;
      prev.firstEvent = events[0];
      prev.lastEvent = events[events.length - 1];
      if (dirtyFailure) {
        prev.failure = latestTurnFailure(prev.coreEvents, hubSessionId);
      }
      if (dirtyApprovals) {
        const nextApprovals = extractCorePendingApprovals(prev.coreEvents, hubSessionId)
          .map((a) => mapApproval(a, hubSessionId))
          .filter((a): a is RemotePendingApproval => a !== null);
        if (!samePendingApprovals(prev.pendingApprovals, nextApprovals)) {
          prev.pendingApprovals = nextApprovals;
        }
      }
      if (dirtyQuestions) {
        const nextQuestions = extractCorePendingQuestions(prev.coreEvents, hubSessionId)
          .map((q) => mapQuestion(q, hubSessionId))
          .filter((q): q is RemotePendingQuestion => q !== null);
        if (!samePendingQuestions(prev.pendingQuestions, nextQuestions)) {
          prev.pendingQuestions = nextQuestions;
        }
      }
      touchLru(sessionFoldCaches, hubSessionId, prev);
      return toSnapshot(prev);
    }
  }

  // Full rebuild fallback (initial fold, snapshot, reset, truncation, or non-monotonic cursors).
  const rawCore: RemoteEvent[] = [];
  let monotonic = true;
  let maxCoreCursor = -Infinity;
  let runnerScope: string | undefined;
  const fresh: SessionFoldCache = {
    prevEvents: events,
    prevLength: events.length,
    firstEvent: events[0],
    lastEvent: events[events.length - 1],
    coreEvents: rawCore,
    monotonic: true,
    maxCoreCursor: -Infinity,
    runnerScope: undefined,
    interruptedTurns: new Set<string>(),
    historyIds: new Set<string>(),
    notices: new Map<string, 'completed' | 'failed'>(),
    messageMeta: new Map<string, MessageMeta>(),
    lastAnswer: new Map<string, string>(),
    durations: new Map<string, number>(),
    planTurnId: undefined,
    rawNativeCommands: undefined,
    failure: null,
    pendingApprovals: [],
    pendingQuestions: [],
  };

  for (let i = 0; i < events.length; i += 1) {
    const core = withHistoryIds(toCoreRemoteEvent(events[i]!));
    const native = core.payload.event;
    if (native) {
      if (!belongsToSession(native, hubSessionId)) continue;
      applyNativeMetadata(fresh, native, false);
      if (native.kind === 'thread/availableCommands/updated') {
        fresh.rawNativeCommands = native.raw?.params?.commands;
        continue;
      }
    }
    if (monotonic) {
      if (Number.isFinite(core.cursor) && core.cursor > maxCoreCursor) {
        maxCoreCursor = core.cursor;
      } else {
        monotonic = false;
      }
    }
    if (!runnerScope && core.runner_id) runnerScope = core.runner_id;
    rawCore.push(core);
  }

  if (monotonic && rawCore.length > 0) {
    const merged = mergeMonotonicEvents([], rawCore, -Infinity);
    fresh.coreEvents = merged.nextEvents;
    fresh.maxCoreCursor = merged.nextCursor;
  } else {
    fresh.coreEvents = rawCore;
    fresh.maxCoreCursor = maxCoreCursor;
  }
  fresh.monotonic = monotonic;
  fresh.runnerScope = runnerScope;
  fresh.failure = latestTurnFailure(fresh.coreEvents, hubSessionId);

  const nextApprovals = extractCorePendingApprovals(fresh.coreEvents, hubSessionId)
    .map((a) => mapApproval(a, hubSessionId))
    .filter((a): a is RemotePendingApproval => a !== null);
  fresh.pendingApprovals = prev && samePendingApprovals(prev.pendingApprovals, nextApprovals)
    ? prev.pendingApprovals
    : nextApprovals;

  const nextQuestions = extractCorePendingQuestions(fresh.coreEvents, hubSessionId)
    .map((q) => mapQuestion(q, hubSessionId))
    .filter((q): q is RemotePendingQuestion => q !== null);
  fresh.pendingQuestions = prev && samePendingQuestions(prev.pendingQuestions, nextQuestions)
    ? prev.pendingQuestions
    : nextQuestions;

  touchLru(sessionFoldCaches, hubSessionId, fresh);
  return toSnapshot(fresh);
}

interface ContextUsageCache {
  prevEvents: readonly RemoteEventEnvelope[];
  prevLength: number;
  firstEvent: RemoteEventEnvelope | undefined;
  lastEvent: RemoteEventEnvelope | undefined;
  candidateKey: string;
  usage: ContextUsage;
}

const contextUsageCaches = new Map<string, ContextUsageCache>();

function hasContextUsageSignal(core: RemoteEvent): boolean {
  const params = core.payload.event?.raw?.params;
  if (!params) return false;
  return (
    params.tokenUsage !== undefined ||
    params.token_usage !== undefined ||
    params.usage !== undefined ||
    params.info !== undefined ||
    params.turn !== undefined
  );
}

function sameContextUsage(a: ContextUsage, b: ContextUsage): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.used === b.used && a.window === b.window && a.source === b.source;
}

export function toCoreCandidate(candidate: RemoteDiscoveryCandidate | undefined): DiscoveryCandidate | null {
  if (!candidate) return null;
  return {
    provider_session_id: candidate.providerSessionId,
    workspace_path: candidate.workspacePath,
    title: candidate.title,
    provider: candidate.provider,
    model: candidate.model,
    total_tokens: candidate.totalTokens,
    context_used_tokens: candidate.contextUsed,
    context_window_tokens: candidate.contextWindow,
  };
}

export function resolveIncrementalContextUsage(
  cacheKey: string,
  events: readonly RemoteEventEnvelope[],
  candidate: RemoteDiscoveryCandidate | undefined,
): ContextUsage {
  const candidateKey = candidate
    ? `${candidate.providerSessionId}\0${candidate.provider ?? ''}\0${candidate.model ?? ''}\0${candidate.totalTokens ?? ''}\0${candidate.contextUsed ?? ''}\0${candidate.contextWindow ?? ''}`
    : '';
  const prev = contextUsageCaches.get(cacheKey);
  if (
    prev &&
    prev.candidateKey === candidateKey &&
    isVerifiedPrefix(prev.prevEvents, prev.prevLength, prev.firstEvent, prev.lastEvent, events)
  ) {
    if (events.length === prev.prevLength) {
      prev.prevEvents = events;
      touchLru(contextUsageCaches, cacheKey, prev);
      return prev.usage;
    }
    let tailMayUpdate = false;
    for (let i = prev.prevLength; i < events.length; i += 1) {
      const core = toCoreRemoteEvent(events[i]!);
      if (isNonEmptySnapshot(core) || hasContextUsageSignal(core)) {
        tailMayUpdate = true;
        break;
      }
    }
    if (!tailMayUpdate) {
      prev.prevEvents = events;
      prev.prevLength = events.length;
      prev.firstEvent = events[0];
      prev.lastEvent = events[events.length - 1];
      touchLru(contextUsageCaches, cacheKey, prev);
      return prev.usage;
    }
  }

  const coreEvents = events.length > 0 ? events.map(toCoreRemoteEvent) : [];
  const computed = latestContextUsage(coreEvents, toCoreCandidate(candidate));
  const usage = prev && sameContextUsage(prev.usage, computed) ? prev.usage : computed;
  touchLru(contextUsageCaches, cacheKey, {
    prevEvents: events,
    prevLength: events.length,
    firstEvent: events[0],
    lastEvent: events[events.length - 1],
    candidateKey,
    usage,
  });
  return usage;
}

/**
 * Reuses the previous `LiveTurnProgress` items array reference when `next` differs only in the
 * non-empty `text` of an `assistant` item with identical `id`, `status`, `phase`, and `turnId`.
 */
export function stabilizeLiveProgressItems<
  T extends Pick<RemoteTranscriptItem, 'id' | 'kind' | 'text' | 'status' | 'phase' | 'turnId'>,
>(prev: readonly T[] | null, next: readonly T[]): readonly T[] {
  if (!prev) return next;
  if (prev === next) return prev;
  if (prev.length !== next.length) return next;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (
      a.kind === 'assistant' &&
      b.kind === 'assistant' &&
      a.id === b.id &&
      a.status === b.status &&
      a.phase === b.phase &&
      a.turnId === b.turnId &&
      Boolean((a.text ?? '').trim()) === Boolean((b.text ?? '').trim())
    ) {
      continue;
    }
    return next;
  }
  return prev;
}

export function clearRemoteFoldLineageCache(): void {
  sessionFoldCaches.clear();
  contextUsageCaches.clear();
  clearRemoteTranscriptStabilityCache();
}
