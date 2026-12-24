import {
  dispatchRemoteCommand, fetchRemoteEvents, fetchRemoteEventsPage, fetchRemoteSessionDetail, mergeTranscriptEvents,
  type RemoteCommandRecord, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { extractEventTurnId } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import { interruptedTurnIds } from '../lib/remoteFollowUps';
import {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, historyFetchWindow, resolveAutoPreviewPlan,
  shouldRejectRegressiveBackgroundSnapshot, type AutoPreviewPlan, type HistoryItem,
} from './agentHubDiff';
import { sameEventValue } from './agentHubEventCompare';
import type { CachedRemoteSessionEntry } from './agentHubPreload';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export type HistorySource = () => {
  runners: readonly RemoteRunnerInfo[];
  streamConnected?: boolean;
  sessions: readonly RemoteSessionInfo[];
  alreadyPreviewed: Set<string>;
};

export function shouldWaitForInitialSnapshot(params: {
  hasHistory: boolean;
  hasPendingCmd: boolean;
  bound: boolean;
  sessionExecutionState?: string;
  bindingExecutionState?: string;
  isRunning: boolean;
}): boolean {
  if (params.hasHistory) return false;
  return Boolean(
    params.hasPendingCmd ||
    params.bound ||
    params.sessionExecutionState === 'connecting' ||
    params.bindingExecutionState === 'connecting' ||
    params.isRunning,
  );
}

export function isAcceptedReceiptForTarget(
  target: ActiveRemoteTarget | null,
  runnerId: string,
  receipt?: { status?: string; result?: { binding?: { hub_session_id?: string } } } | null,
): boolean {
  if (!target || target.runnerId !== runnerId || !receipt) return false;
  const receiptHub = receipt.result?.binding?.hub_session_id;
  if (receiptHub && receiptHub !== target.hubSessionId) return false;
  return receipt.status === 'accepted' || receipt.status === 'succeeded';
}

export function hasLoadedHistory(events: readonly RemoteEventEnvelope[]) {
  return hasTranscriptContent(events) || events.some(frame => interruptedTurnIds(toCoreRemoteEvent(frame).payload.event).length > 0);
}

interface PendingHistoryRetryState {
  key: string;
  count: number;
}

export interface HistoryRetryDecision {
  outcome?: 'loading' | 'failed';
  failureReason?: string;
  retry?: { next: PendingHistoryRetryState; delayMs: number };
  reset?: boolean;
}

export function planHistoryRetry(
  prev: PendingHistoryRetryState,
  targetKey: string,
): { next: PendingHistoryRetryState; delayMs: number } | null {
  const count = prev.key === targetKey ? prev.count + 1 : 1;
  if (count > 5) return null;
  return {
    next: { key: targetKey, count },
    delayMs: count === 1 ? 900 : 1_500,
  };
}

export function resolveFailedHistoryRetry(
  prev: PendingHistoryRetryState,
  targetKey: string,
  partialPageDisplayed: boolean,
): HistoryRetryDecision {
  if (!partialPageDisplayed && prev.key !== targetKey) return {};
  const retry = planHistoryRetry(prev, targetKey);
  return retry ? { retry } : { outcome: 'failed' };
}

export function resolveLoadedHistoryRetry(
  prev: PendingHistoryRetryState,
  targetKey: string,
  detail: { binding?: { provider_session_id?: string | null; execution_state?: string } | null } | null,
  commands: readonly RemoteCommandRecord[],
  current: RemoteSessionInfo | undefined,
  merged: readonly RemoteEventEnvelope[],
): HistoryRetryDecision {
  const hasPendingCmd = commands.some(command => !command.receipt);
  const bound = Boolean(detail?.binding?.provider_session_id || current?.providerSessionId);
  const awaitingInitialSnapshot = shouldWaitForInitialSnapshot({
    hasHistory: hasLoadedHistory(merged),
    hasPendingCmd,
    bound,
    sessionExecutionState: current?.executionState,
    bindingExecutionState: detail?.binding?.execution_state,
    isRunning: isRemoteSessionRunning(current),
  });
  if (hasPendingCmd || awaitingInitialSnapshot) {
    const retry = planHistoryRetry(prev, targetKey);
    if (retry) return { retry, outcome: awaitingInitialSnapshot ? 'loading' : undefined };
    if (awaitingInitialSnapshot && (bound || !detail?.binding)) {
      return { outcome: 'failed', failureReason: '等待工作站同步会话超时，请重试' };
    }
    return {};
  }
  return prev.key === targetKey ? { reset: true } : {};
}

export function applyHistoryRetryDecision(
  decision: HistoryRetryDecision,
  retryRef: { current: PendingHistoryRetryState },
  timers: { schedule: (key: string, fn: () => void, ms: number) => void; cancel: (key: string) => void },
  targetKey: string,
  onRetry: () => void,
): { outcome?: 'loading' | 'failed'; failureReason?: string } {
  if (decision.retry) {
    retryRef.current = decision.retry.next;
    timers.schedule(`pending-hist:${targetKey}`, onRetry, decision.retry.delayMs);
  } else if (decision.reset) {
    retryRef.current = { key: '', count: 0 };
    timers.cancel(`pending-hist:${targetKey}`);
  }
  return { outcome: decision.outcome, failureReason: decision.failureReason };
}

export async function readRemoteHistory(
  target: ActiveRemoteTarget,
  cached: CachedRemoteSessionEntry | null,
  signal: AbortSignal,
  source: HistorySource,
  onPage?: (events: RemoteEventEnvelope[], cursor: number) => void,
  preferLocal = false,
  backgroundPreload = false,
  reconcileGap = false,
) {
  const { runnerId, hubSessionId } = target;
  const context = source();
  const session = context.sessions.find(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId);
  let local = context.runners.some(runner => runner.id === runnerId && runner.localDirect);
  let gateway = Boolean(local && session?.gatewayHistory && context.streamConnected);
  const hasHistory = hasLoadedHistory(cached?.events ?? []);
  const skipLocalBounce = gateway && cached && !cached.direct && hasHistory && Date.now() - cached.fetchedAt < 15_000;
  if (local && session?.providerSessionId && !skipLocalBounce && (preferLocal || !hasHistory)) {
    const page = await fetchRemoteEventsPage(runnerId, hubSessionId, 0, undefined, signal, {
      provider: session.agent, providerSessionId: session.providerSessionId, snapshotOnly: true,
    }, false, backgroundPreload).catch(() => null);
    if (signal.aborted) return null;
    const snapshot = page?.data?.local_direct && page.data.events?.[0];
    if (snapshot && hasLoadedHistory([snapshot])) {
      return {
        detail: null, events: [{ ...snapshot, cursor: 0 }], truncatedReset: false, direct: true, reconcile: gateway,
        commands: cached?.commands ?? [], cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
      };
    }
  }
  const readDetail = async () => {
    const response = await fetchRemoteSessionDetail(runnerId, hubSessionId, signal, gateway, backgroundPreload).catch(() => null);
    return response?.ok ? response.data : null;
  };
  let detail = await readDetail();
  if (detail?.local_direct) local = true;
  if (gateway && !signal.aborted && (!detail || detail.resume?.transcript === null)) {
    gateway = false;
    detail = await readDetail();
  }
  if (signal.aborted) return null;
  const knownCommands = cached?.commands;
  const visibleItems = gateway ? extractSnapshotItemsArray(cached?.events.findLast(event => extractSnapshotItemsArray(event))) : null;
  if ((local && !gateway) || cached?.direct) cached = null;
  const preview = async (plan: AutoPreviewPlan) => {
    context.alreadyPreviewed.add(plan.previewKey);
    const result = await dispatchRemoteCommand(runnerId, hubSessionId, plan.hostGen, plan.command, undefined,
      AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
    if (!result.ok) context.alreadyPreviewed.delete(plan.previewKey);
    return result.ok;
  };
  const plan = backgroundPreload || detail?.commands?.some(command => !command.receipt) ? null : resolveAutoPreviewPlan({
    ...context, target, detail, mergedCount: hasHistory ? 1 : 0,
  });
  const missingSnapshot = detail?.binding && detail.resume?.transcript === null;
  if (plan && missingSnapshot && await preview(plan) && !signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (signal.aborted) return null;
    detail = await readDetail() ?? detail;
  }
  if (signal.aborted) return null;
  let range = historyFetchWindow(cached, detail);
  const resumeTranscript = detail?.resume?.transcript;
  if (
    !reconcileGap &&
    cached && !cached.direct && detail && typeof detail.cursor === 'number' &&
    detail.cursor > 0 && detail.cursor === cached.cursorMeta.lastPolledGlobalCursor &&
    cached.cursorMeta.replayEpoch === detail.replay_epoch &&
    range.existingEvents === cached.events && range.startCursor === cached.cursorMeta.cursor &&
    hasHistory &&
    !(typeof resumeTranscript === 'number' && resumeTranscript > cached.cursorMeta.cursor) &&
    (cached.events.at(-1)?.cursor ?? 0) <= cached.cursorMeta.cursor
  ) {
    return {
      detail, events: cached.events, truncatedReset: false, direct: false,
      commands: detail.commands ?? cached.commands,
      cursorMeta: {
        cursor: cached.cursorMeta.cursor,
        lastPolledGlobalCursor: detail.cursor,
        replayEpoch: detail.replay_epoch ?? cached.cursorMeta.replayEpoch,
      },
    };
  }
  const readEvents = () => fetchRemoteEvents(runnerId, hubSessionId, range.startCursor, {
    signal, existingEvents: range.existingEvents, onPage: local && !gateway ? undefined : onPage,
    epoch: detail?.replay_epoch, resume: detail?.resume, gateway, lowPriority: backgroundPreload,
    provider: detail?.provider || session?.agent,
    providerSessionId: detail?.binding?.provider_session_id || session?.providerSessionId,
  });
  let result = await readEvents();
  if (gateway && !signal.aborted && !hasLoadedHistory(result.data?.events ?? [])) {
    gateway = false;
    detail = await readDetail();
    range = historyFetchWindow(null, detail);
    result = await readEvents();
  }
  if (!result.data || signal.aborted) return null;
  if (plan && !missingSnapshot && detail?.binding && !hasLoadedHistory(result.data.events)) void preview(plan);
  const { cursor, truncatedReset } = result.data;
  const events = gateway && visibleItems && !truncatedReset
    ? result.data.events.map(event => keepVisibleWindow(event, visibleItems))
    : result.data.events;
  const direct = local && !gateway;
  const snapshot = direct && events.length === 1 && extractSnapshotItemsArray(events[0]);
  const verifiedCursor = truncatedReset ? cursor : Math.max(range.httpCursor, cursor);
  return {
    detail, events: snapshot ? [{ ...events[0]!, cursor: 0 }] : events, truncatedReset, direct,
    commands: direct && knownCommands ? knownCommands : detail?.commands ?? knownCommands ?? [],
    cursorMeta: {
      cursor: direct ? 0 : verifiedCursor,
      lastPolledGlobalCursor: detail?.cursor ?? cached?.cursorMeta.lastPolledGlobalCursor ?? -1,
      replayEpoch: detail?.replay_epoch,
    },
  };
}

// The gateway trims tool output. Keep the visible local window when it confirms
// the same answer, but take the gateway cursor, binding and all later events.
function keepVisibleWindow(frame: RemoteEventEnvelope, items: HistoryItem[]) {
  const remote = extractSnapshotItemsArray(frame);
  const last = items.at(-1);
  const answer = remote?.at(-1);
  if (remote?.length !== items.length || !last?.turn_id || last.phase !== 'final_answer' ||
      answer?.phase !== last.phase || answer.turn_id !== last.turn_id || answer.text !== last.text) return frame;
  const event = toCoreRemoteEvent(frame).payload.event!;
  const raw = { ...event.raw, params: { ...event.raw?.params, items } };
  return { ...frame, payload: { ...frame.payload, event: { ...event, raw } } };
}

// Legacy snapshots may omit message IDs. Match only within the same turn so identical
// replies to different prompts remain distinct.
function confirmedMessageIndex(events: RemoteEventEnvelope[], items: HistoryItem[]) {
  return events.findLastIndex(frame => {
    const event = toCoreRemoteEvent(frame).payload.event;
    if (event?.kind !== 'item/completed') return false;
    const params = event.raw?.params;
    const item = params?.item as { id?: string; type?: string; text?: string } | undefined;
    if (!params || !item || (item.type !== 'agentMessage' && item.type !== 'userMessage')) return false;
    const turn = extractEventTurnId(params);
    const role = item.type === 'agentMessage' ? 'assistant' : 'user';
    return items.some(entry => (item.id && entry.id === item.id) ||
      (turn && entry.turn_id === turn && entry.role === role && item.text && entry.text === item.text));
  });
}

function hasNonEmptyBody(entry: HistoryItem, expectTextOrOutput: boolean): boolean {
  const hasText = typeof entry.text === 'string' && entry.text.trim().length > 0;
  const hasOutput = typeof entry.output === 'string' && entry.output.trim().length > 0;
  if (hasText || hasOutput) return true;
  return !expectTextOrOutput && entry.kind === 'tool';
}

function snapshotConfirmsStreamingTail(
  before: HistoryItem[] | null,
  after: HistoryItem[],
  missing: RemoteEventEnvelope[],
): boolean {
  const streamTurns = new Set<string>();
  const streamItemIds = new Set<string>();
  let streamDeltaText = '';
  for (const frame of missing) {
    const params = toCoreRemoteEvent(frame).payload.event?.raw?.params;
    if (!params) continue;
    const turnId = extractEventTurnId(params);
    if (turnId) streamTurns.add(turnId);
    const item = params.item as { id?: string } | undefined;
    const itemId = item?.id
      ?? (typeof params.itemId === 'string' ? params.itemId : undefined)
      ?? (typeof params.item_id === 'string' ? params.item_id : undefined);
    if (itemId) streamItemIds.add(itemId);
    if (typeof params.delta === 'string') streamDeltaText += params.delta;
  }
  const hasDelta = streamDeltaText.trim().length > 0;

  if (streamItemIds.size > 0) {
    for (const entry of after) {
      if (!entry.id || !streamItemIds.has(entry.id)) continue;
      const prior = before?.find(item => item.id === entry.id);
      if (!prior && hasNonEmptyBody(entry, hasDelta)) return true;
      if (prior && !sameEventValue(entry, prior)) return true;
    }
  }

  if (streamTurns.size > 0) {
    for (const turnId of streamTurns) {
      const afterTurnAssistants = after.filter(item => item.turn_id === turnId && item.role === 'assistant' && item.text?.trim());
      if (afterTurnAssistants.length) {
        const beforeTurnAssistants = before?.filter(item => item.turn_id === turnId && item.role === 'assistant' && item.text?.trim()) ?? [];
        if (afterTurnAssistants.length > beforeTurnAssistants.length) return true;
        const lastAfter = afterTurnAssistants.at(-1);
        const lastBefore = beforeTurnAssistants.at(-1);
        if (lastAfter && lastBefore && !sameEventValue(lastAfter, lastBefore)) return true;
      }
      const afterTurnTools = after.filter(item => item.turn_id === turnId && item.kind === 'tool');
      if (afterTurnTools.length) {
        const beforeTurnTools = before?.filter(item => item.turn_id === turnId && item.kind === 'tool') ?? [];
        const lastAfterTool = afterTurnTools.at(-1)!;
        const lastBeforeTool = beforeTurnTools.at(-1);
        if (afterTurnTools.length > beforeTurnTools.length && hasNonEmptyBody(lastAfterTool, hasDelta)) return true;
        if (lastBeforeTool && !sameEventValue(lastAfterTool, lastBeforeTool)) return true;
      }
    }
    if (before) {
      const beforeTurns = new Set(before.map(item => item.turn_id).filter((id): id is string => Boolean(id)));
      const lastAfterTurn = after.findLast(item => item.turn_id)?.turn_id;
      if (lastAfterTurn && !beforeTurns.has(lastAfterTurn) && !streamTurns.has(lastAfterTurn)) return true;
    }
    return false;
  }

  if (streamItemIds.size > 0) {
    if (before) {
      const beforeIds = new Set(before.map(item => item.id).filter((id): id is string => Boolean(id)));
      const lastAfterMsg = after.findLast(item =>
        (item.role === 'assistant' && item.text?.trim()) || (item.kind === 'tool' && hasNonEmptyBody(item, hasDelta)),
      );
      if (lastAfterMsg?.id && !beforeIds.has(lastAfterMsg.id)) return true;
    }
    return false;
  }

  const trimmedDelta = streamDeltaText.trim();
  if (!before) {
    return Boolean(trimmedDelta && after.some(item =>
      (item.role === 'assistant' && item.text?.includes(trimmedDelta)) ||
      (item.kind === 'tool' && (item.output?.includes(trimmedDelta) || item.text?.includes(trimmedDelta))),
    ));
  }
  const beforeOutputs = before.filter(item => (item.role === 'assistant' && item.text?.trim()) || item.kind === 'tool');
  const afterOutputs = after.filter(item => (item.role === 'assistant' && item.text?.trim()) || item.kind === 'tool');
  if (afterOutputs.length > beforeOutputs.length) return true;
  const lastBefore = beforeOutputs.at(-1);
  const lastAfter = afterOutputs.at(-1);
  return Boolean(lastAfter && (!lastBefore || !sameEventValue(lastAfter, lastBefore)));
}

function missingStreamContent(events: RemoteEventEnvelope[], snapshot: RemoteEventEnvelope) {
  const after = extractSnapshotItemsArray(snapshot);
  if (!after) return false;
  const index = events.findLastIndex(event => extractSnapshotItemsArray(event));
  if (index >= 0 && index === events.length - 1) return false;
  const tail = index < 0 ? events : events.slice(index + 1);
  if (!hasTranscriptContent(tail)) return false;
  const missing = tail.slice(confirmedMessageIndex(tail, after) + 1);
  if (!hasTranscriptContent(missing)) return false;
  const before = index >= 0 ? extractSnapshotItemsArray(events[index]) : null;
  if (before && sameEventValue(before, after)) return true;
  const completed = missing.some(frame => toCoreRemoteEvent(frame).payload.event?.kind === 'item/completed');
  if (!completed) return !snapshotConfirmsStreamingTail(before, after, missing);
  if (!before) return true;
  const lastTurn = after.findLast(item => item.turn_id)?.turn_id;
  if (lastTurn && before.some(item => item.turn_id === lastTurn)) return true;
  if (!lastTurn) {
    const beforeKeys = new Set(before.map(item => item.id || `${item.role ?? ''}:${item.text ?? ''}`));
    const hasNewMessage = after.some(item => item.kind !== 'tool' && !beforeKeys.has(item.id || `${item.role ?? ''}:${item.text ?? ''}`));
    if (!hasNewMessage) return true;
  }
  return false;
}

export function mergeStreamFrames(
  cached: CachedRemoteSessionEntry | null | undefined, events: RemoteEventEnvelope[], incoming: RemoteEventEnvelope[],
) {
  if (cached?.direct && events[0]?.cursor !== 0) return events;
  let turn = finalAnswerTurn(events);
  const cursor = cached?.cursorMeta.cursor ?? 0;
  if (!turn && !incoming.some(frame => extractSnapshotItemsArray(frame))) return mergeTranscriptEvents(events, incoming, cursor);
  let fresh: RemoteEventEnvelope[] = [];
  let merged = events;
  for (const frame of incoming) {
    const event = toCoreRemoteEvent(frame).payload.event;
    if (event?.kind === 'history/snapshot') {
      // A completed message and a late snapshot can arrive in one animation frame.
      merged = mergeTranscriptEvents(merged, fresh, cursor);
      fresh = [];
      if (missingStreamContent(merged, frame) || shouldRejectRegressiveBackgroundSnapshot(merged, [frame], cached?.direct)) continue;
      const items = extractSnapshotItemsArray(merged.findLast(entry => extractSnapshotItemsArray(entry)));
      merged = mergeTranscriptEvents(merged, [items ? keepVisibleWindow(frame, items) : frame], cursor);
      turn = finalAnswerTurn(merged);
      continue;
    }
    const params = event?.raw?.params;
    if (turn && params && extractEventTurnId(params) === turn &&
        (event?.kind === 'turn/started' || event?.kind.startsWith('item/'))) continue;
    fresh.push(frame);
  }
  return fresh.length ? mergeTranscriptEvents(merged, fresh, cursor) : merged;
}

export function mergeHistoryWithLiveEvents(
  result: NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>,
  previous: CachedRemoteSessionEntry | null,
  live: RemoteEventEnvelope[],
) {
  const { events: history, detail, direct, truncatedReset, cursorMeta } = result;
  if (!live.length || truncatedReset) return history;
  if (direct) {
    // Local snapshots have no gateway watermark. A read started before the last stream
    // update cannot supersede it. Keep the live cache and its cursor together.
    const index = live.findLastIndex(event => extractSnapshotItemsArray(event));
    if (index >= 0 && previous?.events !== live) return null;
    if (history[0]?.cursor !== 0) return history;
    if (index >= 0) return missingStreamContent(live, history[0]) ? null : history;
    // A cold read may be the first base for an already streaming answer.
    const through = confirmedMessageIndex(live, extractSnapshotItemsArray(history[0]) ?? []);
    return mergeStreamFrames(null, history, live.slice(through + 1));
  }
  const epoch = previous?.cursorMeta.replayEpoch;
  if (epoch && detail && epoch !== detail.replay_epoch) return history;
  if (live === history) return history;
  if (previous?.direct && live[0]?.cursor !== 0) return history;
  const merged = mergeTranscriptEvents(history, live, cursorMeta.cursor);
  const last = merged.at(-1);
  return last && missingStreamContent(live, last) ? null : merged;
}
