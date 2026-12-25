/**
 * Osmat — Unified Diff Hunk Budget Parsing, Fenced Diff Rendering & Incremental Disclosure Regression Suite.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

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
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.();
        const cleanup = fn();
        h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { FencedCodeBlock } from '../src/components/MarkdownCodeAndBlocks';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import {
  annotateUnifiedLines,
  parseAllUnifiedDiffs,
  type ParsedDiffLine,
} from '../src/lib/universalDiffParser';

function createHarness(): HookHarness {
  return { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], effectIdx: 0 };
}

function renderViewerWithHarness(
  props: Parameters<typeof UnifiedDiffViewer>[0],
  h: HookHarness,
): ReactNode {
  const renderFn = (UnifiedDiffViewer as unknown as { type: (p: typeof props) => ReactNode }).type;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    return renderFn(props);
  } finally {
    harnessBox.current = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
}

function collectElements(node: ReactNode, typeFilter?: string): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: ReactNode) => {
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if (!typeFilter || el.type === typeFilter) out.push(el);
    if (el.props.children !== undefined) visit(el.props.children as ReactNode);
  };
  visit(node);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    return extractText((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return '';
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('universalDiffParser hunk budget & git header handling', () => {
  it('classifies deleted SQL -- comment inside a hunk as del without shifting subsequent oldLine numbers', () => {
    const patch = [
      '--- a/migrations/001.sql',
      '+++ b/migrations/001.sql',
      '@@ -1,3 +1,2 @@',
      ' SELECT 1;',
      '--- old comment',
      ' SELECT 2;',
    ].join('\n');

    const parsed = parseAllUnifiedDiffs(patch);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.filePath).toBe('migrations/001.sql');
    expect(parsed[0]!.added).toBe(0);
    expect(parsed[0]!.removed).toBe(1);

    const commentLine = parsed[0]!.lines.find((l) => l.text === '--- old comment');
    expect(commentLine).toEqual({ kind: 'del', text: '--- old comment', oldLine: 2 });

    const select2 = parsed[0]!.lines.find((l) => l.text === ' SELECT 2;');
    expect(select2).toEqual({ kind: 'ctx', text: ' SELECT 2;', oldLine: 3, newLine: 2 });
  });

  it('keeps -- old comment -> ++ new comment replacement inside a single file without fake splitting', () => {
    const patch = [
      '--- a/migrations/002.sql',
      '+++ b/migrations/002.sql',
      '@@ -1,3 +1,3 @@',
      ' SELECT 1;',
      '--- old comment',
      '+++ new comment',
      ' SELECT 2;',
    ].join('\n');

    const parsed = parseAllUnifiedDiffs(patch);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.filePath).toBe('migrations/002.sql');
    expect(parsed[0]!.added).toBe(1);
    expect(parsed[0]!.removed).toBe(1);
    expect(parsed[0]!.lines.find((l) => l.text === '--- old comment')).toEqual({
      kind: 'del',
      text: '--- old comment',
      oldLine: 2,
    });
    expect(parsed[0]!.lines.find((l) => l.text === '+++ new comment')).toEqual({
      kind: 'add',
      text: '+++ new comment',
      newLine: 2,
    });
    expect(parsed[0]!.lines.find((l) => l.text === ' SELECT 2;')).toEqual({
      kind: 'ctx',
      text: ' SELECT 2;',
      oldLine: 3,
      newLine: 3,
    });
  });

  it('splits true multi-file unified diffs without diff --git once hunk budgets are exhausted', () => {
    const patch = [
      '--- a/src/first.ts',
      '+++ b/src/first.ts',
      '@@ -1,2 +1,2 @@',
      '-const a = 1;',
      '+const a = 2;',
      ' export { a };',
      '--- a/src/second.ts',
      '+++ b/src/second.ts',
      '@@ -5 +5 @@',
      '-const b = 1;',
      '+const b = 2;',
    ].join('\n');

    const parsed = parseAllUnifiedDiffs(patch);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.filePath).toBe('src/first.ts');
    expect(parsed[0]!.added).toBe(1);
    expect(parsed[0]!.removed).toBe(1);
    expect(parsed[1]!.filePath).toBe('src/second.ts');
    expect(parsed[1]!.lines.find((l) => l.text === '-const b = 1;')).toEqual({
      kind: 'del',
      text: '-const b = 1;',
      oldLine: 5,
    });
    expect(parsed[1]!.lines.find((l) => l.text === '+const b = 2;')).toEqual({
      kind: 'add',
      text: '+const b = 2;',
      newLine: 5,
    });
  });

  it('classifies git extended headers after prior hunks as meta with no leaked line numbers', () => {
    const rawLines = [
      'diff --git a/a.ts b/a.ts',
      'index 1111111..2222222 100644',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file',
      'diff --git a/old.ts b/new.ts',
      'old mode 100644',
      'new mode 100755',
      'similarity index 98%',
      'rename from old.ts',
      'rename to new.ts',
      'copy from src/base.ts',
      'copy to src/copy.ts',
      'dissimilarity index 12%',
      'new file mode 100644',
      'deleted file mode 100644',
      'Binary files a/icon.png and b/icon.png differ',
      'GIT binary patch',
    ];

    const annotated = annotateUnifiedLines(rawLines);
    expect(annotated.added).toBe(1);
    expect(annotated.removed).toBe(1);

    const extendedHeaders = rawLines.slice(8);
    for (const hdr of extendedHeaders) {
      const entry = annotated.lines.find((l) => l.text === hdr);
      expect(entry).toEqual({ kind: 'meta', text: hdr });
      expect(entry?.oldLine).toBeUndefined();
      expect(entry?.newLine).toBeUndefined();
    }
  });

  it('handles No newline markers without consuming hunk budget, headerless snippets, and truncated hunks before diff --git', () => {
    const noNewline = annotateUnifiedLines([
      '@@ -1,2 +1,2 @@',
      '-first',
      '\\ No newline at end of file',
      '--- second',
      '+first_new',
      '+++ second_new',
    ]);
    expect(noNewline.added).toBe(2);
    expect(noNewline.removed).toBe(2);
    expect(noNewline.lines.find((l) => l.text === '--- second')?.kind).toBe('del');
    expect(noNewline.lines.find((l) => l.text === '+++ second_new')?.kind).toBe('add');

    const headerless = annotateUnifiedLines(['----', '--- old comment', '+++i']);
    expect(headerless.lines.map((l) => l.kind)).toEqual(['del', 'del', 'add']);

    const truncated = parseAllUnifiedDiffs([
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,10 +1,10 @@',
      '-truncated line',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1,1 +1,1 @@',
      '-oldB',
      '+newB',
    ].join('\n'));
    expect(truncated).toHaveLength(2);
    expect(truncated[0]!.filePath).toBe('a.ts');
    expect(truncated[1]!.filePath).toBe('b.ts');
    expect(truncated[1]!.lines.find((l) => l.text === '--- a/b.ts')).toEqual({
      kind: 'meta',
      text: '--- a/b.ts',
    });
  });
});

describe('MarkdownCodeAndBlocks fenced diff rendering', () => {
  it('highlights ----, --- old comment, and +++i while preserving verbatim text and ScrollableCodeRegion a11y', () => {
    const code = [
      '@@ -1,3 +1,2 @@',
      '----',
      '--- old comment',
      '+++i',
      ' keep',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(FencedCodeBlock, {
          lang: 'diff',
          code,
          isStreaming: false,
          findQuery: '',
        }),
      ),
    );

    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('<span class="md-diff-line hunk">@@ -1,3 +1,2 @@\n</span>');
    expect(html).toContain('<span class="md-diff-line del">----\n</span>');
    expect(html).toContain('<span class="md-diff-line del">--- old comment\n</span>');
    expect(html).toContain('<span class="md-diff-line add">+++i\n</span>');
    expect(html).toContain('<span class="md-diff-line"> keep</span>');

    const innerCode = /<code>([\s\S]*?)<\/code>/.exec(html)?.[1] ?? '';
    expect(innerCode.replace(/<[^>]+>/g, '')).toBe(code);
  });
});

describe('UnifiedDiffViewer incremental expand, collapse, and verbatim copy', () => {
  const makeLines = (count: number, prefix = 'line'): ParsedDiffLine[] =>
    Array.from({ length: count }, (_, idx) => ({
      kind: idx % 2 === 0 ? 'add' : 'del',
      text: `${idx % 2 === 0 ? '+' : '-'}${prefix}-${idx + 1}`,
      ...(idx % 2 === 0 ? { newLine: idx + 1 } : { oldLine: idx + 1 }),
    }));

  it('expands incrementally by 200 lines, supports show-all and collapse, resets on lines change, and copies verbatim', async () => {
    const linesA = makeLines(600, 'a');
    const patchA = linesA.map((l) => l.text).join('\n');
    const h = createHarness();

    const writeText = vi.fn().mockResolvedValue(undefined);
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    try {
      let tree = renderViewerWithHarness(
        { lines: linesA, patch: patchA, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );

      const getDiffRowCount = (node: ReactNode) =>
        collectElements(node, 'div').filter((d) =>
          String((d.props as { className?: string }).className ?? '').includes('ah-diff-line'),
        ).length;
      const getButtons = (node: ReactNode) => collectElements(node, 'button');

      // Initial render shows 140 lines with incremental step + show-all buttons (no collapse yet)
      expect(getDiffRowCount(tree)).toBe(140);
      const initialLabels = getButtons(tree).map((b) => extractText(b));
      expect(initialLabels).toContain('Copy diff');
      expect(initialLabels).toContain('Show next 200 lines (460 left)');
      expect(initialLabels).toContain('Show all 600 lines');
      expect(initialLabels.some((t) => t.startsWith('Collapse'))).toBe(false);

      // Copy diff copies the full verbatim patch even while collapsed
      const copyBtn = getButtons(tree).find((b) => extractText(b) === 'Copy diff')!;
      (copyBtn.props.onClick as () => void)();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith(patchA);

      // Step expand +200 -> 340 lines visible, collapse button now appears
      const stepBtn = getButtons(tree).find((b) => extractText(b).startsWith('Show next 200'))!;
      (stepBtn.props.onClick as () => void)();
      tree = renderViewerWithHarness(
        { lines: linesA, patch: patchA, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      expect(getDiffRowCount(tree)).toBe(340);
      expect(getButtons(tree).map((b) => extractText(b))).toContain('Collapse to 140 lines');

      // Show all -> 600 lines visible, only collapse button remains in footer
      const showAllBtn = getButtons(tree).find((b) => extractText(b) === 'Show all 600 lines')!;
      (showAllBtn.props.onClick as () => void)();
      tree = renderViewerWithHarness(
        { lines: linesA, patch: patchA, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      expect(getDiffRowCount(tree)).toBe(600);
      expect(getButtons(tree).map((b) => extractText(b))).toContain('Collapse to 140 lines');
      expect(getButtons(tree).some((b) => extractText(b).startsWith('Show '))).toBe(false);

      // Collapse -> back to 140 lines
      const collapseBtn = getButtons(tree).find((b) => extractText(b) === 'Collapse to 140 lines')!;
      (collapseBtn.props.onClick as () => void)();
      tree = renderViewerWithHarness(
        { lines: linesA, patch: patchA, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      expect(getDiffRowCount(tree)).toBe(140);

      // Expand again, then swap `lines` prop -> resets cleanly to 140
      const stepBtn2 = getButtons(tree).find((b) => extractText(b).startsWith('Show next 200'))!;
      (stepBtn2.props.onClick as () => void)();
      tree = renderViewerWithHarness(
        { lines: linesA, patch: patchA, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      expect(getDiffRowCount(tree)).toBe(340);

      const linesB = makeLines(400, 'b');
      renderViewerWithHarness(
        { lines: linesB, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      tree = renderViewerWithHarness(
        { lines: linesB, maxInitialLines: 140, isEn: true, showCopy: true },
        h,
      );
      expect(getDiffRowCount(tree)).toBe(140);

      unmountHarness(h);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    }
  });
});
