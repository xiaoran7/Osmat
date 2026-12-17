import {
  dispatchRemoteCommand, fetchRemoteEvents, fetchRemoteEventsPage, fetchRemoteSessionDetail, mergeTranscriptEvents,
  type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionDetail, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { extractEventTurnId } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, historyFetchWindow, resolveAutoPreviewPlan,
  shouldRejectRegressiveBackgroundSnapshot, type AutoPreviewPlan, type HistoryItem,
} from './agentHubDiff';
import type { CachedRemoteSessionEntry } from './agentHubPreload';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export type HistorySource = () => {
  runners: readonly RemoteRunnerInfo[];
  streamConnected?: boolean;
  sessions: readonly RemoteSessionInfo[];
  alreadyPreviewed: Set<string>;
};

export async function readRemoteHistory(
  target: ActiveRemoteTarget,
  cached: CachedRemoteSessionEntry | null,
  signal: AbortSignal,
  source: HistorySource,
  onPage?: (events: RemoteEventEnvelope[], cursor: number) => void,
  preferLocal = false,
) {
  const { runnerId, hubSessionId } = target;
  const context = source();
  const session = context.sessions.find(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId);
  let local = context.runners.some(runner => runner.id === runnerId && runner.localDirect);
  let gateway = Boolean(local && session?.gatewayHistory && context.streamConnected);
  if (gateway && session?.providerSessionId && (preferLocal || !hasTranscriptContent(cached?.events ?? []))) {
    const page = await fetchRemoteEventsPage(runnerId, hubSessionId, 0, undefined, signal, {
      provider: session.agent, providerSessionId: session.providerSessionId, snapshotOnly: true,
    }).catch(() => null);
    if (signal.aborted) return null;
    const snapshot = page?.data?.local_direct && page.data.events?.[0];
    if (snapshot && hasTranscriptContent([snapshot])) {
      return {
        detail: null, events: [{ ...snapshot, cursor: 0 }], truncatedReset: false, direct: true, reconcile: true,
        commands: cached?.commands ?? [], cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
      };
    }
  }
  const readDetail = async () => {
    const response = await fetchRemoteSessionDetail(runnerId, hubSessionId, signal, gateway).catch(() => null);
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
  const plan = detail?.commands?.some(command => !command.receipt) ? null : resolveAutoPreviewPlan({
    ...context, target, detail, mergedCount: cached && hasTranscriptContent(cached.events) ? cached.events.length : 0,
  });
  const missingSnapshot = detail?.binding && detail.resume?.transcript === null;
  if (plan && missingSnapshot && await preview(plan) && !signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (signal.aborted) return null;
    detail = await readDetail() ?? detail;
  }
  if (signal.aborted) return null;
  let range = historyFetchWindow(cached, detail);
  const readEvents = () => fetchRemoteEvents(runnerId, hubSessionId, range.startCursor, {
    signal, existingEvents: range.existingEvents, onPage: local && !gateway ? undefined : onPage,
    epoch: detail?.replay_epoch, resume: detail?.resume, gateway,
    provider: detail?.provider || session?.agent,
    providerSessionId: detail?.binding?.provider_session_id || session?.providerSessionId,
  });
  let result = await readEvents();
  if (gateway && !signal.aborted && !hasTranscriptContent(result.data?.events ?? [])) {
    gateway = false;
    detail = await readDetail();
    range = historyFetchWindow(null, detail);
    result = await readEvents();
  }
  if (!result.data || signal.aborted) return null;
  if (plan && !missingSnapshot && detail?.binding && !hasTranscriptContent(result.data.events)) void preview(plan);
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

export function mergeStreamFrames(
  cached: CachedRemoteSessionEntry | null | undefined, events: RemoteEventEnvelope[], incoming: RemoteEventEnvelope[],
) {
  if (cached?.direct && events[0]?.cursor !== 0) return events;
  const turn = finalAnswerTurn(events);
  const cursor = cached?.cursorMeta.cursor ?? 0;
  if (!turn) return mergeTranscriptEvents(events, incoming, cursor);
  const fresh: RemoteEventEnvelope[] = [];
  for (const frame of incoming) {
    const event = toCoreRemoteEvent(frame).payload.event;
    if (event?.kind === 'history/snapshot') {
      if (shouldRejectRegressiveBackgroundSnapshot(events, [frame], cached?.direct)) continue;
      const items = extractSnapshotItemsArray(events.findLast(entry => extractSnapshotItemsArray(entry)));
      fresh.push(items ? keepVisibleWindow(frame, items) : frame);
      continue;
    }
    const params = event?.raw?.params;
    if (params && extractEventTurnId(params) === turn &&
        (event?.kind === 'turn/started' || event?.kind.startsWith('item/'))) continue;
    fresh.push(frame);
  }
  return mergeTranscriptEvents(events, fresh, cursor);
}

export function mergeHistoryWithLiveEvents(
  history: RemoteEventEnvelope[],
  cursor: number,
  previous: CachedRemoteSessionEntry | null,
  live: RemoteEventEnvelope[],
  detail: RemoteSessionDetail | null,
  reset: boolean,
) {
  const epoch = previous?.cursorMeta.replayEpoch;
  if (reset || (epoch && detail && epoch !== detail.replay_epoch) || previous?.events === live) return history;
  if (previous?.direct && live[0]?.cursor !== 0) return history;
  return mergeTranscriptEvents(history, live, cursor);
}
