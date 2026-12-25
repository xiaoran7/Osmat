/**
 * Local-Direct Reply Assembler & Bounded Cross-Page Delta Cache (`local-runner-reply-assembler.ts`).
 * - Extracted from `local-runner-readback.ts` to keep every file strictly `<= 800` lines.
 * - Tracks emitted streaming delta text per `(runnerId, hubSessionId, itemId)` in a bounded LRU
 *   cache so cross-page `item/completed` frames emit only the unemitted suffix (or omit exact
 *   duplicates) while preserving backward compatibility for callers concatenating `replies[].text`.
 * Author: Tanner
 */
import { asObj } from './local-runner-merge.js';

const DEFAULT_DELTA_CACHE_CAPACITY = 256;

interface DeltaCacheEntry {
  runnerId: string;
  hubSessionId: string;
  itemId: string;
  text: string;
}

function deltaCacheKey(runnerId: string, hubSessionId: string, itemId: string): string {
  return JSON.stringify([runnerId, hubSessionId, itemId]);
}

export class LocalReplyDeltaCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, DeltaCacheEntry>();

  constructor(maxEntries = DEFAULT_DELTA_CACHE_CAPACITY) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  public get(runnerId: string, hubSessionId: string, itemId: string): string | undefined {
    const key = deltaCacheKey(runnerId, hubSessionId, itemId);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing.text;
  }

  public append(runnerId: string, hubSessionId: string, itemId: string, delta: string): string {
    const key = deltaCacheKey(runnerId, hubSessionId, itemId);
    const existing = this.entries.get(key);
    const text = `${existing?.text ?? ''}${delta}`;
    if (existing) this.entries.delete(key);
    this.entries.set(key, { runnerId, hubSessionId, itemId, text });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return text;
  }

  public delete(runnerId: string, hubSessionId: string, itemId: string): void {
    this.entries.delete(deltaCacheKey(runnerId, hubSessionId, itemId));
  }

  public clearSession(runnerId: string, hubSessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.runnerId === runnerId && entry.hubSessionId === hubSessionId) {
        this.entries.delete(key);
      }
    }
  }

  public clear(): void {
    this.entries.clear();
  }

  public get size(): number {
    return this.entries.size;
  }
}

export function extractReplyFromEventFrame(
  cursor: number,
  event: Record<string, unknown>,
): { cursor: number; text: string; itemId?: string; isDelta?: boolean } | null {
  const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
  const raw = asObj(event.raw);
  const params = asObj(raw?.params) ?? asObj(event.params) ?? event;
  const item = asObj(params?.item) ?? asObj(event.item);
  const itemId =
    typeof params?.itemId === 'string' && params.itemId.trim()
      ? params.itemId.trim()
      : typeof item?.id === 'string' && item.id.trim()
        ? item.id.trim()
        : undefined;

  if (
    kind === 'item/agentMessage/delta' ||
    kind === 'agent_message_delta' ||
    kind === 'text_delta' ||
    kind === 'assistant/delta'
  ) {
    const delta =
      typeof params?.delta === 'string'
        ? params.delta
        : typeof event.delta === 'string'
          ? event.delta
          : typeof event.text === 'string'
            ? event.text
            : '';
    if (!delta) return null;
    return { cursor, text: delta, ...(itemId ? { itemId } : {}), isDelta: true };
  }

  if (
    (kind === 'item/completed' && item?.type === 'agentMessage') ||
    kind === 'item/agentMessage/completed' ||
    kind === 'assistant/message' ||
    kind === 'assistant_message' ||
    kind === 'reply'
  ) {
    const text =
      typeof item?.text === 'string'
        ? item.text
        : typeof params?.text === 'string'
          ? params.text
          : typeof event.text === 'string'
            ? event.text
            : '';
    if (!text) return null;
    return { cursor, text, ...(itemId ? { itemId } : {}), isDelta: false };
  }

  return null;
}

export interface CollectRepliesOptions {
  runnerId?: string;
  hubSessionId?: string;
  deltaCache?: LocalReplyDeltaCache;
}

export function collectRepliesAndLatestState(
  frames: Array<{ cursor: number; payload: Record<string, unknown> }>,
  options?: CollectRepliesOptions,
): { replies: Array<Record<string, unknown>>; inferredState: string | null } {
  const replies: Array<Record<string, unknown>> = [];
  const deltaByItemId = new Map<string, number>();
  const priorPrefixByItemId = new Map<string, string>();
  const runnerId = options?.runnerId ?? '';
  const hubSessionId = options?.hubSessionId ?? '';
  const deltaCache = options?.deltaCache && runnerId && hubSessionId ? options.deltaCache : undefined;
  let inferredState: string | null = null;

  for (const frame of frames) {
    if (frame.payload.type !== 'event') continue;
    const event = asObj(frame.payload.event);
    if (!event) continue;
    const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
    if (kind === 'turn/started') inferredState = 'running';
    else if (kind === 'turn/completed') {
      inferredState = 'idle';
      deltaCache?.clearSession(runnerId, hubSessionId);
      priorPrefixByItemId.clear();
    } else if (kind === 'turn/failed' || kind === 'error') inferredState = 'error';
    else if (kind === 'approval/requested') inferredState = 'waiting_approval';
    else if (kind === 'question/requested') inferredState = 'waiting_question';

    const extracted = extractReplyFromEventFrame(frame.cursor, event);
    if (!extracted) continue;
    if (extracted.isDelta && extracted.itemId) {
      if (deltaCache && !priorPrefixByItemId.has(extracted.itemId)) {
        priorPrefixByItemId.set(extracted.itemId, deltaCache.get(runnerId, hubSessionId, extracted.itemId) ?? '');
      }
      deltaCache?.append(runnerId, hubSessionId, extracted.itemId, extracted.text);
      const existingIdx = deltaByItemId.get(extracted.itemId);
      if (existingIdx !== undefined) {
        const prev = replies[existingIdx]!;
        prev.text = `${String(prev.text ?? '')}${extracted.text}`;
        prev.cursor = extracted.cursor;
        continue;
      }
      deltaByItemId.set(extracted.itemId, replies.length);
      replies.push({ cursor: extracted.cursor, text: extracted.text, itemId: extracted.itemId });
      continue;
    }
    if (!extracted.isDelta && extracted.itemId) {
      const priorPrefix = priorPrefixByItemId.has(extracted.itemId)
        ? priorPrefixByItemId.get(extracted.itemId)!
        : (deltaCache?.get(runnerId, hubSessionId, extracted.itemId) ?? '');
      priorPrefixByItemId.delete(extracted.itemId);
      deltaCache?.delete(runnerId, hubSessionId, extracted.itemId);
      const pageText = priorPrefix && extracted.text.startsWith(priorPrefix)
        ? extracted.text.slice(priorPrefix.length)
        : extracted.text;
      const existingIdx = deltaByItemId.get(extracted.itemId);
      if (existingIdx !== undefined) {
        if (pageText.length > 0) {
          replies[existingIdx] = { cursor: extracted.cursor, text: pageText, itemId: extracted.itemId };
        }
        continue;
      }
      if (pageText.length > 0) {
        replies.push({ cursor: extracted.cursor, text: pageText, itemId: extracted.itemId });
      }
      continue;
    }
    replies.push({
      cursor: extracted.cursor,
      text: extracted.text,
      ...(extracted.itemId ? { itemId: extracted.itemId } : {}),
    });
  }

  return { replies, inferredState };
}
