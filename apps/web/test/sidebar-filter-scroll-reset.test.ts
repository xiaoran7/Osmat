/**
 * Behavioral regression tests for SidebarAgentHubPanel session tree scroll reset
 * when switching device, agent, status tab, scope, or search query, while preserving
 * scrollTop during background status updates, pagination expansion, and subagent toggles.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  fn: () => void | (() => void);
  deps: unknown[] | undefined;
  cleanup?: () => void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
  pendingEffects: number[];
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'sidebar-scroll-reset-test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useDeferredValue<T>(value: T): T {
      return value;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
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
    useCallback(fn: unknown, deps: unknown[]) {
      return harnessBox.current ? fn : actual.useCallback(fn as never, deps);
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      h.effects[idx] = { fn, deps, cleanup: prev?.cleanup };
      if (changed) h.pendingEffects.push(idx);
    },
    useSyncExternalStore<T>(_: unknown, getSnap: () => T) {
      return getSnap();
    },
  };
});

vi.mock('../src/state/archivedSessionsStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/archivedSessionsStore')>();
  return {
    ...actual,
    useArchivedRemoteSessions: () => ({
      scope: 'scope-scroll-test',
      localOnly: false,
      archivedKeys: new Set<string>(),
      isArchived: () => false,
      archiveOne: () => {},
      unarchiveOne: () => {},
      archiveMany: () => {},
      unarchiveMany: () => {},
    }),
  };
});

import { CdsSelect } from '../src/components/CdsSelect';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore, SessionFilterKind } from '../src/types/product';

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0, pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const idx of queue) {
    const rec = h.effects[idx]!;
    rec.cleanup?.();
    const cleanup = rec.fn();
    rec.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }
}

function collectElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  if (predicate(node)) out.push(node);
  const props = node.props as { children?: ReactNode };
  if (props.children !== undefined) collectElements(props.children, predicate, out);
  return out;
}

function makeRunners(): RemoteRunnerInfo[] {
  return [
    {
      id: 'runner-mac',
      deviceName: 'Mac Studio',
      online: true,
      localDirect: true,
      hostGeneration: 'gen-mac',
      workspaces: ['/repo'],
      workspaceLabels: { '/repo': 'repo' },
      remoteFsSupported: true,
      candidates: [],
    },
    {
      id: 'runner-linux',
      deviceName: 'Linux Box',
      online: true,
      hostGeneration: 'gen-linux',
      workspaces: ['/repo'],
      workspaceLabels: { '/repo': 'repo' },
      remoteFsSupported: true,
      candidates: [],
    },
  ];
}

function makeManySessions(count = 64): RemoteSessionInfo[] {
  return Array.from({ length: count }, (_, idx) => ({
    runnerId: idx % 2 === 0 ? 'runner-mac' : 'runner-linux',
    hubSessionId: `hub-sess-${idx + 1}`,
    title: `Session #${idx + 1}`,
    agent: idx % 2 === 0 ? 'codex' : 'claude',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: idx % 2 === 0 ? 'gen-mac' : 'gen-linux',
    online: true,
    lastActivityAtMs: 1_000_000 - idx * 1000,
  }));
}

function makeStore(overrides?: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    sessions: [],
    sessionsUnavailable: false,
    activeSessionId: '',
    gatewayBaseUrl: 'http://127.0.0.1:4391',
    sessionFilter: 'all',
    sessionSearchQuery: '',
    sidebarCollapsed: false,
    sidebarWidth: 280,
    drawerOpen: false,
    connectionMode: 'platform-gateway',
    magpieConnected: false,
    setSessionSearchQuery: () => {},
    setSessionFilter: () => {},
    selectSession: () => {},
    openWelcome: () => {},
    setDrawerOpen: () => {},
    setCommandPaletteOpen: () => {},
    toggleSidebarCollapsed: () => {},
    setSettingsOpen: () => {},
    setSidebarWidth: () => {},
    pushToast: () => {},
    archiveSession: async () => true,
    renameSession: async () => {},
    togglePinSession: async () => {},
    exportSessionMarkdown: async () => {},
    deleteSession: async () => {},
    refreshBootstrap: async () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeHub(sessions: RemoteSessionInfo[], overrides?: Partial<AgentHubGlobalStore>): AgentHubGlobalStore {
  const runners = makeRunners();
  return {
    endpointKey: 'ep-1',
    configured: true,
    loading: false,
    error: '',
    streamState: 'connected',
    gatewayPhase: 'live',
    runners,
    onlineRunners: runners,
    verifiedLocalRunnerId: 'runner-mac',
    sessions,
    activeTarget: null,
    activeSession: null,
    activeActivity: undefined,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    selectRemoteSession: () => {},
    clearRemoteTarget: () => {},
    resumeCandidate: async () => {},
    refreshSnapshot: async () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

const PanelFn = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

function attachScrollableNav(tree: ReactNode, initialScrollTop = 0): { scrollTop: number } {
  const nav = collectElements(tree, (el) => el.type === 'nav' && String((el.props as { className?: string }).className ?? '').includes('ah-sb-tree'))[0];
  expect(nav).toBeDefined();
  const navRef = (nav!.props as { ref?: { current: unknown } }).ref;
  expect(navRef).toBeDefined();
  const mockNav = { scrollTop: initialScrollTop };
  navRef!.current = mockNav;
  return mockNav;
}

function getVisibleItemsCount(tree: ReactNode): number {
  const vlist = collectElements(tree, (el) => el.type === SidebarVirtualList)[0];
  expect(vlist).toBeDefined();
  return ((vlist!.props as { items: unknown[] }).items).length;
}

afterEach(() => {
  harnessBox.current = null;
});

describe('SidebarAgentHubPanel filter and search scrollTop reset', () => {
  it('resets treeRef.current.scrollTop to 0 when switching device, agent, status tab, or clearing search', () => {
    const h = createHarness();
    harnessBox.current = h;
    const sessions = makeManySessions(64);
    let sessionFilter: SessionFilterKind = 'all';
    let sessionSearchQuery = '';

    const renderPanel = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const store = makeStore({
        sessionFilter,
        sessionSearchQuery,
        setSessionFilter: (next) => { sessionFilter = next; },
        setSessionSearchQuery: (next) => { sessionSearchQuery = next; },
      });
      return PanelFn({ store, agentHub: makeHub(sessions), isMobile: false });
    };

    let tree = renderPanel();
    const mockNav = attachScrollableNav(tree, 0);
    flushEffects(h);

    // Expand past 48 rows (windowing threshold) and scroll down
    const clickShowMore = () => {
      const moreBtn = collectElements(tree, (el) => el.type === 'button' && (el.props as { className?: string }).className === 'ah-sb-more-btn')[0];
      expect(moreBtn).toBeDefined();
      (moreBtn!.props as { onClick: () => void }).onClick();
      tree = renderPanel();
      flushEffects(h);
    };
    clickShowMore(); // 48
    clickShowMore(); // 72 (capped at 64)
    expect(getVisibleItemsCount(tree)).toBe(64);

    // 1. Device switch resets scrollTop and visibleCount
    mockNav.scrollTop = 640;
    const selects = collectElements(tree, (el) => el.type === CdsSelect);
    expect(selects.length).toBeGreaterThanOrEqual(2);
    (selects[0]!.props as { onChange: (v: string) => void }).onChange('runner-linux');
    expect(mockNav.scrollTop).toBe(0);
    tree = renderPanel();
    flushEffects(h);
    expect(getVisibleItemsCount(tree)).toBe(24);

    // Switch back to all devices and scroll down again
    (collectElements(tree, (el) => el.type === CdsSelect)[0]!.props as { onChange: (v: string) => void }).onChange('all');
    tree = renderPanel();
    flushEffects(h);
    clickShowMore();
    mockNav.scrollTop = 480;

    // 2. Agent switch resets scrollTop and visibleCount
    const agentSelect = collectElements(tree, (el) => el.type === CdsSelect)[1]!;
    (agentSelect.props as { onChange: (v: string) => void }).onChange('claude');
    expect(mockNav.scrollTop).toBe(0);
    tree = renderPanel();
    flushEffects(h);
    expect(getVisibleItemsCount(tree)).toBe(24);

    // 3. Status tab switch (all -> archived -> all) resets scrollTop
    mockNav.scrollTop = 320;
    const tabButtons = collectElements(tree, (el) => el.type === 'button' && (el.props as { role?: string }).role === 'tab');
    expect(tabButtons.length).toBeGreaterThanOrEqual(2);
    (tabButtons[tabButtons.length - 1]!.props as { onClick: () => void }).onClick();
    expect(sessionFilter).toBe('archived');
    expect(mockNav.scrollTop).toBe(0);
    tree = renderPanel();
    flushEffects(h);

    // Switch back to all tab
    (collectElements(tree, (el) => el.type === 'button' && (el.props as { role?: string }).role === 'tab')[0]!.props as { onClick: () => void }).onClick();
    tree = renderPanel();
    flushEffects(h);

    // 4. External searchQuery change resets scrollTop and visibleCount
    clickShowMore();
    mockNav.scrollTop = 510;
    sessionSearchQuery = 'Session #1';
    tree = renderPanel();
    flushEffects(h);
    expect(mockNav.scrollTop).toBe(0);
    tree = renderPanel();
    expect(getVisibleItemsCount(tree)).toBeLessThanOrEqual(24);

    // 5. Clicking Clear search resets scrollTop
    mockNav.scrollTop = 180;
    const clearBtn = collectElements(tree, (el) => el.type === 'button' && (el.props as { className?: string }).className === 'remote-search-clear')[0];
    expect(clearBtn).toBeDefined();
    (clearBtn!.props as { onClick: () => void }).onClick();
    expect(sessionSearchQuery).toBe('');
    expect(mockNav.scrollTop).toBe(0);
  });

  it('preserves scrollTop during background status updates, Show more expansion, and opening subagents', () => {
    const h = createHarness();
    harnessBox.current = h;
    let sessions = makeManySessions(64);
    let activeActivity: string | undefined;
    const openContextSidebar = vi.fn();

    const renderPanel = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({
        store: makeStore(),
        agentHub: makeHub(sessions, { activeActivity }),
        openContextSidebar,
        isMobile: false,
      });
    };

    let tree = renderPanel();
    const mockNav = attachScrollableNav(tree, 0);
    flushEffects(h);

    // Scroll down to reading anchor
    mockNav.scrollTop = 420;

    // 1. Background live session status update preserves scrollTop
    sessions = sessions.map((s, i) => (i === 3 ? { ...s, executionState: 'running', lastActivityAtMs: 2_000_000 } : s));
    activeActivity = 'Running tool';
    tree = renderPanel();
    flushEffects(h);
    expect(mockNav.scrollTop).toBe(420);

    // 2. Expanding "Show more" preserves scrollTop
    const moreBtn = collectElements(tree, (el) => el.type === 'button' && (el.props as { className?: string }).className === 'ah-sb-more-btn')[0];
    expect(moreBtn).toBeDefined();
    (moreBtn!.props as { onClick: () => void }).onClick();
    tree = renderPanel();
    flushEffects(h);
    expect(mockNav.scrollTop).toBe(420);
    expect(getVisibleItemsCount(tree)).toBe(48);

    // 3. Opening subagents in right context sidebar preserves scrollTop
    const vlist = collectElements(tree, (el) => el.type === SidebarVirtualList)[0]!;
    const vlistProps = vlist.props as { items: unknown[]; renderItem: (item: unknown) => ReactElement };
    const rowEl = vlistProps.renderItem(vlistProps.items[0]);
    expect(rowEl.type).toBe(SidebarSessionRow);
    (rowEl.props as { onOpenSubagents: (parentKey: string) => void }).onOpenSubagents('runner-mac/hub-sess-1');
    expect(openContextSidebar).toHaveBeenCalledWith('subagents', 'runner-mac/hub-sess-1');
    tree = renderPanel();
    flushEffects(h);
    expect(mockNav.scrollTop).toBe(420);
  });

  it('does not throw when treeRef.current is null during mount or filter switches', () => {
    const h = createHarness();
    harnessBox.current = h;
    const sessions = makeManySessions(30);
    let sessionSearchQuery = '';

    const renderPanel = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({
        store: makeStore({ sessionSearchQuery }),
        agentHub: makeHub(sessions),
        isMobile: false,
      });
    };

    const tree = renderPanel();
    // Intentionally leave treeRef.current === null
    expect(() => flushEffects(h)).not.toThrow();

    const selects = collectElements(tree, (el) => el.type === CdsSelect);
    expect(() => (selects[0]!.props as { onChange: (v: string) => void }).onChange('runner-mac')).not.toThrow();

    sessionSearchQuery = 'Session #2';
    renderPanel();
    expect(() => flushEffects(h)).not.toThrow();
  });
});
