/**
 * Osmat — Cross-Session Search Jump Viewport Stage & Badge Regression Suite (`search-jump-viewport-stage.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  readHistoryStart,
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
  saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { PersistentChatSession } from '@osmat/protocol';

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createInteractiveScrollHost(initial: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  cards: MockCardSpec[];
  deferredScroll?: boolean;
}) {
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  let cards = initial.cards.map((c) => ({ ...c }));
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const scrollToCalls: ScrollToOptions[] = [];
  let pendingScrollResolve: (() => void) | null = null;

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
    addEventListener: (type: string, fn: (e: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (e: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatch: (type: string) => {
      const event = { type } as Event;
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    scrollTo: (opts: ScrollToOptions) => {
      scrollToCalls.push(opts);
      const nextTop = typeof opts.top === 'number' ? opts.top : scrollTop;
      if (initial.deferredScroll && opts.behavior !== 'instant') {
        return new Promise<void>((resolve) => {
          pendingScrollResolve = () => {
            host.scrollTop = nextTop;
            resolve();
          };
        });
      }
      host.scrollTop = nextTop;
      return Promise.resolve();
    },
    finishDeferredScroll: () => {
      const fn = pendingScrollResolve;
      pendingScrollResolve = null;
      fn?.();
    },
    setCards: (nextCards: MockCardSpec[]) => {
      cards = nextCards.map((c) => ({ ...c }));
    },
    scrollToCalls,
  };

  return host;
}

function mountStage(getHost: () => ReturnType<typeof createInteractiveScrollHost>, sessionScopeKey: string) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => getHost() as unknown as HTMLElement;
  let lastProps = {
    contentVersion: 1,
    hasItems: true,
    isLoading: false,
    isSearchActive: false,
    submission: undefined as string | undefined,
    historyStart: 0 as number | undefined,
  };

  const render = (overrides?: Partial<typeof lastProps>) => {
    lastProps = { ...lastProps, ...overrides };
    activeHarness = harness;
    harness.cursor = 0;
    harness.pendingEffects = [];
    try {
      const result = useOsmatChatViewportStage({
        getScrollHost,
        sessionScopeKey,
        ...lastProps,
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
          ...lastProps,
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

describe('@osmat/web search-jump viewport stage handoff', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;

  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    if (originalCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
    else (globalThis as { CSS?: unknown }).CSS = originalCSS;
  });

  it('anchors one-shot search jump, shows JumpToLatest, and keeps 0px drift on dismiss', async () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:s1';
    // Stale persisted scroll position near bottom from an earlier visit.
    saveScrollPosition(scope, 5009, 16, { id: 's1_a_30', offset: 0 });
    const cards: MockCardSpec[] = [
      { id: 's1_u_1', docTop: 820, height: 120 },
      { id: 's1_a_1', docTop: 960, height: 280 },
      { id: 's1_u_2', docTop: 1260, height: 120 },
      { id: 's1_a_2', docTop: 1400, height: 152 },
      { id: 's1_a_30', docTop: 5009, height: 300 },
    ];
    const host = createInteractiveScrollHost({
      clientHeight: 900,
      scrollHeight: 5909,
      scrollTop: 5009,
      cards,
    });
    const mounted = mountStage(() => host, scope);
    const stage = mounted.render({ isSearchActive: false, historyStart: 0 });

    const started = stage.jumpToMessage('s1_a_2', 0);
    expect(started).toBe(true);
    await new Promise((r) => setTimeout(r, 0));

    // Centered top: 1400 - (900 - 152) / 2 = 1026
    expect(host.scrollTop).toBe(1026);
    expect(readScrollPosition(scope)).toBe(1026);
    expect(readHistoryStart(scope)).toBe(0);
    expect(readMessageAnchor(scope)?.id).toBe('s1_a_1');

    const whileHighlighted = mounted.render({ contentVersion: 1, historyStart: 0 });
    expect(whileHighlighted.showScrollToBottom).toBe(true);

    // Dismissing highlight removes padding from s1_a_2 (below top visible anchor s1_a_1) and re-renders.
    host.setCards([
      { id: 's1_u_1', docTop: 820, height: 120 },
      { id: 's1_a_1', docTop: 960, height: 280 },
      { id: 's1_u_2', docTop: 1260, height: 120 },
      { id: 's1_a_2', docTop: 1400, height: 124 },
      { id: 's1_a_30', docTop: 4981, height: 300 },
    ]);
    host.scrollHeight = 5881;
    const afterDismiss = mounted.render({ contentVersion: 2, historyStart: 0 });
    expect(host.scrollTop).toBe(1026);
    expect(readScrollPosition(scope)).toBe(1026);
    expect(afterDismiss.showScrollToBottom).toBe(true);
    mounted.unmount();
  });

  it('interrupts an in-flight search jump cleanly on wheel or pointerdown', async () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:s-interrupt';
    const host = createInteractiveScrollHost({
      clientHeight: 900,
      scrollHeight: 5909,
      scrollTop: 5009,
      deferredScroll: true,
      cards: [
        { id: 's1_a_2', docTop: 1400, height: 152 },
        { id: 's1_a_14', docTop: 2550, height: 220 },
      ],
    });
    const mounted = mountStage(() => host, scope);
    const stage = mounted.render({ historyStart: 0 });

    expect(stage.jumpToMessage('s1_a_2', 0)).toBe(true);
    // Simulate smooth scroll mid-flight when user interrupts with wheel.
    host.scrollTop = 2600;
    host.dispatch('wheel');

    expect(host.scrollToCalls.at(-1)).toEqual({ top: 2600, behavior: 'instant' });
    expect(readScrollPosition(scope)).toBe(2600);

    // Late resolution of the cancelled jump promise must not overwrite the user's position.
    host.finishDeferredScroll();
    await new Promise((r) => setTimeout(r, 0));
    expect(readScrollPosition(scope)).toBe(2600);
    mounted.unmount();
  });

  it('resumes live follow immediately when a new prompt is submitted while highlighted', async () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    const scope = 'local:s-submit';
    const host = createInteractiveScrollHost({
      clientHeight: 900,
      scrollHeight: 5909,
      scrollTop: 5009,
      cards: [
        { id: 's1_a_2', docTop: 1400, height: 152 },
        { id: 's1_a_30', docTop: 5009, height: 300 },
      ],
    });
    const mounted = mountStage(() => host, scope);
    const stage = mounted.render({ historyStart: 0 });

    stage.jumpToMessage('s1_a_2', 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(host.scrollTop).toBe(1026);
    expect(mounted.render({ historyStart: 0 }).showScrollToBottom).toBe(true);

    // Submitting a new prompt clears reading pause and follows live output without manual dismiss.
    const afterSubmit = mounted.render({ contentVersion: 2, submission: 'u_33', historyStart: 0 });
    expect(readScrollPosition(scope)).toBeNull();
    expect(host.scrollTop).toBe(5009);
    expect(afterSubmit.showScrollToBottom).toBe(false);

    // Streaming growth continues following the bottom edge.
    host.scrollHeight = 6150;
    mounted.render({ contentVersion: 3, submission: 'u_33', historyStart: 0 });
    expect(host.scrollHeight - host.clientHeight - host.scrollTop).toBe(0);

    // In-chat find (isSearchActive: true) still disables viewport stage and jumpToMessage.
    const duringFind = mounted.render({ isSearchActive: true });
    expect(duringFind.showScrollToBottom).toBe(false);
    expect(duringFind.jumpToMessage('s1_a_2', 0)).toBe(false);
    mounted.unmount();
  });
});

describe('@osmat/web OsmatRemoteTimeline search-hit badge rendering', () => {
  function renderTimelineWithJump(entryId: string | null) {
    const store = {
      activeSession: {
        sessionId: 's1',
        title: 'Search Jump Test',
        modelId: 'm1',
        activeLeafId: 'a1',
        entries: [
          { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Check waveguide mode' },
          { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'waveguide.ts' },
          { id: 'a1', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'assistant', harnessMode: 'auto', content: 'Waveguide mode verified.' },
        ],
      },
      models: [{ id: 'm1', displayName: 'Test Model' }],
      streamingRun: null,
      sessionHistory: 'ready',
      findInChatOpen: false,
      findInChatQuery: '',
      searchJumpTarget: entryId ? { sessionId: 's1', entryId, query: 'waveguide' } : null,
      clearSearchJumpTarget: () => {},
      addQuote: () => {},
      sendPrompt: async () => {},
      selectSession: () => {},
      setFindInChatOpen: () => {},
      setFindInChatQuery: () => {},
    } as unknown as OsmatProductStore;

    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, showToolActivity: true },
        }),
      ),
    );
  }

  it('renders shared .search-hit-badge and .search-hit-dismiss for assistant, user, and tool-group hits', () => {
    for (const targetId of ['a1', 'u1', 'tc1']) {
      const html = renderTimelineWithJump(targetId);
      expect(html).toContain(`data-message-id="${targetId}"`);
      expect(html).toContain('class="search-hit-badge"');
      expect(html).toContain('class="search-hit-dismiss"');
      expect(html).toContain('aria-label="Clear search highlight"');
    }

    const clearedHtml = renderTimelineWithJump(null);
    expect(clearedHtml).not.toContain('class="search-hit-badge"');
    expect(clearedHtml).not.toContain('class="search-hit-dismiss"');
  });
});


it('keeps the latest same-session search highlight after an older asynchronous completion', async () => {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const initial = { sessionId: 's', entries: [{id: 'root', kind: 'user', parentId: null}, {id: 'a', kind: 'assistant', parentId: 'root'}, {id: 'b', kind: 'assistant', parentId: 'root'}], activeLeafId: 'b' } as PersistentChatSession;
  const earlier = Promise.withResolvers<PersistentChatSession>();
  const loadHistory = vi.fn().mockReturnValueOnce(earlier.promise).mockResolvedValue(initial);
  const deps = { applySessionSelection: vi.fn(), loadHistory, switchSessionBranchLeaf: vi.fn(async () => {}), sessionsRef: {current:[initial]}, activeSessionIdRef: {current:'s'}, streamingRunRef: {current:null} };
  const render = () => {
    harness.cursor = 0;
    activeHarness = harness;
    try { return useSessionSearchJump(deps); } finally { activeHarness = null; }
  };
  const first = render().jumpToSessionEntry('s', 'a', 'old');
  await render().jumpToSessionEntry('s', 'b', 'new');
  earlier.resolve(initial);
  await first;
  expect(render().searchJumpTarget).toEqual({sessionId:'s', entryId:'b', query:'new'});
});
