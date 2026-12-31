/**
 * Behavioral regression tests for scoping sidebar cross-session search
 * (`SidebarAgentHubPanel` + `SidebarSearchHits`) to active device, agent, and tab filters.
 * Author: Tanner
 */
import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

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
    useId: () => 'sidebar-search-scope-test-id',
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
      scope: 'scope-test',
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

import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSearchHits, type SidebarSearchHitsProps } from '../src/components/SidebarSearchHits';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { SessionSearchHit } from '../src/state/sessionSearchClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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

function findElementByType(node: ReactNode, targetType: unknown): React.ReactElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElementByType(child, targetType);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === targetType) return node;
  return findElementByType((node.props as { children?: ReactNode }).children, targetType);
}

function findButtonByClass(node: ReactNode, classToken: string): React.ReactElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByClass(child, classToken);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as { className?: string; children?: ReactNode };
  if (node.type === 'button' && typeof props.className === 'string' && props.className.includes(classToken)) {
    return node;
  }
  return findButtonByClass(props.children, classToken);
}

function makeLocalSession(id: string, extra?: Partial<PersistentChatSession>): PersistentChatSession {
  return {
    sessionId: id,
    title: `Local ${id}`,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: null,
    entries: [],
    todos: [],
    ...extra,
  };
}

function makeRunner(id: string, deviceName: string, extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
    ...extra,
  };
}

function makeRemoteSession(
  overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
): RemoteSessionInfo {
  return {
    title: `Remote ${overrides.hubSessionId}`,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${overrides.runnerId}`,
    online: true,
    lastActivityAtMs: 10_000,
    ...overrides,
  };
}

const PanelFn = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
const HitsFn = (SidebarSearchHits as unknown as { type: (p: SidebarSearchHitsProps) => ReactNode }).type;

const originalFetch = globalThis.fetch;

afterEach(() => {
  harnessBox.current = null;
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Sidebar cross-session search scope gating', () => {
  function buildFixtures(storeOverrides?: Partial<OsmatProductStore>, hubOverrides?: Partial<AgentHubGlobalStore>) {
    const clearRemoteTarget = vi.fn();
    const jumpToSessionEntry = vi.fn(async () => {});
    const selectSession = vi.fn();
    const store = {
      sessions: [
        makeLocalSession('local-active'),
        makeLocalSession('local-pinned', { pinned: true }),
        makeLocalSession('local-archived', { archived: true }),
      ],
      sessionsUnavailable: false,
      activeSessionId: 'local-active',
      gatewayBaseUrl: 'http://127.0.0.1:4391',
      sessionFilter: 'all',
      sessionSearchQuery: 'SQLite',
      sidebarCollapsed: false,
      sidebarWidth: 280,
      drawerOpen: false,
      connectionMode: 'server-hub',
      magpieConnected: false,
      hasJumpToSessionEntry: true,
      jumpToSessionEntry,
      setSessionSearchQuery: () => {},
      setSessionFilter: () => {},
      selectSession,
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
      ...storeOverrides,
    } as unknown as OsmatProductStore;
    const runners = [
      makeRunner('runner-local', 'This Mac', { localDirect: true }),
      makeRunner('runner-remote', 'Remote Linux'),
    ];
    const hub = {
      endpointKey: 'ep-1',
      configured: true,
      loading: false,
      error: '',
      streamState: 'connected',
      gatewayPhase: 'live',
      runners,
      onlineRunners: runners,
      verifiedLocalRunnerId: 'runner-local',
      sessions: [makeRemoteSession({ runnerId: 'runner-remote', hubSessionId: 'hub-1', title: 'Remote Task' })],
      activeTarget: { runnerId: 'runner-remote', hubSessionId: 'hub-1' },
      activeSession: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      selectRemoteSession: () => {},
      clearRemoteTarget,
      resumeCandidate: async () => {},
      refreshSnapshot: async () => {},
      ...hubOverrides,
    } as unknown as AgentHubGlobalStore;
    return { store, hub, clearRemoteTarget, jumpToSessionEntry, selectSession };
  }

  it.each(['all', 'pinned'] as const)('renders empty folder controls only in the all tab: %s', sessionFilter => {
    const { store, hub } = buildFixtures({
      sessions: [makeLocalSession('last', { archived: true })],
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        sessionGroups: [{ id: 'group', name: 'Workspace folder', order: 0, createdAt: '2026-12-30', updatedAt: '2026-12-30' }],
      },
      sessionFilter, sessionSearchQuery: '',
    }, { sessions: [], activeTarget: null });
    harnessBox.current = createHarness();
    const html = renderToStaticMarkup(PanelFn({ store, agentHub: hub, isMobile: false }));
    expect(html.includes('ah-sb-group-more-btn')).toBe(sessionFilter === 'all');
    expect(html.includes('Workspace folder')).toBe(sessionFilter === 'all');
  });

  it('disables SidebarSearchHits for remote device and non-Osmat agent filters, shows empty state, and preserves hub.activeTarget', () => {
    const { store, hub, clearRemoteTarget } = buildFixtures();
    const h = createHarness();
    harnessBox.current = h;
    const renderPanel = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({ store, agentHub: hub, isMobile: false });
    };

    // Initial render under all devices: SidebarSearchHits mounts with local allowedSessionIds and scopeHint
    const initialTree = renderPanel();
    flushEffects(h);
    const initialHits = findElementByType(initialTree, SidebarSearchHits);
    expect(initialHits).not.toBeNull();
    const initialProps = initialHits!.props as SidebarSearchHitsProps;
    expect([...(initialProps.allowedSessionIds ?? [])].sort()).toEqual(['local-active', 'local-pinned']);
    expect(initialProps.scopeHint).toBeTruthy();

    // Switch device filter to remote runner: SidebarSearchHits is disabled and filtered empty state renders
    h.states[0] = 'runner-remote'; // selectedRunnerId
    const remoteTree = renderPanel();
    expect(findElementByType(remoteTree, SidebarSearchHits)).toBeNull();
    const remoteHtml = renderToStaticMarkup(remoteTree);
    expect(remoteHtml).toContain('remote-workspace-empty-hint');
    expect(clearRemoteTarget).not.toHaveBeenCalled();
    expect(hub.activeTarget).toEqual({ runnerId: 'runner-remote', hubSessionId: 'hub-1' });

    // Switch back to all devices, select non-Osmat agent (codex): SidebarSearchHits stays disabled
    h.states[0] = 'all';
    h.states[1] = 'codex'; // selectedAgentId
    const codexTree = renderPanel();
    expect(findElementByType(codexTree, SidebarSearchHits)).toBeNull();
    expect(clearRemoteTarget).not.toHaveBeenCalled();
    expect(hub.activeTarget).toEqual({ runnerId: 'runner-remote', hubSessionId: 'hub-1' });
  });

  it('guards handleSelectSearchHit against out-of-scope hits while allowing in-scope local hits', () => {
    const { store, hub, clearRemoteTarget, jumpToSessionEntry, selectSession } = buildFixtures({
      sessionFilter: 'pinned',
    });
    const h = createHarness();
    harnessBox.current = h;
    const tree = PanelFn({ store, agentHub: hub, isMobile: false });
    flushEffects(h);

    const hitsEl = findElementByType(tree, SidebarSearchHits);
    expect(hitsEl).not.toBeNull();
    const hitsProps = hitsEl!.props as SidebarSearchHitsProps;
    expect([...(hitsProps.allowedSessionIds ?? [])]).toEqual(['local-pinned']);

    // Out-of-scope hit (not pinned) must NOT clear remote target or jump
    const staleHit: SessionSearchHit = {
      sessionId: 'local-active',
      entryId: 'e-1',
      title: 'Local local-active',
      updatedAt: '2026-12-25T10:00:00.000Z',
      snippet: 'SQLite match',
    };
    hitsProps.onSelectHit(staleHit);
    expect(clearRemoteTarget).not.toHaveBeenCalled();
    expect(jumpToSessionEntry).not.toHaveBeenCalled();
    expect(selectSession).not.toHaveBeenCalled();

    // In-scope pinned hit jumps normally
    const pinnedHit: SessionSearchHit = {
      sessionId: 'local-pinned',
      entryId: 'e-2',
      title: 'Local local-pinned',
      updatedAt: '2026-12-25T10:00:00.000Z',
      snippet: 'SQLite pinned match',
    };
    hitsProps.onSelectHit(pinnedHit);
    expect(clearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(jumpToSessionEntry).toHaveBeenCalledWith('local-pinned', 'e-2', 'SQLite');
  });

  it('disables SidebarSearchHits when Pinned or Archived tab has no local sessions', () => {
    const { store, hub } = buildFixtures({
      sessions: [makeLocalSession('local-active')],
      sessionFilter: 'archived',
    });
    const h = createHarness();
    harnessBox.current = h;
    const tree = PanelFn({ store, agentHub: hub, isMobile: false });
    expect(findElementByType(tree, SidebarSearchHits)).toBeNull();
    expect(renderToStaticMarkup(tree)).toContain('remote-workspace-empty-hint');
  });

  it('filters hits by allowedSessionIds in SidebarSearchHits and preserves Load more across filtered pages', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: new URL('http://127.0.0.1:4391/'),
    });

    const page1Hits: SessionSearchHit[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `unpinned-${i}`,
      entryId: `e-${i}`,
      title: `Unpinned ${i}`,
      updatedAt: '2026-12-25T10:00:00.000Z',
      snippet: `SQLite hit ${i}`,
    }));
    const page2Hits: SessionSearchHit[] = [
      {
        sessionId: 'pinned-1',
        entryId: 'e-p1',
        title: 'Pinned SQLite Session',
        updatedAt: '2026-12-25T10:05:00.000Z',
        snippet: 'SQLite inside pinned session',
      },
    ];

    const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      const isSecondPage = s.includes('offset=20');
      const hits = isSecondPage ? page2Hits : page1Hits;
      return new Response(JSON.stringify({
        ok: true,
        query: 'SQLite',
        hits,
        count: hits.length,
        offset: isSecondPage ? 20 : 0,
        limit: 20,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const h = createHarness();
    harnessBox.current = h;
    const renderHits = (props: Partial<SidebarSearchHitsProps> = {}) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return HitsFn({
        query: 'SQLite',
        connectionMode: 'server-hub',
        activeSessionId: '',
        hasMetadataMatches: false,
        allowedSessionIds: new Set(['pinned-1']),
        scopeHint: 'Local Osmat only',
        isEn: true,
        onSelectHit: () => {},
        ...props,
      });
    };

    // Initial mount schedules debounced fetch
    renderHits();
    flushEffects(h);
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Page 1 had 20 hits, all filtered out by allowedSessionIds, but hasMore is true:
    // empty-state message must NOT appear and Load more button must stay available
    const page1Tree = renderHits();
    const page1Html = renderToStaticMarkup(page1Tree);
    expect(page1Html).toContain('Message matches · Local Osmat only');
    expect(page1Html).not.toContain('No matching sessions or messages');
    expect(page1Html).not.toContain('Unpinned 0');
    const loadMoreBtn = findButtonByClass(page1Tree, 'ah-sb-hit-load-more');
    expect(loadMoreBtn).not.toBeNull();

    // Click Load more to fetch page 2 (offset=20)
    (loadMoreBtn!.props as { onClick: () => void }).onClick();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const page2Tree = renderHits();
    const page2Html = renderToStaticMarkup(page2Tree);
    expect(page2Html).toContain('Message matches · 1 · Local Osmat only');
    expect(page2Html).toContain('Pinned SQLite Session');
    expect(page2Html).not.toContain('Unpinned 0');
    expect(findButtonByClass(page2Tree, 'ah-sb-hit-load-more')).toBeNull();

    // Switching allowedSessionIds to a set that excludes pinned-1 immediately hides it and shows empty state
    const emptyTabTree = renderHits({ allowedSessionIds: new Set(['archived-only']) });
    const emptyTabHtml = renderToStaticMarkup(emptyTabTree);
    expect(emptyTabHtml).not.toContain('Pinned SQLite Session');
    expect(emptyTabHtml).toContain('No matching sessions or messages');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Empty allowedSessionIds renders null and never fetches
    const emptySetHarness = createHarness();
    harnessBox.current = emptySetHarness;
    const emptySetTree = HitsFn({
      query: 'SQLite',
      connectionMode: 'server-hub',
      activeSessionId: '',
      hasMetadataMatches: false,
      allowedSessionIds: new Set(),
      isEn: true,
      onSelectHit: () => {},
    });
    flushEffects(emptySetHarness);
    await vi.advanceTimersByTimeAsync(250);
    expect(emptySetTree).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
