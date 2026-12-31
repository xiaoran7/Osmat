/**
 * Osmat — Regression tests for streaming nested Markdown container caching (`NestedMarkdownBody`).
 * Verifies incremental parity with `splitMarkdownBlocks` across `<details>`, GFM callouts, and
 * blockquotes, mid-stream `<summary>` completion, `nestDepth >= 2` fallback, trailing-only
 * `isStreaming`, `findQuery` & `RemoteLinkContext` inheritance, and linear parsed-char scaling.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  refIdx: number;
  memoIdx: number;
}

const stateBox = vi.hoisted(() => ({
  harness: null as HookHarness | null,
  splitCalls: 0,
  splitChars: 0,
  settleCalls: 0,
  settleChars: 0,
}));

function resetParseCounters() {
  stateBox.splitCalls = 0;
  stateBox.splitChars = 0;
  stateBox.settleCalls = 0;
  stateBox.settleChars = 0;
}

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = stateBox.harness;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = stateBox.harness;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
  };
});

vi.mock('../src/components/MarkdownExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/MarkdownExtras')>();
  return {
    ...actual,
    splitMarkdownBlocks(content: string) {
      stateBox.splitCalls += 1;
      stateBox.splitChars += content.length;
      return actual.splitMarkdownBlocks(content);
    },
    splitMarkdownBlocksWithSettleOffset(content: string, preNormalized?: boolean) {
      stateBox.settleCalls += 1;
      stateBox.settleChars += content.length;
      return actual.splitMarkdownBlocksWithSettleOffset(content, preNormalized);
    },
  };
});

import { MarkdownBlockItem, RemoteLinkContext } from '../src/components/MarkdownCodeAndBlocks';
import { buildListTree, splitMarkdownBlocks } from '../src/components/MarkdownExtras';
import { parseMarkdownAlert, visitMarkdownHighlightSegments } from '../src/components/markdownInlineParser';
import { MarkdownView } from '../src/components/MarkdownView';
import { NestedMarkdownBody, type NestedMarkdownBlockProps } from '../src/components/NestedMarkdownBody';
import { EMPTY_STREAMING_CACHE } from '../src/components/markdownStreamingCache';

function createHarness(): HookHarness {
  return { refs: [], memos: [], refIdx: 0, memoIdx: 0 };
}

function renderWithHarness<T>(harness: HookHarness, renderFn: () => T): T {
  harness.refIdx = 0;
  harness.memoIdx = 0;
  stateBox.harness = harness;
  try {
    return renderFn();
  } finally {
    stateBox.harness = null;
  }
}

const NestedMarkdownBodyFn = (
  NestedMarkdownBody as unknown as {
    type: (props: Parameters<typeof NestedMarkdownBody>[0]) => ReactNode;
  }
).type;

function DummyBlock(_props: NestedMarkdownBlockProps): ReactNode {
  return null;
}

function collectRenderedBlockProps(node: ReactNode): NestedMarkdownBlockProps[] {
  const result: NestedMarkdownBlockProps[] = [];
  const visit = (n: ReactNode) => {
    if (!n) return;
    if (Array.isArray(n)) {
      for (const child of n) visit(child);
      return;
    }
    if (isValidElement(n)) {
      const el = n as ReactElement<{ children?: ReactNode } & Partial<NestedMarkdownBlockProps>>;
      if (el.type === DummyBlock) {
        result.push(el.props as NestedMarkdownBlockProps);
        return;
      }
      if (el.props.children) visit(el.props.children);
    }
  };
  visit(node);
  return result;
}

function extractDetailsBody(rawBlock: string): string {
  const m = /^<details(?:\s+open)?(?:\s[^>]*)?>\s*([\s\S]*?)(?:<\/details>\s*)?$/i.exec(rawBlock.trimStart());
  if (!m) return '';
  const innerRaw = (m[1] ?? '').trim();
  const summaryHit = /^<summary>([\s\S]*?)<\/summary>\s*([\s\S]*)$/i.exec(innerRaw);
  return summaryHit ? summaryHit[2]!.trim() : innerRaw;
}

function extractQuoteInner(rawBlock: string): string {
  const stripped = rawBlock.split('\n').map((l) => l.trimStart().replace(/^>\s?/, ''));
  return parseMarkdownAlert(stripped)?.body ?? stripped.join('\n').trim();
}

function buildLongInnerMarkdown(targetBytes: number): string {
  const sections: string[] = [];
  let len = 0;
  let i = 1;
  while (len < targetBytes) {
    const chunk =
      i % 4 === 0
        ? `\`\`\`ts\nconst item${i} = { id: ${i}, status: "ok" };\nconsole.log(item${i});\n\`\`\``
        : `### Section ${i}\n\nParagraph ${i} with **bold text**, \`inline_code_${i}\`, and a steady stream of tokens for incremental cache verification.`;
    sections.push(chunk);
    len += chunk.length + 2;
    i += 1;
  }
  return sections.join('\n\n');
}

afterEach(() => {
  stateBox.harness = null;
  resetParseCounters();
});

describe('NestedMarkdownBody streaming cache & parity', () => {
  const alertWithCode = ['> [!NOTE]', '> ```txt', '> alpha', '>', '> beta', '> ```'].join('\n');

  it.each(['', '> [!TIP]\n'])('uses the current marker width for loose list continuations, prefix=%s', (prefix) => {
    const render = (source: string) => {
      const content = prefix + source.split('\n').map(line => prefix ? `> ${line}` : line).join('\n');
      return renderToStaticMarkup(createElement(MarkdownView, { content }));
    };
    expect(render('10) Alpha\n\n   - Beta')).toContain('<ul class="md-list">');
    expect(render('10) Alpha\n\n    - Beta')).toContain('<ul class="md-list md-list-nested">');
    expect(render('100. Alpha\n\n  Beta')).toMatch(/<p class="md-paragraph">\s*Beta<\/p>/);
    expect(render('100. Alpha\n\n     Beta')).not.toContain('<p class="md-paragraph">');
    expect(render('9. A\n\n10. B\n\n   - C')).not.toContain('md-list-nested');
  });

  it.each([false, true])('counts tab stops from the quote prefix without altering code (streaming=%s)', (isStreaming) => {
    const render = (body: string) => {
      const content = '> [!NOTE]\n' + body.split('\n').map(line => `> ${line}`).join('\n');
      return renderToStaticMarkup(createElement(MarkdownView, { content, isStreaming }));
    };
    expect(render('100. Alpha\n\n\t\t- Beta')).toContain('md-list-nested');
    expect(render('1. Alpha\n\n\t- Beta')).not.toContain('md-list-nested');
    expect(render('```invalid`info\n\n1. Alpha\n\n\t- Beta')).not.toContain('md-list-nested');
    expect(render('10000. Alpha\n\n\t\t- Beta')).not.toContain('md-list-nested');
    expect(render('1.\tAlpha\n\n     - Beta')).not.toContain('md-list-nested');
    expect(render('1.\tAlpha\n\n      - Beta')).toContain('md-list-nested');
    expect(render('~~~txt\n\t- Beta\tcode\n~~~')).toContain('<code>\t- Beta\tcode</code>');
    expect(render('~~~txt\n~~~\u00a0\n\t- Beta\n~~~')).toContain('<code>~~~\u00a0\n\t- Beta</code>');
  });

  it.each([false, true])('keeps the original tab columns through nested quotes (streaming=%s)', (isStreaming) => {
    const render = (lines: string[]) =>
      renderToStaticMarkup(createElement(MarkdownView, { content: lines.join('\n'), isStreaming }));
    const rows = ['>> [!NOTE]', '>> - Alpha', '>>'];
    expect(render([...rows, '>>\t- Beta'])).toBe(render([...rows, '>>  - Beta']));
    expect(render([...rows, '>>\t- Beta'])).not.toContain('md-list-nested');
    expect(render([...rows, '>>\t - Beta'])).toContain('md-list-nested');
    expect(render(['>> [!TIP]', '>> ~~~txt', '>> \t- Beta\tcode', '>> ~~~'])).toContain('<code>\t- Beta\tcode</code>');
  });

  it('uses the same tab stops in list splitting and nesting', () => {
    const rows = ['  1.\tAlpha', '', '      - Beta'];
    expect(splitMarkdownBlocks(rows.join('\n'))).toHaveLength(2);
    expect(buildListTree(rows)).toHaveLength(2);
    expect(buildListTree(['10. Alpha', '', '\t- Beta'])[0]?.children[0]?.text).toBe('Beta');
    expect(buildListTree(['1. Alpha', '', ' \t- Beta'])[0]?.children[0]?.indent).toBe(4);
  });

  it('dedents to the nearest list item whose content indentation is met after a blank', () => {
    const rows = ['1. A', '   10) B', ''];
    expect(buildListTree([...rows, '     - C'])[0]?.children.map(item => item.text)).toEqual(['B', 'C']);
    expect(buildListTree([...rows, '       - C'])[0]?.children[0]?.children[0]?.text).toBe('C');
  });

  it.each(['', '> [!NOTE]\n'])('keeps loose ordered siblings together as indentation changes, prefix=%s', (prefix) => {
    const render = (rows: string[]) => {
      const content = prefix + rows.map(line => prefix ? `> ${line}` : line).join('\n');
      return renderToStaticMarkup(createElement(MarkdownView, { content }));
    };
    for (const marker of ['1.', '1)', '10.', '100)']) {
      for (let first = 0; first <= 3; first++) {
        for (let next = 0; next <= 3; next++) {
          const rows = [`${' '.repeat(first)}${marker} A`, '', `${' '.repeat(next)}${marker} B`];
          const html = render(rows);
          const nested = next >= first + marker.length + 1;
          expect(html.match(/<ol\b/g), rows.join('\n')).toHaveLength(nested ? 2 : 1);
          expect(html.includes('md-list-nested')).toBe(nested);
        }
      }
    }
    expect(render(['1. A', '', '  1. B', '', '   1. C'])).not.toContain('md-list-nested');
    expect(render(['1. A', '', '  1. B', '', '   outside'])).toContain('md-paragraph');
  });

  it.each(['', '> [!TIP]\n'])('starts new sibling lists when markers change, prefix=%s', (prefix) => {
    const rows = ['1. Alpha', '', '7) Beta', '   - First', '', '   + Second', '8) Gamma', '', '* Last', '', '- Done'];
    const content = prefix + rows.map(line => prefix ? `> ${line}` : line).join('\n');
    const html = renderToStaticMarkup(createElement(MarkdownView, { content }));
    expect(html.match(/<ol\b/g)).toHaveLength(2);
    expect(html).toContain('<ol class="md-list" start="7">');
    expect(html.match(/<ul class="md-list md-list-nested">/g)).toHaveLength(2);
    expect(html.match(/<ul class="md-list">/g)).toHaveLength(2);
  });

  it.each([false, true])('keeps loose and nested lists together across callout blank lines (streaming=%s)', (isStreaming) => {
    const content = '> [!NOTE]\n> 1. Alpha\n>\n> 1. Beta\n>\n>    - Nested\n>\n> After';
    const html = renderToStaticMarkup(createElement(MarkdownView, { content, isStreaming }));
    expect(html.match(/<ol\b/g)).toHaveLength(1);
    expect(html).toContain('md-list-nested');
    expect(html).toContain('<p class="md-paragraph">After</p>');
    const segments: string[] = [];
    visitMarkdownHighlightSegments(content, (text) => segments.push(text));
    expect(segments).toEqual(['Alpha', 'Beta', 'Nested', 'After']);
  });

  it.each([false, true])('preserves empty code lines inside a callout (streaming=%s)', (isStreaming) => {
    const html = renderToStaticMarkup(createElement(MarkdownView, { content: alertWithCode, isStreaming }));
    expect(html).toContain('<code>alpha\n\nbeta</code>');
  });

  it('indexes the original code inside a callout for in-chat search', () => {
    const segments: string[] = [];
    visitMarkdownHighlightSegments(alertWithCode, (text) => segments.push(text));
    expect(segments).toEqual(['alpha\n\nbeta']);
  });

  it('keeps a paragraph break after text on the callout marker line', () => {
    const content = '> [!TIP] First paragraph\n>\n> Second paragraph';
    const html = renderToStaticMarkup(createElement(MarkdownView, { content }));
    expect(html).toContain('<p class="md-paragraph">First paragraph</p>');
    expect(html).toContain('<p class="md-paragraph">Second paragraph</p>');
  });

  it('matches splitMarkdownBlocks incrementally for <details>, GFM callouts, and blockquotes', () => {
    const inner = [
      'First paragraph with **bold**.',
      '',
      '- item one',
      '- item two',
      '',
      '```ts',
      'const value = 42;',
      '```',
      '',
      'Final paragraph with \\(E = mc^2\\).',
    ].join('\n');

    const detailsDoc = `<details open>\n<summary>Build log</summary>\n\n${inner}\n</details>`;
    const alertDoc = `> [!NOTE]\n${inner.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}`;
    const quoteDoc = inner.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');

    const containers = [
      {
        name: 'details',
        doc: detailsDoc,
        keyBase: 'k-db-',
        wrapperClassName: 'md-details-body',
        extract: extractDetailsBody,
      },
      {
        name: 'callout',
        doc: alertDoc,
        keyBase: 'k-ab-',
        wrapperClassName: 'md-alert-body',
        extract: extractQuoteInner,
      },
      {
        name: 'blockquote',
        doc: quoteDoc,
        keyBase: 'k-qb-',
        wrapperClassName: undefined,
        extract: extractQuoteInner,
      },
    ];

    for (const c of containers) {
      const harness = createHarness();
      for (let cut = 18; cut <= c.doc.length; cut += 19) {
        const partial = c.doc.slice(0, cut);
        const body = c.extract(partial);
        const expected = body ? splitMarkdownBlocks(body) : [];
        const node = renderWithHarness(harness, () =>
          NestedMarkdownBodyFn({
            content: body,
            findQuery: '',
            keyBase: c.keyBase,
            isStreaming: true,
            nestDepth: 0,
            BlockComponent: DummyBlock,
            wrapperClassName: c.wrapperClassName,
          }),
        );
        const propsList = collectRenderedBlockProps(node);
        expect(propsList.map((p) => p.block), `${c.name} at cut=${cut}`).toEqual(expected);
        propsList.forEach((p, idx) => {
          expect(p.blockKey).toBe(`${c.keyBase}${idx}`);
          expect(p.nestDepth).toBe(1);
          expect(p.isStreaming).toBe(idx === propsList.length - 1);
        });
      }

      // Final full-HTML parity between streaming and settled MarkdownView (modulo outer is-streaming class)
      const streamingHtml = renderToStaticMarkup(createElement(MarkdownView, { content: c.doc, isStreaming: true }));
      const settledHtml = renderToStaticMarkup(createElement(MarkdownView, { content: c.doc, isStreaming: false }));
      expect(streamingHtml.replace('class="remote-md-content is-streaming"', 'class="remote-md-content"')).toBe(settledHtml);
    }
  });

  it('recovers cleanly when <summary>...</summary> completes mid-stream inside <details>', () => {
    const harness = createHarness();
    const frames = [
      '<details open>\n<summary>Analyzing',
      '<details open>\n<summary>Analyzing build\n\nTemporary line',
      '<details open>\n<summary>Analyzing build</summary>\n\nFirst body paragraph.',
      '<details open>\n<summary>Analyzing build</summary>\n\nFirst body paragraph.\n\nSecond body paragraph.',
      '<details open>\n<summary>Analyzing build</summary>\n\nFirst body paragraph.\n\nSecond body paragraph.\n</details>',
    ];

    for (const frame of frames) {
      const bodyMd = extractDetailsBody(frame);
      const node = renderWithHarness(harness, () =>
        NestedMarkdownBodyFn({
          content: bodyMd,
          findQuery: '',
          keyBase: 'd-db-',
          isStreaming: true,
          nestDepth: 0,
          BlockComponent: DummyBlock,
          wrapperClassName: 'md-details-body',
        }),
      );
      const renderedBlocks = collectRenderedBlockProps(node).map((p) => p.block);
      expect(renderedBlocks).toEqual(bodyMd ? splitMarkdownBlocks(bodyMd) : []);
    }

    const finalFrame = frames[frames.length - 1]!;
    const html = renderToStaticMarkup(createElement(MarkdownView, { content: finalFrame, isStreaming: false }));
    expect(html).toContain('<summary class="md-details-summary">Analyzing build</summary>');
    expect(html).toContain('<div class="md-details-body">');
    expect(html).toContain('First body paragraph.');
    expect(html).toContain('Second body paragraph.');
  });

  it('enforces nestDepth >= 2 fallback and resets cache when isStreaming turns false', () => {
    const harness = createHarness();
    const content = 'Alpha paragraph.\n\nBeta paragraph.\n\nGamma trailing.';

    const streamingNode = renderWithHarness(harness, () =>
      NestedMarkdownBodyFn({
        content,
        findQuery: 'Beta',
        keyBase: 't-db-',
        isStreaming: true,
        nestDepth: 0,
        BlockComponent: DummyBlock,
        wrapperClassName: 'md-details-body',
      }),
    );
    const streamingProps = collectRenderedBlockProps(streamingNode);
    expect(streamingProps).toHaveLength(3);
    expect(streamingProps.map((p) => p.isStreaming)).toEqual([false, false, true]);
    expect(streamingProps.every((p) => p.findQuery === 'Beta')).toBe(true);
    expect(harness.refs[0]?.current).not.toBe(EMPTY_STREAMING_CACHE);

    // Flipping isStreaming to false resets ref and uses getCachedMarkdownBlocks
    resetParseCounters();
    const settledNode = renderWithHarness(harness, () =>
      NestedMarkdownBodyFn({
        content,
        findQuery: 'Beta',
        keyBase: 't-db-',
        isStreaming: false,
        nestDepth: 0,
        BlockComponent: DummyBlock,
        wrapperClassName: 'md-details-body',
      }),
    );
    expect(harness.refs[0]?.current).toBe(EMPTY_STREAMING_CACHE);
    expect(collectRenderedBlockProps(settledNode).map((p) => p.isStreaming)).toEqual([false, false, false]);
    expect(stateBox.splitCalls).toBe(1);

    // Second settled render with a fresh harness hits the LRU cache (0 splitMarkdownBlocks calls)
    resetParseCounters();
    renderWithHarness(createHarness(), () =>
      NestedMarkdownBodyFn({
        content,
        findQuery: '',
        keyBase: 't2-db-',
        isStreaming: false,
        nestDepth: 0,
        BlockComponent: DummyBlock,
      }),
    );
    expect(stateBox.splitCalls).toBe(0);

    // Direct NestedMarkdownBody nestDepth >= 2 returns fallback
    const fallbackEl = createElement('span', { className: 'custom-fallback' }, 'Inline fallback');
    const deepNode = renderWithHarness(harness, () =>
      NestedMarkdownBodyFn({
        content,
        findQuery: '',
        keyBase: 'deep-',
        isStreaming: true,
        nestDepth: 2,
        BlockComponent: DummyBlock,
        fallback: fallbackEl,
      }),
    );
    expect(deepNode).toBe(fallbackEl);

    // MarkdownBlockItem nestDepth >= 2 falls back to inline rendering for callouts and blockquotes
    const deepAlertHtml = renderToStaticMarkup(
      createElement(MarkdownBlockItem, {
        block: '> [!TIP]\n> **Bold** inline only',
        findQuery: '',
        blockKey: 'da',
        isStreaming: false,
        nestDepth: 2,
      }),
    );
    expect(deepAlertHtml).toContain('class="md-alert-body"');
    expect(deepAlertHtml).toContain('<strong>Bold</strong>');
    expect(deepAlertHtml).not.toContain('class="md-paragraph"');

    const deepQuoteHtml = renderToStaticMarkup(
      createElement(MarkdownBlockItem, {
        block: '> **Bold** quote fallback',
        findQuery: '',
        blockKey: 'dq',
        isStreaming: false,
        nestDepth: 2,
      }),
    );
    expect(deepQuoteHtml).toContain('<blockquote class="md-blockquote"><strong>Bold</strong> quote fallback</blockquote>');
  });

  it('preserves findQuery highlighting and RemoteLinkContext inside nested containers', () => {
    const doc = [
      '<details open>',
      '<summary>Preview</summary>',
      '',
      'Open [App](http://127.0.0.1:4173/panel) with keyword TargetWord.',
      '</details>',
      '',
      '> [!IMPORTANT]',
      '> Visit [Dashboard](http://localhost:8080/status) for TargetWord.',
      '',
      '> Check [LocalDoc](http://127.0.0.1:3000/docs) and TargetWord.',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(
        RemoteLinkContext.Provider,
        { value: { runnerId: 'runner-1', showPage: () => {} } },
        createElement(MarkdownView, { content: doc, findQuery: 'TargetWord', isStreaming: true }),
      ),
    );

    const markMatches = html.match(/<mark class="chat-find-mark">TargetWord<\/mark>/g) ?? [];
    expect(markMatches).toHaveLength(3);

    const deviceLinkMatches = html.match(/class="md-link md-device-link"/g) ?? [];
    expect(deviceLinkMatches).toHaveLength(3);
    expect(html).toContain('App');
    expect(html).toContain('Dashboard');
    expect(html).toContain('LocalDoc');
  });

  it('keeps inner parsed characters linear on a 15 KB streaming nested container', () => {
    const longInner = buildLongInnerMarkdown(15_360);
    expect(longInner.length).toBeGreaterThanOrEqual(15_000);

    const step = 128;
    const harness = createHarness();
    resetParseCounters();

    let deltaCount = 0;
    let lastBlocks: string[] = [];
    for (let cut = step; cut < longInner.length; cut += step) {
      deltaCount += 1;
      const node = renderWithHarness(harness, () =>
        NestedMarkdownBodyFn({
          content: longInner.slice(0, cut),
          findQuery: '',
          keyBase: 'perf-db-',
          isStreaming: true,
          nestDepth: 0,
          BlockComponent: DummyBlock,
          wrapperClassName: 'md-details-body',
        }),
      );
      lastBlocks = collectRenderedBlockProps(node).map((p) => p.block);
    }

    const finalNode = renderWithHarness(harness, () =>
      NestedMarkdownBodyFn({
        content: longInner,
        findQuery: '',
        keyBase: 'perf-db-',
        isStreaming: true,
        nestDepth: 0,
        BlockComponent: DummyBlock,
        wrapperClassName: 'md-details-body',
      }),
    );
    lastBlocks = collectRenderedBlockProps(finalNode).map((p) => p.block);

    const streamingSplitChars = stateBox.splitChars;
    const streamingSettleChars = stateBox.settleChars;

    expect(deltaCount).toBeGreaterThan(100);
    // Streaming path never falls back to full uncached splitMarkdownBlocks
    expect(streamingSplitChars).toBe(0);
    // Linear O(N) parsed characters instead of quadratic (~900,000+ chars for 120 deltas of 15 KB)
    expect(streamingSettleChars).toBeLessThan(longInner.length * 4);
    expect(lastBlocks).toEqual(splitMarkdownBlocks(longInner));
  });
});
