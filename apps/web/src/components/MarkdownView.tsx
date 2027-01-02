/**
 * Osmat v2.4.4 — Streaming GFM Markdown Block Splitter & Incremental Cache (`MarkdownView.tsx`).
 * - Tracks exact CommonMark fence state (`fenceMarker === null` + `buf.length === 0` after `\n`)
 *   instead of regex backtick parity so nested 4-backtick fences and inner blank lines never corrupt streaming cache.
 * Author: Tanner
 */
import { memo, useMemo, useRef } from 'react';
import { mayMatchMarkdown } from '../utils/chatFindMatch';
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
import {
  EMPTY_STREAMING_CACHE,
  getCachedMarkdownBlocks,
  stepStreamingMarkdownCache,
  type StreamingMarkdownCache,
} from './markdownStreamingCache';

export {
  copyTextUniversal,
  isSafeHref,
  renderInlineMarkdown,
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
  stepStreamingMarkdownCache,
  type MarkdownBlockSplitResult,
  type StreamingMarkdownCache,
};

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
        <MarkdownBlockItem key={`${keyPrefix}-b-${idx}`} block={block} blockKey={`${keyPrefix}-${idx}`}
          findQuery={findQuery && mayMatchMarkdown(block, findQuery) ? findQuery : ''}
          isStreaming={isStreaming && idx === blocks.length - 1} />
      ))}
    </div>
  );
});
