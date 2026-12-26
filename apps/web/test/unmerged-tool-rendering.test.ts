/**
 * Regression suite for unmerged tool pairing across transparent separators and
 * single-click standalone card rendering across Osmat Native & AgentHub Remote.
 * Author: Tanner
 */
import { createElement, isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';

type ComponentSlots = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
};

type HookHarness = {
  active: ComponentSlots | null;
  byPath: Map<string, ComponentSlots>;
  locale: 'zh' | 'en';
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const slot = harnessRef.current?.active;
      if (!slot) return actual.useState(initial);
      const idx = slot.cursor++;
      if (!(idx in slot.states)) {
        slot.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        slot.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(slot.states[idx] as T) : next;
      };
      return [slot.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const slot = harnessRef.current?.active;
      if (!slot) return actual.useRef(initial);
      const idx = slot.cursor++;
      if (!slot.refs[idx]) slot.refs[idx] = { current: initial };
      return slot.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!harnessRef.current?.active) return actual.useMemo(factory, deps);
      return factory();
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) {
      if (!harnessRef.current?.active) return actual.useCallback(fn, deps);
      return fn;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!harnessRef.current?.active) return actual.useEffect(create, deps);
      harnessRef.current.active.cursor++;
    },
    useId() {
      if (!harnessRef.current?.active) return actual.useId();
      return ':r-unmerged:';
    },
    useContext<T>(ctx: Context<T>) {
      const h = harnessRef.current;
      if (!h?.active) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import {
  buildTimelineBlocks,
  isAssistantEntryVisible,
  ToolGroupCard,
  type MergedToolItem,
} from '../src/components/TimelineToolGroupCard';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import type { ConversationActivityEntry, ConversationItem } from '../src/lib/agenthubRemoteFold';
import { DETAIL_SCROLL_SELECTOR, shouldPauseFollowForInnerScroll } from '../src/utils/chatViewportStage';
import { buildTimelineFindIndex, locateActiveFindMark, resolveMatchAnchorMessageId } from '../src/utils/timelineFindIndex';

type AnyEl = ReactElement<Record<string, unknown>>;

function createHarness(locale: 'zh' | 'en' = 'zh'): HookHarness {
  return { active: null, byPath: new Map(), locale };
}

function expandTree(node: ReactNode, h: HookHarness, path = 'root'): ReactNode {
  if (Array.isArray(node)) return node.map((child, idx) => expandTree(child, h, `${path}.${idx}`));
  if (!isValidElement(node)) return node;
  const el = node as AnyEl;
  const rawType = el.type as unknown;
  const fn = typeof rawType === 'function'
    ? (rawType as (props: Record<string, unknown>) => ReactNode)
    : rawType && typeof rawType === 'object' && 'type' in rawType && typeof (rawType as { type: unknown }).type === 'function'
      ? ((rawType as { type: (props: Record<string, unknown>) => ReactNode }).type)
      : null;
  if (fn) {
    let slot = h.byPath.get(path);
    if (!slot) {
      slot = { cursor: 0, states: [], refs: [] };
      h.byPath.set(path, slot);
    }
    slot.cursor = 0;
    const prevActive = h.active;
    h.active = slot;
    let rendered: ReactNode;
    try {
      rendered = fn(el.props);
    } finally {
      h.active = prevActive;
    }
    return expandTree(rendered, h, `${path}>`);
  }
  if (el.props && 'children' in el.props) {
    return { ...el, props: { ...el.props, children: expandTree(el.props.children as ReactNode, h, `${path}/c`) } };
  }
  return el;
}

function findElement(node: ReactNode, predicate: (el: AnyEl) => boolean): AnyEl | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyEl;
  if (predicate(el)) return el;
  if (el.props && 'children' in el.props) {
    return findElement(el.props.children as ReactNode, predicate);
  }
  return null;
}

function hasClass(el: AnyEl, className: string): boolean {
  const cls = typeof el.props.className === 'string' ? el.props.className : '';
  return cls.split(/\s+/).includes(className);
}

const SAMPLE_DIFF = [
  '--- a/apps/web/src/components/TimelineToolGroupCard.tsx',
  '+++ b/apps/web/src/components/TimelineToolGroupCard.tsx',
  '@@ -231,3 +231,4 @@',
  ' const keep = true;',
  '-if (mergeAdjacentTools && isTransparentSeparator(next)) {',
  '+if (isTransparentSeparator(next)) {',
  '+  // keep pairing intact',
].join('\n');

afterEach(() => {
  harnessRef.current = null;
});

describe('unmerged native tool pairing across transparent separators', () => {
  const separatorCases: Array<{ name: string; entry: SessionTreeEntry }> = [
    {
      name: 'system_delta',
      entry: { id: 'sep-sd', parentId: 'tc1', timestamp: '2026-12-25T00:00:02Z', kind: 'system_delta', harnessMode: 'auto', content: '' },
    },
    {
      name: 'mode_handoff',
      entry: { id: 'sep-mh', parentId: 'tc1', timestamp: '2026-12-25T00:00:02Z', kind: 'mode_handoff', harnessMode: 'auto', content: '' },
    },
    {
      name: 'context_edit',
      entry: { id: 'sep-ce', parentId: 'tc1', timestamp: '2026-12-25T00:00:02Z', kind: 'context_edit', harnessMode: 'auto', content: '' },
    },
    {
      name: 'empty assistant',
      entry: { id: 'sep-ea', parentId: 'tc1', timestamp: '2026-12-25T00:00:02Z', kind: 'assistant', harnessMode: 'auto', content: '   ', thinking: '  ' },
    },
  ];

  for (const { name, entry: separator } of separatorCases) {
    it(`pairs tool_call and tool_result across ${name} separator when mergeAdjacentTools is false`, () => {
      const entries: SessionTreeEntry[] = [
        { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Inspect file' },
        {
          id: 'tc1',
          parentId: 'u1',
          timestamp: '2026-12-25T00:00:01Z',
          kind: 'tool_call',
          harnessMode: 'auto',
          toolName: 'edit_file',
          toolInput: { path: 'apps/web/src/components/TimelineToolGroupCard.tsx' },
          toolStatus: 'running',
        },
        separator,
        {
          id: 'tr1',
          parentId: 'tc1',
          timestamp: '2026-12-25T00:00:03Z',
          kind: 'tool_result',
          harnessMode: 'auto',
          toolName: 'edit_file',
          toolStatus: 'completed',
          content: SAMPLE_DIFF,
          diffStat: { additions: 2, deletions: 1, patch: SAMPLE_DIFF },
        },
      ];

      const blocks = buildTimelineBlocks(entries, false, false);
      const toolGroups = blocks.filter((b) => b.kind === 'tool_group');
      expect(toolGroups).toHaveLength(1);
      expect(toolGroups[0]!.items).toHaveLength(1);
      expect(toolGroups[0]!.items[0]!.id).toBe('tc1');
      expect(toolGroups[0]!.items[0]!.status).toBe('completed');
      expect(toolGroups[0]!.items[0]!.outputText).toBe(SAMPLE_DIFF);
      expect(toolGroups[0]!.items[0]!.diffStat?.additions).toBe(2);
      expect(toolGroups[0]!.items[0]!.diffStat?.deletions).toBe(1);
    });
  }

  it('keeps distinct tools in separate blocks and keeps thinking-only assistant separate when mergeAdjacentTools is false', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Run checks' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: 'src/a.ts' } },
      { id: 'sd1', parentId: 'tc1', timestamp: '2026-12-25T00:00:02Z', kind: 'system_delta', harnessMode: 'auto', content: '' },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-25T00:00:03Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'file body' },
      { id: 'th1', parentId: 'tr1', timestamp: '2026-12-25T00:00:04Z', kind: 'assistant', harnessMode: 'auto', content: '', thinking: 'Checking next step' },
      { id: 'tc2', parentId: 'th1', timestamp: '2026-12-25T00:00:05Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'run_command', toolInput: { command: 'npm run verify' } },
      { id: 'mh1', parentId: 'tc2', timestamp: '2026-12-25T00:00:06Z', kind: 'mode_handoff', harnessMode: 'auto', content: '' },
      { id: 'tr2', parentId: 'tc2', timestamp: '2026-12-25T00:00:07Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'run_command', toolStatus: 'completed', content: 'PASS' },
    ];

    const blocks = buildTimelineBlocks(entries, false, false);
    const kinds = blocks.map((b) => (b.kind === 'tool_group' ? `tool_group:${b.items.map((i) => i.id).join(',')}` : `entry:${b.entry.id}`));
    expect(kinds).toEqual(['entry:u1', 'tool_group:tc1', 'entry:th1', 'tool_group:tc2']);
  });

  const visibleEmptyAssistantCases: Array<{ name: string; entry: SessionTreeEntry }> = [
    {
      name: 'empty assistant with isError: true',
      entry: {
        id: 'ast-err',
        parentId: 'tc1',
        timestamp: '2026-12-25T00:00:02Z',
        kind: 'assistant',
        harnessMode: 'auto',
        content: '   ',
        isError: true,
        errorCode: 'network_timeout',
      },
    },
    {
      name: 'empty assistant with toolStatus: failed',
      entry: {
        id: 'ast-failed',
        parentId: 'tc1',
        timestamp: '2026-12-25T00:00:02Z',
        kind: 'assistant',
        harnessMode: 'auto',
        content: '',
        toolStatus: 'failed',
      },
    },
    {
      name: 'empty assistant with non-empty dagSnapshot',
      entry: {
        id: 'ast-dag',
        parentId: 'tc1',
        timestamp: '2026-12-25T00:00:02Z',
        kind: 'assistant',
        harnessMode: 'auto',
        content: '',
        dagSnapshot: [{ id: 'dag-1', title: 'Inspect files', category: 'explore', status: 'completed', dependsOn: [] }],
      },
    },
  ];

  for (const { name, entry: statusAssistant } of visibleEmptyAssistantCases) {
    it(`does not swallow visible ${name} between tool_call and tool_result when mergeAdjacentTools is false or true`, () => {
      expect(isAssistantEntryVisible(statusAssistant)).toBe(true);
      const entries: SessionTreeEntry[] = [
        {
          id: 'tc1',
          parentId: null,
          timestamp: '2026-12-25T00:00:01Z',
          kind: 'tool_call',
          harnessMode: 'auto',
          toolName: 'read_file',
          toolInput: { path: 'src/a.ts' },
          toolStatus: 'running',
        },
        statusAssistant,
        {
          id: 'tr1',
          parentId: 'tc1',
          timestamp: '2026-12-25T00:00:03Z',
          kind: 'tool_result',
          harnessMode: 'auto',
          toolName: 'read_file',
          toolStatus: 'completed',
          content: 'file body',
        },
      ];

      for (const mergeAdjacent of [false, true]) {
        const blocks = buildTimelineBlocks(entries, false, mergeAdjacent);
        const kinds = blocks.map((b) =>
          b.kind === 'tool_group' ? `tool_group:${b.items.map((i) => i.id).join(',')}` : `entry:${b.entry.id}`,
        );
        expect(kinds).toEqual(['tool_group:tc1', `entry:${statusAssistant.id}`, 'tool_group:tr1']);
      }
    });
  }

  it('still treats empty assistant with empty dagSnapshot array as transparent and preserves thinking+error/DAG rows when merged', () => {
    const emptyDagAssistant: SessionTreeEntry = {
      id: 'ast-empty-dag',
      parentId: 'tc1',
      timestamp: '2026-12-25T00:00:02Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: '',
      thinking: '',
      dagSnapshot: [],
    };
    expect(isAssistantEntryVisible(emptyDagAssistant)).toBe(false);

    const pairedBlocks = buildTimelineBlocks(
      [
        { id: 'tc1', parentId: null, timestamp: '2026-12-25T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: 'src/a.ts' } },
        emptyDagAssistant,
        { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-25T00:00:03Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
      ],
      false,
      false,
    );
    expect(pairedBlocks.map((b) => (b.kind === 'tool_group' ? `tool_group:${b.items[0]!.id}` : `entry:${b.entry.id}`))).toEqual(['tool_group:tc1']);

    const thinkingWithDag: SessionTreeEntry = {
      id: 'ast-think-dag',
      parentId: 'tc1',
      timestamp: '2026-12-25T00:00:02Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: '',
      thinking: 'Planning sub-steps',
      dagSnapshot: [{ id: 'dag-2', title: 'Run tests', category: 'verify', status: 'running', dependsOn: [] }],
    };
    const mergedBlocks = buildTimelineBlocks(
      [
        { id: 'tc1', parentId: null, timestamp: '2026-12-25T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: 'src/a.ts' } },
        thinkingWithDag,
        { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-25T00:00:03Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
      ],
      false,
      true,
    );
    expect(mergedBlocks.map((b) => (b.kind === 'tool_group' ? `tool_group:${b.items[0]!.id}` : `entry:${b.entry.id}`))).toEqual([
      'tool_group:tc1',
      'entry:ast-think-dag',
      'tool_group:tr1',
    ]);
  });
});

describe('unwrapped single-tool DOM rendering and 1-click expansion', () => {
  const nativeEditItem: MergedToolItem = {
    id: 'tc-edit-1',
    toolName: 'edit_file',
    category: 'edit',
    argSummary: 'apps/web/src/components/TimelineToolGroupCard.tsx',
    rawInput: { path: 'apps/web/src/components/TimelineToolGroupCard.tsx' },
    outputText: SAMPLE_DIFF,
    status: 'completed',
    diffStat: { additions: 2, deletions: 1, patch: SAMPLE_DIFF },
  };

  const remoteEditItem: ConversationItem = {
    id: 'rt-edit-1',
    kind: 'tool',
    title: 'edit_file: apps/web/src/components/TimelineToolGroupCard.tsx',
    text: '',
    output: SAMPLE_DIFF,
    status: 'completed',
  };

  const remoteCmdItem: ConversationItem = {
    id: 'rt-cmd-1',
    kind: 'tool',
    title: 'run_command',
    command: 'npm run verify',
    text: '',
    output: 'All checks passed',
    status: 'completed',
  };

  it('renders native ToolGroupCard standalone without ah-activity-unified when unwrapSingle is true', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ToolGroupCard, {
          items: [nativeEditItem],
          unwrapSingle: true,
          onQuote: () => {},
        }),
      ),
    );
    expect(html).not.toContain('ah-activity-unified');
    expect(html).not.toContain('is-compact');
    expect(html).toContain('ah-tool-card');
    expect(html).toContain('TimelineToolGroupCard.tsx');
    expect(html).toContain('+2');
    expect(html).toContain('-1');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('ah-tool-body');
  });

  it('renders remote AgentHubActivityGroup standalone with friendly label, concise preview, and diff stats when unwrapSingle is true', () => {
    const editHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [{ type: 'tool', item: remoteEditItem }],
        isEn: true,
        unwrapSingle: true,
      }),
    );
    expect(editHtml).not.toContain('ah-activity-unified');
    expect(editHtml).not.toContain('is-compact');
    expect(editHtml).toContain('ah-tool-card');
    expect(editHtml).toContain('>Edit<');
    expect(editHtml).toContain('>TimelineToolGroupCard.tsx<');
    expect(editHtml).toContain('+2');
    expect(editHtml).toContain('-1');
    expect(editHtml).toContain('aria-expanded="false"');
    expect(editHtml).not.toContain('ah-tool-body');

    const cmdHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [{ type: 'tool', item: remoteCmdItem }],
        isEn: false,
        unwrapSingle: true,
      }),
    );
    expect(cmdHtml).not.toContain('ah-activity-unified');
    expect(cmdHtml).not.toContain('is-compact');
    expect(cmdHtml).toContain('>命令<');
    expect(cmdHtml).toContain('>npm run verify<');
  });

  it('keeps ah-activity-unified wrapper when unwrapSingle is false or when multiple tools / thoughts exist', () => {
    const wrappedDefault = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [{ type: 'tool', item: remoteEditItem }],
        isEn: true,
      }),
    );
    expect(wrappedDefault).toContain('ah-activity-unified');

    const wrappedMulti = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [
          { type: 'tool', item: remoteEditItem },
          { type: 'tool', item: remoteCmdItem },
        ] as ConversationActivityEntry[],
        isEn: true,
        unwrapSingle: true,
      }),
    );
    expect(wrappedMulti).toContain('ah-activity-unified');

    const wrappedWithThought = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ToolGroupCard, {
          items: [nativeEditItem],
          thinkingSegments: ['Verify diff first'],
          unwrapSingle: true,
          onQuote: () => {},
        }),
      ),
    );
    expect(wrappedWithThought).toContain('ah-activity-unified');
  });

  it('expands native ToolGroupCard body on the first click of ah-tool-head when unwrapSingle is true', () => {
    const h = createHarness('zh');
    harnessRef.current = h;
    const render = () =>
      expandTree(
        createElement(ToolGroupCard, {
          items: [nativeEditItem],
          unwrapSingle: true,
          onQuote: () => {},
        }),
        h,
      );

    const tree1 = render();
    expect(findElement(tree1, (el) => hasClass(el, 'ah-activity-unified'))).toBeNull();
    expect(findElement(tree1, (el) => hasClass(el, 'ah-tool-body'))).toBeNull();
    const head1 = findElement(tree1, (el) => el.type === 'button' && hasClass(el, 'ah-tool-head'));
    expect(head1).not.toBeNull();
    expect(head1!.props['aria-expanded']).toBe(false);

    (head1!.props.onClick as () => void)();

    const tree2 = render();
    const head2 = findElement(tree2, (el) => el.type === 'button' && hasClass(el, 'ah-tool-head'));
    expect(head2!.props['aria-expanded']).toBe(true);
    expect(findElement(tree2, (el) => hasClass(el, 'ah-tool-body'))).not.toBeNull();
  });

  it('expands remote AgentHubActivityGroup body on the first click of ah-tool-head and forwards onQuote when unwrapSingle is true', () => {
    const h = createHarness('en');
    harnessRef.current = h;
    const onQuote = vi.fn();
    const render = () =>
      expandTree(
        createElement(AgentHubActivityGroup, {
          entries: [{ type: 'tool', item: remoteCmdItem }],
          isEn: true,
          unwrapSingle: true,
          onQuote,
        }),
        h,
      );

    const tree1 = render();
    expect(findElement(tree1, (el) => hasClass(el, 'ah-activity-unified'))).toBeNull();
    expect(findElement(tree1, (el) => hasClass(el, 'ah-tool-body'))).toBeNull();
    const head1 = findElement(tree1, (el) => el.type === 'button' && hasClass(el, 'ah-tool-head'));
    expect(head1).not.toBeNull();
    expect(head1!.props['aria-expanded']).toBe(false);

    (head1!.props.onClick as () => void)();

    const tree2 = render();
    const head2 = findElement(tree2, (el) => el.type === 'button' && hasClass(el, 'ah-tool-head'));
    expect(head2!.props['aria-expanded']).toBe(true);
    const body2 = findElement(tree2, (el) => hasClass(el, 'ah-tool-body'));
    expect(body2).not.toBeNull();
    const quoteBtn = findElement(
      body2,
      (el) => el.type === 'button' && hasClass(el, 'ah-mini-copy-btn') && JSON.stringify(el.props.children).includes('Quote'),
    );
    expect(quoteBtn).not.toBeNull();
    (quoteBtn!.props.onClick as () => void)();
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledWith('Run', expect.stringContaining('npm run verify'));
  });

  it('includes .ah-tool-card in DETAIL_SCROLL_SELECTOR so unwrapped standalone tool cards pause auto-follow on vertical inner scroll', () => {
    const selectors = DETAIL_SCROLL_SELECTOR.split(',').map((s) => s.trim());
    expect(selectors).toContain('.ah-tool-card');
    expect(selectors).toContain('.ah-activity-unified');

    // Simulate a standalone unwrapped .ah-tool-card (no .ah-activity-unified ancestor)
    const standaloneClasses = new Set(['remote-tool', 'ah-tool-card', 'status-completed']);
    const matchesSelector = selectors.some((sel) => sel.startsWith('.') && standaloneClasses.has(sel.slice(1)));
    expect(matchesSelector).toBe(true);

    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 420, clientHeight: 200 })).toBe(true);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 200, clientHeight: 200 })).toBe(false);
  });

  it('preserves in-page find match indexing, localization attributes, and auto-reveal for paired & unwrapped single tool rows', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u-find', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Run check' },
      {
        id: 'tc-find-1',
        parentId: 'u-find',
        timestamp: '2026-12-25T00:00:01Z',
        kind: 'tool_call',
        harnessMode: 'auto',
        toolName: 'run_command',
        toolInput: { command: 'npm test -- FIND_UNWRAPPED_NEEDLE' },
        toolStatus: 'running',
      },
      { id: 'sep-find-1', parentId: 'tc-find-1', timestamp: '2026-12-25T00:00:02Z', kind: 'system_delta', harnessMode: 'auto', content: '' },
      {
        id: 'tr-find-1',
        parentId: 'tc-find-1',
        timestamp: '2026-12-25T00:00:03Z',
        kind: 'tool_result',
        harnessMode: 'auto',
        toolName: 'run_command',
        toolStatus: 'completed',
        content: 'stdout: FIND_UNWRAPPED_NEEDLE passed',
      },
    ];

    const blocks = buildTimelineBlocks(entries, false, false);
    const toolBlock = blocks.find((b) => b.kind === 'tool_group');
    expect(toolBlock?.kind).toBe('tool_group');
    if (!toolBlock || toolBlock.kind !== 'tool_group') return;

    const findIndex = buildTimelineFindIndex(blocks, 'FIND_UNWRAPPED_NEEDLE', true);
    expect(findIndex.totalCount).toBe(3); // argSummary + Command + Output
    expect(findIndex.matchingBlockIds.has(toolBlock.id)).toBe(true);
    expect(findIndex.matchingToolItemIds.has('tc-find-1')).toBe(true);
    const outputMatch = findIndex.matches[2]!;
    expect(outputMatch.toolItemId).toBe('tc-find-1');
    expect(resolveMatchAnchorMessageId(outputMatch)).toBe('tool:tc-find-1');

    // Collapsed by default before revealTarget: only header preview mark exists, body not mounted
    const collapsedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ToolGroupCard, {
          blockId: toolBlock.id,
          items: toolBlock.items,
          unwrapSingle: true,
          findQuery: 'FIND_UNWRAPPED_NEEDLE',
          onQuote: () => {},
        }),
      ),
    );
    expect(collapsedHtml).not.toContain('ah-activity-unified');
    expect(collapsedHtml).toContain(`data-message-id="tool:tc-find-1"`);
    expect(collapsedHtml).toContain(`data-find-block-id="${toolBlock.id}"`);
    expect(collapsedHtml).not.toContain('ah-tool-body');

    // Targeted by revealTarget: unwrapped NativeToolRow auto-expands and highlights all 3 matches 1:1
    const revealedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ToolGroupCard, {
          blockId: toolBlock.id,
          items: toolBlock.items,
          unwrapSingle: true,
          findQuery: 'FIND_UNWRAPPED_NEEDLE',
          revealTarget: { token: 1, toolItemId: 'tc-find-1', inThinking: false },
          onQuote: () => {},
        }),
      ),
    );
    expect(revealedHtml).not.toContain('ah-activity-unified');
    expect(revealedHtml).not.toContain('is-compact');
    expect(revealedHtml).toContain(`data-message-id="tool:tc-find-1"`);
    expect(revealedHtml).toContain(`data-find-block-id="${toolBlock.id}"`);
    expect(revealedHtml).toContain('aria-expanded="true"');
    expect(revealedHtml).toContain('ah-tool-body');
    expect((revealedHtml.match(/<mark class="chat-find-mark">FIND_UNWRAPPED_NEEDLE<\/mark>/g) ?? []).length).toBe(3);

    // locateActiveFindMark resolves the 3rd occurrence inside the standalone tool container
    const marks = [{ id: 'm0' }, { id: 'm1' }, { id: 'm2' }] as unknown as HTMLElement[];
    const fakeRoot = {
      querySelector(sel: string) {
        if (sel === '[data-message-id="tool:tc-find-1"]') {
          return { querySelectorAll: () => marks };
        }
        return null;
      },
    } as unknown as HTMLElement;
    expect(locateActiveFindMark(fakeRoot, outputMatch)).toBe(marks[2]);
  });
});
