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
  };
});

import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';
import { mergeTranscriptEvents } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import {
  createTimerBag,
  getComposerText,
  getStreamingDeltaSnapshot,
  setComposerTextValue,
  setStreamingDeltaSnapshot,
  subscribeComposerText,
  subscribeStreamingDelta,
} from '../src/state/ephemeralStores';
import {
  flushPendingScrollPersistence,
  readScrollPosition,
  saveScrollPosition,
  yieldToMain,
} from '../src/utils/experienceContinuity';
import { renderInlineMarkdown } from '../src/components/MarkdownCodeAndBlocks';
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
    // Verify stable callbacks invoke the right store methods
    const userRowProps = actions2[0]!.props as { entryId: string; content: string; onRetryEntry?: (id: string, text: string) => void; onSwitchBranch?: (leaf: string) => void };
    const asstRowProps = actions2[1]!.props as { entryId: string; content: string; onRetryEntry?: (id: string, text: string) => void; branchSiblingInfo?: unknown };
    expect(asstRowProps.branchSiblingInfo).not.toBeNull();
    userRowProps.onRetryEntry?.(userRowProps.entryId, userRowProps.content);
    expect(editUserEntryAndRerun).toHaveBeenCalledWith('u1', 'Prompt 1');
    asstRowProps.onRetryEntry?.(asstRowProps.entryId, asstRowProps.content);
    expect(regenerateFromEntry).toHaveBeenCalledWith('a1');
    userRowProps.onSwitchBranch?.('a1_alt');
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('s-1', 'a1_alt');

    // Fallback when regenerateFromEntry is absent: only latest assistant gets onRetry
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

  it('clears copy reset timers on repeat clicks and unmount in ToolGroupCard, MessageActionRow, and UnifiedDiffViewer', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.fn((fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms) as unknown as number);
    const clearTimeoutSpy = vi.fn((id: number) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>));
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevNav = (globalThis as Record<string, unknown>).navigator;
    (globalThis as Record<string, unknown>).window = { setTimeout: setTimeoutSpy, clearTimeout: clearTimeoutSpy };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    });

    try {
      const verifyCopyCleanup = async (
        component: unknown,
        props: Record<string, unknown>,
        findCopyBtn: (tree: ReactNode) => ReactElement | undefined,
      ) => {
        setTimeoutSpy.mockClear();
        clearTimeoutSpy.mockClear();
        const h = createHarness();
        const tree = renderWithHarness(component, props, h);
        const btn = findCopyBtn(tree);
        expect(btn).toBeDefined();
        const onClick = (btn!.props as { onClick: () => unknown }).onClick;

        await onClick();
        await Promise.resolve();
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
        const firstId = setTimeoutSpy.mock.results[0]!.value;

        await onClick();
        await Promise.resolve();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(firstId);
        expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
        const secondId = setTimeoutSpy.mock.results[1]!.value;

        const updatesBeforeUnmount = h.stateUpdates;
        unmountHarness(h);
        expect(clearTimeoutSpy).toHaveBeenCalledWith(secondId);
        vi.advanceTimersByTime(2000);
        expect(h.stateUpdates).toBe(updatesBeforeUnmount);
      };

      await verifyCopyCleanup(
        MessageActionRow,
        { content: 'copy me', quoteLabel: 'Assistant', entryId: 'e1' },
        (tree) => collectElements(tree, 'button').find((b) => typeof (b.props as { onClick?: unknown }).onClick === 'function'),
      );

      await verifyCopyCleanup(
        UnifiedDiffViewer,
        { lines: [{ kind: 'add', text: '+line', newLine: 1 }], patch: '+line', showCopy: true },
        (tree) => collectElements(tree, 'button').find((b) => (b.props as { className?: string }).className === 'ah-mini-copy-btn'),
      );

      await verifyCopyCleanup(
        ToolGroupCard,
        {
          items: [{ id: 't1', toolName: 'read_file', category: 'read', argSummary: 'a.ts', outputText: 'hello', status: 'completed' }],
          onQuote: vi.fn(),
        },
        (tree) => {
          const group = tree as ReactElement<{ renderTool: (item: unknown) => ReactNode; tools: unknown[] }>;
          const toolTree = group.props.renderTool(group.props.tools[0]);
          return collectElements(toolTree, 'button').find((b) => (b.props as { className?: string }).className === 'remote-card-mini-copy');
        },
      );
    } finally {
      (globalThis as Record<string, unknown>).window = prevWin;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
  });
});
