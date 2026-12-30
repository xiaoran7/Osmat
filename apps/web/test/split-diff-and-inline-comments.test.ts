/**
 * Behavioral & Unit Regression Suite for Responsive Split Diff & Inline Quote Comments
 * (`split-diff-and-inline-comments.test.ts`).
 * Covers:
 * - `diffSplitLayout.ts`: pairing additions, deletions, replacements, uneven hunks,
 *   hunk/meta full-width rows, context lines, responsive width thresholds, and `<file>:L<n>` formatting.
 * - `UnifiedDiffViewer` + `SplitDiffTable` + `DiffLineCommentPopover`:
 *   Unified/Split toggle, narrow viewport & narrow container fallback preserving desktop preference,
 *   inline comment popover anchored inside diff row/table, Escape close & Enter/Ctrl+Enter submit,
 *   and EN/ZH localization.
 * - Dual-track wiring across native Osmat (`store.addQuote`) and remote AgentHub
 *   (`addRemoteSessionQuote` -> `AgentHubComposerDock` quote tray).
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import {
  buildSplitDiffRows,
  canUseSplitDiffLayout,
  DIFF_SPLIT_MIN_CONTAINER_PX,
  DIFF_SPLIT_MIN_VIEWPORT_PX,
  formatDiffLineCommentQuote,
  inferDiffFilePath,
} from '../src/lib/diffSplitLayout';
import { parseAllUnifiedDiffs, type ParsedDiffLine } from '../src/lib/universalDiffParser';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import { SplitDiffTable } from '../src/components/SplitDiffTable';
import { DiffLineCommentPopover } from '../src/components/DiffLineCommentPopover';
import { addRemoteSessionQuote } from '../src/components/AgentHubComposerDock';
import { AgentHubToolCard } from '../src/components/AgentHubToolCard';
import { MarkdownView } from '../src/components/MarkdownView';
import { consumeTopOverlayBack, registerOverlayBackHandler } from '../src/utils/overlayBackStack';

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (el.props?.children !== undefined) {
      findElements(el.props.children as ReactNode, predicate, out);
    }
  }
  return out;
}

const SAMPLE_PATCH = [
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  '@@ -10,5 +10,6 @@ export function login(user: string) {',
  '   const trimmed = user.trim();',
  '-  if (!trimmed) return false;',
  '-  return checkLegacy(trimmed);',
  '+  if (!trimmed) {',
  '+    return false;',
  '+  }',
  '+  return checkModern(trimmed);',
  ' }',
].join('\n');

const SAMPLE_PARSED = parseAllUnifiedDiffs(SAMPLE_PATCH, 'src/auth.ts')[0]!;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('diffSplitLayout pure helpers', () => {
  it('pairs replacements, uneven hunks, pure adds/dels, hunk headers, meta, and context lines', () => {
    const rows = buildSplitDiffRows(SAMPLE_PARSED.lines);
    expect(rows[0]).toMatchObject({ kind: 'meta', text: '--- a/src/auth.ts' });
    expect(rows[1]).toMatchObject({ kind: 'meta', text: '+++ b/src/auth.ts' });
    expect(rows[2]).toMatchObject({ kind: 'hunk' });
    // Context line appears on both sides with matching old/new line numbers
    expect(rows[3]).toMatchObject({
      kind: 'pair',
      left: { side: 'old', lineNumber: 10 },
      right: { side: 'new', lineNumber: 10 },
    });
    // 2 deletions paired with 4 additions -> 4 pair rows, last 2 padded with left: null
    expect(rows[4]).toMatchObject({
      kind: 'pair',
      left: { side: 'old', lineNumber: 11, line: { kind: 'del' } },
      right: { side: 'new', lineNumber: 11, line: { kind: 'add' } },
    });
    expect(rows[5]).toMatchObject({
      kind: 'pair',
      left: { side: 'old', lineNumber: 12, line: { kind: 'del' } },
      right: { side: 'new', lineNumber: 12, line: { kind: 'add' } },
    });
    expect(rows[6]).toMatchObject({
      kind: 'pair',
      left: null,
      right: { side: 'new', lineNumber: 13, line: { kind: 'add' } },
    });
    expect(rows[7]).toMatchObject({
      kind: 'pair',
      left: null,
      right: { side: 'new', lineNumber: 14, line: { kind: 'add' } },
    });
    // Closing context line
    expect(rows[8]).toMatchObject({
      kind: 'pair',
      left: { side: 'old', lineNumber: 13 },
      right: { side: 'new', lineNumber: 15 },
    });
  });

  it('pads uneven deletion-heavy hunks with right: null and handles add-before-del runs', () => {
    const lines: ParsedDiffLine[] = [
      { kind: 'del', text: '-old1', oldLine: 1 },
      { kind: 'del', text: '-old2', oldLine: 2 },
      { kind: 'del', text: '-old3', oldLine: 3 },
      { kind: 'add', text: '+new1', newLine: 1 },
      { kind: 'del', text: '-laterDel', oldLine: 4 },
    ];
    const rows = buildSplitDiffRows(lines);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ kind: 'pair', left: { lineNumber: 1 }, right: { lineNumber: 1 } });
    expect(rows[1]).toMatchObject({ kind: 'pair', left: { lineNumber: 2 }, right: null });
    expect(rows[2]).toMatchObject({ kind: 'pair', left: { lineNumber: 3 }, right: null });
    expect(rows[3]).toMatchObject({ kind: 'pair', left: { lineNumber: 4 }, right: null });
  });

  it('enforces responsive viewport (>= 768) and container (>= 640) thresholds', () => {
    expect(canUseSplitDiffLayout(DIFF_SPLIT_MIN_VIEWPORT_PX, DIFF_SPLIT_MIN_CONTAINER_PX)).toBe(true);
    expect(canUseSplitDiffLayout(1440, 900)).toBe(true);
    expect(canUseSplitDiffLayout(1440, null)).toBe(true);
    expect(canUseSplitDiffLayout(390, 390)).toBe(false);
    expect(canUseSplitDiffLayout(767, 700)).toBe(false);
    expect(canUseSplitDiffLayout(1440, 639)).toBe(false);
  });

  it('formats structured <filePath>:L<lineNumber> quotes and infers fallback file paths', () => {
    expect(inferDiffFilePath(SAMPLE_PARSED.lines)).toBe('src/auth.ts');
    expect(inferDiffFilePath(SAMPLE_PARSED.lines, 'custom/path.ts')).toBe('custom/path.ts');

    const withNote = formatDiffLineCommentQuote({
      filePath: 'src/auth.ts',
      lineNumber: 14,
      side: 'new',
      lineKind: 'add',
      lineText: '+  return checkModern(trimmed);',
      note: 'Please validate empty token here',
      isEn: true,
    });
    expect(withNote.label).toBe('src/auth.ts:L14');
    expect(withNote.quoteText).toBe('`+  return checkModern(trimmed);`\nPlease validate empty token here');

    const withoutNote = formatDiffLineCommentQuote({
      filePath: 'src/auth.ts',
      lineNumber: 11,
      side: 'old',
      lineKind: 'del',
      lineText: '-  if (!trimmed) return false;',
      note: '   ',
      isEn: false,
    });
    expect(withoutNote.label).toBe('src/auth.ts:L11');
    expect(withoutNote.quoteText).toBe('`-  if (!trimmed) return false;`');
  });

  it('fences backtick-containing diff lines per CommonMark 6.1 and roundtrips intact via MarkdownView', () => {
    const templateLine = '+  const msg = `hello ${name}`;';
    const quotedTemplate = formatDiffLineCommentQuote({
      filePath: 'src/greet.ts',
      lineNumber: 5,
      side: 'new',
      lineKind: 'add',
      lineText: templateLine,
      note: 'Check escaping',
      isEn: true,
    });
    expect(quotedTemplate.quoteText).toBe('``+  const msg = `hello ${name}`;``\nCheck escaping');
    const htmlTemplate = renderToStaticMarkup(createElement(MarkdownView, { content: quotedTemplate.quoteText }));
    expect(htmlTemplate).toContain('<code class="md-inline-code">+  const msg = `hello ${name}`;</code>');

    const tripleTickLine = '+  const fence = "```ts";';
    const quotedTriple = formatDiffLineCommentQuote({
      filePath: 'src/md.ts',
      lineNumber: 9,
      side: 'new',
      lineKind: 'add',
      lineText: tripleTickLine,
      note: '',
      isEn: true,
    });
    expect(quotedTriple.quoteText).toBe('````+  const fence = "```ts";````');
    const htmlTriple = renderToStaticMarkup(
      createElement(MarkdownView, { content: `Quote: ${quotedTriple.quoteText}` }),
    );
    expect(htmlTriple).toContain('<code class="md-inline-code">+  const fence = &quot;```ts&quot;;</code>');

    const edgeTickLine = '`quoted`';
    const quotedEdge = formatDiffLineCommentQuote({
      filePath: 'src/edge.ts',
      lineNumber: 2,
      side: 'new',
      lineKind: 'add',
      lineText: edgeTickLine,
      note: '',
      isEn: true,
    });
    expect(quotedEdge.quoteText).toBe('`` `quoted` ``');
    const htmlEdge = renderToStaticMarkup(createElement(MarkdownView, { content: quotedEdge.quoteText }));
    expect(htmlEdge).toContain('<code class="md-inline-code">`quoted`</code>');
  });

  it('decodes Git C-quoted octal UTF-8 paths and falls back safely on invalid UTF-8 or /dev/null', () => {
    const cjkLines: ParsedDiffLine[] = [
      { kind: 'meta', text: '--- "a/docs/\\344\\270\\255\\346\\226\\207.md"' },
      { kind: 'meta', text: '+++ "b/docs/\\344\\270\\255\\346\\226\\207.md"' },
    ];
    expect(inferDiffFilePath(cjkLines)).toBe('docs/中文.md');

    const escapedLines: ParsedDiffLine[] = [
      { kind: 'meta', text: '+++ "b/dir \\"q\\"\\\\sub/file\\tname.ts"\t2026-12-27' },
    ];
    expect(inferDiffFilePath(escapedLines)).toBe('dir "q"\\sub/file\tname.ts');

    const invalidUtf8Lines: ParsedDiffLine[] = [
      { kind: 'meta', text: '+++ "b/bad/\\377\\376.bin"' },
    ];
    expect(inferDiffFilePath(invalidUtf8Lines)).toBe('bad/\\377\\376.bin');

    const deletedQuotedNullLines: ParsedDiffLine[] = [
      { kind: 'meta', text: '--- "a/docs/\\346\\227\\247.md"' },
      { kind: 'meta', text: '+++ "/dev/null"' },
    ];
    expect(inferDiffFilePath(deletedQuotedNullLines)).toBe('docs/旧.md');
  });

  it('uses the same decoded path for actual tool diffs and fallback labels', () => {
    for (const [name, expected] of [
      ['docs/\\344\\270\\255\\346\\226\\207.md', 'docs/中文.md'],
      ['docs/📌\\tname.ts', 'docs/📌\tname.ts'],
      ['dir \\"q\\"\\\\sub/file.ts', 'dir "q"\\sub/file.ts'],
      ['bad/\\377\\376.bin', 'bad/\\377\\376.bin'],
    ] as const) {
      const patch = `--- /dev/null\n+++ "b/${name}"\n@@ -0,0 +1 @@\n+line`;
      const parsed = parseAllUnifiedDiffs(patch)[0]!;
      expect(parsed.filePath).toBe(expected);
      expect(inferDiffFilePath(parsed.lines)).toBe(expected);
      expect(inferDiffFilePath(parsed.lines, parsed.filePath)).toBe(expected);
    }
  });
});

describe('UnifiedDiffViewer responsive toggle & inline comment popover', () => {
  const ViewerFn = (UnifiedDiffViewer as unknown as { type: (props: Record<string, unknown>) => ReactElement }).type;

  it('toggles Unified/Split on desktop and falls back to Unified on narrow viewport without losing desktop preference', () => {
    const resizeListeners = new Set<() => void>();
    const fakeWindow = {
      innerWidth: 1440,
      addEventListener: (_evt: string, cb: () => void) => resizeListeners.add(cb),
      removeEventListener: (_evt: string, cb: () => void) => resizeListeners.delete(cb),
    };
    vi.stubGlobal('window', fakeWindow);

    const h = createHarness();
    const render = () =>
      renderWithHarness(h, () =>
        ViewerFn({
          lines: SAMPLE_PARSED.lines,
          patch: SAMPLE_PARSED.patch,
          filePath: 'src/auth.ts',
          isEn: true,
          showCopy: true,
        }),
      );

    let tree = render();
    flushEffects(h);

    // Initially unified on 1440px desktop with segmented toggle visible
    const splitBtn = findElements(tree, (el) => el.type === 'button' && el.props.children === 'Split')[0];
    expect(splitBtn).toBeDefined();
    expect(splitBtn!.props['aria-pressed']).toBe(false);

    // Switch to Split mode
    (splitBtn!.props.onClick as () => void)();
    tree = render();
    expect(findElements(tree, (el) => el.type === SplitDiffTable)).toHaveLength(1);

    // Shrink viewport to 390px mobile -> falls back to Unified & hides split toggle
    fakeWindow.innerWidth = 390;
    for (const cb of resizeListeners) cb();
    tree = render();
    expect(findElements(tree, (el) => el.type === SplitDiffTable)).toHaveLength(0);
    expect(findElements(tree, (el) => el.type === 'button' && el.props.children === 'Split')).toHaveLength(0);

    // Restore desktop 1440px -> preferred Split mode automatically restored
    fakeWindow.innerWidth = 1440;
    for (const cb of resizeListeners) cb();
    tree = render();
    expect(findElements(tree, (el) => el.type === SplitDiffTable)).toHaveLength(1);

    unmountHarness(h);
  });

  it('opens inline comment popover on a diff line and submits structured quote via onCommentLine', () => {
    const onCommentLine = vi.fn();
    const h = createHarness();
    const render = () =>
      renderWithHarness(h, () =>
        ViewerFn({
          lines: SAMPLE_PARSED.lines,
          patch: SAMPLE_PARSED.patch,
          filePath: 'src/auth.ts',
          isEn: false,
          onCommentLine,
        }),
      );

    let tree = render();
    flushEffects(h);

    // Find comment trigger button for line 14 (added line)
    const triggers = findElements(
      tree,
      (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('ah-diff-comment-trigger'),
    );
    expect(triggers.length).toBeGreaterThan(0);
    const line14Trigger = triggers.find((el) => el.props['aria-label'] === '评论新版第 14 行');
    expect(line14Trigger).toBeDefined();

    // Click trigger to open anchored inline popover
    (line14Trigger!.props.onClick as (e: { currentTarget: null }) => void)({ currentTarget: null });
    tree = render();
    const popovers = findElements(tree, (el) => el.type === DiffLineCommentPopover);
    expect(popovers).toHaveLength(1);
    expect(popovers[0]!.props.targetLabel).toBe('src/auth.ts:L14');

    // Submit note through popover callback
    (popovers[0]!.props.onSubmit as (note: string) => void)('这里需要处理空值');
    expect(onCommentLine).toHaveBeenCalledTimes(1);
    expect(onCommentLine).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: 'src/auth.ts',
        lineNumber: 14,
        side: 'new',
        lineKind: 'add',
        label: 'src/auth.ts:L14',
        quoteText: '`+  return checkModern(trimmed);`\n这里需要处理空值',
      }),
    );

    // Popover closes after submit
    tree = render();
    expect(findElements(tree, (el) => el.type === DiffLineCommentPopover)).toHaveLength(0);
    unmountHarness(h);
  });

  it('handles dialog-level Escape, IME guards, overlay back stack, and textarea Enter / Ctrl+Enter submit', () => {
    const onSubmit = vi.fn();
    let onClose = vi.fn();
    const h = createHarness();
    const render = () =>
      renderWithHarness(h, () =>
        DiffLineCommentPopover({
          targetLabel: 'src/auth.ts:L14',
          lineText: '+  return checkModern(trimmed);',
          isEn: true,
          onSubmit,
          onClose,
        }),
      );

    let tree = render();
    flushEffects(h);
    const textarea = findElements(tree, (el) => el.type === 'textarea')[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Check edge case' } });
    tree = render();
    const dialog = findElements(tree, (el) => el.props.role === 'dialog')[0]!;
    const updatedTextarea = findElements(tree, (el) => el.type === 'textarea')[0]!;
    const cancelBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-diff-comment-cancel')[0]!;
    const dialogKeyDown = dialog.props.onKeyDown as (e: Record<string, unknown>) => void;
    const inputKeyDown = updatedTextarea.props.onKeyDown as (e: Record<string, unknown>) => void;

    // CJK IME composition events do not dismiss the popover
    for (const imeEvt of [
      { key: 'Escape', isComposing: true },
      { key: 'Escape', nativeEvent: { isComposing: true } },
      { key: 'Process', nativeEvent: { isComposing: false } },
      { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
      { key: 'Escape', nativeEvent: { isComposing: false, keyCode: 229 } },
    ]) {
      dialogKeyDown({ preventDefault: vi.fn(), stopPropagation: vi.fn(), ...imeEvt });
    }
    expect(onClose).not.toHaveBeenCalled();

    // Escape on dialog closes from both textarea and button targets without submitting
    for (const target of [updatedTextarea, cancelBtn]) {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      dialogKeyDown({
        key: 'Escape',
        target,
        preventDefault,
        stopPropagation,
        nativeEvent: { isComposing: false },
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(stopPropagation).toHaveBeenCalledTimes(1);
    }
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();

    // Enter on dialog (e.g. focused Close/Cancel/Add quote button) preserves native button behavior
    const btnEnterPrevent = vi.fn();
    dialogKeyDown({
      key: 'Enter',
      target: cancelBtn,
      preventDefault: btnEnterPrevent,
      stopPropagation: vi.fn(),
      nativeEvent: { isComposing: false },
    });
    expect(btnEnterPrevent).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    // Enter and Ctrl+Enter on textarea submit current note
    inputKeyDown({
      key: 'Enter',
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      nativeEvent: { isComposing: false },
    });
    inputKeyDown({
      key: 'Enter',
      ctrlKey: true,
      shiftKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      nativeEvent: { isComposing: false },
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith('Check edge case');

    // Overlay back handler uses stable ref across parent re-renders and unregisters on unmount
    const outerBack = vi.fn();
    const unregisterOuter = registerOverlayBackHandler(outerBack);
    const nextOnClose = vi.fn();
    onClose = nextOnClose;
    render();
    flushEffects(h);
    // Re-rendering with a new onClose must not re-push above outerBack
    expect(consumeTopOverlayBack()).toBe(true);
    expect(outerBack).toHaveBeenCalledTimes(1);
    expect(nextOnClose).not.toHaveBeenCalled();
    unregisterOuter();
    expect(consumeTopOverlayBack()).toBe(true);
    expect(nextOnClose).toHaveBeenCalledTimes(1);

    unmountHarness(h);
    expect(consumeTopOverlayBack()).toBe(false);
  });

  it('renders SplitDiffTable SSR markup with localized Chinese & English labels inside ScrollableCodeRegion', () => {
    const htmlZh = renderToStaticMarkup(
      createElement(UnifiedDiffViewer, {
        lines: SAMPLE_PARSED.lines,
        filePath: 'src/auth.ts',
        isEn: false,
        defaultMode: 'split',
        showCopy: true,
        onCommentLine: () => {},
      }),
    );
    expect(htmlZh).toContain('role="region"');
    expect(htmlZh).toContain('tabindex="0"');
    expect(htmlZh).toContain('双栏');
    expect(htmlZh).toContain('单栏');
    expect(htmlZh).toContain('<table class="ah-diff-split-table">');
    expect(htmlZh).not.toContain('role="presentation"');
    expect(htmlZh).toContain('<caption class="visually-hidden">src/auth.ts 双栏代码差异</caption>');
    expect(htmlZh).toContain('<thead class="visually-hidden"><tr><th scope="col">旧行号</th><th scope="col">旧代码</th><th scope="col">新行号</th><th scope="col">新代码</th></tr></thead>');
    expect(htmlZh).not.toMatch(/<td class="ah-diff-split-ln is-empty[^"]*"[^>]*aria-hidden="true"/);
    expect(htmlZh).toContain('评论旧版第 13 行');
    expect(htmlZh).toContain('评论新版第 14 行');
    expect(htmlZh).toContain('评论新版第 15 行');

    const htmlEn = renderToStaticMarkup(
      createElement(UnifiedDiffViewer, {
        lines: SAMPLE_PARSED.lines,
        filePath: 'src/auth.ts',
        isEn: true,
        defaultMode: 'split',
        showCopy: true,
        onCommentLine: () => {},
      }),
    );
    expect(htmlEn).toContain('Unified');
    expect(htmlEn).toContain('Split');
    expect(htmlEn).toContain('<table class="ah-diff-split-table">');
    expect(htmlEn).not.toContain('role="presentation"');
    expect(htmlEn).toContain('<caption class="visually-hidden">Split diff for src/auth.ts</caption>');
    expect(htmlEn).toContain('<thead class="visually-hidden"><tr><th scope="col">Old line</th><th scope="col">Old code</th><th scope="col">New line</th><th scope="col">New code</th></tr></thead>');
    expect(htmlEn).toContain('Comment on old line L13');
    expect(htmlEn).toContain('Comment on new line L14');
    expect(htmlEn).toContain('Comment on new line L15');

    const htmlNoPath = renderToStaticMarkup(
      createElement(SplitDiffTable, {
        rows: [
          {
            kind: 'pair',
            left: { sourceIndex: 0, line: { kind: 'ctx', text: ' const a = 1;' }, lineNumber: undefined },
            right: { sourceIndex: 0, line: { kind: 'ctx', text: ' const a = 1;' }, lineNumber: undefined },
          },
        ],
        isEn: true,
        canComment: true,
        activeComment: null,
        onOpenComment: () => {},
        onSubmitComment: () => {},
        onCloseComment: () => {},
      }),
    );
    expect(htmlNoPath).toContain('<caption class="visually-hidden">Split diff</caption>');
    expect(htmlNoPath).toContain('aria-label="Comment on old line"');
    expect(htmlNoPath).toContain('aria-label="Comment on new line"');
  });

  it('restores trigger focus on Cancel and Escape in Split mode and preserves old-side ctx targetLabel when switching to Unified', () => {
    const onCommentLine = vi.fn();
    const h = createHarness();
    const render = () =>
      renderWithHarness(h, () =>
        ViewerFn({
          lines: SAMPLE_PARSED.lines,
          patch: SAMPLE_PARSED.patch,
          filePath: 'src/auth.ts',
          isEn: true,
          defaultMode: 'split',
          onCommentLine,
        }),
      );

    let tree = render();
    flushEffects(h);

    const SplitFn = (SplitDiffTable as unknown as { type: (props: Record<string, unknown>) => ReactElement }).type;
    const splitEl = findElements(tree, (el) => el.type === SplitDiffTable)[0]!;
    const splitTree = SplitFn(splitEl.props);

    // Find old-side trigger for closing context line (oldLine: 13, newLine: 15)
    const oldCells = findElements(splitTree, (el) =>
      el.type === 'td' && String(el.props.className).includes('ah-diff-split-ln is-ctx is-old'));
    const line13Trigger = findElements(
      oldCells,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Comment on old line L13',
    )[0]!;
    expect(line13Trigger).toBeDefined();

    const currentTrigger = { focus: vi.fn() };
    const querySelector = vi.fn(() => currentTrigger);
    (tree.props as { ref: { current: unknown } }).ref.current = { querySelector };
    (line13Trigger.props.onClick as () => void)();

    // Popover opens in Split mode with L13 label
    tree = render();
    const splitAfterOpen = SplitFn(findElements(tree, (el) => el.type === SplitDiffTable)[0]!.props);
    const splitPopover = findElements(splitAfterOpen, (el) => el.type === DiffLineCommentPopover)[0]!;
    expect(splitPopover.props.targetLabel).toBe('src/auth.ts:L13');

    // Switch from Split to Unified while old-side ctx comment is open -> targetLabel stays L13
    const unifiedBtn = findElements(tree, (el) => el.type === 'button' && el.props.children === 'Unified')[0]!;
    (unifiedBtn.props.onClick as () => void)();
    tree = render();
    const unifiedPopover = findElements(tree, (el) => el.type === DiffLineCommentPopover)[0]!;
    expect(unifiedPopover.props.targetLabel).toBe('src/auth.ts:L13');
    const activeUnified = findElements(tree, (el) => el.type === 'button' && el.props['aria-expanded'] === true)[0]!;
    expect(activeUnified.props['aria-label']).toBe('Comment on old line L13');

    // Switch back to Split and close via Cancel -> restores focus to trigger button
    const splitBtn = findElements(tree, (el) => el.type === 'button' && el.props.children === 'Split')[0]!;
    (splitBtn.props.onClick as () => void)();
    tree = render();
    const splitBeforeClose = SplitFn(findElements(tree, (el) => el.type === SplitDiffTable)[0]!.props);
    const popoverBeforeClose = findElements(splitBeforeClose, (el) => el.type === DiffLineCommentPopover)[0]!;
    (popoverBeforeClose.props.onClose as () => void)();
    expect(querySelector).toHaveBeenCalledWith('.ah-diff-comment-trigger[aria-expanded="true"]');
    expect(currentTrigger.focus).toHaveBeenCalledWith({ preventScroll: true });

    // Re-open in Split mode and close via dialog Escape & overlay back -> restores focus
    const remountedTrigger = { focus: vi.fn() };
    querySelector.mockReturnValue(remountedTrigger);
    (line13Trigger.props.onClick as () => void)();
    tree = render();
    const splitBeforeEsc = SplitFn(findElements(tree, (el) => el.type === SplitDiffTable)[0]!.props);
    const popoverBeforeEsc = findElements(splitBeforeEsc, (el) => el.type === DiffLineCommentPopover)[0]!;
    const popHarness = createHarness();
    const popTree = renderWithHarness(popHarness, () =>
      DiffLineCommentPopover(popoverBeforeEsc.props as never),
    );
    flushEffects(popHarness);
    const dialog = findElements(popTree, (el) => el.props.role === 'dialog')[0]!;
    (dialog.props.onKeyDown as (e: Record<string, unknown>) => void)({
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      nativeEvent: { isComposing: false },
    });
    expect(remountedTrigger.focus).toHaveBeenCalledWith({ preventScroll: true });
    unmountHarness(popHarness);

    // Re-open and close via consumeTopOverlayBack() -> closes popover and restores trigger focus
    const backTrigger = { focus: vi.fn() };
    querySelector.mockReturnValue(backTrigger);
    (line13Trigger.props.onClick as () => void)();
    tree = render();
    const splitBeforeBack = SplitFn(findElements(tree, (el) => el.type === SplitDiffTable)[0]!.props);
    const popoverBeforeBack = findElements(splitBeforeBack, (el) => el.type === DiffLineCommentPopover)[0]!;
    const backHarness = createHarness();
    renderWithHarness(backHarness, () => DiffLineCommentPopover(popoverBeforeBack.props as never));
    flushEffects(backHarness);
    expect(consumeTopOverlayBack()).toBe(true);
    expect(backTrigger.focus).toHaveBeenCalledWith({ preventScroll: true });
    tree = render();
    const splitAfterBack = SplitFn(findElements(tree, (el) => el.type === SplitDiffTable)[0]!.props);
    expect(findElements(splitAfterBack, (el) => el.type === DiffLineCommentPopover)).toHaveLength(0);

    unmountHarness(backHarness);
    expect(consumeTopOverlayBack()).toBe(false);
    unmountHarness(h);
  });
});

describe('Dual-track remote AgentHub quote wiring', () => {
  it('enqueues remote session quotes via addRemoteSessionQuote and wires AgentHubToolCard diffs', () => {
    expect(addRemoteSessionQuote('ah:runner-1::sess-1', 'src/auth.ts:L14', '`+return ok;`\nCheck this', true)).toBe(true);
    expect(addRemoteSessionQuote('', 'src/auth.ts:L14', 'empty scope', true)).toBe(false);
    expect(addRemoteSessionQuote('ah:runner-1::sess-1', 'src/auth.ts:L14', '   ', true)).toBe(false);

    const onQuote = vi.fn();
    const html = renderToStaticMarkup(
      createElement(AgentHubToolCard, {
        item: {
          id: 'tool-diff-1',
          kind: 'tool',
          title: 'edit_file · src/auth.ts',
          status: 'completed',
          diff: SAMPLE_PATCH,
        } as never,
        isEn: true,
        compact: false,
        onQuote,
      }),
    );
    expect(html).toContain('src/auth.ts');
  });
});
