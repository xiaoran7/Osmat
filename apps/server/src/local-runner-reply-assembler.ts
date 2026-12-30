/**
 * Local-Direct Reply Assembler & Bounded Cursor-Indexed Delta Cache (`local-runner-reply-assembler.ts`).
 * - Extracted from `local-runner-readback.ts` to keep every file strictly `<= 800` lines.
 * - Tracks observed streaming delta segments per `(runnerId, hubSessionId, itemId)` indexed by
 *   event `cursor` in a bounded LRU cache so cross-page `item/completed` frames emit only the
 *   unemitted suffix after the request's `after` cursor while remaining idempotent and replayable
 *   under retries, lost responses, and concurrent readers.
 * Author: Tanner
 */
import { asObj } from './local-runner-merge.js';

const DEFAULT_DELTA_CACHE_CAPACITY = 256;

interface DeltaCacheEntry {
  runnerId: string;
  hubSessionId: string;
  segments: Map<number, string>;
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

  public recordDelta(
    runnerId: string,
    hubSessionId: string,
    itemId: string,
    cursor: number,
    delta: string,
  ): void {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !delta) return;
    const key = deltaCacheKey(runnerId, hubSessionId, itemId);
    const existing = this.entries.get(key);
    const entry: DeltaCacheEntry = existing ?? { runnerId, hubSessionId, segments: new Map<number, string>() };
    if (!entry.segments.has(cursor)) {
      entry.segments.set(cursor, delta);
    }
    if (existing) this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  public getPrefixAtOrBefore(
    runnerId: string,
    hubSessionId: string,
    itemId: string,
    maxCursor: number,
  ): string {
    if (!Number.isSafeInteger(maxCursor) || maxCursor <= 0) return '';
    const key = deltaCacheKey(runnerId, hubSessionId, itemId);
    const existing = this.entries.get(key);
    if (!existing) return '';
    this.entries.delete(key);
    this.entries.set(key, existing);
    const matching: Array<[number, string]> = [];
    for (const [cursor, text] of existing.segments) {
      if (cursor <= maxCursor) {
        matching.push([cursor, text]);
      }
    }
    if (matching.length === 0) return '';
    matching.sort((a, b) => a[0] - b[0]);
    let prefix = '';
    for (const [, text] of matching) {
      prefix += text;
    }
    return prefix;
  }

  public clearSession(runnerId: string, hubSessionId: string, maxRetainedCursor?: number): void {
    if (maxRetainedCursor !== undefined) {
      let regressed = false;
      for (const entry of this.entries.values()) {
        if (entry.runnerId !== runnerId || entry.hubSessionId !== hubSessionId) continue;
        for (const cursor of entry.segments.keys()) {
          if (cursor > maxRetainedCursor) {
            regressed = true;
            break;
          }
        }
        if (regressed) break;
      }
      if (!regressed) return;
    }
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
  after?: number;
}

export function collectRepliesAndLatestState(
  frames: Array<{ cursor: number; payload: Record<string, unknown> }>,
  options?: CollectRepliesOptions,
): { replies: Array<Record<string, unknown>>; inferredState: string | null } {
  const replies: Array<Record<string, unknown>> = [];
  const deltaByItemId = new Map<string, Record<string, unknown>>();
  const firstCursorByItemId = new Map<string, number>();
  const moveReplyToTail = (entry: Record<string, unknown>): void => {
    if (replies[replies.length - 1] === entry) return;
    const idx = replies.indexOf(entry);
    if (idx >= 0) {
      replies.splice(idx, 1);
      replies.push(entry);
    }
  };
  const runnerId = options?.runnerId ?? '';
  const hubSessionId = options?.hubSessionId ?? '';
  const deltaCache = options?.deltaCache && runnerId && hubSessionId ? options.deltaCache : undefined;
  const explicitAfter =
    typeof options?.after === 'number' && Number.isFinite(options.after)
      ? Math.max(0, Math.trunc(options.after))
      : null;
  let inferredState: string | null = null;

  for (const frame of frames) {
    if (frame.payload.type !== 'event') continue;
    const event = asObj(frame.payload.event);
    if (!event) continue;
    const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
    if (kind === 'turn/started') inferredState = 'running';
    else if (kind === 'turn/completed') inferredState = 'idle';
    else if (kind === 'turn/failed' || kind === 'error') inferredState = 'error';
    else if (kind === 'approval_requested' || kind === 'approval/requested') inferredState = 'waiting_approval';
    else if (kind === 'question_requested' || kind === 'question/requested') inferredState = 'waiting_question';
    else if (
      kind === 'approval_resolved' ||
      kind === 'approval/resolved' ||
      kind === 'question_resolved' ||
      kind === 'question/resolved'
    ) {
      inferredState = 'running';
    }

    const extracted = extractReplyFromEventFrame(frame.cursor, event);
    if (!extracted) continue;
    if (extracted.itemId && !firstCursorByItemId.has(extracted.itemId)) {
      firstCursorByItemId.set(extracted.itemId, extracted.cursor);
    }
    if (extracted.isDelta && extracted.itemId) {
      deltaCache?.recordDelta(runnerId, hubSessionId, extracted.itemId, extracted.cursor, extracted.text);
      const existing = deltaByItemId.get(extracted.itemId);
      if (existing) {
        existing.text = `${String(existing.text ?? '')}${extracted.text}`;
        existing.cursor = extracted.cursor;
        moveReplyToTail(existing);
        continue;
      }
      const entry: Record<string, unknown> = {
        cursor: extracted.cursor,
        text: extracted.text,
        itemId: extracted.itemId,
      };
      deltaByItemId.set(extracted.itemId, entry);
      replies.push(entry);
      continue;
    }
    if (!extracted.isDelta && extracted.itemId) {
      const firstItemCursor = firstCursorByItemId.get(extracted.itemId) ?? extracted.cursor;
      const beforeFirstCursor = Math.max(0, firstItemCursor - 1);
      const boundaryCursor =
        explicitAfter !== null ? Math.min(explicitAfter, beforeFirstCursor) : beforeFirstCursor;
      const priorPrefix = deltaCache
        ? deltaCache.getPrefixAtOrBefore(runnerId, hubSessionId, extracted.itemId, boundaryCursor)
        : '';
      const pageText = priorPrefix && extracted.text.startsWith(priorPrefix)
        ? extracted.text.slice(priorPrefix.length)
        : extracted.text;
      const existing = deltaByItemId.get(extracted.itemId);
      if (existing) {
        if (pageText.length > 0) {
          existing.cursor = extracted.cursor;
          existing.text = pageText;
          moveReplyToTail(existing);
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
