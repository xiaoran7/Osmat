/**
 * Regression tests for long-line currency vs. inline-math disambiguation
 * (`isCurrencyStealingSubsequentMath`, `splitInlineMathSegments`, `scanInlineMarkdown`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownView } from '../src/components/MarkdownView';
import { splitInlineMathSegments } from '../src/components/MarkdownMath';
import {
  scanInlineMarkdown,
  type InlineMarkdownTokenKind,
} from '../src/components/markdownInlineParser';
import { countMarkdownOccurrences } from '../src/utils/timelineFindIndex';

function collectInlineTokens(text: string): Array<[InlineMarkdownTokenKind, string]> {
  const tokens: Array<[InlineMarkdownTokenKind, string]> = [];
  scanInlineMarkdown(text, 0, (kind, value) => {
    tokens.push([kind, value]);
  });
  return tokens;
}

describe('long-line currency vs. inline math disambiguation', () => {
  it('preserves all inline math spans after currency prefixes across 15..64 formulas on one line', () => {
    const prefixes = [
      'A $5 B2B plan; formula ',
      'A $5 Q/A session; formula ',
      'A $5 3D model; formula ',
      'A $5 S/M hoodie; formula ',
    ];
    const counts = [15, 16, 17, 18, 20, 32, 33, 64];

    for (const prefix of prefixes) {
      for (const count of counts) {
        const expectedMath = Array.from({ length: count }, (_, i) => `x_${i}`);
        const line =
          prefix + expectedMath.map((tex) => `($${tex}$)`).join(' and ');

        const segments = splitInlineMathSegments(line);
        expect(segments).not.toBeNull();
        expect(segments![0]).toEqual({ type: 'text', value: `${prefix}(` });
        expect(
          segments!.filter((seg) => seg.type === 'math').map((seg) => seg.value),
        ).toEqual(expectedMath);

        const tokens = collectInlineTokens(line);
        expect(tokens[0]).toEqual(['plain', `${prefix}(`]);
        expect(
          tokens.filter(([kind]) => kind === 'math').map(([, value]) => value),
        ).toEqual(expectedMath);
      }
    }
  });

  it('handles 17+ double-dollar inline formulas after currency prefixes on one line', () => {
    const expectedMath = Array.from({ length: 20 }, (_, i) => `x_${i}`);
    const prefix = 'A $5 B2B plan; formula ';
    const line = prefix + expectedMath.map((tex) => `($$${tex}$$)`).join(' and ');

    const segments = splitInlineMathSegments(line);
    expect(segments).not.toBeNull();
    expect(segments![0]).toEqual({ type: 'text', value: `${prefix}(` });
    expect(
      segments!.filter((seg) => seg.type === 'math').map((seg) => seg.value),
    ).toEqual(expectedMath);

    const tokens = collectInlineTokens(line);
    expect(tokens[0]).toEqual(['plain', `${prefix}(`]);
    expect(
      tokens.filter(([kind]) => kind === 'math').map(([, value]) => value),
    ).toEqual(expectedMath);
  });

  it('preserves digit-starting formulas followed by 20+ formulas on the same line', () => {
    const tail = Array.from({ length: 20 }, (_, i) => `y_${i}`);
    const compactLine =
      '$2 x + 1$,' + tail.map((tex) => `($${tex}$)`).join(',');
    const spacedLine =
      '$2 x + 1$ and ' + tail.map((tex) => `($${tex}$)`).join(' and ');
    const expectedMath = ['2 x + 1', ...tail];

    for (const line of [compactLine, spacedLine]) {
      const segments = splitInlineMathSegments(line);
      expect(segments).not.toBeNull();
      expect(
        segments!.filter((seg) => seg.type === 'math').map((seg) => seg.value),
      ).toEqual(expectedMath);

      const tokens = collectInlineTokens(line);
      expect(
        tokens.filter(([kind]) => kind === 'math').map(([, value]) => value),
      ).toEqual(expectedMath);
    }
  });

  it('renders and indexes 17-formula boundary lines 1:1 in MarkdownView and Find-in-Chat', () => {
    const expectedMath = Array.from({ length: 17 }, (_, i) => `x_${i}`);
    const line =
      'A $5 B2B plan; formula ' +
      expectedMath.map((tex) => `($${tex}$)`).join(' and ');

    const html = renderToStaticMarkup(
      createElement(MarkdownView, { content: line, isStreaming: false }),
    );
    expect(html).toContain('A $5 B2B plan; formula (');
    expect(html).toContain('<code class="md-math-inline md-math-fallback">x_0</code>');
    expect(html).toContain('<code class="md-math-inline md-math-fallback">x_16</code>');
    expect(html).not.toContain(') and (</code>');

    const findHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: line,
        isStreaming: false,
        findQuery: 'B2B plan',
      }),
    );
    const marks = (findHtml.match(/class="chat-find-mark"/g) ?? []).length;
    expect(marks).toBe(1);
    expect(countMarkdownOccurrences(line, 'B2B plan')).toBe(1);
  });

  it('stays linear-time on lines with many repeated currency prefixes before many formulas', () => {
    const prefixes = Array.from({ length: 200 }, () => 'A $5 B2B plan; ').join('');
    const expectedMath = Array.from({ length: 64 }, (_, i) => `x_${i}`);
    const line =
      prefixes + expectedMath.map((tex) => `($${tex}$)`).join(' and ');

    const startMs = performance.now();
    const segments = splitInlineMathSegments(line);
    const tokens = collectInlineTokens(line);
    const elapsedMs = performance.now() - startMs;

    expect(segments).not.toBeNull();
    expect(
      segments!.filter((seg) => seg.type === 'math').map((seg) => seg.value),
    ).toEqual(expectedMath);
    expect(
      tokens.filter(([kind]) => kind === 'math').map(([, value]) => value),
    ).toEqual(expectedMath);
    expect(elapsedMs).toBeLessThan(500);
  });
});
