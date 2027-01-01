/**
 * Osmat — Display Preference Toggle Viewport Anchor & Native Window Stability Tests (`chat-viewport-pref-toggle.test.ts`).
 * Covers fallback anchor chain ordering, unwrapSingle anchor loss, shrink-clamp detached reading retention,
 * and native OsmatRemoteTimeline history window pinning across display preference toggles.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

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

import {
  captureVisibleAnchors,
  EMPTY_NATIVE_WINDOW_PIN,
  isVolatileAnchorId,
  resolveAnchorChain,
  resolveStableHistoryStart,
  type HistoryWindowBlockLike,
} from '../src/utils/chatViewportAnchors';
import {
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
  saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createMockScrollHost(initial: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  cards: MockCardSpec[];
}) {
  let cards = initial.cards.slice();
  const listeners = new Map<string, Array<EventListenerOrEventListenerObject>>();
  const host = {
    clientHeight: initial.clientHeight,
    scrollHeight: initial.scrollHeight,
    scrollTop: initial.scrollTop,
    offsetWidth: 1024,
    clientWidth: 1008,
    style: {
      overflowAnchor: '',
      setProperty() {},
    },
    getBoundingClientRect() {
      return { top: 0, bottom: host.clientHeight, height: host.clientHeight };
    },
    scrollTo(opts?: { top?: number }) {
      if (typeof opts?.top === 'number') {
        const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
        host.scrollTop = Math.max(0, Math.min(opts.top, maxTop));
      }
    },
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter((item) => item !== fn));
    },
    querySelector(selector: string) {
      if (selector === '[data-message-id]') {
        const first = cards[0];
        return first ? makeCardEl(first) : null;
      }
      const match = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (!match) return null;
      const targetId = match[1]!.replace(/\\(["\\])/g, '$1');
      const spec = cards.find((c) => c.id === targetId);
      return spec ? makeCardEl(spec) : null;
    },
    querySelectorAll(selector: string) {
      if (selector !== '[data-message-id]') return [];
      return cards.map(makeCardEl);
    },
    setCards(next: MockCardSpec[]) {
      cards = next.slice();
    },
    shrinkLayout(nextScrollHeight: number, nextCards: MockCardSpec[]) {
      host.scrollHeight = nextScrollHeight;
      cards = nextCards.slice();
      const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
      if (host.scrollTop > maxTop) host.scrollTop = maxTop;
    },
    dispatchScroll(nextTop: number) {
      host.scrollTop = nextTop;
      for (const fn of listeners.get('scroll') ?? []) {
        if (typeof fn === 'function') fn({ target: host } as unknown as Event);
      }
    },
  };

  function makeCardEl(spec: MockCardSpec) {
    return {
      dataset: { messageId: spec.id },
      offsetHeight: spec.height,
      getBoundingClientRect() {
        const top = spec.docTop - host.scrollTop;
        return { top, bottom: top + spec.height, height: spec.height };
      },
    };
  }

  return host;
}

function mountViewportStage(
  getScrollHost: () => ReturnType<typeof createMockScrollHost>,
  sessionScopeKey: string,
) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  let contentVersion: number | string = 'init';

  const render = (overrides?: { contentVersion?: number | string; historyStart?: number }) => {
    if (overrides?.contentVersion !== undefined) contentVersion = overrides.contentVersion;
    activeHarness = harness;
    try {
      const runOnce = () => {
        harness.cursor = 0;
        harness.pendingEffects = [];
        return useOsmatChatViewportStage({
          getScrollHost: getScrollHost as unknown as () => HTMLElement | null,
          sessionScopeKey,
          hasItems: true,
          isLoading: false,
          contentVersion,
          historyStart: overrides?.historyStart,
        });
      };
      let result = runOnce();
      let changed = false;
      for (const pending of harness.pendingEffects) {
        const prev = harness.effects[pending.index];
        if (!prev || depsChanged(prev.deps, pending.deps)) {
          prev?.cleanup?.();
          const cleanup = pending.create() || undefined;
          harness.effects[pending.index] = { deps: pending.deps, cleanup };
          changed = true;
        }
      }
      if (changed) result = runOnce();
      return result;
    } finally {
      activeHarness = null;
    }
  };

  const unmount = () => {
    for (const eff of harness.effects) eff?.cleanup?.();
  };

  return { render, unmount };
}

describe('@osmat/web chatViewportAnchors & preference toggle stability', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;

  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    if (originalCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
    else (globalThis as { CSS?: unknown }).CSS = originalCSS;
  });

  it('prioritizes non-volatile message IDs over activity/thinking/tool IDs in fallback anchor capture', () => {
    expect(isVolatileAnchorId('activity:t1')).toBe(true);
    expect(isVolatileAnchorId('thinking:k1')).toBe(true);
    expect(isVolatileAnchorId('panels:t1')).toBe(true);
    expect(isVolatileAnchorId('tool:t1')).toBe(true);
    expect(isVolatileAnchorId('msg-assistant-12')).toBe(false);

    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 5000,
      scrollTop: 2000,
      cards: [
        { id: 'user-9', docTop: 1500, height: 200 },
        { id: 'activity:t10', docTop: 1960, height: 120 },
        { id: 'thinking:k10', docTop: 2090, height: 110 },
        { id: 'assistant-10', docTop: 2210, height: 260 },
        { id: 'tool:t11', docTop: 2490, height: 120 },
        { id: 'user-11', docTop: 2620, height: 180 },
      ],
    });

    const chain = captureVisibleAnchors(host as unknown as HTMLElement, 1);
    expect(chain.map((c) => c.id)).toEqual([
      'activity:t10',
      'assistant-10',
      'user-11',
      'thinking:k10',
      'tool:t11',
    ]);
    expect(chain[0]!.offset).toBe(-40);
    expect(chain[1]!.offset).toBe(210);
  });

  it('skips offscreen turns while retaining the preceding stable card and standalone live row', () => {
    const measured = vi.fn();
    const rows = Array.from({ length: 1000 }, (_, index) => {
      const top = (index - 998) * 200;
      const live = index === 999;
      const card = {
        dataset: { messageId: index === 997 || index === 998 ? `tool:${index}` : `entry-${index}` },
        offsetHeight: 200,
        getBoundingClientRect: () => {
          measured();
          return { top, bottom: top + 200, height: 200 };
        },
      };
      return {
        ...card,
        matches: () => live,
        querySelectorAll: () => live ? [] : [card],
      };
    });
    let viewportTop = 0;
    const host = {
      querySelector: () => ({ children: rows }),
      getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 200 }),
    } as unknown as HTMLElement;
    expect(captureVisibleAnchors(host, 1.25)).toEqual([
      { id: 'tool:998', offset: 0 },
      { id: 'entry-996', offset: -320 },
    ]);
    expect(measured.mock.calls.length).toBeLessThan(20);
    viewportTop = 200;
    expect(captureVisibleAnchors(host)).toEqual([{ id: 'entry-999', offset: 0 }]);
  });

  it('captures the closest preceding non-volatile card when only volatile cards intersect the viewport', () => {
    const host = createMockScrollHost({
      clientHeight: 600,
      scrollHeight: 4000,
      scrollTop: 1500,
      cards: [
        { id: 'user-4', docTop: 1100, height: 150 },
        { id: 'activity:t5', docTop: 1300, height: 900 },
        { id: 'assistant-5', docTop: 2250, height: 250 },
      ],
    });

    const chain = captureVisibleAnchors(host as unknown as HTMLElement, 1);
    expect(chain.map((c) => c.id)).toEqual(['activity:t5', 'user-4']);
    expect(chain[1]!.offset).toBe(-400);
  });

  it('reserves a bounded slot for the above-viewport stable anchor when >=8 volatile cards fill the viewport and disappear', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:many-volatile-cards-toggle';
    const activityCards: MockCardSpec[] = Array.from({ length: 10 }, (_, i) => ({
      id: `activity:${i}`,
      docTop: 500 + i * 40,
      height: 40,
    }));
    const host = createMockScrollHost({
      clientHeight: 500,
      scrollHeight: 2000,
      scrollTop: 500,
      cards: [
        { id: 'user-prev', docTop: 460, height: 40 },
        ...activityCards,
        { id: 'assistant-next', docTop: 1020, height: 200 },
      ],
    });

    const chain = captureVisibleAnchors(host as unknown as HTMLElement, 1);
    expect(chain).toHaveLength(8);
    expect(chain.map((c) => c.id)).toEqual([
      'activity:0',
      'activity:1',
      'activity:2',
      'activity:3',
      'activity:4',
      'activity:5',
      'activity:6',
      'user-prev',
    ]);
    expect(chain[7]!.offset).toBe(-40);
    expect(captureVisibleAnchors(host as unknown as HTMLElement, 1, 2).map((c) => c.id)).toEqual([
      'activity:0',
      'user-prev',
    ]);

    saveScrollPosition(scope, 500, 0, { id: 'activity:0', offset: 0 });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render({ contentVersion: '1:0:1' });

    // Toggling showToolActivity=false unmounts all 10 activity cards and shrinks earlier content by 200px.
    host.scrollHeight = 1400;
    host.setCards([
      { id: 'user-prev', docTop: 260, height: 40 },
      { id: 'assistant-next', docTop: 420, height: 200 },
    ]);
    mounted.render({ contentVersion: '0:0:1' });

    // Fallback resolves user-prev at its prior -40px offset instead of losing the entire anchor chain.
    expect(260 - host.scrollTop).toBe(-40);
    expect(host.scrollTop).toBe(300);
    expect(readScrollPosition(scope)).toBe(300);
    mounted.unmount();
  });

  it('walks fallback anchor chain on mid-scroll showToolActivity toggle with 0px drift on surviving card', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:mid-scroll-tool-toggle';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 8000,
      scrollTop: 4000,
      cards: [
        { id: 'activity:t15', docTop: 3940, height: 180 },
        { id: 'assistant-15', docTop: 4140, height: 320 },
        { id: 'user-16', docTop: 4500, height: 180 },
      ],
    });
    saveScrollPosition(scope, 4000, 12, { id: 'activity:t15', offset: -60 });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render({ contentVersion: '1:0:1' });

    // User toggles showToolActivity=false: earlier tools shrink by 1400px and activity:t15 unmounts.
    // assistant-15 shifts from docTop 4140 -> 2560 (offset before compensation would jump +1580px).
    host.scrollHeight = 6200;
    host.setCards([
      { id: 'assistant-15', docTop: 2560, height: 320 },
      { id: 'user-16', docTop: 2920, height: 180 },
    ]);
    mounted.render({ contentVersion: '0:0:1' });

    // assistant-15 must stay at its exact prior viewport offset (+140px).
    expect(2560 - host.scrollTop).toBe(140);
    expect(host.scrollTop).toBe(2420);
    expect(readScrollPosition(scope)).toBe(2420);
    expect(readMessageAnchor(scope)?.id).toBe('assistant-15');
    mounted.unmount();
  });

  it('handles mergeAdjacentTools unwrapSingle anchor loss (activity:<id> -> tool:<id>) without drift', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'ah:runner::unwrap-single';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 6000,
      scrollTop: 3000,
      cards: [
        { id: 'activity:call-7', docTop: 2980, height: 60 },
        { id: 'assistant-7', docTop: 3060, height: 280 },
      ],
    });
    saveScrollPosition(scope, 3000, 0, { id: 'activity:call-7', offset: -20 });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render({ contentVersion: '1:0:1' });

    // Toggling mergeAdjacentTools true -> false unwraps single-tool group to tool:call-7 (taller by 180px).
    host.scrollHeight = 6500;
    host.setCards([
      { id: 'tool:call-7', docTop: 3220, height: 240 },
      { id: 'assistant-7', docTop: 3480, height: 280 },
    ]);
    mounted.render({ contentVersion: '1:0:0' });

    // Surviving non-volatile assistant-7 stays locked at its prior +60px viewport offset.
    expect(3480 - host.scrollTop).toBe(60);
    expect(host.scrollTop).toBe(3420);
    expect(readMessageAnchor(scope)?.id).toBe('tool:call-7');
    mounted.unmount();
  });

  it('retains detached reading mode on shrink clamp until explicit bottom scroll or JumpToLatest', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'ah:runner::shrink-clamp-detached';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 6500,
      scrollTop: 5100,
      cards: [
        { id: 'thinking:k20', docTop: 5050, height: 250 },
        { id: 'assistant-20', docTop: 5320, height: 400 },
      ],
    });
    saveScrollPosition(scope, 5100, 0, { id: 'thinking:k20', offset: -50 });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render({ contentVersion: '1:1:1' });

    // Disabling showReasoning removes thinking:k20 and shrinks scrollHeight so browser clamps scrollTop to 3800.
    host.shrinkLayout(4700, [{ id: 'assistant-20', docTop: 4100, height: 400 }]);
    const clamped = mounted.render({ contentVersion: '1:0:1' });
    expect(host.scrollTop).toBe(3800);
    expect(readScrollPosition(scope)).toBe(3800);
    expect(clamped.showScrollToBottom).toBe(false);

    // New streaming output appends 300px: detached reading must NOT hijack scroll to bottom!
    host.scrollHeight = 5000;
    const afterAppend = mounted.render({ contentVersion: '1:0:1:append' });
    expect(host.scrollTop).toBe(3800);
    expect(readScrollPosition(scope)).toBe(3800);
    expect(afterAppend.showScrollToBottom).toBe(true);

    // Explicit scroll to bottom resumes live follow.
    host.dispatchScroll(4100);
    expect(readScrollPosition(scope)).toBeNull();
    host.scrollHeight = 5240;
    mounted.render({ contentVersion: '1:0:1:live' });
    expect(host.scrollTop).toBe(4340);
    mounted.unmount();
  });

  it('resolves fallback chain deduplicating primary and skipping hidden/unmounted cards', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 4000,
      scrollTop: 1000,
      cards: [
        { id: 'zero-height', docTop: 1050, height: 0 },
        { id: 'assistant-3', docTop: 1120, height: 240 },
      ],
    });
    const hit = resolveAnchorChain(
      host as unknown as HTMLElement,
      { id: 'activity:gone', offset: -10 },
      [
        { id: 'activity:gone', offset: -10 },
        { id: 'zero-height', offset: 50 },
        { id: 'assistant-3', offset: 120 },
      ],
    );
    expect(hit?.anchor).toEqual({ id: 'assistant-3', offset: 120 });
  });

  it('pins native OsmatRemoteTimeline history window boundary across preference toggles and resets on expand', () => {
    const make30TurnBlocks = (includeTools: boolean): HistoryWindowBlockLike[] => {
      const blocks: HistoryWindowBlockLike[] = [];
      for (let i = 0; i < 30; i += 1) {
        blocks.push({ kind: 'entry', entry: { id: `u_${i}` } });
        if (includeTools) blocks.push({ kind: 'tool_group' });
        blocks.push({ kind: 'entry', entry: { id: `a_${i}` } });
      }
      return blocks;
    };

    const withTools = make30TurnBlocks(true); // 90 blocks -> defaultHidden = 90 - 48 = 42 (starts at u_14)
    const withoutTools = make30TurnBlocks(false); // 60 blocks -> defaultHidden would drop to 60 - 48 = 12 (u_6)!

    const step1 = resolveStableHistoryStart({
      blocks: withTools,
      defaultHidden: 42,
      scopeKey: 'local:session-30',
      prefKey: '1:0:1',
      activeJumpTarget: false,
      pinState: EMPTY_NATIVE_WINDOW_PIN,
    });
    expect(step1.hiddenEarlierCount).toBe(42);
    expect(withTools[step1.hiddenEarlierCount]?.entry?.id).toBe('u_14');

    // Toggling showToolActivity=false must pin u_14 (index 28) instead of dropping to 12 and mounting turns 6..13.
    const step2 = resolveStableHistoryStart({
      blocks: withoutTools,
      defaultHidden: 12,
      scopeKey: 'local:session-30',
      prefKey: '0:0:1',
      activeJumpTarget: false,
      pinState: step1.nextPinState,
    });
    expect(step2.hiddenEarlierCount).toBe(28);
    expect(withoutTools[step2.hiddenEarlierCount]?.entry?.id).toBe('u_14');

    // Toggling showToolActivity=true restores index 42 (still pinned on u_14).
    const step3 = resolveStableHistoryStart({
      blocks: withTools,
      defaultHidden: 42,
      scopeKey: 'local:session-30',
      prefKey: '1:0:1',
      activeJumpTarget: false,
      pinState: step2.nextPinState,
    });
    expect(step3.hiddenEarlierCount).toBe(42);
    expect(withTools[step3.hiddenEarlierCount]?.entry?.id).toBe('u_14');

    // Explicit expandHistory clears pin so defaultHidden = 0 takes effect.
    const step4 = resolveStableHistoryStart({
      blocks: withoutTools,
      defaultHidden: 0,
      scopeKey: 'local:session-30',
      prefKey: '0:0:1',
      activeJumpTarget: false,
      pinState: EMPTY_NATIVE_WINDOW_PIN,
    });
    expect(step4.hiddenEarlierCount).toBe(0);
    expect(withoutTools[step4.hiddenEarlierCount]?.entry?.id).toBe('u_0');
  });
});
