/**
 * Osmat — Find-in-Chat diff-tool parity & IME composition guard tests (`find-in-chat-diff-and-ime.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { buildTimelineBlocks, ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import { TimelineFindBar, type TimelineFindBarProps } from '../src/components/TimelineFindBar';
import { buildTimelineFindIndex } from '../src/utils/timelineFindIndex';

describe('Find-in-Chat diff-tool parity and IME guard', () => {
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
            children: Array<{ props?: { onKeyDown?: (e: Record<string, unknown>) => void } }>;
          };
        };
      };
    };
    const renderFindBar = (TimelineFindBar as unknown as { type: (p: TimelineFindBarProps) => FindBarTree }).type;
    const tree = renderFindBar({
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
    const onKeyDown = tree.props.children.props.children[0]?.props?.onKeyDown;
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
    onKeyDown?.({ key: 'Escape', preventDefault: preventEsc, stopPropagation: stopEsc });
    expect(preventEsc).toHaveBeenCalledTimes(1);
    expect(stopEsc).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
