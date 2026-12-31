/**
 * Osmat — Find-in-Chat diff-tool parity & IME composition guard tests (`find-in-chat-diff-and-ime.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const directRenderBox = vi.hoisted(() => ({
  active: false,
  hooks: null as null | {
    refs: Array<{ current: unknown }>;
    refIdx: number;
    effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
    effectIdx: number;
  },
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(init: T) {
      if (directRenderBox.hooks) {
        const h = directRenderBox.hooks;
        const idx = h.refIdx++;
        if (idx >= h.refs.length) h.refs.push({ current: init });
        return h.refs[idx] as { current: T };
      }
      return directRenderBox.active ? { current: init } : actual.useRef(init);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (directRenderBox.hooks) {
        const h = directRenderBox.hooks;
        const idx = h.effectIdx++;
        const prev = h.effects[idx];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          if (prev?.cleanup) prev.cleanup();
          h.effects[idx] = { deps, cleanup: fn() };
        }
        return;
      }
      if (!directRenderBox.active) actual.useEffect(fn, deps);
    },
  };
});

import type { SessionTreeEntry } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { MarkdownView } from '../src/components/MarkdownView';
import * as markdownInlineParser from '../src/components/markdownInlineParser';
import { buildTimelineBlocks, ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import {
  TimelineFindBar,
  useTimelineFindCacheCleanup,
  type TimelineFindBarProps,
} from '../src/components/TimelineFindBar';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { buildRemoteTimelineFindIndex } from '../src/lib/remoteChatFind';
import {
  buildTimelineFindIndex,
  clearMarkdownSegmentsCache,
  countMarkdownOccurrences,
  getMarkdownSegmentsCacheStats,
} from '../src/utils/timelineFindIndex';

describe('Find-in-Chat diff-tool parity and IME guard', () => {
  it('renders every patch and the aggregate counts for a multi-file native tool result', () => {
    const outputText = ['first', 'second'].map((name) => [
      `diff --git a/${name}.ts b/${name}.ts`, `--- a/${name}.ts`, `+++ b/${name}.ts`,
      '@@ -1 +1 @@', '-before', '+after-' + name,
    ].join('\n')).join('\n');
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(ToolGroupCard, {
      items: [{ id: 'cmd', toolName: 'exec_shell', category: 'command', argSummary: 'git diff', outputText, status: 'completed' }],
      unwrapSingle: true, defaultExpanded: true,
      revealTarget: { token: 1, toolItemId: 'cmd', inThinking: false }, onQuote: vi.fn(),
    })));
    expect(html).toContain('class="ah-diff-add">+2<');
    expect(html).toContain('class="ah-diff-del">-2<');
    expect(html).toContain('title="first.ts"');
    expect(html).toContain('title="second.ts"');
    expect(html).toContain('after-second');
  });

  it('skips hidden Parameters/Output for diff-rendered tools while keeping argSummary and Command 1:1 with DOM marks', () => {
    const entries: SessionTreeEntry[] = [
      {
        id: 'edit1',
        parentId: null,
        timestamp: '2026-12-25T00:01:00Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'edit_file',
        toolInput: {
          file_path: 'src/needle-file.ts',
          old_string: 'const a = "DIFF_ONLY_NEEDLE";',
          new_string: 'const a = "DIFF_ONLY_NEEDLE_V2";',
        },
        toolStatus: 'completed',
      },
      {
        id: 'edit1_res',
        parentId: 'edit1',
        timestamp: '2026-12-25T00:01:01Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'edit_file',
        toolStatus: 'completed',
        content: 'updated DIFF_ONLY_NEEDLE successfully',
      },
      {
        id: 'bash_diff',
        parentId: 'edit1_res',
        timestamp: '2026-12-25T00:01:02Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'bash',
        toolInput: { command: 'git diff CMD_NEEDLE', note: 'DIFF_ONLY_NEEDLE' },
        toolStatus: 'completed',
      },
      {
        id: 'bash_diff_res',
        parentId: 'bash_diff',
        timestamp: '2026-12-25T00:01:03Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'bash',
        toolStatus: 'completed',
        content: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const x = "DIFF_ONLY_NEEDLE";\n+const x = "ok";',
      },
    ];
    const blocks = buildTimelineBlocks(entries);
    const toolBlock = blocks[0];
    expect(toolBlock?.kind).toBe('tool_group');
    if (!toolBlock || toolBlock.kind !== 'tool_group') return;

    const countMarks = (query: string, toolIndex: number) => {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ToolGroupCard, {
            blockId: toolBlock.id,
            items: toolBlock.items,
            defaultExpanded: true,
            findQuery: query,
            revealTarget: { token: toolIndex + 1, toolItemId: toolBlock.items[toolIndex]!.id, inThinking: false },
          }),
        ),
      );
      return (html.match(/<mark class="chat-find-mark">/g) ?? []).length;
    };

    // Parameters & Output are replaced by UnifiedDiffViewer -> 0 indexed & 0 DOM marks
    expect(buildTimelineFindIndex(blocks, 'DIFF_ONLY_NEEDLE', true).totalCount).toBe(0);
    expect(countMarks('DIFF_ONLY_NEEDLE', 0)).toBe(0);
    expect(countMarks('DIFF_ONLY_NEEDLE', 1)).toBe(0);

    // Header argSummary (needle-file.ts) is still highlighted 1:1
    expect(buildTimelineFindIndex(blocks, 'needle-file', true).totalCount).toBe(1);
    expect(countMarks('needle-file', 0)).toBe(1);

    // Command tool with diff output still highlights argSummary + Command section (2 hits)
    expect(buildTimelineFindIndex(blocks, 'CMD_NEEDLE', true).totalCount).toBe(2);
    expect(countMarks('CMD_NEEDLE', 1)).toBe(2);
  });

  it('ignores Enter and Escape in TimelineFindBar while IME composition is active', () => {
    const onStep = vi.fn();
    const onClose = vi.fn();
    type FindBarTree = {
      props: {
        children: {
          props: {
            onKeyDown?: (e: Record<string, unknown>) => void;
            children: Array<{ props?: { onKeyDown?: (e: Record<string, unknown>) => void } }>;
          };
        };
      };
    };
    const renderFindBar = (TimelineFindBar as unknown as { type: (p: TimelineFindBarProps) => FindBarTree }).type;
    directRenderBox.active = true;
    const tree = (() => {
      try {
        return renderFindBar({
          query: '测试',
          activeQuery: '测试',
          currentIndex: 0,
          totalCount: 2,
          locale: 'zh',
          findLabel: '查找',
          clearLabel: '清空',
          closeLabel: '关闭',
          onQueryChange: vi.fn(),
          onStep,
          onClear: vi.fn(),
          onClose,
        });
      } finally {
        directRenderBox.active = false;
      }
    })();
    const barOnKeyDown = tree.props.children.props.onKeyDown;
    const onKeyDown = tree.props.children.props.children[0]?.props?.onKeyDown;
    expect(typeof barOnKeyDown).toBe('function');
    expect(typeof onKeyDown).toBe('function');

    const composingCases = [
      { key: 'Enter', isComposing: true },
      { key: 'Escape', nativeEvent: { isComposing: true } },
      { key: 'Process' },
      { key: 'Enter', keyCode: 229 },
    ];
    for (const ev of composingCases) {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      onKeyDown?.({ ...ev, preventDefault, stopPropagation });
      barOnKeyDown?.({ ...ev, preventDefault, stopPropagation });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopPropagation).not.toHaveBeenCalled();
    }
    expect(onStep).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const preventEnter = vi.fn();
    onKeyDown?.({ key: 'Enter', shiftKey: false, preventDefault: preventEnter, stopPropagation: vi.fn() });
    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(onStep).toHaveBeenLastCalledWith(1);

    onKeyDown?.({ key: 'Enter', shiftKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(onStep).toHaveBeenLastCalledWith(-1);

    const preventEsc = vi.fn();
    const stopEsc = vi.fn();
    barOnKeyDown?.({ key: 'Escape', preventDefault: preventEsc, stopPropagation: stopEsc });
    expect(preventEsc).toHaveBeenCalledTimes(1);
    expect(stopEsc).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('preserves 1:1 DOM mark parity for escaped Markdown, LaTeX, blockquote newlines, and Unicode case-folding across cold and cached lookups', () => {
    const countRenderedMarkdownMarks = (content: string, findQuery: string) => {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(MarkdownView, { content, findQuery }),
        ),
      );
      return (html.match(/<mark class="chat-find-mark">/g) ?? []).length;
    };

    const cases: Array<{ name: string; markdown: string; query: string; expected: number }> = [
      {
        name: 'escaped table pipe',
        markdown: '| Col |\n| --- |\n| left \\| right |',
        query: 'left | right',
        expected: 1,
      },
      {
        name: 'escaped asterisk',
        markdown: 'Literal \\*star\\* token',
        query: '*star*',
        expected: 0,
      },
      {
        name: 'escaped asterisk single char',
        markdown: 'Literal \\*star\\* token',
        query: '*',
        expected: 2,
      },
      {
        name: 'LaTeX delimiter with plain text',
        markdown: 'Formula \\(x + 1\\) next to plain_alpha',
        query: 'plain_alpha',
        expected: 1,
      },
      {
        name: 'blockquote multi-line query bypasses pre-filter',
        markdown: '> quote alpha line\n> quote beta line',
        query: 'quote alpha line\nquote beta line',
        expected: 1,
      },
      {
        name: 'Unicode dotted I (\\u0130) does not falsely match ASCII i',
        markdown: 'City \u0130stanbul',
        query: 'i',
        expected: 1,
      },
      {
        name: 'Unicode dotted I (\\u0130) exact match',
        markdown: 'City \u0130stanbul',
        query: '\u0130',
        expected: 1,
      },
      {
        name: 'Unicode Kelvin sign (\\u212A) does not falsely match ASCII k',
        markdown: 'Temp 300\u212A and key',
        query: 'k',
        expected: 1,
      },
      {
        name: 'Unicode Kelvin sign (\\u212A) exact match',
        markdown: 'Temp 300\u212A and key',
        query: '\u212A',
        expected: 1,
      },
      {
        name: 'Unicode Kelvin sign query does not match ASCII K',
        markdown: 'Keep calm and carry on',
        query: '\u212A',
        expected: 0,
      },
    ];

    for (const tc of cases) {
      const domCount = countRenderedMarkdownMarks(tc.markdown, tc.query);
      expect(domCount, `${tc.name} DOM count`).toBe(tc.expected);
      // Cold lookup
      expect(countMarkdownOccurrences(tc.markdown, tc.query), `${tc.name} cold`).toBe(domCount);
      // Warm cached lookup
      expect(countMarkdownOccurrences(tc.markdown, tc.query), `${tc.name} cached`).toBe(domCount);
    }
  });

  it('caches non-diff tool rawInput JSON serialization across queries while preserving command vs non-command parity', () => {
    const readInput = {
      path: 'src/cache-target.ts',
      flag: 'TOOL_JSON_NEEDLE',
      command: 'echo NOT_OMITTED_FOR_READ',
    };
    const bashInput = {
      command: 'echo CMD_ONLY_NEEDLE',
      cwd: '/tmp/CMD_EXTRA_NEEDLE',
    };
    const bashCommandOnlyInput = {
      command: 'echo ONLY_SHELL_KEY',
    };

    const entries: SessionTreeEntry[] = [
      {
        id: 'read1',
        parentId: null,
        timestamp: '2026-12-26T00:01:00Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'read_file',
        toolInput: readInput,
        toolStatus: 'completed',
      },
      {
        id: 'read1_res',
        parentId: 'read1',
        timestamp: '2026-12-26T00:01:01Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'read_file',
        toolStatus: 'completed',
        content: 'ok',
      },
      {
        id: 'bash1',
        parentId: 'read1_res',
        timestamp: '2026-12-26T00:01:02Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'bash',
        toolInput: bashInput,
        toolStatus: 'completed',
      },
      {
        id: 'bash1_res',
        parentId: 'bash1',
        timestamp: '2026-12-26T00:01:03Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'bash',
        toolStatus: 'completed',
        content: 'done',
      },
      {
        id: 'bash2',
        parentId: 'bash1_res',
        timestamp: '2026-12-26T00:01:04Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'bash',
        toolInput: bashCommandOnlyInput,
        toolStatus: 'completed',
      },
      {
        id: 'bash2_res',
        parentId: 'bash2',
        timestamp: '2026-12-26T00:01:05Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'bash',
        toolStatus: 'completed',
        content: 'done',
      },
    ];

    const blocks = buildTimelineBlocks(entries);
    const toolBlock = blocks[0];
    expect(toolBlock?.kind).toBe('tool_group');
    if (!toolBlock || toolBlock.kind !== 'tool_group') return;

    const countToolMarks = (query: string, toolIndex: number) => {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ToolGroupCard, {
            blockId: toolBlock.id,
            items: toolBlock.items,
            defaultExpanded: true,
            findQuery: query,
            revealTarget: { token: toolIndex + 1, toolItemId: toolBlock.items[toolIndex]!.id, inThinking: false },
          }),
        ),
      );
      return (html.match(/<mark class="chat-find-mark">/g) ?? []).length;
    };

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      expect(buildTimelineFindIndex(blocks, 'TOOL_JSON_NEEDLE', true).totalCount).toBe(1);
      expect(buildTimelineFindIndex(blocks, 'NOT_OMITTED_FOR_READ', true).totalCount).toBe(1);
      expect(buildTimelineFindIndex(blocks, 'CMD_EXTRA_NEEDLE', true).totalCount).toBe(1);
      expect(buildTimelineFindIndex(blocks, 'ONLY_SHELL_KEY', true).totalCount).toBe(2);

      // Only readInput and bashInput have non-empty `rest` objects; repeated queries reuse WeakMap cache
      expect(stringifySpy).toHaveBeenCalledTimes(2);
    } finally {
      stringifySpy.mockRestore();
    }

    expect(countToolMarks('TOOL_JSON_NEEDLE', 0)).toBe(1);
    expect(countToolMarks('NOT_OMITTED_FOR_READ', 0)).toBe(1);
    expect(countToolMarks('CMD_EXTRA_NEEDLE', 1)).toBe(1);
    expect(countToolMarks('ONLY_SHELL_KEY', 2)).toBe(2);
  });

  it('skips non-matching Markdown via pre-filter and reuses cached segments across native and remote timelines', () => {
    clearMarkdownSegmentsCache();
    const hitMarkdown = 'Unique **hit-block-payload** containing `UNIQUE_PREFILTER_HIT_999` and EXTRA_CACHED_TOKEN.';
    const remoteOnlyHit = 'Remote-only **segment** with `UNIQUE_PREFILTER_HIT_999` inside.';

    const entries: SessionTreeEntry[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `a_${idx}`,
      parentId: idx === 0 ? null : `a_${idx - 1}`,
      timestamp: `2026-12-26T00:02:${String(idx).padStart(2, '0')}Z`,
      kind: 'assistant' as const,
      harnessMode: 'auto' as const,
      content: idx === 4 ? hitMarkdown : `Unrelated native markdown block #${idx} with **bold** and \`code_${idx}\`.`,
    }));
    const blocks = buildTimelineBlocks(entries);

    const visitSpy = vi.spyOn(markdownInlineParser, 'visitMarkdownHighlightSegments');
    try {
      // First query: 9 blocks skipped by raw pre-filter, only 1 block parsed
      expect(buildTimelineFindIndex(blocks, 'UNIQUE_PREFILTER_HIT_999', true).totalCount).toBe(1);
      expect(visitSpy).toHaveBeenCalledTimes(1);

      // Repeated query and second query on same cached block: 0 new parses
      expect(buildTimelineFindIndex(blocks, 'UNIQUE_PREFILTER_HIT_999', true).totalCount).toBe(1);
      expect(buildTimelineFindIndex(blocks, 'EXTRA_CACHED_TOKEN', true).totalCount).toBe(1);
      expect(visitSpy).toHaveBeenCalledTimes(1);

      // Remote timeline uses the same pre-filter & slot-aware segment cache
      const remoteTurns = [
        ...Array.from({ length: 5 }, (_, idx) => ({
          blocks: buildTurnRenderBlocks(
            [{ id: `rem_miss_${idx}`, kind: 'assistant' as const, text: `Unrelated remote turn #${idx} with *italic* text.` }],
            `t_remote_miss_${idx}`,
            { showToolActivity: true, mergeAdjacentTools: true },
          ),
        })),
        {
          blocks: buildTurnRenderBlocks(
            [{ id: 'rem_hit_1', kind: 'assistant' as const, text: hitMarkdown }],
            't_remote_hit_1',
            { showToolActivity: true, mergeAdjacentTools: true },
          ),
        },
        {
          blocks: buildTurnRenderBlocks(
            [{ id: 'rem_hit_2', kind: 'assistant' as const, text: remoteOnlyHit }],
            't_remote_hit_2',
            { showToolActivity: true, mergeAdjacentTools: true },
          ),
        },
      ];

      expect(
        buildRemoteTimelineFindIndex(remoteTurns, 'UNIQUE_PREFILTER_HIT_999', {
          showReasoning: true,
          showToolActivity: true,
        }).totalCount,
      ).toBe(2);
      // 5 remote misses skipped, 2 remote hits parsed (+2 -> total 3)
      expect(visitSpy).toHaveBeenCalledTimes(3);

      // Repeated remote query reuses cached segments (0 new parses)
      expect(
        buildRemoteTimelineFindIndex(remoteTurns, 'EXTRA_CACHED_TOKEN', {
          showReasoning: true,
          showToolActivity: true,
        }).totalCount,
      ).toBe(1);
      expect(visitSpy).toHaveBeenCalledTimes(3);
    } finally {
      visitSpy.mockRestore();
      clearMarkdownSegmentsCache();
    }
  });

  it('bounds cumulative Markdown cache chars across 256 growing versions, replaces streaming slots in-place, and releases on clear', () => {
    clearMarkdownSegmentsCache();
    const chunk = `${'a'.repeat(240)} STREAM_GROW_HIT\n`;

    // 1. Direct countMarkdownOccurrences without slotKey: 256 growing versions (~65k chars at v256)
    //    must stay strictly within the character budget instead of retaining all 256 keys (~8.35M chars).
    let growing = '';
    for (let v = 1; v <= 256; v += 1) {
      growing += chunk;
      expect(countMarkdownOccurrences(growing, 'STREAM_GROW_HIT')).toBe(v);
    }
    const rawStats = getMarkdownSegmentsCacheStats();
    expect(rawStats.entries).toBeLessThan(32);
    expect(rawStats.chars).toBeLessThanOrEqual(rawStats.maxChars);

    // 2. Explicit release clears all retained entries and chars (used on find close / session switch).
    clearMarkdownSegmentsCache();
    expect(getMarkdownSegmentsCacheStats()).toMatchObject({ entries: 0, chars: 0 });

    // 3. Native streaming message growth replaces its own slot in-place without evicting stable siblings.
    const stableContent = 'Stable sibling message with **STREAM_GROW_HIT** token.';
    let streamBody = '';
    for (let v = 1; v <= 256; v += 1) {
      streamBody += chunk;
      const blocks = buildTimelineBlocks([
        {
          id: 'stable_msg',
          parentId: null,
          timestamp: '2026-12-26T00:03:00Z',
          kind: 'assistant',
          harnessMode: 'auto',
          content: stableContent,
        },
        {
          id: 'streaming_msg',
          parentId: 'stable_msg',
          timestamp: '2026-12-26T00:03:01Z',
          kind: 'assistant',
          harnessMode: 'auto',
          content: streamBody,
        },
      ]);
      expect(buildTimelineFindIndex(blocks, 'STREAM_GROW_HIT', true).totalCount).toBe(1 + v);
    }
    const nativeStreamStats = getMarkdownSegmentsCacheStats();
    expect(nativeStreamStats.entries).toBe(2);
    expect(nativeStreamStats.chars).toBeLessThanOrEqual(nativeStreamStats.maxChars);

    // 4. Remote streaming growth also replaces its slot in-place.
    clearMarkdownSegmentsCache();
    let remoteBody = '';
    for (let v = 1; v <= 32; v += 1) {
      remoteBody += chunk;
      const remoteTurns = [
        {
          blocks: buildTurnRenderBlocks(
            [{ id: 'remote_stream_1', kind: 'assistant' as const, text: remoteBody }],
            't_stream',
            { showToolActivity: true, mergeAdjacentTools: true },
          ),
        },
      ];
      expect(
        buildRemoteTimelineFindIndex(remoteTurns, 'STREAM_GROW_HIT', {
          showReasoning: true,
          showToolActivity: true,
        }).totalCount,
      ).toBe(v);
    }
    expect(getMarkdownSegmentsCacheStats().entries).toBe(1);

    // 5. Oversized single message (> maxChars budget) is not cached and evicts stale slot version.
    const oversized = `${'x'.repeat(600_000)} OVERSIZED_NEEDLE`;
    expect(countMarkdownOccurrences(oversized, 'OVERSIZED_NEEDLE', 'remote:i:remote_stream_1:body')).toBe(1);
    expect(getMarkdownSegmentsCacheStats()).toMatchObject({ entries: 0, chars: 0 });
  });

  it('clears the Markdown segment cache via shared useTimelineFindCacheCleanup on close, session switch, and unmount', () => {
    clearMarkdownSegmentsCache();
    const hooks = {
      refs: [] as Array<{ current: unknown }>,
      refIdx: 0,
      effects: [] as Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>,
      effectIdx: 0,
    };
    const renderHook = (isOpen: boolean, scopeKey: string) => {
      hooks.refIdx = 0;
      hooks.effectIdx = 0;
      directRenderBox.hooks = hooks;
      try {
        useTimelineFindCacheCleanup(isOpen, scopeKey);
      } finally {
        directRenderBox.hooks = null;
      }
    };
    const seedCache = (label: string) => {
      expect(countMarkdownOccurrences(`Cached **${label}** entry`, label, `slot:${label}`)).toBe(1);
      expect(getMarkdownSegmentsCacheStats().entries).toBe(1);
    };

    // Initial mount (closed -> open) retains cache entries.
    renderHook(false, 'session-a');
    seedCache('OPEN_KEEP');
    renderHook(true, 'session-a');
    expect(getMarkdownSegmentsCacheStats().entries).toBe(1);

    // Closing Find-in-Chat (true -> false) clears the cache.
    renderHook(false, 'session-a');
    expect(getMarkdownSegmentsCacheStats()).toMatchObject({ entries: 0, chars: 0 });

    // Re-opening and switching session clears the cache.
    renderHook(true, 'session-a');
    seedCache('SWITCH_CLEAR');
    renderHook(true, 'session-b');
    expect(getMarkdownSegmentsCacheStats()).toMatchObject({ entries: 0, chars: 0 });

    // Unmounting clears the cache.
    seedCache('UNMOUNT_CLEAR');
    for (const eff of hooks.effects) {
      if (eff.cleanup) eff.cleanup();
    }
    expect(getMarkdownSegmentsCacheStats()).toMatchObject({ entries: 0, chars: 0 });
  });
});
