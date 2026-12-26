/**
 * Osmat — Memoized Nested Markdown Container Body with Incremental Streaming Cache (`NestedMarkdownBody.tsx`).
 * - Gives `<details>`, GFM callouts, and blockquotes their own `StreamingMarkdownCache` ref while streaming
 *   and reuses `getCachedMarkdownBlocks` once settled.
 * Author: Tanner
 */
import { memo, useMemo, useRef, type ComponentType, type ReactNode } from 'react';
import {
  EMPTY_STREAMING_CACHE,
  getCachedMarkdownBlocks,
  stepStreamingMarkdownCache,
  type StreamingMarkdownCache,
} from './markdownStreamingCache';

export interface NestedMarkdownBlockProps {
  block: string;
  findQuery: string;
  blockKey: string;
  isStreaming: boolean;
  nestDepth?: number;
}

export const NestedMarkdownBody = memo(function NestedMarkdownBody({
  content,
  findQuery,
  keyBase,
  isStreaming,
  nestDepth,
  BlockComponent,
  wrapperClassName,
  fallback = null,
}: {
  content: string;
  findQuery: string;
  keyBase: string;
  isStreaming: boolean;
  nestDepth: number;
  BlockComponent: ComponentType<NestedMarkdownBlockProps>;
  wrapperClassName?: string;
  fallback?: ReactNode;
}) {
  const streamCacheRef = useRef<StreamingMarkdownCache>(EMPTY_STREAMING_CACHE);

  const blocks = useMemo(() => {
    if (!content || nestDepth >= 2) {
      streamCacheRef.current = EMPTY_STREAMING_CACHE;
      return [];
    }
    if (!isStreaming) {
      streamCacheRef.current = EMPTY_STREAMING_CACHE;
      return getCachedMarkdownBlocks(content);
    }
    const { nextCache, blocks: nextBlocks } = stepStreamingMarkdownCache(streamCacheRef.current, content);
    streamCacheRef.current = nextCache;
    return nextBlocks;
  }, [content, isStreaming, nestDepth]);

  if (blocks.length === 0) return fallback ?? null;

  const rendered = blocks.map((ib, idx) => (
    <BlockComponent
      key={`${keyBase}${idx}`}
      block={ib}
      findQuery={findQuery}
      blockKey={`${keyBase}${idx}`}
      isStreaming={isStreaming && idx === blocks.length - 1}
      nestDepth={nestDepth + 1}
    />
  ));

  return wrapperClassName ? <div className={wrapperClassName}>{rendered}</div> : <>{rendered}</>;
});
