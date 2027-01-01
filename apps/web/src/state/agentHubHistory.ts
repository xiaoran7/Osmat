import {
  dispatchRemoteCommand, fetchRemoteEvents, fetchRemoteEventsPage, fetchRemoteSessionDetail, foldRemoteEvents, mergeTranscriptEvents,
  type RemoteCommandRecord, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionDetail, type RemoteSessionInfo, type SnapshotBindingUpdate,
} from '../lib/agenthubRemoteClient';
import { isRemoteSessionRunning, sameProviderSessionId } from '../lib/agenthubSessionTree';
import { extractEventTurnId, latestContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import { resolveIncrementalContextUsage, toCoreCandidate, toCoreRemoteEvent } from '../lib/remoteFoldLineage';
import { interruptedTurnIds } from '../lib/remoteFollowUps';
import { latestFailedTurn, type FailedRemoteTurn } from '../lib/remoteTurnRetry';
import { applyRemoteReadGuard, type RemoteReadGuardCallbacks } from '../lib/remoteReadGuard';
import {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, historyFetchWindow, resolveAutoPreviewPlan,
  resolveEffectiveBindingStateAtMs, shouldRejectRegressiveBackgroundSnapshot, type AutoPreviewPlan, type HistoryItem,
} from './agentHubDiff';
import { confirmedMessageIndex, hasLoadedSnapshot, missingStreamContent } from './agentHubSnapshotGuard';
import { cachePreparedTranscript, peekRemoteSession, type CachedRemoteSessionEntry } from './agentHubPreload';
import { normalizePositiveCursor, resolveEffectiveBindingCursor } from './sessionStateFence';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export type HistorySource = () => {
  runners: readonly RemoteRunnerInfo[];
  onTurnFailed?: (failure: FailedRemoteTurn) => void;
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

export function settleHistoryFailure(source: HistorySource, target: ActiveRemoteTarget, events: readonly RemoteEventEnvelope[]) {
  const context = source();
  const session = context.sessions.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId);
  if (!context.onTurnFailed || !session || (!session.currentTurnId && (events.at(-1)?.cursor ?? 0) <= (session.bindingCursor ?? 0))) return;
  const failure = latestFailedTurn(events, target);
  if (failure) context.onTurnFailed(failure);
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

export function resolveBackgroundHistoryGate(params: {
  background?: boolean;
  forceFull?: boolean;
  authPaused: boolean;
  rateLimited: boolean;
  target: ActiveRemoteTarget;
  runners: readonly Pick<RemoteRunnerInfo, 'id' | 'localDirect'>[];
  sessions: readonly Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'providerSessionId'>[];
}): { blocked: boolean; localOnly: boolean } {
  const cloudPaused = Boolean(params.background && !params.forceFull && (params.authPaused || params.rateLimited));
  if (!cloudPaused) return { blocked: false, localOnly: false };
  const localOnly = canReadPureLocalHistory(params.target, params.runners, params.sessions);
  return { blocked: !localOnly, localOnly };
}

export function resolveActiveContextUsage(
  activeSession: RemoteSessionInfo | null,
  activeRunner: RemoteRunnerInfo | null,
  activeTarget: ActiveRemoteTarget | null,
  historyVisible: boolean,
  activeEvents: readonly RemoteEventEnvelope[],
) {
  if (!activeSession) return null;
  const candidate = activeSession.providerSessionId?.trim()
    ? activeRunner?.candidates.find(item => sameProviderSessionId(item.providerSessionId, activeSession.providerSessionId))
    : undefined;
  if (activeTarget && historyVisible) {
    return resolveIncrementalContextUsage(
      `${activeTarget.runnerId}::${activeTarget.hubSessionId}`,
      activeEvents,
      candidate,
    );
  }
  return latestContextUsage([], toCoreCandidate(candidate));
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
  snapshotRejected = false,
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
  if (hasPendingCmd || awaitingInitialSnapshot || snapshotRejected) {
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
  minDelayMs = 0,
): { outcome?: 'loading' | 'failed'; failureReason?: string } {
  if (decision.retry) {
    retryRef.current = decision.retry.next;
    const floorMs = Number.isFinite(minDelayMs) ? Math.max(0, Math.round(minDelayMs)) : 0;
    timers.schedule(`pending-hist:${targetKey}`, onRetry, Math.max(decision.retry.delayMs, floorMs));
  } else if (decision.reset) {
    retryRef.current = { key: '', count: 0 };
    timers.cancel(`pending-hist:${targetKey}`);
  }
  return { outcome: decision.outcome, failureReason: decision.failureReason };
}

export function cancelPendingHistoryOnAuthPause(params: {
  authGuard: { setPaused: (paused: boolean) => void };
  pendingHistoryRetryRef: { current: PendingHistoryRetryState };
  timers: { cancel: (key: string) => void };
  hasActiveRequest: boolean;
  activeEvents: readonly RemoteEventEnvelope[];
  setHistoryState: (updater: (prev: 'loading' | 'ready' | 'failed') => 'loading' | 'ready' | 'failed') => void;
}): void {
  params.authGuard.setPaused(true);
  if (params.pendingHistoryRetryRef.current.key) {
    params.timers.cancel(`pending-hist:${params.pendingHistoryRetryRef.current.key}`);
  }
  params.pendingHistoryRetryRef.current = { key: '', count: 0 };
  if (!params.hasActiveRequest && !hasLoadedHistory(params.activeEvents)) {
    params.setHistoryState((prev) => (prev === 'loading' ? 'failed' : prev));
  }
}

export type HistoryPageHandler = (events: RemoteEventEnvelope[], cursor: number) => void;

export interface InFlightPreload {
  promise: Promise<boolean>;
  controller: AbortController;
  kind: 'warm' | 'pool';
  page?: Parameters<HistoryPageHandler>;
  onPage?: HistoryPageHandler;
}

export async function waitForHistoryPreload(pending?: InFlightPreload, signal?: AbortSignal, onPage?: HistoryPageHandler) {
  if (!pending || signal?.aborted || pending.controller.signal.aborted) return false;
  if (onPage) {
    pending.onPage = onPage;
    if (pending.page) onPage(...pending.page);
  }
  try {
    if (!signal) return await pending.promise;
    return await new Promise<boolean>(resolve => {
      const cancel = () => resolve(false);
      signal.addEventListener('abort', cancel, { once: true });
      void pending.promise.then(result => {
        signal.removeEventListener('abort', cancel);
        resolve(result);
      });
    });
  } finally {
    if (pending.onPage === onPage) pending.onPage = undefined;
  }
}

export async function readRemoteHistory(
  target: ActiveRemoteTarget,
  cached: CachedRemoteSessionEntry | null,
  signal: AbortSignal,
  source: HistorySource,
  onPage?: HistoryPageHandler,
  preferLocal = false,
  backgroundPreload = false,
  reconcileGap = false,
  rateLimitOpts?: { localOnly?: boolean; onReadFailure?: (status: number) => void } & RemoteReadGuardCallbacks,
) {
  const { runnerId, hubSessionId } = target;
  const localOnly = Boolean(rateLimitOpts?.localOnly);
  const guardCallbacks: RemoteReadGuardCallbacks = {
    onAuthError: rateLimitOpts?.onAuthError,
    onRateLimited: rateLimitOpts?.onRateLimited,
    onHeaderlessRateLimited: rateLimitOpts?.onHeaderlessRateLimited,
  };
  const context = source();
  const session = context.sessions.find(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId);
  let local = context.runners.some(runner => runner.id === runnerId && runner.localDirect);
  let gateway = Boolean(!localOnly && local && session?.gatewayHistory && context.streamConnected);
  const hasHistory = hasLoadedHistory(cached?.events ?? []);
  const skipLocalBounce = gateway && cached && !cached.direct && hasHistory && Date.now() - cached.fetchedAt < 15_000;
  const knownCommands = cached?.commands;
  let guardedFailure = false;
  const readLocalSnapshot = async (detail: RemoteSessionDetail | null) => {
    const page = await fetchRemoteEventsPage(runnerId, hubSessionId, 0, undefined, signal, {
      provider: detail?.provider || session?.agent,
      providerSessionId: detail?.binding?.provider_session_id || session?.providerSessionId,
      snapshotOnly: true,
    }, false, backgroundPreload).catch(() => null);
    if (signal.aborted) return null;
    if (applyRemoteReadGuard(page, guardCallbacks)) {
      guardedFailure = true;
      return null;
    }
    if (!page?.data) {
      rateLimitOpts?.onReadFailure?.(page?.status ?? 0);
      return null;
    }
    const snapshot = page.data.local_direct && page.data.events?.[0];
    if (!snapshot || !hasLoadedHistory([snapshot])) return null;
    return {
      detail, events: [{ ...snapshot, cursor: 0 }], truncatedReset: false, direct: true, reconcile: gateway,
      commands: knownCommands ?? detail?.commands ?? [], cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
    };
  };
  if (local && session?.providerSessionId && !skipLocalBounce && (localOnly || preferLocal || !hasHistory)) {
    const preview = await readLocalSnapshot(null);
    if (preview || guardedFailure || signal.aborted) return preview;
  }
  if (localOnly) return null;
  const readDetail = async () => {
    const response = await fetchRemoteSessionDetail(runnerId, hubSessionId, signal, gateway, backgroundPreload).catch(() => null);
    if (signal.aborted) return null;
    if (applyRemoteReadGuard(response, guardCallbacks)) {
      guardedFailure = true;
      return null;
    }
    return response?.ok ? response.data : null;
  };
  let detail = await readDetail();
  if (guardedFailure || signal.aborted) return null;
  if (detail?.local_direct) local = true;
  if (gateway && !signal.aborted && (!detail || detail.resume?.transcript === null)) {
    gateway = false;
    detail = await readDetail();
    if (guardedFailure || signal.aborted) return null;
  }
  if (signal.aborted) return null;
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
    if (guardedFailure || signal.aborted) return null;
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
    !cached.hasUnverifiedTail &&
    !(typeof resumeTranscript === 'number' && resumeTranscript > cached.cursorMeta.cursor) &&
    (cached.events.at(-1)?.cursor ?? 0) <= cached.cursorMeta.cursor
  ) {
    return {
      detail, events: cached.events, truncatedReset: false, direct: false, reconcile: false,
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
  if (signal.aborted || applyRemoteReadGuard(result, guardCallbacks)) return null;
  if (gateway && !signal.aborted && !hasLoadedHistory(result.data?.events ?? [])) {
    gateway = false;
    detail = await readDetail();
    if (guardedFailure || signal.aborted) return null;
    range = historyFetchWindow(null, detail);
    result = await readEvents();
    if (signal.aborted || applyRemoteReadGuard(result, guardCallbacks)) return null;
  }
  if (!result.data || signal.aborted) {
    if (!signal.aborted) rateLimitOpts?.onReadFailure?.(result.status);
    return null;
  }
  if (result.data.localSnapshotRequired) return readLocalSnapshot(detail);
  if (plan && !missingSnapshot && detail?.binding && !hasLoadedHistory(result.data.events)) void preview(plan);
  const { cursor, serverCursor, truncatedReset } = result.data;
  const events = gateway && visibleItems && !truncatedReset
    ? result.data.events.map(event => keepVisibleWindow(event, visibleItems))
    : result.data.events;
  const direct = local && !gateway;
  const snapshot = direct && events.length === 1 && extractSnapshotItemsArray(events[0]);
  const advancedByEvents = truncatedReset ? cursor > 0 : cursor > range.httpCursor;
  const verifiedCursor = advancedByEvents
    ? cursor
    : (truncatedReset ? Math.max(cursor, serverCursor) : Math.max(range.httpCursor, cursor, serverCursor));
  const lastPolledGlobalCursor =
    typeof detail?.cursor === 'number' && !direct && verifiedCursor < detail.cursor && !advancedByEvents && (events.length === 0 || serverCursor > cursor)
      ? verifiedCursor
      : (detail?.cursor ?? cached?.cursorMeta.lastPolledGlobalCursor ?? -1);
  return {
    detail, events: snapshot ? [{ ...events[0]!, cursor: 0 }] : events, truncatedReset, direct, reconcile: false,
    commands: direct && knownCommands ? knownCommands : detail?.commands ?? knownCommands ?? [],
    cursorMeta: {
      cursor: direct ? 0 : verifiedCursor,
      lastPolledGlobalCursor,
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
      const liveForSnapCheck = cached?.previewEvents?.length ? filterOutPreviewEvents(merged, cached.previewEvents) : merged;
      if (missingStreamContent(liveForSnapCheck, frame) || shouldRejectRegressiveBackgroundSnapshot(liveForSnapCheck, [frame], cached?.direct)) continue;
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
  if (!live.length) return history;
  if (direct) {
    if (truncatedReset) return history;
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
  const detailEpoch = detail?.replay_epoch;
  if (truncatedReset) {
    if (!epoch || !detailEpoch || epoch !== detailEpoch || cursorMeta.cursor <= 0) return history;
  } else if (epoch && detail && epoch !== detailEpoch) {
    return history;
  }
  if (live === history) return history;
  if (previous?.direct && live[0]?.cursor !== 0) return history;
  let historyMaxCursor = history.length > 0 ? 0 : (previous?.cursorMeta.cursor ?? 0);
  for (const event of history) {
    if (event.cursor > historyMaxCursor) historyMaxCursor = event.cursor;
  }
  const mergeAfter = truncatedReset ? cursorMeta.cursor : Math.min(cursorMeta.cursor, historyMaxCursor);
  const merged = mergeTranscriptEvents(history, live, mergeAfter);
  if (truncatedReset) return merged;
  if (merged.length === 0 && hasTranscriptContent(live)) return null;
  const lastSnapshotIndex = merged.findLastIndex(event => extractSnapshotItemsArray(event));
  if (lastSnapshotIndex < 0) return hasLoadedSnapshot(live) ? null : merged;
  const lastSnapshot = merged[lastSnapshotIndex]!;
  const liveForCheck = lastSnapshotIndex === merged.length - 1
    ? live
    : (() => {
      const preservedCursors = new Set<number>();
      const preservedEvents = new Set<RemoteEventEnvelope>();
      for (let i = lastSnapshotIndex + 1; i < merged.length; i++) {
        const trailing = merged[i]!;
        if (trailing.cursor > 0) preservedCursors.add(trailing.cursor);
        else preservedEvents.add(trailing);
      }
      return live.filter(event => !(event.cursor > 0 ? preservedCursors.has(event.cursor) : preservedEvents.has(event)));
    })();
  return missingStreamContent(liveForCheck, lastSnapshot) ? null : merged;
}

function shouldEmitHistoryBindingUpdate(
  currentSession: RemoteSessionInfo | undefined,
  incomingCursor: number | undefined,
  requestedAt: number,
): boolean {
  const curCursor = resolveEffectiveBindingCursor(currentSession);
  if (curCursor !== undefined && incomingCursor !== undefined) {
    if (incomingCursor > curCursor) return true;
    if (incomingCursor < curCursor) return false;
  }
  return resolveEffectiveBindingStateAtMs(currentSession) <= requestedAt;
}

export function filterOutPreviewEvents(
  liveEvents: RemoteEventEnvelope[],
  previewEvents: readonly RemoteEventEnvelope[],
): RemoteEventEnvelope[] {
  if (!liveEvents.length || !previewEvents.length) return liveEvents;
  const previewRefs = new Set<RemoteEventEnvelope>(previewEvents);
  const previewCursors = new Set<number>();
  for (const event of previewEvents) {
    if (event.cursor > 0) previewCursors.add(event.cursor);
  }
  return liveEvents.filter(
    event => !previewRefs.has(event) && !(event.cursor > 0 && previewCursors.has(event.cursor)),
  );
}

export function reconcileHistoryRefresh(params: {
  result: NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;
  cachedHit: CachedRemoteSessionEntry | null;
  liveEvents: RemoteEventEnvelope[];
  previewEvents?: readonly RemoteEventEnvelope[];
  isBackground: boolean;
  currentSession: RemoteSessionInfo | undefined;
  detailRequestedAt: number;
  runnerId: string;
}) {
  const { result, cachedHit, previewEvents, isBackground, currentSession, detailRequestedAt, runnerId } = params;
  const effectivePreviewEvents = previewEvents?.length ? previewEvents : cachedHit?.previewEvents;
  const liveEvents = effectivePreviewEvents?.length ? filterOutPreviewEvents(params.liveEvents, effectivePreviewEvents) : params.liveEvents;
  const detailCursor = normalizePositiveCursor(result.detail?.cursor);
  const bindingUpdate =
    result.detail?.binding && shouldEmitHistoryBindingUpdate(currentSession, detailCursor, detailRequestedAt)
      ? {
          runnerId,
          binding: result.detail.binding,
          provider: result.detail.provider,
          ...(detailCursor !== undefined ? { cursor: detailCursor } : {}),
        }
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
  localDirect?: boolean;
  now?: number;
}): PreloadedAdoptionResult | null {
  const { cachedHit, currentSession, now = Date.now() } = params;
  const preloaded = cachedHit?.preloadedFor;
  const snapshot = cachedHit?.bindingSnapshot;
  if (
    !cachedHit ||
    (!preloaded && !snapshot) ||
    !hasLoadedHistory(cachedHit.events) ||
    (cachedHit.direct
      ? !params.localDirect
      : (cachedHit.cursorMeta.lastPolledGlobalCursor < 0 ||
         Boolean(cachedHit.hasUnverifiedTail) ||
         (cachedHit.events.at(-1)?.cursor ?? 0) > cachedHit.cursorMeta.cursor)) ||
    cachedHit.commands.some(c => !c.receipt) ||
    !currentSession?.providerSessionId ||
    (preloaded && (preloaded.hostGeneration !== currentSession.hostGeneration ||
      !sameProviderSessionId(preloaded.providerSessionId, currentSession.providerSessionId) ||
      preloaded.currentTurnId !== currentSession.currentTurnId || preloaded.lastActivityAtMs !== currentSession.lastActivityAtMs)) ||
    (snapshot?.binding.host_generation && snapshot.binding.host_generation !== currentSession.hostGeneration) ||
    (snapshot?.binding.provider_session_id && !sameProviderSessionId(snapshot.binding.provider_session_id, currentSession.providerSessionId)) ||
    now - cachedHit.fetchedAt >= 2_500
  ) {
    return null;
  }
  const snapshotCursor = normalizePositiveCursor(snapshot?.cursor);
  const bindingUpdate =
    snapshot && shouldEmitHistoryBindingUpdate(currentSession, snapshotCursor, snapshot.requestedAt)
      ? {
          runnerId: snapshot.runnerId,
          binding: snapshot.binding,
          provider: snapshot.provider,
          ...(snapshotCursor !== undefined ? { cursor: snapshotCursor } : {}),
        }
      : null;
  return {
    events: cachedHit.events,
    commands: cachedHit.commands,
    bindingUpdate,
    requestedAt: bindingUpdate ? snapshot!.requestedAt : undefined,
  };
}
