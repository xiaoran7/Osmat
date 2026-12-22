import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import type { RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';

// Preserve the core fold's reference-based fast path when a stream appends to the same snapshot.
const normalizedSnapshots = new WeakMap<RemoteEvent, RemoteEvent>();

export function withHistoryIds(frame: RemoteEvent): RemoteEvent {
  const event = frame.payload.event;
  if (event?.kind !== 'history/snapshot') return frame;
  const cached = normalizedSnapshots.get(frame);
  if (cached) return cached;
  const params = event.raw?.params;
  const items = params?.items;
  if (!Array.isArray(items)) return frame;
  if (items.every(item => typeof item?.id === 'string' && item.id)) {
    normalizedSnapshots.set(frame, frame);
    return frame;
  }

  // Older Runner logs have no IDs. A trimmed tool or omitted turn must not renumber the rest.
  const occurrences = new Map<string, number>();
  let turn = '';
  const keyed = items.filter(item => item && typeof item === 'object').map(item => {
    const text = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
    if (item.turn_id) turn = item.turn_id;
    else if (item.role === 'user') turn = item.id || computeDeterministicPrefixHash(text);
    if (typeof item.id === 'string' && item.id) return item;
    const body = item.kind === 'tool' ? (item.label ?? item.title ?? '') : text;
    const key = computeDeterministicPrefixHash(JSON.stringify([turn, item.role, item.kind, item.phase, body]));
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return { ...item, id: `history:${key}:${occurrence}` };
  });
  const raw = { ...event.raw, params: { ...params, items: keyed } };
  const next = { ...frame, payload: { ...frame.payload, event: { ...event, raw } } };
  normalizedSnapshots.set(frame, next);
  return next;
}

export function readRemoteTimestamp(record: unknown): string | number | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const rec = record as Record<string, unknown>;
  for (const key of ['timestamp', 'created_at', 'createdAt', 'ts', 'timestamp_ms'] as const) {
    const value = rec[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}
