import { extractEventTurnId, type RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteEventEnvelope } from './agenthubRemoteFold';

export interface TurnRetry {
  cursor: number;
  sinceMs?: number;
  attempt?: string;
  pausedMs: number;
}

export type TurnRetries = ReadonlyMap<string, TurnRetry>;

const RECONNECT = /^reconnecting(?:\.{3}|…)?\s*(\d+\s*\/\s*\d+)$/i;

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
