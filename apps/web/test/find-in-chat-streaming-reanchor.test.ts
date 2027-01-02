/**
 * Behavioral tests for Find-in-Chat streaming stability, reveal gating, incremental caching,
 * coalesced streaming refreshes, and Remote/Native dual-track parity
 * (`find-in-chat-streaming-reanchor.test.ts`).
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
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
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useLayoutEffect(create, deps);
      activeHarness.pendingEffects.push({ index: activeHarness.cursor++, create, deps });
    },
  };
});

import { useActiveFindMark, type TimelineFindBarProps } from '../src/components/TimelineFindBar';
import {
  TimelineFindController,
  type TimelineFindActiveState,
  type TimelineFindControllerProps,
} from '../src/components/TimelineFindController';
import { buildTimelineBlocks, type TimelineBlock } from '../src/components/TimelineToolGroupCard';
import { buildTurnRenderBlocks, type TurnRenderBlock } from '../src/lib/agenthubTurnBlocks';
import {
  buildRemoteTimelineFindIndex,
  scanRemoteTurnMatches,
  useRemoteTimelineFind,
} from '../src/lib/remoteChatFind';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import {
  buildTimelineFindIndex,
  scanTimelineBlockMatches,
  type TimelineFindMatch,
} from '../src/utils/timelineFindIndex';
import {
  FIND_STREAM_REFRESH_COALESCE_MS,
  IncrementalFindIndexCache,
} from '../src/utils/timelineFindIncremental';

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, render: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  const result = render();
  const pending = h.pendingEffects;
  h.pendingEffects = [];
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  }
  activeHarness = null;
  return result;
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    eff?.cleanup?.();
  }
  h.effects = [];
}

interface FakeMark {
  tagName: string;
  isConnected: boolean;
  parentElement: FakeDetails | null;
  classList: {
    set: Set<string>;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    contains: (cls: string) => boolean;
  };
  closest: (sel: string) => null;
  getBoundingClientRect: () => { top: number; height: number; width: number };
}

interface FakeDetails {
  tagName: 'DETAILS';
  open: boolean;
  parentElement: FakeRoot | null;
}

interface FakeRoot {
  tagName: 'DIV';
  parentElement: null;
  querySelectorCalls: number;
  setContainerMarks: (entryId: string, marks: FakeMark[]) => void;
  querySelector: (selector: string) => {
    querySelectorAll: (sel: string) => FakeMark[];
    querySelector: (sel: string) => null;
  } | null;
}

function makeFakeMark(parent: FakeDetails | null, top = 260): FakeMark {
  const set = new Set<string>(['chat-find-mark']);
  return {
    tagName: 'MARK',
    isConnected: true,
    parentElement: parent,
    classList: {
      set,
      add: (cls: string) => { set.add(cls); },
      remove: (cls: string) => { set.delete(cls); },
      contains: (cls: string) => set.has(cls),
    },
    closest: () => null,
    getBoundingClientRect: () => ({ top, height: 18, width: 64 }),
  };
}

function makeFakeDom(initialEntries: Record<string, FakeMark[]>) {
  const containers = new Map<string, FakeMark[]>(Object.entries(initialEntries));
  const root: FakeRoot = {
    tagName: 'DIV',
    parentElement: null,
    querySelectorCalls: 0,
    setContainerMarks(entryId: string, marks: FakeMark[]) {
      containers.set(entryId, marks);
    },
    querySelector(selector: string) {
      root.querySelectorCalls += 1;
      const match = /data-message-id="([^"]+)"/.exec(selector);
      if (!match) return null;
      const key = match[1]!.replace(/\\/g, '');
      const marks = containers.get(key);
      if (!marks) return null;
      return {
        querySelectorAll: () => marks,
        querySelector: () => null,
      };
    },
  };
  const host = {
    scrollTop: 0,
    scrollHeight: 12000,
    clientHeight: 900,
    getBoundingClientRect: () => ({ top: 0, height: 900, width: 1200 }),
  };
  return { root, host };
}

function makeRemoteTurn(id: string, userText: string, assistantText: string): { key: string; blocks: TurnRenderBlock[] } {
  const items: MergedRemoteTranscriptItem[] = [
    { id: `${id}-u`, kind: 'user', text: userText },
    { id: `${id}-a`, kind: 'assistant', text: assistantText },
  ];
  return {
    key: id,
    blocks: buildTurnRenderBlocks(items, { mergeAdjacentTools: true, showReasoning: true, showToolActivity: true }),
  };
}

function makeNativeEntries(count: number, needleIndexes: number[]): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  let prevId: string | null = null;
  for (let i = 0; i < count; i += 1) {
    const id = `a-${i}`;
    const hasNeedle = needleIndexes.includes(i);
    entries.push({
      id,
      parentId: prevId,
      timestamp: `2026-12-26T00:00:${String(i).padStart(2, '0')}Z`,
      kind: 'assistant',
      harnessMode: 'auto',
      content: hasNeedle ? `Turn ${i} contains STREAM_NEEDLE token.` : `Turn ${i} regular content.`,
    });
    prevId = id;
  }
  return entries;
}

describe('Find-in-Chat streaming re-anchor gating & incremental cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
  });

  it('useActiveFindMark skips reveal/scroll/DOM queries on passive updates and re-applies .is-active on remount without opening <details>', () => {
    const details: FakeDetails = { tagName: 'DETAILS', open: false, parentElement: null };
    const mark1 = makeFakeMark(details, 320);
    const { root, host } = makeFakeDom({ 'entry-1': [mark1] });
    details.parentElement = root;

    const keepAnchorPosition = vi.fn();
    const notifyStreamingFrame = vi.fn();
    const jumpToMessage = vi.fn(() => true);
    const timelineRef = { current: root as unknown as HTMLDivElement };
    const getScrollContainer = () => host as unknown as HTMLElement;

    const baseMatch: TimelineFindMatch = {
      blockId: 'b1',
      blockIndex: 1,
      blockKind: 'entry',
      entryId: 'entry-1',
      inThinking: false,
      occurrenceIndex: 0,
      localOccurrenceIndex: 0,
    };

    const h = createHarness();

    // 1. Explicit reveal (revealToken = 1): opens <details>, adds .is-active, scrolls host.
    renderWithHarness(h, () => {
      useActiveFindMark({
        timelineRef,
        activeFindMatch: { ...baseMatch },
        findQuery: 'NEEDLE',
        hiddenEarlierCount: 0,
        revealToken: 1,
        getScrollContainer,
        jumpToMessage,
        keepAnchorPosition,
        notifyStreamingFrame,
      });
    });

    expect(details.open).toBe(true);
    expect(mark1.classList.contains('is-active')).toBe(true);
    expect(keepAnchorPosition).toHaveBeenCalledTimes(1);
    expect(notifyStreamingFrame).toHaveBeenCalledTimes(1);

    // 2. User collapses <details> and scrolls far down to read live output.
    details.open = false;
    host.scrollTop = 7521;
    const queriesAfterReveal = root.querySelectorCalls;

    // 3. Passive streaming update: new activeFindMatch object reference, same stable key, unchanged revealToken = 1.
    renderWithHarness(h, () => {
      useActiveFindMark({
        timelineRef,
        activeFindMatch: { ...baseMatch, occurrenceIndex: 0 },
        findQuery: 'NEEDLE',
        hiddenEarlierCount: 0,
        revealToken: 1,
        getScrollContainer,
        jumpToMessage,
        keepAnchorPosition,
        notifyStreamingFrame,
      });
    });

    expect(host.scrollTop).toBe(7521);
    expect(details.open).toBe(false);
    expect(root.querySelectorCalls).toBe(queriesAfterReveal);
    expect(keepAnchorPosition).toHaveBeenCalledTimes(1);
    expect(notifyStreamingFrame).toHaveBeenCalledTimes(1);
    expect(mark1.classList.contains('is-active')).toBe(true);

    // 4. Mark remounts (old node disconnected) during passive update: re-applies .is-active without scrolling or opening <details>.
    mark1.isConnected = false;
    const remountedMark = makeFakeMark(details, 320);
    root.setContainerMarks('entry-1', [remountedMark]);

    renderWithHarness(h, () => {
      useActiveFindMark({
        timelineRef,
        activeFindMatch: { ...baseMatch },
        findQuery: 'NEEDLE',
        hiddenEarlierCount: 0,
        revealToken: 1,
        getScrollContainer,
        jumpToMessage,
        keepAnchorPosition,
        notifyStreamingFrame,
      });
    });

    expect(remountedMark.classList.contains('is-active')).toBe(true);
    expect(details.open).toBe(false);
    expect(host.scrollTop).toBe(7521);
    expect(keepAnchorPosition).toHaveBeenCalledTimes(1);

    // 5. Explicit navigation (revealToken advances to 2): opens <details> and scrolls again.
    renderWithHarness(h, () => {
      useActiveFindMark({
        timelineRef,
        activeFindMatch: { ...baseMatch },
        findQuery: 'NEEDLE',
        hiddenEarlierCount: 0,
        revealToken: 2,
        getScrollContainer,
        jumpToMessage,
        keepAnchorPosition,
        notifyStreamingFrame,
      });
    });

    expect(details.open).toBe(true);
    expect(host.scrollTop).not.toBe(7521);
    expect(keepAnchorPosition).toHaveBeenCalledTimes(2);
    unmountHarness(h);
  });

  it('IncrementalFindIndexCache skips unchanged Remote turns and Native blocks and matches full scans 1:1', () => {
    // Remote per-turn cache
    const remoteCache = new IncrementalFindIndexCache<ReadonlyArray<TurnRenderBlock>>();
    const initialTurns = Array.from({ length: 12 }, (_, i) =>
      makeRemoteTurn(`t-${i}`, `Question ${i}`, i % 4 === 0 ? `Answer ${i} STREAM_NEEDLE` : `Answer ${i}`),
    );
    const remoteScanSpy = vi.fn((turn: { blocks: ReadonlyArray<TurnRenderBlock> }, q: string) =>
      scanRemoteTurnMatches(turn.blocks, q, { showReasoning: true, showToolActivity: true }),
    );

    const r1 = remoteCache.build(initialTurns, 'STREAM_NEEDLE', '11', (t) => t.blocks, remoteScanSpy);
    expect(remoteScanSpy).toHaveBeenCalledTimes(12);
    expect(r1).toEqual(buildRemoteTimelineFindIndex(initialTurns, 'STREAM_NEEDLE', { showReasoning: true, showToolActivity: true }));

    // Stream 5 updates to the tail turn only, preserving historical turn.blocks references
    let currentTurns = initialTurns;
    for (let step = 1; step <= 5; step += 1) {
      const updatedTail = makeRemoteTurn('t-11', 'Question 11', `Streaming chunk ${step} STREAM_NEEDLE`);
      currentTurns = [...initialTurns.slice(0, 11), updatedTail];
      const next = remoteCache.build(currentTurns, 'STREAM_NEEDLE', '11', (t) => t.blocks, remoteScanSpy);
      expect(next).toEqual(buildRemoteTimelineFindIndex(currentTurns, 'STREAM_NEEDLE', { showReasoning: true, showToolActivity: true }));
    }
    // 12 initial + 5 tail-only scans (0 historical rescans)
    expect(remoteScanSpy).toHaveBeenCalledTimes(17);

    // Native per-block cache
    const nativeCache = new IncrementalFindIndexCache<object>();
    const baseEntries = makeNativeEntries(10, [1, 5]);
    const blocks1 = buildTimelineBlocks(baseEntries, false, true);
    const nativeScanSpy = vi.fn((block: TimelineBlock, q: string) => scanTimelineBlockMatches(block, q, true));
    const getNativeKey = (block: TimelineBlock) => (block.kind === 'entry' ? block.entry : block);
    const getNativeVariant = (block: TimelineBlock) => (block.kind === 'entry' ? Boolean(block.omitThinking) : undefined);

    const n1 = nativeCache.build(blocks1, 'STREAM_NEEDLE', '1', getNativeKey, nativeScanSpy, getNativeVariant);
    expect(nativeScanSpy).toHaveBeenCalledTimes(blocks1.length);
    expect(n1).toEqual(buildTimelineFindIndex(blocks1, 'STREAM_NEEDLE', true));

    const appendedEntries: SessionTreeEntry[] = [
      ...baseEntries,
      {
        id: 'a-10',
        parentId: 'a-9',
        timestamp: '2026-12-26T00:00:10Z',
        kind: 'assistant',
        harnessMode: 'auto',
        content: 'New tail STREAM_NEEDLE',
      },
    ];
    const blocks2 = buildTimelineBlocks(appendedEntries, false, true, blocks1);
    const n2 = nativeCache.build(blocks2, 'STREAM_NEEDLE', '1', getNativeKey, nativeScanSpy, getNativeVariant);
    expect(nativeScanSpy).toHaveBeenCalledTimes(blocks1.length + 1);
    expect(n2).toEqual(buildTimelineFindIndex(blocks2, 'STREAM_NEEDLE', true));
  });

  it('Remote useRemoteTimelineFind prevents scroll yank/history expansion on streaming, coalesces bursts, flushes on step, and anchors active match', () => {
    const details: FakeDetails = { tagName: 'DETAILS', open: false, parentElement: null };
    const mark0 = makeFakeMark(details, 180);
    const markTail = makeFakeMark(null, 4200);
    const { root, host } = makeFakeDom({
      't-0-a': [mark0],
      't-2-a': [markTail],
    });
    details.parentElement = root;

    const keepHistoryPosition = vi.fn();
    const keepAnchorPosition = vi.fn();
    const notifyStreamingFrame = vi.fn();
    const jumpToMessage = vi.fn(() => true);
    const setWindowLimit = vi.fn();

    const turn0 = makeRemoteTurn('t-0', 'Q0', 'First STREAM_NEEDLE hit');
    const turn1 = makeRemoteTurn('t-1', 'Q1', 'Middle STREAM_NEEDLE hit');
    const turn2 = makeRemoteTurn('t-2', 'Q2', 'Tail output');

    const h = createHarness();
    let turns = [turn0, turn1, turn2];
    let hiddenEarlierCount = 0;
    let sessionScopeKey = 'remote:r1:s1';

    const renderRemote = () =>
      renderWithHarness(h, () =>
        useRemoteTimelineFind({
          turns,
          findInChatOpen: true,
          findInChatQuery: 'STREAM_NEEDLE',
          showReasoning: true,
          showToolActivity: true,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Close',
          sessionScopeKey,
          hiddenEarlierCount,
          stageInnerRef: { current: root as unknown as HTMLDivElement },
          getScrollHost: () => host as unknown as HTMLElement,
          viewportStage: {
            jumpToMessage,
            keepAnchorPosition,
            keepHistoryPosition,
            notifyStreamingFrame,
          },
          setWindowLimit,
        }),
      );

    // Initial render reveals match 0 (turn0)
    let res = renderRemote();
    expect(res.findIndex.totalCount).toBe(2);
    expect(details.open).toBe(true);

    // User collapses details and scrolls to bottom
    details.open = false;
    host.scrollTop = 7385;

    // Rapid streaming burst in tail turn2 (adds a 3rd match) + hiddenEarlierCount shifts past block 0
    hiddenEarlierCount = 1;
    turns = [turn0, turn1, makeRemoteTurn('t-2', 'Q2', 'Tail output chunk 1')];
    res = renderRemote();
    turns = [turn0, turn1, makeRemoteTurn('t-2', 'Q2', 'Tail output chunk 2 STREAM_NEEDLE')];
    res = renderRemote();

    // Still coalesced (< 180ms): count hasn't jumped yet, 0px scroll drift, details stays closed, no history expansion
    expect(res.findIndex.totalCount).toBe(2);
    expect(host.scrollTop).toBe(7385);
    expect(details.open).toBe(false);
    expect(keepHistoryPosition).not.toHaveBeenCalled();
    expect(setWindowLimit).not.toHaveBeenCalled();

    // Stepping Next during pending coalesced burst flushes latest tail turn immediately!
    // Step to index 1 (turn1), then step to index 2 (new tail match in turn2)
    res.findBarProps.onStep(1);
    res = renderRemote();
    expect(res.findIndex.totalCount).toBe(3);
    expect(res.findBarProps.currentIndex).toBe(1);

    res.findBarProps.onStep(1);
    res = renderRemote();
    expect(res.findBarProps.currentIndex).toBe(2);
    expect(res.findIndex.matches[2]?.entryId).toBe('t-2-a');
    expect(host.scrollTop).not.toBe(7385);

    // Anchor test: while on turn2 (index 2), an earlier turn passively gains a match
    const turn0Updated = makeRemoteTurn('t-0', 'Q0', 'First STREAM_NEEDLE and second STREAM_NEEDLE');
    turns = [turn0Updated, turn1, turns[2]!];
    res = renderRemote();
    vi.advanceTimersByTime(FIND_STREAM_REFRESH_COALESCE_MS);
    res = renderRemote();
    expect(res.findIndex.totalCount).toBe(4);
    expect(res.findBarProps.currentIndex).toBe(3);
    expect(res.findIndex.matches[res.findBarProps.currentIndex]?.entryId).toBe('t-2-a');

    // Session switch clears find state immediately
    sessionScopeKey = 'remote:r1:s2';
    res = renderRemote();
    res = renderRemote();
    expect(res.findQuery).toBe('');
    expect(res.findIndex.totalCount).toBe(0);
    unmountHarness(h);
  });

  it('does not pull the viewport to the first match arriving after a zero-result search', () => {
    const marker = makeFakeMark(null, 150);
    const { root, host } = makeFakeDom({ 'live-a': [marker] });
    const harness = createHarness();
    const entry: TimelineFindMatch = {
      blockId: 'live', blockIndex: 0, entryId: 'live-a', blockKind: 'entry',
      inThinking: false, occurrenceIndex: 0, localOccurrenceIndex: 0,
    };
    const keepAnchorPosition = vi.fn();
    const render = (activeFindMatch: TimelineFindMatch | null, revealToken: number) =>
      renderWithHarness(harness, () => useActiveFindMark({
        timelineRef: { current: root as unknown as HTMLDivElement },
        activeFindMatch,
        findQuery: 'LIVE',
        hiddenEarlierCount: 0,
        revealToken,
        getScrollContainer: () => host as unknown as HTMLElement,
        jumpToMessage: () => true,
        keepAnchorPosition,
        notifyStreamingFrame: () => {},
      }));
    render(null, 1);
    host.scrollTop = 540;
    render(entry, 1);
    expect(host.scrollTop).toBe(540);
    expect(keepAnchorPosition).not.toHaveBeenCalled();
    render(entry, 2);
    expect(keepAnchorPosition).toHaveBeenCalledTimes(1);
    unmountHarness(harness);
  });

  it('Native TimelineFindController mirrors Remote parity: 0px scroll drift, <details> closed, gated history expansion, coalesced flush on step, and match anchoring', () => {
    const details: FakeDetails = { tagName: 'DETAILS', open: false, parentElement: null };
    const mark0 = makeFakeMark(details, 180);
    const markTail = makeFakeMark(null, 4400);
    const { root, host } = makeFakeDom({
      'a-0': [mark0],
      'a-2': [markTail],
    });
    details.parentElement = root;

    const keepAnchorPosition = vi.fn();
    const notifyStreamingFrame = vi.fn();
    const jumpToMessage = vi.fn(() => true);
    const onExpandHistoryForMatch = vi.fn();
    let latestFindState: TimelineFindActiveState | null = null;
    const onFindStateChange = vi.fn((next: TimelineFindActiveState) => {
      latestFindState = next;
    });

    const baseEntries = makeNativeEntries(3, [0, 1]);
    let visibleBlocks = buildTimelineBlocks(baseEntries, false, true);
    let optionsKey = '1:1:1';
    let hiddenEarlierCount = 0;
    let sessionId = 'native-s1';

    const h = createHarness();
    const ControllerFn = (TimelineFindController as unknown as { type: (p: TimelineFindControllerProps) => { props: TimelineFindBarProps } }).type;

    const renderNative = () =>
      renderWithHarness(h, () =>
        ControllerFn({
          visibleBlocks,
          optionsKey,
          showReasoning: true,
          storeFindQuery: 'STREAM_NEEDLE',
          sessionId,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Close',
          timelineRef: { current: root as unknown as HTMLDivElement },
          hiddenEarlierCount,
          getScrollContainer: () => host as unknown as HTMLElement,
          jumpToMessage,
          keepAnchorPosition,
          notifyStreamingFrame,
          onExpandHistoryForMatch,
          onFindStateChange,
          onClose: vi.fn(),
        }),
      );

    // Initial mount reveals match 0
    let bar = renderNative().props;
    expect(bar.totalCount).toBe(2);
    expect(details.open).toBe(true);

    // Collapse details and scroll away
    details.open = false;
    host.scrollTop = 7459;
    hiddenEarlierCount = 1;

    // Passive stream commit adds a match in block 2
    const nextEntries: SessionTreeEntry[] = [
      baseEntries[0]!,
      baseEntries[1]!,
      { ...baseEntries[2]!, content: 'Turn 2 now has STREAM_NEEDLE' },
    ];
    visibleBlocks = buildTimelineBlocks(nextEntries, false, true, visibleBlocks);
    bar = renderNative().props;

    // Coalesced: 0px scroll drift, details stays closed, history NOT expanded passively
    expect(bar.totalCount).toBe(2);
    expect(host.scrollTop).toBe(7459);
    expect(details.open).toBe(false);
    expect(onExpandHistoryForMatch).not.toHaveBeenCalled();

    // Stepping Next flushes pending coalesced update immediately
    bar.onStep(1);
    bar = renderNative().props;
    expect(bar.totalCount).toBe(3);
    expect(bar.currentIndex).toBe(1);

    bar.onStep(1);
    bar = renderNative().props;
    expect(bar.currentIndex).toBe(2);
    expect(latestFindState?.activeFindMatch?.entryId).toBe('a-2');
    expect(host.scrollTop).not.toBe(7459);

    // Explicit step wrap-around back to block 0 (< hiddenEarlierCount) DOES expand history
    bar.onStep(1);
    bar = renderNative().props;
    expect(bar.currentIndex).toBe(0);
    expect(onExpandHistoryForMatch).toHaveBeenCalledTimes(1);

    // Passive earlier match insertion keeps selection anchored
    hiddenEarlierCount = 0;
    bar.onStep(-1); // back to a-2 (index 2)
    bar = renderNative().props;
    expect(bar.currentIndex).toBe(2);

    const anchoredEntries: SessionTreeEntry[] = [
      { ...baseEntries[0]!, content: 'Turn 0 STREAM_NEEDLE and STREAM_NEEDLE' },
      baseEntries[1]!,
      nextEntries[2]!,
    ];
    visibleBlocks = buildTimelineBlocks(anchoredEntries, false, true, visibleBlocks);
    bar = renderNative().props;
    vi.advanceTimersByTime(FIND_STREAM_REFRESH_COALESCE_MS);
    bar = renderNative().props;
    expect(bar.totalCount).toBe(4);
    expect(bar.currentIndex).toBe(3);
    expect(latestFindState?.activeFindMatch?.entryId).toBe('a-2');

    const withoutTools = visibleBlocks;
    visibleBlocks = [...withoutTools, {
      kind: 'tool_group', id: 'tools', items: [{
        id: 'tool', toolName: 'shell', category: 'command', argSummary: '',
        outputText: 'STREAM_NEEDLE', status: 'completed',
      }],
    }];
    renderNative();
    vi.advanceTimersByTime(FIND_STREAM_REFRESH_COALESCE_MS);
    expect(renderNative().props.totalCount).toBe(5);
    host.scrollTop = 600;
    optionsKey = '0:1:1';
    visibleBlocks = withoutTools;
    expect(renderNative().props.totalCount).toBe(4);
    expect(host.scrollTop).toBe(600);

    // Session switch clears state
    sessionId = 'native-s2';
    bar = renderNative().props;
    bar = renderNative().props;
    expect(bar.activeQuery).toBe('');
    expect(bar.totalCount).toBe(0);
    unmountHarness(h);
  });
});
