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

export function stepStreamingMarkdownCache(
  cache: { settledPrefix: string; settledBlocks: string[] },
  rawContent: string,
): { nextCache: { settledPrefix: string; settledBlocks: string[] }; blocks: string[] } {
  // Always normalize CRLF and LaTeX delimiters (`\(...\)`, `\[...\]`) into the same
  // coordinate space before prefix slicing so offset lengths never drift during streaming.
  const crNormalized = rawContent.indexOf('\r') === -1 ? rawContent : rawContent.replace(/\r\n/g, '\n');
  const normalized = normalizeLatexDelimiters(crNormalized);

  if (cache.settledPrefix && normalized.startsWith(cache.settledPrefix)) {
    const tailRaw = normalized.slice(cache.settledPrefix.length);
    const tailSplit = splitMarkdownBlocksWithSettleOffset(tailRaw, true);
    if (tailSplit.settledOffset > 0) {
      const newlySettled = tailSplit.blocks.slice(0, tailSplit.settledCount);
      const nextSettledBlocks = cache.settledBlocks.concat(newlySettled);
      const nextCache = {
        settledPrefix: cache.settledPrefix + tailRaw.slice(0, tailSplit.settledOffset),
        settledBlocks: nextSettledBlocks,
      };
      const activeTail = tailSplit.blocks.slice(tailSplit.settledCount);
      return {
        nextCache,
        blocks: activeTail.length > 0 ? nextSettledBlocks.concat(activeTail) : nextSettledBlocks,
      };
    }
    return {
      nextCache: cache,
      blocks: tailSplit.blocks.length > 0 ? cache.settledBlocks.concat(tailSplit.blocks) : cache.settledBlocks,
    };
  }

  const fullSplit = splitMarkdownBlocksWithSettleOffset(normalized, true);
  const nextCache =
    fullSplit.settledOffset > 0
      ? {
          settledPrefix: normalized.slice(0, fullSplit.settledOffset),
          settledBlocks: fullSplit.blocks.slice(0, fullSplit.settledCount),
        }
      : { settledPrefix: '', settledBlocks: [] };
  return { nextCache, blocks: fullSplit.blocks };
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
  const streamCacheRef = useRef<{ settledPrefix: string; settledBlocks: string[] }>({
    settledPrefix: '',
    settledBlocks: [],
  });

  const blocks = useMemo(() => {
    if (!isStreaming) {
      streamCacheRef.current = { settledPrefix: '', settledBlocks: [] };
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
        <MarkdownBlockItem
          key={`${keyPrefix}-b-${idx}`}
          block={block}
          findQuery={findQuery}
          blockKey={`${keyPrefix}-${idx}`}
          isStreaming={isStreaming}
        />
      ))}
    </div>
  );
});
