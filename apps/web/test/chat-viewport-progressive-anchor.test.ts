/**
 * Osmat — Progressive Expand Follow Pause & Standalone Thinking Anchor Regression Suite (`chat-viewport-progressive-anchor.test.ts`).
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
    useContext<T>(ctx: { _currentValue?: T }) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue as T;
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
  };
});

import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubThinkingAccordion } from '../src/components/AgentHubThinkingAccordion';
import { ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import { ToolActivityGroup } from '../src/components/ToolActivitySummary';
import { DETAIL_CLICK_SELECTOR, shouldPauseFollowForClick } from '../src/utils/chatViewportStage';
import {
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

interface MockNode {
  tag: string;
  classes?: string[];
  attrs?: Record<string, string>;
  parent?: MockNode;
}

function makeClosestEl(node: MockNode): Pick<Element, 'closest'> {
  const matchesSimple = (n: MockNode, simple: string): boolean => {
    const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
    let base = simple.trim();
    const attrs: Array<[string, string | undefined]> = [];
    base = base.replace(attrRe, (_, k: string, v?: string) => {
      attrs.push([k, v]);
      return '';
    });
    const m = /^([a-z]*)(\.[a-z0-9_-]+)?$/i.exec(base);
    if (!m) return false;
    const [, tag, cls] = m;
    if (tag && n.tag !== tag.toLowerCase()) return false;
    if (cls && !(n.classes ?? []).includes(cls.slice(1))) return false;
    for (const [k, v] of attrs) {
      if (!n.attrs || !(k in n.attrs)) return false;
      if (v !== undefined && n.attrs[k] !== v) return false;
    }
    return true;
  };

  const matchesComplex = (n: MockNode, clause: string): boolean => {
    const parts = clause.trim().split(/\s+/);
    if (!matchesSimple(n, parts[parts.length - 1]!)) return false;
    let cursor = n.parent;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cursor && !matchesSimple(cursor, parts[i]!)) cursor = cursor.parent;
      if (!cursor) return false;
      cursor = cursor.parent;
    }
    return true;
  };

  return {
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
  };
}

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createMockScrollHost(initial: { clientHeight: number; scrollHeight: number; scrollTop: number; cards: MockCardSpec[] }) {
  let clientHeight = initial.clientHeight;
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  let cards = initial.cards.map((c) => ({ ...c }));

  const makeCardEl = (card: MockCardSpec) => ({
    dataset: { messageId: card.id },
    offsetHeight: card.height,
    getBoundingClientRect: () => ({
      top: card.docTop - scrollTop,
      bottom: card.docTop - scrollTop + card.height,
      height: card.height,
    }),
  });

  const unescapeCssAttr = (raw: string) => raw.replace(/\\(.)/g, '$1');

  const host = {
    get clientHeight() { return clientHeight; },
    set clientHeight(v: number) { clientHeight = v; },
    clientWidth: 390,
    offsetWidth: 390,
    get scrollHeight() { return scrollHeight; },
    set scrollHeight(v: number) { scrollHeight = v; },
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) {
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    style: { overflowAnchor: '', setProperty: () => {} },
    getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, height: clientHeight }),
    querySelector: (selector: string) => {
      if (selector === '[data-message-id]') return cards[0] ? makeCardEl(cards[0]) : null;
      const m = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (m) {
        const expected = unescapeCssAttr(m[1]!);
        const found = cards.find((c) => c.id === expected);
        return found ? makeCardEl(found) : null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => (selector === '[data-message-id]' ? cards.map(makeCardEl) : []),
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollTo: ({ top }: { top?: number }) => {
      if (typeof top === 'number') host.scrollTop = top;
    },
    setLayout(nextScrollHeight: number, nextCards: MockCardSpec[], nextClientHeight?: number) {
      if (nextClientHeight !== undefined) clientHeight = nextClientHeight;
      scrollHeight = nextScrollHeight;
      cards = nextCards.map((c) => ({ ...c }));
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      if (scrollTop > maxTop) scrollTop = maxTop;
    },
  };

  return host;
}

function mountViewportStage(
  getHost: () => ReturnType<typeof createMockScrollHost>,
  sessionScopeKey: string,
  initialVersion: number | string,
) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => getHost() as unknown as HTMLElement;
  let contentVersion = initialVersion;

  const render = (overrides?: Partial<{ contentVersion: number | string; hasItems: boolean; isLoading: boolean }>) => {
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

describe('@osmat/web progressive expand follow pause and standalone thinking anchors', () => {
  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
  });

  it('pauses live follow on progressive tool and diff controls while keeping diff copy buttons unpaused', () => {
    const progressiveBar: MockNode = { tag: 'div', classes: ['ah-activity-progressive-bar'] };
    const progressiveBtn: MockNode = { tag: 'button', classes: ['ah-activity-progressive-btn', 'is-primary'], parent: progressiveBar };
    const diffMoreRow: MockNode = { tag: 'div', classes: ['ah-diff-more-row'] };
    const diffMoreBtn: MockNode = { tag: 'button', classes: ['ah-mini-copy-btn'], parent: diffMoreRow };
    const diffViewerBar: MockNode = { tag: 'div', classes: ['ah-diff-viewer-bar'] };
    const diffCopyBtn: MockNode = { tag: 'button', classes: ['ah-mini-copy-btn'], parent: diffViewerBar };

    expect(DETAIL_CLICK_SELECTOR).toContain('.ah-activity-progressive-btn');
    expect(DETAIL_CLICK_SELECTOR).toContain('.ah-diff-more-row button');

    // Positive: progressive tool buttons & nested spans inside .ah-diff-more-row button pause follow.
    expect(shouldPauseFollowForClick(makeClosestEl(progressiveBtn))).toBe(true);
    expect(shouldPauseFollowForClick(makeClosestEl({ tag: 'span', parent: progressiveBtn }))).toBe(true);
    expect(shouldPauseFollowForClick(makeClosestEl(diffMoreBtn))).toBe(true);
    expect(shouldPauseFollowForClick(makeClosestEl({ tag: 'span', parent: diffMoreBtn }))).toBe(true);

    // Negative: non-disclosure copy button inside .ah-diff-viewer-bar and inert row content keep following.
    expect(shouldPauseFollowForClick(makeClosestEl(diffCopyBtn))).toBe(false);
    expect(shouldPauseFollowForClick(makeClosestEl({ tag: 'span', parent: diffCopyBtn }))).toBe(false);
    expect(shouldPauseFollowForClick(makeClosestEl({ tag: 'span', parent: diffMoreRow }))).toBe(false);
  });

  it('renders data-message-id on standalone thinking accordions across both AgentHub and Osmat timelines without duplicating nested anchors', () => {
    const standaloneAccordion = renderToStaticMarkup(
      createElement(AgentHubThinkingAccordion, { text: 'Deep analysis', anchorId: 'thinking:blk-1', isEn: true }),
    );
    expect(standaloneAccordion).toContain('data-message-id="thinking:blk-1"');

    const embeddedAccordion = renderToStaticMarkup(
      createElement(AgentHubThinkingAccordion, { text: 'Embedded analysis', isEn: true }),
    );
    expect(embeddedAccordion).not.toContain('data-message-id=');

    const standaloneGroup = renderToStaticMarkup(
      createElement(ToolActivityGroup, {
        tools: [],
        thoughts: ['Reasoning only'],
        anchorId: 'blk-2',
        isEn: true,
        defaultExpanded: false,
        describe: (item: { id: string }) => ({ name: item.id }),
        renderTool: () => null,
      }),
    );
    expect(standaloneGroup).toContain('data-message-id="thinking:blk-2"');

    const withToolsGroup = renderToStaticMarkup(
      createElement(ToolActivityGroup, {
        tools: [{ id: 'tool-1', name: 'read_file' }],
        thoughts: ['Reasoning with tool'],
        anchorId: 'blk-2',
        isEn: true,
        defaultExpanded: true,
        describe: () => ({ name: 'read_file', detail: 'a.ts' }),
        renderTool: (item: { id: string }) => createElement('div', { key: item.id }, item.id),
      }),
    );
    expect(withToolsGroup).toContain('data-message-id="activity:tool-1"');
    expect(withToolsGroup).not.toContain('data-message-id="thinking:blk-2"');

    // AgentHub remote track
    const remoteStandalone = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        anchorId: 'act:remote-1',
        entries: [{ type: 'thinking', text: 'Remote thought', unclosed: false }],
        isEn: true,
      }),
    );
    expect(remoteStandalone).toContain('data-message-id="thinking:act:remote-1"');

    const remoteWithTool = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        anchorId: 'act:remote-1',
        entries: [
          { type: 'thinking', text: 'Remote thought', unclosed: false },
          { type: 'tool', item: { id: 'rt-1', kind: 'tool_use', text: 'read_file', toolName: 'read_file' } as never },
        ],
        defaultExpanded: true,
        isEn: true,
      }),
    );
    expect(remoteWithTool).toContain('data-message-id="activity:rt-1"');
    expect(remoteWithTool).not.toContain('data-message-id="thinking:act:remote-1"');

    // Osmat native track
    const nativeStandalone = renderToStaticMarkup(
      createElement(ToolGroupCard, {
        blockId: 'tg-native-1',
        anchorId: 'tg-native-1',
        items: [],
        thinkingSegments: ['Native NEEDLE thought'],
        findQuery: 'NEEDLE',
        revealTarget: { token: 1, inThinking: true },
        onQuote: () => {},
      }),
    );
    expect(nativeStandalone).toContain('data-find-block-id="tg-native-1"');
    expect(nativeStandalone).toContain('data-message-id="thinking:tg-native-1"');
    expect(nativeStandalone).toContain('aria-expanded="true"');
    expect(nativeStandalone).toContain('<mark class="chat-find-mark">NEEDLE</mark>');

    const nativeWithTool = renderToStaticMarkup(
      createElement(ToolGroupCard, {
        anchorId: 'tg-native-1',
        items: [{ id: 'nt-1', toolName: 'read_file', category: 'read', argSummary: 'a.ts', outputText: '', status: 'completed' }],
        thinkingSegments: ['Native thought'],
        defaultExpanded: true,
        onQuote: () => {},
      }),
    );
    expect(nativeWithTool).toContain('data-message-id="activity:nt-1"');
    expect(nativeWithTool).not.toContain('data-message-id="thinking:tg-native-1"');
  });

  it('retains viewport anchor on standalone thinking:id across history prepend and mobile resize reflow', () => {
    const scope = 'remote:thinking-anchor-retention';
    const anchorId = 'thinking:act:turn-0';
    const host = createMockScrollHost({
      clientHeight: 844,
      scrollHeight: 2400,
      scrollTop: 500,
      cards: [
        { id: 'u_0', docTop: 20, height: 80 },
        { id: anchorId, docTop: 300, height: 1500 },
        { id: 'a_0', docTop: 1850, height: 480 },
      ],
    });
    const mounted = mountViewportStage(() => host, scope, 'v1');
    const stage1 = mounted.render();

    // Scroll up into the expanded standalone thinking block and capture anchor before prepending history.
    host.scrollTop = 500;
    stage1.notifyStreamingFrame();
    stage1.keepHistoryPosition(0);
    expect(readScrollPosition(scope)).toBe(500);
    expect(readMessageAnchor(scope)).toEqual({ id: anchorId, offset: -200 });

    // 1) Prepend earlier history (+1154px above the thinking block).
    host.setLayout(3554, [
      { id: 'u_old', docTop: 20, height: 1100 },
      { id: 'u_0', docTop: 1174, height: 80 },
      { id: anchorId, docTop: 1454, height: 1500 },
      { id: 'a_0', docTop: 3004, height: 480 },
    ]);
    mounted.render({ contentVersion: 'v2' });
    // Anchor top relative to host should remain -200px (scrollTop = 1454 - (-200) = 1654, drift = 0px).
    expect(host.scrollTop).toBe(1654);
    expect(1454 - host.scrollTop).toBe(-200);

    // 2) Mobile resize / text reflow pushes the thinking block down by +1397px.
    host.setLayout(4951, [
      { id: 'u_old', docTop: 20, height: 2497 },
      { id: 'u_0', docTop: 2571, height: 80 },
      { id: anchorId, docTop: 2851, height: 1500 },
      { id: 'a_0', docTop: 4401, height: 480 },
    ]);
    mounted.render({ contentVersion: 'v3' });
    // Anchor top relative to host should still be -200px (scrollTop = 2851 - (-200) = 3051, drift = 0px).
    expect(host.scrollTop).toBe(3051);
    expect(2851 - host.scrollTop).toBe(-200);
    mounted.unmount();
  });
});
