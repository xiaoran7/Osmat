const REFERENCE_DEF_RE = /^[ ]{0,3}\[[^\]]+\]:/mu;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/u;

function nextMarkdownFence(
  line: string,
  activeFence: string | null,
): string | null {
  const trimmed = line.trimStart();
  const trimmedBoth = trimmed.trimEnd();
  if (activeFence) {
    if (activeFence === "$$") {
      return trimmedBoth.endsWith("$$") ? null : activeFence;
    }
    if (activeFence === "\\[") {
      return trimmedBoth.endsWith("\\]") ? null : activeFence;
    }
    const closeMatch = /^(`{3,}|~{3,})[ \t]*$/u.exec(trimmed);
    const marker = closeMatch?.[1];
    return marker?.startsWith(activeFence) ? null : activeFence;
  }

  if (trimmedBoth.startsWith("$$")) {
    if (trimmedBoth.length > 2 && trimmedBoth.endsWith("$$")) return null;
    return "$$";
  }
  if (trimmedBoth.startsWith("\\[")) {
    if (trimmedBoth.length > 2 && trimmedBoth.endsWith("\\]")) return null;
    return "\\[";
  }

  const marker = /^(`{3,}|~{3,})/u.exec(trimmed)?.[1];
  if (!marker) return null;
  return marker[0] === "~" || !trimmed.slice(marker.length).includes("`")
    ? marker
    : null;
}

export function isInsideMarkdownFence(markdown: string): boolean {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return false;
  let activeFence: string | null = null;
  let start = 0;
  const len = markdown.length;
  while (start <= len) {
    const nl = markdown.indexOf("\n", start);
    const line = nl === -1 ? markdown.slice(start) : markdown.slice(start, nl);
    activeFence = nextMarkdownFence(line, activeFence);
    if (nl === -1) break;
    start = nl + 1;
  }
  return activeFence !== null;
}

function startsWithListItem(blockLines: readonly string[]): boolean {
  for (const line of blockLines) {
    if (line.trim().length === 0) continue;
    return LIST_ITEM_RE.test(line);
  }
  return false;
}

function splitMarkdownSegment(
  segment: string,
  baseOffset: number,
): {
  blocks: string[];
  blockStarts: number[];
  blockIsList: boolean[];
} {
  const rawBlocks: string[][] = [];
  const rawStarts: number[] = [];
  let current: string[] = [];
  let currentStart = baseOffset;
  let activeFence: string | null = null;

  const flush = (): void => {
    if (current.length === 0) return;
    let nonBlank = false;
    for (let i = 0; i < current.length; i++) {
      if (current[i]!.trim().length > 0) {
        nonBlank = true;
        break;
      }
    }
    if (nonBlank) {
      rawBlocks.push(current);
      rawStarts.push(currentStart);
    }
    current = [];
  };

  let pos = 0;
  const len = segment.length;
  while (pos <= len) {
    const nl = segment.indexOf("\n", pos);
    const line = nl === -1 ? segment.slice(pos) : segment.slice(pos, nl);
    const trimmed = line.trimStart();

    if (activeFence !== null) {
      if (current.length === 0) currentStart = baseOffset + pos;
      current.push(line);
      activeFence = nextMarkdownFence(line, activeFence);
    } else {
      activeFence = nextMarkdownFence(line, null);
      if (activeFence) {
        if (current.length > 0 && current[current.length - 1]!.trim() === "") {
          flush();
        }
        if (current.length === 0) currentStart = baseOffset + pos;
        current.push(line);
      } else if (trimmed.length === 0) {
        flush();
      } else {
        if (current.length === 0) currentStart = baseOffset + pos;
        current.push(line);
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }
  flush();

  const blocks: string[] = [];
  const blockStarts: number[] = [];
  const blockIsList: boolean[] = [];
  let prevWasList = false;
  for (let i = 0; i < rawBlocks.length; i++) {
    const blockLines = rawBlocks[i]!;
    const isList = startsWithListItem(blockLines);
    const text = blockLines.join("\n");
    if (isList && prevWasList && blocks.length > 0) {
      blocks[blocks.length - 1] = `${blocks[blocks.length - 1]}\n\n${text}`;
    } else {
      blocks.push(text);
      blockStarts.push(rawStarts[i]!);
      blockIsList.push(isList);
    }
    prevWasList = isList;
  }
  return { blocks, blockStarts, blockIsList };
}

interface MarkdownBlockCacheEntry {
  source: string;
  blocks: string[];
  /** Byte offset where the last (still-mutable) block begins in `source`. */
  tailOffset: number;
  /** Number of frozen prefix blocks before `tailOffset`. */
  frozenCount: number;
  /** Whether the last frozen block (if any) was a list block. */
  lastFrozenIsList: boolean;
}

const STREAM_BLOCK_CACHE: MarkdownBlockCacheEntry[] = [];
const MAX_STREAM_BLOCK_CACHE = 4;

function saveStreamCache(entry: MarkdownBlockCacheEntry): void {
  if (STREAM_BLOCK_CACHE.length >= MAX_STREAM_BLOCK_CACHE) {
    STREAM_BLOCK_CACHE.shift();
  }
  STREAM_BLOCK_CACHE.push(entry);
}

/**
 * Splits Markdown into top-level logical blocks so streaming renders can
 * memoize completed paragraphs, tables, lists, and fenced code blocks instead
 * of re-parsing the entire message AST on every token delta.
 *
 * Maintains a small incremental prefix cache so streaming token appends only
 * rescan the active trailing block in O(delta) time instead of O(document).
 *
 * Documents containing CommonMark reference link definitions or footnotes stay
 * intact as a single block so cross-block references always resolve.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];

  // Fast incremental streaming path: when `markdown` strictly extends a cached
  // streaming document, only rescan from the start of the active trailing block.
  for (let i = STREAM_BLOCK_CACHE.length - 1; i >= 0; i--) {
    const cached = STREAM_BLOCK_CACHE[i]!;
    if (markdown === cached.source) {
      return cached.blocks;
    }
    if (
      cached.frozenCount > 0 &&
      markdown.length > cached.source.length &&
      markdown.charCodeAt(0) === cached.source.charCodeAt(0) &&
      markdown.charCodeAt(cached.source.length - 1) ===
        cached.source.charCodeAt(cached.source.length - 1) &&
      markdown.startsWith(cached.source)
    ) {
      const tailSlice = markdown.slice(cached.tailOffset);
      if (tailSlice.includes("]:") && REFERENCE_DEF_RE.test(tailSlice)) {
        return [markdown];
      }
      const tailRes = splitMarkdownSegment(tailSlice, cached.tailOffset);
      // Merge the first tail block with the last frozen block if both are lists.
      if (
        cached.lastFrozenIsList &&
        tailRes.blocks.length > 0 &&
        tailRes.blockIsList[0]
      ) {
        // Fall back to full split for loose list continuation across boundary.
        break;
      }
      const mergedBlocks = cached.blocks
        .slice(0, cached.frozenCount)
        .concat(tailRes.blocks);
      const nextFrozenCount = Math.max(0, mergedBlocks.length - 1);
      const nextTailOffset =
        tailRes.blockStarts.length > 0
          ? tailRes.blockStarts[tailRes.blockStarts.length - 1]!
          : cached.tailOffset;
      const nextLastFrozenIsList =
        tailRes.blocks.length > 1
          ? tailRes.blockIsList[tailRes.blocks.length - 2]!
          : cached.lastFrozenIsList;

      STREAM_BLOCK_CACHE[i] = {
        source: markdown,
        blocks: mergedBlocks,
        tailOffset: nextTailOffset,
        frozenCount: nextFrozenCount,
        lastFrozenIsList: nextLastFrozenIsList,
      };
      return mergedBlocks;
    }
  }

  if (markdown.includes("]:") && REFERENCE_DEF_RE.test(markdown)) {
    return [markdown];
  }

  const res = splitMarkdownSegment(markdown, 0);
  if (res.blocks.length > 1) {
    saveStreamCache({
      source: markdown,
      blocks: res.blocks,
      tailOffset: res.blockStarts[res.blockStarts.length - 1]!,
      frozenCount: res.blocks.length - 1,
      lastFrozenIsList: res.blockIsList[res.blocks.length - 2]!,
    });
  } else if (res.blocks.length === 1) {
    saveStreamCache({
      source: markdown,
      blocks: res.blocks,
      tailOffset: 0,
      frozenCount: 0,
      lastFrozenIsList: false,
    });
  }
  return res.blocks;
}
