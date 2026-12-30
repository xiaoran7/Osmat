/**
 * Behavioral regression tests for SidebarAgentHubPanel endpoint key remounting,
 * scope/endpoint local state reset, same-tenant offline runner preservation,
 * and pending hover-warm timer cancellation on unmount.
 * Author: Tanner
 */
import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
const archiveScopeBox = vi.hoisted(() => ({ scope: 'scope-tenant-a' }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'sidebar-reset-test-id',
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
      scope: archiveScopeBox.scope,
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

import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import { LOCAL_DEVICE, resolveDeviceFilter } from '../src/lib/conversationList';
import { getRemotePreferenceScope, setRemotePreferenceScope } from '../src/state/remoteSessionPreferences';
import { useRemoteSessionPins } from '../src/state/useRemoteSessionPins';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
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

function unmountHarness(h: HookHarness) {
  for (const rec of h.effects) rec.cleanup?.();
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

function makeSession(
  overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
): RemoteSessionInfo {
  return {
    title: `Session ${overrides.hubSessionId}`,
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

function makeHub(params: {
  endpointKey?: string;
  runners: RemoteRunnerInfo[];
  sessions: RemoteSessionInfo[];
  verifiedLocalRunnerId?: string;
  warmRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}): AgentHubGlobalStore {
  return {
    endpointKey: params.endpointKey,
    configured: true,
    loading: false,
    error: '',
    streamState: 'connected',
    gatewayPhase: 'live',
    runners: params.runners,
    onlineRunners: params.runners.filter((r) => r.online),
    verifiedLocalRunnerId: params.verifiedLocalRunnerId ?? params.runners.find((r) => r.localDirect)?.id,
    sessions: params.sessions,
    activeTarget: null,
    activeSession: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    selectRemoteSession: () => {},
    clearRemoteTarget: () => {},
    resumeCandidate: async () => {},
    refreshSnapshot: async () => {},
    warmRemoteSession: params.warmRemoteSession,
  } as unknown as AgentHubGlobalStore;
}

const UNDO_STACK_REF_IDX = 1;
const LAST_LOCAL_RUNNER_REF_IDX = 2;

const SidebarFn = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
const PanelFn = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

afterEach(() => {
  harnessBox.current = null;
  archiveScopeBox.scope = 'scope-tenant-a';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SidebarAgentHubPanel endpoint key & scope state reset', () => {
  it('persists workstation pins across remounts without leaking them to another runner, account or endpoint', () => {
    const saved = new Map<string, string>();
    const toast = vi.fn();
    const previous = getRemotePreferenceScope();
    const item = { runnerId: 'laptop', providerSessionId: 'Thread01', hubSessionId: 'chat1' };
    const mount = () => {
      harnessBox.current = createHarness();
      return useRemoteSessionPins(toast, true);
    };
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    } });
    try {
      setRemotePreferenceScope('gateway-a::one');
      mount().togglePin(item);
      expect(mount().isPinned({ ...item, hubSessionId: 'chat2', providerSessionId: 'thread01' })).toBe(true);
      expect(mount().isPinned({ ...item, providerSessionId: undefined })).toBe(true);
      expect(mount().isPinned({ ...item, runnerId: 'desktop' })).toBe(false);
      setRemotePreferenceScope('gateway-a::two');
      expect(mount().isPinned(item)).toBe(false);
      setRemotePreferenceScope('gateway-b::one');
      expect(mount().isPinned(item)).toBe(false);
      setRemotePreferenceScope('gateway-a::one');
      mount().togglePin({ ...item, hubSessionId: 'chat2' });
      expect(mount().isPinned(item)).toBe(false);
      expect(mount().isPinned({ ...item, providerSessionId: undefined })).toBe(false);
      expect(toast).not.toHaveBeenCalled();
      vi.stubGlobal('window', {});
      mount().togglePin(item);
      expect(toast).toHaveBeenCalledOnce();
      expect(mount().isPinned(item)).toBe(false);
    } finally {
      setRemotePreferenceScope(previous);
    }
  });

  it('keys SidebarAgentHubPanel by agentHub.endpointKey ?? "none" in OsmatRemoteSidebar', () => {
    const store = makeStore();
    const h = createHarness();
    harnessBox.current = h;

    const renderSidebar = (endpointKey?: string) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return SidebarFn({
        store,
        agentHub: makeHub({ endpointKey, runners: [], sessions: [] }),
        isMobile: false,
      });
    };

    const elA = findElementByType(renderSidebar('ep-a'), SidebarAgentHubPanel);
    const elB = findElementByType(renderSidebar('ep-b'), SidebarAgentHubPanel);
    const elNone = findElementByType(renderSidebar(undefined), SidebarAgentHubPanel);

    expect(elA?.key).toBe('ep-a');
    expect(elB?.key).toBe('ep-b');
    expect(elNone?.key).toBe('none');
  });

  it('resets all local filter, rename, pagination, batch, expanded, undo, and runner-ref state on endpointKey change', () => {
    const store = makeStore();
    const tenantARunners = [
      makeRunner('runner-tenant-a', 'Tenant A Mac', { localDirect: true }),
      makeRunner('runner-tenant-a2', 'Tenant A Linux'),
    ];
    const tenantASessions = [
      makeSession({ runnerId: 'runner-tenant-a', hubSessionId: 'hub-a1', title: 'Tenant A Task' }),
    ];
    const tenantBRunners = [
      makeRunner('runner-tenant-b', 'Tenant B Mac'),
      makeRunner('runner-tenant-b2', 'Tenant B Linux'),
    ];
    const tenantBSessions = [
      makeSession({ runnerId: 'runner-tenant-b', hubSessionId: 'hub-b1', title: 'Tenant B Alpha' }),
      makeSession({ runnerId: 'runner-tenant-b2', hubSessionId: 'hub-b2', title: 'Tenant B Beta' }),
    ];

    const h = createHarness();
    harnessBox.current = h;

    const renderPanel = (hub: AgentHubGlobalStore) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({ store, agentHub: hub, isMobile: false });
    };

    // Initial mount under Tenant A
    const hubA = makeHub({ endpointKey: '0', runners: tenantARunners, sessions: tenantASessions });
    renderPanel(hubA);
    flushEffects(h);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBe('runner-tenant-a');

    // Simulate user selecting Tenant A runner/agent, renaming, paginating, batch selecting, expanding, and pushing undo entry
    h.states[0] = 'runner-tenant-a'; // selectedRunnerId
    h.states[1] = 'codex'; // selectedAgentId
    h.states[2] = 'local-session-1'; // renamingId
    h.states[3] = 48; // visibleCount
    h.states[4] = 2; // expandClicks
    h.states[5] = true; // batchMode
    h.states[6] = new Set(['runner-tenant-a/hub-a1']); // batchSelectedKeys
    h.states[7] = new Map([['runner-tenant-a/hub-a1', true]]); // expandedOverrides
    (h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).push({ kind: 'remote' }); // undoStackRef

    renderPanel(hubA);
    flushEffects(h);

    // Switch endpointKey to Tenant B without unmounting (direct mount / fallback guard)
    const hubB = makeHub({ endpointKey: '1', runners: tenantBRunners, sessions: tenantBSessions });
    renderPanel(hubB);
    flushEffects(h);

    expect(h.states[0]).toBe('all');
    expect(h.states[1]).toBe('all');
    expect(h.states[2]).toBeNull();
    expect(h.states[3]).toBe(24);
    expect(h.states[4]).toBe(0);
    expect(h.states[5]).toBe(false);
    expect((h.states[6] as ReadonlySet<string>).size).toBe(0);
    expect((h.states[7] as ReadonlyMap<string, boolean>).size).toBe(0);
    expect((h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).length).toBe(0);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBeUndefined();

    // Render after reset: Tenant B sessions appear and NO fallback Offline option for runner-tenant-a exists
    const html = renderToStaticMarkup(renderPanel(hubB));
    expect(html).toContain('Tenant B Alpha');
    expect(html).toContain('Tenant B Beta');
    expect(html).not.toContain('runner-tenant-a');
    expect(html).not.toContain('Tenant A Task');
  });

  it('resets all local panel state when archiveStore.scope changes even if endpointKey is unchanged', () => {
    const store = makeStore();
    const hub = makeHub({
      endpointKey: '0',
      runners: [makeRunner('runner-a', 'Workstation A', { localDirect: true })],
      sessions: [makeSession({ runnerId: 'runner-a', hubSessionId: 'hub-1', title: 'Workstation A Session' })],
    });

    const h = createHarness();
    harnessBox.current = h;

    const renderPanel = (currentHub: AgentHubGlobalStore = hub) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({ store, agentHub: currentHub, isMobile: false });
    };

    renderPanel();
    flushEffects(h);

    h.states[0] = 'runner-a';
    h.states[1] = 'claude';
    h.states[2] = 'rename-id';
    h.states[3] = 72;
    h.states[4] = 3;
    h.states[5] = true;
    h.states[6] = new Set(['runner-a/hub-1']);
    h.states[7] = new Map([['runner-a/hub-1', true]]);
    (h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).push({ kind: 'local' });

    renderPanel();
    flushEffects(h);

    // Simulate logout / disconnectArchiveSync changing archiveStore.scope while endpointKey stays '0'
    archiveScopeBox.scope = 'osmat.archivedRemoteSessions.v1';
    renderPanel(makeHub({ endpointKey: '0', runners: [], sessions: [] }));
    flushEffects(h);

    expect(h.states[0]).toBe('all');
    expect(h.states[1]).toBe('all');
    expect(h.states[2]).toBeNull();
    expect(h.states[3]).toBe(24);
    expect(h.states[4]).toBe(0);
    expect(h.states[5]).toBe(false);
    expect((h.states[6] as ReadonlySet<string>).size).toBe(0);
    expect((h.states[7] as ReadonlyMap<string, boolean>).size).toBe(0);
    expect((h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).length).toBe(0);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBeUndefined();
  });

  it('resets local panel state when store.gatewayBaseUrl changes even if endpointKey and archiveStore.scope are unchanged', () => {
    const hub = makeHub({
      endpointKey: '0',
      runners: [makeRunner('runner-gw-a', 'Gateway A Box', { localDirect: true })],
      sessions: [makeSession({ runnerId: 'runner-gw-a', hubSessionId: 'hub-gw-1', title: 'Gateway A Session' })],
    });
    const h = createHarness();
    harnessBox.current = h;

    const renderPanel = (gatewayBaseUrl: string, currentHub: AgentHubGlobalStore) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({ store: makeStore({ gatewayBaseUrl }), agentHub: currentHub, isMobile: false });
    };

    renderPanel('http://127.0.0.1:4391', hub);
    flushEffects(h);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBe('runner-gw-a');

    h.states[0] = 'runner-gw-a';
    h.states[1] = 'codex';
    h.states[2] = 'rename-gw';
    h.states[3] = 48;
    h.states[4] = 1;
    h.states[5] = true;
    h.states[6] = new Set(['runner-gw-a/hub-gw-1']);
    h.states[7] = new Map([['runner-gw-a/hub-gw-1', true]]);
    (h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).push({ kind: 'local' });

    renderPanel('http://127.0.0.1:4391', hub);
    flushEffects(h);

    // Switch store.gatewayBaseUrl while endpointKey and archiveStore.scope stay unchanged
    renderPanel('http://127.0.0.1:5391', makeHub({ endpointKey: '0', runners: [], sessions: [] }));
    flushEffects(h);

    expect(h.states[0]).toBe('all');
    expect(h.states[1]).toBe('all');
    expect(h.states[2]).toBeNull();
    expect(h.states[3]).toBe(24);
    expect(h.states[4]).toBe(0);
    expect(h.states[5]).toBe(false);
    expect((h.states[6] as ReadonlySet<string>).size).toBe(0);
    expect((h.states[7] as ReadonlyMap<string, boolean>).size).toBe(0);
    expect((h.refs[UNDO_STACK_REF_IDX]!.current as unknown[]).length).toBe(0);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBeUndefined();
  });

  it('restores lastLocalRunnerIdRef after same-endpoint archive scope hydration so brief disconnect keeps local history', () => {
    const localSession = {
      sessionId: 'local-hist-1',
      title: 'Local History Task',
      agentId: 'osmat',
      updatedAt: '2026-12-25T10:00:00.000Z',
      archived: false,
      pinned: false,
    };
    const store = {
      ...makeStore(),
      sessions: [localSession],
    } as unknown as OsmatProductStore;
    const localRunner = makeRunner('runner-local-same', 'This Mac', { localDirect: true });
    const h = createHarness();
    harnessBox.current = h;

    const renderPanel = (runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[]) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({
        store,
        agentHub: makeHub({ endpointKey: '0', runners, sessions }),
        isMobile: false,
      });
    };

    // 1. Initial mount before archive scope hydrates
    archiveScopeBox.scope = 'osmat.archivedRemoteSessions.v1';
    renderPanel([localRunner], []);
    flushEffects(h);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBe('runner-local-same');

    // 2. Archive scope hydrates within the SAME endpoint while localRunner keeps the exact same id
    archiveScopeBox.scope = 'osmat.archivedRemoteSessions.v1:scope-tenant-a';
    renderPanel([localRunner], []);
    flushEffects(h);
    expect(h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current).toBe('runner-local-same');

    // 3. User selects the local runner
    h.states[0] = 'runner-local-same';
    renderPanel([localRunner], []);
    flushEffects(h);

    // 4. Brief runner list disconnect while local session history is still present
    expect(resolveDeviceFilter({
      selectedRunnerId: 'runner-local-same',
      runners: [],
      hasSeparateLocal: true,
      lastLocalRunnerId: h.refs[LAST_LOCAL_RUNNER_REF_IDX]!.current as string | undefined,
    })).toBe(LOCAL_DEVICE);

    const treeWhileDisconnected = renderPanel([], []);
    flushEffects(h);

    const html = renderToStaticMarkup(treeWhileDisconnected);
    expect(html).toContain('Local History Task');
  });

  it('preserves a same-tenant runner filter via resolveDeviceFilter when the runner temporarily goes offline', () => {
    const store = makeStore();
    const runnerA = makeRunner('runner-same-a', 'Mac Studio');
    const runnerB = makeRunner('runner-same-b', 'Linux Box');

    // Direct resolveDeviceFilter contract
    expect(resolveDeviceFilter({
      selectedRunnerId: 'runner-same-a',
      runners: [runnerB],
      hasSeparateLocal: false,
      lastLocalRunnerId: undefined,
    })).toBe('runner-same-a');

    // Panel behavior on the same endpointKey & archiveStore.scope
    const h = createHarness();
    harnessBox.current = h;
    const renderPanel = (runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[]) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return PanelFn({
        store,
        agentHub: makeHub({ endpointKey: '0', runners, sessions }),
        isMobile: false,
      });
    };

    renderPanel([runnerA, runnerB], [
      makeSession({ runnerId: 'runner-same-a', hubSessionId: 's-a', title: 'Mac Session' }),
      makeSession({ runnerId: 'runner-same-b', hubSessionId: 's-b', title: 'Linux Session' }),
    ]);
    flushEffects(h);

    // Select runner-same-a
    h.states[0] = 'runner-same-a';
    renderPanel([runnerA, runnerB], [
      makeSession({ runnerId: 'runner-same-a', hubSessionId: 's-a', title: 'Mac Session' }),
      makeSession({ runnerId: 'runner-same-b', hubSessionId: 's-b', title: 'Linux Session' }),
    ]);
    flushEffects(h);

    // Same tenant, runner-same-a temporarily disappears from runners list
    const treeWhileOffline = renderPanel([runnerB], [
      makeSession({ runnerId: 'runner-same-b', hubSessionId: 's-b', title: 'Linux Session' }),
    ]);
    flushEffects(h);

    expect(h.states[0]).toBe('runner-same-a');
    const html = renderToStaticMarkup(treeWhileOffline);
    expect(html).toContain('runner-same-a');
    expect(html).not.toContain('Linux Session');
  });

  it('cancels pending hover warm timers on unmount when switching endpoints', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const warmRemoteSession = vi.fn();
    const store = makeStore();
    const hubA = makeHub({
      endpointKey: '0',
      runners: [makeRunner('runner-a', 'Tenant A Mac')],
      sessions: [makeSession({ runnerId: 'runner-a', hubSessionId: 'hub-a1', title: 'Tenant A Session' })],
      warmRemoteSession,
    });

    const h = createHarness();
    harnessBox.current = h;
    const tree = PanelFn({ store, agentHub: hubA, isMobile: false });
    flushEffects(h);

    let row = findElementByType(tree, SidebarSessionRow);
    if (!row) {
      const vl = findElementByType(tree, SidebarVirtualList);
      expect(vl).not.toBeNull();
      const vlProps = vl!.props as { items: unknown[]; renderItem: (item: unknown) => ReactNode };
      row = findElementByType(vlProps.renderItem(vlProps.items[0]), SidebarSessionRow);
    }
    expect(row).not.toBeNull();
    const props = row!.props as { item: unknown; onWarm: (item: unknown, immediate?: boolean) => void };
    props.onWarm(props.item, false);

    // Endpoint key remount unmounts Tenant A panel before the 70ms hover timer fires
    unmountHarness(h);
    vi.advanceTimersByTime(150);

    expect(warmRemoteSession).not.toHaveBeenCalled();
  });
});
