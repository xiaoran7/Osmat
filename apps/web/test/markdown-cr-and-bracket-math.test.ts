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
  extractInlineMathBody,
  INLINE_MATH_TOKEN_SOURCE,
  splitInlineMathSegments,
} from '../src/components/MarkdownMath';
import { countMarkdownOccurrences } from '../src/utils/timelineFindIndex';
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

describe('CJK currency lookahead & inline double-dollar math', () => {
  it('keeps CJK currency literals as plain text before inline formulas', () => {
    const cases: Array<{ input: string; expectedMath: string[]; expectedPlain: string[] }> = [
      {
        input: '价格是$10元，公式$x+1$成立。',
        expectedMath: ['x+1'],
        expectedPlain: ['$10元'],
      },
      {
        input: '售价$50.00，其中$f^*(x)$为最优解。',
        expectedMath: ['f^*(x)'],
        expectedPlain: ['$50.00，'],
      },
      {
        input: '预算$10-$20元，满足$a+b=c$。',
        expectedMath: ['a+b=c'],
        expectedPlain: ['$10-$20元'],
      },
      {
        input: '区间$10～$20美元，详见$n \\ge 1$。',
        expectedMath: ['n \\ge 1'],
        expectedPlain: ['$10～$20美元'],
      },
      {
        input: '单价$10/月（原价$15/月），折扣$r = 0.8$。',
        expectedMath: ['r = 0.8'],
        expectedPlain: ['$10/月', '$15/月'],
      },
      {
        input: '成本$10k，估值$2M美元，系数$k > 0$。',
        expectedMath: ['k > 0'],
        expectedPlain: ['$10k，', '$2M美元'],
      },
      {
        input: '售价$50（不含税），结果$y=2$。',
        expectedMath: ['y=2'],
        expectedPlain: ['$50（不含税）'],
      },
      {
        input: 'Costs $10 and $20, while $f^*(x)$ is optimal.',
        expectedMath: ['f^*(x)'],
        expectedPlain: ['$10 and $20'],
      },
    ];

    for (const tc of cases) {
      const segments = splitInlineMathSegments(tc.input);
      expect(segments?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(tc.expectedMath);

      const html = renderToStaticMarkup(
        createElement(MarkdownView, { content: tc.input, isStreaming: false }),
      );
      for (const math of tc.expectedMath) {
        const escaped = math.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        expect(html).toContain(`<code class="md-math-inline md-math-fallback">${escaped}</code>`);
      }
      for (const plain of tc.expectedPlain) {
        expect(html).toContain(plain);
      }
    }
  });

  it('renders inline $$...$$ formulas cleanly without stray outer dollar signs', () => {
    const cases: Array<{ input: string; expectedMath: string[] }> = [
      { input: '质能方程 $$E=mc^2$$ 广为人知。', expectedMath: ['E=mc^2'] },
      { input: '行内带空格 $$ a + b = c $$ 与 $$ x^2 $$。', expectedMath: ['a + b = c', 'x^2'] },
      { input: '价格$10元，公式 $$\\alpha + \\beta$$ 成立。', expectedMath: ['\\alpha + \\beta'] },
      { input: '含转义美元 $$a + \\$10$$ 的行内公式。', expectedMath: ['a + \\$10'] },
    ];

    for (const tc of cases) {
      const segments = splitInlineMathSegments(tc.input);
      expect(segments?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(tc.expectedMath);

      const html = renderToStaticMarkup(
        createElement(MarkdownView, { content: tc.input, isStreaming: false }),
      );
      for (const math of tc.expectedMath) {
        expect(html).toContain(`<code class="md-math-inline md-math-fallback">${math}</code>`);
      }
      expect(html).not.toContain('$<code class="md-math-inline');
      expect(html).not.toContain('</code>$');
    }
  });

  it('preserves digit-prefixed formulas and rejects pure numbers or malformed spans', () => {
    const validFormulas = [
      { input: '公式 $2x + 1$ 与 $10^3$。', expected: ['2x + 1', '10^3'] },
      { input: '系数 $0.5\\alpha$ 和 $1 + 2 = 3$。', expected: ['0.5\\alpha', '1 + 2 = 3'] },
      { input: '差值 $10-3 = 7$、$2k + 1$、$1/xy$ 与 $10\\text{元}$。', expected: ['10-3 = 7', '2k + 1', '1/xy', '10\\text{元}'] },
    ];
    for (const tc of validFormulas) {
      const segments = splitInlineMathSegments(tc.input);
      expect(segments?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(tc.expected);
    }

    expect(extractInlineMathBody('$$')).toBeNull();
    expect(extractInlineMathBody('$$$')).toBeNull();
    expect(extractInlineMathBody('$$$$')).toBeNull();
    expect(extractInlineMathBody('$$$$$')).toBeNull();
    expect(extractInlineMathBody('$$$$$$')).toBeNull();
    expect(extractInlineMathBody('$$   $$')).toBeNull();
    expect(extractInlineMathBody('$$100$$')).toBeNull();
    expect(extractInlineMathBody('$10,000$')).toBeNull();
    expect(extractInlineMathBody('$$a$$')).toBe('a');
    expect(extractInlineMathBody('$x$')).toBe('x');

    // Pure currency, empty spans, 5+ consecutive dollar runs, escaped $, and unclosed $$ stay safe
    expect(splitInlineMathSegments('Total price is $10 and $20')).toBeNull();
    expect(splitInlineMathSegments('原价$10元，现价$8元。')).toBeNull();
    expect(splitInlineMathSegments('空分隔 $$$$ 和 $$   $$')).toBeNull();
    expect(splitInlineMathSegments('text $$$$$ here')).toBeNull();
    expect(splitInlineMathSegments('text $$$$$$ here')).toBeNull();
    expect(splitInlineMathSegments('转义 \\$10 和 \\$x\\$')).toBeNull();

    for (const rawDollars of ['text $$$$$ here', 'text $$$$$$ here']) {
      const html = renderToStaticMarkup(
        createElement(MarkdownView, { content: rawDollars, isStreaming: false }),
      );
      expect(html).toContain(rawDollars);
      expect(html).not.toContain('md-math-inline');
    }

    const mixedDollarRuns: Array<{ input: string; expectedMath: string[]; expectedPlain: string }> = [
      {
        input: 'text $$$$$ here and $x+1$',
        expectedMath: ['x+1'],
        expectedPlain: 'text $$$$$ here and ',
      },
      {
        input: '前文 $$$$$$ 与 $$E=mc^2$$ 以及 $x$$y$ 结尾',
        expectedMath: ['E=mc^2', 'x', 'y'],
        expectedPlain: '前文 $$$$$$ 与 ',
      },
      {
        input: '前 $$a$$ $$$$$$ $$b$$ 后',
        expectedMath: ['a', 'b'],
        expectedPlain: ' $$$$$$ ',
      },
    ];
    for (const tc of mixedDollarRuns) {
      const segments = splitInlineMathSegments(tc.input);
      expect(segments?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(tc.expectedMath);
      expect(segments?.filter((s) => s.type === 'text').map((s) => s.value).join('')).toContain(tc.expectedPlain);

      const html = renderToStaticMarkup(
        createElement(MarkdownView, { content: tc.input, isStreaming: false }),
      );
      expect(html).toContain(tc.expectedPlain);
      for (const math of tc.expectedMath) {
        expect(html).toContain(`<code class="md-math-inline md-math-fallback">${math}</code>`);
      }
      expect(html).not.toContain('<code class="md-math-inline md-math-fallback">$');
    }

    const unclosedInput = '未闭合 $$abc 和 $x + 1$ 后面';
    const unclosed = splitInlineMathSegments(unclosedInput);
    expect(unclosed?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(['x + 1']);
    const unclosedHtml = renderToStaticMarkup(
      createElement(MarkdownView, { content: unclosedInput, isStreaming: false }),
    );
    expect(unclosedHtml).toContain('未闭合 $$abc 和 ');
    expect(unclosedHtml).toContain('<code class="md-math-inline md-math-fallback">x + 1</code>');
    expect(unclosedHtml).not.toContain('abc 和 </code>');

    const unclosedTriple = splitInlineMathSegments('未闭合 $$$abc 和 $x + 1$ 后面');
    expect(unclosedTriple?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(['x + 1']);
  });

  it('preserves adjacent inline formulas across both splitInlineMathSegments and MarkdownView', () => {
    const cases: Array<{ input: string; expectedMath: string[] }> = [
      { input: '$x$$y$', expectedMath: ['x', 'y'] },
      { input: '$x$$1+y$', expectedMath: ['x', '1+y'] },
      { input: '$x$$y$$z$', expectedMath: ['x', 'y', 'z'] },
      { input: '公式 $$x$$$$y$$ 结束', expectedMath: ['x', 'y'] },
      { input: '$$x$$$y$', expectedMath: ['x', 'y'] },
      { input: '$x$$$y$$', expectedMath: ['x', 'y'] },
    ];

    for (const tc of cases) {
      const segments = splitInlineMathSegments(tc.input);
      expect(segments?.filter((s) => s.type === 'math').map((s) => s.value)).toEqual(tc.expectedMath);

      const html = renderToStaticMarkup(
        createElement(MarkdownView, { content: tc.input, isStreaming: false }),
      );
      for (const math of tc.expectedMath) {
        expect(html).toContain(`<code class="md-math-inline md-math-fallback">${math}</code>`);
      }
      expect(html).not.toContain('$<code class="md-math-inline');
      expect(html).not.toContain('</code>$');
    }
  });

  it('keeps INLINE_MATH_TOKEN_SOURCE capturing-group-free and streaming cache monotonic', () => {
    // Verify INLINE_MATH_TOKEN_SOURCE introduces zero capturing groups
    const probe = new RegExp(`(?:${INLINE_MATH_TOKEN_SOURCE})|()`);
    const probeMatch = probe.exec('');
    expect(probeMatch?.length).toBe(2);

    // Verify positional capture groups after INLINE_MATH_TOKEN_SOURCE in renderInlineMarkdown
    const inlineDoc =
      '按键 <kbd>Ctrl</kbd>、上标 <sup>2</sup>、下标 <sub>i</sub>、公式 $$E=mc^2$$ 与 [链接](https://example.com) 及 ![图](https://example.com/a.png)';
    const html = renderToStaticMarkup(
      createElement(MarkdownView, { content: inlineDoc, isStreaming: false }),
    );
    expect(html).toContain('<kbd class="md-kbd">Ctrl</kbd>');
    expect(html).toContain('<sup>2</sup>');
    expect(html).toContain('<sub>i</sub>');
    expect(html).toContain('<code class="md-math-inline md-math-fallback">E=mc^2</code>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('src="https://example.com/a.png"');

    // Streaming replay with CJK currency + inline $$...$$ keeps zero cache invalidations
    const streamDoc = [
      '第一段：单价$10元，区间$10-$20，行内公式 $$E=mc^2$$。',
      '',
      '第二段：满足 $2x + 1 = 5$ 与 $0.5\\alpha$，价格$50（不含税）。',
    ].join('\n');
    const replay = replayStreaming(streamDoc, 7);
    expect(replay.invalidations).toBe(0);
    expect(replay.blocks).toEqual(splitMarkdownBlocks(streamDoc));
    // Find-in-Chat indexing stays 1:1 with rendered <mark class="chat-find-mark"> on mixed CJK currency + $$...$$ + $$$$$
    const findDoc = '价格$10元与 $$$$$ 以及公式 $$E=mc^2$$ 和 $10元 结尾。';
    const findHtml = renderToStaticMarkup(
      createElement(MarkdownView, { content: findDoc, isStreaming: false, findQuery: '$10元' }),
    );
    const markCount = (findHtml.match(/class="chat-find-mark"/g) ?? []).length;
    expect(markCount).toBe(2);
    expect(countMarkdownOccurrences(findDoc, '$10元')).toBe(markCount);
  });
});
