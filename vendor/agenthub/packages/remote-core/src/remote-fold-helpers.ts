import type {
  RemotePendingApproval,
  RemotePendingQuestion,
} from "./protocol.js";
import { isRedactedPathOnly } from "./remote-client-core.js";
import {
  getVerifiedItemPrefixNode,
  isNonEmptyHistorySnapshot,
  isVerifiedEventPrefix,
  verifiedSharedItemPrefixLength,
} from "./remote-event-lineage.js";
import type {
  ConversationActivityEntry,
  ConversationGroup,
  ConversationItem,
  RemoteEvent,
  TurnFailure,
} from "./remote-types.js";
import { splitLeadingThinkingContent } from "./thinking-content.js";

export function latestTurnFailure(
  events: RemoteEvent[],
  hubSessionId: string,
): TurnFailure | null {
  const state = foldWithCache(
    turnFailureFolds,
    `turn-failure\u0000${hubSessionId}`,
    events,
    () => ({ failure: null as TurnFailure | null }),
    reduceTurnFailure(hubSessionId),
  );
  return state.failure;
}

interface TurnFailureState {
  failure: TurnFailure | null;
}

function reduceTurnFailure(
  hubSessionId: string,
): (state: TurnFailureState, envelope: RemoteEvent) => void {
  return (state, envelope) => {
    if (envelope.payload.type === "host_lost") {
      if (state.failure?.retrying) {
        state.failure = {
          ...state.failure,
          retrying: false,
        };
      }
      return;
    }
    const native = envelope.payload.event;
    if (!native) return;
    const belongsToSession =
      native.binding?.hub_session_id === undefined ||
      native.binding.hub_session_id === hubSessionId;
    if (!belongsToSession) return;
    if (native.kind === "turn/started") {
      state.failure = null;
      return;
    }
    if (native.kind === "turn/completed") {
      const turn = native.raw?.params?.turn as
        Record<string, unknown> | undefined;
      const status = typeof turn?.status === "string" ? turn.status : undefined;
      const turnError =
        typeof turn?.error === "string" ? turn.error.trim() : "";
      const isFailedCompletion =
        status === "failed" ||
        status === "error" ||
        Boolean(turnError) ||
        native.binding?.execution_state === "error";
      if (isFailedCompletion) {
        const prevFailure = state.failure;
        const turnId: string | null =
          typeof turn?.id === "string"
            ? turn.id
            : (prevFailure?.turnId ?? null);
        if (turnError) {
          state.failure = { turnId, message: turnError, retrying: false };
        } else if (prevFailure) {
          state.failure = {
            turnId,
            message: prevFailure.message,
            retrying: false,
          };
        }
      } else {
        state.failure = null;
      }
      return;
    }
    if (native.kind !== "error") return;
    const params = native.raw?.params;
    const error = params?.error as Record<string, unknown> | undefined;
    const message = error?.message;
    if (typeof message !== "string" || message.trim() === "") return;
    state.failure = {
      turnId: typeof params?.turnId === "string" ? params.turnId : null,
      message: message.trim(),
      retrying: params?.willRetry === true,
    };
  };
}

const INCREMENTAL_EVENT_LIMIT = 512;
const turnFailureFolds = new Map<string, ResumableFold<TurnFailureState>>();

export interface ResumableFold<T> {
  state: T;
  events: RemoteEvent[];
  key: string;
  length?: number | undefined;
  first?: RemoteEvent | undefined;
  last?: RemoteEvent | undefined;
}

export function foldWithCache<T>(
  cache: Map<string, ResumableFold<T>>,
  key: string,
  events: RemoteEvent[],
  initial: () => T,
  step: (state: T, envelope: RemoteEvent) => void,
): T {
  const cached = cache.get(key);
  // O(1) boundary sentinel (length/first/last) under the immutable-return
  // contract for event arrays; catches push/pop and boundary replacements.
  const prevUnmutated =
    cached !== undefined &&
    (cached.length === undefined ||
      (cached.events.length === cached.length &&
        (cached.length === 0 ||
          (cached.events[0] === cached.first &&
            cached.events[cached.length - 1] === cached.last))));
  const reusable =
    prevUnmutated &&
    cached.events.length <= events.length &&
    events.length - cached.events.length <= INCREMENTAL_EVENT_LIMIT &&
    isVerifiedEventPrefix(cached.events, events);
  const state = reusable ? cached.state : initial();
  const start = reusable ? cached.events.length : 0;
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= 16) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, {
    state,
    events,
    key,
    length: events.length,
    first: events.length > 0 ? events[0] : undefined,
    last: events.length > 0 ? events[events.length - 1] : undefined,
  });
  for (let index = start; index < events.length; index++) {
    step(state, events[index]!);
  }
  return state;
}

interface ParsedConversationItem {
  readonly kind: ConversationItem["kind"];
  readonly text: string;
  readonly redactedText: boolean;
  readonly thought: {
    thinking: string;
    answerText: string;
    unclosed: boolean;
  } | null;
  readonly answerBlankOrRedacted: boolean;
}

const parsedItemCache = new WeakMap<ConversationItem, ParsedConversationItem>();

function getParsedConversationItem(
  item: ConversationItem,
): ParsedConversationItem {
  const cached = parsedItemCache.get(item);
  if (
    cached !== undefined &&
    cached.text === item.text &&
    cached.kind === item.kind
  ) {
    return cached;
  }
  const redactedText = isRedactedPathOnly(item.text);
  const thought =
    item.kind === "assistant" ? splitLeadingThinkingContent(item.text) : null;
  const answerBlankOrRedacted = thought
    ? !thought.answerText || isRedactedPathOnly(thought.answerText)
    : false;
  const parsed: ParsedConversationItem = {
    kind: item.kind,
    text: item.text,
    redactedText,
    thought,
    answerBlankOrRedacted,
  };
  parsedItemCache.set(item, parsed);
  return parsed;
}

interface GroupFlushCheckpoint {
  readonly itemCount: number;
  readonly groupCount: number;
}

interface GroupCacheEntry {
  readonly items: ConversationItem[];
  readonly groups: ConversationGroup[];
  readonly beforeTail: GroupFlushCheckpoint;
  readonly atEnd: GroupFlushCheckpoint;
}

const MAX_GROUP_CACHES = 4;
const groupCaches: GroupCacheEntry[] = [];
const groupByItemsCache = new WeakMap<ConversationItem[], GroupCacheEntry>();

function recordGroupCache(entry: GroupCacheEntry, replaceIndex: number): void {
  groupByItemsCache.set(entry.items, entry);
  if (replaceIndex >= 0 && replaceIndex < groupCaches.length) {
    groupCaches.splice(replaceIndex, 1);
  } else {
    const existingIndex = groupCaches.findIndex(
      (cached) => cached.items === entry.items,
    );
    if (existingIndex >= 0) {
      groupCaches.splice(existingIndex, 1);
    }
  }
  groupCaches.unshift(entry);
  if (groupCaches.length > MAX_GROUP_CACHES) {
    groupCaches.length = MAX_GROUP_CACHES;
  }
}

/**
 * Groups `ConversationItem[]` into display groups.
 *
 * Contract: for lineage-tracked arrays returned by `conversationItems`, exact
 * same-reference reuse (`WeakMap`) and completed-group prefix reuse assume
 * callers treat returned arrays and `ConversationItem` objects as immutable
 * (with O(1) length/first/last boundary sentinels). Caller-owned arrays
 * without lineage always recompute while still benefiting from
 * `parsedItemCache`.
 */
export function groupConversationItems(
  items: ConversationItem[],
): ConversationGroup[] {
  if (items.length === 0) return [];

  const itemsNode = getVerifiedItemPrefixNode(items);
  if (itemsNode !== undefined) {
    const exact = groupByItemsCache.get(items);
    if (exact !== undefined) {
      return exact.groups.slice();
    }
  }

  let startIndex = 0;
  let groups: ConversationGroup[] = [];
  let beforeTail: GroupFlushCheckpoint = { itemCount: 0, groupCount: 0 };
  let atEnd: GroupFlushCheckpoint = { itemCount: 0, groupCount: 0 };
  let matchedCacheIndex = -1;

  if (itemsNode !== undefined) {
    for (let i = 0; i < groupCaches.length; i++) {
      const cached = groupCaches[i]!;
      const shared = verifiedSharedItemPrefixLength(cached.items, items);
      if (shared === 0) continue;
      const checkpoint =
        cached.atEnd.itemCount <= shared
          ? cached.atEnd
          : cached.beforeTail.itemCount <= shared
            ? cached.beforeTail
            : null;
      if (checkpoint !== null && checkpoint.itemCount > 0) {
        startIndex = checkpoint.itemCount;
        groups = cached.groups.slice(0, checkpoint.groupCount);
        beforeTail = checkpoint;
        atEnd = checkpoint;
        matchedCacheIndex = i;
        break;
      }
    }
  }

  let entries: ConversationActivityEntry[] = [];
  let activityTurnId: string | undefined;
  const flush = () => {
    const first = entries[0];
    if (!first) return;
    if (entries.length === 1 && first.type === "tool") {
      groups.push({ type: "single", item: first.item });
    } else {
      groups.push({ type: "activity_group", entries });
    }
    entries = [];
    activityTurnId = undefined;
  };
  const append = (entry: ConversationActivityEntry, turnId?: string) => {
    if (turnId && activityTurnId && turnId !== activityTurnId) flush();
    entries.push(entry);
    activityTurnId ??= turnId;
  };
  const lastIndex = items.length - 1;
  for (let index = startIndex; index < items.length; index++) {
    const item = items[index]!;
    if (item.kind === "tool") {
      append({ type: "tool", item }, item.turnId);
      continue;
    }
    const hasImages = Boolean(item.images && item.images.length > 0);
    const parsed = getParsedConversationItem(item);
    if (parsed.redactedText && !hasImages) {
      if (entries.length === 0) {
        const cp = { itemCount: index + 1, groupCount: groups.length };
        if (index < lastIndex) beforeTail = cp;
        atEnd = cp;
      }
      continue;
    }
    if (parsed.thought) {
      append(
        {
          type: "thinking",
          id: item.id,
          text: parsed.thought.thinking,
          unclosed: parsed.thought.unclosed,
        },
        item.turnId,
      );
      if (parsed.answerBlankOrRedacted && !hasImages) {
        continue;
      }
      flush();
      groups.push({
        type: "single",
        item,
        answerText: parsed.answerBlankOrRedacted
          ? ""
          : parsed.thought.answerText,
      });
      const cp = { itemCount: index + 1, groupCount: groups.length };
      if (index < lastIndex) beforeTail = cp;
      atEnd = cp;
      continue;
    }
    flush();
    groups.push({ type: "single", item });
    const cp = { itemCount: index + 1, groupCount: groups.length };
    if (index < lastIndex) beforeTail = cp;
    atEnd = cp;
  }
  flush();
  if (itemsNode !== undefined) {
    recordGroupCache({ items, groups, beforeTail, atEnd }, matchedCacheIndex);
  }
  return groups.slice();
}

export function pendingApprovals(
  events: RemoteEvent[],
  hubSessionId: string,
): RemotePendingApproval[] {
  const pending = foldWithCache(
    pendingApprovalFolds,
    `approvals\u0000${hubSessionId}`,
    events,
    () => new Map<string, RemotePendingApproval>(),
    reducePendingApprovals(hubSessionId),
  );
  return [...pending.values()];
}

const pendingApprovalFolds = new Map<
  string,
  ResumableFold<Map<string, RemotePendingApproval>>
>();

function isAcceptedDetachReceipt(envelope: RemoteEvent): boolean {
  return (
    envelope.payload.type === "receipt" &&
    envelope.payload.receipt_replay !== true &&
    envelope.payload.receipt?.status === "accepted" &&
    envelope.payload.receipt?.result?.detached === true
  );
}

function reducePendingApprovals(
  hubSessionId: string,
): (state: Map<string, RemotePendingApproval>, envelope: RemoteEvent) => void {
  return (pending, envelope) => {
    if (
      envelope.payload.type === "ready" &&
      Array.isArray(envelope.payload.pending_approvals)
    ) {
      pending.clear();
      for (const approval of envelope.payload.pending_approvals) {
        if (approval.hub_session_id === hubSessionId) {
          pending.set(approval.approval_id, approval);
        }
      }
      return;
    }
    if (envelope.payload.type === "host_lost") {
      pending.clear();
      return;
    }
    const native = envelope.payload.event;
    const receipt = envelope.payload.receipt;
    if (
      native?.kind === "approval_requested" &&
      native.approval &&
      native.approval.hub_session_id === hubSessionId
    ) {
      pending.set(native.approval.approval_id, native.approval);
    }
    if (
      native?.kind === "approval_resolved" &&
      typeof native.approval_id === "string"
    ) {
      pending.delete(native.approval_id);
    }
    if (
      native?.kind === "turn/completed" &&
      (native.binding?.hub_session_id ??
        native.hub_session_id ??
        envelope.hub_session_id) === hubSessionId
    ) {
      pending.clear();
    }
    if (
      isAcceptedDetachReceipt(envelope) &&
      (receipt?.hub_session_id ?? envelope.hub_session_id) === hubSessionId
    ) {
      pending.clear();
    }
    if (
      receipt?.status === "accepted" &&
      receipt.result?.response_sent === true &&
      typeof receipt.result.approval_id === "string"
    ) {
      pending.delete(receipt.result.approval_id);
    }
  };
}

export function pendingQuestions(
  events: RemoteEvent[],
  hubSessionId: string,
): RemotePendingQuestion[] {
  const pending = foldWithCache(
    pendingQuestionFolds,
    `questions\u0000${hubSessionId}`,
    events,
    () => new Map<string, RemotePendingQuestion>(),
    reducePendingQuestions(hubSessionId),
  );
  return [...pending.values()];
}

const pendingQuestionFolds = new Map<
  string,
  ResumableFold<Map<string, RemotePendingQuestion>>
>();

function reducePendingQuestions(
  hubSessionId: string,
): (state: Map<string, RemotePendingQuestion>, envelope: RemoteEvent) => void {
  return (pending, envelope) => {
    if (
      envelope.payload.type === "ready" &&
      Array.isArray(envelope.payload.pending_questions)
    ) {
      pending.clear();
      for (const question of envelope.payload.pending_questions) {
        if (question.hub_session_id === hubSessionId) {
          pending.set(question.question_id, question);
        }
      }
      return;
    }
    if (envelope.payload.type === "host_lost") {
      pending.clear();
      return;
    }
    const native = envelope.payload.event;
    const receipt = envelope.payload.receipt;
    if (
      native?.kind === "question_requested" &&
      native.question &&
      native.question.hub_session_id === hubSessionId
    ) {
      pending.set(native.question.question_id, native.question);
    }
    if (
      native?.kind === "question_resolved" &&
      typeof native.question_id === "string"
    ) {
      pending.delete(native.question_id);
    }
    if (
      native?.kind === "turn/completed" &&
      (native.binding?.hub_session_id ??
        native.hub_session_id ??
        envelope.hub_session_id) === hubSessionId
    ) {
      pending.clear();
    }
    if (
      isAcceptedDetachReceipt(envelope) &&
      (receipt?.hub_session_id ?? envelope.hub_session_id) === hubSessionId
    ) {
      pending.clear();
    }
    if (
      receipt?.status === "accepted" &&
      receipt.result?.response_sent === true &&
      typeof receipt.result.question_id === "string"
    ) {
      pending.delete(receipt.result.question_id);
    }
  };
}

const REPLACEABLE_PAYLOAD_TYPES = new Set(["ready", "host_lost", "models"]);

export function trimSupersededEvents(events: RemoteEvent[]): RemoteEvent[] {
  let lastSnapshot = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    if (isNonEmptyHistorySnapshot(events[index]!)) {
      lastSnapshot = index;
      break;
    }
  }
  if (lastSnapshot <= 64) return events;
  const keep = new Set<number>();
  for (let index = 0; index < lastSnapshot; index++) {
    const payload = events[index]!.payload;
    const kind = payload.event?.kind;
    const acceptedResponseReceipt =
      payload.type === "receipt" &&
      payload.receipt?.status === "accepted" &&
      payload.receipt?.result?.response_sent === true;
    const acceptedDetachReceipt = isAcceptedDetachReceipt(events[index]!);
    if (
      REPLACEABLE_PAYLOAD_TYPES.has(String(payload.type)) ||
      kind === "approval_requested" ||
      kind === "approval_resolved" ||
      kind === "question_requested" ||
      kind === "question_resolved" ||
      kind === "turn/completed" ||
      acceptedResponseReceipt ||
      acceptedDetachReceipt
    ) {
      keep.add(index);
    }
  }
  const kept: RemoteEvent[] = [];
  for (const index of keep) kept.push(events[index]!);
  kept.push(...events.slice(lastSnapshot));
  return kept;
}
