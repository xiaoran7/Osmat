/**
 * Osmat Web — Multi-Model Compare Viewport, Card Isolation & rAF Batching Regression Suite
 * (`multimodel-compare-viewport.test.ts`).
 * Covers:
 * 1. Live compare submission reset from scrolled-up state
 * 2. `.compare-card-body` inner scroll pause & compare control click pause
 * 3. Historical expand / 2x2 Grid / fold anchor preservation & `[data-message-id]` / `jumpToMessage`
 * 4. `CompareCard` memoization & sibling render isolation + `MarkdownView` streaming mode
 * 5. `createCompareDeltaBatcher` / `applyCompareBatchedDeltas` rAF batching, immediate terminal flush, and abort cancel
 * 6. `createCopyFeedbackController` + `copyTextUniversal` unmount timer cleanup
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, SessionTreeEntry } from '@osmat/protocol';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

const hookBox = vi.hoisted(() => ({ current: null as HookHarness | null, highlightCalls: 0 }));

vi.mock('../src/components/MarkdownExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/MarkdownExtras')>();
  return {
    ...actual,
    highlightCodeTokens(code: string, cleanLang: string) {
      hookBox.highlightCalls += 1;
      return actual.highlightCodeTokens(code, cleanLang);
    },
  };
});

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = hookBox.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = hookBox.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = hookBox.current;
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
      const h = hookBox.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { findMessageCard } from '../src/utils/chatViewportAnchors';
import {
  DETAIL_CLICK_SELECTOR,
  DETAIL_SCROLL_SELECTOR,
  shouldPauseFollowForClick,
  shouldPauseFollowForInnerScroll,
} from '../src/utils/chatViewportStage';
import {
  clearScrollPositions,
  resetScrollMapCacheForTest,
  saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { locateActiveFindMark } from '../src/utils/timelineFindIndex';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';
import {
  CompareCard,
  getCompareShellAnchorId,
  MultiModelCompareGroup,
  type HistoricalCompareGroup,
} from '../src/components/MultiModelCompareGroup';
import { createCopyFeedbackController } from '../src/components/AgentHubMessageCard';
import {
  applyCompareBatchedDeltas,
  applyCompareSseEvent,
  createCompareDeltaBatcher,
} from '../src/state/compareRunActions';
import type { ActiveCompareRun } from '../src/types/product';

class FakeElement {
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty: () => {} };
  scrollTop = 0;
  scrollHeight = 1000;
  clientHeight = 500;
  offsetWidth = 800;
  clientWidth = 800;
  offsetHeight = 120;
  top = 0;
  height = 120;
  private matchedSelectors = new Set<string>();
  private listeners = new Map<string, Set<(e: Event) => void>>();
  cards = new Map<string, FakeElement>();

  constructor(matchedSelectors: string[] = []) {
    for (const sel of matchedSelectors) this.matchedSelectors.add(sel);
  }

  getBoundingClientRect() {
    return {
      top: this.top,
      bottom: this.top + this.height,
      left: 0,
      right: this.clientWidth,
      width: this.clientWidth,
      height: this.height,
    };
  }

  closest(selector: string) {
    const parts = selector.split(',').map((s) => s.trim());
    return parts.some((p) => this.matchedSelectors.has(p)) ? this : null;
  }

  querySelector(selector: string) {
    const m = /\[data-message-id="([^"]+)"\]/.exec(selector);
    if (m) return this.cards.get(m[1]!) ?? null;
    if (selector === '[data-message-id]') return this.cards.values().next().value ?? null;
    return null;
  }

  querySelectorAll(selector: string) {
    if (selector === '[data-message-id]') return Array.from(this.cards.values());
    return [];
  }

  addEventListener(type: string, fn: (e: Event) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: { target: unknown }) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event as unknown as Event);
    }
  }

  scrollTo(opts: { top?: number }) {
    if (typeof opts.top === 'number') this.scrollTop = opts.top;
  }
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderHook<T>(h: HookHarness, run: () => T): T {
  hookBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    const result = run();
    for (const eff of h.pendingEffects) {
      const prev = h.effects[eff.index];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        prev?.cleanup?.();
        const cleanup = eff.create();
        h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    }
    return result;
  } finally {
    hookBox.current = null;
  }
}

function cleanupHarness(h: HookHarness) {
  for (const eff of h.effects) eff?.cleanup?.();
}

const SAMPLE_MODELS: ModelDescriptor[] = [
  { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic' },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google' },
];
const MODEL_BY_ID = new Map(SAMPLE_MODELS.map((m) => [m.id, m]));

function makeLiveCompareRun(): ActiveCompareRun {
  return {
    compareGroupId: 'cmp_live_1',
    sessionId: 'sess_1',
    userEntryId: 'u_live_1',
    prompt: 'Compare models',
    startedAtMs: 1000,
    targets: [
      {
        runId: 'run_a',
        modelId: 'claude-sonnet-4',
        targetIndex: 0,
        status: 'streaming',
        entryId: 'a_live_1',
        thinkingText: '',
        assistantText: '```ts\nconst x = 1;\n',
        activeTools: [],
        startedAtMs: 1000,
        durationMs: null,
        ttftMs: null,
        usage: null,
      },
      {
        runId: 'run_b',
        modelId: 'gpt-4o',
        targetIndex: 1,
        status: 'streaming',
        entryId: 'a_live_2',
        thinkingText: '',
        assistantText: 'Sibling B initial',
        activeTools: [],
        startedAtMs: 1000,
        durationMs: null,
        ttftMs: null,
        usage: null,
      },
      {
        runId: 'run_c',
        modelId: 'gemini-2.5-pro',
        targetIndex: 2,
        status: 'completed',
        entryId: 'a_live_3',
        thinkingText: '',
        assistantText: '```ts\nexport const done = true;\n```',
        activeTools: [],
        startedAtMs: 1000,
        durationMs: 900,
        ttftMs: 120,
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    ],
  };
}

afterEach(() => {
  hookBox.current = null;
  hookBox.highlightCalls = 0;
  vi.useRealTimers();
  clearScrollPositions();
  resetScrollMapCacheForTest();
});

describe('Compare viewport stage pause selectors & live compare reset', () => {
  it('pauses outer follow on compare control clicks and overflowing .compare-card-body scroll', () => {
    expect(DETAIL_SCROLL_SELECTOR).toContain('.compare-card-body');
    for (const cls of [
      '.compare-expand-btn',
      '.compare-layout-btn',
      '.compare-mobile-tab',
      '.compare-fold-btn',
      '.compare-promote-btn',
    ]) {
      expect(DETAIL_CLICK_SELECTOR).toContain(cls);
      const target = new FakeElement([cls]);
      expect(shouldPauseFollowForClick(target as unknown as Element)).toBe(true);
    }

    // Non-disclosure copy button should not pause follow
    const copyBtn = new FakeElement(['.btn-subtle']);
    expect(shouldPauseFollowForClick(copyBtn as unknown as Element)).toBe(false);

    // Vertically overflowing .compare-card-body pauses; non-overflowing does not
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 1560, clientHeight: 520 })).toBe(true);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 520, clientHeight: 520 })).toBe(false);
  });

  it('resets scrolled-up viewport to bottom on live compare submission and pauses on .compare-card-body scroll', () => {
    const prevElement = globalThis.Element;
    (globalThis as unknown as { Element: unknown }).Element = FakeElement;
    const host = new FakeElement();
    host.scrollHeight = 4000;
    host.clientHeight = 800;
    host.scrollTop = 250;
    saveScrollPosition('local:sess_cmp', 250);

    const getScrollHost = () => host as unknown as HTMLElement;
    const h = createHarness();
    try {
      // Initial render: user is scrolled up (distFromBottom = 2950)
      renderHook(h, () =>
        useOsmatChatViewportStage({
          getScrollHost,
          sessionScopeKey: 'local:sess_cmp',
          hasItems: true,
          isLoading: false,
          contentVersion: '20:0:0::',
          submission: undefined,
        }),
      );
      expect(host.scrollTop).toBe(250);

      // Submit live compare run: submission changes to compareGroupId -> resets distFromBottom to 0
      const stage = renderHook(h, () =>
        useOsmatChatViewportStage({
          getScrollHost,
          sessionScopeKey: 'local:sess_cmp',
          hasItems: true,
          isLoading: false,
          contentVersion: '20:0:1:cmp_live_1:streaming,streaming',
          submission: 'cmp_live_1',
        }),
      );
      expect(host.scrollHeight - host.clientHeight - host.scrollTop).toBe(0);

      // While at bottom, user scrolls inside an overflowing .compare-card-body -> pauses outer follow
      const cardBody = new FakeElement(['.compare-card-body']);
      cardBody.scrollHeight = 1600;
      cardBody.clientHeight = 520;
      const topBeforeInnerScroll = host.scrollTop;
      host.dispatch('scroll', { target: cardBody });

      // Sibling model streams new tokens growing outer scrollHeight -> outer scrollTop must NOT snap down
      host.scrollHeight = 4600;
      stage.notifyStreamingFrame();
      expect(host.scrollTop).toBe(topBeforeInnerScroll);
    } finally {
      cleanupHarness(h);
      (globalThis as unknown as { Element: unknown }).Element = prevElement;
    }
  });

  it('preserves reading anchor across historical compare expand/grid/fold and supports jumpToMessage', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: true }),
    };
    const host = new FakeElement();
    host.scrollHeight = 3000;
    host.clientHeight = 800;
    host.scrollTop = 1000;
    host.top = 0;
    saveScrollPosition('local:sess_hist', 1000);

    const cardA1 = new FakeElement();
    cardA1.dataset.messageId = 'a_10_m1';
    cardA1.top = 200;
    cardA1.height = 140;
    cardA1.offsetHeight = 140;
    host.cards.set('a_10_m1', cardA1);

    const cardA2 = new FakeElement();
    cardA2.dataset.messageId = 'a_10_m2';
    cardA2.top = 240;
    cardA2.height = 140;
    cardA2.offsetHeight = 140;
    host.cards.set('a_10_m2', cardA2);

    const h = createHarness();
    try {
      const stage = renderHook(h, () =>
        useOsmatChatViewportStage({
          getScrollHost: () => host as unknown as HTMLElement,
          sessionScopeKey: 'local:sess_hist',
          hasItems: true,
          isLoading: false,
          contentVersion: '20:0:0::',
        }),
      );

      // Capture anchor before expanding compare group
      stage.keepAnchorPosition({ preferredId: 'a_10_m1', sourceId: 'a_10_m1', targetId: 'a_10_m1' });

      // Simulate layout shift caused by expand/2x2 Grid/fold moving the card top from 200 to 501 (+301px)
      host.scrollHeight = 3600;
      cardA1.top = 501;
      stage.notifyStreamingFrame();
      // scrollTop adjusts by +301px to restore cardA1 to offset 200px (0px reading shift)
      expect(host.scrollTop).toBe(1301);

      // Simulate fold shrinking scrollHeight and shifting cardA1 top to -100
      cardA1.top = 200;
      stage.keepAnchorPosition({ preferredId: 'a_10_m1', sourceId: 'a_10_m1', targetId: 'a_10_m1' });
      host.scrollHeight = 3000;
      cardA1.top = -100;
      stage.notifyStreamingFrame();
      expect(host.scrollTop).toBe(1001);

      // jumpToMessage locates expanded sibling card by data-message-id
      expect(stage.jumpToMessage('a_10_m2', 0)).toBe(true);
    } finally {
      cleanupHarness(h);
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

describe('MultiModelCompareGroup DOM anchors, streaming markdown & CompareCard isolation', () => {
  it('renders data-message-id on shell and cards, .compare-fold-btn on fold, and .is-streaming on streaming cards', () => {
    const liveRun = makeLiveCompareRun();
    hookBox.highlightCalls = 0;
    const liveHtml = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'live',
        liveRun,
        activeEntryId: 'a_live_1',
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: false,
      }),
    );

    expect(liveHtml).toContain('class="compare-group-shell" data-message-id="compare:cmp_live_1"');
    expect(liveHtml).not.toContain('class="compare-group-shell" data-message-id="a_live_1"');
    expect(liveHtml).toContain('data-message-id="a_live_1" data-compare-model="claude-sonnet-4"');
    expect(liveHtml).toContain('data-message-id="a_live_2" data-compare-model="gpt-4o"');
    expect(liveHtml).toContain('data-message-id="a_live_3" data-compare-model="gemini-2.5-pro"');
    // Streaming cards use MarkdownView isStreaming -> .remote-md-content.is-streaming
    expect(liveHtml).toContain('remote-md-content is-streaming');

    // Only the completed card (run_c) triggers syntax highlighting; streaming card (run_a) skips it
    expect(hookBox.highlightCalls).toBe(1);

    // Historical group renders .compare-fold-btn and independent shell anchor & card data-message-id
    const siblings: SessionTreeEntry[] = [
      { id: 'a1', parentId: 'u1', kind: 'assistant', modelId: 'claude-sonnet-4', content: 'A1', timestamp: '2026-01-01T00:00:01Z' },
      { id: 'a2', parentId: 'u1', kind: 'assistant', modelId: 'gpt-4o', content: 'A2', timestamp: '2026-01-01T00:00:02Z' },
    ];
    const group: HistoricalCompareGroup = { userEntryId: 'u1', siblings, hasExplicitCompareGroup: false };
    const histHtml = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup: group,
        activeEntryId: 'a1',
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: false,
        onFoldToPager: () => {},
      }),
    );
    expect(histHtml).toContain('compare-fold-btn');
    expect(histHtml).toContain('class="compare-group-shell" data-message-id="compare:u1"');
    expect(histHtml).not.toContain('class="compare-group-shell" data-message-id="a1"');
    expect(histHtml).toContain('data-message-id="a1" data-compare-model="claude-sonnet-4"');
    expect(histHtml).toContain('data-message-id="a2" data-compare-model="gpt-4o"');
    expect(getCompareShellAnchorId('cmp_1', 'u1')).toBe('compare:cmp_1');
    expect(getCompareShellAnchorId(undefined, 'u1')).toBe('compare:u1');
  });

  it('locates find marks and jump targets on 2nd and 3rd compare cards when all cards share the same search term', () => {
    const siblings: SessionTreeEntry[] = [
      {
        id: 'a1',
        parentId: 'u_find',
        kind: 'assistant',
        modelId: 'claude-sonnet-4',
        thinking: 'Card 1 thinking needle',
        content: 'Card 1 body needle',
        timestamp: '2026-01-01T00:00:01Z',
      },
      {
        id: 'a2',
        parentId: 'u_find',
        kind: 'assistant',
        modelId: 'gpt-4o',
        thinking: 'Card 2 thinking needle',
        content: 'Card 2 body needle',
        timestamp: '2026-01-01T00:00:02Z',
      },
      {
        id: 'a3',
        parentId: 'u_find',
        kind: 'assistant',
        modelId: 'gemini-2.5-pro',
        thinking: 'Card 3 thinking needle',
        content: 'Card 3 body needle',
        timestamp: '2026-01-01T00:00:03Z',
      },
    ];
    const group: HistoricalCompareGroup = {
      userEntryId: 'u_find',
      compareGroupId: 'cmp_find',
      siblings,
      hasExplicitCompareGroup: true,
    };

    for (const activeId of ['a2', 'a3'] as const) {
      const html = renderToStaticMarkup(
        createElement(MultiModelCompareGroup, {
          mode: 'historical',
          historicalGroup: group,
          activeEntryId: activeId,
          modelById: MODEL_BY_ID,
          isMobile: false,
          showReasoning: true,
          findQuery: 'needle',
        }),
      );

      const shellMatch = /<section class="compare-group-shell" data-message-id="([^"]+)"/.exec(html);
      expect(shellMatch?.[1]).toBe('compare:cmp_find');
      const cardMatches = Array.from(html.matchAll(/<article class="compare-card[^"]*" data-message-id="([^"]+)"/g)).map(
        (m) => m[1]!,
      );
      expect(cardMatches).toEqual(['a1', 'a2', 'a3']);
      expect(new Set([shellMatch![1]!, ...cardMatches]).size).toBe(4);

      // Build a pre-order nested DOM tree mirroring <section.compare-group-shell> -> <article.compare-card>
      interface SyntheticMark {
        cardId: string;
        inThinking: boolean;
        getAttribute: (name: string) => string | null;
        closest: (selector: string) => unknown;
      }
      interface SyntheticNode {
        kind: 'shell' | 'card' | 'thinking';
        messageId?: string;
        top: number;
        height: number;
        offsetHeight: number;
        children: SyntheticNode[];
        marks: SyntheticMark[];
        getBoundingClientRect: () => DOMRect;
        querySelector: (sel: string) => SyntheticNode | null;
        querySelectorAll: (sel: string) => SyntheticMark[];
      }

      const makeMark = (cardId: string, inThinking: boolean): SyntheticMark => ({
        cardId,
        inThinking,
        getAttribute: (name: string) => (name === 'data-find-occurrence' ? '0' : null),
        closest: (sel: string) => (inThinking && sel === '.ah-thinking-accordion' ? { kind: 'thinking' } : null),
      });

      const makeNode = (
        kind: SyntheticNode['kind'],
        top: number,
        height: number,
        messageId?: string,
      ): SyntheticNode => {
        const node: SyntheticNode = {
          kind,
          messageId,
          top,
          height,
          offsetHeight: height,
          children: [],
          marks: [],
          getBoundingClientRect: () => ({
            top: node.top,
            bottom: node.top + node.height,
            left: 0,
            right: 400,
            width: 400,
            height: node.height,
            x: 0,
            y: node.top,
            toJSON: () => ({}),
          }),
          querySelector(sel: string): SyntheticNode | null {
            const idMatch = /^\[data-message-id="(.+)"\]$/.exec(sel);
            const visit = (cur: SyntheticNode): SyntheticNode | null => {
              if (idMatch && cur.messageId === idMatch[1]) return cur;
              if (sel === '.ah-thinking-accordion' && cur.kind === 'thinking') return cur;
              for (const child of cur.children) {
                const hit = visit(child);
                if (hit) return hit;
              }
              return null;
            };
            for (const child of node.children) {
              const hit = visit(child);
              if (hit) return hit;
            }
            return null;
          },
          querySelectorAll(sel: string): SyntheticMark[] {
            if (sel !== 'mark.chat-find-mark') return [];
            const out: SyntheticMark[] = [...node.marks];
            for (const child of node.children) {
              out.push(...child.querySelectorAll(sel));
            }
            return out;
          },
        };
        return node;
      };

      const root = makeNode('shell', 0, 800);
      const shellNode = makeNode('shell', 100, 600, shellMatch![1]!);
      root.children.push(shellNode);
      const cardTops: Record<string, number> = { a1: 140, a2: 320, a3: 500 };
      for (const cardId of cardMatches) {
        const cardNode = makeNode('card', cardTops[cardId]!, 150, cardId);
        const thinkingNode = makeNode('thinking', cardTops[cardId]!, 40);
        thinkingNode.marks.push(makeMark(cardId, true));
        cardNode.children.push(thinkingNode);
        cardNode.marks.push(makeMark(cardId, false));
        shellNode.children.push(cardNode);
      }

      const bodyHit = locateActiveFindMark(root as unknown as HTMLElement, {
        blockId: activeId,
        blockKind: 'entry',
        entryId: activeId,
        inThinking: false,
        localOccurrenceIndex: 0,
      }) as unknown as SyntheticMark | null;
      expect(bodyHit?.cardId).toBe(activeId);
      expect(bodyHit?.inThinking).toBe(false);

      const thinkingHit = locateActiveFindMark(root as unknown as HTMLElement, {
        blockId: activeId,
        blockKind: 'entry',
        entryId: activeId,
        inThinking: true,
        localOccurrenceIndex: 0,
      }) as unknown as SyntheticMark | null;
      expect(thinkingHit?.cardId).toBe(activeId);
      expect(thinkingHit?.inThinking).toBe(true);

      const jumpCard = findMessageCard(root as unknown as HTMLElement, activeId) as unknown as SyntheticNode | null;
      expect(jumpCard?.kind).toBe('card');
      expect(jumpCard?.messageId).toBe(activeId);
      expect(jumpCard?.top).toBe(cardTops[activeId]);
    }
  });

  it('isolates CompareCard via React.memo and keeps unaffected sibling targets referentially stable', () => {
    // CompareCard must be wrapped in React.memo
    expect((CompareCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const run = makeLiveCompareRun();
    const batch = new Map([['run_a', { text: 'const y = 2;\n', thinking: '' }]]);
    const nextRun = applyCompareBatchedDeltas(run, batch);
    expect(nextRun).not.toBeNull();
    expect(nextRun!.targets[0]).not.toBe(run.targets[0]);
    expect(nextRun!.targets[0]!.assistantText).toContain('const y = 2;');
    // Sibling targets B and C retain identical object references (0 sibling re-renders)
    expect(nextRun!.targets[1]).toBe(run.targets[1]);
    expect(nextRun!.targets[2]).toBe(run.targets[2]);
  });
});

describe('compareRunActions rAF delta batching & terminal/abort flushing', () => {
  it('batches high-frequency deltas into one rAF flush and flushes synchronously before terminal/structural events', () => {
    const scheduled: Array<{ id: number; cb: () => void }> = [];
    const cancelled: number[] = [];
    let nextId = 1;
    let state: ActiveCompareRun | null = makeLiveCompareRun();
    let flushCount = 0;

    const batcher = createCompareDeltaBatcher(
      (batch) => {
        flushCount += 1;
        state = applyCompareBatchedDeltas(state, batch);
      },
      {
        scheduleFrame: (cb) => {
          const id = nextId++;
          scheduled.push({ id, cb });
          return id;
        },
        cancelFrame: (id) => {
          cancelled.push(id);
        },
      },
    );

    // Enqueue 5 rapid chunks across 2 models -> only 1 rAF scheduled, 0 flushes yet
    batcher.enqueueDelta('run_a', 'text', 'alpha ');
    batcher.enqueueDelta('run_a', 'text', 'beta ');
    batcher.enqueueDelta('run_a', 'thinking', 'plan ');
    batcher.enqueueDelta('run_b', 'text', 'gamma ');
    batcher.enqueueDelta('run_b', 'thinking', 'step ');
    expect(scheduled.length).toBe(1);
    expect(flushCount).toBe(0);

    // Fire the single animation frame -> applies all buffered deltas in one commit
    scheduled.shift()!.cb();
    expect(flushCount).toBe(1);
    expect(state!.targets[0]!.assistantText).toContain('alpha beta ');
    expect(state!.targets[0]!.thinkingText).toBe('plan ');
    expect(state!.targets[1]!.assistantText).toContain('gamma ');
    expect(state!.targets[1]!.thinkingText).toBe('step ');

    // Enqueue trailing delta then flush synchronously before compare_target_done
    batcher.enqueueDelta('run_a', 'text', 'TAIL');
    expect(scheduled.length).toBe(1);
    batcher.flush();
    state = applyCompareSseEvent(state, {
      type: 'compare_target_done',
      runId: 'run_a',
      ok: true,
      durationMs: 1200,
    });
    expect(flushCount).toBe(2);
    expect(cancelled).toContain(2);
    expect(state!.targets[0]!.assistantText.endsWith('TAIL')).toBe(true);
    expect(state!.targets[0]!.status).toBe('completed');

    // Enqueue delta then cancel (abort / epoch change) -> cancels rAF and discards buffered delta
    batcher.enqueueDelta('run_b', 'text', 'SHOULD_NOT_FLUSH');
    expect(scheduled.length).toBe(2);
    batcher.cancel();
    expect(cancelled).toContain(3);
    batcher.flush();
    expect(flushCount).toBe(2);
    expect(state!.targets[1]!.assistantText).not.toContain('SHOULD_NOT_FLUSH');
  });
});

describe('CompareCard clipboard copy & unmount timer cleanup', () => {
  it('uses copyTextUniversal and disposes pending feedback timer on unmount', async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const copyFn = vi.fn(async () => true);
    const ctrl = createCopyFeedbackController((v) => states.push(v), copyFn, 1500);

    const ok = await ctrl.copy('Model answer', 'Claude Sonnet 4');
    expect(ok).toBe(true);
    expect(copyFn).toHaveBeenCalledWith('Model answer', 'Claude Sonnet 4');
    expect(states).toEqual([true]);

    // Unmount before 1500ms timer fires -> timer is cleared and onChange(false) is never called
    ctrl.dispose();
    vi.advanceTimersByTime(3000);
    expect(states).toEqual([true]);

    // Subsequent copy calls after dispose return false
    expect(await ctrl.copy('After unmount', 'Claude Sonnet 4')).toBe(false);
  });
});
