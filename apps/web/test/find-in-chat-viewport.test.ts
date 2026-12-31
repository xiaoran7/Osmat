/**
 * Osmat — Non-Destructive Find-in-Chat, Match Stepping & Viewport Anchoring Suite (`find-in-chat-viewport.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;
function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  buildTimelineBlocks,
  highlightMatch,
  ThinkingBlock,
  ToolGroupCard,
} from '../src/components/TimelineToolGroupCard';
import { FencedCodeBlock } from '../src/components/MarkdownCodeAndBlocks';
import { MarkdownView } from '../src/components/MarkdownView';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import {
  buildTimelineFindIndex,
  locateActiveFindMark,
  revealCollapsedDetailsAncestors,
  scrollFindMarkIntoHost,
  stepFindMatchIndex,
} from '../src/utils/timelineFindIndex';
import {
  readHistoryStart,
  readScrollPosition,
  saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

const origCss = (globalThis as { CSS?: unknown }).CSS;

afterEach(() => {
  activeHarness = null;
  (globalThis as { CSS?: unknown }).CSS = origCss;
  saveScrollPosition('local:find-anchor-test', null);
});

function makeEntries(): SessionTreeEntry[] {
  return [
    {
      id: 'u1',
      parentId: null,
      timestamp: '2026-12-25T00:00:00Z',
      kind: 'user',
      harnessMode: 'auto',
      content: 'Find EARLY_HISTORY_NEEDLE in turn 1.',
    },
    {
      id: 'tc1',
      parentId: 'u1',
      timestamp: '2026-12-25T00:00:01Z',
      kind: 'tool_call',
      harnessMode: 'auto',
      toolName: 'bash',
      toolInput: { command: 'cat missing.txt', extra: 'PARAM_TOKEN' },
      toolStatus: 'completed',
    },
    {
      id: 'tr1',
      parentId: 'tc1',
      timestamp: '2026-12-25T00:00:02Z',
      kind: 'tool_result',
      harnessMode: 'auto',
      toolName: 'bash',
      toolStatus: 'failed',
      content: 'Error: TOOL_OUTPUT_ENOENT_TOKEN file not found',
    },
    {
      id: 'a1',
      parentId: 'tr1',
      timestamp: '2026-12-25T00:00:03Z',
      kind: 'assistant',
      harnessMode: 'auto',
      thinking: 'Inspecting THINKING_REASONING_TOKEN carefully before replying.',
      content: 'First reply with EARLY_HISTORY_NEEDLE and a code block:\n\n```ts\nconst preserved = 42;\n```',
    },
    {
      id: 'u2',
      parentId: 'a1',
      timestamp: '2026-12-25T00:00:04Z',
      kind: 'user',
      harnessMode: 'auto',
      content: 'Unrelated surrounding turn without the needle.',
    },
    {
      id: 'a2',
      parentId: 'u2',
      timestamp: '2026-12-25T00:00:05Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: 'Surrounding answer with code:\n\n```ts\nexport function keepSyntax() { return true; }\n```\n\nAnd EARLY_HISTORY_NEEDLE again.',
    },
  ];
}

describe('@osmat/web timelineFindIndex pure match indexer', () => {
  it('indexes occurrences across user, assistant, thinking, and tool items in DOM order and wraps Prev/Next', () => {
    const blocks = buildTimelineBlocks(makeEntries(), false, true);
    const needleIndex = buildTimelineFindIndex(blocks, 'EARLY_HISTORY_NEEDLE', true);
    expect(needleIndex.totalCount).toBe(3);
    expect(needleIndex.matches.map((m) => [m.entryId, m.occurrenceIndex, m.localOccurrenceIndex])).toEqual([
      ['u1', 0, 0],
      ['a1', 1, 0],
      ['a2', 2, 0],
    ]);
    expect(Array.from(needleIndex.matchingBlockIds)).toEqual(['u1', 'a1', 'a2']);

    // Prev / Next wrapping
    expect(stepFindMatchIndex(0, 3, 1)).toBe(1);
    expect(stepFindMatchIndex(2, 3, 1)).toBe(0);
    expect(stepFindMatchIndex(0, 3, -1)).toBe(2);
    expect(stepFindMatchIndex(1, 3, -1)).toBe(0);
    expect(stepFindMatchIndex(0, 0, 1)).toBe(0);
    expect(stepFindMatchIndex(9, 4, 1)).toBe(0);
    expect(stepFindMatchIndex(9, 4, -1)).toBe(2);

    // Collapsed tool output and parameters
    const toolOutIndex = buildTimelineFindIndex(blocks, 'TOOL_OUTPUT_ENOENT_TOKEN', true);
    expect(toolOutIndex.totalCount).toBe(1);
    expect(toolOutIndex.matches[0]?.toolItemId).toBe('tc1');
    expect(toolOutIndex.matches[0]?.inThinking).toBe(false);
    expect(toolOutIndex.matchingToolItemIds.has('tc1')).toBe(true);

    const paramIndex = buildTimelineFindIndex(blocks, 'PARAM_TOKEN', true);
    expect(paramIndex.totalCount).toBe(1);
    expect(paramIndex.matches[0]?.toolItemId).toBe('tc1');

    // Thinking match respects showReasoning preference
    const thinkingVisible = buildTimelineFindIndex(blocks, 'THINKING_REASONING_TOKEN', true);
    expect(thinkingVisible.totalCount).toBe(1);
    expect(thinkingVisible.matches[0]?.inThinking).toBe(true);

    const thinkingHidden = buildTimelineFindIndex(blocks, 'THINKING_REASONING_TOKEN', false);
    expect(thinkingHidden.totalCount).toBe(0);
    expect(thinkingHidden.matchingBlockIds.size).toBe(0);
  });

  it('matches rendered Markdown <mark> counts 1:1 across links, formatting markers, code, lists, tables, and repeated matches', () => {
    const countRenderedMarks = (content: string, query: string): number => {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(MarkdownView, { content, findQuery: query, keyPrefix: 'md-parity' }),
        ),
      );
      return (html.match(/<mark class="chat-find-mark">/g) ?? []).length;
    };

    const cases: Array<{ name: string; content: string; query: string; expected: number }> = [
      {
        name: 'link href ignored while trailing visible text matches',
        content: '[Read the docs](https://example.test/needle) needle',
        query: 'needle',
        expected: 1,
      },
      {
        name: 'URL-only match in Markdown link produces zero visible matches',
        content: '[Read the docs](https://example.test/needle)',
        query: 'needle',
        expected: 0,
      },
      {
        name: 'repeated matches across link label, bold, italic, inline code, and plain text',
        content: '[needle](https://example.test/needle) **needle** *needle* `needle` needle',
        query: 'needle',
        expected: 5,
      },
      {
        name: 'formatting syntax tokens do not inflate count',
        content: '**bold** and ~~strike~~ and ==mark==',
        query: '**',
        expected: 0,
      },
      {
        name: 'cross-boundary formatting split matches renderer segmentation',
        content: '**foo**bar',
        query: 'foobar',
        expected: 0,
      },
      {
        name: 'image alt/src, math, hr, and HTML comments are excluded while heading/list/table/code are counted',
        content: [
          '<!-- needle -->',
          '## Heading needle',
          '',
          '![needle](https://example.test/needle.png) $needle$ needle',
          '',
          '---',
          '',
          '- first needle',
          '  - nested **needle**',
          '',
          '| Col | Value |',
          '| --- | --- |',
          '| [link](https://example.test/needle) | needle |',
          '',
          '```ts',
          'const x = "needle";',
          '```',
        ].join('\n'),
        query: 'needle',
        expected: 6,
      },
    ];

    for (const tc of cases) {
      const entry: SessionTreeEntry = {
        id: 'md-entry',
        parentId: null,
        timestamp: '2026-12-25T00:00:00Z',
        kind: 'assistant',
        harnessMode: 'auto',
        content: tc.content,
      };
      const blocks = buildTimelineBlocks([entry], false, true);
      const index = buildTimelineFindIndex(blocks, tc.query, true);
      const renderedMarks = countRenderedMarks(tc.content, tc.query);
      expect(renderedMarks, tc.name).toBe(tc.expected);
      expect(index.totalCount, tc.name).toBe(renderedMarks);
      expect(index.matches.map((m) => m.localOccurrenceIndex), tc.name).toEqual(
        Array.from({ length: tc.expected }, (_, i) => i),
      );
    }

    // Strict locateActiveFindMark resolves each occurrence without clamping out-of-range indices
    const mark0 = { id: 'm0', closest: () => null } as unknown as HTMLElement;
    const mark1 = { id: 'm1', closest: () => null } as unknown as HTMLElement;
    const container = {
      querySelectorAll: () => [mark0, mark1],
    } as unknown as HTMLElement;
    const root = {
      querySelector: () => container,
    } as unknown as HTMLElement;

    const repeatedEntry: SessionTreeEntry = {
      id: 'a-repeat',
      parentId: null,
      timestamp: '2026-12-25T00:00:00Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: '[Read](https://example.test/needle) needle and **needle**',
    };
    const repeatedIndex = buildTimelineFindIndex(buildTimelineBlocks([repeatedEntry], false, true), 'needle', true);
    expect(repeatedIndex.totalCount).toBe(2);
    expect(locateActiveFindMark(root, repeatedIndex.matches[0]!)).toBe(mark0);
    expect(locateActiveFindMark(root, repeatedIndex.matches[1]!)).toBe(mark1);
    expect(locateActiveFindMark(root, { ...repeatedIndex.matches[1]!, localOccurrenceIndex: 2 })).toBeNull();
  });

  it.each(['.md-code-card pre', '.remote-md-table-wrapper'])('reveals clipped matches in %s at non-default zoom', (selector) => {
    const inner = {
      clientHeight: 200, scrollHeight: 1000, scrollTop: 0,
      clientWidth: 300, scrollWidth: 900, scrollLeft: 0, clientLeft: 1,
      getBoundingClientRect: () => ({ top: 100, left: 50 }),
    };
    const mark = {
      closest: (sel: string) => sel.includes(selector) ? inner : null,
      getBoundingClientRect: () => ({
        top: 100 + (620 - inner.scrollTop) * 2, left: 50 + (601 - inner.scrollLeft) * 2, height: 40, width: 80,
      }),
    } as unknown as HTMLElement;
    const host = {
      clientHeight: 600, scrollHeight: 2000, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }),
    } as unknown as HTMLElement;

    expect(scrollFindMarkIntoHost(mark, host, 2)).toBe(true);
    expect(inner.scrollTop).toBe(530);
    expect(inner.scrollLeft).toBe(470);
    expect(host.scrollTop).toBe(0);
    inner.scrollLeft = 500;
    scrollFindMarkIntoHost(mark, host, 2);
    expect(inner.scrollLeft).toBe(500);
  });

  it('reveals only collapsed ancestor Markdown <details> on demand before measuring and scrolling, keeping siblings and manual collapse intact', () => {
    const markdown = [
      '<details>',
      '<summary>More</summary>',
      '',
      'needle',
      '',
      '</details>',
      '',
      '<details>',
      '<summary>Sibling</summary>',
      '',
      'unrelated body',
      '',
      '</details>',
    ].join('\n');

    const entry: SessionTreeEntry = {
      id: 'md-details-entry',
      parentId: null,
      timestamp: '2026-12-25T00:00:00Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: markdown,
    };
    const index = buildTimelineFindIndex(buildTimelineBlocks([entry], false, true), 'needle', true);
    expect(index.totalCount).toBe(1);

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MarkdownView, { content: markdown, findQuery: 'needle', keyPrefix: 'details-test' }),
      ),
    );
    expect(html).toContain('<details class="md-details"><summary class="md-details-summary"><span>More</span></summary><div class="md-details-body">');
    expect(html).not.toContain('<details class="md-details" open=');
    expect(html).toContain('<mark class="chat-find-mark">needle</mark>');

    type FakeEl = {
      tagName: string;
      open?: boolean;
      parentElement: FakeEl | null;
      getBoundingClientRect?: () => { top: number; height: number; width: number };
    };
    const link = (parent: FakeEl | null, el: Omit<FakeEl, 'parentElement'>): FakeEl => ({
      ...el,
      parentElement: parent,
    });
    const isHiddenByClosedDetails = (node: FakeEl): boolean => {
      let child: FakeEl = node;
      let cur = node.parentElement;
      while (cur) {
        if (cur.tagName === 'DETAILS' && child.tagName !== 'SUMMARY' && !cur.open) return true;
        child = cur;
        cur = cur.parentElement;
      }
      return false;
    };

    const root = link(null, { tagName: 'DIV' });
    const firstDetails = link(root, { tagName: 'DETAILS', open: false });
    const firstSummary = link(firstDetails, { tagName: 'SUMMARY' });
    const firstSummaryMark = link(firstSummary, { tagName: 'MARK' });
    const firstBody = link(firstDetails, { tagName: 'DIV' });
    const firstBodyMark = link(firstBody, { tagName: 'MARK' });
    firstBodyMark.getBoundingClientRect = () => (
      isHiddenByClosedDetails(firstBodyMark)
        ? { top: 0, height: 0, width: 0 }
        : { top: 620, height: 20, width: 48 }
    );

    const siblingDetails = link(root, { tagName: 'DETAILS', open: false });
    const siblingBody = link(siblingDetails, { tagName: 'DIV' });
    const siblingMark = link(siblingBody, { tagName: 'MARK' });

    const host = {
      clientHeight: 400,
      scrollHeight: 1600,
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 0, height: 400, width: 800 }),
    } as unknown as HTMLElement;

    // Collapsed details hides body mark (0x0 rect), so scroll cannot center until revealed
    expect(scrollFindMarkIntoHost(firstBodyMark as unknown as HTMLElement, host, 1)).toBe(false);
    expect(host.scrollTop).toBe(0);

    // Revealing active mark opens only its ancestor <details>, leaving sibling closed, then scrolls to center
    expect(revealCollapsedDetailsAncestors(firstBodyMark as unknown as HTMLElement, root as unknown as HTMLElement)).toBe(true);
    expect(firstDetails.open).toBe(true);
    expect(siblingDetails.open).toBe(false);
    expect(scrollFindMarkIntoHost(firstBodyMark as unknown as HTMLElement, host, 1)).toBe(true);
    expect(host.scrollTop).toBe(430);

    // User manually collapses firstDetails; stepping to sibling does not re-open firstDetails
    firstDetails.open = false;
    expect(revealCollapsedDetailsAncestors(siblingMark as unknown as HTMLElement, root as unknown as HTMLElement)).toBe(true);
    expect(siblingDetails.open).toBe(true);
    expect(firstDetails.open).toBe(false);

    // A mark inside <summary> is already visible and must not expand its own <details>
    expect(revealCollapsedDetailsAncestors(firstSummaryMark as unknown as HTMLElement, root as unknown as HTMLElement)).toBe(false);
    expect(firstDetails.open).toBe(false);

    // Nested <details>: inner summary mark opens outer only; inner body mark opens both
    const outerDetails = link(root, { tagName: 'DETAILS', open: false });
    const outerBody = link(outerDetails, { tagName: 'DIV' });
    const innerDetails = link(outerBody, { tagName: 'DETAILS', open: false });
    const innerSummary = link(innerDetails, { tagName: 'SUMMARY' });
    const innerSummaryMark = link(innerSummary, { tagName: 'MARK' });
    const innerBody = link(innerDetails, { tagName: 'DIV' });
    const innerBodyMark = link(innerBody, { tagName: 'MARK' });

    expect(revealCollapsedDetailsAncestors(innerSummaryMark as unknown as HTMLElement, root as unknown as HTMLElement)).toBe(true);
    expect(outerDetails.open).toBe(true);
    expect(innerDetails.open).toBe(false);

    outerDetails.open = false;
    expect(revealCollapsedDetailsAncestors(innerBodyMark as unknown as HTMLElement, root as unknown as HTMLElement)).toBe(true);
    expect(outerDetails.open).toBe(true);
    expect(innerDetails.open).toBe(true);
  });
});

describe('@osmat/web non-destructive Find-in-Chat rendering & syntax preservation', () => {
  function renderTimeline(findQuery: string, showReasoning = true) {
    const store = {
      activeSession: {
        sessionId: 's-find',
        title: 'Find Test',
        modelId: 'm1',
        activeLeafId: 'a2',
        entries: makeEntries(),
      },
      models: [{ id: 'm1', displayName: 'Test Model' }],
      streamingRun: null,
      sessionHistory: 'ready',
      findInChatOpen: true,
      findInChatQuery: findQuery,
      searchJumpTarget: null,
      clearSearchJumpTarget: () => {},
      addQuote: () => {},
      sendPrompt: async () => {},
      selectSession: () => {},
      setFindInChatOpen: () => {},
      setFindInChatQuery: () => {},
    } as unknown as OsmatProductStore;

    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showToolActivity: true, showReasoning },
        }),
      ),
    );
  }

  it('keeps surrounding non-matching messages mounted, renders current/total and Prev/Next, and preserves syntax spans', () => {
    const html = renderTimeline('EARLY_HISTORY_NEEDLE');
    // Non-matching turn u2 stays mounted in the timeline (non-destructive)
    expect(html).toContain('Unrelated surrounding turn without the needle.');
    // Occurrence counter shows 1 / 3 with tabular-nums and Prev/Next controls
    expect(html).toContain('1 / 3');
    expect(html).toContain('aria-label="Previous match"');
    expect(html).toContain('aria-label="Next match"');
    // Matching tokens are highlighted
    expect(html).toContain('<mark class="chat-find-mark">EARLY_HISTORY_NEEDLE</mark>');
    // Non-matching code blocks keep syntax highlighting spans even during active search
    expect(html).toContain('md-tok-keyword');

    // Zero matches still keeps surrounding messages visible and shows 0 / 0 with disabled buttons
    const emptyHtml = renderTimeline('NO_SUCH_TOKEN_XYZ');
    expect(emptyHtml).toContain('Unrelated surrounding turn without the needle.');
    expect(emptyHtml).toContain('0 / 0');
    expect(emptyHtml).not.toContain('class="remote-notice"');
  });

  it('preserves FencedCodeBlock syntax highlighting when code does not contain findQuery and highlights when it does', () => {
    const nonMatchingCode = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(FencedCodeBlock, {
          lang: 'ts',
          code: 'const alpha = 123;',
          isStreaming: false,
          findQuery: 'EARLY_HISTORY_NEEDLE',
        }),
      ),
    );
    expect(nonMatchingCode).toContain('md-tok-keyword');
    expect(nonMatchingCode).not.toContain('chat-find-mark');

    const matchingCode = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(FencedCodeBlock, {
          lang: 'ts',
          code: 'const EARLY_HISTORY_NEEDLE = 123;',
          isStreaming: false,
          findQuery: 'EARLY_HISTORY_NEEDLE',
        }),
      ),
    );
    expect(matchingCode).toContain('<mark class="chat-find-mark">EARLY_HISTORY_NEEDLE</mark>');

    // highlightMatch reuses cached highlightFind
    const matched = renderToStaticMarkup(createElement('span', null, highlightMatch('Find foo and FOO', 'foo')));
    expect(matched).toContain('<mark class="chat-find-mark">foo</mark>');
    expect(matched).toContain('<mark class="chat-find-mark">FOO</mark>');
  });

  it('auto-expands collapsed ToolGroupCard and ThinkingBlock disclosures when targeted by revealTarget', () => {
    const blocks = buildTimelineBlocks(makeEntries(), false, true);
    const toolBlock = blocks.find((b) => b.kind === 'tool_group');
    expect(toolBlock?.kind).toBe('tool_group');
    if (toolBlock?.kind !== 'tool_group') return;

    // Collapsed by default: output is not mounted
    const collapsedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(ToolGroupCard, {
          blockId: toolBlock.id,
          items: toolBlock.items,
          thinkingSegments: toolBlock.thinkingSegments,
          showReasoning: true,
          showToolActivity: true,
          onQuote: () => {},
        }),
      ),
    );
    expect(collapsedHtml).not.toContain('TOOL_OUTPUT_ENOENT_TOKEN');

    // Targeted tool output match expands ToolActivityGroup + NativeToolRow and highlights output
    const expandedToolHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(ToolGroupCard, {
          blockId: toolBlock.id,
          items: toolBlock.items,
          thinkingSegments: toolBlock.thinkingSegments,
          showReasoning: true,
          showToolActivity: true,
          findQuery: 'TOOL_OUTPUT_ENOENT_TOKEN',
          revealTarget: { token: 1, toolItemId: 'tc1', inThinking: false },
          onQuote: () => {},
        }),
      ),
    );
    expect(expandedToolHtml).toContain('<mark class="chat-find-mark">TOOL_OUTPUT_ENOENT_TOKEN</mark>');

    // Targeted thinking match expands AgentHubThinkingAccordion and highlights reasoning
    const expandedThinkingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(ThinkingBlock, {
          title: 'Reasoning',
          text: 'Inspecting THINKING_REASONING_TOKEN carefully.',
          findQuery: 'THINKING_REASONING_TOKEN',
          revealToken: 1,
        }),
      ),
    );
    expect(expandedThinkingHtml).toContain('<mark class="chat-find-mark">THINKING_REASONING_TOKEN</mark>');
  });
});

describe('@osmat/web Find-in-Chat viewport anchoring and zero-teleport dismiss', () => {
  it('expands earlier history with keepHistoryPosition and preserves anchored scrollTop with 0px teleport on dismiss', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:find-anchor-test';
    const cards = [
      { id: 'u3', docTop: 1100, height: 120 },
      { id: 'a30', docTop: 8400, height: 220 },
    ];
    let scrollTop = 7800;
    const listeners = new Map<string, Set<EventListener>>();
    const host = {
      clientHeight: 900,
      offsetWidth: 900,
      clientWidth: 900,
      scrollHeight: 8700,
      get scrollTop() { return scrollTop; },
      set scrollTop(v: number) { scrollTop = v; },
      style: {
        overflowAnchor: '',
        setProperty() {},
      },
      getBoundingClientRect: () => ({ top: 0, bottom: 900, left: 0, right: 900, width: 900, height: 900 }),
      scrollTo(opts: ScrollToOptions) {
        if (typeof opts.top === 'number') scrollTop = opts.top;
      },
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      querySelector(sel: string) {
        const m = sel.match(/data-message-id="([^"]+)"/);
        const card = m ? cards.find((c) => c.id === m[1]) : null;
        if (!card) return null;
        return {
          dataset: { messageId: card.id },
          offsetHeight: card.height,
          getBoundingClientRect: () => ({
            top: card.docTop - scrollTop,
            bottom: card.docTop - scrollTop + card.height,
            height: card.height,
          }),
        };
      },
      querySelectorAll() {
        return cards.map((card) => ({
          dataset: { messageId: card.id },
          offsetHeight: card.height,
          getBoundingClientRect: () => ({
            top: card.docTop - scrollTop,
            bottom: card.docTop - scrollTop + card.height,
            height: card.height,
          }),
        }));
      },
    } as unknown as HTMLElement;

    const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    const renderStage = (historyStart: number) => {
      harness.cursor = 0;
      harness.pendingEffects = [];
      activeHarness = harness;
      const result = useOsmatChatViewportStage({
        getScrollHost: () => host,
        sessionScopeKey: scope,
        hasItems: true,
        isLoading: false,
        contentVersion: '30:0:0:',
        historyStart,
      });
      activeHarness = null;
      for (const eff of harness.pendingEffects) {
        const prev = harness.effects[eff.index];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          harness.effects[eff.index] = { deps: eff.deps, cleanup: eff.create() || undefined };
        }
      }
      return result;
    };

    // Start at bottom of 30-turn session with 12 hidden earlier blocks
    const stage1 = renderStage(12);
    expect(host.scrollTop).toBe(7800);

    // Step to earlier hit in turn 3: expand history lazily via keepHistoryPosition(2), then anchor on u3
    stage1.keepHistoryPosition(2);
    expect(readHistoryStart(scope)).toBe(2);
    renderStage(2);

    // Center u3 (docTop 1100, height 120 -> centeredTop = 1100 - (900 - 120)/2 = 710) and persist anchor
    host.scrollTop = 710;
    stage1.keepAnchorPosition({ preferredId: 'u3' }, 2);
    stage1.notifyStreamingFrame();
    expect(readScrollPosition(scope)).toBe(710);

    // Dismissing Find-in-Chat keeps viewportStage active and causes 0px scroll teleport
    const afterDismiss = renderStage(2);
    expect(host.scrollTop).toBe(710);
    expect(afterDismiss.showScrollToBottom).toBe(true);

    for (const eff of harness.effects) eff?.cleanup?.();
  });
});
