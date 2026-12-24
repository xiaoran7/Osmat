/**
 * Osmat — Regression tests for settled raw offset tracking in `stepStreamingMarkdownCache`.
 * Verifies exact character-by-character parity with `splitMarkdownBlocks` across plain LF,
 * CRLF/CR, LaTeX `\(...\)` & `\[...\]`, unclosed `\[`, fences/inline code, and mid-stream edits.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  splitMarkdownBlocks,
  stepStreamingMarkdownCache,
  type StreamingMarkdownCache,
} from '../src/components/MarkdownView';

function assertIncrementalParity(doc: string, step: number) {
  let cache: StreamingMarkdownCache = { settledPrefix: '', settledBlocks: [] };
  let prevRawLength = 0;

  for (let cut = step; cut < doc.length; cut += step) {
    const partial = doc.slice(0, cut);
    const res = stepStreamingMarkdownCache(cache, partial);
    expect(res.blocks).toEqual(splitMarkdownBlocks(partial));

    const nextRawLength = res.nextCache.settledRawLength ?? 0;
    const nextRawPrefix = res.nextCache.settledRawPrefix ?? '';
    expect(nextRawLength).toBeGreaterThanOrEqual(prevRawLength);
    expect(nextRawLength).toBe(nextRawPrefix.length);
    expect(partial.slice(0, nextRawLength)).toBe(nextRawPrefix);

    prevRawLength = nextRawLength;
    cache = res.nextCache;
  }

  const finalRes = stepStreamingMarkdownCache(cache, doc);
  expect(finalRes.blocks).toEqual(splitMarkdownBlocks(doc));
  expect(finalRes.nextCache.settledRawLength ?? 0).toBe((finalRes.nextCache.settledRawPrefix ?? '').length);
  return finalRes;
}

describe('stepStreamingMarkdownCache raw-offset incremental tracking', () => {
  it('matches splitMarkdownBlocks across 1-char and multi-char cuts for plain LF Markdown', () => {
    const doc = [
      '# Overview',
      '',
      'First paragraph with **bold**, *italic*, and `inline_code`.',
      '',
      '- Item one',
      '- Item two',
      '  - Nested item',
      '',
      '> Quoted insight',
      '',
      '| Col A | Col B |',
      '| --- | ---: |',
      '| alpha | 100 |',
      '',
      'Final paragraph.',
    ].join('\n');

    const res1 = assertIncrementalParity(doc, 1);
    const res7 = assertIncrementalParity(doc, 7);
    expect(res1.nextCache.settledRawLength).toBeGreaterThan(0);
    expect(res7.nextCache.settledRawLength).toBe(res1.nextCache.settledRawLength);
  });

  it('maintains exact raw offset parity across CRLF and mixed CR/CRLF/LF chunks split at every byte', () => {
    const crlfDoc = [
      '# Heading',
      'First paragraph line 1',
      'First paragraph line 2',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      'Tail paragraph.',
    ].join('\r\n');

    const mixedDoc =
      '# Title\r\n\r\nPara with CR\r\r```js\r\nconst a = 1;\rconst b = 2;\n```\r\n\rTail after fence\r\n';

    const crlfRes = assertIncrementalParity(crlfDoc, 1);
    expect(crlfRes.nextCache.settledRawPrefix).toContain('\r\n');

    assertIncrementalParity(crlfDoc, 5);
    assertIncrementalParity(mixedDoc, 1);
    assertIncrementalParity(mixedDoc, 4);
  });

  it('does not settle prematurely when a chunk ends on the \\r of a \\r\\n pair', () => {
    const chunk1 = '# Title\r';
    const chunk2 = '# Title\r\nNext paragraph\r\n\r\nFinal';

    const step1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, chunk1);
    expect(step1.blocks).toEqual(['# Title']);
    expect(step1.nextCache.settledRawLength ?? 0).toBe(0);

    const step2 = stepStreamingMarkdownCache(step1.nextCache, chunk2);
    expect(step2.blocks).toEqual(splitMarkdownBlocks(chunk2));
    expect(step2.nextCache.settledRawPrefix).toBe('# Title\r\nNext paragraph\r\n\r\n');
    expect(step2.nextCache.settledRawLength).toBe('# Title\r\nNext paragraph\r\n\r\n'.length);
  });

  it('maps inline \\(...\\) and display \\[...\\] LaTeX offsets accurately across 1-char increments', () => {
    const doc = [
      'Inline \\(E = mc^2\\) and \\(  a + b = c  \\) plus empty \\(\\) and \\[\\].',
      '',
      '\\[',
      '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
      '\\]',
      '',
      'Inline display \\[x^2 + y^2 = r^2\\] followed by text.',
      '',
      'Closing paragraph with \\(z\\).',
    ].join('\n');

    const crlfLatexDoc = doc.replace(/\n/g, '\r\n');

    const lfRes = assertIncrementalParity(doc, 1);
    expect(lfRes.nextCache.settledRawLength).toBeGreaterThan(0);

    assertIncrementalParity(doc, 3);
    assertIncrementalParity(crlfLatexDoc, 1);
    assertIncrementalParity(crlfLatexDoc, 5);
  });

  it('keeps unclosed \\[ spanning blank lines unsettled until closing \\] arrives', () => {
    const prefix = 'Intro paragraph.\n\n';
    const unclosed = `${prefix}\\[\na = 1\n\nb = 2\n\nc = 3`;
    const closed = `${unclosed}\n\\]\n\nOutro paragraph.`;

    const step1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, unclosed);
    expect(step1.nextCache.settledRawLength).toBe(prefix.length);
    expect(step1.nextCache.settledRawPrefix).toBe(prefix);
    expect(step1.nextCache.settledBlocks).toEqual(['Intro paragraph.']);

    // Appending more blank lines inside unclosed `\[` must not advance `settledRawLength`
    const stillUnclosed = `${unclosed}\n\nd = 4\n\n`;
    const step2 = stepStreamingMarkdownCache(step1.nextCache, stillUnclosed);
    expect(step2.nextCache.settledRawLength).toBe(prefix.length);

    // Once `\]` and a real newline arrive, the display math settles cleanly
    const step3 = stepStreamingMarkdownCache(step1.nextCache, closed);
    expect(step3.blocks).toEqual(splitMarkdownBlocks(closed));
    expect(step3.nextCache.settledRawLength).toBeGreaterThan(prefix.length);
    expect(step3.nextCache.settledBlocks).toHaveLength(2);
    expect(step3.nextCache.settledBlocks[1]).toContain('b = 2');

    // Full 1-char streaming replay parity
    assertIncrementalParity(closed, 1);
  });

  it('handles literal \\( and \\[ inside fenced code blocks and inline code spans without drift', () => {
    const doc = [
      'Inline code `\\(not_math\\)` and double ticks `` `\\[not_display\\]` ``.',
      '',
      '```tex',
      '\\[',
      'a = 1',
      '',
      'b = 2',
      '\\]',
      '```',
      '',
      '~~~markdown',
      'Nested fence with \\(x\\)',
      '~~~',
      '',
      '````md',
      '```',
      '\\[literal\\]',
      '```',
      '````',
      '',
      'Real math \\(y = 2x\\) at the end.',
    ].join('\n');

    assertIncrementalParity(doc, 1);
    assertIncrementalParity(doc, 6);
  });

  it('falls back cleanly on mid-stream prefix edits, truncation, and session switches', () => {
    const initial = 'First paragraph \\(x\\).\n\nSecond paragraph.\n\nTail';
    const step1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, initial);
    expect(step1.nextCache.settledRawLength).toBe('First paragraph \\(x\\).\n\nSecond paragraph.\n\n'.length);

    // Mid-stream edit to an earlier settled paragraph
    const edited = 'First EDITED paragraph \\(x\\).\n\nSecond paragraph.\n\nTail more';
    const stepEdited = stepStreamingMarkdownCache(step1.nextCache, edited);
    expect(stepEdited.blocks).toEqual(splitMarkdownBlocks(edited));
    expect(stepEdited.nextCache.settledRawPrefix).toBe('First EDITED paragraph \\(x\\).\n\nSecond paragraph.\n\n');

    // Truncation shorter than settledRawLength
    const truncated = 'First EDITED';
    const stepTruncated = stepStreamingMarkdownCache(stepEdited.nextCache, truncated);
    expect(stepTruncated.blocks).toEqual(['First EDITED']);
    expect(stepTruncated.nextCache.settledRawLength).toBe(0);

    // Session switch to completely different content, followed by incremental append
    const otherSession = '# New Session\n\nHello world\n\nStreaming';
    const stepSwitch = stepStreamingMarkdownCache(step1.nextCache, otherSession);
    expect(stepSwitch.blocks).toEqual(splitMarkdownBlocks(otherSession));
    const stepSwitchNext = stepStreamingMarkdownCache(stepSwitch.nextCache, `${otherSession} continues`);
    expect(stepSwitchNext.blocks).toEqual(splitMarkdownBlocks(`${otherSession} continues`));
  });

  it('defers settling across unclosed or multi-line inline-code backticks that can change LaTeX normalization', () => {
    // Exact two-step repro: unclosed backtick with `\(x\)` followed by blank line, then closing backtick
    const frame1 = '`abc \\(x\\)\n\n';
    const frame2 = `${frame1}close\``;
    const step1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, frame1);
    expect(step1.blocks).toEqual(splitMarkdownBlocks(frame1));
    expect(step1.blocks).toEqual(['`abc $x$']);
    expect(step1.nextCache.settledRawLength ?? 0).toBe(0);

    const step2 = stepStreamingMarkdownCache(step1.nextCache, frame2);
    expect(step2.blocks).toEqual(splitMarkdownBlocks(frame2));
    expect(step2.blocks).toEqual(['`abc \\(x\\)', 'close`']);
    expect(step2.nextCache.settledRawLength ?? 0).toBe(0);

    // Once a blank line arrives after the closing backtick, both blocks settle cleanly
    const frame3 = `${frame2}\n\nNext \\(y\\)`;
    const step3 = stepStreamingMarkdownCache(step2.nextCache, frame3);
    expect(step3.blocks).toEqual(splitMarkdownBlocks(frame3));
    expect(step3.blocks).toEqual(['`abc \\(x\\)', 'close`', 'Next $y$']);
    expect(step3.nextCache.settledRawLength).toBe(`${frame2}\n\n`.length);

    // Unclosed backtick before any LaTeX appears, followed by LaTeX + closing backtick in later chunk
    const noLatexFrame1 = '`abc\n\n';
    const noLatexFrame2 = `${noLatexFrame1}\\(x\\) close\``;
    const nlStep1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, noLatexFrame1);
    expect(nlStep1.blocks).toEqual(splitMarkdownBlocks(noLatexFrame1));
    expect(nlStep1.nextCache.settledRawLength ?? 0).toBe(0);

    const nlStep2 = stepStreamingMarkdownCache(nlStep1.nextCache, noLatexFrame2);
    expect(nlStep2.blocks).toEqual(splitMarkdownBlocks(noLatexFrame2));
    expect(nlStep2.blocks).toEqual(['`abc', '\\(x\\) close`']);

    // Multi-line closed inline-code span must not split between opening and closing backticks
    const splitFrame1 = '`para1\n\npara2`';
    const splitFrame2 = `${splitFrame1} \\(x\\) \``;
    const spStep1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, splitFrame1);
    expect(spStep1.blocks).toEqual(splitMarkdownBlocks(splitFrame1));
    expect(spStep1.nextCache.settledRawLength ?? 0).toBe(0);

    const spStep2 = stepStreamingMarkdownCache(spStep1.nextCache, splitFrame2);
    expect(spStep2.blocks).toEqual(splitMarkdownBlocks(splitFrame2));
    expect(spStep2.blocks).toEqual(['`para1', 'para2` $x$ `']);

    // Full 1-char streaming replay parity for single and double backticks
    assertIncrementalParity(frame3, 1);
    assertIncrementalParity(noLatexFrame2, 1);
    assertIncrementalParity(splitFrame2, 1);
    assertIncrementalParity('``abc ` \\(x\\)\n\nclose``\n\nAfter \\(z\\)', 1);
  });

  it('remains compatible with legacy caches that omit settledRawLength and settledRawPrefix', () => {
    const legacyCache: StreamingMarkdownCache = {
      settledPrefix: 'Legacy para\n\n',
      settledBlocks: ['Legacy para'],
    };
    const doc = 'Legacy para\n\nNext paragraph\n\nActive';
    const res = stepStreamingMarkdownCache(legacyCache, doc);
    expect(res.blocks).toEqual(splitMarkdownBlocks(doc));
    expect(res.nextCache.settledRawLength).toBe('Legacy para\n\nNext paragraph\n\n'.length);
  });
});
