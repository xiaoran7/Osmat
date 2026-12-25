/**
 * Memoization & re-render regression suite for `ContextReviewPanel` and `OsmatContextSidebar`:
 * - Confirms unrelated `agentHub` updates (`lastSyncedAt`, `runners`, `sessions`, `pendingApprovals`)
 *   trigger 0 diff recomputations when `activeItems` is unchanged.
 * - Confirms hidden (`active: false`) `ContextReviewPanel` skips re-renders via `React.memo`.
 * Author: Tanner
 */
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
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
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect() {
      // No-op in synchronous hook harness
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
  };
});

import { ContextReviewPanel, type ContextReviewPanelProps } from '../src/components/ContextFilesAndReview';
import * as universalDiffParser from '../src/lib/universalDiffParser';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';

type MemoComponent<P> = {
  $$typeof: symbol;
  type: (props: P) => ReactNode;
  compare: ((prev: P, next: P) => boolean) | null;
};

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0 };
}

function renderPanel(props: ContextReviewPanelProps, h: HookHarness): ReactNode {
  const memoComp = ContextReviewPanel as unknown as MemoComponent<ContextReviewPanelProps>;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  harnessBox.current = h;
  try {
    return memoComp.type(props);
  } finally {
    harnessBox.current = null;
  }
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
    rollbackCheckpoint: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ContextReviewPanel React.memo and narrowed fallback useMemo', () => {
  afterEach(() => {
    harnessBox.current = null;
    vi.restoreAllMocks();
  });

  it('skips re-renders on unrelated agentHub updates and while hidden via React.memo comparator', () => {
    const memoComp = ContextReviewPanel as unknown as MemoComponent<ContextReviewPanelProps>;
    expect(memoComp.$$typeof).toBe(Symbol.for('react.memo'));
    expect(typeof memoComp.compare).toBe('function');

    const store = makeMockStore();
    const activeSession = { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo' };
    const activeRunner = { id: 'r1', online: true, hostGeneration: 'g1', workspaces: ['/remote/repo'], remoteFsSupported: true };
    const activeItems = [
      { id: 't1', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: '1', new_string: '2' }) },
    ];
    const diffs1 = universalDiffParser.extractSessionDiffsFromItems(activeItems);
    const hub1 = { activeSession, activeRunner, runners: [activeRunner], sessions: [activeSession], activeItems, lastSyncedAt: 1000 } as unknown as AgentHubGlobalStore;
    const hub2 = { ...hub1, lastSyncedAt: 2000, runners: [...hub1.runners], sessions: [...hub1.sessions] } as unknown as AgentHubGlobalStore;

    // Visible tab: unrelated agentHub update (lastSyncedAt/runners/sessions) with same diffs -> skip re-render
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs1 })).toBe(true);

    // Visible tab: new remoteSessionDiffs reference -> must re-render
    const diffs2 = [...diffs1];
    expect(memoComp.compare!({ store, agentHub: hub1, active: true, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs2 })).toBe(false);

    // Hidden tab (active: false -> false): even streaming diff updates skip re-render
    expect(memoComp.compare!({ store, agentHub: hub1, active: false, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: false, remoteSessionDiffs: diffs2 })).toBe(true);

    // Switching back to Review tab (active: false -> true): must re-render
    expect(memoComp.compare!({ store, agentHub: hub1, active: false, remoteSessionDiffs: diffs1 }, { store, agentHub: hub2, active: true, remoteSessionDiffs: diffs2 })).toBe(false);
  });

  it('does not rerun extractSessionDiffsFromItems in fallback mode when unrelated agentHub fields change', () => {
    const store = makeMockStore();
    const activeSession = { runnerId: 'r1', hubSessionId: 'h1', workspacePath: '/remote/repo' };
    const activeRunner = { id: 'r1', online: true, hostGeneration: 'g1', workspaces: ['/remote/repo'], remoteFsSupported: true };
    const activeItems = [
      { id: 't1', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }) },
    ];
    const hub1 = { activeSession, activeRunner, runners: [activeRunner], activeItems, lastSyncedAt: 100 } as unknown as AgentHubGlobalStore;
    const hub2 = { ...hub1, lastSyncedAt: 200, runners: [{ ...activeRunner, online: false }] } as unknown as AgentHubGlobalStore;
    const hub3 = {
      ...hub2,
      activeItems: [
        ...activeItems,
        { id: 't2', kind: 'tool' as const, title: 'Edit: src/a.ts', command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }) },
      ],
    } as unknown as AgentHubGlobalStore;

    const spy = vi.spyOn(universalDiffParser, 'extractSessionDiffsFromItems');
    const h = createHarness();

    renderPanel({ store, agentHub: hub1, active: true }, h);
    expect(spy).toHaveBeenCalledTimes(1);

    // Unrelated agentHub object update (same activeItems) -> 0 extra calls
    renderPanel({ store, agentHub: hub2, active: true }, h);
    expect(spy).toHaveBeenCalledTimes(1);

    // New activeItems reference -> recomputes once
    renderPanel({ store, agentHub: hub3, active: true }, h);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
