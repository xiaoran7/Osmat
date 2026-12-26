/**
 * Osmat — Regression tests for `<details>` block splitting (inner code fences,
 * nested `<details>`, same-line `<summary>`, streaming settlement parity) and
 * GFM section 4.10 table cell splitting (`splitTableCells` + `MarkdownView` SSR).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
  splitTableCells,
} from '../src/components/MarkdownExtras';
import {
  MarkdownView,
  stepStreamingMarkdownCache,
  type StreamingMarkdownCache,
} from '../src/components/MarkdownView';
import { I18nProvider } from '../src/i18n/messages';
import { visitMarkdownHighlightSegments } from '../src/components/markdownInlineParser';

function renderMd(content: string, keyPrefix = 'native-md', locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale },
      createElement(MarkdownView, { content, keyPrefix }),
    ),
  );
}

function assertStreamingParity(doc: string, step: number): StreamingMarkdownCache {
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
  return finalRes.nextCache;
}

describe('Markdown <details> block splitting and streaming settlement', () => {
  it('ignores fenced </details> and <details> inside backtick and tilde fences', () => {
    const md = [
      '<details>',
      '<summary>HTML snippet</summary>',
      '',
      '```html',
      '<details>',
      '<summary>Example</summary>',
      '</details>',
      '```',
      '',
      '~~~html',
      '</details>',
      '~~~',
      '',
      'Inside outer details after fences.',
      '</details>',
      '',
      'After details prose.',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('Inside outer details after fences.');
    expect(blocks[0]?.trim().endsWith('</details>')).toBe(true);
    expect(blocks[1]).toBe('After details prose.');

    const html = renderMd(md);
    expect(html).toContain('<details class="md-details">');
    expect(html).toContain('Inside outer details after fences.');
    expect(html).toContain('<p class="md-paragraph">After details prose.</p>');
    expect(html).not.toContain('<p class="md-paragraph">&lt;/details&gt;</p>');
  });

  it('tracks nested <details> depth without prematurely closing the outer block', () => {
    const md = [
      '<details open><summary>Outer section</summary>',
      '',
      'Outer intro.',
      '',
      '<details><summary>Inner section</summary>',
      'Inner body text.',
      '</details>',
      '',
      'Outer outro.',
      '</details>',
      '',
      'Following paragraph.',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('Outer outro.');
    expect(blocks[1]).toBe('Following paragraph.');

    const html = renderMd(md);
    expect(html).toContain('Outer section');
    expect(html).toContain('Inner section');
    expect(html).toContain('Inner body text.');
    expect(html).toContain('Outer outro.');
    expect(html).toContain('<p class="md-paragraph">Following paragraph.</p>');
    expect(html).not.toContain('&lt;/details&gt;');
  });

  it('supports same-line <details><summary>, trailing whitespace, and self-contained single-line <details>', () => {
    const md = [
      '<details><summary>Same-line opener</summary>   ',
      'Multi-line body.',
      '</details>  ',
      '',
      '<details><summary>One-liner</summary>Inline body</details>',
      'Next paragraph after one-liner.',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toEqual([
      '<details><summary>Same-line opener</summary>   \nMulti-line body.\n</details>',
      '<details><summary>One-liner</summary>Inline body</details>',
      'Next paragraph after one-liner.',
    ]);

    const html = renderMd(md);
    expect(html).toContain('Same-line opener');
    expect(html).toContain('Multi-line body.');
    expect(html).toContain('One-liner');
    expect(html).toContain('Inline body');
    expect(html).toContain('<p class="md-paragraph">Next paragraph after one-liner.</p>');
  });

  it('maintains stepStreamingMarkdownCache parity and settles only after outer </details> newline', () => {
    const unclosedOuter = [
      'Intro.',
      '',
      '<details><summary>Outer</summary>',
      '<details><summary>Inner</summary>',
      'Inner text',
      '</details>',
      'Still inside outer',
      '</details>',
    ].join('\n');

    // Without a trailing newline after outer </details>, only "Intro.\n\n" is settled.
    const splitWithoutTrailingNl = splitMarkdownBlocksWithSettleOffset(unclosedOuter);
    expect(splitWithoutTrailingNl.settledCount).toBe(1);
    expect(splitWithoutTrailingNl.settledOffset).toBe('Intro.\n\n'.length);

    // Once a trailing newline arrives, the outer <details> block settles too.
    const withTrailingNl = `${unclosedOuter}\n`;
    const splitWithTrailingNl = splitMarkdownBlocksWithSettleOffset(withTrailingNl);
    expect(splitWithTrailingNl.settledCount).toBe(2);
    expect(splitWithTrailingNl.settledOffset).toBe(withTrailingNl.length);

    const fullDoc = [
      'Intro paragraph',
      '<details><summary>Outer</summary>',
      '```html',
      '</details>',
      '```',
      '<details><summary>Inner</summary>',
      'Nested body',
      '</details>',
      '<details><summary>Self</summary>Inline</details>',
      'Outer tail',
      '</details>',
      '',
      '<details><summary>Single</summary>Body</details>',
      'Final paragraph.',
    ].join('\n');

    const cache1 = assertStreamingParity(fullDoc, 1);
    const cache5 = assertStreamingParity(fullDoc, 5);
    expect(cache1.settledRawLength).toBeGreaterThan(0);
    expect(cache5.settledRawLength).toBe(cache1.settledRawLength);
  });

  it('ignores <details>, </details>, and fences inside HTML comments within <details> without swallowing following paragraphs', () => {
    const commentedOpenDoc = '<details>\n<summary>Outer</summary>\n\n<!--\n<details>\n-->\nOuter body\n</details>\n\nFollowing\n';
    const openRes = splitMarkdownBlocksWithSettleOffset(commentedOpenDoc);
    expect(openRes.blocks).toHaveLength(2);
    expect(openRes.blocks[0]).toContain('Outer body');
    expect(openRes.blocks[0]?.trim().endsWith('</details>')).toBe(true);
    expect(openRes.blocks[1]).toBe('Following');
    expect(openRes.settledCount).toBe(1);
    expect(openRes.settledOffset).toBe(78);

    const commentedCloseAndFenceDoc = [
      '<details>',
      '<summary>Outer</summary>',
      '',
      '<!--',
      '</details>',
      '```html',
      '<details>',
      '-->',
      '',
      '<!-- <details> -->',
      '<!-- </details> -->',
      '',
      '```html',
      '<!--',
      '<details>',
      '```',
      '',
      'Outer tail after comments and fence.',
      '</details>',
      '',
      'Following paragraph.',
      '',
    ].join('\n');

    const res = splitMarkdownBlocksWithSettleOffset(commentedCloseAndFenceDoc);
    expect(res.blocks).toHaveLength(2);
    expect(res.blocks[0]).toContain('Outer tail after comments and fence.');
    expect(res.blocks[0]?.trim().endsWith('</details>')).toBe(true);
    expect(res.blocks[1]).toBe('Following paragraph.');
    const expectedSettledOffset = commentedCloseAndFenceDoc.indexOf('Following paragraph.');
    expect(res.settledCount).toBe(1);
    expect(res.settledOffset).toBe(expectedSettledOffset);

    const html = renderMd(commentedCloseAndFenceDoc);
    expect(html).toContain('Outer tail after comments and fence.');
    expect(html).toContain('<p class="md-paragraph">Following paragraph.</p>');
    expect(html).not.toContain('<p class="md-paragraph">&lt;/details&gt;</p>');

    const openCache = assertStreamingParity(commentedOpenDoc, 1);
    expect(openCache.settledRawLength).toBe(78);
    const fullCache1 = assertStreamingParity(commentedCloseAndFenceDoc, 1);
    const fullCache5 = assertStreamingParity(commentedCloseAndFenceDoc, 5);
    expect(fullCache1.settledRawLength).toBe(expectedSettledOffset);
    expect(fullCache5.settledRawLength).toBe(fullCache1.settledRawLength);
  });

  it('tracks inline multi-line HTML comment boundaries inside <details> without swallowing following paragraphs', () => {
    const inlineCommentDoc =
      '<details>\n<summary>Outer</summary>\n\nText <!--\n<details>\n-->\nOuter body\n</details>\n\nFollowing\n';
    const inlineRes = splitMarkdownBlocksWithSettleOffset(inlineCommentDoc);
    const expectedInlineSettledOffset = inlineCommentDoc.indexOf('Following');
    expect(inlineRes.blocks).toHaveLength(2);
    expect(inlineRes.blocks[0]).toContain('Outer body');
    expect(inlineRes.blocks[0]?.trim().endsWith('</details>')).toBe(true);
    expect(inlineRes.blocks[1]).toBe('Following');
    expect(inlineRes.settledCount).toBe(1);
    expect(inlineRes.settledOffset).toBe(expectedInlineSettledOffset);

    const inlineHtml = renderMd(inlineCommentDoc);
    expect(inlineHtml).toContain('Outer body');
    expect(inlineHtml).toContain('<p class="md-paragraph">Following</p>');
    expect(inlineHtml).not.toContain('<p class="md-paragraph">&lt;/details&gt;</p>');

    const inlineCache1 = assertStreamingParity(inlineCommentDoc, 1);
    const inlineCache5 = assertStreamingParity(inlineCommentDoc, 5);
    expect(inlineCache1.settledRawLength).toBe(expectedInlineSettledOffset);
    expect(inlineCache5.settledRawLength).toBe(inlineCache1.settledRawLength);

    const chainedAndCodeDoc = [
      '<details>',
      '<summary>Outer</summary>',
      'Use `<!--` in inline code without opening a comment.',
      '<details><summary>Real inner</summary>',
      'Inner body',
      '</details>',
      'Text <!-- first --> mid <!--',
      '<details>',
      '--> bridge <!--',
      '</details>',
      '-->',
      'Outer tail.',
      '</details>',
      '',
      'After details paragraph.',
      '',
    ].join('\n');

    const chainedRes = splitMarkdownBlocksWithSettleOffset(chainedAndCodeDoc);
    const expectedChainedOffset = chainedAndCodeDoc.indexOf('After details paragraph.');
    expect(chainedRes.blocks).toHaveLength(2);
    expect(chainedRes.blocks[0]).toContain('Outer tail.');
    expect(chainedRes.blocks[0]?.trim().endsWith('</details>')).toBe(true);
    expect(chainedRes.blocks[1]).toBe('After details paragraph.');
    expect(chainedRes.settledCount).toBe(1);
    expect(chainedRes.settledOffset).toBe(expectedChainedOffset);
    expect(assertStreamingParity(chainedAndCodeDoc, 1).settledRawLength).toBe(expectedChainedOffset);
  });
});

describe('GFM table cell splitting (splitTableCells) and MarkdownView SSR', () => {
  it('does not collapse columns on lone or escaped backticks or unclosed multi-backtick runs', () => {
    expect(splitTableCells('| a `b | c |')).toEqual(['a `b', 'c']);
    expect(splitTableCells('| a \\`b | c |')).toEqual(['a \\`b', 'c']);
    expect(splitTableCells('| a ``b | c` | d |')).toEqual(['a ``b', 'c`', 'd']);
    expect(splitTableCells('| `foo\\` | bar |')).toEqual(['`foo\\`', 'bar']);
    expect(splitTableCells('| \\\\`a | b` | c |')).toEqual(['\\\\`a | b`', 'c']);
  });

  it('handles odd and even backslash parity before pipes outside and inside code spans (GFM 4.10)', () => {
    // Odd backslashes before `|`: emit one fewer backslash + literal `|`
    expect(splitTableCells('| a \\| b | c |')).toEqual(['a | b', 'c']);
    expect(splitTableCells('| a \\\\\\| b | c |')).toEqual(['a \\\\| b', 'c']);
    expect(splitTableCells('| `string \\| number` | union |')).toEqual(['`string | number`', 'union']);
    expect(splitTableCells('| `a \\\\\\| b` | c |')).toEqual(['`a \\\\| b`', 'c']);

    // Even backslashes before `|`: keep backslashes in left cell and split outside backticks
    expect(splitTableCells('| a \\\\| b |')).toEqual(['a \\\\', 'b']);
    expect(splitTableCells('| a \\\\\\\\| b |')).toEqual(['a \\\\\\\\', 'b']);
    // Inside backticks, even backslashes before `|` stay intact without splitting
    expect(splitTableCells('| `a \\\\| b` | c |')).toEqual(['`a \\\\| b`', 'c']);
  });

  it('renders `string \\| number`, escaped backticks, and `\\\\|` column splits accurately in MarkdownView', () => {
    const md = [
      '| Case | Value | Notes |',
      '| --- | --- | --- |',
      '| Union | `string \\| number` | TypeScript |',
      '| Backslash | a \\\\| Right col |',
      '| Lone tick | price `5 | ok |',
      '| Escaped tick | \\`raw | ok |',
      '| Trailing slash code | `foo\\` | ok |',
    ].join('\n');

    const nativeHtml = renderMd(md, 'native-md', 'zh');
    const remoteHtml = renderMd(md, 'remote-md', 'en');

    for (const html of [nativeHtml, remoteHtml]) {
      expect(html).toContain('<code class="md-inline-code">string | number</code>');
      expect(html).not.toContain('string \\| number');
      expect(html).toContain('<td style="text-align:left">a \\</td><td style="text-align:left">Right col</td>');
      expect(html).toContain('<td style="text-align:left">price `5</td><td style="text-align:left">ok</td>');
      expect(html).toContain('<td style="text-align:left">`raw</td><td style="text-align:left">ok</td>');
      expect(html).toContain('<code class="md-inline-code">foo\\</code>');
    }
  });
  it('keeps pipe-containing quotes and lists after a table as distinct blocks', () => {
    const table = ['| Field | Value |', '| --- | --- |', '| Status | Ready |'].join('\n');
    const quote = '> Review | important | preserve this caveat';
    const list = '- Item | value | preserve this item';
    for (const block of [quote, list]) {
      const doc = [table, block].join('\n');
      expect(splitMarkdownBlocks(doc)).toEqual([table, block]);
      expect(renderMd(doc)).toContain(block === quote ? 'preserve this caveat' : 'preserve this item');
      for (const step of [1, 5]) assertStreamingParity(doc, step);
    }
    const doc = [table, quote, list].join('\n');
    expect(splitMarkdownBlocks(doc)).toEqual([table, quote, list]);
    expect(renderMd(doc)).toContain('<blockquote class="md-blockquote">');
    expect(renderMd(doc)).toContain('preserve this item');
    const literal = [table, '| > literal | - literal |', '| a \\| b | `c|d` |'].join('\n');
    expect(splitMarkdownBlocks(literal)).toEqual([literal]);
  });

  it('keeps a valid table delimiter that also looks like a list item', () => {
    const list = '- Item | value | preserve this item';
    for (const table of ['A | B\n- | -\nx | y', '| A |\n---\n| x |']) {
      const doc = [table, list].join('\n');
      expect(splitMarkdownBlocks(doc)).toEqual([table, list]);
      expect(renderMd(doc)).toContain('<table');
      expect(renderMd(doc)).toContain('preserve this item');
      for (const step of [1, 5]) assertStreamingParity(doc, step);
    }
  });

  it('preserves visible and searchable text when header and delimiter widths differ', () => {
    for (const doc of [
      '| A |\n| - | - |\n| B | preserve me |',
      '| A | B |\n| - |\n| C | preserve me |',
      '| a \\| b | `c|d` |\n| - |\n| C | preserve me |',
    ]) {
      const html = renderMd(doc);
      expect(html).not.toContain('<table');
      expect(html).toContain('preserve me');
      const segments: string[] = [];
      visitMarkdownHighlightSegments(doc, (segment) => segments.push(segment));
      expect(segments.join('')).toContain('preserve me');
      for (const step of [1, 5]) assertStreamingParity(doc, step);
    }

    for (const doc of [
      '| A |\n| - |\n| B |',
      '| A |  |\n| - | - |\n| B | preserve me |',
      '| a \\| b | `c|d` |\n| - | - |\n| B | preserve me |',
    ]) {
      expect(renderMd(doc)).toContain('<table');
      assertStreamingParity(doc, 5);
    }
  });

});
