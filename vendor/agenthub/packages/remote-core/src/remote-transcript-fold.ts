import { isInsideMarkdownFence } from "./markdown-blocks.js";
import {
  getVerifiedItemPrefixNode,
  isNonEmptyHistorySnapshot,
  isVerifiedEventPrefix,
  recordItemPrefixNode,
} from "./remote-event-lineage.js";
import type {
  ConversationItem,
  MessageImage,
  PlanStepEntry,
  RemoteAttachment,
  RemoteCommandRecord,
  RemoteEvent,
} from "./remote-types.js";
import {
  extractCommandAttachmentImages,
  parseWireMessageImages,
  userMessageDedupKey,
} from "./message-images.js";
import {
  extractEventTurnId,
  foldEventsInto,
  looksLikeBackgroundTaskOutput,
  markFoldDirty,
  mutableItem,
  type ConversationFold,
} from "./remote-transcript-events.js";

function sameImages(
  a?: readonly MessageImage[],
  b?: readonly MessageImage[],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.data !== b[i]!.data ||
      a[i]!.media_type !== b[i]!.media_type ||
      a[i]!.name !== b[i]!.name
    ) {
      return false;
    }
  }
  return true;
}

function stableConversationItem(
  previousItems: Map<string, ConversationItem> | undefined,
  item: ConversationItem,
): ConversationItem {
  const previous = previousItems?.get(item.id);
  if (
    previous !== undefined &&
    previous.kind === item.kind &&
    previous.text === item.text &&
    sameImages(previous.images, item.images) &&
    previous.title === item.title &&
    previous.command === item.command &&
    previous.output === item.output &&
    previous.description === item.description &&
    previous.status === item.status &&
    previous.background === item.background &&
    previous.turnId === item.turnId
  ) {
    return previous;
  }
  return item;
}

interface TranscriptCache {
  fold: ConversationFold;
  items: Map<string, ConversationItem>;
  result: ConversationItem[];
  resultIndexByFoldIndex: number[];
  turnActive: boolean;
  eventsLength: number;
  firstEvent: RemoteEvent | undefined;
  lastEvent: RemoteEvent | undefined;
}

const commandArrayKeyCache = new WeakMap<
  RemoteCommandRecord[],
  { len: number; key: string }
>();
const receiptJsonCache = new WeakMap<object, string>();

const transcriptCaches = new Map<string, TranscriptCache>();
const MAX_TRANSCRIPT_CACHES = 4;
const INCREMENTAL_EVENT_LIMIT = 512;
const TOOL_RESULT_MARKER = "\n\n〔结果〕\n";

function cacheTranscript(scope: string, cache: TranscriptCache): void {
  transcriptCaches.delete(scope);
  transcriptCaches.set(scope, cache);
  while (transcriptCaches.size > MAX_TRANSCRIPT_CACHES) {
    const oldest = transcriptCaches.keys().next().value;
    if (oldest === undefined) break;
    transcriptCaches.delete(oldest);
  }
}

const MEMORY_CITATION_OPEN = "<oai-mem-citation>";
const MEMORY_CITATION_CLOSE = "</oai-mem-citation>";
const CITATION_ENTRIES_OPEN = "<citation_entries>";
const MEMORY_CITATION_BODY =
  /^<citation_entries>[\s\S]*?<\/citation_entries>\s*<rollout_ids>[\s\S]*?<\/rollout_ids>\s*<\/oai-mem-citation>$/u;

function visibleAssistantText(text: string, streaming: boolean): string {
  if (!text.includes("<")) return text;
  const trimmed = text.trimEnd();
  const start = trimmed.lastIndexOf(MEMORY_CITATION_OPEN);
  if (start === 0 || (start > 0 && trimmed[start - 1] === "\n")) {
    const body = trimmed.slice(start + MEMORY_CITATION_OPEN.length).trimStart();
    const incomplete =
      !body.includes(MEMORY_CITATION_CLOSE) &&
      (body.startsWith(CITATION_ENTRIES_OPEN) ||
        (streaming && CITATION_ENTRIES_OPEN.startsWith(body)));
    if (
      (MEMORY_CITATION_BODY.test(body) || incomplete) &&
      !isInsideMarkdownFence(trimmed.slice(0, start))
    ) {
      return trimmed.slice(0, start).trimEnd();
    }
  }
  if (streaming) {
    const lineStart = trimmed.lastIndexOf("\n") + 1;
    const lastLine = trimmed.slice(lineStart);
    if (
      lastLine.length > 0 &&
      MEMORY_CITATION_OPEN.startsWith(lastLine) &&
      !isInsideMarkdownFence(trimmed.slice(0, lineStart))
    ) {
      return trimmed.slice(0, lineStart).trimEnd();
    }
  }
  return text;
}

export function conversationItems(
  events: RemoteEvent[],
  commands: RemoteCommandRecord[],
  scope = "",
  activeTurnId: string | null = null,
): ConversationItem[] {
  const cached = transcriptCaches.get(scope);
  const previous = cached?.fold ?? null;
  const commandsKey = commandKey(commands);
  // O(1) boundary sentinel (length/first/last) under the immutable-return
  // contract for event arrays; catches push/pop and boundary replacements.
  const prevEventsUnmutated =
    cached !== undefined &&
    cached.fold.events.length === cached.eventsLength &&
    (cached.eventsLength === 0 ||
      (cached.fold.events[0] === cached.firstEvent &&
        cached.fold.events[cached.eventsLength - 1] === cached.lastEvent));
  const canContinue =
    prevEventsUnmutated &&
    resumableFold(previous, events, scope, commandsKey) &&
    previous!.activeTurnId === activeTurnId;
  const prevFoldLen = previous?.items.length ?? 0;
  const fold = canContinue
    ? continueFold(previous!, events, commandsKey, commands)
    : buildConversationItems(
        events,
        commands,
        scope,
        commandsKey,
        activeTurnId,
      );
  const staleExternalTurn =
    activeTurnId !== null &&
    fold.lastCompletedTurnId !== undefined &&
    (fold.lastCompletedTurnId === null ||
      fold.lastCompletedTurnId === activeTurnId ||
      fold.seenTurnIds.has(activeTurnId));
  const turnActive =
    fold.currentTurnId !== null ||
    (activeTurnId !== null && !staleExternalTurn);

  // Incremental output fast path: reuse the immutable prefix of already-stabilized
  // conversation items and only recompute items from `dirtyStart` onward.
  if (
    canContinue &&
    cached !== undefined &&
    cached.turnActive === turnActive &&
    fold.dirtyFrom !== undefined &&
    fold.dirtyFrom > 0 &&
    prevFoldLen > 0
  ) {
    // If the previous tail item is no longer the last item, recompute it too in
    // case its streaming-tail visibility changed.
    const safePrefixEnd =
      fold.items.length === prevFoldLen
        ? Math.min(fold.dirtyFrom, prevFoldLen)
        : Math.min(fold.dirtyFrom, prevFoldLen - 1);
    if (safePrefixEnd > 0) {
      const prevResCount = cached.resultIndexByFoldIndex[safePrefixEnd]!;
      const result = cached.result.slice(0, prevResCount);
      const resultIndexByFoldIndex = cached.resultIndexByFoldIndex.slice(
        0,
        safePrefixEnd + 1,
      );
      const itemMap = cached.items;
      for (let index = safePrefixEnd; index < fold.items.length; index++) {
        const item = fold.items[index]!;
        fold.frozen.add(item);
        const text =
          item.kind === "assistant"
            ? visibleAssistantText(
                item.text,
                turnActive && index === fold.items.length - 1,
              )
            : item.text;
        if (
          text !== item.text &&
          !text.trim() &&
          !(item.images && item.images.length > 0)
        ) {
          resultIndexByFoldIndex.push(result.length);
          continue;
        }
        const visible = text === item.text ? item : { ...item, text };
        const stable = stableConversationItem(itemMap, visible);
        itemMap.set(stable.id, stable);
        result.push(stable);
        resultIndexByFoldIndex.push(result.length);
      }
      recordItemPrefixNode(
        result,
        getVerifiedItemPrefixNode(cached.result) ?? null,
        prevResCount,
      );
      cacheTranscript(scope, {
        fold,
        items: itemMap,
        result,
        resultIndexByFoldIndex,
        turnActive,
        eventsLength: events.length,
        firstEvent: events.length > 0 ? events[0] : undefined,
        lastEvent: events.length > 0 ? events[events.length - 1] : undefined,
      });
      return result;
    }
  }

  const nextCache = new Map<string, ConversationItem>();
  const result: ConversationItem[] = [];
  const resultIndexByFoldIndex: number[] = new Array(fold.items.length + 1);
  resultIndexByFoldIndex[0] = 0;
  for (let index = 0; index < fold.items.length; index++) {
    const item = fold.items[index]!;
    // Keep the original text in the fold so the next delta continues the same message.
    fold.frozen.add(item);
    const text =
      item.kind === "assistant"
        ? visibleAssistantText(
            item.text,
            turnActive && index === fold.items.length - 1,
          )
        : item.text;
    if (
      text !== item.text &&
      !text.trim() &&
      !(item.images && item.images.length > 0)
    ) {
      resultIndexByFoldIndex[index + 1] = result.length;
      continue;
    }
    const visible = text === item.text ? item : { ...item, text };
    const stable = stableConversationItem(cached?.items, visible);
    nextCache.set(stable.id, stable);
    result.push(stable);
    resultIndexByFoldIndex[index + 1] = result.length;
  }
  recordItemPrefixNode(result, null, 0);
  cacheTranscript(scope, {
    fold,
    items: nextCache,
    result,
    resultIndexByFoldIndex,
    turnActive,
    eventsLength: events.length,
    firstEvent: events.length > 0 ? events[0] : undefined,
    lastEvent: events.length > 0 ? events[events.length - 1] : undefined,
  });
  return result;
}

function serializeReceiptCached(receipt: unknown): string {
  if (!receipt) return "";
  if (typeof receipt === "object") {
    let cached = receiptJsonCache.get(receipt);
    if (cached === undefined) {
      cached = JSON.stringify(receipt);
      receiptJsonCache.set(receipt, cached);
    }
    return cached;
  }
  return JSON.stringify(receipt);
}

function commandKey(commands: RemoteCommandRecord[]): string {
  const cached = commandArrayKeyCache.get(commands);
  if (cached !== undefined && cached.len === commands.length) {
    return cached.key;
  }
  let key = "";
  for (const record of commands) {
    key += `${record.command.client_cmd_id}:${serializeReceiptCached(record.receipt)}\u0000`;
  }
  commandArrayKeyCache.set(commands, { len: commands.length, key });
  return key;
}

function buildConversationItems(
  events: RemoteEvent[],
  commands: RemoteCommandRecord[],
  scope: string,
  commandsKey: string,
  activeTurnId: string | null,
): ConversationFold {
  const lastHistoryIndex = lastHistoryIndexIn(events);
  const fold: ConversationFold = {
    items: [],
    byId: new Map(),
    prompts: collectPrompts(commands),
    renderedPromptCmdIds: new Set(),
    promptedTurnIds: new Set(),
    currentTurnId: null,
    lastCompletedTurnId: undefined,
    seenTurnIds: new Set(),
    activeTurnId,
    runningToolsByTurn: new Map(),
    runningToolsByCmd: new Map(),
    events,
    commandsKey,
    scope,
    frozen: new WeakSet(),
    trailingPromptIds: [],
    planSteps: [],
    historyIndex: lastHistoryIndex,
    history:
      lastHistoryIndex >= 0
        ? (events[lastHistoryIndex]!.payload.event!.raw!.params!.items as Array<
            Record<string, unknown>
          >)
        : undefined,
    historyItemCount: 0,
  };
  if (fold.history) foldHistoryInto(fold, fold.history, scope);
  foldEventsInto(fold, events, lastHistoryIndex + 1);
  appendUnansweredPrompts(fold, commands);
  return fold;
}

function lastHistoryIndexIn(events: RemoteEvent[], from = 0): number {
  for (let index = events.length - 1; index >= from; index--) {
    if (isNonEmptyHistorySnapshot(events[index]!)) {
      return index;
    }
  }
  return -1;
}

function resumableFold(
  previous: ConversationFold | null,
  events: RemoteEvent[],
  scope: string,
  commandsKey: string,
): boolean {
  return (
    previous !== null &&
    previous.scope === scope &&
    previous.commandsKey === commandsKey &&
    previous.events.length > 0 &&
    previous.events.length <= events.length &&
    events.length - previous.events.length <= INCREMENTAL_EVENT_LIMIT &&
    lastHistoryIndexIn(events, previous.events.length) === -1 &&
    (previous.historyIndex === -1
      ? previous.history === undefined
      : previous.history !== undefined &&
        previous.history ===
          events[previous.historyIndex]?.payload.event?.raw?.params?.items) &&
    isVerifiedEventPrefix(previous.events, events)
  );
}

function continueFold(
  previous: ConversationFold,
  events: RemoteEvent[],
  commandsKey: string,
  commands: RemoteCommandRecord[],
): ConversationFold {
  const fold: ConversationFold = {
    items: [...previous.items],
    byId: previous.byId,
    prompts: previous.prompts,
    renderedPromptCmdIds: previous.renderedPromptCmdIds,
    promptedTurnIds: previous.promptedTurnIds,
    currentTurnId: previous.currentTurnId,
    lastCompletedTurnId: previous.lastCompletedTurnId,
    seenTurnIds: previous.seenTurnIds,
    activeTurnId: previous.activeTurnId,
    runningToolsByTurn: previous.runningToolsByTurn,
    runningToolsByCmd: previous.runningToolsByCmd,
    events,
    commandsKey,
    scope: previous.scope,
    frozen: previous.frozen,
    trailingPromptIds: [],
    planSteps: previous.planSteps,
    historyIndex: previous.historyIndex,
    history: previous.history,
    historyItemCount: previous.historyItemCount,
    dirtyFrom: previous.items.length,
  };
  for (const id of previous.trailingPromptIds) {
    const position = fold.items.findIndex((item) => item.id === id);
    if (position >= 0) {
      markFoldDirty(fold, position);
      fold.items.splice(position, 1);
    }
    fold.byId.delete(id);
  }
  void mutableItem;
  foldEventsInto(fold, events, previous.events.length);
  appendUnansweredPrompts(fold, commands);
  return fold;
}

function collectPrompts(
  commands: RemoteCommandRecord[],
): Map<string, RemoteCommandRecord> {
  const prompts = new Map<string, RemoteCommandRecord>();
  for (const command of commands) {
    if (command.receipt?.result?.turn?.id) {
      prompts.set(command.receipt.result.turn.id, command);
    }
  }
  return prompts;
}

function looksLikeStructuredToolInput(value: string): boolean {
  const trimmed = value.trim();
  if (
    trimmed.startsWith("--- ") ||
    trimmed.startsWith("@@") ||
    trimmed.includes("\n@@ ")
  ) {
    return true;
  }
  return (
    trimmed.startsWith("{") &&
    trimmed.endsWith("}") &&
    (trimmed.includes('"old_string"') ||
      trimmed.includes('"new_string"') ||
      trimmed.includes('"questions"'))
  );
}

function splitHistoricalToolValue(value: string): {
  command: string | undefined;
  output: string | undefined;
} {
  const markerIndex = value.indexOf(TOOL_RESULT_MARKER);
  if (markerIndex >= 0) {
    const head = value.slice(0, markerIndex).trim();
    const tail = value.slice(markerIndex + TOOL_RESULT_MARKER.length);
    return {
      command: head || undefined,
      output: tail || undefined,
    };
  }
  if (looksLikeStructuredToolInput(value)) {
    return { command: value, output: undefined };
  }
  return { command: undefined, output: value || undefined };
}

function foldHistoryInto(
  fold: ConversationFold,
  history: Array<Record<string, unknown>>,
  scope: string,
): void {
  let pendingThoughts: string[] = [];
  let pendingThoughtId = "";
  let pendingThoughtRawId: string | undefined;
  const usedIds = new Set<string>();

  const flushThoughts = () => {
    if (pendingThoughts.length === 0) return;
    const thoughtItem: ConversationItem = {
      id: pendingThoughtId,
      kind: "assistant",
      text: `<thinking>${pendingThoughts.join("\n\n")}</thinking>`,
    };
    fold.items.push(thoughtItem);
    usedIds.add(thoughtItem.id);
    if (pendingThoughtRawId && !fold.byId.has(pendingThoughtRawId)) {
      fold.byId.set(pendingThoughtRawId, thoughtItem);
    }
    pendingThoughts = [];
    pendingThoughtId = "";
    pendingThoughtRawId = undefined;
  };

  for (const [index, entry] of history.entries()) {
    const role = entry.role;
    const kind = entry.kind;
    const value =
      typeof entry.text === "string"
        ? entry.text
        : typeof entry.content === "string"
          ? entry.content
          : "";
    const rawId =
      typeof entry.id === "string" && entry.id.length > 0
        ? entry.id
        : undefined;
    const canUseCanonicalId =
      rawId !== undefined && !fold.byId.has(rawId) && !usedIds.has(rawId);
    const entryId = canUseCanonicalId
      ? rawId
      : rawId !== undefined
        ? `${scope}${rawId}-${index}`
        : `${scope}history-${index}`;

    if (kind === "thinking") {
      const trimmed = value.trim();
      if (trimmed) {
        if (pendingThoughts.length === 0) {
          pendingThoughtId = entryId;
          pendingThoughtRawId = canUseCanonicalId ? rawId : undefined;
        }
        pendingThoughts.push(trimmed);
      }
      continue;
    }

    const entryImages = parseWireMessageImages(entry.images);
    if (kind !== "message" && kind !== "tool" && kind !== "status") continue;
    if (!value && !entryImages && kind !== "tool") continue;

    if (
      kind === "message" &&
      role !== "user" &&
      pendingThoughts.length > 0 &&
      !/^\s*<(?:thinking|thought)>/iu.test(value)
    ) {
      const mergedText = `<thinking>${pendingThoughts.join("\n\n")}</thinking>\n\n${value}`;
      pendingThoughts = [];
      pendingThoughtId = "";
      pendingThoughtRawId = undefined;
      const mergedItem: ConversationItem = {
        id: entryId,
        kind: "assistant",
        text: mergedText,
        ...(entryImages ? { images: entryImages } : {}),
      };
      fold.items.push(mergedItem);
      usedIds.add(mergedItem.id);
      if (canUseCanonicalId) fold.byId.set(rawId, mergedItem);
      continue;
    }

    flushThoughts();

    const item: ConversationItem = {
      id: entryId,
      kind: kind === "tool" ? "tool" : role === "user" ? "user" : "assistant",
      text: value,
      ...(entryImages ? { images: entryImages } : {}),
    };
    if (kind === "tool") {
      item.title = typeof entry.label === "string" ? entry.label : "工具调用";
      const split = splitHistoricalToolValue(value);
      item.command = split.command;
      item.output = split.output;
      item.status =
        entry.status === "running" || entry.status === "failed"
          ? entry.status
          : "completed";
      if (
        entry.background === true ||
        (entry.background !== false &&
          item.status === "running" &&
          looksLikeBackgroundTaskOutput(item.output ?? value))
      ) {
        item.background = true;
      }
    }
    fold.items.push(item);
    usedIds.add(item.id);
    if (canUseCanonicalId) fold.byId.set(rawId, item);
  }
  flushThoughts();
  fold.historyItemCount = fold.items.length;
}

function commandPromptPayload(
  command: RemoteCommandRecord,
): { text: string; attachments?: ReadonlyArray<RemoteAttachment> } | null {
  const action = command.command.command;
  if (action.action === "send_prompt") {
    return action;
  }
  if (action.action === "connect" && action.initial_prompt) {
    return action.initial_prompt;
  }
  return null;
}

function isCommandAwaitingTurnStart(
  command: RemoteCommandRecord,
  activeTurnId: string | null,
  seenTurnIds: ReadonlySet<string>,
): boolean {
  if (commandPromptPayload(command) === null) return false;
  const receipt = command.receipt;
  if (receipt === null) return true;
  const acceptedTurnId =
    receipt.status === "accepted" ? receipt.result?.turn?.id : undefined;
  return Boolean(
    acceptedTurnId !== undefined &&
    activeTurnId !== null &&
    acceptedTurnId === activeTurnId &&
    !seenTurnIds.has(acceptedTurnId),
  );
}

function appendUnansweredPrompts(
  fold: ConversationFold,
  commands: RemoteCommandRecord[],
): void {
  fold.trailingPromptIds = [];
  if (commands.length === 0) return;
  let hasAwaiting = false;
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    if (
      isCommandAwaitingTurnStart(cmd, fold.activeTurnId, fold.seenTurnIds) &&
      !fold.renderedPromptCmdIds.has(cmd.command.client_cmd_id)
    ) {
      hasAwaiting = true;
      break;
    }
  }
  if (!hasAwaiting) return;
  const unclaimedLiveUsers = new Map<string, number>();
  for (let i = fold.historyItemCount; i < fold.items.length; i++) {
    const item = fold.items[i]!;
    if (
      item.kind === "user" &&
      fold.byId.has(item.id) &&
      !fold.renderedPromptCmdIds.has(item.id)
    ) {
      const key = userMessageDedupKey(item.text, item.images);
      if (key)
        unclaimedLiveUsers.set(key, (unclaimedLiveUsers.get(key) ?? 0) + 1);
    }
  }
  for (const command of commands) {
    const prompt = commandPromptPayload(command);
    if (prompt === null) continue;
    const receipt = command.receipt;
    const acceptedTurnId =
      receipt?.status === "accepted" ? receipt.result?.turn?.id : undefined;
    if (
      acceptedTurnId !== undefined &&
      (fold.seenTurnIds.has(acceptedTurnId) ||
        fold.byId.has(`user:${acceptedTurnId}`)) &&
      !fold.renderedPromptCmdIds.has(command.command.client_cmd_id)
    ) {
      const { images, nonImageLabels } = extractCommandAttachmentImages(
        prompt.attachments,
      );
      const attNames = nonImageLabels.join(" ");
      const fullText = [attNames, prompt.text]
        .filter((part) => part && part.trim().length > 0)
        .join("\n");
      const key = userMessageDedupKey(fullText, images);
      const cur = key ? (unclaimedLiveUsers.get(key) ?? 0) : 0;
      if (cur > 0) unclaimedLiveUsers.set(key, cur - 1);
      continue;
    }
    if (
      isCommandAwaitingTurnStart(
        command,
        fold.activeTurnId,
        fold.seenTurnIds,
      ) &&
      !(
        acceptedTurnId !== undefined && fold.byId.has(`user:${acceptedTurnId}`)
      ) &&
      !fold.renderedPromptCmdIds.has(command.command.client_cmd_id)
    ) {
      const { images, nonImageLabels } = extractCommandAttachmentImages(
        prompt.attachments,
      );
      const attNames = nonImageLabels.join(" ");
      const fullText = [attNames, prompt.text]
        .filter((part) => part && part.trim().length > 0)
        .join("\n");
      if (fullText || images) {
        const key = userMessageDedupKey(fullText, images);
        const liveMatches = key ? (unclaimedLiveUsers.get(key) ?? 0) : 0;
        if (liveMatches > 0) {
          unclaimedLiveUsers.set(key, liveMatches - 1);
          continue;
        }
        const id = command.command.client_cmd_id;
        fold.items.push({
          id,
          kind: "user",
          text: fullText,
          ...(images ? { images } : {}),
        });
        fold.trailingPromptIds.push(id);
      }
    }
  }
}

export function settledConversationItems(
  items: ConversationItem[],
  events: RemoteEvent[],
  commands: RemoteCommandRecord[],
  activeTurnId: string | null = null,
): ConversationItem[] {
  if (commands.length === 0) return items;
  let needsSeenTurnIds = false;
  let hasNullReceipt = false;
  for (const command of commands) {
    if (commandPromptPayload(command) === null) continue;
    const receipt = command.receipt;
    if (receipt === null) {
      hasNullReceipt = true;
    } else if (
      activeTurnId !== null &&
      receipt.status === "accepted" &&
      receipt.result?.turn?.id === activeTurnId
    ) {
      needsSeenTurnIds = true;
      break;
    }
  }
  if (!needsSeenTurnIds && !hasNullReceipt) return items;

  const seenTurnIds = new Set<string>();
  if (needsSeenTurnIds) {
    const start = lastHistoryIndexIn(events) + 1;
    for (let i = start; i < events.length; i++) {
      const p = events[i]!.payload.event?.raw?.params ?? {};
      const tid = extractEventTurnId(p);
      if (tid) seenTurnIds.add(tid);
    }
  }
  const pendingIds = new Set<string>();
  for (const command of commands) {
    if (isCommandAwaitingTurnStart(command, activeTurnId, seenTurnIds)) {
      pendingIds.add(command.command.client_cmd_id);
    }
  }
  if (pendingIds.size === 0) return items;
  return items.filter((item) => !pendingIds.has(item.id));
}

export function latestPlanStepsForScope(scope: string): PlanStepEntry[] {
  return transcriptCaches.get(scope)?.fold.planSteps ?? [];
}
