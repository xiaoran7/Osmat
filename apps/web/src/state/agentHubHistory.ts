import {
  dispatchRemoteCommand, fetchRemoteEvents, fetchRemoteEventsPage, fetchRemoteSessionDetail, foldRemoteEvents, mergeTranscriptEvents,
  type RemoteCommandRecord, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo, type SnapshotBindingUpdate,
} from '../lib/agenthubRemoteClient';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { extractEventTurnId, latestContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import { interruptedTurnIds } from '../lib/remoteFollowUps';
import {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, historyFetchWindow, resolveAutoPreviewPlan,
  resolveEffectiveBindingStateAtMs, shouldRejectRegressiveBackgroundSnapshot, type AutoPreviewPlan, type HistoryItem,
} from './agentHubDiff';
import { hasLoadedSnapshot, isToolItemPayload } from './agentHubSnapshotGuard';
import { sameEventValue } from './agentHubEventCompare';
import { cachePreparedTranscript, peekRemoteSession, type CachedRemoteSessionEntry } from './agentHubPreload';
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

export function shouldPreferLocalBackgroundPoll(params: {
  session: Pick<RemoteSessionInfo, 'agent' | 'controlConnected'> | null | undefined;
  runner: Pick<RemoteRunnerInfo, 'localDirect'> | null | undefined;
  activeSessionRunning: boolean;
  events: readonly RemoteEventEnvelope[];
}): boolean {
  if (params.session?.agent !== 'codex' || !params.runner?.localDirect) return false;
  if (!params.session.controlConnected) return true;
  return !params.activeSessionRunning && !finalAnswerTurn(params.events);
}

export function canReadPureLocalHistory(
  target: ActiveRemoteTarget,
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[],
  sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId'>[],
): boolean {
  if (!runners.some(runner => runner.id === target.runnerId && runner.localDirect)) return false;
  return Boolean(sessions.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId)?.providerSessionId);
}

export function resolveActiveContextUsage(
  activeSession: RemoteSessionInfo | null,
  activeRunner: RemoteRunnerInfo | null,
  activeTarget: ActiveRemoteTarget | null,
  historyVisible: boolean,
  activeEvents: readonly RemoteEventEnvelope[],
) {
  if (!activeSession) return null;
  const candidate = activeRunner?.candidates.find(item => item.providerSessionId === activeSession.providerSessionId);
  const events = activeTarget && historyVisible ? activeEvents.map(toCoreRemoteEvent) : [];
  return latestContextUsage(events, candidate ? {
    provider_session_id: candidate.providerSessionId, workspace_path: candidate.workspacePath,
    title: candidate.title, context_used_tokens: candidate.contextUsed, context_window_tokens: candidate.contextWindow,
  } : null);
}

export function resolveActiveFoldedTranscript(
  activeTarget: ActiveRemoteTarget | null,
  historyVisible: boolean,
  activeSession: Pick<RemoteSessionInfo, 'currentTurnId'> | null,
  activeEvents: RemoteEventEnvelope[],
  activeCommands: RemoteCommandRecord[],
) {
  if (!activeTarget || !historyVisible) {
    return { items: [], pendingApprovals: [], pendingQuestions: [], planSteps: [], nativeCommands: undefined, retry: undefined, interruptedTurns: undefined };
  }
  const cached = peekRemoteSession(activeTarget);
  const turn = activeSession?.currentTurnId ?? null;
  if (cached?.prepared?.turn === turn && cached.events === activeEvents && cached.commands === activeCommands) {
    return cached.prepared.transcript;
  }
  const folded = foldRemoteEvents(activeEvents, activeTarget.hubSessionId, activeCommands, turn, cached?.retries);
  cachePreparedTranscript(activeTarget.runnerId, activeTarget.hubSessionId, activeEvents, activeCommands, turn, folded);
  return folded;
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
  if (!retry) return { outcome: 'failed' };
  return partialPageDisplayed ? { retry } : { retry, outcome: 'loading' };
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
  rateLimitOpts?: { localOnly?: boolean; onRateLimited?: (retryAfterMs: number) => void },
) {
  const { runnerId, hubSessionId } = target;
  const localOnly = Boolean(rateLimitOpts?.localOnly);
  const onRateLimited = rateLimitOpts?.onRateLimited;
  const context = source();
  const session = context.sessions.find(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId);
  let local = context.runners.some(runner => runner.id === runnerId && runner.localDirect);
  let gateway = Boolean(!localOnly && local && session?.gatewayHistory && context.streamConnected);
  const hasHistory = hasLoadedHistory(cached?.events ?? []);
  const skipLocalBounce = gateway && cached && !cached.direct && hasHistory && Date.now() - cached.fetchedAt < 15_000;
  if (local && session?.providerSessionId && !skipLocalBounce && (localOnly || preferLocal || !hasHistory)) {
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
  if (localOnly) return null;
  const readDetail = async () => {
    const response = await fetchRemoteSessionDetail(runnerId, hubSessionId, signal, gateway, backgroundPreload).catch(() => null);
    if (response?.status === 429 && typeof response.retryAfterMs === 'number' && response.retryAfterMs > 0) {
      onRateLimited?.(response.retryAfterMs);
    }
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
  if (result.status === 429 && typeof result.retryAfterMs === 'number' && result.retryAfterMs > 0) {
    onRateLimited?.(result.retryAfterMs);
  }
  if (gateway && !signal.aborted && !hasLoadedHistory(result.data?.events ?? [])) {
    gateway = false;
    detail = await readDetail();
    range = historyFetchWindow(null, detail);
    result = await readEvents();
    if (result.status === 429 && typeof result.retryAfterMs === 'number' && result.retryAfterMs > 0) {
      onRateLimited?.(result.retryAfterMs);
    }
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

function isCompletedMessageItem(item: Record<string, unknown> | undefined): boolean {
  return Boolean(item && (item.type === 'agentMessage' || item.type === 'userMessage'));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function normalizeArgsString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) return null;
        return canonicalJson(parsed);
      }
    } catch {
      // Fall through to raw trimmed string when not valid JSON.
    }
  }
  return trimmed;
}

function toolNameTokens(value: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) names.add(v.trim());
  };
  push(value.label);
  push(value.title);
  push(value.toolName);
  push(value.name);
  push(value.tool);
  const server = typeof value.server === 'string' && value.server.trim() ? value.server.trim() : '';
  const toolPart = [value.tool, value.name, value.toolName].find(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  )?.trim();
  if (server && toolPart) names.add(`${server} · ${toolPart}`);
  return names;
}

function toolArgsSignature(value: Record<string, unknown>, isSnapshotEntry: boolean): string | null {
  if (typeof value.command === 'string' && value.command.trim()) {
    return normalizeArgsString(value.command);
  }
  if (typeof value.input === 'string' && value.input.trim()) {
    return normalizeArgsString(value.input);
  }
  if (value.input && typeof value.input === 'object') {
    const inputObj = value.input as Record<string, unknown>;
    if (typeof inputObj.command === 'string' && inputObj.command.trim()) {
      return normalizeArgsString(inputObj.command);
    }
    if (Array.isArray(value.input) ? value.input.length > 0 : Object.keys(inputObj).length > 0) {
      return canonicalJson(value.input);
    }
  }
  if (typeof value.arguments === 'string' && value.arguments.trim()) {
    return normalizeArgsString(value.arguments);
  }
  if (value.arguments && typeof value.arguments === 'object') {
    if (Array.isArray(value.arguments) ? value.arguments.length > 0 : Object.keys(value.arguments as Record<string, unknown>).length > 0) {
      return canonicalJson(value.arguments);
    }
  }
  if (typeof value.path === 'string' && value.path.trim()) {
    return value.path.trim();
  }
  if (isSnapshotEntry && typeof value.text === 'string' && value.text.trim()) {
    const text = value.text.trim();
    const markerIdx = text.indexOf('\n--- ');
    if (markerIdx > 0) return normalizeArgsString(text.slice(0, markerIdx));
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      return normalizeArgsString(text);
    }
  }
  return null;
}

function toolIdentityMatches(item: Record<string, unknown>, entry: HistoryItem): boolean {
  const itemArgs = toolArgsSignature(item, false);
  const entryArgs = toolArgsSignature(entry as Record<string, unknown>, true);
  if (itemArgs !== entryArgs) return false;
  const itemNames = toolNameTokens(item);
  const entryNames = toolNameTokens(entry as Record<string, unknown>);
  if (itemNames.size > 0 && entryNames.size > 0) {
    for (const name of itemNames) {
      if (entryNames.has(name)) return true;
    }
    return false;
  }
  return itemArgs !== null;
}

// Legacy snapshots may omit message/tool IDs. Match only within the same turn,
// never override explicitly differing non-empty tool IDs, and claim snapshot tool
// entries 1-to-1 so repeated same-turn calls are not collapsed into one entry.
function confirmedMessageIndex(
  events: RemoteEventEnvelope[],
  items: HistoryItem[],
  before?: HistoryItem[] | null,
): number {
  const claimedToolIndices = new Set<number>();
  if (before?.length) {
    for (const prevEntry of before) {
      if (prevEntry.kind !== 'tool' || prevEntry.status === 'running') continue;
      if (prevEntry.id) {
        const byId = items.findIndex((entry, idx) =>
          !claimedToolIndices.has(idx) && entry.kind === 'tool' && entry.status !== 'running' && entry.id === prevEntry.id,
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

  let lastConfirmed = -1;
  for (let i = 0; i < events.length; i++) {
    const event = toCoreRemoteEvent(events[i]!).payload.event;
    if (event?.kind !== 'item/completed') continue;
    const params = event.raw?.params;
    const item = params?.item as Record<string, unknown> | undefined;
    if (!params || !item) continue;
    const turn = extractEventTurnId(params);
    const itemId =
      (typeof item.id === 'string' && item.id ? item.id : undefined)
      ?? (typeof params.itemId === 'string' && params.itemId ? params.itemId : undefined)
      ?? (typeof params.item_id === 'string' && params.item_id ? params.item_id : undefined);
    if (isCompletedMessageItem(item)) {
      const role = item.type === 'agentMessage' ? 'assistant' : 'user';
      const text = typeof item.text === 'string' ? item.text : '';
      const matched = items.some(entry => (itemId && entry.id === itemId) ||
        (turn && entry.turn_id === turn && entry.role === role && text && entry.text === text));
      if (matched) lastConfirmed = i;
      continue;
    }
    if (!isToolItemPayload(item)) continue;
    if (itemId) {
      const byId = items.findIndex(entry =>
        entry.kind === 'tool' && entry.status !== 'running' && entry.id === itemId,
      );
      if (byId >= 0) {
        claimedToolIndices.add(byId);
        lastConfirmed = i;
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
      lastConfirmed = i;
    }
  }
  return lastConfirmed;
}

function hasNonEmptyBody(entry: HistoryItem): boolean {
  if (entry.kind === 'tool') return true;
  const hasText = typeof entry.text === 'string' && entry.text.trim().length > 0;
  const hasOutput = typeof entry.output === 'string' && entry.output.trim().length > 0;
  return hasText || hasOutput;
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

  if (streamItemIds.size > 0) {
    for (const entry of after) {
      if (!entry.id || !streamItemIds.has(entry.id)) continue;
      const prior = before?.find(item => item.id === entry.id);
      if (!prior && hasNonEmptyBody(entry)) return true;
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
        if (afterTurnTools.length > beforeTurnTools.length && hasNonEmptyBody(lastAfterTool)) return true;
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
        (item.role === 'assistant' && item.text?.trim()) || (item.kind === 'tool' && hasNonEmptyBody(item)),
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

function historyEntryKey(item: HistoryItem): string {
  return item.id || `${item.kind ?? ''}:${item.role ?? ''}:${item.label ?? item.title ?? item.command ?? ''}:${item.text ?? ''}`;
}

function missingStreamContent(events: RemoteEventEnvelope[], snapshot: RemoteEventEnvelope) {
  const after = extractSnapshotItemsArray(snapshot);
  if (!after) return false;
  const index = events.findLastIndex(event => extractSnapshotItemsArray(event));
  if (index >= 0 && index === events.length - 1) return false;
  const tail = index < 0 ? events : events.slice(index + 1);
  if (!hasTranscriptContent(tail)) return false;
  const before = index >= 0 ? extractSnapshotItemsArray(events[index]) : null;
  const missing = tail.slice(confirmedMessageIndex(tail, after, before) + 1);
  if (!hasTranscriptContent(missing)) return false;
  if (before && sameEventValue(before, after)) return true;
  const completed = missing.some(frame => toCoreRemoteEvent(frame).payload.event?.kind === 'item/completed');
  if (!completed) return !snapshotConfirmsStreamingTail(before, after, missing);
  if (!before) return true;
  const lastTurn = after.findLast(item => item.turn_id)?.turn_id;
  if (lastTurn && before.some(item => item.turn_id === lastTurn)) return true;
  if (lastTurn && missing.some(frame => {
    const ev = toCoreRemoteEvent(frame).payload.event;
    return ev?.kind === 'item/completed' && ev.raw?.params && extractEventTurnId(ev.raw.params) === lastTurn;
  })) return true;
  if (!lastTurn) {
    const hasCompletedMessage = missing.some(frame => {
      const event = toCoreRemoteEvent(frame).payload.event;
      return event?.kind === 'item/completed' && isCompletedMessageItem(event.raw?.params?.item as Record<string, unknown> | undefined);
    });
    const beforeKeys = new Set(before.map(historyEntryKey));
    const hasNewEntry = after.some(item =>
      (!hasCompletedMessage || item.kind !== 'tool') && !beforeKeys.has(historyEntryKey(item)),
    );
    if (!hasNewEntry) return true;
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
  if (!truncatedReset && merged.length === 0 && hasTranscriptContent(live)) return null;
  const lastSnapshotIndex = merged.findLastIndex(event => extractSnapshotItemsArray(event));
  if (lastSnapshotIndex < 0) return !truncatedReset && hasLoadedSnapshot(live) ? null : merged;
  const lastSnapshot = merged[lastSnapshotIndex]!;
  const liveForCheck = lastSnapshotIndex === merged.length - 1
    ? live
    : (() => {
      const preservedCursors = new Set<number>();
      for (let i = lastSnapshotIndex + 1; i < merged.length; i++) preservedCursors.add(merged[i]!.cursor);
      return live.filter(event => !preservedCursors.has(event.cursor));
    })();
  return missingStreamContent(liveForCheck, lastSnapshot) ? null : merged;
}

export function reconcileHistoryRefresh(params: {
  result: NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;
  cachedHit: CachedRemoteSessionEntry | null;
  liveEvents: RemoteEventEnvelope[];
  isBackground: boolean;
  currentSession: RemoteSessionInfo | undefined;
  detailRequestedAt: number;
  runnerId: string;
}) {
  const { result, cachedHit, liveEvents, isBackground, currentSession, detailRequestedAt, runnerId } = params;
  const bindingUpdate =
    result.detail?.binding && resolveEffectiveBindingStateAtMs(currentSession) <= detailRequestedAt
      ? { runnerId, binding: result.detail.binding, provider: result.detail.provider }
      : null;
  const merged = mergeHistoryWithLiveEvents(result, cachedHit, liveEvents);
  const nextEvents =
    merged && !(isBackground && !result.truncatedReset && shouldRejectRegressiveBackgroundSnapshot(liveEvents, merged, result.direct || cachedHit?.direct))
      ? merged
      : null;
  return { bindingUpdate, nextEvents };
}

export interface PreloadedAdoptionResult {
  events: RemoteEventEnvelope[];
  commands: RemoteCommandRecord[];
  bindingUpdate: SnapshotBindingUpdate | null;
  requestedAt: number | undefined;
}

export function resolvePreloadedAdoption(params: {
  cachedHit: CachedRemoteSessionEntry | null;
  currentSession: RemoteSessionInfo | undefined;
  now?: number;
}): PreloadedAdoptionResult | null {
  const { cachedHit, currentSession, now = Date.now() } = params;
  if (
    !cachedHit ||
    !hasLoadedHistory(cachedHit.events) ||
    cachedHit.direct ||
    cachedHit.cursorMeta.lastPolledGlobalCursor < 0 ||
    cachedHit.commands.some(c => !c.receipt) ||
    !currentSession?.providerSessionId ||
    now - cachedHit.fetchedAt >= 2_500
  ) {
    return null;
  }
  const snapshot = cachedHit.bindingSnapshot;
  const bindingUpdate =
    snapshot && resolveEffectiveBindingStateAtMs(currentSession) <= snapshot.requestedAt
      ? { runnerId: snapshot.runnerId, binding: snapshot.binding, provider: snapshot.provider }
      : null;
  return {
    events: cachedHit.events,
    commands: cachedHit.commands,
    bindingUpdate,
    requestedAt: bindingUpdate ? snapshot!.requestedAt : undefined,
  };
}
