/**
 * Regression tests for Find-in-Chat full-history hydration and pagination status
 * (`find-in-chat-full-history.test.ts`).
 * Covers:
 * - Unloaded-history status, loading (`aria-busy`), and error (`role="alert"`) rendering in `TimelineFindBar`,
 * - Full-history re-indexing (`0/0 -> 1/1` with reveal + expansion, and `1/1 -> 2` preserving active match anchor),
 * - Enter-triggered hydration on `0/0` guarded per session+query so HTTP 500 never loops,
 * - Screen-reader announcements via `formatFindStatusAnnouncement`,
 * - `OsmatRemoteTimeline` `handleLoadOlderHistory` `windowLimit` guard on HTTP 500.
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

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
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useContext<T>(ctx: React.Context<T>) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import {
  formatFindStatusAnnouncement,
  TimelineFindBar,
  useTimelineFindController,
  type TimelineFindBarProps,
} from '../src/components/TimelineFindBar';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import type { TimelineBlock } from '../src/components/TimelineToolGroupCard';
import type { SessionPaginationState } from '../src/state/productSessionPagination';
import type { OsmatProductStore } from '../src/types/product';
import { buildTimelineFindIndex } from '../src/utils/timelineFindIndex';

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
    harness.cursor = 0;
    harness.pendingEffects = [];
    harness.dirty = false;
    activeHarness = harness;
    try {
      result = renderFn();
    } finally {
      activeHarness = null;
    }
    const effectsToRun = harness.pendingEffects.slice();
    harness.pendingEffects = [];
    for (const eff of effectsToRun) {
      const prev = harness.effects[eff.index];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        prev?.cleanup?.();
        const cleanup = eff.create();
        harness.effects[eff.index] = {
          deps: eff.deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        };
      }
    }
    guard += 1;
  } while (harness.dirty && guard < 12);
  return result;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects = [];
}

function makeBlock(id: string, content: string): TimelineBlock {
  const entry: SessionTreeEntry = {
    id,
    parentId: null,
    timestamp: '2026-12-29T00:00:00.000Z',
    kind: 'assistant',
    harnessMode: 'pi-sovereign',
    content,
  };
  return { kind: 'entry', id, entry };
}

function collectElements(node: unknown, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out);
    return out;
  }
  const el = node as ReactElement<{ children?: unknown }>;
  if ('type' in el && 'props' in el) {
    if (predicate(el)) out.push(el);
    if (el.props?.children !== undefined) collectElements(el.props.children, predicate, out);
  }
  return out;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('formatFindStatusAnnouncement with unloaded earlier history', () => {
  it('announces unloaded earlier messages instead of a false final No matches', () => {
    const enZero = formatFindStatusAnnouncement('alpha', 0, 'en', {
      hasMoreOlder: true,
      unloadedOlderCount: 40,
    });
    expect(enZero).toContain('in loaded messages');
    expect(enZero).toContain('40 earlier messages not loaded');

    const zhZero = formatFindStatusAnnouncement('alpha', 0, 'zh', {
      hasMoreOlder: true,
      unloadedOlderCount: 40,
    });
    expect(zhZero).toContain('已加载消息中未找到');
    expect(zhZero).toContain('40 条更早消息未加载');

    const enMatch = formatFindStatusAnnouncement('shared', 1, 'en', {
      hasMoreOlder: true,
      unloadedOlderCount: 40,
    });
    expect(enMatch).toContain('1 match in loaded messages');
    expect(enMatch).toContain('40 earlier messages not loaded');

    expect(formatFindStatusAnnouncement('alpha', 0, 'en', {
      hasMoreOlder: true,
      loadingOlderHistory: true,
    })).toContain('Loading full history');

    expect(formatFindStatusAnnouncement('alpha', 0, 'en', {
      hasMoreOlder: true,
      olderHistoryError: 'load_failed',
    })).toContain('Could not load earlier history');
  });
});

describe('TimelineFindBar unloaded-history UI states', () => {
  const baseProps: TimelineFindBarProps = {
    query: 'turn1-needle',
    activeQuery: 'turn1-needle',
    currentIndex: 0,
    totalCount: 0,
    locale: 'en',
    findLabel: 'Find in conversation',
    clearLabel: 'Clear',
    closeLabel: 'Done',
    hasMoreOlder: true,
    unloadedOlderCount: 40,
    onLoadFullHistory: () => {},
    onQueryChange: () => {},
    onStep: () => {},
    onClear: () => {},
    onClose: () => {},
  };

  it('renders unloaded count + Load full history, aria-busy loading state, and role="alert" retry state', () => {
    const idleHtml = renderToStaticMarkup(createElement(TimelineFindBar, baseProps));
    expect(idleHtml).toContain('0 / 0');
    expect(idleHtml).toContain('40 earlier entries not loaded');
    expect(idleHtml).toContain('Load full history');

    const loadingHtml = renderToStaticMarkup(
      createElement(TimelineFindBar, { ...baseProps, loadingOlderHistory: true }),
    );
    expect(loadingHtml).toContain('aria-busy="true"');
    expect(loadingHtml).toContain('Loading full history…');

    const errorHtml = renderToStaticMarkup(
      createElement(TimelineFindBar, { ...baseProps, olderHistoryError: 'load_failed' }),
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('Could not load earlier history.');
    expect(errorHtml).toContain('Retry');

    const completeHtml = renderToStaticMarkup(
      createElement(TimelineFindBar, { ...baseProps, hasMoreOlder: false }),
    );
    expect(completeHtml).not.toContain('Load full history');
    expect(completeHtml).not.toContain('timeline-find-history-row');
  });
});

describe('useTimelineFindController full-history hydration and Enter guard', () => {
  it('re-indexes 0/0 -> 1/1 and expands hidden history after full-history load, and updates 1/1 -> 2 preserving anchor', () => {
    const earlierBlocks = [makeBlock('turn-1', 'turn1-only-token and shared-token')];
    const tailBlocks = [
      makeBlock('turn-41', 'filler'),
      makeBlock('turn-65', 'recent shared-token match'),
    ];

    let units: TimelineBlock[] = tailBlocks;
    let hasMoreOlder = true;
    let unloadedOlderCount = 40;
    let hiddenEarlierCount = 1;
    let loadingOlderHistory = false;
    let olderHistoryError: string | null = null;
    const onExpandHistoryForMatch = vi.fn();
    const onLoadFullHistory = vi.fn(() => {
      units = [...earlierBlocks, ...tailBlocks];
      hasMoreOlder = false;
      unloadedOlderCount = 0;
      hiddenEarlierCount = 2;
      return true;
    });

    const harness = createHarness();
    const renderCtrl = (externalQuery: string, scopeKey = 'sess-140') =>
      runRender(harness, () =>
        useTimelineFindController({
          isOpen: true,
          externalQuery,
          scopeKey,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Done',
          timelineRef: { current: null },
          hiddenEarlierCount,
          getScrollContainer: () => null,
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          notifyStreamingFrame: () => {},
          units,
          optionsKey: '1',
          buildIndex: (list, query) => buildTimelineFindIndex(list, query, true),
          onExpandHistoryForMatch,
          hasMoreOlder,
          unloadedOlderCount,
          loadingOlderHistory,
          olderHistoryError,
          onLoadFullHistory,
          onClose: () => {},
        }),
      );

    // Scenario 1: Turn-1 only query starts at 0 / 0, pressing Enter loads full history -> 1 / 1 & reveals turn-1.
    let ctrl = renderCtrl('turn1-only-token');
    expect(ctrl.findIndex.totalCount).toBe(0);
    expect(ctrl.findBarProps.hasMoreOlder).toBe(true);
    expect(ctrl.findBarProps.unloadedOlderCount).toBe(40);

    ctrl.findBarProps.onStep(1);
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);
    ctrl = renderCtrl('turn1-only-token');
    expect(ctrl.findIndex.totalCount).toBe(1);
    expect(ctrl.activeFindMatch?.entryId).toBe('turn-1');
    expect(onExpandHistoryForMatch).toHaveBeenCalledWith(0);

    // Scenario 2: Cross-boundary 2-match query starts at 1 / 1, full-history load updates to 2 keeping turn-65 anchored.
    unmountHarness(harness);
    const harness2 = createHarness();
    units = tailBlocks;
    hasMoreOlder = true;
    unloadedOlderCount = 40;
    hiddenEarlierCount = 0;
    onLoadFullHistory.mockClear();
    onExpandHistoryForMatch.mockClear();

    const renderCtrl2 = (externalQuery: string) =>
      runRender(harness2, () =>
        useTimelineFindController({
          isOpen: true,
          externalQuery,
          scopeKey: 'sess-140-b',
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Done',
          timelineRef: { current: null },
          hiddenEarlierCount,
          getScrollContainer: () => null,
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          notifyStreamingFrame: () => {},
          units,
          optionsKey: '1',
          buildIndex: (list, query) => buildTimelineFindIndex(list, query, true),
          onExpandHistoryForMatch,
          hasMoreOlder,
          unloadedOlderCount,
          loadingOlderHistory,
          olderHistoryError,
          onLoadFullHistory,
          onClose: () => {},
        }),
      );

    ctrl = renderCtrl2('shared-token');
    expect(ctrl.findIndex.totalCount).toBe(1);
    expect(ctrl.activeFindMatch?.entryId).toBe('turn-65');

    ctrl.findBarProps.onLoadFullHistory?.();
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);
    ctrl = renderCtrl2('shared-token');
    expect(ctrl.findIndex.totalCount).toBe(2);
    expect(ctrl.activeFindMatch?.entryId).toBe('turn-65');
    expect(ctrl.findBarProps.currentIndex).toBe(1);
    unmountHarness(harness2);
  });

  it('guards Enter-triggered hydration per session+query so HTTP 500 never loops while allowing manual Retry', () => {
    const units = [makeBlock('turn-41', 'tail content only')];
    let olderHistoryError: string | null = null;
    const onLoadFullHistory = vi.fn(() => {
      olderHistoryError = 'load_failed';
      return false;
    });

    const harness = createHarness();
    const renderCtrl = (query: string, scopeKey = 'sess-loop') =>
      runRender(harness, () =>
        useTimelineFindController({
          isOpen: true,
          externalQuery: query,
          scopeKey,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Done',
          timelineRef: { current: null },
          hiddenEarlierCount: 0,
          getScrollContainer: () => null,
          jumpToMessage: () => false,
          keepAnchorPosition: () => {},
          notifyStreamingFrame: () => {},
          units,
          optionsKey: '1',
          buildIndex: (list, q) => buildTimelineFindIndex(list, q, true),
          onExpandHistoryForMatch: () => {},
          hasMoreOlder: true,
          unloadedOlderCount: 40,
          loadingOlderHistory: false,
          olderHistoryError,
          onLoadFullHistory,
          onClose: () => {},
        }),
      );

    let ctrl = renderCtrl('missing-token');
    // First Enter triggers full-history load once.
    ctrl.findBarProps.onStep(1);
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);

    // Re-render with olderHistoryError set; repeated Enter must NOT loop.
    ctrl = renderCtrl('missing-token');
    ctrl.findBarProps.onStep(1);
    ctrl.findBarProps.onStep(1);
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);

    // Even if error were cleared externally, the same session+query does not auto-loop on Enter.
    olderHistoryError = null;
    ctrl = renderCtrl('missing-token');
    ctrl.findBarProps.onStep(1);
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);

    // Manual Retry button click always invokes onLoadFullHistory.
    ctrl.findBarProps.onLoadFullHistory?.();
    expect(onLoadFullHistory).toHaveBeenCalledTimes(2);

    // Changing query resets the per-session+query Enter guard.
    olderHistoryError = null;
    ctrl = renderCtrl('another-missing-token');
    ctrl.findBarProps.onStep(1);
    expect(onLoadFullHistory).toHaveBeenCalledTimes(3);
    unmountHarness(harness);
  });
});

describe('OsmatRemoteTimeline handleLoadOlderHistory windowLimit guard', () => {
  it('awaits loadOlderHistory and leaves windowLimit unchanged when HTTP 500 returns false', async () => {
    const entries: SessionTreeEntry[] = Array.from({ length: 10 }, (_, i) => ({
      id: `m-${i + 1}`,
      parentId: i === 0 ? null : `m-${i}`,
      timestamp: '2026-12-29T00:00:00.000Z',
      kind: i % 2 === 0 ? 'user' : 'assistant',
      harnessMode: 'pi-sovereign',
      content: `Message ${i + 1}`,
    }));
    const session: PersistentChatSession = {
      sessionId: 'sess-guard',
      title: 'Guard session',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      modelId: 'default',
      workspacePath: '/tmp/ws',
      activeLeafId: 'm-10',
      entries,
    };
    const pagination: SessionPaginationState = {
      totalEntries: 110,
      loadedOffset: 100,
      hasMoreOlder: true,
      loadingOlder: false,
    };

    let resolveOlder!: (ok: boolean) => void;
    const loadOlderHistory = vi.fn(() => new Promise<boolean>((r) => { resolveOlder = r; }));
    const store = {
      activeSession: session,
      activeSessionId: session.sessionId,
      activeSessionPagination: pagination,
      loadOlderHistory,
      loadFullHistory: vi.fn(async () => null),
      models: [],
      streamingRun: null,
      findInChatOpen: false,
      findInChatQuery: '',
      setFindInChatOpen: vi.fn(),
      addQuote: vi.fn(),
      sendPrompt: vi.fn(async () => true),
      selectSession: vi.fn(),
      switchSessionBranchLeaf: vi.fn(async () => true),
      branchFromEntry: vi.fn(async () => undefined),
      connectionMode: 'server-hub',
    } as unknown as OsmatProductStore;

    const renderTimeline = (
      OsmatRemoteTimeline as unknown as { type: (props: { store: OsmatProductStore; isMobile: boolean }) => ReactElement }
    ).type;
    const harness = createHarness();
    const tree = runRender(harness, () => renderTimeline({ store, isMobile: false }));

    const windowLimitIdx = harness.states.indexOf(48);
    expect(windowLimitIdx).toBeGreaterThanOrEqual(0);

    const buttons = collectElements(
      tree,
      (el) => el.type === 'button' && String((el.props as { children?: unknown }).children).includes('加载更早消息'),
    );
    expect(buttons).toHaveLength(1);
    const onClick = (buttons[0]!.props as { onClick: () => void }).onClick;
    onClick();

    // Before resolution, windowLimit must NOT have drifted upward.
    expect(loadOlderHistory).toHaveBeenCalledWith('sess-guard');
    expect(harness.states[windowLimitIdx]).toBe(48);

    // Resolve false (HTTP 500): windowLimit must remain 48.
    resolveOlder(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.states[windowLimitIdx]).toBe(48);

    // Next attempt resolves true: windowLimit increments after resolution.
    let resolveSuccess!: (ok: boolean) => void;
    loadOlderHistory.mockImplementationOnce(() => new Promise<boolean>((r) => { resolveSuccess = r; }));
    onClick();
    expect(harness.states[windowLimitIdx]).toBe(48);
    resolveSuccess(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.states[windowLimitIdx]).toBe(148);
    unmountHarness(harness);
  });
});
