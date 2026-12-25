import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import type { RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';

// Preserve the core fold's reference-based fast path when a stream appends to the same snapshot.
const normalizedSnapshots = new WeakMap<RemoteEvent, { scope: string; next: RemoteEvent }>();

/** Gives every history entry a unique ID under `scope`; the core fold keeps it verbatim as the item ID. */
export function withHistoryIds(frame: RemoteEvent, scope: string): RemoteEvent {
  const event = frame.payload.event;
  if (event?.kind !== 'history/snapshot') return frame;
  const cached = normalizedSnapshots.get(frame);
  if (cached?.scope === scope) return cached.next;
  const params = event.raw?.params;
  const items = params?.items;
  if (!Array.isArray(items)) return frame;
  // Older Runner logs have no IDs. A trimmed tool or omitted turn must not renumber the rest.
  const occurrences = new Map<string, number>();
  const used = new Set<string>();
  const scoped = (item: Record<string, unknown>, id: string, index: number) => {
    const unique = used.has(id) ? `${id}-${index}` : id;
    used.add(unique);
    return { ...item, id: scope + unique };
  };
  let turn = '';
  const keyed = items.filter(item => item && typeof item === 'object').map((item, index) => {
    const text = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
    if (item.turn_id) turn = item.turn_id;
    else if (item.role === 'user') turn = item.id || computeDeterministicPrefixHash(text);
    if (typeof item.id === 'string' && item.id) return scoped(item, item.id, index);
    const body = item.kind === 'tool' ? (item.label ?? item.title ?? '') : text;
    const key = computeDeterministicPrefixHash(JSON.stringify([turn, item.role, item.kind, item.phase, body]));
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return scoped(item, `history:${key}:${occurrence}`, index);
  });
  const raw = { ...event.raw, params: { ...params, items: keyed } };
  const next = { ...frame, payload: { ...frame.payload, event: { ...event, raw } } };
  normalizedSnapshots.set(frame, { scope, next });
  return next;
}

const REMOTE_TIMESTAMP_KEYS = ['timestamp', 'created_at', 'createdAt', 'ts', 'timestamp_ms'] as const;

export function readRemoteTimestamp(record: unknown): string | number | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const rec = record as Record<string, unknown>;
  for (const key of REMOTE_TIMESTAMP_KEYS) {
    const value = rec[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && num > 0) return num < 1e11 ? Math.round(num * 1000) : num;
        continue;
      }
      return trimmed;
    }
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value < 1e11 ? Math.round(value * 1000) : value;
    }
  }
  return undefined;
}
