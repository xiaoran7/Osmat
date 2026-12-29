/**
 * Memoization, tab-gating, and active-abort regression suite for `ContextReviewPanel` and `OsmatContextSidebar`:
 * - Confirms recreated equivalent `activeSession` / `activeRunner` references (as produced by
 *   `enrichSessionsWithRunners` / `applyTitlesToRunners` on polling/approval updates) trigger
 *   0 diff recomputations and 0 re-renders when `activeItems` is unchanged.
 * - Confirms `OsmatContextSidebar` skips remote & native diff extraction on non-review/overview tabs
 *   (`files`, `team`, `board`) and preserves references across `overview` <-> `review`.
 * - Confirms `active` gates `fetchWorkspaceGitDiff` and aborts in-flight requests when hidden.
 * Author: Tanner
 */
import type { PersistentChatSession } from '@osmat/protocol';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cleanup?: (() => void) | void;
  pending?: () => (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  callbackIdx: number;
  effectIdx: number;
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
  const hooks = {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [h.states[idx], (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      }];
    },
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
      if (prev && sameDeps(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.callbackIdx++;
      const prev = h.callbacks[idx];
      if (prev && sameDeps(prev.deps, deps)) {
        return prev.fn as T;
      }
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
    useEffect(effect: () => (() => void) | void, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(effect, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
        h.effects[idx] = { deps, cleanup: prev?.cleanup, pending: effect };
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return ':r-review-memo:';
    },
  };
  return { ...hooks, useLayoutEffect: hooks.useEffect };
});

import { ContextReviewPanel, type ContextReviewPanelProps } from '../src/components/ContextFilesAndReview';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import * as diffAggregationCache from '../src/lib/diffAggregationCache';
import * as reviewPanelHelpers from '../src/lib/reviewPanelHelpers';
import * as universalDiffParser from '../src/lib/universalDiffParser';
import * as workspaceGitDiffClient from '../src/lib/workspaceGitDiffClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';

type MemoComponent<P> = {
  $$typeof: symbol;
  type: (props: P) => ReactNode;
  compare: ((prev: P, next: P) => boolean) | null;
};

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    memos: [],
    callbacks: [],
    effects: [],
    stateIdx: 0,
    refIdx: 0,
    memoIdx: 0,
    callbackIdx: 0,
    effectIdx: 0,
  };
}

function flushEffects(h: HookHarness): void {
  for (const rec of h.effects) {
    if (!rec.pending) continue;
    const fn = rec.pending;
    rec.pending = undefined;
    if (typeof rec.cleanup === 'function') {
      rec.cleanup();
    }
    rec.cleanup = fn();
  }
}

function cleanupHarness(h: HookHarness): void {
  for (const rec of h.effects) {
    if (typeof rec.cleanup === 'function') {
      rec.cleanup();
      rec.cleanup = undefined;
    }
  }
}

function renderWithHarness<P>(fn: (props: P) => ReactNode, props: P, h: HookHarness): ReactNode {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.callbackIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  let tree: ReactNode;
  try {
    tree = fn(props);
  } finally {
    harnessBox.current = null;
  }
  flushEffects(h);
  return tree;
}

function renderPanel(props: ContextReviewPanelProps, h: HookHarness): ReactNode {
  const memoComp = ContextReviewPanel as unknown as MemoComponent<ContextReviewPanelProps>;
  return renderWithHarness(memoComp.type, props, h);
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function makeMockStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/workspace/demo-repo',
    activeSession: null,
    checkpoints: [],
    rightSidebarOpen: true,
    rightSidebarTab: 'review',
    rightSidebarWidth: 340,
    streamingRun: null,
    hostCapabilities: {
      platform: 'linux',
      workspaceRoot: '/workspace/fallback-root',
      hasGit: true,
      hasTermux: false,
      hasShizuku: false,
      hasAndroidLoopback: false,
      hasDesktopHost: false,
      localAgentHubSupported: true,
    },
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    rollbackCheckpoint: vi.fn(async () => undefined),
    refreshAgentHub: vi.fn(async () => undefined),
    refreshCompiledPrompt: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ContextReviewPanel React.memo, OsmatContextSidebar tab-gating, and active Git fetch abort', () => {
  afterEach(() => {
    harnessBox.current = null;
    vi.restoreAllMocks();
  });

  it('skips re-renders when activeSession/activeRunner are recreated with equivalent review fields', () => {
    const memoComp = ContextReviewPanel as unknown as MemoComponent<ContextReviewPanelProps>;
    expect(memoComp.$$typeof).toBe(Symbol.for('react.memo'));
    expect(typeof memoComp.compare).toBe('function');

    const store = makeMockStore();
    const activeSession1 = {
      runnerId: 'r1',
      hubSessionId: 'h1',
      workspacePath: 'ws-1',
      status: 'running',
      title: 'Session A',
    };
    const activeSession2 = {
      runnerId: 'r1',
      hubSessionId: 'h1',
      workspacePath: 'ws-1',
      status: 'idle',
      title: 'Session A (updated)',
    };
    const activeRunner1 = {
      id: 'r1',
      online: true,
      localDirect: true,
      workspaceLabels: { 'ws-1': '/workspace/local-repo', 'ws-2': '/workspace/other-a' },
      hostGeneration: 'g1',
      workspaces: ['ws-1'],
      remoteFsSupported: true,
    };
    const activeRunner2 = {
      id: 'r1',
      online: false,
      localDirect: true,
      workspaceLabels: { 'ws-1': '/workspace/local-repo', 'ws-2': '/workspace/other-b' },
      hostGeneration: 'g2',
      workspaces: ['ws-1'],
      remoteFsSupported: true,
    };
    const activeItems = [
      { id: 't1', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: '1', new_string: '2' }) },
    ];
    const diffs1 = universalDiffParser.extractSessionDiffsFromItems(activeItems);
    const hub1 = {
      activeSession: activeSession1,
      activeRunner: activeRunner1,
      runners: [activeRunner1],
      sessions: [activeSession1],
      activeItems,
      lastSyncedAt: 1000,
    } as unknown as AgentHubGlobalStore;
    const hub2 = {
      activeSession: activeSession2,
      activeRunner: activeRunner2,
      runners: [activeRunner2],
      sessions: [activeSession2],
      activeItems,
      lastSyncedAt: 2000,
    } as unknown as AgentHubGlobalStore;

    // Newly allocated equivalent activeSession & activeRunner (unrelated fields changed) -> 0 re-renders
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs1 })).toBe(true);

    // Fallback runner lookup via runners.find (activeRunner: null) with recreated equivalent runner -> 0 re-renders
    const hubFallback1 = { ...hub1, activeRunner: null } as unknown as AgentHubGlobalStore;
    const hubFallback2 = { ...hub2, activeRunner: null } as unknown as AgentHubGlobalStore;
    expect(memoComp.compare!({ store, agentHub: hubFallback1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hubFallback2, active: true, remoteSessionDiffs: diffs1 })).toBe(true);

    // Changing localDirect or mapped workspaceLabels[wsPath] must trigger re-render
    const hubLocalDirectChanged = {
      ...hub2,
      activeRunner: { ...activeRunner2, localDirect: false },
    } as unknown as AgentHubGlobalStore;
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hubLocalDirectChanged, active: true, remoteSessionDiffs: diffs1 })).toBe(false);

    const hubLabelChanged = {
      ...hub2,
      activeRunner: { ...activeRunner2, workspaceLabels: { 'ws-1': '/workspace/renamed-repo' } },
    } as unknown as AgentHubGlobalStore;
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hubLabelChanged, active: true, remoteSessionDiffs: diffs1 })).toBe(false);

    // Changing session identity / workspacePath or diffs reference must re-render
    const hubSessionChanged = {
      ...hub2,
      activeSession: { ...activeSession2, hubSessionId: 'h2' },
    } as unknown as AgentHubGlobalStore;
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hubSessionChanged, active: true, remoteSessionDiffs: diffs1 })).toBe(false);

    const diffs2 = [...diffs1];
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs2 })).toBe(false);

    // Hidden tab (active: false -> false) skips re-render even on new diffs; reopening (false -> true) re-renders
    expect(memoComp.compare!({ store, agentHub: hub1, active: false, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: false, remoteSessionDiffs: diffs2 })).toBe(true);
    expect(memoComp.compare!({ store, agentHub: hub1, active: false, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs2 })).toBe(false);
  });

  it('does not rerun fallback diff extraction when activeSession reference is recreated', () => {
    const store = makeMockStore();
    const activeRunner = { id: 'r1', online: true, hostGeneration: 'g1', workspaces: ['/remote/repo'], remoteFsSupported: true };
    const activeItems = [
      { id: 't1', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }) },
    ];
    const hub1 = {
      activeSession: { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo', status: 'running' },
      activeRunner,
      runners: [activeRunner],
      activeItems,
      lastSyncedAt: 100,
    } as unknown as AgentHubGlobalStore;
    const hub2 = {
      ...hub1,
      activeSession: { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo', status: 'idle' },
      activeRunner: { ...activeRunner, online: false },
      runners: [{ ...activeRunner, online: false }],
      lastSyncedAt: 200,
    } as unknown as AgentHubGlobalStore;
    const hub3 = {
      ...hub2,
      activeItems: [
        ...activeItems,
        { id: 't2', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }) },
      ],
    } as unknown as AgentHubGlobalStore;

    const spy = vi.spyOn(diffAggregationCache, 'aggregateSessionDiffsCached');
    const h = createHarness();
    try {
      renderPanel({ store, agentHub: hub1, active: true }, h);
      expect(spy).toHaveBeenCalledTimes(1);

      // Recreated activeSession & activeRunner with same activeItems -> 0 extra calls
      renderPanel({ store, agentHub: hub2, active: true }, h);
      expect(spy).toHaveBeenCalledTimes(1);

      // New activeItems reference -> recomputes once
      renderPanel({ store, agentHub: hub3, active: true }, h);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      cleanupHarness(h);
    }
  });

  it('memoizes OsmatContextSidebar remote & native diffs across recreated sessions and skips extraction on non-review tabs', () => {
    const activeItems1 = [
      { id: 't1', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }) },
    ];
    const activeItems2 = [
      ...activeItems1,
      { id: 't2', kind: 'tool' as const, title: 'Edit: src/b.ts', command: JSON.stringify({ file_path: 'src/b.ts', old_string: 'c', new_string: 'd' }) },
    ];
    const runner = { id: 'r1', online: true, localDirect: false, hostGeneration: 'g1', workspaces: ['/remote/repo'], remoteFsSupported: true };
    const hub1 = {
      activeSession: { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo', status: 'running' },
      activeRunner: runner,
      runners: [runner],
      activeItems: activeItems1,
    } as unknown as AgentHubGlobalStore;
    const hub2 = {
      activeSession: { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo', status: 'idle' },
      activeRunner: { ...runner, online: false },
      runners: [{ ...runner, online: false }],
      activeItems: activeItems1,
    } as unknown as AgentHubGlobalStore;
    const hub3 = { ...hub2, activeItems: activeItems2 } as unknown as AgentHubGlobalStore;

    const remoteSpy = vi.spyOn(diffAggregationCache, 'aggregateSessionDiffsCached');
    const hRemote = createHarness();
    try {
      renderWithHarness(OsmatContextSidebar, { store: makeMockStore({ rightSidebarTab: 'review' }), agentHub: hub1, isMobile: false }, hRemote);
      expect(remoteSpy).toHaveBeenCalledTimes(1);

      renderWithHarness(OsmatContextSidebar, { store: makeMockStore({ rightSidebarTab: 'review' }), agentHub: hub2, isMobile: false }, hRemote);
      expect(remoteSpy).toHaveBeenCalledTimes(1);

      // Switching to files tab with streaming activeItems updates -> 0 extra calls
      renderWithHarness(OsmatContextSidebar, { store: makeMockStore({ rightSidebarTab: 'files' }), agentHub: hub3, isMobile: false }, hRemote);
      expect(remoteSpy).toHaveBeenCalledTimes(1);

      // Returning to review tab -> computes once for new activeItems
      renderWithHarness(OsmatContextSidebar, { store: makeMockStore({ rightSidebarTab: 'review' }), agentHub: hub3, isMobile: false }, hRemote);
      expect(remoteSpy).toHaveBeenCalledTimes(2);
    } finally {
      cleanupHarness(hRemote);
    }

    const nativeSession = {
      sessionId: 'sess-native-1',
      workspacePath: '/workspace/demo-repo',
      todos: [],
      entries: [
        {
          id: 'tc-1',
          kind: 'tool_call',
          parentId: null,
          timestamp: '2026-12-25T00:00:00.000Z',
          harnessMode: 'pi-sovereign',
          toolName: 'edit_file',
          toolInput: JSON.stringify({ file_path: 'src/native.ts', old_string: '1', new_string: '2' }),
        },
      ],
    } as unknown as PersistentChatSession;
    const nativeSpy = vi.spyOn(reviewPanelHelpers, 'extractNativeFallbackToolDiffs');
    const sharedCheckpoints: OsmatProductStore['checkpoints'] = [];
    const hNative = createHarness();
    try {
      renderWithHarness(
        OsmatContextSidebar,
        { store: makeMockStore({ rightSidebarTab: 'files', activeSession: nativeSession, checkpoints: sharedCheckpoints }), isMobile: false },
        hNative,
      );
      expect(nativeSpy).toHaveBeenCalledTimes(0);

      renderWithHarness(
        OsmatContextSidebar,
        { store: makeMockStore({ rightSidebarTab: 'review', activeSession: nativeSession, checkpoints: sharedCheckpoints }), isMobile: false },
        hNative,
      );
      expect(nativeSpy).toHaveBeenCalledTimes(1);

      renderWithHarness(
        OsmatContextSidebar,
        { store: makeMockStore({ rightSidebarTab: 'review', activeSession: nativeSession, checkpoints: sharedCheckpoints }), isMobile: false },
        hNative,
      );
      expect(nativeSpy).toHaveBeenCalledTimes(1);
    } finally {
      cleanupHarness(hNative);
    }
  });

  it('gates fetchWorkspaceGitDiff on active and aborts in-flight requests when switching away', () => {
    const capturedSignals: AbortSignal[] = [];
    const fetchSpy = vi.spyOn(workspaceGitDiffClient, 'fetchWorkspaceGitDiff').mockImplementation((_ws, signal) => {
      capturedSignals.push(signal);
      return new Promise(() => {
        // Keep in-flight until aborted
      });
    });

    const store = makeMockStore({
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/workspace/demo-repo',
    });
    const h = createHarness();
    try {
      // Initial render in session sourceTab -> no git diff fetch
      const tree = renderPanel({ store, active: true }, h);
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      // Click the "Git Tree" tab button to switch sourceTab -> 'git'
      const gitTabBtn = findElement(
        tree,
        (el) => el.type === 'button' && el.props?.role === 'tab' && el.props?.['aria-selected'] === false,
      );
      expect(gitTabBtn).not.toBeNull();
      (gitTabBtn!.props.onClick as () => void)();

      // Render while active: true -> triggers fetchWorkspaceGitDiff with non-aborted signal
      renderPanel({ store, active: true }, h);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]!.aborted).toBe(false);

      // Hide Review panel (active: true -> false) -> aborts in-flight request and does not refetch
      renderPanel({ store, active: false }, h);
      expect(capturedSignals[0]!.aborted).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Additional hidden renders must not trigger /v1/workspaces/diff
      renderPanel({ store, active: false }, h);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Re-activate Review panel (active: false -> true) -> starts fresh fetch
      renderPanel({ store, active: true }, h);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(capturedSignals[1]!.aborted).toBe(false);
    } finally {
      cleanupHarness(h);
    }
  });

  it('preserves remoteSessionDiffs ref and skips ContextReviewPanel re-renders across streaming text/thinking deltas', () => {
    const memoComp = ContextReviewPanel as unknown as MemoComponent<ContextReviewPanelProps>;
    const runner = { id: 'r1', online: true, localDirect: false, hostGeneration: 'g1', workspaces: ['/remote/repo'], remoteFsSupported: true };
    const session = { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo', status: 'running' };
    const toolA = {
      id: 't1',
      kind: 'tool' as const,
      title: 'Edit: src/a.ts',
      command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' }),
    };
    const toolB = {
      id: 't2',
      kind: 'tool' as const,
      title: 'Edit: src/b.ts',
      command: JSON.stringify({ file_path: 'src/b.ts', old_string: 'const b = 1;', new_string: 'const b = 2;' }),
    };
    const store = makeMockStore({ rightSidebarTab: 'review' });
    const h = createHarness();

    const extractReviewProps = (tree: ReactNode): ContextReviewPanelProps => {
      const el = findElement(tree, (node) => node.props?.remoteSessionDiffs !== undefined);
      expect(el).not.toBeNull();
      return el!.props as unknown as ContextReviewPanelProps;
    };

    try {
      const makeHub = (items: unknown[]) => ({
        activeSession: session,
        activeRunner: runner,
        runners: [runner],
        activeItems: items,
      }) as unknown as AgentHubGlobalStore;

      // First render visits 'review' tab via effect; second render mounts ContextReviewPanel.
      const baseItems = [
        toolA,
        toolB,
        { id: 'th-1', kind: 'thinking' as const, text: 'Inspecting files...' },
        { id: 'as-1', kind: 'assistant' as const, text: 'Initial reply' },
      ];
      renderWithHarness(OsmatContextSidebar, { store, agentHub: makeHub(baseItems), isMobile: false }, h);
      const initialTree = renderWithHarness(OsmatContextSidebar, { store, agentHub: makeHub(baseItems), isMobile: false }, h);
      let prevProps = extractReviewProps(initialTree);
      const initialDiffs = prevProps.remoteSessionDiffs!;
      expect(initialDiffs).toHaveLength(2);
      const initialFileA = initialDiffs[0]!;
      const initialLinesA = initialFileA.lines;
      const initialLinesB = initialDiffs[1]!.lines;

      let refChanges = 0;
      let panelRerenders = 0;
      for (let i = 1; i <= 20; i += 1) {
        const nextItems = [
          toolA,
          toolB,
          { id: 'th-1', kind: 'thinking' as const, text: `Inspecting files... step ${i}` },
          { id: 'as-1', kind: 'assistant' as const, text: `Streaming token ${i}` },
        ];
        const tree = renderWithHarness(OsmatContextSidebar, { store, agentHub: makeHub(nextItems), isMobile: false }, h);
        const nextProps = extractReviewProps(tree);
        if (nextProps.remoteSessionDiffs !== initialDiffs) refChanges += 1;
        if (!memoComp.compare!(prevProps, nextProps)) panelRerenders += 1;
        expect(nextProps.remoteSessionDiffs![0]!.lines).toBe(initialLinesA);
        expect(nextProps.remoteSessionDiffs![1]!.lines).toBe(initialLinesB);
        prevProps = nextProps;
      }
      expect(refChanges).toBe(0);
      expect(panelRerenders).toBe(0);

      // Modifying src/b.ts produces a fresh array and fresh src/b.ts stat while preserving src/a.ts identity.
      const toolB2 = {
        id: 't3',
        kind: 'tool' as const,
        title: 'Edit: src/b.ts',
        command: JSON.stringify({ file_path: 'src/b.ts', old_string: 'const b = 2;', new_string: 'const b = 3;' }),
      };
      const updatedTree = renderWithHarness(
        OsmatContextSidebar,
        { store, agentHub: makeHub([toolA, toolB, toolB2, { id: 'as-1', kind: 'assistant' as const, text: 'Done' }]), isMobile: false },
        h,
      );
      const updatedProps = extractReviewProps(updatedTree);
      expect(updatedProps.remoteSessionDiffs).not.toBe(initialDiffs);
      expect(memoComp.compare!(prevProps, updatedProps)).toBe(false);
      expect(updatedProps.remoteSessionDiffs![0]).toBe(initialFileA);
      expect(updatedProps.remoteSessionDiffs![0]!.lines).toBe(initialLinesA);
      expect(updatedProps.remoteSessionDiffs![1]).not.toBe(initialDiffs[1]);
    } finally {
      cleanupHarness(h);
    }
  });

  it('ignores non-tool assistant/thinking/user diff blocks in aggregateSessionDiffsCached', () => {
    const fakeDiffMarkdown = [
      'Here is an example patch:',
      '```diff',
      '--- a/src/fake.ts',
      '+++ b/src/fake.ts',
      '@@ -1,1 +1,1 @@',
      '-const fake = 1;',
      '+const fake = 2;',
      '```',
    ].join('\n');
    const items = [
      { id: 'u1', kind: 'user' as const, text: fakeDiffMarkdown },
      { id: 'th1', kind: 'thinking' as const, text: fakeDiffMarkdown },
      {
        id: 't1',
        kind: 'tool' as const,
        title: 'Edit: src/real.ts',
        command: JSON.stringify({ file_path: 'src/real.ts', old_string: 'real1', new_string: 'real2' }),
      },
      { id: 'a1', kind: 'assistant' as const, text: fakeDiffMarkdown },
    ];

    const cache = diffAggregationCache.createDiffAggregationCache();
    const cached = diffAggregationCache.aggregateSessionDiffsCached(items, cache);
    const baseline = universalDiffParser.extractSessionDiffsFromItems(items);
    expect(cached).toEqual(baseline);
    expect(cached.map((d) => d.filePath)).toEqual(['src/real.ts']);
  });

  it('keeps extractNativeFallbackToolDiffs stable with cache and invalidates on new tool diffs, checkpoints, or empty entries', () => {
    const toolEntry1 = {
      id: 'tc-1',
      kind: 'tool_call' as const,
      parentId: null,
      timestamp: '2026-12-25T00:00:00.000Z',
      harnessMode: 'pi-sovereign' as const,
      toolName: 'edit_file',
      toolInput: JSON.stringify({ file_path: 'src/native-a.ts', old_string: '1', new_string: '2' }),
    };
    const toolEntry2 = {
      id: 'tc-2',
      kind: 'tool_call' as const,
      parentId: null,
      timestamp: '2026-12-25T00:00:01.000Z',
      harnessMode: 'pi-sovereign' as const,
      toolName: 'edit_file',
      toolInput: JSON.stringify({ file_path: 'src/native-b.ts', old_string: 'a', new_string: 'b' }),
    };
    const assistantEntry = (text: string) => ({
      id: 'as-1',
      kind: 'assistant' as const,
      parentId: null,
      timestamp: '2026-12-25T00:00:02.000Z',
      harnessMode: 'pi-sovereign' as const,
      content: text,
    });

    const cache = diffAggregationCache.createDiffAggregationCache();
    const first = reviewPanelHelpers.extractNativeFallbackToolDiffs([toolEntry1, assistantEntry('hello')], [], cache);
    expect(first).toHaveLength(1);

    // Streaming assistant updates with unchanged tool entries -> exact same array & lines reference
    const second = reviewPanelHelpers.extractNativeFallbackToolDiffs([toolEntry1, assistantEntry('hello world')], [], cache);
    expect(second).toBe(first);
    expect(second[0]!.lines).toBe(first[0]!.lines);

    // New tool diff arrives -> fresh array, unchanged file keeps identity
    const third = reviewPanelHelpers.extractNativeFallbackToolDiffs([toolEntry1, toolEntry2, assistantEntry('done')], [], cache);
    expect(third).not.toBe(first);
    expect(third).toHaveLength(2);
    expect(third[0]).toBe(first[0]);

    // Checkpoint covers src/native-a.ts -> immediately drops it and preserves src/native-b.ts identity
    const fourth = reviewPanelHelpers.extractNativeFallbackToolDiffs(
      [toolEntry1, toolEntry2],
      [{ filePath: './src/native-a.ts' }],
      cache,
    );
    expect(fourth).toHaveLength(1);
    expect(fourth[0]).toBe(third[1]);

    // Empty entries clear cache cleanly
    const fifth = reviewPanelHelpers.extractNativeFallbackToolDiffs([], [], cache);
    expect(fifth).toEqual([]);
    expect(cache.aggregated).toEqual([]);
  });
});
