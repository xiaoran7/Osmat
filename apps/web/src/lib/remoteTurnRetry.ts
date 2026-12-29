import { extractEventTurnId, type RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import { isQuotaExhausted } from '@osmat/protocol';
import type { RemoteEventEnvelope, RemoteSessionInfo } from './agenthubRemoteFold';
import { isLiveRunningExecutionState, isLiveWaitingExecutionState, sameProviderSessionId } from './agenthubSessionTree';

export interface TurnRetry {
  cursor: number;
  sinceMs?: number;
  attempt?: string;
  pausedMs: number;
}

export type TurnRetries = ReadonlyMap<string, TurnRetry>;

const RECONNECT = /^reconnecting(?:\.{3}|…)?\s*(\d+\s*\/\s*\d+)$/i;

export function terminalFailure(frame: RemoteEventEnvelope) {
  const event = frame.payload.event as RemoteEvent['payload']['event'] & {
    hub_session_id?: string; host_generation?: string; provider_session_id?: string;
  };
  if (!event || !['error', 'turn/failed', 'turn/completed'].includes(event.kind)) return;
  const params = event.raw?.params ?? {};
  if (params.willRetry === true) return;
  const turn = params.turn as { status?: string } | undefined;
  if (event.kind === 'turn/completed' && turn?.status !== 'failed' && turn?.status !== 'error') return;
  if (event.kind === 'error') {
    const error = params.error as { codexErrorInfo?: unknown; code?: string; message?: string } | undefined;
    const info = error?.codexErrorInfo;
    const codes = info && typeof info === 'object' ? Object.keys(info) : [info];
    if (![...codes, error?.code, error?.message].some(isQuotaExhausted)) return;
  }
  const binding = event.binding;
  const turnId = extractEventTurnId(params);
  const hubSessionId = binding?.hub_session_id || event.hub_session_id || frame.payload.hub_session_id;
  if (!turnId || !frame.runner_id || typeof hubSessionId !== 'string' || !hubSessionId) return;
  return {
    turnId, hubSessionId, runnerId: frame.runner_id, cursor: frame.cursor,
    hostGeneration: binding?.host_generation || event.host_generation,
    providerSessionId: binding?.provider_session_id || event.provider_session_id,
  };
}

export type FailedRemoteTurn = NonNullable<ReturnType<typeof terminalFailure>>;

export function latestFailedTurn(events: readonly RemoteEventEnvelope[], target: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>) {
  for (let index = events.length - 1; index >= 0; index--) {
    const frame = events[index]!;
    const event = frame.payload.event as RemoteEvent['payload']['event'];
    if (frame.runner_id !== target.runnerId || !event) continue;
    const hub = event.binding?.hub_session_id || ('hub_session_id' in event && event.hub_session_id) || frame.payload.hub_session_id;
    if (hub !== target.hubSessionId) continue;
    const kind = event.kind;
    if (kind === 'turn/started') return;
    const failure = terminalFailure(frame);
    if (failure) return failure;
    if (kind === 'turn/completed') return;
  }
}

export function settleFailedTurn(sessions: RemoteSessionInfo[], failure: FailedRemoteTurn, now = Date.now()) {
  const index = sessions.findIndex(item => item.runnerId === failure.runnerId && item.hubSessionId === failure.hubSessionId);
  const current = sessions[index];
  if (!current || (failure.hostGeneration && current.hostGeneration !== failure.hostGeneration) ||
      (failure.providerSessionId && current.providerSessionId && !sameProviderSessionId(current.providerSessionId, failure.providerSessionId)) ||
      (current.currentTurnId && current.currentTurnId !== failure.turnId) || current.executionState === 'releasing_control' ||
      isLiveWaitingExecutionState(current.executionState)) return sessions;
  if (!current.currentTurnId && (current.desktopActive || current.failedTurnId === failure.turnId ||
      !failure.cursor || failure.cursor <= (current.bindingCursor ?? 0))) return sessions;
  const next = sessions.slice();
  next[index] = {
    ...current, failedTurnId: failure.turnId,
    ...((current.currentTurnId || isLiveRunningExecutionState(current.executionState)) && {
      executionState: 'failed', desktopActive: false, currentTurnId: null,
      bindingStateAtMs: Math.max(now, current.bindingStateAtMs ?? 0),
    }),
    bindingCursor: Math.max(current.bindingCursor ?? 0, failure.cursor) || undefined,
  };
  return next;
}

function retryAttempt(params: Record<string, unknown> | undefined) {
  const error = params?.error as { message?: unknown } | undefined;
  const match = typeof error?.message === 'string' && RECONNECT.exec(error.message.trim());
  if (params?.willRetry !== true && !(params?.willRetry === undefined && match)) return null;
  return match ? match[1]!.replace(/\s/g, '') : '';
}

export function collectTurnRetries(
  events: readonly RemoteEventEnvelope[], hubSessionId: string, previous?: TurnRetries, nowMs = Date.now(),
): TurnRetries {
  const retries = new Map(previous);
  for (const { cursor, payload } of events) {
    const event = payload.event as RemoteEvent['payload']['event'];
    if (!event?.kind || (event.kind !== 'error' && !retries.size)) continue;
    const hub = event.binding?.hub_session_id || ('hub_session_id' in event && event.hub_session_id);
    if (hub && hub !== hubSessionId) continue;
    const params = event.raw?.params;
    if (event.kind === 'history/snapshot' && Array.isArray(params?.items)) {
      for (const item of params.items) {
        if (item?.role !== 'assistant' || typeof item.duration_ms !== 'number') continue;
        const retry = retries.get(item.turn_id);
        if (retry?.sinceMs !== undefined) {
          retries.set(item.turn_id, { cursor: retry.cursor, pausedMs: retry.pausedMs });
        }
      }
      continue;
    }
    if (event.kind === 'turn/started') retries.delete('');
    const id = (params && extractEventTurnId(params)) || event.binding?.current_turn_id || '';
    const prev = retries.get(id) ?? retries.get('');
    if (prev && cursor > 0 && cursor <= prev.cursor) continue;
    const emitted = (event.raw as { emittedAtMs?: number } | undefined)?.emittedAtMs;
    const time = typeof emitted === 'number' && emitted > 0 ? emitted : nowMs;
    const attempt = event.kind === 'error' ? retryAttempt(params) : null;
    if (attempt !== null) {
      if (id) retries.delete('');
      retries.set(id, { cursor, attempt, sinceMs: prev?.sinceMs ?? time, pausedMs: prev?.pausedMs ?? 0 });
    } else if (prev?.sinceMs !== undefined && (
      event.kind === 'turn/completed' || event.kind === 'turn/failed' || event.kind === 'error' || event.kind === 'turn/plan/updated' ||
      event.kind === 'item/started' || event.kind.startsWith('item/agentMessage/') || event.kind.startsWith('item/reasoning/') ||
      (event.kind === 'item/completed' && (params?.item as { type?: string })?.type === 'agentMessage')
    )) {
      retries.delete('');
      if (id) retries.set(id, { cursor, pausedMs: prev.pausedMs + Math.max(0, time - prev.sinceMs) });
    }
  }
  return retries;
}

export function transientFailure(message: string, retrying: boolean, events: readonly RemoteEvent[]) {
  if (retrying || !RECONNECT.test(message.trim())) return retrying;
  const latest = events.findLast(({ payload }) => ['error', 'turn/completed'].includes(payload.event?.kind ?? ''));
  return latest?.payload.event?.kind === 'error' && retryAttempt(latest.payload.event.raw?.params) !== null;
}

export function reconnectLabel(store: {
  browserOnline: boolean;
  streamState: 'connected' | 'disconnected';
  activeRunner?: { localDirect?: boolean; online: boolean } | null;
  activeRetry?: TurnRetry;
}, isEn: boolean) {
  if (!store.browserOnline) return isEn ? 'Offline · waiting for network…' : '网络离线 · 等待重连…';
  if (store.streamState === 'disconnected' && !(store.activeRunner?.localDirect && store.activeRunner.online)) {
    return isEn ? 'Reconnecting to workstation…' : '正在重连工作站…';
  }
  if (store.activeRetry?.sinceMs === undefined) return null;
  const attempt = store.activeRetry.attempt;
  return `${isEn ? 'Reconnecting' : '正在重连'}${attempt ? ` ${attempt}` : '…'}`;
}
