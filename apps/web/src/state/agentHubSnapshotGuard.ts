import { extractEventTurnId } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent, type RemoteEventEnvelope } from '../lib/agenthubRemoteFold';
import { isCodexInterruptContext } from '../lib/codexTranscript';
import { sameEventValue } from './agentHubEventCompare';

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
    if (native?.kind === 'turn/failed') return true;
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

function hasMessageBody(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (Array.isArray(item.images) && item.images.length) return true;
  if (item.role === 'user' || item.type === 'userMessage') {
    const content = Array.isArray(item.content) && item.content.length === 1 ? item.content[0]?.text : item.content;
    const text = item.text || content;
    if (typeof text === 'string' && isCodexInterruptContext(text)) return false;
  }
  return isToolItemPayload(item) || Boolean(
    (typeof item.text === 'string' && item.text.trim()) ||
    (typeof item.content === 'string' && item.content.trim()) ||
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
