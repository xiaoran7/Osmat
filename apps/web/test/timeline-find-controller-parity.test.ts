/**
 * Behavioral parity tests for shared `useTimelineFindController` and `createTimelineFindAccumulator`.
 * Verifies native (`TimelineFindController`) and remote (`useRemoteTimelineFind`) tracks stay aligned on:
 * - initial `revealToken` (`1` when open with non-empty trimmed query, `0` otherwise),
 * - immediate external query sync vs. 120 ms local typing debounce (even with parent query echo),
 * - stepping, clamping, `hiddenEarlierCount` expansion, 250 ms status announcements, clear/close, and scope reset,
 * - shared `createTimelineFindAccumulator` output across native and remote indexers.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  dirty: boolean;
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
        const prevVal = h.states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(prevVal) : next;
        if (!Object.is(prevVal, resolved)) {
          h.states[idx] = resolved;
          h.dirty = true;
        }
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

import {
  TimelineFindBar,
  useTimelineFindController,
  type TimelineFindBarProps,
} from '../src/components/TimelineFindBar';
import {
  EMPTY_TIMELINE_FIND_STATE,
  TimelineFindController,
  type TimelineFindActiveState,
  type TimelineFindControllerProps,
} from '../src/components/TimelineFindController';
import type { TimelineBlock } from '../src/components/TimelineToolGroupCard';
import type { TurnRenderBlock } from '../src/lib/agenthubTurnBlocks';
import { buildRemoteTimelineFindIndex, useRemoteTimelineFind } from '../src/lib/remoteChatFind';
import { buildTimelineFindIndex, createTimelineFindAccumulator } from '../src/utils/timelineFindIndex';

function createHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    dirty: false,
  };
}

function runRender<T>(harness: HookHarness, renderFn: () => T): T {
  let result!: T;
  let guard = 0;
  do {
    harness.dirty = false;
    harness.cursor = 0;
    harness.pendingEffects = [];
    activeHarness = harness;
    try {
      result = renderFn();
    } finally {
      activeHarness = null;
    }
    for (const pending of harness.pendingEffects) {
      const prev = harness.effects[pending.index];
      if (!prev || depsChanged(prev.deps, pending.deps)) {
        prev?.cleanup?.();
        const cleanup = pending.create();
        harness.effects[pending.index] = {
          deps: pending.deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        };
      }
    }
    guard += 1;
    if (guard > 16) throw new Error('Hook harness exceeded max re-render iterations');
  } while (harness.dirty);
  return result;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
  harness.effects = [];
}

function makeNativeBlocks(): TimelineBlock[] {
  return [
    {
      kind: 'entry',
      entry: {
        id: 'm0',
        kind: 'user',
        content: 'alpha zero',
        createdAt: '2026-12-26T00:00:00Z',
      } as never,
      omitThinking: false,
    },
    {
      kind: 'entry',
      entry: {
        id: 'm1',
        kind: 'assistant',
        content: 'alpha one and beta',
        thinking: 'hidden alpha thought',
        createdAt: '2026-12-26T00:01:00Z',
      } as never,
      omitThinking: false,
    },
    {
      kind: 'entry',
      entry: {
        id: 'm2',
        kind: 'assistant',
        content: 'gamma tail',
        createdAt: '2026-12-26T00:02:00Z',
      } as never,
      omitThinking: false,
    },
  ];
}

function makeRemoteTurns(): Array<{ blocks: TurnRenderBlock[] }> {
  return [
    {
      blocks: [
        {
          kind: 'message',
          key: 'r0',
          item: { id: 'r0', kind: 'user', text: 'alpha zero' } as never,
        },
      ],
    },
    {
      blocks: [
        {
          kind: 'message',
          key: 'r1',
          item: { id: 'r1', kind: 'assistant', text: '<thinking>hidden alpha thought</thinking>\nalpha one and beta' } as never,
        },
      ],
    },
    {
      blocks: [
        {
          kind: 'message',
          key: 'r2',
          item: { id: 'r2', kind: 'assistant', text: 'gamma tail' } as never,
        },
      ],
    },
  ];
}

const renderNativeController = (
  TimelineFindController as unknown as { type: (props: TimelineFindControllerProps) => ReactElement<TimelineFindBarProps> }
).type;

describe('shared TimelineFindController hook and match accumulator parity', () => {
  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accumulates monotonic occurrenceIndex, localOccurrenceIndex, and block/tool ID sets cleanly', () => {
    const acc = createTimelineFindAccumulator('needle');
    acc.pushMatches(0, {
      blockId: 'ignored',
      blockIndex: 0,
      blockKind: 'entry',
      entryId: 'ignored',
      inThinking: false,
    });
    acc.pushMatches(2, {
      blockId: 'b1',
      blockIndex: 0,
      blockKind: 'entry',
      entryId: 'e1',
      inThinking: true,
    });
    acc.pushMatches(1, {
      blockId: 'g1',
      blockIndex: 1,
      blockKind: 'tool_group',
      entryId: 't1',
      toolItemId: 't1',
      inThinking: false,
    });

    const built = acc.build();
    expect(built.query).toBe('needle');
    expect(built.totalCount).toBe(3);
    expect([...built.matchingBlockIds]).toEqual(['b1', 'g1']);
    expect([...built.matchingToolItemIds]).toEqual(['t1']);
    expect(built.matches.map((m) => [m.blockId, m.occurrenceIndex, m.localOccurrenceIndex])).toEqual([
      ['b1', 0, 0],
      ['b1', 1, 1],
      ['g1', 2, 0],
    ]);

    const nativeIndex = buildTimelineFindIndex(makeNativeBlocks(), 'alpha', true);
    const remoteIndex = buildRemoteTimelineFindIndex(makeRemoteTurns(), 'alpha', {
      showReasoning: true,
      showToolActivity: true,
    });
    expect(nativeIndex.totalCount).toBe(3);
    expect(remoteIndex.totalCount).toBe(3);
    expect(nativeIndex.matches.map((m) => [m.blockIndex, m.inThinking, m.occurrenceIndex, m.localOccurrenceIndex])).toEqual(
      remoteIndex.matches.map((m) => [m.blockIndex, m.inThinking, m.occurrenceIndex, m.localOccurrenceIndex]),
    );
  });

  it('initializes revealToken to 1 on both native and remote tracks when open with a non-empty query', () => {
    const nativeStates: TimelineFindActiveState[] = [];
    const nativeHarness = createHarness();
    const nativeBlocks = makeNativeBlocks();
    const baseNativeProps: TimelineFindControllerProps = {
      visibleBlocks: nativeBlocks,
      optionsKey: '1:1:1',
      showReasoning: true,
      storeFindQuery: '  alpha  ',
      sessionId: 'sess-1',
      locale: 'en',
      findLabel: 'Find',
      clearLabel: 'Clear',
      closeLabel: 'Close',
      timelineRef: { current: null },
      hiddenEarlierCount: 0,
      getScrollContainer: () => null,
      jumpToMessage: () => false,
      keepAnchorPosition: () => {},
      notifyStreamingFrame: () => {},
      onExpandHistoryForMatch: () => {},
      onFindStateChange: (next) => nativeStates.push(next),
      onClose: () => {},
    };

    const nativeBar = runRender(nativeHarness, () => renderNativeController(baseNativeProps));
    expect(nativeBar.props.activeQuery).toBe('alpha');
    expect(nativeStates.at(-1)?.revealToken).toBe(1);
    expect(nativeStates.at(-1)?.activeFindMatch?.blockId).toBe('m0');

    const remoteHarness = createHarness();
    const remoteTurns = makeRemoteTurns();
    const remoteResult = runRender(remoteHarness, () =>
      useRemoteTimelineFind({
        turns: remoteTurns,
        findInChatOpen: true,
        findInChatQuery: '  alpha  ',
        showReasoning: true,
        showToolActivity: true,
        locale: 'en',
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        sessionScopeKey: 'remote-1',
        hiddenEarlierCount: 0,
        stageInnerRef: { current: null },
        getScrollHost: () => null,
        viewportStage: {
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          keepHistoryPosition: () => {},
          notifyStreamingFrame: () => {},
        },
        setWindowLimit: () => {},
      }),
    );
    expect(remoteResult.findQuery).toBe('alpha');
    expect(remoteResult.getActivityRevealTarget('r0')).toEqual({
      token: 1,
      toolItemId: undefined,
      inThinking: false,
      localOccurrenceIndex: 0,
    });

    unmountHarness(nativeHarness);
    expect(nativeStates.at(-1)).toEqual(EMPTY_TIMELINE_FIND_STATE);
    unmountHarness(remoteHarness);
  });

  it('applies external query updates immediately while keeping 120 ms debounce for local typing on both tracks', () => {
    vi.useFakeTimers();

    const remoteTurns = makeRemoteTurns();
    const remoteHarness = createHarness();
    let remoteQueryProp = '';
    const onQueryChange = vi.fn((next: string) => {
      remoteQueryProp = next;
    });

    const renderRemote = () =>
      runRender(remoteHarness, () =>
        useRemoteTimelineFind({
          turns: remoteTurns,
          findInChatOpen: true,
          findInChatQuery: remoteQueryProp,
          showReasoning: true,
          showToolActivity: true,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Close',
          sessionScopeKey: 'remote-1',
          hiddenEarlierCount: 0,
          stageInnerRef: { current: null },
          getScrollHost: () => null,
          viewportStage: {
            jumpToMessage: () => false,
            keepAnchorPosition: () => {},
            keepHistoryPosition: () => {},
            notifyStreamingFrame: () => {},
          },
          setWindowLimit: () => {},
          onFindInChatQueryChange: onQueryChange,
        }),
      );

    // 1. Local typing echoes back through `findInChatQuery`, but must still debounce by 120 ms.
    let remote = renderRemote();
    expect(remote.findQuery).toBe('');
    remote.findBarProps.onQueryChange('beta');
    expect(onQueryChange).toHaveBeenCalledWith('beta');
    remote = renderRemote();
    expect(remote.findBarProps.query).toBe('beta');
    expect(remote.findQuery).toBe('');

    vi.advanceTimersByTime(119);
    remote = renderRemote();
    expect(remote.findQuery).toBe('');

    vi.advanceTimersByTime(1);
    remote = renderRemote();
    expect(remote.findQuery).toBe('beta');
    expect(remote.findIndex.totalCount).toBe(1);

    // 2. External store update applies immediately (0 ms delay) and increments revealToken.
    remoteQueryProp = 'gamma';
    remote = renderRemote();
    expect(remote.findBarProps.query).toBe('gamma');
    expect(remote.findQuery).toBe('gamma');
    expect(remote.findIndex.totalCount).toBe(1);
    expect(remote.getActivityRevealTarget('r2')?.token).toBeGreaterThan(1);

    // 3. Status announcement debounces by 250 ms.
    expect(remote.announcedFindStatus).toBe('');
    vi.advanceTimersByTime(250);
    remote = renderRemote();
    expect(remote.announcedFindStatus).toBe('1 match for "gamma"');

    unmountHarness(remoteHarness);
  });

  it('expands hidden earlier history, steps matches, clears/closes, and resets on scope change identically', () => {
    const nativeBlocks = makeNativeBlocks();
    const nativeExpand = vi.fn();
    const nativeClose = vi.fn();
    let nativeState: TimelineFindActiveState = EMPTY_TIMELINE_FIND_STATE;
    const handleNativeFindStateChange = (next: TimelineFindActiveState) => {
      nativeState = next;
    };
    let nativeSessionId = 'sess-a';
    const nativeHarness = createHarness();

    const renderNative = (hiddenEarlierCount = 2) =>
      runRender(nativeHarness, () =>
        renderNativeController({
          visibleBlocks: nativeBlocks,
          optionsKey: '1:1:1',
          showReasoning: true,
          storeFindQuery: 'alpha',
          sessionId: nativeSessionId,
          locale: 'zh',
          findLabel: '查找',
          clearLabel: '清空',
          closeLabel: '关闭',
          timelineRef: { current: null },
          hiddenEarlierCount,
          getScrollContainer: () => null,
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          notifyStreamingFrame: () => {},
          onExpandHistoryForMatch: nativeExpand,
          onFindStateChange: handleNativeFindStateChange,
          onClose: nativeClose,
        }),
      );

    // Match 0 is at blockIndex 0 < hiddenEarlierCount (2) -> expands to Math.max(0, 0 - 2) = 0.
    let bar = renderNative(2);
    expect(nativeExpand).toHaveBeenCalledWith(0);
    expect(bar.props.currentIndex).toBe(0);
    expect(bar.props.totalCount).toBe(3);

    // Stepping forward and wrapping backward.
    bar.props.onStep(1);
    bar = renderNative(0);
    expect(bar.props.currentIndex).toBe(1);
    expect(nativeState.revealToken).toBe(2);

    bar.props.onStep(-1);
    bar = renderNative(0);
    expect(bar.props.currentIndex).toBe(0);

    // Scope change resets query, index, and revealToken.
    nativeSessionId = 'sess-b';
    bar = renderNative(0);
    expect(bar.props.query).toBe('');
    expect(bar.props.activeQuery).toBe('');
    expect(nativeState.revealToken).toBe(0);

    // Close triggers onClose.
    bar.props.onClose();
    expect(nativeClose).toHaveBeenCalledTimes(1);
    unmountHarness(nativeHarness);

    // Remote track mirrors history expansion (`keepHistoryPosition` + `setWindowLimit`), scope reset, and close.
    const remoteTurns = makeRemoteTurns();
    const keepHistoryPosition = vi.fn();
    const setWindowLimit = vi.fn();
    const onOpenChange = vi.fn();
    const onQueryChange = vi.fn();
    let scopeKey = 'remote-a';
    const remoteHarness = createHarness();

    const renderRemote = (hiddenEarlierCount = 2) =>
      runRender(remoteHarness, () =>
        useRemoteTimelineFind({
          turns: remoteTurns,
          findInChatOpen: true,
          findInChatQuery: 'alpha',
          showReasoning: true,
          showToolActivity: true,
          locale: 'zh',
          findLabel: '查找',
          clearLabel: '清空',
          closeLabel: '关闭',
          sessionScopeKey: scopeKey,
          hiddenEarlierCount,
          stageInnerRef: { current: null },
          getScrollHost: () => null,
          viewportStage: {
            jumpToMessage: () => false,
            keepAnchorPosition: () => {},
            keepHistoryPosition,
            notifyStreamingFrame: () => {},
          },
          setWindowLimit,
          onFindInChatOpenChange: onOpenChange,
          onFindInChatQueryChange: onQueryChange,
        }),
      );

    let remote = renderRemote(2);
    expect(keepHistoryPosition).toHaveBeenCalledWith(0);
    expect(setWindowLimit).toHaveBeenCalledWith(3);

    scopeKey = 'remote-b';
    remote = renderRemote(0);
    expect(remote.findQuery).toBe('');
    expect(remote.findBarProps.query).toBe('');

    remote.findBarProps.onClose();
    expect(onQueryChange).toHaveBeenCalledWith('');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    unmountHarness(remoteHarness);
  });

  it('preserves fallbackFocusRef focus handoff, IME Escape/Enter guards, and preventScroll reading anchor across native and remote tracks', () => {
    const nativeLandmarkFocusCalls: Array<FocusOptions | undefined> = [];
    const nativeLandmark = {
      isConnected: true,
      querySelector: () => null,
      focus: (opts?: FocusOptions) => nativeLandmarkFocusCalls.push(opts),
    } as unknown as HTMLDivElement;
    const remoteLandmarkFocusCalls: Array<FocusOptions | undefined> = [];
    const remoteLandmark = {
      isConnected: true,
      querySelector: () => null,
      focus: (opts?: FocusOptions) => remoteLandmarkFocusCalls.push(opts),
    } as unknown as HTMLDivElement;

    const disconnectedTrigger = {
      isConnected: false,
      focus: vi.fn(),
    };
    const mockDoc = {
      body: { tagName: 'BODY' },
      documentElement: { tagName: 'HTML', style: { zoom: '' } },
      activeElement: disconnectedTrigger as unknown,
    };
    vi.stubGlobal('document', mockDoc);
    vi.stubGlobal('window', {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const nativeTimelineRef = { current: nativeLandmark };
    const nativeClose = vi.fn();
    const nativeHarness = createHarness();
    const nativeBarEl = runRender(nativeHarness, () =>
      renderNativeController({
        visibleBlocks: makeNativeBlocks(),
        optionsKey: '1:1:1',
        showReasoning: true,
        storeFindQuery: 'alpha',
        sessionId: 'sess-focus',
        locale: 'en',
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        timelineRef: nativeTimelineRef,
        hiddenEarlierCount: 0,
        getScrollContainer: () => null,
        jumpToMessage: () => false,
        keepAnchorPosition: () => {},
        notifyStreamingFrame: () => {},
        onExpandHistoryForMatch: () => {},
        onFindStateChange: () => {},
        onClose: nativeClose,
      }),
    );
    expect(nativeBarEl.props.fallbackFocusRef).toBe(nativeTimelineRef);

    // Render TimelineFindBar with native controller props and verify IME guard + Escape focus handoff.
    const renderFindBar = (
      TimelineFindBar as unknown as { type: (props: TimelineFindBarProps) => ReactElement }
    ).type;
    const barHarness = createHarness();
    const renderedBar = runRender(barHarness, () => renderFindBar(nativeBarEl.props));
    const slotProps = renderedBar.props as { children: ReactElement };
    const containerProps = slotProps.children.props as {
      onKeyDown: (e: Record<string, unknown>) => void;
      children: Array<ReactElement | null>;
    };
    const inputProps = (containerProps.children[0] as ReactElement).props as {
      onKeyDown: (e: Record<string, unknown>) => void;
    };

    const imeEnter = { key: 'Enter', isComposing: true, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    inputProps.onKeyDown(imeEnter);
    expect(imeEnter.preventDefault).not.toHaveBeenCalled();

    const imeEsc = { key: 'Escape', keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    containerProps.onKeyDown(imeEsc);
    expect(nativeClose).not.toHaveBeenCalled();
    expect(nativeLandmarkFocusCalls).toHaveLength(0);

    const realEsc = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    containerProps.onKeyDown(realEsc);
    expect(realEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(realEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(nativeClose).toHaveBeenCalledTimes(1);
    expect(disconnectedTrigger.focus).not.toHaveBeenCalled();
    expect(nativeLandmarkFocusCalls).toEqual([{ preventScroll: true }]);
    unmountHarness(barHarness);
    unmountHarness(nativeHarness);

    // Remote track wires stageInnerRef as fallbackFocusRef with identical preventScroll restoration.
    const stageInnerRef = { current: remoteLandmark };
    const onOpenChange = vi.fn();
    const remoteHarness = createHarness();
    const remote = runRender(remoteHarness, () =>
      useRemoteTimelineFind({
        turns: makeRemoteTurns(),
        findInChatOpen: true,
        findInChatQuery: 'alpha',
        showReasoning: true,
        showToolActivity: true,
        locale: 'en',
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        sessionScopeKey: 'remote-focus',
        hiddenEarlierCount: 0,
        stageInnerRef,
        getScrollHost: () => null,
        viewportStage: {
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          keepHistoryPosition: () => {},
          notifyStreamingFrame: () => {},
        },
        setWindowLimit: () => {},
        onFindInChatOpenChange: onOpenChange,
      }),
    );
    expect(remote.findBarProps.fallbackFocusRef).toBe(stageInnerRef);

    const remoteBarHarness = createHarness();
    const remoteBar = runRender(remoteBarHarness, () => renderFindBar(remote.findBarProps));
    const remoteContainer = (remoteBar.props as { children: ReactElement }).children.props as {
      onKeyDown: (e: Record<string, unknown>) => void;
    };
    const remoteEsc = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    remoteContainer.onKeyDown(remoteEsc);
    expect(remoteEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(remoteEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(remoteLandmarkFocusCalls).toEqual([{ preventScroll: true }]);
    unmountHarness(remoteBarHarness);
    unmountHarness(remoteHarness);
  });

  it('invokes unified onCleanupCache on close, isOpen false, scope switch, and unmount without firing during typing or stepping', () => {
    vi.useFakeTimers();
    const blocks = makeNativeBlocks();
    const onCleanupCache = vi.fn();
    const onClose = vi.fn();
    let isOpen = true;
    let scopeKey = 'sess-1';
    const harness = createHarness();

    const renderCtrl = () =>
      runRender(harness, () =>
        useTimelineFindController({
          isOpen,
          externalQuery: '',
          scopeKey,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Close',
          timelineRef: { current: null },
          hiddenEarlierCount: 0,
          getScrollContainer: () => null,
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          notifyStreamingFrame: () => {},
          units: blocks,
          optionsKey: '1',
          buildIndex: (units, query) => buildTimelineFindIndex(units, query, true),
          onExpandHistoryForMatch: () => {},
          onCleanupCache,
          onClose,
        }),
      );

    let ctrl = renderCtrl();
    expect(onCleanupCache).toHaveBeenCalledTimes(0);

    // Typing, debounce, stepping, and clear must not evict cache prematurely.
    ctrl.findBarProps.onQueryChange('alpha');
    ctrl = renderCtrl();
    vi.advanceTimersByTime(120);
    ctrl = renderCtrl();
    ctrl.findBarProps.onStep(1);
    ctrl = renderCtrl();
    ctrl.findBarProps.onClear();
    ctrl = renderCtrl();
    expect(onCleanupCache).toHaveBeenCalledTimes(0);

    // 1. Scope switch triggers cache cleanup.
    scopeKey = 'sess-2';
    ctrl = renderCtrl();
    expect(onCleanupCache).toHaveBeenCalledTimes(1);

    // 2. External close (isOpen: true -> false) triggers cache cleanup.
    isOpen = false;
    ctrl = renderCtrl();
    expect(onCleanupCache).toHaveBeenCalledTimes(2);

    // Reopen does not trigger cleanup.
    isOpen = true;
    ctrl = renderCtrl();
    expect(onCleanupCache).toHaveBeenCalledTimes(2);

    // 3. Explicit onClose triggers cache cleanup.
    ctrl.findBarProps.onClose();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCleanupCache).toHaveBeenCalledTimes(3);

    // 4. Unmount triggers cache cleanup.
    unmountHarness(harness);
    expect(onCleanupCache).toHaveBeenCalledTimes(4);
  });
});
