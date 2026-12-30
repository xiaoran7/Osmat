/**
 * Regression suite for `ContextSubagentsPanel` preview windowing, anchor preservation,
 * local bottom-follow + `JumpToLatest`, and live `MarkdownView` `isStreaming` mode.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
  dirty: boolean;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        const prev = h.states[idx];
        const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, resolved)) {
          h.states[idx] = resolved;
          h.dirty = true;
        }
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import type { RemoteTranscriptItem } from '../src/lib/agenthubRemoteClient';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { ContextSubagentsPanel } from '../src/components/ContextSubagentsPanel';
import { MarkdownView } from '../src/components/MarkdownView';
import { JumpToLatest } from '../src/components/TimelineMessageActions';

const ENTRY_HEIGHT = 60;
const WINDOW_BAR_HEIGHT = 40;
const CLIENT_HEIGHT = 360;

interface FakeEntryNode {
  dataset: { subagentEntryId: string };
  offsetTop: number;
  getBoundingClientRect: () => DOMRect;
}

interface FakeLogElement {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  entries: FakeEntryNode[];
  hasWindowBar: boolean;
  getBoundingClientRect: () => DOMRect;
  querySelector: (selector: string) => FakeEntryNode | null;
  querySelectorAll: (selector: string) => FakeEntryNode[];
  syncFromTree: (tree: ReactNode) => void;
  visualTopOf: (id: string) => number;
}

function createFakeLogElement(): FakeLogElement {
  const el: FakeLogElement = {
    scrollTop: 0,
    clientHeight: CLIENT_HEIGHT,
    scrollHeight: 0,
    entries: [],
    hasWindowBar: false,
    getBoundingClientRect: () => ({
      top: 100,
      bottom: 100 + CLIENT_HEIGHT,
      left: 0,
      right: 320,
      width: 320,
      height: CLIENT_HEIGHT,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }),
    querySelector(selector: string) {
      if (selector === '[data-subagent-entry-id]') return el.entries[0] ?? null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '[data-subagent-entry-id]') return el.entries;
      return [];
    },
    syncFromTree(tree: ReactNode) {
      const hasBar = findAll(tree, node => classList(node).includes('ctx-subagent-window-bar')).length > 0;
      const entryEls = findAll(tree, node => typeof (node.props as Record<string, unknown>)['data-subagent-entry-id'] === 'string');
      el.hasWindowBar = hasBar;
      let y = hasBar ? WINDOW_BAR_HEIGHT : 0;
      el.entries = entryEls.map((node) => {
        const id = String((node.props as Record<string, unknown>)['data-subagent-entry-id']);
        const top = y;
        y += ENTRY_HEIGHT;
        return {
          dataset: { subagentEntryId: id },
          offsetTop: top,
          getBoundingClientRect: () => ({
            top: 100 + top - el.scrollTop,
            bottom: 100 + top + ENTRY_HEIGHT - el.scrollTop,
            left: 0,
            right: 320,
            width: 320,
            height: ENTRY_HEIGHT,
            x: 0,
            y: 100 + top - el.scrollTop,
            toJSON: () => ({}),
          }),
        };
      });
      el.scrollHeight = y;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (el.scrollTop > maxScroll) el.scrollTop = maxScroll;
    },
    visualTopOf(id: string) {
      const node = el.entries.find(item => item.dataset.subagentEntryId === id);
      if (!node) throw new Error(`Entry ${id} not rendered`);
      return node.getBoundingClientRect().top - el.getBoundingClientRect().top;
    },
  };
  return el;
}

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0, dirty: false };
}

function classList(el: ReactElement): string[] {
  const cn = (el.props as { className?: string }).className;
  return typeof cn === 'string' ? cn.split(/\s+/).filter(Boolean) : [];
}

function findAll(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    if (predicate(node)) out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props.children !== undefined) findAll(props.children, predicate, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) return textContent((node.props as { children?: ReactNode }).children);
  return '';
}

function renderPanel(
  props: Parameters<typeof ContextSubagentsPanel>[0],
  h: HookHarness,
  fakeLog: FakeLogElement,
): ReactNode {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 6; pass += 1) {
    h.dirty = false;
    h.stateIdx = 0;
    h.refIdx = 0;
    h.memoIdx = 0;
    h.effectIdx = 0;
    harnessBox.current = h;
    try {
      tree = ContextSubagentsPanel(props);
      // Attach fakeLog ref whenever the preview log element is rendered
      const logDiv = findAll(tree, el => classList(el).includes('ctx-subagent-log'))[0];
      if (logDiv) {
        const refProp = (logDiv.props as { ref?: { current: unknown } }).ref;
        fakeLog.syncFromTree(tree);
        if (refProp && typeof refProp === 'object') refProp.current = fakeLog;
      }
      for (const eff of h.effects) {
        if (!eff.cleanup) {
          const cleanup = eff.fn();
          eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
        }
      }
    } finally {
      harnessBox.current = null;
    }
    if (!h.dirty) break;
  }
  return tree;
}

function makeMessages(count: number, prefix = 'm'): RemoteTranscriptItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    kind: i % 2 === 0 ? 'user' : 'assistant',
    text: i % 2 === 0 ? `User question ${i}` : `Assistant reply ${i}`,
    timestamp: 1_700_000_000_000 + i * 1000,
  }));
}

function makeHubFixture(options: {
  activeItems: RemoteTranscriptItem[];
  activeExecutionState?: string;
  activeSubagentId?: 'sub-1' | 'sub-2' | 'parent';
}): AgentHubGlobalStore {
  const { activeItems, activeExecutionState = 'completed', activeSubagentId = 'sub-1' } = options;
  const runner: RemoteRunnerInfo = {
    id: 'r1',
    online: true,
    hostGeneration: 'gen-1',
    universalPreview: true,
    workspaces: ['ws-demo-0123456789abcdef'],
    workspaceLabels: { 'ws-demo-0123456789abcdef': 'demo' },
    remoteFsSupported: false,
    candidates: [],
  };
  const parentSession: RemoteSessionInfo = {
    agent: 'codex',
    runnerId: 'r1',
    hubSessionId: 'hub-parent',
    providerSessionId: 'prov-parent',
    workspacePath: 'ws-demo-0123456789abcdef',
    title: 'Parent Task',
    hostGeneration: 'gen-1',
    controlConnected: true,
    online: true,
    executionState: 'idle',
    subagents: [
      { id: 'sub-1', providerSessionId: 'prov-sub-1', title: 'Worker Alpha', executionState: activeExecutionState },
      { id: 'sub-2', providerSessionId: 'prov-sub-2', title: 'Worker Beta', executionState: 'completed' },
    ],
  };
  const sub1Session: RemoteSessionInfo = {
    agent: 'codex',
    runnerId: 'r1',
    hubSessionId: 'hub-sub-1',
    providerSessionId: 'prov-sub-1',
    parentProviderSessionId: 'prov-parent',
    workspacePath: 'ws-demo-0123456789abcdef',
    title: 'Worker Alpha',
    hostGeneration: 'gen-1',
    controlConnected: true,
    online: true,
    executionState: activeExecutionState,
  };
  const sub2Session: RemoteSessionInfo = {
    agent: 'codex',
    runnerId: 'r1',
    hubSessionId: 'hub-sub-2',
    providerSessionId: 'prov-sub-2',
    parentProviderSessionId: 'prov-parent',
    workspacePath: 'ws-demo-0123456789abcdef',
    title: 'Worker Beta',
    hostGeneration: 'gen-1',
    controlConnected: true,
    online: true,
    executionState: 'completed',
  };
  const activeSession = activeSubagentId === 'sub-1'
    ? sub1Session
    : activeSubagentId === 'sub-2'
      ? sub2Session
      : parentSession;
  return {
    runners: [runner],
    sessions: [parentSession, sub1Session, sub2Session],
    activeSession,
    activeItems,
    pendingCountForSession: () => 0,
    fromCache: false,
    browserOnline: true,
  } as unknown as AgentHubGlobalStore;
}

describe('ContextSubagentsPanel preview windowing, anchor preservation, bottom-follow, and streaming', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    while (harnesses.length) {
      const h = harnesses.pop()!;
      for (const eff of h.effects) eff.cleanup?.();
    }
  });

  function openSubagent(hub: AgentHubGlobalStore, isEn = true, subIndex = 0) {
    const h = createHarness();
    harnesses.push(h);
    const fakeLog = createFakeLogElement();
    const listTree = renderPanel({ hub, isEn, onOpenSession: vi.fn() }, h, fakeLog);
    const rows = findAll(listTree, el => el.type === 'button' && classList(el).includes('ah-tree-subrow'));
    expect(rows.length).toBeGreaterThan(subIndex);
    (rows[subIndex]!.props as { onClick: () => void }).onClick();
    const previewTree = renderPanel({ hub, isEn, onOpenSession: vi.fn() }, h, fakeLog);
    return { h, fakeLog, tree: previewTree };
  }

  it('replaces silent 16-item truncation with expandable windowing, localized hidden count, and subagent switch reset', () => {
    const items = makeMessages(40);
    const hub = makeHubFixture({ activeItems: items });
    const { h, fakeLog, tree: initialTree } = openSubagent(hub, true, 0);

    // Pinned flex pane classes present
    const section = findAll(initialTree, el => el.type === 'section')[0]!;
    expect(classList(section)).toContain('is-preview');
    expect(findAll(initialTree, el => classList(el).includes('ctx-subagent-open-btn'))).toHaveLength(1);

    // Initially renders latest 16 messages (m-24..m-39) and hides 24
    expect(fakeLog.entries.map(e => e.dataset.subagentEntryId)).toEqual(items.slice(-16).map(i => i.id));
    const bar = findAll(initialTree, el => classList(el).includes('ctx-subagent-window-bar'))[0]!;
    expect(textContent(bar)).toContain('24 earlier messages hidden');
    const windowBtns = findAll(bar, el => el.type === 'button');
    expect(windowBtns.map(b => textContent(b))).toEqual(['Load earlier (+16)', 'Show all']);

    // Click Load earlier (+16) -> 32 visible (m-8..m-39), 8 hidden
    (windowBtns[0]!.props as { onClick: () => void }).onClick();
    const expandedTree = renderPanel({ hub, isEn: true }, h, fakeLog);
    expect(fakeLog.entries.map(e => e.dataset.subagentEntryId)).toEqual(items.slice(-32).map(i => i.id));
    const bar2 = findAll(expandedTree, el => classList(el).includes('ctx-subagent-window-bar'))[0]!;
    expect(textContent(bar2)).toContain('8 earlier messages hidden');
    const windowBtns2 = findAll(bar2, el => el.type === 'button');
    expect(textContent(windowBtns2[0]!)).toBe('Load earlier (+8)');

    // Click Show all -> all 40 visible, window bar disappears
    (windowBtns2[1]!.props as { onClick: () => void }).onClick();
    const allTree = renderPanel({ hub, isEn: true }, h, fakeLog);
    expect(fakeLog.entries.map(e => e.dataset.subagentEntryId)).toEqual(items.map(i => i.id));
    expect(findAll(allTree, el => classList(el).includes('ctx-subagent-window-bar'))).toHaveLength(0);

    // Switch to another subagent resets visibleCount back to 16
    const hub2 = makeHubFixture({ activeItems: makeMessages(25, 'b'), activeSubagentId: 'sub-2' });
    const { fakeLog: fakeLog2, tree: zhTree } = openSubagent(hub2, false, 1);
    expect(fakeLog2.entries).toHaveLength(16);
    const zhBar = findAll(zhTree, el => classList(el).includes('ctx-subagent-window-bar'))[0]!;
    expect(textContent(zhBar)).toContain('已隐藏 9 条更早消息');
    expect(findAll(zhBar, el => el.type === 'button').map(b => textContent(b))).toEqual(['加载更早 (+9)', '显示全部']);
  });

  it('preserves 0px reading anchor on new appends while paused off-bottom without evicting top items', () => {
    const initial = makeMessages(20);
    const hub1 = makeHubFixture({ activeItems: initial, activeExecutionState: 'running' });
    const { h, fakeLog, tree: tree1 } = openSubagent(hub1, true, 0);

    // Opened scrolled to bottom
    expect(fakeLog.scrollTop).toBe(fakeLog.scrollHeight - fakeLog.clientHeight);
    expect(fakeLog.entries.map(e => e.dataset.subagentEntryId)).toEqual(initial.slice(-16).map(i => i.id));

    // User scrolls upward away from bottom
    fakeLog.scrollTop = 180;
    const logDiv = findAll(tree1, el => classList(el).includes('ctx-subagent-log'))[0]!;
    (logDiv.props as { onScroll: (e: { target: unknown; currentTarget: unknown }) => void }).onScroll({
      target: fakeLog,
      currentTarget: fakeLog,
    });
    renderPanel({ hub: hub1, isEn: true }, h, fakeLog);

    const anchorId = 'm-6';
    const visualTopBefore = fakeLog.visualTopOf(anchorId);

    // Append 3 new entries while paused off-bottom
    const appended = [...initial, ...makeMessages(3, 'new')];
    const hub2 = makeHubFixture({ activeItems: appended, activeExecutionState: 'running' });
    renderPanel({ hub: hub2, isEn: true }, h, fakeLog);

    // Top item m-4 must NOT be evicted; visible count grew from 16 -> 19
    expect(fakeLog.entries[0]!.dataset.subagentEntryId).toBe('m-4');
    expect(fakeLog.entries).toHaveLength(19);
    expect(fakeLog.scrollTop).toBe(180);
    expect(fakeLog.visualTopOf(anchorId) - visualTopBefore).toBe(0);
  });

  it('preserves 0px reading anchor on manual Load earlier and Show all expansions', () => {
    const items = makeMessages(40);
    const hub = makeHubFixture({ activeItems: items });
    const { h, fakeLog, tree: tree1 } = openSubagent(hub, true, 0);

    // Scroll near top to click Load earlier
    fakeLog.scrollTop = 12;
    const logDiv = findAll(tree1, el => classList(el).includes('ctx-subagent-log'))[0]!;
    (logDiv.props as { onScroll: (e: { target: unknown; currentTarget: unknown }) => void }).onScroll({
      target: fakeLog,
      currentTarget: fakeLog,
    });
    const scrolledTree = renderPanel({ hub, isEn: true }, h, fakeLog);

    const firstAnchorBeforeLoad = 'm-24';
    const visualTopBeforeLoad = fakeLog.visualTopOf(firstAnchorBeforeLoad);

    const loadEarlierBtn = findAll(scrolledTree, el => el.type === 'button' && classList(el).includes('ctx-subagent-window-btn'))[0]!;
    (loadEarlierBtn.props as { onClick: () => void }).onClick();
    const afterLoadTree = renderPanel({ hub, isEn: true }, h, fakeLog);

    // 16 entries * 60px = 960px prepended -> scrollTop becomes 12 + 960 = 972, visual shift = 0px
    expect(fakeLog.scrollTop).toBe(12 + 16 * ENTRY_HEIGHT);
    expect(fakeLog.visualTopOf(firstAnchorBeforeLoad) - visualTopBeforeLoad).toBe(0);

    // Now click Show all (prepends remaining 8 entries = 480px, removes 40px window bar -> net +440px)
    const firstAnchorBeforeShowAll = 'm-8';
    const visualTopBeforeShowAll = fakeLog.visualTopOf(firstAnchorBeforeShowAll);
    const showAllBtn = findAll(afterLoadTree, el => el.type === 'button' && classList(el).includes('ctx-subagent-window-btn'))[1]!;
    (showAllBtn.props as { onClick: () => void }).onClick();
    renderPanel({ hub, isEn: true }, h, fakeLog);

    expect(fakeLog.scrollTop).toBe(972 + 8 * ENTRY_HEIGHT - WINDOW_BAR_HEIGHT);
    expect(fakeLog.visualTopOf(firstAnchorBeforeShowAll) - visualTopBeforeShowAll).toBe(0);
  });

  it('tracks bottom-follow with 24px threshold, ignores inner code-block scrolls, and recovers via JumpToLatest', () => {
    const items = makeMessages(20);
    const hub = makeHubFixture({ activeItems: items, activeExecutionState: 'running' });
    const { h, fakeLog, tree: tree1 } = openSubagent(hub, true, 0);

    // Initially at bottom -> JumpToLatest hidden
    expect(findAll(tree1, el => el.type === JumpToLatest)).toHaveLength(0);

    // Inner code-block scroll event (target !== currentTarget) must be ignored
    const logDiv = findAll(tree1, el => classList(el).includes('ctx-subagent-log'))[0]!;
    const innerCodeEl = { scrollTop: 0, scrollHeight: 500, clientHeight: 100 };
    (logDiv.props as { onScroll: (e: { target: unknown; currentTarget: unknown }) => void }).onScroll({
      target: innerCodeEl,
      currentTarget: fakeLog,
    });
    const afterInnerScroll = renderPanel({ hub, isEn: true }, h, fakeLog);
    expect(findAll(afterInnerScroll, el => el.type === JumpToLatest)).toHaveLength(0);

    // Scrolling up by 20px (within 24px threshold) keeps bottom-follow active
    fakeLog.scrollTop = fakeLog.scrollHeight - fakeLog.clientHeight - 20;
    (logDiv.props as { onScroll: (e: { target: unknown; currentTarget: unknown }) => void }).onScroll({
      target: fakeLog,
      currentTarget: fakeLog,
    });
    const withinThresholdTree = renderPanel({ hub, isEn: true }, h, fakeLog);
    expect(findAll(withinThresholdTree, el => el.type === JumpToLatest)).toHaveLength(0);

    // Scrolling up by 120px (> 24px) pauses bottom-follow and renders JumpToLatest with running=true
    fakeLog.scrollTop = fakeLog.scrollHeight - fakeLog.clientHeight - 120;
    (logDiv.props as { onScroll: (e: { target: unknown; currentTarget: unknown }) => void }).onScroll({
      target: fakeLog,
      currentTarget: fakeLog,
    });
    const pausedTree = renderPanel({ hub, isEn: true }, h, fakeLog);
    const jumpEls = findAll(pausedTree, el => el.type === JumpToLatest);
    expect(jumpEls).toHaveLength(1);
    expect((jumpEls[0]!.props as { running: boolean }).running).toBe(true);

    // Clicking JumpToLatest scrolls to bottom and hides the button
    (jumpEls[0]!.props as { onClick: () => void }).onClick();
    const resumedTree = renderPanel({ hub, isEn: true }, h, fakeLog);
    expect(fakeLog.scrollTop).toBe(fakeLog.scrollHeight - fakeLog.clientHeight);
    expect(findAll(resumedTree, el => el.type === JumpToLatest)).toHaveLength(0);
  });

  it('propagates isStreaming={true} only on the trailing assistant message when active and running', () => {
    // 6 messages: 0(user), 1(assistant), 2(user), 3(assistant), 4(user), 5(assistant)
    const items = makeMessages(6);

    // Case 1: Active & running -> only last MarkdownView (index 5) gets isStreaming=true
    const runningHub = makeHubFixture({ activeItems: items, activeExecutionState: 'running', activeSubagentId: 'sub-1' });
    const { tree: runningTree } = openSubagent(runningHub, true, 0);
    const runningMarkdowns = findAll(runningTree, el => el.type === MarkdownView);
    expect(runningMarkdowns).toHaveLength(3);
    expect(runningMarkdowns.map(el => (el.props as { isStreaming?: boolean }).isStreaming)).toEqual([false, false, true]);

    // Case 2: Active & completed -> all MarkdownViews get isStreaming=false
    const doneHub = makeHubFixture({ activeItems: items, activeExecutionState: 'completed', activeSubagentId: 'sub-1' });
    const { tree: doneTree } = openSubagent(doneHub, true, 0);
    const doneMarkdowns = findAll(doneTree, el => el.type === MarkdownView);
    expect(doneMarkdowns.map(el => (el.props as { isStreaming?: boolean }).isStreaming)).toEqual([false, false, false]);

    // Case 3: Trailing entry is a user message even while running -> earlier assistant MarkdownViews stay isStreaming=false
    const userLastItems = makeMessages(5); // ends with index 4 (user)
    const userLastHub = makeHubFixture({ activeItems: userLastItems, activeExecutionState: 'running', activeSubagentId: 'sub-1' });
    const { tree: userLastTree } = openSubagent(userLastHub, true, 0);
    const userLastMarkdowns = findAll(userLastTree, el => el.type === MarkdownView);
    expect(userLastMarkdowns.map(el => (el.props as { isStreaming?: boolean }).isStreaming)).toEqual([false, false]);
  });
});
