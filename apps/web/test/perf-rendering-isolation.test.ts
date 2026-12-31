/**
 * Osmat v2.5.0 Frontend Rendering Isolation & UX Hot-Path Regression Suite (`perf-rendering-isolation.test.ts`).
 * Verifies:
 * 1. External ephemeral stores (`composerText` & `streamingDelta`) isolate keystroke/60Hz notifications
 * 2. `saveScrollPosition` updates RAM immediately while debouncing synchronous `sessionStorage.setItem`
 * 3. `yieldToMain` resolves cleanly & `renderInlineMarkdown` avoids redundant `<span>` wrappers when not searching
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
  stateUpdates: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null, highlightCalls: 0 }));

vi.mock('../src/components/MarkdownExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/MarkdownExtras')>();
  const highlightCodeTokens: typeof actual.highlightCodeTokens = (code, cleanLang) => {
    harnessBox.highlightCalls += 1;
    return actual.highlightCodeTokens(code, cleanLang);
  };
  return { ...actual, highlightCodeTokens };
});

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
        h.stateUpdates += 1;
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
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps as never);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)()) : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';
import { mergeTranscriptEvents } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { OsmatHistoricalTurnItem, OsmatHistoricalTurns } from '../src/components/OsmatHistoricalTurns';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { buildTimelineBlocks, ToolGroupCard, type MergedToolItem } from '../src/components/TimelineToolGroupCard';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import { I18nProvider } from '../src/i18n/messages';
import { extractAllToolDiffs, type DiffableToolItem } from '../src/lib/universalDiffParser';
import {
  createTimerBag,
  getComposerText,
  getStreamingDeltaSnapshot,
  setComposerTextValue,
  setStreamingDeltaSnapshot,
  subscribeComposerText,
  subscribeStreamingDelta,
} from '../src/state/ephemeralStores';
import { flushPendingScrollPersistence, readScrollPosition, saveScrollPosition, yieldToMain } from '../src/utils/experienceContinuity';
import { FencedCodeBlock, MarkdownBlockItem, renderInlineMarkdown } from '../src/components/MarkdownCodeAndBlocks';
import { stepStreamingMarkdownCache } from '../src/components/MarkdownView';

describe('@osmat/web v2.5.0 Rendering Isolation & Hot-Path Performance', () => {
  it('isolates composerText and streamingDelta external stores without cross-notifying unrelated subscribers', () => {
    const composerHits: string[] = [];
    const deltaHits: string[] = [];

    const unsubComposer = subscribeComposerText(() => composerHits.push(getComposerText()));
    const unsubDelta = subscribeStreamingDelta(() => deltaHits.push(getStreamingDeltaSnapshot()?.assistantText ?? ''));

    try {
      setComposerTextValue('hello');
      setComposerTextValue('hello'); // duplicate value must be a no-op
      setComposerTextValue('hello world');
      expect(composerHits).toEqual(['hello', 'hello world']);
      expect(deltaHits).toHaveLength(0);

      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: 'thinking...',
        assistantText: 'part 1',
      });
      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: 'thinking...',
        assistantText: 'part 1 + part 2',
      });
      expect(deltaHits).toEqual(['part 1', 'part 1 + part 2']);
      expect(composerHits).toEqual(['hello', 'hello world']);

      setStreamingDeltaSnapshot(null);
      setComposerTextValue('');
    } finally {
      unsubComposer();
      unsubDelta();
    }
  });

  it('retains the snapshot through long streams and merges late frames after the HTTP cursor once', () => {
    const frame = (cursor: number) => ({ cursor, runner_id: 'pc', payload: { type: 'event' } });
    const snapshot = { ...frame(10), payload: { event: { kind: 'history/snapshot', raw: { params: { items: [{ text: '提问' }] } } } } };
    const burst = Array.from({ length: 610 }, (_, index) => frame(12 + index));
    const live = mergeTranscriptEvents([snapshot], burst, 10);
    const merged = mergeTranscriptEvents(live, [frame(9), frame(11), frame(12)], 10);
    expect(merged[0]).toBe(snapshot);
    expect(merged.map(event => event.cursor)).toEqual(Array.from({ length: 612 }, (_, index) => index + 10));
    expect(mergeTranscriptEvents(merged, burst, 10)).toBe(merged);
  });

  it('cleans up timer bags', async () => {
    const bag = createTimerBag();
    let fired = 0;
    bag.schedule('t1', () => { fired += 1; }, 20);
    bag.schedule('t2', () => { fired += 1; }, 20);
    bag.clearAll();
    await new Promise((r) => setTimeout(r, 40));
    expect(fired).toBe(0);
  });

  it('debounces sessionStorage writes during 60Hz scroll while keeping in-memory reads instant', () => {
    const setItemSpy = vi.fn();
    const storeMap = new Map<string, string>();
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          setItemSpy(k, v);
          storeMap.set(k, v);
        },
      },
      localStorage: { getItem: () => null, setItem: () => {} },
    };

    try {
      for (let i = 1; i <= 60; i += 1) {
        saveScrollPosition('chat:long-session', i * 10);
      }
      // Zero synchronous sessionStorage writes during rapid scroll loop
      expect(setItemSpy).toHaveBeenCalledTimes(0);
      // Immediate memory read always reflects exact latest scrollTop
      expect(readScrollPosition('chat:long-session')).toBe(600);

      flushPendingScrollPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(storeMap.get('osmat.v25.scroll-positions')).toContain('"chat:long-session":600');
    } finally {
      flushPendingScrollPersistence();
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });

  it('yields to main thread cleanly and minimizes Markdown inline DOM nodes & streaming cache recomputation', async () => {
    await expect(yieldToMain()).resolves.toBeUndefined();

    // Without findQuery, plain text segments stay raw strings (no redundant <span> wrappers)
    const nodes = renderInlineMarkdown('Hello `world.ts` and plain tail', '', 'k') as unknown[];
    expect(Array.isArray(nodes)).toBe(true);
    expect(nodes[0]).toBe('Hello ');
    expect(nodes[2]).toBe(' and plain tail');

    // Incremental streaming cache keeps settled blocks stable across appended tokens
    const step1 = stepStreamingMarkdownCache(
      { settledPrefix: '', settledBlocks: [] },
      '# Title\n\nFirst paragraph settled.\n\nSecond streaming',
    );
    expect(step1.nextCache.settledBlocks).toEqual(['# Title', 'First paragraph settled.']);
    const step2 = stepStreamingMarkdownCache(
      step1.nextCache,
      '# Title\n\nFirst paragraph settled.\n\nSecond streaming more tokens',
    );
    expect(step2.blocks).toEqual(['# Title', 'First paragraph settled.', 'Second streaming more tokens']);
  });

  it('preserves unchanged user item references in buildTurnRenderBlocks across streaming tokens and keeps remote cards memoized', () => {
    const userItem = { id: 'u-stream-1', kind: 'user' as const, text: 'Explain the rendering pipeline', turnId: 't-1' };
    const blocks1 = buildTurnRenderBlocks([
      userItem,
      { id: 'a-stream-1', kind: 'assistant' as const, text: 'First token', turnId: 't-1' },
    ]);
    const blocks2 = buildTurnRenderBlocks([
      userItem,
      { id: 'a-stream-1', kind: 'assistant' as const, text: 'First token + second token', turnId: 't-1' },
    ]);

    expect(blocks1[0]?.kind).toBe('message');
    expect(blocks2[0]?.kind).toBe('message');
    if (blocks1[0]?.kind === 'message' && blocks2[0]?.kind === 'message') {
      // Exact object identity prevents React.memo invalidation on the active turn's user card
      expect(blocks1[0].item).toBe(userItem);
      expect(blocks2[0].item).toBe(userItem);
    }

    expect((AgentHubMessageCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    expect((AgentHubActivityGroup as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const activityHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [
          { type: 'tool', item: { id: 'tool-1', kind: 'tool', title: 'read_file', description: 'src/app.ts', text: '', status: 'completed' } },
        ],
        isEn: true,
        defaultExpanded: true,
      }),
    );
    expect(activityHtml).toContain('src/app.ts');
  });

  afterEach(() => {
    harnessBox.current = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createHarness(): HookHarness {
    return { states: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0, stateUpdates: 0 };
  }

  function renderWithHarness<P>(component: unknown, props: P, h: HookHarness): ReactNode {
    const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
    h.stateIdx = 0;
    h.refIdx = 0;
    h.memoIdx = 0;
    h.effectIdx = 0;
    harnessBox.current = h;
    try {
      const tree = fn(props);
      for (const eff of h.effects) {
        if (!eff.cleanup) {
          const cleanup = eff.fn();
          eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
        }
      }
      return tree;
    } finally {
      harnessBox.current = null;
    }
  }

  function unmountHarness(h: HookHarness): void {
    for (const eff of h.effects) eff.cleanup?.();
  }

  function collectElements(node: ReactNode, targetType: unknown, out: ReactElement[] = []): ReactElement[] {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const child of node) collectElements(child, targetType, out);
      return out;
    }
    if (isValidElement(node)) {
      if (node.type === targetType) out.push(node);
      if (node.type === OsmatHistoricalTurns || node.type === OsmatHistoricalTurnItem) collectElements(renderWithHarness(node.type, node.props, createHarness()), targetType, out);
      const props = node.props as Record<string, unknown>;
      if (props.children !== undefined) collectElements(props.children as ReactNode, targetType, out);
    }
    return out;
  }

  function memoSkipsRerender(component: unknown, prevProps: Record<string, unknown>, nextProps: Record<string, unknown>): boolean {
    const compare = (component as { compare?: ((a: Record<string, unknown>, b: Record<string, unknown>) => boolean) | null }).compare;
    if (typeof compare === 'function') return compare(prevProps, nextProps);
    const keysA = Object.keys(prevProps);
    const keysB = Object.keys(nextProps);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.is(prevProps[k], nextProps[k]));
  }

  it('keeps historical ToolGroupCard and MessageActionRow props memo-equal across OsmatRemoteTimeline appends (including branches and retry fallback)', () => {
    const makeTurn = (idx: number, parentId: string | null): SessionTreeEntry[] => [
      { id: `u${idx}`, parentId, timestamp: `2026-12-23T00:0${idx}:00Z`, kind: 'user', harnessMode: 'auto', content: `Prompt ${idx}` },
      { id: `tc${idx}`, parentId: `u${idx}`, timestamp: `2026-12-23T00:0${idx}:01Z`, kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: `src/f${idx}.ts` }, toolStatus: 'completed' },
      { id: `tr${idx}`, parentId: `tc${idx}`, timestamp: `2026-12-23T00:0${idx}:02Z`, kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: `out ${idx}` },
      { id: `a${idx}`, parentId: `tr${idx}`, timestamp: `2026-12-23T00:0${idx}:03Z`, kind: 'assistant', harnessMode: 'auto', content: `Answer ${idx}` },
    ];
    const branchAlt: SessionTreeEntry = {
      id: 'a1_alt', parentId: 'tr1', timestamp: '2026-12-23T00:01:04Z', kind: 'assistant', harnessMode: 'auto', content: 'Alt answer 1',
    };
    const entries1 = [...makeTurn(1, null), branchAlt, ...makeTurn(2, 'a1'), ...makeTurn(3, 'a2')];
    const entries2 = [...entries1, ...makeTurn(4, 'a3')];

    const addQuote = vi.fn();
    const switchSessionBranchLeaf = vi.fn();
    const editUserEntryAndRerun = vi.fn();
    const regenerateFromEntry = vi.fn();
    const retryLastTurn = vi.fn();
    const models = [{ id: 'm1', displayName: 'Osmat Model' }];
    const makeStore = (entries: SessionTreeEntry[], withRegen = true): OsmatProductStore => ({
      activeSession: { sessionId: 's-1', modelId: 'm1', entries, activeLeafId: entries.at(-1)!.id, todos: [] } as unknown as PersistentChatSession,
      streamingRun: null,
      models,
      findInChatOpen: false,
      findInChatQuery: '',
      sessionHistory: 'ready',
      addQuote,
      switchSessionBranchLeaf,
      editUserEntryAndRerun,
      regenerateFromEntry: withRegen ? regenerateFromEntry : undefined,
      retryLastTurn,
    } as unknown as OsmatProductStore);

    const h = createHarness();
    const chatPrefs = { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };
    const tree1 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entries1), isMobile: false, chatPrefs }, h);
    const tree2 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entries2), isMobile: false, chatPrefs }, h);

    const groups1 = collectElements(tree1, ToolGroupCard);
    const groups2 = collectElements(tree2, ToolGroupCard);
    expect(groups1).toHaveLength(3);
    expect(groups2).toHaveLength(4);
    for (let i = 0; i < 3; i += 1) {
      expect(memoSkipsRerender(ToolGroupCard, groups1[i]!.props as Record<string, unknown>, groups2[i]!.props as Record<string, unknown>)).toBe(true);
    }

    const actions1 = collectElements(tree1, MessageActionRow);
    const actions2 = collectElements(tree2, MessageActionRow);
    expect(actions1).toHaveLength(6);
    expect(actions2).toHaveLength(8);
    for (let i = 0; i < 6; i += 1) {
      expect(memoSkipsRerender(MessageActionRow, actions1[i]!.props as Record<string, unknown>, actions2[i]!.props as Record<string, unknown>)).toBe(true);
    }
    const userRowProps = actions2[0]!.props as { entryId: string; content: string; onRetryEntry?: (id: string, text: string) => void; onSwitchBranch?: (leaf: string) => void };
    const asstRowProps = actions2[1]!.props as { entryId: string; content: string; onRetryEntry?: (id: string, text: string) => void; branchSiblingInfo?: unknown };
    expect(asstRowProps.branchSiblingInfo).not.toBeNull();
    userRowProps.onRetryEntry?.(userRowProps.entryId, userRowProps.content);
    expect(editUserEntryAndRerun).toHaveBeenCalledWith('u1', 'Prompt 1');
    asstRowProps.onRetryEntry?.(asstRowProps.entryId, asstRowProps.content);
    expect(regenerateFromEntry).toHaveBeenCalledWith('a1');
    userRowProps.onSwitchBranch?.('a1_alt');
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('s-1', 'a1_alt');

    const hFallback = createHarness();
    const fb1 = collectElements(renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entries1, false), isMobile: false, chatPrefs }, hFallback), MessageActionRow);
    const fb2 = collectElements(renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entries2, false), isMobile: false, chatPrefs }, hFallback), MessageActionRow);
    expect((fb1[1]!.props as { onRetry?: unknown }).onRetry).toBeUndefined();
    expect(typeof (fb1[5]!.props as { onRetry?: unknown }).onRetry).toBe('function');
    expect(memoSkipsRerender(MessageActionRow, fb1[1]!.props as Record<string, unknown>, fb2[1]!.props as Record<string, unknown>)).toBe(true);
    expect(memoSkipsRerender(MessageActionRow, fb1[3]!.props as Record<string, unknown>, fb2[3]!.props as Record<string, unknown>)).toBe(true);
    expect((fb2[5]!.props as { onRetry?: unknown }).onRetry).toBeUndefined();
    ((fb2[7]!.props as { onRetry?: () => void }).onRetry)?.();
    expect(retryLastTurn).toHaveBeenCalledTimes(1);
  });

  it('reuses unchanged tool_group blocks and refreshes expanded NativeToolRowBody when tool output or diff updates', () => {
    const base: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'turn 1' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed' },
      { id: 'a1', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'assistant', harnessMode: 'auto', content: 'done 1' },
      { id: 'u2', parentId: 'a1', timestamp: '2026-12-09T00:00:03Z', kind: 'user', harnessMode: 'auto', content: 'turn 2' },
      { id: 'tc2', parentId: 'u2', timestamp: '2026-12-09T00:00:04Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'edit_file', toolStatus: 'running', content: 'pending output' },
    ];
    const b1 = buildTimelineBlocks(base, false, true);
    const updatedPatch = '--- a/src/out.ts\n+++ b/src/out.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;';
    const b2 = buildTimelineBlocks(
      [...base, {
        id: 'tr2', parentId: 'tc2', timestamp: '2026-12-09T00:00:05Z', kind: 'tool_result', harnessMode: 'auto',
        toolName: 'edit_file', toolStatus: 'completed', content: 'updated output', diffStat: { additions: 1, deletions: 0, patch: updatedPatch },
      }],
      false, true, b1,
    );
    const g1 = b1.filter((b): b is Extract<typeof b, { kind: 'tool_group' }> => b.kind === 'tool_group');
    const g2 = b2.filter((b): b is Extract<typeof b, { kind: 'tool_group' }> => b.kind === 'tool_group');
    expect(g2[0]).toBe(g1[0]);
    expect(g2[1]).not.toBe(g1[1]);
    expect(g2[1]!.items[0]!.status).toBe('completed');
    expect(g2[1]!.items[0]!.outputText).toBe('updated output');

    // Verify expanded NativeToolRow refreshes its rendered body & diff when tool output changes
    const hGroup = createHarness();
    const hRow = createHarness();
    const hBody = createHarness();
    const groupTree1 = renderWithHarness(ToolGroupCard, { items: g1[1]!.items, onQuote: vi.fn() }, hGroup) as ReactElement<{ renderTool: (item: MergedToolItem) => ReactElement }>;
    const rowEl1 = groupTree1.props.renderTool(g1[1]!.items[0]!);
    const closedRowTree = renderWithHarness(rowEl1.type, rowEl1.props, hRow);
    // Closed row keeps body lazy-unmounted
    expect(collectElements(closedRowTree, 'div').some((d) => (d.props as { className?: string }).className?.includes('osmat-disclosure-body'))).toBe(false);
    // Open the row -> body mounts with initial output
    const headBtn = collectElements(closedRowTree, 'button').find((b) => (b.props as { className?: string }).className === 'ah-tool-head');
    (headBtn!.props as { onClick: () => void }).onClick();
    const openRowTree1 = renderWithHarness(rowEl1.type, rowEl1.props, hRow);
    const bodyEl1 = collectElements(openRowTree1, 'div')
      .find((d) => (d.props as { className?: string }).className === 'osmat-disclosure-inner')!
      .props.children as ReactElement<{ item: MergedToolItem; diffs?: unknown[] }>;
    expect(bodyEl1.props.item.outputText).toBe('pending output');
    expect(bodyEl1.props.diffs).toBeUndefined();
    const bodyTree1 = renderWithHarness(bodyEl1.type, bodyEl1.props, hBody);
    expect(collectElements(bodyTree1, UnifiedDiffViewer)).toHaveLength(0);

    // Tool output + diffStat updates -> row & body refresh with new diff viewer
    const groupTree2 = renderWithHarness(ToolGroupCard, { items: g2[1]!.items, onQuote: vi.fn() }, hGroup) as ReactElement<{ renderTool: (item: MergedToolItem) => ReactElement }>;
    const rowEl2 = groupTree2.props.renderTool(g2[1]!.items[0]!);
    expect(memoSkipsRerender(rowEl1.type, rowEl1.props as Record<string, unknown>, rowEl2.props as Record<string, unknown>)).toBe(false);
    const openRowTree2 = renderWithHarness(rowEl2.type, rowEl2.props, hRow);
    const bodyEl2 = collectElements(openRowTree2, 'div')
      .find((d) => (d.props as { className?: string }).className === 'osmat-disclosure-inner')!
      .props.children as ReactElement<{ item: MergedToolItem; diffs?: { patch?: string }[] }>;
    expect(bodyEl2.props.item.outputText).toBe('updated output');
    expect(bodyEl2.props.diffs?.[0]?.patch).toBe(updatedPatch);
    const bodyTree2 = renderWithHarness(bodyEl2.type, bodyEl2.props, hBody);
    expect(collectElements(bodyTree2, UnifiedDiffViewer)).toHaveLength(1);
    unmountHarness(hBody);
    unmountHarness(hRow);
  });

  it('reuses createCopyFeedbackController for consecutive copy debounce and unmount cleanup in MessageActionRow, UnifiedDiffViewer, and NativeToolRowBody', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const prevNav = (globalThis as Record<string, unknown>).navigator;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });

    try {
      const verifyCopyLifecycle = async (
        component: unknown,
        props: Record<string, unknown>,
        findCopyBtn: (tree: ReactNode) => ReactElement | undefined,
        copiedStateIdx: number,
      ) => {
        setTimeoutSpy.mockClear();
        clearTimeoutSpy.mockClear();
        const h = createHarness();
        const tree = renderWithHarness(component, props, h);
        const btn = findCopyBtn(tree);
        expect(btn).toBeDefined();
        const onClick = (btn!.props as { onClick: () => unknown }).onClick;

        // First copy schedules 1500ms reset
        onClick();
        await Promise.resolve();
        await Promise.resolve();
        expect(h.states[copiedStateIdx]).toBe(true);
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
        const firstId = setTimeoutSpy.mock.results[0]!.value;

        // Consecutive copy at 1000ms clears previous timer and extends reset window by another 1500ms
        vi.advanceTimersByTime(1000);
        expect(h.states[copiedStateIdx]).toBe(true);
        onClick();
        await Promise.resolve();
        await Promise.resolve();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(firstId);
        expect(setTimeoutSpy).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(1000);
        expect(h.states[copiedStateIdx]).toBe(true);
        vi.advanceTimersByTime(500);
        expect(h.states[copiedStateIdx]).toBe(false);

        // Unmount clears active copy timer and suppresses post-unmount state updates
        onClick();
        await Promise.resolve();
        await Promise.resolve();
        expect(h.states[copiedStateIdx]).toBe(true);
        const thirdId = setTimeoutSpy.mock.results[2]!.value;
        const updatesBeforeUnmount = h.stateUpdates;
        unmountHarness(h);
        expect(clearTimeoutSpy).toHaveBeenCalledWith(thirdId);
        vi.advanceTimersByTime(2000);
        expect(h.stateUpdates).toBe(updatesBeforeUnmount);
      };

      await verifyCopyLifecycle(
        MessageActionRow,
        { content: 'copy me', quoteLabel: 'Assistant', entryId: 'e1' },
        (tree) => collectElements(tree, 'button').find((b) => typeof (b.props as { onClick?: unknown }).onClick === 'function'),
        0,
      );

      await verifyCopyLifecycle(
        UnifiedDiffViewer,
        { lines: [{ kind: 'add', text: '+line', newLine: 1 }], patch: '+line', showCopy: true },
        (tree) => collectElements(tree, 'button').find((b) => (b.props as { className?: string }).className === 'ah-mini-copy-btn'),
        1,
      );

      // Expand NativeToolRow to mount NativeToolRowBody and verify its copy controller lifecycle
      const hGroup = createHarness();
      const groupTree = renderWithHarness(
        ToolGroupCard,
        { items: [{ id: 't1', toolName: 'read_file', category: 'read', argSummary: 'a.ts', outputText: 'hello', status: 'completed' }], onQuote: vi.fn() },
        hGroup,
      ) as ReactElement<{ renderTool: (item: unknown) => ReactElement; tools: unknown[] }>;
      const rowEl = groupTree.props.renderTool(groupTree.props.tools[0]);
      const hRow = createHarness();
      const closedRow = renderWithHarness(rowEl.type, rowEl.props, hRow);
      (collectElements(closedRow, 'button').find((b) => (b.props as { className?: string }).className === 'ah-tool-head')!.props as { onClick: () => void }).onClick();
      const openRow = renderWithHarness(rowEl.type, rowEl.props, hRow);
      const bodyEl = collectElements(openRow, 'div')
        .find((d) => (d.props as { className?: string }).className === 'osmat-disclosure-inner')!
        .props.children as ReactElement<Record<string, unknown>>;

      await verifyCopyLifecycle(
        bodyEl.type,
        bodyEl.props,
        (tree) => collectElements(tree, 'button').find((b) => (b.props as { className?: string }).className === 'remote-card-mini-copy'),
        0,
      );
      unmountHarness(hRow);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
  });

  it('caches extractAllToolDiffs per immutable tool reference across repeated ToolActivityPanel appends', () => {
    const samplePatch = [
      '--- a/src/cache-target.ts',
      '+++ b/src/cache-target.ts',
      '@@ -1,2 +1,3 @@',
      ' export const a = 1;',
      '-export const b = 2;',
      '+export const b = 3;',
      '+export const c = 4;',
    ].join('\n');

    let diffStatReads = 0;
    const diffItem: MergedToolItem = {
      id: 't-diff-1',
      toolName: 'edit_file',
      category: 'edit',
      argSummary: 'src/cache-target.ts',
      outputText: 'Updated',
      status: 'completed',
      get diffStat() {
        diffStatReads += 1;
        return { additions: 2, deletions: 1, patch: samplePatch };
      },
    };

    let cmdOutputReads = 0;
    const cmdItem: DiffableToolItem & { id: string; toolName: string; category: 'command'; argSummary: string; status: 'completed' } = {
      id: 't-cmd-1',
      toolName: 'exec_shell',
      category: 'command',
      argSummary: 'npm test',
      status: 'completed',
      get outputText() {
        cmdOutputReads += 1;
        return 'all tests passed';
      },
    };

    const first = extractAllToolDiffs(diffItem);
    const readsAfterFirstDiff = diffStatReads;
    const second = extractAllToolDiffs(diffItem);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(diffStatReads).toBe(readsAfterFirstDiff);

    expect(extractAllToolDiffs(cmdItem)).toBeNull();
    const readsAfterFirstCmd = cmdOutputReads;
    expect(extractAllToolDiffs(cmdItem)).toBeNull();
    expect(cmdOutputReads).toBe(readsAfterFirstCmd);

    // Repeated ToolActivityPanel renders appending new tools must not re-parse earlier cached items
    const renderNative = (items: MergedToolItem[]) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(ToolGroupCard, { items, defaultExpanded: true, onQuote: () => {} }),
        ),
      );

    renderNative([diffItem, cmdItem as MergedToolItem]);
    renderNative([
      diffItem,
      cmdItem as MergedToolItem,
      { id: 't-cmd-2', toolName: 'exec_shell', category: 'command', argSummary: 'ls', outputText: 'ok', status: 'completed' },
    ]);
    expect(diffStatReads).toBe(readsAfterFirstDiff);

    // A fresh object reference with updated patch re-parses cleanly
    const updatedItem: MergedToolItem = {
      ...diffItem,
      diffStat: {
        additions: 1,
        deletions: 0,
        patch: '--- a/src/cache-target.ts\n+++ b/src/cache-target.ts\n@@ -1,1 +1,2 @@\n export const a = 1;\n+export const d = 5;',
      },
    };
    const updated = extractAllToolDiffs(updatedItem);
    expect(updated).not.toBe(first);
    expect(updated?.diffs[0]?.added).toBe(1);
    expect(updated?.diffs[0]?.removed).toBe(0);
  });

  it('keeps Changed files tab badge visible while lazy-unmounting .ah-diff-file-list and closed native .ah-tool-body', () => {
    const patch = [
      '--- a/src/lazy-demo.ts',
      '+++ b/src/lazy-demo.ts',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 20;',
      '+const z = 30;',
    ].join('\n');

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const nativeHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(ToolGroupCard, {
            defaultExpanded: true,
            onQuote: () => {},
            items: [
              {
                id: 'n-edit-1',
                toolName: 'edit_file',
                category: 'edit',
                argSummary: 'src/lazy-demo.ts',
                rawInput: { path: 'src/lazy-demo.ts', old_string: 'const y = 2;', new_string: 'const y = 20;' },
                outputText: 'ok',
                status: 'completed',
                diffStat: { additions: 2, deletions: 1, patch },
              },
              {
                id: 'n-cmd-1',
                toolName: 'exec_shell',
                category: 'command',
                argSummary: 'npm run test',
                rawInput: { command: 'npm run test', cwd: '/repo' },
                outputText: 'PASS',
                status: 'completed',
              },
            ],
          }),
        ),
      );

      // Changed files tab count and +N/-M badges remain visible on Steps tab
      expect(nativeHtml).toContain('Changed files (1)');
      expect(nativeHtml).toContain('+2');
      expect(nativeHtml).toContain('-1');
      expect(nativeHtml).toContain('lazy-demo.ts');
      expect(nativeHtml).toContain('data-message-id="tool:n-edit-1"');
      expect(nativeHtml).toContain('aria-expanded="false"');
      // Hidden diff tabpanel and closed row bodies stay unmounted
      expect(nativeHtml).not.toContain('ah-diff-file-list');
      expect(nativeHtml).not.toContain('ah-diff-viewer-wrap');
      expect(nativeHtml).not.toContain('ah-tool-body');
      expect(nativeHtml).not.toContain('remote-card-mini-copy');
      // Closed native rows defer JSON.stringify formatting
      expect(stringifySpy).not.toHaveBeenCalled();

      // Remote AgentHubActivityGroup also keeps Changed files badge while unmounting .ah-diff-file-list on Steps tab
      const remoteHtml = renderToStaticMarkup(
        createElement(AgentHubActivityGroup, {
          isEn: true,
          defaultExpanded: true,
          entries: [
            {
              type: 'tool',
              item: {
                id: 'r-edit-1',
                kind: 'tool',
                title: 'edit_file: src/lazy-demo.ts',
                text: '',
                diff: patch,
                status: 'completed',
              },
            },
          ],
        }),
      );
      expect(remoteHtml).toContain('Changed files (1)');
      expect(remoteHtml).toContain('+2');
      expect(remoteHtml).toContain('-1');
      expect(remoteHtml).not.toContain('ah-diff-file-list');
      expect(remoteHtml).not.toContain('ah-diff-viewer-wrap');
      expect(remoteHtml).not.toContain('ah-tool-body');
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('bypasses syntax highlighting and cache eviction while FencedCodeBlock streams, preserving copy, wrap, findQuery, and diff', async () => {
    const renderCode = (code: string, isStreaming: boolean, lang = 'ts', findQuery = '') =>
      renderToStaticMarkup(createElement(FencedCodeBlock, { lang, code, isStreaming, findQuery }));
    harnessBox.highlightCalls = 0;
    const settledCode = 'export const settledToken = 42;';
    expect(renderCode(settledCode, false)).toContain('md-tok-keyword');
    let streamed = '';
    let streamingHtml = '';
    for (let i = 0; i < 135; i += 1) {
      streamed += `${i ? '\n' : ''}const line_${i} = ${i};`;
      streamingHtml = renderCode(streamed, true);
    }
    expect(harnessBox.highlightCalls).toBe(1);
    expect(streamingHtml).not.toContain('md-tok-');
    expect(streamingHtml).toContain('const line_134 = 134;');
    expect(renderCode(settledCode, false)).toContain('md-tok-keyword');
    expect(harnessBox.highlightCalls).toBe(1);
    expect(renderCode(streamed, false)).toContain('md-tok-keyword');
    expect(renderToStaticMarkup(createElement(MarkdownBlockItem, { block: '```ts\nconst closed = 1;\n```', findQuery: '', blockKey: 'cf', isStreaming: true }))).toContain('md-tok-keyword');
    expect(renderCode('const needle = 1;', true, 'ts', 'needle')).toContain('<mark class="chat-find-mark">needle</mark>');
    expect(renderCode('-old\n+new', true, 'diff')).toContain('md-diff-line add');
    expect(harnessBox.highlightCalls).toBe(3);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('window', { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
    const props = { lang: 'ts', code: 'const copyMe = true;', isStreaming: true, findQuery: '' };
    const h = createHarness();
    try {
      (collectElements(renderWithHarness(FencedCodeBlock, props, h), 'button')[0]!.props as { onClick: () => void }).onClick();
      const btns = collectElements(renderWithHarness(FencedCodeBlock, props, h), 'button');
      expect((btns[0]!.props as { 'aria-pressed'?: boolean })['aria-pressed']).toBe(true);
      (btns[1]!.props as { onClick: () => void }).onClick();
      await Promise.resolve().then(() => {});
      expect(writeText).toHaveBeenCalledWith(props.code);
    } finally {
      unmountHarness(h);
      vi.unstubAllGlobals();
    }
  });
});
