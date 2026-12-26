/**
 * Pure non-destructive Find-in-Chat match indexer & DOM mark locator (`timelineFindIndex.ts`).
 * Scans preference-filtered `TimelineBlock[]` in DOM order without allocating RegExps.
 * Author: Tanner
 */
import type { MergedToolItem, TimelineBlock } from '../components/TimelineToolGroupCard';
import { toolPreview } from '../components/ToolActivitySummary';
import { visitMarkdownHighlightSegments } from '../components/markdownInlineParser';
import { extractAllToolDiffs } from '../lib/universalDiffParser';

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

export function countCaseInsensitiveOccurrences(text: string, lowerQuery: string): number {
  if (!text || !lowerQuery) return 0;
  const haystack = text.toLowerCase();
  const step = lowerQuery.length;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length - step) {
    const found = haystack.indexOf(lowerQuery, pos);
    if (found === -1) break;
    count += 1;
    pos = found + step;
  }
  return count;
}

export function countMarkdownOccurrences(markdown: string, lowerQuery: string): number {
  if (!markdown || !lowerQuery) return 0;
  let count = 0;
  visitMarkdownHighlightSegments(markdown, (segment) => {
    count += countCaseInsensitiveOccurrences(segment, lowerQuery);
  });
  return count;
}

function collectToolItemOccurrenceCount(item: MergedToolItem, lowerQuery: string): number {
  let count = 0;
  if (item.argSummary) {
    count += countCaseInsensitiveOccurrences(toolPreview(item.toolName, item.argSummary), lowerQuery);
  }
  const hasDiff = Boolean(extractAllToolDiffs(item)?.diffs[0]);
  const rawInput = item.rawInput;
  if (rawInput && Object.keys(rawInput).length > 0) {
    const commandKey = typeof rawInput.command === 'string' ? 'command' : 'cmd';
    const shell = item.category === 'command' && typeof rawInput[commandKey] === 'string'
      ? (rawInput[commandKey] as string)
      : undefined;
    if (typeof shell === 'string') {
      count += countCaseInsensitiveOccurrences(shell, lowerQuery);
    }
    if (!hasDiff) {
      const rest: Record<string, unknown> = { ...rawInput };
      if (typeof shell === 'string') delete rest[commandKey];
      if (Object.keys(rest).length > 0) {
        count += countCaseInsensitiveOccurrences(JSON.stringify(rest, null, 2), lowerQuery);
      }
    }
  }
  if (!hasDiff && item.outputText) {
    count += countCaseInsensitiveOccurrences(item.outputText, lowerQuery);
  }
  return count;
}

export function buildTimelineFindIndex(
  blocks: readonly TimelineBlock[],
  rawQuery: string,
  showReasoning: boolean,
): TimelineFindIndex {
  const query = rawQuery.trim();
  if (!query) return EMPTY_TIMELINE_FIND_INDEX;

  const lowerQuery = query.toLowerCase();
  const matches: TimelineFindMatch[] = [];
  const matchingBlockIds = new Set<string>();
  const matchingToolItemIds = new Set<string>();

  const pushMatches = (
    count: number,
    meta: Omit<TimelineFindMatch, 'occurrenceIndex' | 'localOccurrenceIndex'>,
  ) => {
    if (count <= 0) return;
    matchingBlockIds.add(meta.blockId);
    if (meta.toolItemId) matchingToolItemIds.add(meta.toolItemId);
    for (let i = 0; i < count; i += 1) {
      matches.push({
        ...meta,
        occurrenceIndex: matches.length,
        localOccurrenceIndex: i,
      });
    }
  };

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    if (!block) continue;

    if (block.kind === 'tool_group') {
      const entryId = block.items[0]?.id ?? block.id;
      if (showReasoning && block.thinkingSegments && block.thinkingSegments.length > 0) {
        const joinedThinking = block.thinkingSegments.map((s) => s.trim()).filter(Boolean).join('\n\n---\n\n');
        pushMatches(countMarkdownOccurrences(joinedThinking, lowerQuery), {
          blockId: block.id,
          blockIndex,
          blockKind: 'tool_group',
          entryId,
          inThinking: true,
        });
      }
      for (const item of block.items) {
        const count = collectToolItemOccurrenceCount(item, lowerQuery);
        pushMatches(count, {
          blockId: block.id,
          blockIndex,
          blockKind: 'tool_group',
          entryId: item.id,
          toolItemId: item.id,
          inThinking: false,
        });
      }
      continue;
    }

    const entry = block.entry;
    if (
      entry.kind === 'system_delta' ||
      entry.kind === 'mode_handoff' ||
      entry.kind === 'context_edit' ||
      entry.kind === 'compaction'
    ) {
      continue;
    }

    if (entry.kind === 'user') {
      const text = entry.content ?? '';
      pushMatches(countCaseInsensitiveOccurrences(text, lowerQuery), {
        blockId: entry.id,
        blockIndex,
        blockKind: 'entry',
        entryId: entry.id,
        inThinking: false,
      });
      continue;
    }

    const bodyText = entry.content ?? '';
    const showInlineThinking = showReasoning && !block.omitThinking && Boolean(entry.thinking?.trim());
    if (!bodyText.trim() && !showInlineThinking && !(entry.dagSnapshot && entry.dagSnapshot.length > 0)) {
      continue;
    }

    if (showInlineThinking && entry.thinking) {
      pushMatches(countMarkdownOccurrences(entry.thinking.trim(), lowerQuery), {
        blockId: entry.id,
        blockIndex,
        blockKind: 'entry',
        entryId: entry.id,
        inThinking: true,
      });
    }

    if (bodyText.trim()) {
      pushMatches(countMarkdownOccurrences(bodyText, lowerQuery), {
        blockId: entry.id,
        blockIndex,
        blockKind: 'entry',
        entryId: entry.id,
        inThinking: false,
      });
    }
  }

  return {
    query,
    matches,
    totalCount: matches.length,
    matchingBlockIds,
    matchingToolItemIds,
  };
}

export function stepFindMatchIndex(currentIndex: number, totalCount: number, delta: 1 | -1): number {
  if (totalCount <= 0) return 0;
  const safeCurrent = ((currentIndex % totalCount) + totalCount) % totalCount;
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
  if (match.localOccurrenceIndex < 0 || match.localOccurrenceIndex >= marks.length) return null;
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
  const hostRect = host.getBoundingClientRect();
  const markRect = mark.getBoundingClientRect();
  if (markRect.height <= 0 && markRect.width <= 0) return false;
  const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
  const markTopInHost = host.scrollTop + (markRect.top - hostRect.top) / zoom;
  const centeredTop = markTopInHost - Math.max(0, (host.clientHeight - markRect.height / zoom) / 2);
  host.scrollTop = Math.max(0, Math.min(Math.round(centeredTop), maxTop));
  return true;
}

export function resolveMatchAnchorMessageId(match: TimelineFindMatch): string {
  if (match.toolItemId) return `tool:${match.toolItemId}`;
  if (match.blockKind === 'tool_group') return `activity:${match.entryId}`;
  return match.entryId;
}
