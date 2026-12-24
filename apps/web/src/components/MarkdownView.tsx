/**
 * Osmat v2.4.4 — Streaming GFM Markdown Block Splitter & Incremental Cache (`MarkdownView.tsx`).
 * - Tracks exact CommonMark fence state (`fenceMarker === null` + `buf.length === 0` after `\n`)
 *   instead of regex backtick parity so nested 4-backtick fences and inner blank lines never corrupt streaming cache.
 * Author: Tanner
 */
import { memo, useMemo, useRef } from 'react';
import { normalizeLatexDelimiters } from '@xiaoran7/agenthub-remote-core/chat-ux';
import {
  MarkdownBlockItem,
  copyTextUniversal,
  isSafeHref,
  renderInlineMarkdown,
} from './MarkdownCodeAndBlocks';
import {
  normalizeMarkdownLineEndings,
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
  type MarkdownBlockSplitResult,
} from './MarkdownExtras';

export {
  copyTextUniversal,
  isSafeHref,
  renderInlineMarkdown,
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
  type MarkdownBlockSplitResult,
};

export interface StreamingMarkdownCache {
  settledPrefix: string;
  settledBlocks: string[];
  settledRawPrefix?: string;
  settledRawLength?: number;
}

const EMPTY_STREAMING_CACHE: StreamingMarkdownCache = {
  settledPrefix: '',
  settledBlocks: [],
  settledRawPrefix: '',
  settledRawLength: 0,
};

/**
 * Maps a character offset in `normalizeLatexDelimiters(lfTail)` back to the exact
 * character offset in `lfTail`. Returns `0` when settlement must be deferred (e.g.
 * `targetNormOffset` falls inside a synthesized LaTeX replacement, an unclosed/split
 * inline-code backtick span, or past an unclosed delimiter that could still rewrite
 * earlier or subsequent blocks).
 */
function mapNormalizedLatexOffsetToLf(lfTail: string, targetNormOffset: number): number {
  if (targetNormOffset <= 0) return 0;
  if (!lfTail.includes('\\(') && !lfTail.includes('\\[') && !lfTail.includes('`')) {
    return targetNormOffset <= lfTail.length ? targetNormOffset : 0;
  }

  const len = lfTail.length;
  let i = 0;
  let normPos = 0;
  let atLineStart = true;

  while (i < len && normPos < targetNormOffset) {
    // Mirror `normalizeLatexDelimiters`: fenced code blocks are copied verbatim (1:1).
    if (atLineStart) {
      let ws = i;
      while (ws < len && (lfTail[ws] === ' ' || lfTail[ws] === '\t')) ws += 1;
      const ch = lfTail[ws];
      if (ch === '`' || ch === '~') {
        let run = ws;
        while (run < len && lfTail[run] === ch) run += 1;
        const fenceLen = run - ws;
        if (fenceLen >= 3) {
          const fence = ch.repeat(fenceLen);
          const nl = lfTail.indexOf('\n', run);
          if (nl === -1) return 0;
          let scan = nl + 1;
          let endPos = -1;
          while (scan <= len) {
            const nextNl = lfTail.indexOf('\n', scan);
            const lineEnd = nextNl === -1 ? len : nextNl;
            const trimmed = lfTail.slice(scan, lineEnd).trim();
            if (
              trimmed.length >= fenceLen &&
              trimmed.startsWith(fence) &&
              /^[`~]+$/.test(trimmed)
            ) {
              endPos = nextNl === -1 ? len : nextNl + 1;
              break;
            }
            if (nextNl === -1) break;
            scan = nextNl + 1;
          }
          if (endPos === -1) return 0;
          const spanLen = endPos - i;
          if (targetNormOffset < normPos + spanLen) return 0;
          normPos += spanLen;
          i = endPos;
          atLineStart = true;
          continue;
        }
      }
    }

    const ch = lfTail[i]!;
    // Mirror `normalizeLatexDelimiters`: inline code spans are copied verbatim (1:1).
    // Defer settlement if a backtick run is unclosed (a later closing backtick can
    // retroactively suppress LaTeX normalization across blank lines) or if `targetNormOffset`
    // lands inside a closed multi-line span (splitting opening/closing backticks flips parity).
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < len && lfTail[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const close = lfTail.indexOf(delim, i + ticks);
      if (close === -1) return 0;
      const endPos = close + ticks;
      const spanLen = endPos - i;
      if (targetNormOffset < normPos + spanLen) return 0;
      normPos += spanLen;
      i = endPos;
      atLineStart = false;
      continue;
    }

    if (ch === '\\' && i + 1 < len) {
      const next = lfTail[i + 1]!;
      if (next === '(') {
        const close = lfTail.indexOf('\\)', i + 2);
        if (close !== -1 && !lfTail.slice(i + 2, close).includes('\n\n')) {
          const inner = lfTail.slice(i + 2, close).trim();
          if (inner.length > 0) {
            const outLen = inner.length + 2; // `$${inner}$`
            if (targetNormOffset < normPos + outLen) return 0;
            normPos += outLen;
            i = close + 2;
            atLineStart = false;
            continue;
          }
        } else if (close === -1) {
          const nextBlank = lfTail.indexOf('\n\n', i + 2);
          if (nextBlank === -1 || normPos + (nextBlank + 2 - i) > targetNormOffset) {
            return 0;
          }
        }
      } else if (next === '[') {
        const close = lfTail.indexOf('\\]', i + 2);
        if (close === -1) return 0;
        const inner = lfTail.slice(i + 2, close).trim();
        if (inner.length > 0) {
          const outLen = inner.length + 8; // `\n$$\n${inner}\n$$\n`
          if (targetNormOffset <= normPos + outLen) return 0;
          normPos += outLen;
          i = close + 2;
          atLineStart = false;
          continue;
        }
      }
    }

    normPos += 1;
    atLineStart = ch === '\n';
    i += 1;
  }

  return normPos === targetNormOffset ? i : 0;
}

/**
 * Maps a character offset in `normalizeMarkdownLineEndings(rawTail)` back to `rawTail`.
 * Defers settlement (`0`) if the boundary lands on a trailing `\r` at the end of `rawTail`
 * so a chunk boundary splitting `\r\n` across two deltas never settles prematurely.
 */
function mapLfOffsetToRaw(rawTail: string, lfOffset: number): number {
  if (lfOffset <= 0) return 0;
  if (rawTail.indexOf('\r') === -1) {
    return lfOffset <= rawTail.length ? lfOffset : 0;
  }
  const len = rawTail.length;
  let rawPos = 0;
  let lfPos = 0;
  while (rawPos < len && lfPos < lfOffset) {
    if (rawTail.charCodeAt(rawPos) === 13 && rawPos + 1 < len && rawTail.charCodeAt(rawPos + 1) === 10) {
      rawPos += 2;
    } else {
      rawPos += 1;
    }
    lfPos += 1;
  }
  if (lfPos !== lfOffset) return 0;
  if (rawPos === len && rawTail.charCodeAt(rawPos - 1) === 13) return 0;
  return rawPos;
}

function mapNormalizedOffsetToRaw(rawTail: string, lfTail: string, targetNormOffset: number): number {
  const lfOffset = mapNormalizedLatexOffsetToLf(lfTail, targetNormOffset);
  if (lfOffset <= 0) return 0;
  return mapLfOffsetToRaw(rawTail, lfOffset);
}

export function stepStreamingMarkdownCache(
  cache: StreamingMarkdownCache,
  rawContent: string,
): { nextCache: StreamingMarkdownCache; blocks: string[] } {
  const settledRawPrefix = cache.settledRawPrefix ?? '';
  const settledRawLength = cache.settledRawLength ?? settledRawPrefix.length;

  if (
    settledRawLength > 0 &&
    settledRawPrefix.length === settledRawLength &&
    rawContent.length >= settledRawLength &&
    rawContent.slice(0, settledRawLength) === settledRawPrefix
  ) {
    const rawTail = rawContent.slice(settledRawLength);
    const lfTail = normalizeMarkdownLineEndings(rawTail);
    const normalizedTail = normalizeLatexDelimiters(lfTail);
    const tailSplit = splitMarkdownBlocksWithSettleOffset(normalizedTail, true);
    if (tailSplit.settledOffset > 0) {
      const rawDelta = mapNormalizedOffsetToRaw(rawTail, lfTail, tailSplit.settledOffset);
      if (rawDelta > 0) {
        const newlySettled = tailSplit.blocks.slice(0, tailSplit.settledCount);
        const nextSettledBlocks = cache.settledBlocks.concat(newlySettled);
        const nextSettledRawLength = settledRawLength + rawDelta;
        const nextCache: StreamingMarkdownCache = {
          settledPrefix: cache.settledPrefix + normalizedTail.slice(0, tailSplit.settledOffset),
          settledBlocks: nextSettledBlocks,
          settledRawPrefix: rawContent.slice(0, nextSettledRawLength),
          settledRawLength: nextSettledRawLength,
        };
        const activeTail = tailSplit.blocks.slice(tailSplit.settledCount);
        return {
          nextCache,
          blocks: activeTail.length > 0 ? nextSettledBlocks.concat(activeTail) : nextSettledBlocks,
        };
      }
    }
    return {
      nextCache: cache,
      blocks: tailSplit.blocks.length > 0 ? cache.settledBlocks.concat(tailSplit.blocks) : cache.settledBlocks,
    };
  }

  const lfFull = normalizeMarkdownLineEndings(rawContent);
  const normalized = normalizeLatexDelimiters(lfFull);
  const fullSplit = splitMarkdownBlocksWithSettleOffset(normalized, true);
  if (fullSplit.settledOffset > 0) {
    const settledRawOffset = mapNormalizedOffsetToRaw(rawContent, lfFull, fullSplit.settledOffset);
    if (settledRawOffset > 0) {
      return {
        nextCache: {
          settledPrefix: normalized.slice(0, fullSplit.settledOffset),
          settledBlocks: fullSplit.blocks.slice(0, fullSplit.settledCount),
          settledRawPrefix: rawContent.slice(0, settledRawOffset),
          settledRawLength: settledRawOffset,
        },
        blocks: fullSplit.blocks,
      };
    }
  }
  return { nextCache: EMPTY_STREAMING_CACHE, blocks: fullSplit.blocks };
}

const MAX_MD_BLOCK_CACHE = 256;
const MAX_MD_BLOCK_CACHE_CHARS = 64_000;
const settledMarkdownBlocksCache = new Map<string, string[]>();

function getCachedMarkdownBlocks(content: string): string[] {
  if (content.length > MAX_MD_BLOCK_CACHE_CHARS) return splitMarkdownBlocks(content);
  const hit = settledMarkdownBlocksCache.get(content);
  if (hit) {
    settledMarkdownBlocksCache.delete(content);
    settledMarkdownBlocksCache.set(content, hit);
    return hit;
  }
  const blocks = splitMarkdownBlocks(content);
  settledMarkdownBlocksCache.set(content, blocks);
  if (settledMarkdownBlocksCache.size > MAX_MD_BLOCK_CACHE) {
    const oldest = settledMarkdownBlocksCache.keys().next().value;
    if (oldest !== undefined) settledMarkdownBlocksCache.delete(oldest);
  }
  return blocks;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  findQuery = '',
  keyPrefix = 'md',
  isStreaming = false,
}: {
  content: string;
  findQuery?: string;
  keyPrefix?: string;
  isStreaming?: boolean;
}) {
  const streamCacheRef = useRef<StreamingMarkdownCache>(EMPTY_STREAMING_CACHE);

  const blocks = useMemo(() => {
    if (!isStreaming) {
      streamCacheRef.current = EMPTY_STREAMING_CACHE;
      return getCachedMarkdownBlocks(content);
    }
    const { nextCache, blocks: nextBlocks } = stepStreamingMarkdownCache(streamCacheRef.current, content);
    streamCacheRef.current = nextCache;
    return nextBlocks;
  }, [content, isStreaming]);

  if (blocks.length === 0) return null;

  return (
    <div className={`remote-md-content${isStreaming ? ' is-streaming' : ''}`}>
      {blocks.map((block, idx) => (
        <MarkdownBlockItem key={`${keyPrefix}-b-${idx}`} block={block} findQuery={findQuery} blockKey={`${keyPrefix}-${idx}`}
          isStreaming={isStreaming && idx === blocks.length - 1} />
      ))}
    </div>
  );
});
