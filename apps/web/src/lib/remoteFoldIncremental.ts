/**
 * Incremental fold cache, incremental replay-user deduplication, and zero-allocation
 * backward context-usage scanner for `@osmat/web` remote transcripts.
 * Author: Tanner
 */
import {
  conversationItems,
  extractEventTurnId,
  latestContextUsage,
  settledConversationItems,
  type ConversationItem,
  type DiscoveryCandidate,
  type RemoteCommandRecord,
  type RemoteContextUsage,
  type RemoteEvent,
} from '@xiaoran7/agenthub-remote-core/fold';
import { codexDisplayItem, isCodexInterruptContext } from './codexTranscript';
import { commandPrompt, commandsForTranscript, sameTranscriptImages } from './remoteFollowUps';
import { withHistoryIds } from './remoteHistoryIds';
import type { TurnRetries } from './remoteTurnRetry';
import type { RemoteEventEnvelope, RemoteTranscriptItem } from './agenthubRemoteFold';

const MAX_FOLD_CACHE_ENTRIES = 16;

type HistoryMetaEntry = {
  role?: string;
  kind?: string;
  id?: string;
  status?: string;
  duration_ms?: number;
  turn_id?: string;
  phase?: string;
};

type MessageMeta = Pick<RemoteTranscriptItem, 'turnId' | 'phase'>;

interface DedupeState {
  commandIds: Map<string, Set<string>>;
  commandTurns: Map<string, string>;
  originalsById: Set<string>;
  followUps: Set<string>;
  originals: Map<string, { position: number; synthetic: boolean }>;
  messages: Map<string, number>;
}

interface IncrementalFoldEntry {
  prevLength: number;
  firstEnvelope: RemoteEventEnvelope | undefined;
  lastEnvelope: RemoteEventEnvelope | undefined;
  coreEvents: RemoteEvent[];
  rawNativeCommands: unknown;
  planTurnId: string | undefined;
  messageMeta: Map<string, MessageMeta>;
  lastAnswer: Map<string, string>;
  durations: Map<string, number>;
  historyMeta: Map<string, MessageMeta>;
  historyDurations: Map<string, number>;
  notices: Map<string, 'completed' | 'failed'>;
  rawItems: ConversationItem[];
  mappedItems: RemoteTranscriptItem[];
  retries: TurnRetries;
  commands: ReadonlyArray<RemoteCommandRecord>;
  dedupedItems: RemoteTranscriptItem[];
  dedupeOutIndexByMappedIndex: number[];
  lastUserMappedIndex: number;
  lastUserText: string;
  lastUserAdjacentCount: number;
  dedupeState: DedupeState;
}

const foldCache = new Map<string, IncrementalFoldEntry>();

export function clearRemoteFoldIncrementalCache(): void {
  foldCache.clear();
}

const normalizeUserCompareText = (raw: string) => raw.trim().replace(/\s+/g, ' ');

function createDedupeState(commands: ReadonlyArray<RemoteCommandRecord>): DedupeState {
  const commandIds = new Map<string, Set<string>>();
  const commandTurns = new Map<string, string>();
  const originalsById = new Set<string>();
  const followUps = new Set<string>();
  for (const cmd of commands) {
    const action = cmd.command?.command;
    if (cmd.receipt?.status === 'accepted' &&
      (action?.action === 'connect' || (action?.action === 'send_prompt' && !('expected_turn_id' in action)))) {
      originalsById.add(cmd.command.client_cmd_id);
    }
    if (action?.action === 'send_prompt' && 'expected_turn_id' in action) {
      followUps.add(cmd.command.client_cmd_id);
    }
    if (cmd.receipt?.status === 'rejected' || cmd.receipt?.status === 'failed') continue;
    const turn = cmd.receipt?.result?.turn?.id;
    if (turn) commandTurns.set(cmd.command.client_cmd_id, turn);
    const norm = normalizeUserCompareText(commandPrompt(cmd)?.text ?? '');
    if (!norm) continue;
    const ids = commandIds.get(norm) ?? new Set<string>();
    ids.add(cmd.command.client_cmd_id);
    commandIds.set(norm, ids);
  }
  return {
    commandIds,
    commandTurns,
    originalsById,
    followUps,
    originals: new Map(),
    messages: new Map(),
  };
}

function cloneDedupeState(prev: DedupeState): DedupeState {
  const originals = new Map<string, { position: number; synthetic: boolean }>();
  for (const [k, v] of prev.originals) originals.set(k, { position: v.position, synthetic: v.synthetic });
  return {
    commandIds: prev.commandIds,
    commandTurns: prev.commandTurns,
    originalsById: prev.originalsById,
    followUps: prev.followUps,
    originals,
    messages: new Map(prev.messages),
  };
}

function resolveReplaySlot(
  state: DedupeState,
  item: RemoteTranscriptItem,
  turn: string,
  position: number,
  matches: (slot: number) => boolean,
): number {
  const key = JSON.stringify([turn, item.id]);
  const seen = state.messages.get(key);
  if (seen !== undefined) return matches(seen) ? seen : position;
  const first = state.originals.get(turn);
  const alias = `user:${turn}`;
  const synthetic = item.id === alias || item.id.endsWith(`::${alias}`) || state.originalsById.has(item.id);
  const original = !state.followUps.has(item.id);
  const slot = original && first && (synthetic || first.synthetic) && matches(first.position) ? first.position : position;
  state.messages.set(key, slot);
  if (original && !first) state.originals.set(turn, { position, synthetic });
  if (first && slot === first.position && !synthetic) first.synthetic = false;
  return slot;
}

interface DedupeResult {
  out: RemoteTranscriptItem[];
  outIndexByMapped: number[];
  lastUserMappedIndex: number;
  lastUserText: string;
  lastUserAdjacentCount: number;
  state: DedupeState;
}

function runDedupeFrom(
  items: ReadonlyArray<RemoteTranscriptItem>,
  startIndex: number,
  out: RemoteTranscriptItem[],
  outIndexByMapped: number[],
  state: DedupeState,
  initialPrevText: string,
  initialAdjacentCount: number,
  initialLastUserIndex: number,
  initialLastUserText: string,
  initialLastUserAdjacentCount: number,
): DedupeResult {
  let previousText = initialPrevText;
  let adjacentCount = initialAdjacentCount;
  let lastUserMappedIndex = initialLastUserIndex;
  let lastUserText = initialLastUserText;
  let lastUserAdjacentCount = initialLastUserAdjacentCount;

  for (let i = startIndex; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== 'user') {
      out.push(item);
      previousText = '';
      outIndexByMapped.push(out.length);
      continue;
    }
    lastUserMappedIndex = i;
    if (!item.images?.length && isCodexInterruptContext(item.text)) {
      lastUserText = previousText;
      lastUserAdjacentCount = adjacentCount;
      outIndexByMapped.push(out.length);
      continue;
    }
    const display = codexDisplayItem(item);
    const text = normalizeUserCompareText(display.text);
    const turnId = item.turnId || state.commandTurns.get(item.id);
    const matches = (slot: number) => {
      const prior = out[slot];
      if (prior?.kind !== 'user') return false;
      const previous = codexDisplayItem(prior);
      if (normalizeUserCompareText(previous.text) !== text) return false;
      if (previous.imageNames && display.imageNames && JSON.stringify(previous.imageNames) !== JSON.stringify(display.imageNames)) return false;
      return !prior.images?.length || !item.images?.length || sameTranscriptImages(prior.images, item.images) ||
        Boolean(turnId && turnId === prior.turnId && (state.commandTurns.has(prior.id) || state.commandTurns.has(item.id)));
    };
    const adjacent = (!turnId || !out.at(-1)?.turnId) && text && text === previousText &&
      adjacentCount >= (state.commandIds.get(text)?.size ?? 1) && matches(out.length - 1);
    const position = adjacent ? out.length - 1 : out.length;
    const slot = turnId ? resolveReplaySlot(state, item, turnId, position, matches) : position;
    const prior = out[slot];
    if (prior) {
      out[slot] = {
        ...prior,
        turnId: prior.turnId || turnId,
        images: (prior.images?.length ?? 0) >= (item.images?.length ?? 0) ? prior.images : item.images,
      };
      lastUserText = previousText;
      lastUserAdjacentCount = adjacentCount;
      outIndexByMapped.push(out.length);
      continue;
    }
    out.push(turnId && !item.turnId ? { ...item, turnId } : item);
    adjacentCount = previousText === text ? adjacentCount + 1 : 1;
    previousText = text;
    lastUserText = previousText;
    lastUserAdjacentCount = adjacentCount;
    outIndexByMapped.push(out.length);
  }
  return { out, outIndexByMapped, lastUserMappedIndex, lastUserText, lastUserAdjacentCount, state };
}

export function dedupeAdjacentReplayUserItems(
  items: ReadonlyArray<RemoteTranscriptItem>,
  commands: ReadonlyArray<RemoteCommandRecord> = [],
): RemoteTranscriptItem[] {
  const state = createDedupeState(commands);
  return runDedupeFrom(items, 0, [], [0], state, '', 0, -1, '', 0).out;
}

function mapCoreConversationItem(item: ConversationItem): RemoteTranscriptItem {
  const isDiffCommand =
    item.kind === 'tool' &&
    typeof item.command === 'string' &&
    (item.command.startsWith('--- ') || item.command.startsWith('@@'));
  return {
    ...item,
    ...(isDiffCommand ? { diff: item.command } : {}),
  };
}

function mapRawItem(
  item: ConversationItem,
  notices: ReadonlyMap<string, 'completed' | 'failed'>,
  historyMeta: ReadonlyMap<string, MessageMeta>,
  messageMeta: ReadonlyMap<string, MessageMeta>,
  historyDurations: ReadonlyMap<string, number>,
  durations: ReadonlyMap<string, number>,
  retries: TurnRetries,
): RemoteTranscriptItem {
  if (notices.has(item.id)) {
    return { id: item.id, kind: 'system', status: notices.get(item.id), text: item.text };
  }
  const mapped = mapCoreConversationItem(item);
  const meta = historyMeta.get(item.id) ?? messageMeta.get(item.id);
  if (meta?.turnId) mapped.turnId = meta.turnId;
  if (meta?.phase) mapped.phase = meta.phase;
  const duration = historyDurations.get(item.id) ?? durations.get(item.id);
  if (duration !== undefined) {
    mapped.durationMs = Math.max(0, duration - (mapped.turnId && retries.get(mapped.turnId)?.pausedMs || 0));
  }
  return mapped;
}

function resolveRunnerScope(
  events: ReadonlyArray<RemoteEventEnvelope>,
  hubSessionId: string,
  toCore: (env: RemoteEventEnvelope) => RemoteEvent,
): string {
  for (let i = 0; i < events.length; i += 1) {
    const env = events[i]!;
    if (!env.runner_id) continue;
    const core = toCore(env);
    const native = core.payload.event;
    if (native) {
      const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
      if (typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId) continue;
      if (native.kind === 'thread/availableCommands/updated') continue;
    }
    return env.runner_id;
  }
  return 'remote';
}

function sliceHasHistorySnapshot(
  events: ReadonlyArray<RemoteEventEnvelope>,
  startIndex: number,
  hubSessionId: string,
  toCore: (env: RemoteEventEnvelope) => RemoteEvent,
): boolean {
  for (let i = startIndex; i < events.length; i += 1) {
    const native = toCore(events[i]!).payload.event;
    if (!native || native.kind !== 'history/snapshot') continue;
    const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
    if (typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId) continue;
    const entries = native.raw?.params?.items;
    if (Array.isArray(entries) && entries.length > 0) return true;
  }
  return false;
}

function applyHistoryEntries(
  history: ReadonlyArray<HistoryMetaEntry>,
  scope: string,
  historyMeta: Map<string, MessageMeta>,
  historyDurations: Map<string, number>,
  notices: Map<string, 'completed' | 'failed'>,
): void {
  historyMeta.clear();
  historyDurations.clear();
  notices.clear();
  for (let index = 0; index < history.length; index += 1) {
    const entry = history[index]!;
    const id = scope + (entry.id || `history-${index}`);
    if (entry.kind === 'message' && (entry.turn_id || entry.phase || entry.id?.startsWith('user:'))) {
      const phase = entry.phase === 'commentary' || entry.phase === 'final_answer' ? entry.phase : undefined;
      historyMeta.set(id, {
        turnId: entry.turn_id || (entry.id?.startsWith('user:') ? entry.id.slice(5) : undefined),
        phase,
      });
    }
    if (entry.role === 'system' && entry.kind === 'status') {
      notices.set(id, entry.status === 'failed' ? 'failed' : 'completed');
    } else if (entry.role === 'assistant' && typeof entry.duration_ms === 'number' && entry.duration_ms >= 0) {
      historyDurations.set(id, entry.duration_ms);
    }
  }
}

function saveCacheEntry(scope: string, entry: IncrementalFoldEntry): void {
  foldCache.delete(scope);
  foldCache.set(scope, entry);
  while (foldCache.size > MAX_FOLD_CACHE_ENTRIES) {
    const oldest = foldCache.keys().next().value;
    if (oldest === undefined) break;
    foldCache.delete(oldest);
  }
}

export interface IncrementalFoldOutput {
  scope: string;
  coreEvents: RemoteEvent[];
  items: RemoteTranscriptItem[];
  planTurnId: string | undefined;
  rawNativeCommands: unknown;
}

export function foldRemoteEventsIncremental(
  events: ReadonlyArray<RemoteEventEnvelope>,
  hubSessionId: string,
  commands: ReadonlyArray<RemoteCommandRecord>,
  activeTurnId: string | null,
  retries: TurnRetries,
  toCore: (env: RemoteEventEnvelope) => RemoteEvent,
): IncrementalFoldOutput {
  const runnerScope = resolveRunnerScope(events, hubSessionId, toCore);
  const scope = `${runnerScope}::${hubSessionId}`;
  const cached = foldCache.get(scope);

  const canExtend =
    cached !== undefined &&
    cached.prevLength > 0 &&
    events.length >= cached.prevLength &&
    events[0] === cached.firstEnvelope &&
    events[cached.prevLength - 1] === cached.lastEnvelope &&
    !sliceHasHistorySnapshot(events, cached.prevLength, hubSessionId, toCore);

  let coreEvents: RemoteEvent[];
  let rawNativeCommands: unknown;
  let planTurnId: string | undefined;
  let messageMeta: Map<string, MessageMeta>;
  let lastAnswer: Map<string, string>;
  let durations: Map<string, number>;
  let historyMeta: Map<string, MessageMeta>;
  let historyDurations: Map<string, number>;
  let notices: Map<string, 'completed' | 'failed'>;
  const dirtyMetaIds = new Set<string>();

  if (canExtend) {
    rawNativeCommands = cached.rawNativeCommands;
    planTurnId = cached.planTurnId;
    messageMeta = cached.messageMeta;
    lastAnswer = cached.lastAnswer;
    durations = cached.durations;
    historyMeta = cached.historyMeta;
    historyDurations = cached.historyDurations;
    notices = cached.notices;

    const appendedCore: RemoteEvent[] = [];
    for (let i = cached.prevLength; i < events.length; i += 1) {
      const core = withHistoryIds(toCore(events[i]!));
      const native = core.payload.event;
      if (native) {
        const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
        if (typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId) continue;
        const params = native.raw?.params;
        const turnId = params && extractEventTurnId(params);
        if (native.kind === 'turn/plan/updated') planTurnId = turnId;
        if (native.kind === 'item/started' || native.kind === 'item/completed') {
          const item = params?.item as { type?: string; id?: string; phase?: string } | undefined;
          if (item?.id && (item.type === 'userMessage' || item.type === 'agentMessage')) {
            const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : messageMeta.get(item.id)?.phase;
            const messageTurn = turnId || messageMeta.get(item.id)?.turnId || native.binding?.current_turn_id || undefined;
            messageMeta.set(item.id, { turnId: messageTurn, phase });
            dirtyMetaIds.add(item.id);
            if (messageTurn && native.kind === 'item/completed' && item.type === 'agentMessage' && phase !== 'commentary') {
              lastAnswer.set(messageTurn, item.id);
            }
          }
        } else if (native.kind === 'turn/completed') {
          const turn = params?.turn as { id?: string; durationMs?: number } | undefined;
          const answer = turn?.id && lastAnswer.get(turn.id);
          if (answer && typeof turn?.durationMs === 'number' && turn.durationMs >= 0) {
            durations.set(answer, turn.durationMs);
            dirtyMetaIds.add(answer);
          }
        }
        if (native.kind === 'thread/availableCommands/updated') {
          rawNativeCommands = native.raw?.params?.commands;
          continue;
        }
      }
      appendedCore.push(core);
    }
    // Never mutate cached.coreEvents in place so remote-core's cached previous.events.length stays accurate.
    coreEvents = appendedCore.length > 0 ? cached.coreEvents.concat(appendedCore) : cached.coreEvents;
  } else {
    coreEvents = [];
    rawNativeCommands = undefined;
    planTurnId = undefined;
    messageMeta = new Map();
    lastAnswer = new Map();
    durations = new Map();
    historyMeta = new Map();
    historyDurations = new Map();
    notices = new Map();
    let history: HistoryMetaEntry[] = [];

    for (let i = 0; i < events.length; i += 1) {
      const core = withHistoryIds(toCore(events[i]!));
      const native = core.payload.event;
      if (native) {
        const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
        if (typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId) continue;
        const params = native.raw?.params;
        const entries = params?.items;
        const turnId = params && extractEventTurnId(params);
        if (native.kind === 'turn/plan/updated') planTurnId = turnId;
        if (native.kind === 'history/snapshot' && Array.isArray(entries) && entries.length) {
          history = entries as HistoryMetaEntry[];
          messageMeta.clear();
          durations.clear();
          lastAnswer.clear();
        } else if (native.kind === 'item/started' || native.kind === 'item/completed') {
          const item = params?.item as { type?: string; id?: string; phase?: string } | undefined;
          if (item?.id && (item.type === 'userMessage' || item.type === 'agentMessage')) {
            const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : messageMeta.get(item.id)?.phase;
            const messageTurn = turnId || messageMeta.get(item.id)?.turnId || native.binding?.current_turn_id || undefined;
            messageMeta.set(item.id, { turnId: messageTurn, phase });
            if (messageTurn && native.kind === 'item/completed' && item.type === 'agentMessage' && phase !== 'commentary') {
              lastAnswer.set(messageTurn, item.id);
            }
          }
        } else if (native.kind === 'turn/completed') {
          const turn = params?.turn as { id?: string; durationMs?: number } | undefined;
          const answer = turn?.id && lastAnswer.get(turn.id);
          if (answer && typeof turn?.durationMs === 'number' && turn.durationMs >= 0) {
            durations.set(answer, turn.durationMs);
          }
        }
        if (native.kind === 'thread/availableCommands/updated') {
          rawNativeCommands = native.raw?.params?.commands;
          continue;
        }
      }
      coreEvents.push(core);
    }
    if (history.length > 0) {
      applyHistoryEntries(history, scope, historyMeta, historyDurations, notices);
    }
  }

  const transcriptCommands = commandsForTranscript(coreEvents, commands);
  const foldedItems = conversationItems(coreEvents, transcriptCommands, scope, activeTurnId);
  const needsSettledFilter = transcriptCommands.some((cmd) => {
    const action = cmd.command?.command;
    if (action?.action !== 'send_prompt' && !(action?.action === 'connect' && action.initial_prompt)) return false;
    if (cmd.receipt === null) return true;
    return cmd.receipt?.status === 'accepted' && activeTurnId !== null && cmd.receipt.result?.turn?.id === activeTurnId;
  });
  const rawItems = needsSettledFilter
    ? settledConversationItems(foldedItems, coreEvents, transcriptCommands, activeTurnId)
    : foldedItems;

  const mappedItems: RemoteTranscriptItem[] = new Array(rawItems.length);
  let firstDirtyIndex = rawItems.length;
  const retriesChanged = canExtend && retries !== cached.retries;

  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i]!;
    let reused: RemoteTranscriptItem | undefined;
    if (canExtend && i < cached.rawItems.length && raw === cached.rawItems[i] && !dirtyMetaIds.has(raw.id)) {
      const prevMapped = cached.mappedItems[i]!;
      if (!retriesChanged || prevMapped.durationMs === undefined || !prevMapped.turnId ||
          (retries.get(prevMapped.turnId)?.pausedMs || 0) === (cached.retries.get(prevMapped.turnId)?.pausedMs || 0)) {
        reused = prevMapped;
      }
    }
    if (reused !== undefined) {
      mappedItems[i] = reused;
    } else {
      mappedItems[i] = mapRawItem(raw, notices, historyMeta, messageMeta, historyDurations, durations, retries);
      if (firstDirtyIndex === rawItems.length) firstDirtyIndex = i;
    }
  }
  if (canExtend && rawItems.length < cached.mappedItems.length && firstDirtyIndex > rawItems.length) {
    firstDirtyIndex = rawItems.length;
  }

  const sameCommands =
    canExtend &&
    (commands === cached.commands || (commands.length === 0 && cached.commands.length === 0));

  let dedupeResult: DedupeResult;
  if (sameCommands && firstDirtyIndex === mappedItems.length && mappedItems.length === cached.mappedItems.length) {
    dedupeResult = {
      out: cached.dedupedItems,
      outIndexByMapped: cached.dedupeOutIndexByMappedIndex,
      lastUserMappedIndex: cached.lastUserMappedIndex,
      lastUserText: cached.lastUserText,
      lastUserAdjacentCount: cached.lastUserAdjacentCount,
      state: cached.dedupeState,
    };
  } else if (sameCommands && cached.lastUserMappedIndex < firstDirtyIndex) {
    const outLen = cached.dedupeOutIndexByMappedIndex[firstDirtyIndex] ?? cached.dedupedItems.length;
    const out = cached.dedupedItems.slice(0, outLen);
    const outIndexByMapped = cached.dedupeOutIndexByMappedIndex.slice(0, firstDirtyIndex + 1);
    let hasDirtyUser = false;
    for (let i = firstDirtyIndex; i < mappedItems.length; i += 1) {
      if (mappedItems[i]!.kind === 'user') {
        hasDirtyUser = true;
        break;
      }
    }
    if (!hasDirtyUser) {
      for (let i = firstDirtyIndex; i < mappedItems.length; i += 1) {
        out.push(mappedItems[i]!);
        outIndexByMapped.push(out.length);
      }
      dedupeResult = {
        out,
        outIndexByMapped,
        lastUserMappedIndex: cached.lastUserMappedIndex,
        lastUserText: cached.lastUserText,
        lastUserAdjacentCount: cached.lastUserAdjacentCount,
        state: cached.dedupeState,
      };
    } else {
      const prevAtBoundary = cached.lastUserMappedIndex >= 0 && firstDirtyIndex === cached.lastUserMappedIndex + 1;
      const clonedState = cloneDedupeState(cached.dedupeState);
      dedupeResult = runDedupeFrom(
        mappedItems,
        firstDirtyIndex,
        out,
        outIndexByMapped,
        clonedState,
        prevAtBoundary ? cached.lastUserText : '',
        prevAtBoundary ? cached.lastUserAdjacentCount : 0,
        cached.lastUserMappedIndex,
        cached.lastUserText,
        cached.lastUserAdjacentCount,
      );
    }
  } else {
    const state = createDedupeState(commands);
    dedupeResult = runDedupeFrom(mappedItems, 0, [], [0], state, '', 0, -1, '', 0);
  }

  saveCacheEntry(scope, {
    prevLength: events.length,
    firstEnvelope: events[0],
    lastEnvelope: events.length > 0 ? events[events.length - 1] : undefined,
    coreEvents,
    rawNativeCommands,
    planTurnId,
    messageMeta,
    lastAnswer,
    durations,
    historyMeta,
    historyDurations,
    notices,
    rawItems,
    mappedItems,
    retries,
    commands,
    dedupedItems: dedupeResult.out,
    dedupeOutIndexByMappedIndex: dedupeResult.outIndexByMapped,
    lastUserMappedIndex: dedupeResult.lastUserMappedIndex,
    lastUserText: dedupeResult.lastUserText,
    lastUserAdjacentCount: dedupeResult.lastUserAdjacentCount,
    dedupeState: dedupeResult.state,
  });

  return {
    scope,
    coreEvents,
    // Always return a shallow copy so caller unshift/push mutations never corrupt cached.dedupedItems.
    items: dedupeResult.out.slice(),
    planTurnId,
    rawNativeCommands,
  };
}

const isPositiveNumber = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

function hasEventTokenUsage(env: RemoteEventEnvelope | undefined): boolean {
  const rawEvent = env?.payload?.event as { raw?: { params?: Record<string, unknown> } } | undefined;
  const params = rawEvent?.raw?.params;
  if (!params) return false;
  const usage = (params.tokenUsage ?? params.token_usage ?? params.usage) as Record<string, unknown> | undefined;
  const info = (params.info ?? params.turn) as Record<string, unknown> | undefined;
  const last = (
    usage?.last ??
    usage?.last_token_usage ??
    info?.last_token_usage ??
    info?.usage
  ) as Record<string, unknown> | undefined;
  const values = last ?? usage;
  return (
    isPositiveNumber(values?.used) ||
    isPositiveNumber(usage?.used) ||
    isPositiveNumber(values?.context_used_tokens) ||
    isPositiveNumber(values?.contextUsedTokens) ||
    isPositiveNumber(values?.input_tokens) ||
    isPositiveNumber(values?.inputTokens) ||
    isPositiveNumber(values?.total_tokens) ||
    isPositiveNumber(values?.totalTokens)
  );
}

const EMPTY_CORE_EVENTS: RemoteEvent[] = [];
const SINGLE_CORE_EVENT: RemoteEvent[] = [];

export function latestContextUsageFromEnvelopes(
  events: ReadonlyArray<RemoteEventEnvelope>,
  candidate: DiscoveryCandidate | null | undefined,
  toCore: (env: RemoteEventEnvelope) => RemoteEvent,
): RemoteContextUsage | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const env = events[i]!;
    if (!hasEventTokenUsage(env)) continue;
    SINGLE_CORE_EVENT[0] = toCore(env);
    try {
      return latestContextUsage(SINGLE_CORE_EVENT, candidate);
    } finally {
      SINGLE_CORE_EVENT.length = 0;
    }
  }
  return latestContextUsage(EMPTY_CORE_EVENTS, candidate);
}
