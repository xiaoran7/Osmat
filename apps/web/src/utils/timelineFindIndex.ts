/**
 * Pure non-destructive Find-in-Chat match indexer & DOM mark locator (`timelineFindIndex.ts`).
 * Scans preference-filtered `TimelineBlock[]` in DOM order without allocating RegExps.
 * Author: Tanner
 */
import type { MergedToolItem, TimelineBlock } from '../components/TimelineToolGroupCard';
import { toolPreview } from '../components/ToolActivitySummary';
import { visitMarkdownHighlightSegments } from '../components/markdownInlineParser';
import { extractAllToolDiffs } from '../lib/universalDiffParser';
import { countChatFindMatches, hasChatFindMatch } from './chatFindMatch';
import { markProgrammaticInnerScroll } from './toolOutputWindow';
import { chatReadingHeight } from './chatViewportAnchors';

export interface TimelineFindMatch {
  blockId: string;
  blockIndex: number;
  blockKind: 'entry' | 'tool_group';
  entryId: string;
  toolItemId?: string;
  inThinking: boolean;
  occurrenceIndex: number;
  localOccurrenceIndex: number;
}

export interface TimelineFindIndex {
  query: string;
  matches: TimelineFindMatch[];
  totalCount: number;
  matchingBlockIds: Set<string>;
  matchingToolItemIds: Set<string>;
}

const EMPTY_SET: Set<string> = new Set();

export const EMPTY_TIMELINE_FIND_INDEX: TimelineFindIndex = {
  query: '',
  matches: [],
  totalCount: 0,
  matchingBlockIds: EMPTY_SET,
  matchingToolItemIds: EMPTY_SET,
};

export function countCaseInsensitiveOccurrences(text: string, query: string): number {
  return countChatFindMatches(text, query);
}

const MARKDOWN_SEGMENTS_CACHE_MAX_ENTRIES = 1024;
const MARKDOWN_SEGMENTS_CACHE_MAX_CHARS = 1_000_000;

interface MarkdownSegmentsCacheEntry {
  markdown: string;
  segments: readonly string[];
  chars: number;
}

const markdownSegmentsCache = new Map<string, MarkdownSegmentsCacheEntry>();
let markdownSegmentsCacheChars = 0;

const toolRestJsonCache = new WeakMap<Record<string, unknown>, string | null>();
const commandToolRestJsonCache = new WeakMap<Record<string, unknown>, string | null>();

export function clearMarkdownSegmentsCache(): void {
  markdownSegmentsCache.clear();
  markdownSegmentsCacheChars = 0;
}

export function getMarkdownSegmentsCacheStats(): { entries: number; chars: number; maxChars: number } {
  return {
    entries: markdownSegmentsCache.size,
    chars: markdownSegmentsCacheChars,
    maxChars: MARKDOWN_SEGMENTS_CACHE_MAX_CHARS,
  };
}

function getMarkdownHighlightSegments(markdown: string, cacheSlotKey?: string): readonly string[] {
  const cacheKey = cacheSlotKey ?? markdown;
  const existing = markdownSegmentsCache.get(cacheKey);
  if (existing !== undefined) {
    if (existing.markdown === markdown) {
      markdownSegmentsCache.delete(cacheKey);
      markdownSegmentsCache.set(cacheKey, existing);
      return existing.segments;
    }
    markdownSegmentsCache.delete(cacheKey);
    markdownSegmentsCacheChars -= existing.chars;
  }

  const segments: string[] = [];
  let segmentsChars = 0;
  visitMarkdownHighlightSegments(markdown, (segment) => {
    segments.push(segment);
    segmentsChars += segment.length;
  });

  const entryChars = markdown.length + segmentsChars;
  if (entryChars <= MARKDOWN_SEGMENTS_CACHE_MAX_CHARS) {
    while (
      markdownSegmentsCache.size >= MARKDOWN_SEGMENTS_CACHE_MAX_ENTRIES ||
      markdownSegmentsCacheChars + entryChars > MARKDOWN_SEGMENTS_CACHE_MAX_CHARS
    ) {
      const oldest = markdownSegmentsCache.entries().next().value;
      if (!oldest) break;
      markdownSegmentsCache.delete(oldest[0]);
      markdownSegmentsCacheChars -= oldest[1].chars;
    }
    markdownSegmentsCache.set(cacheKey, { markdown, segments, chars: entryChars });
    markdownSegmentsCacheChars += entryChars;
  }
  return segments;
}

function getSerializedToolRestJson(
  rawInput: Record<string, unknown>,
  commandKeyToOmit: 'command' | 'cmd' | undefined,
): string | null {
  const cache = commandKeyToOmit ? commandToolRestJsonCache : toolRestJsonCache;
  const cached = cache.get(rawInput);
  if (cached !== undefined) return cached;
  const rest: Record<string, unknown> = { ...rawInput };
  if (commandKeyToOmit) delete rest[commandKeyToOmit];
  const serialized = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : null;
  cache.set(rawInput, serialized);
  return serialized;
}

export function countMarkdownOccurrences(
  markdown: string,
  query: string,
  cacheSlotKey?: string,
): number {
  const q = query.trim();
  if (!markdown || !q) return 0;
  if (!markdown.includes('\\') && !q.includes('\n') && !q.includes('\r') && !hasChatFindMatch(markdown, q)) {
    return 0;
  }
  let count = 0;
  for (const segment of getMarkdownHighlightSegments(markdown, cacheSlotKey)) {
    count += countCaseInsensitiveOccurrences(segment, q);
  }
  return count;
}

function collectToolItemOccurrenceCount(item: MergedToolItem, query: string): number {
  let count = 0;
  if (item.argSummary) {
    count += countCaseInsensitiveOccurrences(toolPreview(item.toolName, item.argSummary), query);
  }
  const hasDiff = Boolean(extractAllToolDiffs(item)?.diffs[0]);
  const rawInput = item.rawInput;
  if (rawInput && Object.keys(rawInput).length > 0) {
    const commandKey = typeof rawInput.command === 'string' ? 'command' : 'cmd';
    const shell = item.category === 'command' && typeof rawInput[commandKey] === 'string'
      ? (rawInput[commandKey] as string)
      : undefined;
    if (typeof shell === 'string') {
      count += countCaseInsensitiveOccurrences(shell, query);
    }
    if (!hasDiff) {
      const serialized = getSerializedToolRestJson(
        rawInput,
        typeof shell === 'string' ? commandKey : undefined,
      );
      if (serialized !== null) {
        count += countCaseInsensitiveOccurrences(serialized, query);
      }
    }
  }
  if (!hasDiff && item.outputText) {
    count += countCaseInsensitiveOccurrences(item.outputText, query);
  }
  return count;
}

type TimelineFindMatchMeta = Omit<TimelineFindMatch, 'occurrenceIndex' | 'localOccurrenceIndex'>;
export type FindMatchTemplate = Omit<TimelineFindMatchMeta, 'blockIndex'> & { count: number };

export function createTimelineFindAccumulator(query: string) {
  const matches: TimelineFindMatch[] = [];
  const matchingBlockIds = new Set<string>();
  const matchingToolItemIds = new Set<string>();
  const pushMatches = (count: number, meta: TimelineFindMatchMeta) => {
    if (count <= 0) return;
    matchingBlockIds.add(meta.blockId);
    if (meta.toolItemId) matchingToolItemIds.add(meta.toolItemId);
    for (let localOccurrenceIndex = 0; localOccurrenceIndex < count; localOccurrenceIndex += 1) {
      matches.push({ ...meta, occurrenceIndex: matches.length, localOccurrenceIndex });
    }
  };
  return {
    pushMatches,
    pushSlice(slice: readonly FindMatchTemplate[], blockIndex: number) {
      for (const { count, ...meta } of slice) pushMatches(count, { ...meta, blockIndex });
    },
    build: (): TimelineFindIndex => ({
      query, matches, totalCount: matches.length, matchingBlockIds, matchingToolItemIds,
    }),
  };
}

export function createFindMatchSlice() {
  const slice: FindMatchTemplate[] = [];
  return {
    slice,
    pushMatches(count: number, meta: Omit<FindMatchTemplate, 'count'>) {
      if (count > 0) slice.push({ ...meta, count });
    },
  };
}

export function scanTimelineBlockMatches(
  block: TimelineBlock,
  query: string,
  showReasoning: boolean,
): readonly FindMatchTemplate[] {
  const { slice, pushMatches } = createFindMatchSlice();

  if (block.kind === 'tool_group') {
    const entryId = block.items[0]?.id ?? block.id;
    if (showReasoning && block.thinkingSegments && block.thinkingSegments.length > 0) {
      const joinedThinking = block.thinkingSegments.map((s) => s.trim()).filter(Boolean).join('\n\n---\n\n');
      pushMatches(countMarkdownOccurrences(joinedThinking, query, `native:tg:${block.id}:thinking`), {
        blockId: block.id,
        blockKind: 'tool_group',
        entryId,
        inThinking: true,
      });
    }
    for (const item of block.items) {
      const count = collectToolItemOccurrenceCount(item, query);
      pushMatches(count, {
        blockId: block.id,
        blockKind: 'tool_group',
        entryId: item.id,
        toolItemId: item.id,
        inThinking: false,
      });
    }
    return slice;
  }

  const entry = block.entry;
  if (
    entry.kind === 'system_delta' ||
    entry.kind === 'mode_handoff' ||
    entry.kind === 'context_edit' ||
    entry.kind === 'compaction'
  ) {
    return slice;
  }

  if (entry.kind === 'user') {
    const text = entry.content ?? '';
    pushMatches(countCaseInsensitiveOccurrences(text, query), {
      blockId: entry.id,
      blockKind: 'entry',
      entryId: entry.id,
      inThinking: false,
    });
    return slice;
  }

  const bodyText = entry.content ?? '';
  const showInlineThinking = showReasoning && !block.omitThinking && Boolean(entry.thinking?.trim());
  if (!bodyText.trim() && !showInlineThinking && !(entry.dagSnapshot && entry.dagSnapshot.length > 0)) {
    return slice;
  }

  if (showInlineThinking && entry.thinking) {
    pushMatches(countMarkdownOccurrences(entry.thinking.trim(), query, `native:e:${entry.id}:thinking`), {
      blockId: entry.id,
      blockKind: 'entry',
      entryId: entry.id,
      inThinking: true,
    });
  }

  if (bodyText.trim()) {
    pushMatches(countMarkdownOccurrences(bodyText, query, `native:e:${entry.id}:body`), {
      blockId: entry.id,
      blockKind: 'entry',
      entryId: entry.id,
      inThinking: false,
    });
  }
  return slice;
}

export function buildTimelineFindIndex(
  blocks: readonly TimelineBlock[],
  rawQuery: string,
  showReasoning: boolean,
): TimelineFindIndex {
  const query = rawQuery.trim();
  if (!query) return EMPTY_TIMELINE_FIND_INDEX;

  const accumulator = createTimelineFindAccumulator(query);
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    if (!block) continue;
    accumulator.pushSlice(scanTimelineBlockMatches(block, query, showReasoning), blockIndex);
  }
  return accumulator.build();
}

export function stepFindMatchIndex(currentIndex: number, totalCount: number, delta: 1 | -1): number {
  if (totalCount <= 0) return 0;
  const safeCurrent = Math.max(0, Math.min(currentIndex, totalCount - 1));
  return (safeCurrent + delta + totalCount) % totalCount;
}

function escapeAttr(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&');
}

export function locateActiveFindMark(
  root: HTMLElement,
  match: TimelineFindMatch,
): HTMLElement | null {
  let container: HTMLElement | null = null;
  if (match.toolItemId) {
    container = root.querySelector<HTMLElement>(`[data-message-id="tool:${escapeAttr(match.toolItemId)}"]`);
  } else if (match.blockKind === 'tool_group' && match.inThinking) {
    const groupRoot = root.querySelector<HTMLElement>(`[data-find-block-id="${escapeAttr(match.blockId)}"]`);
    container = groupRoot?.querySelector<HTMLElement>('.ah-thinking-accordion') ?? groupRoot;
  } else if (match.inThinking) {
    const entryRoot = root.querySelector<HTMLElement>(`[data-message-id="${escapeAttr(match.entryId)}"]`);
    container = entryRoot?.querySelector<HTMLElement>('.ah-thinking-accordion') ?? entryRoot;
  } else {
    container = root.querySelector<HTMLElement>(`[data-message-id="${escapeAttr(match.entryId)}"]`);
  }
  if (!container) return null;

  let marks = Array.from(container.querySelectorAll<HTMLElement>('mark.chat-find-mark'));
  if (!match.toolItemId && !match.inThinking && match.blockKind === 'entry') {
    marks = marks.filter((m) => !m.closest('.ah-thinking-accordion'));
  }
  if (match.localOccurrenceIndex < 0) return null;
  const targetAttr = String(match.localOccurrenceIndex);
  let hasIndexedMarks = false;
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]!;
    const attr = typeof mark.getAttribute === 'function' ? mark.getAttribute('data-find-occurrence') : null;
    if (attr !== null && attr !== '') {
      hasIndexedMarks = true;
      if (attr === targetAttr) return mark;
    }
  }
  if (hasIndexedMarks) {
    let unindexedIndex = 0;
    for (let i = 0; i < marks.length; i += 1) {
      const mark = marks[i]!;
      const attr = typeof mark.getAttribute === 'function' ? mark.getAttribute('data-find-occurrence') : null;
      if (attr !== null && attr !== '') break;
      if (unindexedIndex === match.localOccurrenceIndex) return mark;
      unindexedIndex += 1;
    }
    return null;
  }
  if (match.localOccurrenceIndex >= marks.length) return null;
  return marks[match.localOccurrenceIndex] ?? null;
}

export function revealCollapsedDetailsAncestors(
  mark: HTMLElement,
  stopAt?: HTMLElement | null,
): boolean {
  let openedAny = false;
  let child: HTMLElement | null = mark;
  let current: HTMLElement | null = mark.parentElement;
  while (current && current !== stopAt) {
    if (current.tagName.toUpperCase() === 'DETAILS') {
      const isInOwnSummary = child !== null && child.tagName.toUpperCase() === 'SUMMARY';
      if (!isInOwnSummary) {
        const details = current as HTMLDetailsElement;
        if (!details.open) {
          details.open = true;
          openedAny = true;
        }
      }
    }
    child = current;
    current = current.parentElement;
  }
  return openedAny;
}

export function scrollFindMarkIntoHost(
  mark: HTMLElement,
  host: HTMLElement,
  zoom: number,
): boolean {
  if (!host.clientHeight) return false;
  const inner = typeof mark.closest === 'function'
    ? mark.closest<HTMLElement>('.ah-output-pre, .ah-code-pre, .md-code-card pre, .remote-md-table-wrapper')
    : null;
  if (inner && inner !== host && inner.clientHeight > 0) {
    const innerRect = inner.getBoundingClientRect();
    const innerMarkRect = mark.getBoundingClientRect();
    if (innerMarkRect.height <= 0 && innerMarkRect.width <= 0) return false;
    if (inner.scrollWidth > inner.clientWidth) {
      const left = (innerMarkRect.left - innerRect.left) / zoom - inner.clientLeft;
      const width = innerMarkRect.width / zoom;
      if (left < 0 || left + width > inner.clientWidth) {
        inner.scrollLeft += left - Math.max(0, (inner.clientWidth - width) / 2);
      }
    }
    if (inner.scrollHeight > inner.clientHeight) {
      const innerMaxTop = Math.max(0, inner.scrollHeight - inner.clientHeight);
      const topInInner = inner.scrollTop + (innerMarkRect.top - innerRect.top) / zoom;
      const centeredInner = topInInner - Math.max(0, (inner.clientHeight - innerMarkRect.height / zoom) / 2);
      const nextInnerTop = Math.max(0, Math.min(Math.round(centeredInner), innerMaxTop));
      markProgrammaticInnerScroll(inner, nextInnerTop);
      inner.scrollTop = nextInnerTop;
    }
  }
  const hostRect = host.getBoundingClientRect();
  const markRect = mark.getBoundingClientRect();
  if (markRect.height <= 0 && markRect.width <= 0) return false;
  const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
  const markTopInHost = host.scrollTop + (markRect.top - hostRect.top) / zoom;
  const centeredTop = markTopInHost - Math.max(0, (chatReadingHeight(host, zoom) - markRect.height / zoom) / 2);
  host.scrollTop = Math.max(0, Math.min(Math.round(centeredTop), maxTop));
  return true;
}

export function resolveMatchAnchorMessageId(match: TimelineFindMatch): string {
  if (match.toolItemId) return `tool:${match.toolItemId}`;
  if (match.blockKind === 'tool_group') return `activity:${match.entryId}`;
  return match.entryId;
}
