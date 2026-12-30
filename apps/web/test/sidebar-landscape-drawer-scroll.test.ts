/**
 * Regression suite for mobile landscape drawer scrolling (`844x390`) and
 * `SidebarVirtualList` / `useSidebarWindowing` scroll window advancement
 * (`sidebar-landscape-drawer-scroll.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  states: unknown[];
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  refIdx: number;
  memoIdx: number;
  stateIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState];
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(effect, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !deps || !prev.deps || !depsEqual(prev.deps, deps)) {
        prev?.cleanup?.();
        const cleanup = effect();
        h.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import { SidebarVirtualList } from '../src/components/SidebarVirtualList';

function createHarness(): HookHarness {
  return { refs: [], memos: [], states: [], effects: [], refIdx: 0, memoIdx: 0, stateIdx: 0, effectIdx: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.stateIdx = 0;
  h.effectIdx = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
  h.effects = [];
}

interface FakeScrollContainer {
  scrollTop: number;
  clientHeight: number;
  addEventListener: (type: string, fn: EventListener, opts?: unknown) => void;
  removeEventListener: (type: string, fn: EventListener) => void;
  dispatchScroll: () => void;
}

function createFakeScrollContainer(clientHeight: number): FakeScrollContainer {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    scrollTop: 0,
    clientHeight,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchScroll() {
      for (const fn of [...(listeners.get('scroll') ?? [])]) {
        fn({ type: 'scroll' } as Event);
      }
    },
  };
}

function extractRenderedRows(node: ReactNode): {
  rowKeys: string[];
  topSpacerHeight: number;
  bottomSpacerHeight: number;
} {
  const rowKeys: string[] = [];
  let topSpacerHeight = 0;
  let bottomSpacerHeight = 0;
  const walk = (n: ReactNode) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    const el = n as ReactElement<{
      children?: ReactNode;
      'data-row-key'?: string;
      'data-virtual-spacer'?: string;
      style?: { height?: number };
    }>;
    if (typeof el.props?.['data-row-key'] === 'string') {
      rowKeys.push(el.props['data-row-key']);
    }
    if (el.props?.['data-virtual-spacer'] === 'top') {
      topSpacerHeight = Number(el.props.style?.height ?? 0);
    }
    if (el.props?.['data-virtual-spacer'] === 'bottom') {
      bottomSpacerHeight = Number(el.props.style?.height ?? 0);
    }
    walk(el.props?.children);
  };
  walk(node);
  return { rowKeys, topSpacerHeight, bottomSpacerHeight };
}

function extractAtRuleBlocks(css: string, headerPrefix: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf(headerPrefix, cursor);
    if (start < 0) break;
    const open = css.indexOf('{', start);
    if (open < 0) break;
    let depth = 0;
    let end = open;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    blocks.push(css.slice(start, end + 1));
    cursor = end + 1;
  }
  return blocks;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Mobile landscape drawer scrolling and SidebarVirtualList windowing', () => {
  it('advances the SidebarVirtualList window across 100 and 1000 sessions when scrolled in a compact landscape viewport', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const flushRaf = () => {
      while (rafQueue.length > 0) rafQueue.shift()!(16);
    };

    for (const total of [100, 1000]) {
      const items = Array.from({ length: total }, (_, idx) => ({ id: `sess-${idx}` }));
      const scrollEl = createFakeScrollContainer(170);
      const scrollContainerRef = { current: scrollEl as unknown as HTMLElement | null };
      const h = createHarness();
      const renderList = () =>
        renderWithHarness(h, () =>
          SidebarVirtualList({
            items,
            getKey: (item) => item.id,
            scrollContainerRef,
            renderItem: (item) => createElement('div', null, item.id),
          }),
        );

      // Mount & sync initial compact landscape clientHeight (170px)
      renderList();
      const initial = extractRenderedRows(renderList());
      expect(initial.rowKeys.length).toBeGreaterThan(0);
      expect(initial.rowKeys.length).toBeLessThan(30);
      expect(initial.rowKeys[0]).toBe('sess-0');
      expect(initial.topSpacerHeight).toBe(0);
      expect(initial.bottomSpacerHeight).toBeGreaterThan(0);

      // Scroll halfway down the session list
      scrollEl.scrollTop = Math.floor(total / 2) * 47;
      scrollEl.dispatchScroll();
      flushRaf();

      const mid = extractRenderedRows(renderList());
      expect(mid.topSpacerHeight).toBeGreaterThan(0);
      expect(mid.bottomSpacerHeight).toBeGreaterThan(0);
      expect(mid.rowKeys[0]).not.toBe('sess-0');
      expect(new Set(mid.rowKeys).size).toBe(mid.rowKeys.length);
      expect(mid.rowKeys).toContain(`sess-${Math.floor(total / 2)}`);

      // Scroll to bottom of the session list
      scrollEl.scrollTop = total * 47;
      scrollEl.dispatchScroll();
      flushRaf();

      const tail = extractRenderedRows(renderList());
      expect(tail.rowKeys).toContain(`sess-${total - 1}`);
      expect(tail.bottomSpacerHeight).toBe(0);
      expect(new Set(tail.rowKeys).size).toBe(tail.rowKeys.length);

      unmountHarness(h);
    }
  });

  it('keeps .remote-session-tree as the sole vertical scroll container in landscape drawer styles', () => {
    const remoteShellCss = readFileSync(
      resolve(process.cwd(), 'apps/web/src/styles/remote-shell.css'),
      'utf8',
    );
    const agentHubCss = readFileSync(
      resolve(process.cwd(), 'apps/web/src/styles/agenthub-v263.css'),
      'utf8',
    );

    // Base .remote-session-tree remains the sole vertical scroll container
    const treeRuleStart = remoteShellCss.indexOf('.remote-session-tree {');
    expect(treeRuleStart).toBeGreaterThan(-1);
    const treeRule = remoteShellCss.slice(treeRuleStart, remoteShellCss.indexOf('}', treeRuleStart) + 1);
    expect(treeRule).toContain('flex: 1 1 0%');
    expect(treeRule).toContain('min-height: 0');
    expect(treeRule).toContain('overflow-y: auto');
    expect(treeRule).toContain('overscroll-behavior: contain');
    expect(treeRule).toContain('scrollbar-gutter: stable');

    // .ah-sb-panel stays a flex clipping shell around the scrollable tree
    const panelRuleStart = agentHubCss.indexOf('.ah-sb-panel {');
    expect(panelRuleStart).toBeGreaterThan(-1);
    const panelRule = agentHubCss.slice(panelRuleStart, agentHubCss.indexOf('}', panelRuleStart) + 1);
    expect(panelRule).toContain('overflow: hidden');

    // Outer drawer keeps overflow-y: auto fallback for ultra-short viewports
    const drawerRuleStart = remoteShellCss.indexOf('.remote-sidebar.is-drawer {');
    expect(drawerRuleStart).toBeGreaterThan(-1);
    const drawerRule = remoteShellCss.slice(drawerRuleStart, remoteShellCss.indexOf('}', drawerRuleStart) + 1);
    expect(drawerRule).toContain('overflow-y: auto');

    // No landscape rule breaks .remote-session-tree scrolling or hides outer drawer fallback scrolling
    const landscapeBlocks = extractAtRuleBlocks(remoteShellCss, '@media (orientation: landscape)');
    expect(landscapeBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of landscapeBlocks) {
      expect(block).not.toContain('overflow: visible');
      expect(block).not.toContain('flex: 1 0 auto');
      expect(block).not.toContain('overflow: hidden');
      expect(block).not.toContain('overflow-y: hidden');
      expect(block).not.toContain('!important');
    }

    // Compact chrome rules exist under @media (orientation: landscape) and (max-height: 500px)
    const compactBlocks = extractAtRuleBlocks(
      remoteShellCss,
      '@media (orientation: landscape) and (max-height: 500px)',
    );
    expect(compactBlocks).toHaveLength(1);
    const compact = compactBlocks[0]!;
    expect(compact).toContain('.remote-sidebar.is-drawer .remote-sidebar-header');
    expect(compact).toContain('.remote-sidebar.is-drawer .ah-sb-controls');
    expect(compact).toContain('.remote-sidebar.is-drawer .remote-sidebar-footer');
  });
});
