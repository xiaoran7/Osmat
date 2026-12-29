import { extractEventTurnId } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent, type RemoteEventEnvelope } from '../lib/agenthubRemoteFold';
import { isCodexInterruptContext } from '../lib/codexTranscript';
import { terminalFailure } from '../lib/remoteTurnRetry';
import { sameEventValue, toolIdentityMatches } from './agentHubEventCompare';

export type HistoryItem = {
  id?: string;
  turn_id?: string;
  phase?: string;
  text?: string;
  role?: string;
  kind?: string;
  output?: string;
  label?: string;
  title?: string;
  command?: string;
  name?: string;
  tool?: string;
  toolName?: string;
  input?: unknown;
  arguments?: unknown;
  path?: string;
  status?: string;
};

export function extractSnapshotItemsArray(env: RemoteEventEnvelope | undefined): HistoryItem[] | null {
  if (!env?.payload || typeof env.payload !== 'object') return null;
  const ev = (env.payload as { event?: Record<string, unknown> }).event;
  if (!ev || ev.kind !== 'history/snapshot') return null;
  const raw = ev.raw && typeof ev.raw === 'object' ? (ev.raw as Record<string, unknown>) : null;
  const params = raw?.params && typeof raw.params === 'object' ? (raw.params as Record<string, unknown>) : null;
  if (Array.isArray(params?.items)) return params.items;
  if (Array.isArray(ev.items)) return ev.items;
  return null;
}

export function hasLoadedSnapshot(events: readonly RemoteEventEnvelope[]): boolean {
  const items = extractSnapshotItemsArray(events.findLast(event => extractSnapshotItemsArray(event)));
  return Boolean(items?.some(hasMessageBody));
}

export function hasTranscriptContent(events: readonly RemoteEventEnvelope[]): boolean {
  return events.some(event => {
    const native = event.payload.event as { kind?: string; raw?: { params?: Record<string, unknown> } } | undefined;
    if (native?.kind === 'history/snapshot') return Boolean(extractSnapshotItemsArray(event)?.some(hasMessageBody));
    if (native?.kind === 'turn/failed' || terminalFailure(event)) return true;
    const params = native?.raw?.params;
    return Boolean(native?.kind?.startsWith('item/') &&
      (hasMessageBody(params?.item) || (typeof params?.delta === 'string' && params.delta.trim())));
  });
}

const TOOL_ITEM_TYPES = new Set([
  'commandExecution', 'fileChange', 'fileChangeStart',
  'toolCall', 'functionCall', 'mcpToolCall', 'customToolCall',
]);

export function isToolItemPayload(value: Record<string, unknown>): boolean {
  return value.kind === 'tool' || (typeof value.type === 'string' && TOOL_ITEM_TYPES.has(value.type));
}

function extractCompletedMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text;
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function hasMessageBody(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (Array.isArray(item.images) && item.images.length) return true;
  const text = extractCompletedMessageText(item);
  if ((item.role === 'user' || item.type === 'userMessage') && isCodexInterruptContext(text)) return false;
  return isToolItemPayload(item) || Boolean(
    text.trim() ||
    (Array.isArray(item.content) && item.content.length),
  );
}

export function finalAnswerTurn(events: readonly RemoteEventEnvelope[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const native = toCoreRemoteEvent(events[i]!).payload.event;
    if (native?.kind === 'history/snapshot') {
      const tail = extractSnapshotItemsArray(events[i])?.at(-1);
      return tail?.phase === 'final_answer' ? tail.turn_id : undefined;
    }
    if (native?.kind === 'item/completed') {
      const params = native.raw?.params;
      const item = params?.item as { phase?: string } | undefined;
      return params && item?.phase === 'final_answer' ? extractEventTurnId(params) : undefined;
    }
    if (native?.kind === 'turn/started' || native?.kind === 'item/started') break;
  }
}

function isMessageItem(item: HistoryItem | undefined): boolean {
  return Boolean(item && item.kind !== 'tool' && (item.role === 'assistant' || item.role === 'user' || !item.role));
}

function latestFinalAnswerForTurn(
  events: readonly RemoteEventEnvelope[],
  snapshotItems: HistoryItem[] | null,
  turn: string,
): { text?: string } | undefined {
  const startIndex = snapshotItems ? events.findLastIndex(event => extractSnapshotItemsArray(event)) + 1 : 0;
  for (let i = events.length - 1; i >= startIndex; i--) {
    const native = toCoreRemoteEvent(events[i]!).payload.event;
    if (native?.kind !== 'item/completed') continue;
    const params = native.raw?.params;
    const item = params?.item as { phase?: string; text?: string } | undefined;
    if (params && item?.phase === 'final_answer' && extractEventTurnId(params) === turn) {
      return { text: typeof item.text === 'string' ? item.text : undefined };
    }
  }
  const match = snapshotItems?.findLast(item => item?.turn_id === turn && item.phase === 'final_answer');
  return match ? { text: match.text } : undefined;
}

function collectEventMarkers(events: readonly RemoteEventEnvelope[], before: HistoryItem[] | null) {
  const knownTurns = new Set<string>();
  const knownMessageIds = new Set<string>();
  const trailingTurns: string[] = [];
  const trailingMessageIds: string[] = [];
  let latestTurn: string | undefined;
  let latestMessageId: string | undefined;

  if (before) {
    for (const item of before) {
      if (item?.turn_id) {
        knownTurns.add(item.turn_id);
        latestTurn = item.turn_id;
      } else if (item?.role === 'user') {
        latestTurn = undefined;
      }
      if (isMessageItem(item)) {
        if (typeof item.id === 'string' && item.id) {
          knownMessageIds.add(item.id);
          latestMessageId = item.id;
        } else {
          latestMessageId = undefined;
        }
      }
    }
  }

  const startIndex = before ? events.findLastIndex(event => extractSnapshotItemsArray(event)) + 1 : 0;
  for (let i = startIndex; i < events.length; i++) {
    const native = toCoreRemoteEvent(events[i]!).payload.event;
    if (native?.kind !== 'item/completed') continue;
    const params = native.raw?.params;
    const item = params?.item as { id?: string; type?: string } | undefined;
    if (!params || !item || (item.type !== 'agentMessage' && item.type !== 'userMessage')) continue;
    const turn = extractEventTurnId(params);
    if (turn) {
      knownTurns.add(turn);
      trailingTurns.push(turn);
      latestTurn = turn;
    } else if (item.type === 'userMessage') {
      latestTurn = undefined;
    }
    if (typeof item.id === 'string' && item.id) {
      knownMessageIds.add(item.id);
      trailingMessageIds.push(item.id);
      latestMessageId = item.id;
    } else {
      latestMessageId = undefined;
    }
  }

  return { knownTurns, knownMessageIds, trailingTurns, trailingMessageIds, latestTurn, latestMessageId };
}

export function shouldRejectRegressiveBackgroundSnapshot(
  prev: readonly RemoteEventEnvelope[], next: readonly RemoteEventEnvelope[], _direct = false,
): boolean {
  if (!prev.length || prev === next) return false;
  if (!hasTranscriptContent(next)) return hasTranscriptContent(prev);
  const before = extractSnapshotItemsArray(prev.findLast(event => extractSnapshotItemsArray(event)));
  const snapshot = next.findLast(event => extractSnapshotItemsArray(event));
  if (!snapshot) return Boolean(before?.some(hasMessageBody));
  if (prev.includes(snapshot)) return false;
  const after = extractSnapshotItemsArray(snapshot)!;

  const prevMarkers = collectEventMarkers(prev, before);
  const nextMarkers = collectEventMarkers(next, after);

  // Codex same-turn final_answer regression guard (compaction can leave an earlier final_answer in the same turn).
  const turn = finalAnswerTurn(prev);
  const nextFinalTurn = finalAnswerTurn(next);
  const nextTailTurn = nextMarkers.latestTurn;
  if (turn && nextTailTurn && nextTailTurn !== turn && prevMarkers.knownTurns.has(nextTailTurn)) return true;
  if (turn && nextTailTurn === turn) {
    const last = before?.at(-1);
    const answer = latestFinalAnswerForTurn(next, after, turn);
    if (!answer && nextFinalTurn !== turn) return true;
    if (answer && last?.phase === 'final_answer' && last.text !== answer.text &&
        before?.some(item => item?.turn_id === turn && item.phase === 'final_answer' && item.text === answer.text)) return true;
  }

  // Provider-agnostic turn & message ID regression guard for Codex, Claude, ACP, and Osmat
  // across both gateway (direct === false) and direct (direct === true) connections.
  if (prevMarkers.latestTurn && nextMarkers.latestTurn &&
      nextMarkers.latestTurn !== prevMarkers.latestTurn && prevMarkers.knownTurns.has(nextMarkers.latestTurn)) {
    return true;
  }
  if (prevMarkers.latestMessageId && nextMarkers.latestMessageId &&
      nextMarkers.latestMessageId !== prevMarkers.latestMessageId && prevMarkers.knownMessageIds.has(nextMarkers.latestMessageId)) {
    return true;
  }

  // Shorter-prefix snapshot guard for both gateway and direct connections.
  if (!before || after.length >= before.length) return false;
  if (nextMarkers.trailingTurns.some(t => !before.some(item => item?.turn_id === t)) ||
      nextMarkers.trailingMessageIds.some(id => !before.some(item => isMessageItem(item) && item.id === id))) {
    return false;
  }
  return after.every((item, index) => sameEventValue(item, before[index]));
}

function isCompletedMessageItem(item: Record<string, unknown> | undefined): boolean {
  return Boolean(item && (item.type === 'agentMessage' || item.type === 'userMessage'));
}

function extractFrameItemId(params: Record<string, unknown> | undefined): string | undefined {
  if (!params) return undefined;
  const item = params.item as Record<string, unknown> | undefined;
  if (typeof item?.id === 'string' && item.id) return item.id;
  if (typeof params.itemId === 'string' && params.itemId) return params.itemId;
  if (typeof params.item_id === 'string' && params.item_id) return params.item_id;
  return undefined;
}

function matchesEntryIdForTurn(
  entry: HistoryItem,
  itemId: string,
  turnId: string | undefined,
): boolean {
  if (entry.id !== itemId) return false;
  return !(turnId && entry.turn_id) || entry.turn_id === turnId;
}

function scopedItemKey(itemId: string, turnId: string | undefined): string {
  return turnId ? `${turnId}\0${itemId}` : itemId;
}

function extractFrameTurnId(
  event: ReturnType<typeof toCoreRemoteEvent>['payload']['event'],
  currentTurnId?: string,
): string | undefined {
  const params = event?.raw?.params;
  const fromParams = params ? extractEventTurnId(params) : undefined;
  if (fromParams) return fromParams;
  const fromBinding = event?.binding?.current_turn_id;
  if (typeof fromBinding === 'string' && fromBinding.length > 0) return fromBinding;
  return currentTurnId;
}

type StreamFrameCategory = 'assistant' | 'user' | 'tool' | 'other';

function streamFrameCategory(
  event: ReturnType<typeof toCoreRemoteEvent>['payload']['event'],
): StreamFrameCategory {
  const kind = event?.kind;
  if (!kind) return 'other';
  if (kind.startsWith('item/agentMessage/') || kind.startsWith('item/reasoning/')) return 'assistant';
  if (kind.startsWith('item/userMessage/')) return 'user';
  if (kind === 'item/started') {
    const item = event.raw?.params?.item as Record<string, unknown> | undefined;
    if (item?.type === 'agentMessage') return 'assistant';
    if (item?.type === 'userMessage') return 'user';
    if (item && isToolItemPayload(item)) return 'tool';
    return 'other';
  }
  if (kind.startsWith('item/') && kind !== 'item/completed') return 'tool';
  return 'other';
}

interface ConfirmedCompletedRecord {
  index: number;
  category: 'assistant' | 'user' | 'tool';
  turn: string | undefined;
}

interface ConfirmedEventAnalysis {
  confirmedCompletedIndices: Set<number>;
  confirmedIndexByItemId: Map<string, number>;
  turnByIndex: Array<string | undefined>;
  confirmedCompleted: ConfirmedCompletedRecord[];
}

// Legacy snapshots may omit message/tool IDs. Match only within the same turn,
// never override explicitly differing non-empty tool IDs, and claim snapshot tool
// entries 1-to-1 so repeated same-turn calls are not collapsed into one entry.
function analyzeConfirmedEvents(
  events: RemoteEventEnvelope[],
  items: HistoryItem[],
  before?: HistoryItem[] | null,
): ConfirmedEventAnalysis {
  const claimedToolIndices = new Set<number>();
  if (before?.length) {
    for (const prevEntry of before) {
      if (prevEntry.kind !== 'tool' || prevEntry.status === 'running') continue;
      if (prevEntry.id) {
        const byId = items.findIndex((entry, idx) =>
          !claimedToolIndices.has(idx) &&
          entry.kind === 'tool' &&
          entry.status !== 'running' &&
          matchesEntryIdForTurn(entry, prevEntry.id!, prevEntry.turn_id),
        );
        if (byId >= 0) {
          claimedToolIndices.add(byId);
          continue;
        }
      }
      if (!prevEntry.turn_id) continue;
      const bySig = items.findIndex((entry, idx) =>
        !claimedToolIndices.has(idx) &&
        entry.kind === 'tool' &&
        entry.status !== 'running' &&
        (!prevEntry.id || !entry.id) &&
        entry.turn_id === prevEntry.turn_id &&
        toolIdentityMatches(prevEntry as Record<string, unknown>, entry),
      );
      if (bySig >= 0) claimedToolIndices.add(bySig);
    }
  }

  const confirmedCompletedIndices = new Set<number>();
  const confirmedIndexByItemId = new Map<string, number>();
  const turnByIndex: Array<string | undefined> = new Array(events.length);
  const confirmedCompleted: ConfirmedCompletedRecord[] = [];
  let currentTurnId: string | undefined;
  const markConfirmed = (
    index: number,
    itemId: string | undefined,
    turn: string | undefined,
    category: 'assistant' | 'user' | 'tool',
  ) => {
    confirmedCompletedIndices.add(index);
    if (itemId) confirmedIndexByItemId.set(scopedItemKey(itemId, turn), index);
    confirmedCompleted.push({ index, category, turn });
  };

  for (let i = 0; i < events.length; i++) {
    const event = toCoreRemoteEvent(events[i]!).payload.event;
    if (event?.kind === 'turn/started') {
      currentTurnId = extractFrameTurnId(event);
      turnByIndex[i] = currentTurnId;
      continue;
    }
    if (event?.kind === 'turn/completed' || event?.kind === 'turn/failed') {
      turnByIndex[i] = extractFrameTurnId(event, currentTurnId);
      currentTurnId = undefined;
      continue;
    }
    const turn = extractFrameTurnId(event, currentTurnId);
    turnByIndex[i] = turn;
    if (event?.kind !== 'item/completed') continue;
    const params = event.raw?.params;
    const item = params?.item as Record<string, unknown> | undefined;
    if (!params || !item) continue;
    const itemId = extractFrameItemId(params);
    if (isCompletedMessageItem(item)) {
      const role = item.type === 'agentMessage' ? 'assistant' : 'user';
      const text = extractCompletedMessageText(item);
      const matched = items.some(entry => (itemId && matchesEntryIdForTurn(entry, itemId, turn)) ||
        (turn && entry.turn_id === turn && entry.role === role && text && entry.text === text));
      if (matched) markConfirmed(i, itemId, turn, role);
      continue;
    }
    if (!isToolItemPayload(item)) continue;
    if (itemId) {
      const byId = items.findIndex(entry =>
        entry.kind === 'tool' && entry.status !== 'running' && matchesEntryIdForTurn(entry, itemId, turn),
      );
      if (byId >= 0) {
        claimedToolIndices.add(byId);
        markConfirmed(i, itemId, turn, 'tool');
        continue;
      }
    }
    if (!turn) continue;
    const byFallback = items.findIndex((entry, idx) =>
      !claimedToolIndices.has(idx) &&
      entry.kind === 'tool' &&
      entry.status !== 'running' &&
      (!itemId || !entry.id) &&
      entry.turn_id === turn &&
      toolIdentityMatches(item, entry),
    );
    if (byFallback >= 0) {
      claimedToolIndices.add(byFallback);
      markConfirmed(i, itemId, turn, 'tool');
    }
  }
  return { confirmedCompletedIndices, confirmedIndexByItemId, turnByIndex, confirmedCompleted };
}

function isFrameConfirmed(
  frame: RemoteEventEnvelope,
  index: number,
  analysis: ConfirmedEventAnalysis,
): boolean {
  const event = toCoreRemoteEvent(frame).payload.event;
  if (event?.kind === 'item/completed') return analysis.confirmedCompletedIndices.has(index);
  if (event?.kind === 'turn/failed') {
    const lastConfirmed = analysis.confirmedCompleted.at(-1);
    return Boolean(lastConfirmed && lastConfirmed.index > index);
  }
  const frameTurn = analysis.turnByIndex[index];
  const itemId = extractFrameItemId(event?.raw?.params);
  if (itemId) {
    const confirmedIdx = analysis.confirmedIndexByItemId.get(scopedItemKey(itemId, frameTurn));
    return confirmedIdx !== undefined && index <= confirmedIdx;
  }
  const category = streamFrameCategory(event);
  for (let i = analysis.confirmedCompleted.length - 1; i >= 0; i--) {
    const record = analysis.confirmedCompleted[i]!;
    if (record.index < index) break;
    if (frameTurn && record.turn && record.turn !== frameTurn) return true;
    if (category !== 'other' && record.category === category && (!frameTurn || !record.turn || record.turn === frameTurn)) {
      return true;
    }
  }
  return false;
}

// Advance only across a prefix where all earlier transcript-bearing items are confirmed,
// so a fast tool completing later never truncates an earlier still-running concurrent tool.
export function confirmedMessageIndex(
  events: RemoteEventEnvelope[],
  items: HistoryItem[],
  before?: HistoryItem[] | null,
): number {
  const analysis = analyzeConfirmedEvents(events, items, before);
  let lastConfirmed = -1;
  for (let i = 0; i < events.length; i++) {
    if (isFrameConfirmed(events[i]!, i, analysis)) {
      if (analysis.confirmedCompletedIndices.has(i)) lastConfirmed = i;
      continue;
    }
    if (hasTranscriptContent([events[i]!])) break;
  }
  return lastConfirmed;
}

function hasNonEmptyBody(entry: HistoryItem, requireToolBody = false): boolean {
  if (entry.kind === 'tool' && !requireToolBody) return true;
  const hasText = typeof entry.text === 'string' && entry.text.trim().length > 0;
  const hasOutput = typeof entry.output === 'string' && entry.output.trim().length > 0;
  return hasText || hasOutput;
}

function hasTurnProgression(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  turnId: string,
  requireAssistant = false,
): boolean {
  const afterTurnAssistants = after.filter(item => item.turn_id === turnId && item.role === 'assistant' && item.text?.trim());
  if (afterTurnAssistants.length) {
    const beforeTurnAssistants = before?.filter(item => item.turn_id === turnId && item.role === 'assistant' && item.text?.trim()) ?? [];
    if (afterTurnAssistants.length > beforeTurnAssistants.length) return true;
    const lastAfter = afterTurnAssistants.at(-1);
    const lastBefore = beforeTurnAssistants.at(-1);
    if (lastAfter && lastBefore && !sameEventValue(lastAfter, lastBefore)) return true;
  }
  if (requireAssistant) return false;
  const afterTurnTools = after.filter(item => item.turn_id === turnId && item.kind === 'tool');
  if (afterTurnTools.length) {
    const beforeTurnTools = before?.filter(item => item.turn_id === turnId && item.kind === 'tool') ?? [];
    const lastAfterTool = afterTurnTools.at(-1)!;
    const lastBeforeTool = beforeTurnTools.at(-1);
    if (afterTurnTools.length > beforeTurnTools.length && hasNonEmptyBody(lastAfterTool)) return true;
    if (lastBeforeTool && !sameEventValue(lastAfterTool, lastBeforeTool)) return true;
  }
  return false;
}

function hasSameTurnProgression(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  streamTurns: ReadonlySet<string>,
  assistantTurns?: ReadonlySet<string>,
): boolean {
  if (streamTurns.size === 0) return false;
  for (const turnId of streamTurns) {
    if (!hasTurnProgression(before, after, turnId, assistantTurns?.has(turnId) ?? false)) return false;
  }
  return true;
}

function findLastTurnIndex(items: readonly HistoryItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.turn_id) return i;
  }
  return -1;
}

function allTurnsAppearBeforeIndex(
  items: readonly HistoryItem[],
  turns: ReadonlySet<string>,
  endIndex: number,
): boolean {
  if (turns.size === 0 || endIndex <= 0) return false;
  const priorTurns = new Set<string>();
  for (let i = 0; i < endIndex; i++) {
    const turnId = items[i]?.turn_id;
    if (turnId) priorTurns.add(turnId);
  }
  for (const turnId of turns) {
    if (!priorTurns.has(turnId)) return false;
  }
  return true;
}

function hasAdvancedToNewerTurn(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  streamTurns: ReadonlySet<string>,
): boolean {
  if (!before || streamTurns.size === 0) return false;
  const lastAfterTurnIndex = findLastTurnIndex(after);
  if (lastAfterTurnIndex <= 0) return false;
  const lastAfterTurn = after[lastAfterTurnIndex]!.turn_id!;
  if (streamTurns.has(lastAfterTurn) || before.some(item => item.turn_id === lastAfterTurn)) return false;
  return allTurnsAppearBeforeIndex(after, streamTurns, lastAfterTurnIndex);
}

interface ScopedTailFrame {
  frame: RemoteEventEnvelope;
  turnId: string | undefined;
}

function hasTurnlessOutputProgression(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  streamDeltaText: string,
  assistantOnly: boolean,
): boolean {
  const trimmedDelta = streamDeltaText.trim();
  if (!before) {
    return Boolean(trimmedDelta && after.some(item =>
      (item.role === 'assistant' && item.text?.includes(trimmedDelta)) ||
      (!assistantOnly && item.kind === 'tool' && (item.output?.includes(trimmedDelta) || item.text?.includes(trimmedDelta))),
    ));
  }
  const matchesOutput = (item: HistoryItem) =>
    (item.role === 'assistant' && Boolean(item.text?.trim())) || (!assistantOnly && item.kind === 'tool');
  const beforeOutputs = before.filter(matchesOutput);
  const afterOutputs = after.filter(matchesOutput);
  if (afterOutputs.length > beforeOutputs.length) return true;
  const lastBefore = beforeOutputs.at(-1);
  const lastAfter = afterOutputs.at(-1);
  return Boolean(lastAfter && (!lastBefore || !sameEventValue(lastAfter, lastBefore)));
}

function snapshotAdvancesPast(before: HistoryItem[] | null, after: HistoryItem[]): boolean {
  if (!before) return after.some(hasMessageBody);
  if (sameEventValue(before, after) || after.length === 0) return false;
  const lastAfterTurn = after.findLast(item => item?.turn_id)?.turn_id;
  if (lastAfterTurn && !before.some(item => item?.turn_id === lastAfterTurn)) return true;
  const beforeKeyCounts = new Map<string, number>();
  for (const item of before) {
    const key = historyEntryKey(item);
    beforeKeyCounts.set(key, (beforeKeyCounts.get(key) ?? 0) + 1);
  }
  for (const item of after) {
    const key = historyEntryKey(item);
    const remaining = beforeKeyCounts.get(key) ?? 0;
    if (remaining > 0) {
      beforeKeyCounts.set(key, remaining - 1);
      continue;
    }
    if (hasMessageBody(item)) return true;
  }
  return after.length >= before.length && after.some((item, idx) => {
    const prev = before[idx];
    if (!prev || sameEventValue(item, prev)) return false;
    const trimmedTool = item.kind === 'tool' && prev.kind === 'tool' &&
      item.status === prev.status && (item.output ?? '') === '';
    return !trimmedTool;
  });
}

function snapshotConfirmsStreamingTail(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  missing: readonly ScopedTailFrame[],
): boolean {
  const streamTurns = new Set<string>();
  const itemlessStreamTurns = new Set<string>();
  const itemlessAssistantTurns = new Set<string>();
  let hasTurnlessItemlessAssistant = false;
  let itemlessAssistantDeltaText = '';
  const streamItems = new Map<string, { itemId: string; turnId: string | undefined; hasStreamedOutput: boolean }>();
  let streamDeltaText = '';
  let hasTurnFailed = false;
  let hasItemFrame = false;
  for (const { frame, turnId } of missing) {
    const event = toCoreRemoteEvent(frame).payload.event;
    if (event?.kind === 'turn/failed') {
      hasTurnFailed = true;
      continue;
    }
    hasItemFrame = true;
    const params = event?.raw?.params;
    if (!params) continue;
    const itemId = extractFrameItemId(params);
    const isAssistantStream = streamFrameCategory(event) === 'assistant';
    if (turnId) {
      streamTurns.add(turnId);
      if (!itemId) {
        itemlessStreamTurns.add(turnId);
        if (isAssistantStream) itemlessAssistantTurns.add(turnId);
      }
    } else if (!itemId && isAssistantStream) {
      hasTurnlessItemlessAssistant = true;
      if (typeof params.delta === 'string') itemlessAssistantDeltaText += params.delta;
    }
    if (itemId) {
      const key = scopedItemKey(itemId, turnId);
      const hasDelta = typeof params.delta === 'string' && params.delta.trim().length > 0;
      const prev = streamItems.get(key);
      streamItems.set(key, { itemId, turnId, hasStreamedOutput: Boolean(prev?.hasStreamedOutput || hasDelta) });
    }
    if (typeof params.delta === 'string') streamDeltaText += params.delta;
  }

  if (!hasItemFrame) {
    return hasTurnFailed && snapshotAdvancesPast(before, after);
  }

  if (streamItems.size > 0) {
    let allConfirmed = true;
    let allUnconfirmedAreTrimmedTools = true;
    for (const { itemId, turnId, hasStreamedOutput } of streamItems.values()) {
      const entry = after.find(item => matchesEntryIdForTurn(item, itemId, turnId));
      const prior = before?.find(item => matchesEntryIdForTurn(item, itemId, turnId));
      const emptyRunningTool = Boolean(
        hasStreamedOutput && entry?.kind === 'tool' && entry.status === 'running' && !hasNonEmptyBody(entry, true),
      );
      const confirmed = Boolean(
        entry && !emptyRunningTool && (!prior ? hasNonEmptyBody(entry) : !sameEventValue(entry, prior)),
      );
      if (!confirmed) {
        allConfirmed = false;
        const isTrimmedTool = Boolean(
          entry && prior && entry.kind === 'tool' && prior.kind === 'tool' &&
          entry.status !== 'running' &&
          (entry.output ?? '') === '' && (prior.output ?? '') === '',
        );
        if (!isTrimmedTool) allUnconfirmedAreTrimmedTools = false;
      }
    }
    if (allConfirmed) {
      if (itemlessStreamTurns.size > 0 &&
          !hasSameTurnProgression(before, after, itemlessStreamTurns, itemlessAssistantTurns) &&
          !hasAdvancedToNewerTurn(before, after, itemlessStreamTurns)) {
        return false;
      }
      if (hasTurnlessItemlessAssistant && !hasTurnlessOutputProgression(before, after, itemlessAssistantDeltaText, true)) {
        return false;
      }
      return true;
    }
    if (streamTurns.size > 0 && hasAdvancedToNewerTurn(before, after, streamTurns)) return true;
    // Gateway-trimmed tools keep output: "" across snapshots. Allow same-turn progression
    // only when every unconfirmed streamItem is already present as a trimmed tool.
    if (allUnconfirmedAreTrimmedTools && streamTurns.size > 0) {
      return hasSameTurnProgression(before, after, streamTurns, itemlessAssistantTurns);
    }
    return false;
  }

  if (streamTurns.size > 0) {
    if (hasSameTurnProgression(before, after, streamTurns, itemlessAssistantTurns)) return true;
    return hasAdvancedToNewerTurn(before, after, streamTurns);
  }

  return hasTurnlessOutputProgression(before, after, streamDeltaText, hasTurnlessItemlessAssistant);
}

function historyEntryKey(item: HistoryItem): string {
  return item.id || `${item.kind ?? ''}:${item.role ?? ''}:${item.label ?? item.title ?? item.command ?? ''}:${item.text ?? ''}`;
}

export function missingStreamContent(events: RemoteEventEnvelope[], snapshot: RemoteEventEnvelope): boolean {
  const after = extractSnapshotItemsArray(snapshot);
  if (!after) return false;
  const index = events.findLastIndex(event => extractSnapshotItemsArray(event));
  if (index >= 0 && index === events.length - 1) return false;
  const tail = index < 0 ? events : events.slice(index + 1);
  if (!hasTranscriptContent(tail)) return false;
  const before = index >= 0 ? extractSnapshotItemsArray(events[index]) : null;
  const analysis = analyzeConfirmedEvents(tail, after, before);
  const completedFrames: ScopedTailFrame[] = [];
  const streamingMissing: ScopedTailFrame[] = [];
  let hasUnconfirmedTurnFailed = false;
  for (let i = 0; i < tail.length; i++) {
    const frame = tail[i]!;
    if (isFrameConfirmed(frame, i, analysis) || !hasTranscriptContent([frame])) continue;
    const ev = toCoreRemoteEvent(frame).payload.event;
    if (ev?.kind === 'turn/failed') {
      hasUnconfirmedTurnFailed = true;
      continue;
    }
    const scoped: ScopedTailFrame = { frame, turnId: analysis.turnByIndex[i] };
    if (ev?.kind === 'item/completed') completedFrames.push(scoped);
    else streamingMissing.push(scoped);
  }
  if (!completedFrames.length && !streamingMissing.length) {
    return hasUnconfirmedTurnFailed ? !snapshotAdvancesPast(before, after) : false;
  }
  if (before && sameEventValue(before, after)) return true;
  if (!completedFrames.length) return !snapshotConfirmsStreamingTail(before, after, streamingMissing);
  if (!before) return true;
  const lastTurnIndex = findLastTurnIndex(after);
  const lastTurn = lastTurnIndex >= 0 ? after[lastTurnIndex]!.turn_id : undefined;
  if (lastTurn && before.some(item => item.turn_id === lastTurn)) return true;
  let streamingToCheck = streamingMissing;
  if (lastTurn) {
    const completedTurns = new Set<string>();
    for (const { turnId } of completedFrames) {
      if (turnId) completedTurns.add(turnId);
    }
    if (completedTurns.has(lastTurn)) return true;
    if (completedTurns.size > 0 && !allTurnsAppearBeforeIndex(after, completedTurns, lastTurnIndex)) return true;
  } else {
    let hasCompletedMessage = false;
    let hasCompletedAssistantMessage = false;
    for (const { frame } of completedFrames) {
      const item = toCoreRemoteEvent(frame).payload.event?.raw?.params?.item as Record<string, unknown> | undefined;
      if (isCompletedMessageItem(item)) hasCompletedMessage = true;
      if (item?.type === 'agentMessage') hasCompletedAssistantMessage = true;
    }
    const beforeKeyCounts = new Map<string, number>();
    for (const item of before) {
      const key = historyEntryKey(item);
      beforeKeyCounts.set(key, (beforeKeyCounts.get(key) ?? 0) + 1);
    }
    let hasNewEntry = false;
    for (const item of after) {
      const key = historyEntryKey(item);
      const remaining = beforeKeyCounts.get(key) ?? 0;
      if (remaining > 0) {
        beforeKeyCounts.set(key, remaining - 1);
        continue;
      }
      if (hasCompletedAssistantMessage ? item.kind !== 'tool' && item.role === 'assistant' : !hasCompletedMessage || item.kind !== 'tool') {
        hasNewEntry = true;
        break;
      }
    }
    if (!hasNewEntry) return true;
    if (streamingMissing.length > 0) {
      const completedItemKeys = new Set<string>();
      for (const { frame, turnId } of completedFrames) {
        const id = extractFrameItemId(toCoreRemoteEvent(frame).payload.event?.raw?.params);
        if (id) completedItemKeys.add(scopedItemKey(id, turnId));
      }
      if (completedItemKeys.size > 0) {
        streamingToCheck = streamingMissing.filter(({ frame, turnId }) => {
          const id = extractFrameItemId(toCoreRemoteEvent(frame).payload.event?.raw?.params);
          return !id || !completedItemKeys.has(scopedItemKey(id, turnId));
        });
      }
    }
  }
  if (streamingToCheck.length > 0 && !snapshotConfirmsStreamingTail(before, after, streamingToCheck)) return true;
  return false;
}
