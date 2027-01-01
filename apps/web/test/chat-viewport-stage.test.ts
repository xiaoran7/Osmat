/**
 * Osmat — Chat Viewport Stage & Scroll State Machine Regression Suite (`chat-viewport-stage.test.ts`).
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
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  BOTTOM_EPSILON_PX,
  computeAwayFromBottomState,
  DETAIL_CLICK_SELECTOR,
  DETAIL_SCROLL_SELECTOR,
  groupVisibleIntoTurns,
  isBrowserShrinkClamp,
  MOBILE_COMPOSER_FOLD_DIST_PX,
  MOBILE_COMPOSER_UNFOLD_DIST_PX,
  resolveBottomEpsilon,
  resolveMobileComposerFolded,
  resolveReadingTop,
  shouldPauseFollowForClick,
  shouldPauseFollowForInnerScroll,
} from '../src/utils/chatViewportStage';
import {
  clearScrollPositions, readHistoryStart, readMessageAnchor, readScrollPosition, resetScrollMapCacheForTest, saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

describe('@osmat/web Chat Viewport Stage & Scroll Pacing', () => {
  it('remembers the visible message and discards only relay positions when switching services', () => {
    const anchor = { id: 17, offset: -34.5 };
    saveScrollPosition('local:kept', 203, 8);
    saveScrollPosition('dovet:first', 2400, undefined, anchor);
    saveScrollPosition('dovet:second', 0, undefined, { id: 1, offset: 10 });
    expect(readMessageAnchor('dovet:first')).toEqual(anchor);
    clearScrollPositions('dovet:');
    expect(readMessageAnchor('dovet:first')).toBeUndefined();
    expect(readScrollPosition('dovet:second')).toBeNull();
    expect(readHistoryStart('local:kept')).toBe(8);
  });

  it('keeps a tool row and its history window together for the same session', () => {
    const tool = { id: 'tool:call-a-17', offset: -32 };
    saveScrollPosition('ah:runner::work', 280, 5, tool);
    expect(readMessageAnchor('ah:runner::work')).toEqual(tool);
    expect(readHistoryStart('ah:runner::work')).toBe(5);
    saveScrollPosition('ah:runner::work', null);
    expect(readMessageAnchor('ah:runner::work')).toBeUndefined();
  });

  it('restores an explicit scroll to the top independently of another conversation', () => {
    saveScrollPosition('ah:first', 0);
    saveScrollPosition('ah:second', 452);
    expect(readScrollPosition('ah:first')).toBe(0);
    expect(readScrollPosition('ah:second')).toBe(452);
  });

  it('forgets the old reading position when jumping back to live output', () => {
    saveScrollPosition('ah:live', 130);
    saveScrollPosition('ah:live', null);
    expect(readScrollPosition('ah:live')).toBeNull();
  });

  it('keeps the start of expanded history with its scroll offset until following resumes', () => {
    saveScrollPosition('local:reading', 0, 0);
    saveScrollPosition('local:other', 350, 12);
    expect(readHistoryStart('local:reading')).toBe(0);
    expect(readScrollPosition('local:other')).toBe(350);
    expect(readHistoryStart('local:other')).toBe(12);
    saveScrollPosition('local:reading', null);
    expect(readHistoryStart('local:reading')).toBeUndefined();
  });

  it('maintains stable turn keys across windowed history expansion and optimistic confirmation', () => {
    const entries = [
      { id: 'u0', kind: 'user' },
      { id: 'a0', kind: 'assistant' },
      { id: 'u1', kind: 'user' },
      { id: 'a1', kind: 'assistant' },
      { id: 'u2', kind: 'user' },
    ];
    const sliced = groupVisibleIntoTurns(entries, 2, (e) => e.kind === 'user');
    expect(sliced.latestUserTurnIndex).toBe(2);
    expect(sliced.turns.map((t) => t.key)).toEqual(['turn-1', 'turn-2']);

    const full = groupVisibleIntoTurns(entries, 0, (e) => e.kind === 'user');
    expect(full.turns.map((t) => t.key)).toEqual(['turn-0', 'turn-1', 'turn-2']);
  });

  it('keeps a slow upward scroll paused across snapshots and resumes only at the bottom', () => {
    let saved: number | null = null;
    for (let top = 999; top >= 936; top--) {
      saved = resolveReadingTop(saved, top + 1, top, 1000);
      expect(saved).toBe(top);
    }
    expect(resolveReadingTop(saved, 936, 936, 1500)).toBe(936);
    expect(resolveReadingTop(saved, 936, 1488, 1500)).toBe(1488);
    expect(resolveReadingTop(1488, 1488, 1499.7, 1500)).toBeNull();
  });

  it('retains the reading target when partial history clamps the viewport, including after reload', () => {
    expect(resolveReadingTop(944, 944, 300, 300)).toBe(944);
    expect(resolveReadingTop(944, 0, 0, 0)).toBe(944);
    expect(resolveReadingTop(944, 0, 0, 1000)).toBe(944);
    expect(resolveReadingTop(944, 300, 210, 300)).toBe(210);
    expect(resolveReadingTop(0, 0, 0, 1000)).toBe(0);
  });

  it('keeps following when content grows or shrinks at the bottom', () => {
    expect(resolveReadingTop(null, 1000, 1000, 1200)).toBeNull();
    expect(resolveReadingTop(null, 1000, 800, 800)).toBeNull();
  });

  it('applies hysteresis only to the jump button', () => {
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_ENTER_PX + 1, wasAway: false })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX + 10, wasAway: true })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX - 1, wasAway: true })).toBe(false);
  });

  it('computes a zoom-aware bottom epsilon with safe fallbacks for invalid zoom values', () => {
    expect(BOTTOM_EPSILON_PX).toBe(2);
    expect(resolveBottomEpsilon()).toBe(2);
    expect(resolveBottomEpsilon(1)).toBe(2);
    expect(resolveBottomEpsilon(1.25)).toBe(2);
    expect(resolveBottomEpsilon(0.75)).toBe(3);
    expect(resolveBottomEpsilon(0.5)).toBe(4);
    expect(resolveBottomEpsilon(0)).toBe(BOTTOM_EPSILON_PX);
    expect(resolveBottomEpsilon(-1)).toBe(BOTTOM_EPSILON_PX);
    expect(resolveBottomEpsilon(Number.NaN)).toBe(BOTTOM_EPSILON_PX);
  });

  it('resumes live follow when 125% CSS zoom leaves a 1.2px bottom residual', () => {
    const epsilon125 = resolveBottomEpsilon(1.25);
    expect(resolveReadingTop(1488, 1488, 1498.8, 1500, epsilon125)).toBeNull();
    expect(resolveReadingTop(2490, 2490, 2581.8, 2583, epsilon125)).toBeNull();
    // A 1px upward scroll from maxTop must still pause follow instead of snapping back.
    expect(resolveReadingTop(null, 1500, 1499, 1500, epsilon125)).toBe(1499);
  });

  it('retains saved reading target on clamped partial-history snapshots at 125% zoom', () => {
    const epsilon125 = resolveBottomEpsilon(1.25);
    expect(resolveReadingTop(944, 944, 298.8, 300, epsilon125)).toBe(944);
    expect(resolveReadingTop(944, 300, 298.8, 300, epsilon125)).toBe(298.8);
  });

  it('pauses follow for vertically overflowing inner blocks even at the bottom edge, while ignoring horizontal-only scrolls', () => {
    // Vertically overflowing tool/thinking/code block ALWAYS pauses follow (including at the live edge).
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 480, clientHeight: 240 })).toBe(true);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 242, clientHeight: 240 })).toBe(true);

    // Pure horizontal scroll with no vertical overflow (<= 1px rounding tolerance) does not pause follow.
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 240, clientHeight: 240 })).toBe(false);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 241, clientHeight: 240 })).toBe(false);

    // Disclosure click selectors include summary/aria-expanded, while scroll excludes them.
    expect(DETAIL_CLICK_SELECTOR).toContain('summary');
    expect(DETAIL_CLICK_SELECTOR).toContain('button[aria-expanded]:not([aria-haspopup])');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.md-code-card');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.ah-activity-unified');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.cds-thinking');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.remote-bg-tasks-block');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.remote-md-table-wrapper');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.ah-swarm-board-list');
    expect(DETAIL_SCROLL_SELECTOR).not.toContain('summary');
  });

  it('pauses follow only for disclosure controls and tool activity tabs, not Copy/Wrap/Quote or inert card clicks', () => {
    interface MockNode {
      tag: string;
      classes?: string[];
      attrs?: Record<string, string>;
      parent?: MockNode;
    }

    const matchesSimple = (node: MockNode, simple: string): boolean => {
      for (const neg of simple.matchAll(/:not\(([^)]+)\)/g)) {
        if (matchesSimple(node, neg[1].trim())) return false;
      }
      const base = simple.replace(/:not\([^)]+\)/g, '');
      const tagMatch = base.match(/^[a-zA-Z0-9-]+/);
      if (tagMatch && node.tag.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      for (const cls of base.match(/\.[a-zA-Z0-9_-]+/g) ?? []) {
        if (!(node.classes ?? []).includes(cls.slice(1))) return false;
      }
      for (const attr of base.match(/\[[^\]]+\]/g) ?? []) {
        const eq = attr.indexOf('=');
        if (eq === -1) {
          if (!node.attrs || !(attr.slice(1, -1) in node.attrs)) return false;
        } else {
          const val = attr.slice(eq + 1, -1).replace(/^["']|["']$/g, '');
          if (node.attrs?.[attr.slice(1, eq)] !== val) return false;
        }
      }
      return true;
    };

    const matchesComplex = (node: MockNode, complex: string): boolean => {
      const parts = complex.trim().split(/\s+/);
      if (!matchesSimple(node, parts[parts.length - 1])) return false;
      let cursor = node.parent;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cursor && !matchesSimple(cursor, parts[i])) cursor = cursor.parent;
        if (!cursor) return false;
        cursor = cursor.parent;
      }
      return true;
    };

    const makeEl = (node: MockNode): Pick<Element, 'closest'> => ({
      closest(selector: string): Element | null {
        const clauses = selector.split(',').map((s) => s.trim()).filter(Boolean);
        let cursor: MockNode | undefined = node;
        while (cursor) {
          if (clauses.some((clause) => matchesComplex(cursor!, clause))) {
            return cursor as unknown as Element;
          }
          cursor = cursor.parent;
        }
        return null;
      },
    });

    const codeCard: MockNode = { tag: 'div', classes: ['md-code-card'] };
    const activityCard: MockNode = { tag: 'div', classes: ['ah-activity-unified'] };
    const thinkingCard: MockNode = { tag: 'div', classes: ['cds-thinking', 'ah-thinking-accordion'] };
    const bgTasksBlock: MockNode = { tag: 'div', classes: ['remote-bg-tasks-block'] };

    // Positive: disclosure controls, tool activity tabs, and branch pagers (including nested child spans/SVGs) pause follow.
    expect(DETAIL_CLICK_SELECTOR).toBe('summary, button[aria-expanded]:not([aria-haspopup]), .ah-activity-unified [role="tab"], .msg-branch-pager button, .ah-activity-progressive-btn, .ah-diff-more-row button, button[data-code-preview-toggle], .ah-tool-output-reveal-btn, .compare-expand-btn, .compare-layout-btn, .compare-mobile-tab, .compare-fold-btn, .compare-promote-btn');
    expect(shouldPauseFollowForClick(makeEl({ tag: 'summary' }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['remote-card-mini-copy'], attrs: { 'aria-expanded': 'false' }, parent: codeCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'svg',
      parent: { tag: 'button', classes: ['cds-thinking-toggle'], attrs: { 'aria-expanded': 'false' }, parent: thinkingCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['ah-activity-unified-main'], attrs: { 'aria-expanded': 'true' }, parent: activityCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-bg-tasks-trigger'],
      attrs: { 'aria-expanded': 'false' },
      parent: bgTasksBlock,
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['ah-activity-subtab'], attrs: { role: 'tab', 'aria-selected': 'false' }, parent: activityCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'button', classes: ['msg-translation-toggle'], attrs: { 'aria-expanded': 'false' } }))).toBe(true);

    // Negative: popup menu triggers (aria-haspopup), non-disclosure actions, and inert content keep live follow active.
    expect(shouldPauseFollowForClick(makeEl({ tag: 'button', classes: ['msg-action-btn'], attrs: { 'aria-expanded': 'false', 'aria-haspopup': 'menu' } }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'svg', parent: { tag: 'button', classes: ['msg-action-btn'], attrs: { 'aria-expanded': 'true', 'aria-haspopup': 'menu' } } }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['remote-card-mini-copy'], parent: codeCard },
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-card-mini-copy'],
      attrs: { 'aria-pressed': 'false' },
      parent: codeCard,
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['cds-thinking-copy'], parent: thinkingCard },
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-quote-btn'],
      parent: activityCard,
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'code', parent: { tag: 'pre', parent: codeCard } }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'div', parent: activityCard }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'p', parent: thinkingCard }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'span', parent: bgTasksBlock }))).toBe(false);
    expect(shouldPauseFollowForClick(null)).toBe(false);
    expect(shouldPauseFollowForClick(undefined)).toBe(false);
  });

  it('detects browser shrink clamps with zoom-aware epsilon without matching normal upward scroll or initial mount', () => {
    expect(isBrowserShrinkClamp(5639, 3905, 3905)).toBe(true);
    expect(isBrowserShrinkClamp(944, 298.8, 300, resolveBottomEpsilon(1.25))).toBe(true);
    expect(isBrowserShrinkClamp(1000, 999, 1000)).toBe(false);
    expect(isBrowserShrinkClamp(0, 0, 300)).toBe(false);
    expect(isBrowserShrinkClamp(300, 210, 300)).toBe(false);
  });
});

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createMockScrollHost(initial: { clientHeight: number; scrollHeight: number; scrollTop: number; cards: MockCardSpec[] }) {
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  let cards = initial.cards.map((c) => ({ ...c }));
  const listeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];

  const makeCardEl = (card: MockCardSpec) => ({
    dataset: { messageId: card.id },
    offsetHeight: card.height,
    getBoundingClientRect: () => ({
      top: card.docTop - scrollTop,
      bottom: card.docTop - scrollTop + card.height,
      height: card.height,
    }),
  });

  const host = {
    clientHeight: initial.clientHeight,
    clientWidth: 1000,
    offsetWidth: 1000,
    get scrollHeight() { return scrollHeight; },
    set scrollHeight(v: number) { scrollHeight = v; },
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) {
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    style: { overflowAnchor: '', setProperty: () => {} },
    getBoundingClientRect: () => ({ top: 0, bottom: initial.clientHeight, height: initial.clientHeight }),
    querySelector: (selector: string) => {
      if (selector === '[data-message-id]') return cards[0] ? makeCardEl(cards[0]) : null;
      const m = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (m) {
        const found = cards.find((c) => c.id === m[1]);
        return found ? makeCardEl(found) : null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => (selector === '[data-message-id]' ? cards.map(makeCardEl) : []),
    addEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) => {
      listeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) });
    },
    removeEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const idx = listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatchCapture(type: string, target: unknown) {
      const evt = { target } as unknown as Event;
      for (const l of listeners) {
        if (l.type === type && l.capture) l.fn(evt);
      }
    },
    shrinkLayout(nextScrollHeight: number, nextCards: MockCardSpec[]) {
      scrollHeight = nextScrollHeight;
      cards = nextCards.map((c) => ({ ...c }));
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      if (scrollTop > maxTop) scrollTop = maxTop;
    },
    setCards(nextCards: MockCardSpec[]) {
      cards = nextCards.map((c) => ({ ...c }));
    },
  };

  return host;
}

function mountViewportStage(getHost: () => ReturnType<typeof createMockScrollHost>, sessionScopeKey: string) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => getHost() as unknown as HTMLElement;
  let contentVersion = 1;

  const render = (overrides?: Partial<{ contentVersion: number; hasItems: boolean; isLoading: boolean }>) => {
    if (overrides?.contentVersion !== undefined) contentVersion = overrides.contentVersion;
    activeHarness = harness;
    harness.cursor = 0;
    harness.pendingEffects = [];
    try {
      const result = useOsmatChatViewportStage({
        getScrollHost,
        sessionScopeKey,
        hasItems: overrides?.hasItems ?? true,
        isLoading: overrides?.isLoading ?? false,
        contentVersion,
      });
      const prevStates = [...harness.states];
      for (const eff of harness.pendingEffects) {
        const prev = harness.effects[eff.index];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          const cleanup = eff.create();
          harness.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      }
      if (harness.states.some((v, i) => !Object.is(v, prevStates[i]))) {
        harness.cursor = 0;
        harness.pendingEffects = [];
        return useOsmatChatViewportStage({
          getScrollHost,
          sessionScopeKey,
          hasItems: overrides?.hasItems ?? true,
          isLoading: overrides?.isLoading ?? false,
          contentVersion,
        });
      }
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

describe('@osmat/web useOsmatChatViewportStage shrink-clamp restoration & release', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalElement = (globalThis as { Element?: unknown }).Element;

  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    if (originalCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
    else (globalThis as { CSS?: unknown }).CSS = originalCSS;
    if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
    else (globalThis as { Element?: unknown }).Element = originalElement;
  });

  it('restores the anchored message on a browser shrink clamp when restoredTop stays above bottom', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:shrink-restore';
    saveScrollPosition(scope, 5639, 0, { id: 'a_29', offset: -287 });
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 6799,
      scrollTop: 5639,
      cards: [{ id: 'a_29', docTop: 5352, height: 600 }],
    });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render();

    // Content above a_29 shrinks by 1994px; browser clamps scrollTop from 5639 to 3905.
    host.shrinkLayout(4805, [{ id: 'a_29', docTop: 3358, height: 600 }]);
    expect(host.scrollTop).toBe(3905);

    const after = mounted.render({ contentVersion: 2 });
    expect(host.scrollTop).toBe(3645);
    expect(3358 - host.scrollTop).toBe(-287);
    expect(readScrollPosition(scope)).toBe(3645);
    expect(after.showScrollToBottom).toBe(true);
    mounted.unmount();
  });

  it('clamps saved readingTop to maxTop instead of hijacking to live follow on shrink clamp', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:shrink-bottom-clamp';
    saveScrollPosition(scope, 5639, 0, { id: 'a_29', offset: -287 });
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 6799,
      scrollTop: 5639,
      cards: [{ id: 'a_29', docTop: 5352, height: 600 }],
    });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render();

    // Collapsing disclosures shrinks maxTop to 3905 and leaves a_29 at -148px (restoredTop = 4044 > 3905).
    host.shrinkLayout(4805, [{ id: 'a_29', docTop: 3757, height: 600 }]);
    const clamped = mounted.render({ contentVersion: 2 });
    expect(readScrollPosition(scope)).toBe(3905);
    expect(clamped.showScrollToBottom).toBe(false);

    // Subsequent 220px append keeps detached reading position and surfaces JumpToLatest.
    host.scrollHeight = 5025;
    const afterAppend = mounted.render({ contentVersion: 3 });
    expect(host.scrollTop).toBe(3905);
    expect(afterAppend.showScrollToBottom).toBe(true);
    mounted.unmount();
  });

  it('retains clamp-safe detached reading when a visibility toggle removes the anchored card on a shrink clamp', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:shrink-removed-anchor';
    saveScrollPosition(scope, 5639, 0, { id: 'tool_28', offset: -120 });
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 6799,
      scrollTop: 5639,
      cards: [
        { id: 'tool_28', docTop: 5519, height: 400 },
        { id: 'a_29', docTop: 5919, height: 500 },
      ],
    });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render();

    // Toggling off showToolActivity removes tool_28 while a_29 remains rendered.
    host.shrinkLayout(4805, [{ id: 'a_29', docTop: 4200, height: 500 }]);
    const clamped = mounted.render({ contentVersion: 2 });
    expect(readScrollPosition(scope)).toBe(3905);
    expect(clamped.showScrollToBottom).toBe(false);

    host.scrollHeight = 5025;
    const afterAppend = mounted.render({ contentVersion: 3 });
    expect(host.scrollTop).toBe(3905);
    expect(afterAppend.showScrollToBottom).toBe(true);
    mounted.unmount();
  });

  it('retains saved readingTop during partial-history reload until the anchored card mounts', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:partial-reload';
    saveScrollPosition(scope, 944, 0, { id: 'a_20', offset: -40 });
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 1200,
      scrollTop: 0,
      cards: [{ id: 'a_0', docTop: 0, height: 300 }],
    });
    const mounted = mountViewportStage(() => host, scope);
    mounted.render();

    // Initial mount at top=0 with partial history (maxTop=300) must retain saved=944.
    expect(host.scrollTop).toBe(300);
    expect(readScrollPosition(scope)).toBe(944);

    // Full history hydrates and mounts a_20; viewport restores exact anchor offset.
    host.scrollHeight = 2100;
    host.setCards([
      { id: 'a_0', docTop: 0, height: 300 },
      { id: 'a_20', docTop: 984, height: 400 },
    ]);
    mounted.render({ contentVersion: 2 });
    expect(host.scrollTop).toBe(1024);
    expect(984 - host.scrollTop).toBe(-40);
    mounted.unmount();
  });

  it('pauses live follow on vertical scroll in .remote-md-table-wrapper and .ah-swarm-board-list, ignoring horizontal-only table scroll', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    class MockScrollEl {
      constructor(
        public classes: string[],
        public scrollHeight: number,
        public clientHeight: number,
      ) {}
      closest(selector: string) {
        const matched = selector.split(',').some((clause) => {
          const trimmed = clause.trim();
          return trimmed.startsWith('.') && this.classes.includes(trimmed.slice(1));
        });
        return matched ? this : null;
      }
    }
    (globalThis as { Element?: unknown }).Element = MockScrollEl;

    const runCase = (scope: string, target: MockScrollEl) => {
      const host = createMockScrollHost({
        clientHeight: 900,
        scrollHeight: 1900,
        scrollTop: 1000,
        cards: [{ id: 'a_1', docTop: 1100, height: 800 }],
      });
      const mounted = mountViewportStage(() => host, scope);
      mounted.render();
      host.dispatchCapture('scroll', target);
      const savedAfterScroll = readScrollPosition(scope);
      host.scrollHeight = 2140;
      mounted.render({ contentVersion: 2 });
      const topAfterGrow = host.scrollTop;
      mounted.unmount();
      return { savedAfterScroll, topAfterGrow };
    };

    const verticalTable = runCase('local:inner-table-v', new MockScrollEl(['remote-md-table-wrapper'], 420, 200));
    expect(verticalTable.savedAfterScroll).toBe(1000);
    expect(verticalTable.topAfterGrow).toBe(1000);

    const verticalSwarm = runCase('local:inner-swarm-v', new MockScrollEl(['ah-swarm-board-list'], 360, 220));
    expect(verticalSwarm.savedAfterScroll).toBe(1000);
    expect(verticalSwarm.topAfterGrow).toBe(1000);

    const horizontalTable = runCase('local:inner-table-h', new MockScrollEl(['remote-md-table-wrapper'], 200, 200));
    expect(horizontalTable.savedAfterScroll).toBeNull();
    expect(horizontalTable.topAfterGrow).toBe(1240);
  });
});

describe('@osmat/web resolveMobileComposerFolded hysteresis', () => {
  function simulateUpwardSteps(options: {
    scrollHeight: number;
    unfoldedClientHeight: number;
    dockDeltaPx: number;
    stepPx: number;
    totalUpPx: number;
  }) {
    let clientHeight = options.unfoldedClientHeight;
    let curTop = options.scrollHeight - clientHeight;
    let prevTop = curTop;
    let folded = false;
    const states: boolean[] = [];
    let bounces = 0;

    const steps = Math.floor(options.totalUpPx / options.stepPx);
    for (let i = 0; i < steps; i++) {
      prevTop = curTop;
      curTop = Math.max(0, curTop - options.stepPx);
      const distToBottom = options.scrollHeight - curTop - clientHeight;
      const next = resolveMobileComposerFolded({
        folded,
        prevTop,
        curTop,
        distToBottom,
        promptFocused: false,
      });
      if (folded && !next) bounces++;
      if (next !== folded) {
        clientHeight = next
          ? options.unfoldedClientHeight + options.dockDeltaPx
          : options.unfoldedClientHeight;
        folded = next;
      }
      states.push(folded);
    }
    return { folded, bounces, states };
  }

  it('produces zero bounces across 150px and 250px of 25px upward steps from bottom with 96px dock delta', () => {
    const up150 = simulateUpwardSteps({
      scrollHeight: 2400,
      unfoldedClientHeight: 634,
      dockDeltaPx: 96,
      stepPx: 25,
      totalUpPx: 150,
    });
    expect(up150.bounces).toBe(0);
    expect(up150.folded).toBe(false);

    const up250 = simulateUpwardSteps({
      scrollHeight: 2400,
      unfoldedClientHeight: 634,
      dockDeltaPx: 96,
      stepPx: 25,
      totalUpPx: 250,
    });
    expect(up250.bounces).toBe(0);
    expect(up250.folded).toBe(true);
    expect(up250.states.filter(Boolean).length).toBeGreaterThan(0);
  });

  it('does not bounce even when a taller dock causes a >= 140px clientHeight jump pushing distToBottom <= 48px', () => {
    const up250 = simulateUpwardSteps({
      scrollHeight: 2400,
      unfoldedClientHeight: 590,
      dockDeltaPx: 140,
      stepPx: 25,
      totalUpPx: 250,
    });
    expect(up250.bounces).toBe(0);
    expect(up250.folded).toBe(true);

    // Even a stationary or upward scroll event while distToBottom <= 48 stays folded.
    expect(
      resolveMobileComposerFolded({
        folded: true,
        prevTop: 1200,
        curTop: 1200,
        distToBottom: MOBILE_COMPOSER_UNFOLD_DIST_PX - 10,
        promptFocused: false,
      }),
    ).toBe(true);
    expect(
      resolveMobileComposerFolded({
        folded: true,
        prevTop: 1200,
        curTop: 1180,
        distToBottom: MOBILE_COMPOSER_UNFOLD_DIST_PX - 5,
        promptFocused: false,
      }),
    ).toBe(true);
  });

  it('unfolds smoothly on slow downward return to bottom and on fast downward scroll (> 20px)', () => {
    // Slow downward scroll still above bottom band stays folded.
    expect(
      resolveMobileComposerFolded({
        folded: true,
        prevTop: 1200,
        curTop: 1210,
        distToBottom: MOBILE_COMPOSER_UNFOLD_DIST_PX + 20,
        promptFocused: false,
      }),
    ).toBe(true);

    // Slow downward scroll entering distToBottom <= 48 unfolds.
    expect(
      resolveMobileComposerFolded({
        folded: true,
        prevTop: 1210,
        curTop: 1220,
        distToBottom: MOBILE_COMPOSER_UNFOLD_DIST_PX,
        promptFocused: false,
      }),
    ).toBe(false);

    // Fast downward scroll (> 20px) far from bottom unfolds.
    expect(
      resolveMobileComposerFolded({
        folded: true,
        prevTop: 800,
        curTop: 821,
        distToBottom: 500,
        promptFocused: false,
      }),
    ).toBe(false);
  });

  it('respects the focused prompt guard and keeps short conversations unfolded', () => {
    // Focused prompt never folds on upward scroll.
    expect(
      resolveMobileComposerFolded({
        folded: false,
        prevTop: 1000,
        curTop: 950,
        distToBottom: MOBILE_COMPOSER_FOLD_DIST_PX + 100,
        promptFocused: true,
      }),
    ).toBe(false);

    // Short conversation with maxTop < 160px stays unfolded across full upward scroll.
    const shortChat = simulateUpwardSteps({
      scrollHeight: 770,
      unfoldedClientHeight: 634,
      dockDeltaPx: 96,
      stepPx: 25,
      totalUpPx: 136,
    });
    expect(shortChat.bounces).toBe(0);
    expect(shortChat.folded).toBe(false);
  });
});
