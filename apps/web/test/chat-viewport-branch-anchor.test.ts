/**
 * Osmat — Branch Switch Fork Anchor & ActiveLeaf ContentVersion Regression Suite (`chat-viewport-branch-anchor.test.ts`).
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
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

import { MessageActionRow } from '../src/components/TimelineMessageActions';
import type { BranchSiblingInfo } from '../src/state/productSessionTree';
import { DETAIL_CLICK_SELECTOR, shouldPauseFollowForClick } from '../src/utils/chatViewportStage';
import {
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createMockScrollHost(initial: { clientHeight: number; scrollHeight: number; scrollTop: number; cards: MockCardSpec[] }) {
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
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollTo: ({ top }: { top?: number }) => {
      if (typeof top === 'number') host.scrollTop = top;
    },
    setLayout(nextScrollHeight: number, nextCards: MockCardSpec[]) {
      scrollHeight = nextScrollHeight;
      cards = nextCards.map((c) => ({ ...c }));
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      if (scrollTop > maxTop) scrollTop = maxTop;
    },
  };

  return host;
}

function mountViewportStage(getHost: () => ReturnType<typeof createMockScrollHost>, sessionScopeKey: string, initialVersion: number | string) {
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

function collectElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (predicate(el)) out.push(el);
  if (el.props?.children) collectElements(el.props.children, predicate, out);
  return out;
}

describe('@osmat/web branch switch fork anchoring', () => {
  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
  });

  it('pauses live follow on inline .msg-branch-pager button clicks (including nested icons) without pausing inert pager text', () => {
    interface MockNode {
      tag: string;
      classes?: string[];
      parent?: MockNode;
    }
    const matchesSimple = (node: MockNode, simple: string): boolean => {
      const m = /^([a-z]*)(\.[a-z0-9_-]+)?$/i.exec(simple.trim());
      if (!m) return false;
      const [, tag, cls] = m;
      if (tag && node.tag !== tag.toLowerCase()) return false;
      if (cls && !(node.classes ?? []).includes(cls.slice(1))) return false;
      return true;
    };
    const matchesComplex = (node: MockNode, clause: string): boolean => {
      const parts = clause.trim().split(/\s+/);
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

    const branchPager: MockNode = { tag: 'span', classes: ['msg-branch-pager', 'tabular'] };
    const pagerBtn: MockNode = { tag: 'button', classes: ['msg-action-btn', 'is-icon-only'], parent: branchPager };

    expect(DETAIL_CLICK_SELECTOR).toContain('.msg-branch-pager button');
    expect(shouldPauseFollowForClick(makeEl(pagerBtn))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'svg', parent: pagerBtn }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'span', classes: ['msg-branch-count'], parent: branchPager }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'button', classes: ['msg-action-btn'] }))).toBe(false);
  });

  it('pins the shared parent row across a 2-entry to 30-entry sibling branch switch and enables jump-to-latest hysteresis', () => {
    const scope = 'local:branch-unequal';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 240,
      scrollTop: 0,
      cards: [
        { id: 'u_1', docTop: 16, height: 48 },
        { id: 'a_1_short', docTop: 80, height: 120 },
      ],
    });
    const mounted = mountViewportStage(() => host, scope, '2:0:0:a_1_short');
    const stage1 = mounted.render();
    expect(stage1.showScrollToBottom).toBe(false);
    expect(readScrollPosition(scope)).toBeNull();

    // User clicks next-branch on a_1_short (shared parent u_1 is mounted).
    stage1.keepAnchorPosition({ preferredId: 'u_1', sourceId: 'a_1_short', targetId: 'a_1_long' });
    expect(readScrollPosition(scope)).toBe(0);
    expect(readMessageAnchor(scope)).toEqual({ id: 'u_1', offset: 16 });

    // Mount 30-entry sibling branch (scrollHeight jumps to 4639, maxTop = 3739).
    host.setLayout(4639, [
      { id: 'u_1', docTop: 16, height: 48 },
      { id: 'a_1_long', docTop: 80, height: 140 },
      { id: 'u_2', docTop: 240, height: 48 },
      { id: 'a_30', docTop: 4400, height: 200 },
    ]);
    const stage2 = mounted.render({ contentVersion: '30:0:0:a_30' });
    expect(host.scrollTop).toBe(0);
    expect(16 - host.scrollTop).toBe(16);
    expect(80 - host.scrollTop).toBe(80);
    expect(stage2.showScrollToBottom).toBe(true);

    // Scrolling to the bottom edge clears paused reading position and resumes live follow.
    host.scrollTop = 3739;
    stage2.notifyStreamingFrame();
    expect(readScrollPosition(scope)).toBeNull();
    host.scrollHeight = 4839;
    mounted.render({ contentVersion: '31:0:0:a_31' });
    expect(host.scrollTop).toBe(3939);
    mounted.unmount();
  });

  it('maps the clicked fork row offset onto the incoming sibling entryId when parentId is unmounted (e.g. tool_result or root fork)', () => {
    const scope = 'local:branch-unmounted-parent';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 2000,
      scrollTop: 1100,
      cards: [
        { id: 'u_5', docTop: 900, height: 60 },
        { id: 'a_5_v1', docTop: 1320, height: 180 },
      ],
    });
    const mounted = mountViewportStage(() => host, scope, '10:0:0:a_5_v1');
    const stage1 = mounted.render();

    // Parent tr_5 is inside a ToolGroupCard without data-message-id, so anchor falls back to mapping a_5_v1 -> a_5_v2.
    stage1.keepAnchorPosition({ preferredId: 'tr_5', sourceId: 'a_5_v1', targetId: 'a_5_v2' });
    expect(readMessageAnchor(scope)).toEqual({ id: 'a_5_v2', offset: 220 });

    // Equal-length sibling branch mounts a_5_v2 shifted by +40px due to sibling tool layout; activeLeafId change triggers sync.
    host.setLayout(2040, [
      { id: 'u_5', docTop: 900, height: 60 },
      { id: 'a_5_v2', docTop: 1360, height: 180 },
    ]);
    mounted.render({ contentVersion: '10:0:0:a_5_v2' });
    expect(host.scrollTop).toBe(1140);
    expect(1360 - host.scrollTop).toBe(220);
    mounted.unmount();
  });

  it('runs synchronous layout sync on equal-length sibling switches when only activeLeafId changes in contentVersion', () => {
    const scope = 'local:branch-equal-length';
    const host = createMockScrollHost({
      clientHeight: 900,
      scrollHeight: 1600,
      scrollTop: 700,
      cards: [
        { id: 'u_1', docTop: 100, height: 60 },
        { id: 'u_2', docTop: 820, height: 60 },
        { id: 'a_2_v1', docTop: 900, height: 220 },
      ],
    });
    const mounted = mountViewportStage(() => host, scope, '4:0:0:a_2_v1');
    const stage1 = mounted.render();
    stage1.keepAnchorPosition({ preferredId: 'u_2', sourceId: 'a_2_v1', targetId: 'a_2_v2' });
    expect(readMessageAnchor(scope)).toEqual({ id: 'u_2', offset: 120 });

    // Switch to equal-length branch (still 4 entries) where u_2 shifts down to docTop=860.
    host.setLayout(1640, [
      { id: 'u_1', docTop: 100, height: 60 },
      { id: 'u_2', docTop: 860, height: 60 },
      { id: 'a_2_v2', docTop: 940, height: 220 },
    ]);
    mounted.render({ contentVersion: '4:0:0:a_2_v2' });
    expect(host.scrollTop).toBe(740);
    expect(860 - host.scrollTop).toBe(120);
    mounted.unmount();
  });

  it('passes fork entryId and target sibling entryId from MessageActionRow for both inline and compact branch pagers', () => {
    const onSwitchBranch = vi.fn();
    const branchSiblingInfo: BranchSiblingInfo = {
      index: 1,
      total: 3,
      prevLeafId: 'leaf_0',
      nextLeafId: 'leaf_2',
      siblings: [
        { entryId: 'a_v0', leafId: 'leaf_0' },
        { entryId: 'a_v1', leafId: 'leaf_1' },
        { entryId: 'a_v2', leafId: 'leaf_2' },
      ],
    };

    const renderActionRow = (compact: boolean) => {
      const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
      activeHarness = h;
      try {
        const inner = (MessageActionRow as unknown as { type: (props: Record<string, unknown>) => ReactElement }).type;
        return inner({
          content: 'Sibling answer',
          quoteLabel: 'Osmat',
          entryId: 'a_v1',
          compact,
          branchSiblingInfo,
          onSwitchBranch,
        });
      } finally {
        activeHarness = null;
      }
    };

    for (const compact of [false, true]) {
      onSwitchBranch.mockClear();
      const tree = renderActionRow(compact);
      const buttons = collectElements(
        tree,
        (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] !== undefined,
      );
      const prevBtn = buttons.find((b) => String((b.props as { 'aria-label'?: string })['aria-label']).includes('上一个分支')
        || String((b.props as { 'aria-label'?: string })['aria-label']).includes('Previous branch'));
      const nextBtn = buttons.find((b) => String((b.props as { 'aria-label'?: string })['aria-label']).includes('下一个分支')
        || String((b.props as { 'aria-label'?: string })['aria-label']).includes('Next branch'));
      expect(prevBtn).toBeDefined();
      expect(nextBtn).toBeDefined();
      (prevBtn!.props as { onClick: () => void }).onClick();
      expect(onSwitchBranch).toHaveBeenLastCalledWith('leaf_0', 'a_v1', 'a_v0');
      (nextBtn!.props as { onClick: () => void }).onClick();
      expect(onSwitchBranch).toHaveBeenLastCalledWith('leaf_2', 'a_v1', 'a_v2');
    }
  });
});
