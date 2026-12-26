/**
 * Osmat — Regression tests for standalone CR linebreaks and streaming unclosed `\[` display math settling.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeLatexDelimiters } from '@xiaoran7/agenthub-remote-core/chat-ux';
import { normalizeMarkdownLineEndings } from '../src/components/MarkdownExtras';
import {
  MarkdownView,
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
  stepStreamingMarkdownCache,
} from '../src/components/MarkdownView';

function replayStreaming(doc: string, step = 13) {
  let cache = { settledPrefix: '', settledBlocks: [] as string[] };
  let invalidations = 0;
  let lastBlocks: string[] = [];

  for (let cut = step; cut < doc.length; cut += step) {
    const partial = doc.slice(0, cut);
    const normalized = normalizeLatexDelimiters(normalizeMarkdownLineEndings(partial));
    if (cache.settledPrefix && !normalized.startsWith(cache.settledPrefix)) {
      invalidations += 1;
    }
    const stepped = stepStreamingMarkdownCache(cache, partial);
    cache = stepped.nextCache;
    lastBlocks = stepped.blocks;
  }

  const finalNormalized = normalizeLatexDelimiters(normalizeMarkdownLineEndings(doc));
  if (cache.settledPrefix && !finalNormalized.startsWith(cache.settledPrefix)) {
    invalidations += 1;
  }
  const finalStep = stepStreamingMarkdownCache(cache, doc);
  lastBlocks = finalStep.blocks;

  return { invalidations, blocks: lastBlocks, finalCache: finalStep.nextCache };
}

describe('Markdown CR linebreak normalization & unclosed \\[ display math settle deferral', () => {
  it('normalizes standalone CR and mixed CR/CRLF/LF Chinese paragraphs, fences, and GFM tables to match LF output', () => {
    const lfDoc = [
      '第一段：中文摘要与说明。',
      '',
      '```ts',
      'const greeting = "你好";',
      'export const answer = 42;',
      '```',
      '',
      '| 指标 | 数值 |',
      '| --- | ---: |',
      '| 延迟 | 12ms |',
      '| 吞吐 | 980/s |',
    ].join('\n');

    const crOnlyDoc = lfDoc.replace(/\n/g, '\r');
    const mixedDoc = [
      '第一段：中文摘要与说明。',
      '\r\r',
      '```ts\r\nconst greeting = "你好";\rexport const answer = 42;\n```',
      '\r\n\r',
      '| 指标 | 数值 |\r| --- | ---: |\r\n| 延迟 | 12ms |\n| 吞吐 | 980/s |',
    ].join('');

    const expectedBlocks = splitMarkdownBlocks(lfDoc);
    expect(expectedBlocks).toHaveLength(3);
    expect(splitMarkdownBlocks(crOnlyDoc)).toEqual(expectedBlocks);
    expect(splitMarkdownBlocks(mixedDoc)).toEqual(expectedBlocks);

    // Streaming replay with 1-char step (splits every \r\n boundary across chunks) has zero invalidations
    const crReplay = replayStreaming(crOnlyDoc, 7);
    expect(crReplay.invalidations).toBe(0);
    expect(crReplay.blocks).toEqual(expectedBlocks);

    const mixedReplay = replayStreaming(mixedDoc, 1);
    expect(mixedReplay.invalidations).toBe(0);
    expect(mixedReplay.blocks).toEqual(expectedBlocks);
  });

  it('defers settling across blank lines inside unclosed \\[ display math with zero cache invalidations', () => {
    const paragraphs = Array.from(
      { length: 80 },
      (_, idx) => `第 ${idx + 1} 段：流式输出稳定渲染段落。`,
    );
    const fullDoc = [
      paragraphs.join('\n\n'),
      '',
      '\\[',
      '\\begin{aligned}',
      'a &= 1 \\\\',
      '',
      'b &= 2',
      '\\end{aligned}',
      '\\]',
      '',
      '收尾段落：公式闭合后保持零缓存失效。',
    ].join('\n');

    const oneShot = splitMarkdownBlocks(fullDoc);
    expect(oneShot).toHaveLength(82);

    const replay = replayStreaming(fullDoc, 19);
    expect(replay.invalidations).toBe(0);
    expect(replay.blocks).toEqual(oneShot);
    expect(replay.blocks[80]).toContain('\\begin{aligned}');
    expect(replay.blocks[80]).toContain('b &= 2');
  });

  it('keeps settledPrefix monotonic when \\[ immediately follows a paragraph, heading, or inline text', () => {
    const cases = [
      '前导段落\n\\[\nx = 1\n\ny = 2\n\\]\n\n后续段落',
      '# 标题一\n\\[\nx = 1\n\ny = 2\n\\]\n\n后续段落',
      '# 行内标题 \\[\nx = 1\n\ny = 2\n\\]\n\n后续段落',
      '第一段\n\n行内引导 \\[\nx = 1\n\ny = 2\n\\]\n\n后续段落',
    ];

    for (const doc of cases) {
      const expected = splitMarkdownBlocks(doc);
      const replay = replayStreaming(doc, 3);
      expect(replay.invalidations).toBe(0);
      expect(replay.blocks).toEqual(expected);
    }
  });

  it('still settles literal \\[ inside fenced code blocks and inline code spans normally', () => {
    const fencedDoc = [
      '```tex',
      '\\[',
      'a = 1',
      '',
      'b = 2',
      '```',
      '',
      '代码块后的段落',
    ].join('\n');

    const fencedSplit = splitMarkdownBlocksWithSettleOffset(fencedDoc);
    expect(fencedSplit.settledCount).toBe(1);
    expect(fencedSplit.settledOffset).toBeGreaterThan(0);
    expect(fencedSplit.blocks).toHaveLength(2);

    const inlineCodeDoc = '行内代码 `\\[` 与双反引号 `` `\\[` `` 不会阻塞。\n\n后续段落';
    const inlineSplit = splitMarkdownBlocksWithSettleOffset(inlineCodeDoc);
    expect(inlineSplit.settledCount).toBe(1);
    expect(inlineSplit.settledOffset).toBeGreaterThan(0);
    expect(inlineSplit.blocks).toEqual(['行内代码 `\\[` 与双反引号 `` `\\[` `` 不会阻塞。', '后续段落']);
  });

  it('flushes an abandoned unclosed \\[ cleanly when streaming stops', () => {
    const abandoned = '首段内容\n\n\\[\nx = 1\n\ny = 2';
    const streamingStep = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, abandoned);
    expect(streamingStep.nextCache.settledBlocks).toEqual(['首段内容']);
    expect(streamingStep.blocks).toEqual(['首段内容', '\\[\nx = 1', 'y = 2']);

    const finalHtml = renderToStaticMarkup(
      createElement(MarkdownView, { content: abandoned, isStreaming: false }),
    );
    expect(finalHtml).toContain('首段内容');
    expect(finalHtml).toContain('x = 1');
    expect(finalHtml).toContain('y = 2');
  });
});


it('keeps open comments and math ahead of new fence or math openers during streaming', () => {
  const comments = [
    ['<!--', '$$x$$', 'inside comment', '-->', '', 'Visible'].join('\n'),
    ['<!--', '```', 'hidden', '```', '-->', '', 'Visible'].join('\n'),
  ];
  for (const doc of comments) {
    expect(splitMarkdownBlocks(doc)).toEqual(['Visible']);
    expect(replayStreaming(doc, 1).blocks).toEqual(['Visible']);
  }
  const math = ['$$', '```', '| a | b |', '```', '## h'].join('\n');
  expect(splitMarkdownBlocks(math)).toHaveLength(1);
  expect(replayStreaming(math, 1).blocks).toEqual(splitMarkdownBlocks(math));
});
