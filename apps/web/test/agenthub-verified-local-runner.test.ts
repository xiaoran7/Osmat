/**
 * Production hook regression tests for `useAgentHubStore` -> `verifiedLocalRunnerId`
 * -> `useSidebarStoreSlice` -> `SidebarAgentHubPanel` integration.
 * Verifies:
 * - Cold cache never promotes cached `localDirect` runners to `verifiedLocalRunnerId`.
 * - Partial (`gateway`) and error snapshots never fabricate `verifiedLocalRunnerId`.
 * - Complete local-host snapshots verify the exact online `localDirect` runner ID,
 *   which flows through `useSidebarStoreSlice` into `SidebarAgentHubPanel` so native
 *   sessions and mirrored local sessions merge cleanly without duplicate rows.
 * - Switching endpoint scope (`endpointKey`) synchronously invalidates `verifiedLocalRunnerId`
 *   on the same render before any new snapshot completes.
 * - Non-local hosts (`canReadLocalRunner() === false`) and unconfigured resets yield `null`.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';
import type { OsmatProductStore } from '../src/types/product';

type Cleanup = (() => void) | void;
interface EffectSlot { deps?: unknown[]; cleanup?: Cleanup }

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const reactHarness = vi.hoisted(() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  let effects: EffectSlot[] = [];
  let pendingEffects: Array<{ idx: number; fn: () => Cleanup; deps?: unknown[] }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let renderScheduled = false;
  let latestResult: unknown = null;

  const flushEffects = () => {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const item of batch) {
      const slot = effects[item.idx];
      if (slot?.cleanup) slot.cleanup();
      effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
    }
  };

  const render = () => {
    renderScheduled = false;
    if (!renderFn) return latestResult;
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };

  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => {
      if (renderScheduled) render();
    });
  };

  return {
    reset() {
      for (const slot of effects) slot?.cleanup?.();
      states = [];
      refs = [];
      memos = [];
      effects = [];
      pendingEffects = [];
      renderFn = null;
      renderScheduled = false;
      latestResult = null;
    },
    mount<T>(fn: () => T): { get: () => T; rerender: () => T; unmount: () => void } {
      this.reset();
      renderFn = fn;
      render();
      return {
        get: () => latestResult as T,
        rerender: () => render() as T,
        unmount: () => this.reset(),
      };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender();
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const slot = memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: unknown[]) {
      const idx = effectIdx++;
      const slot = effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx, fn, deps });
      }
    },
    useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const snapshotQueue = vi.hoisted(() => ({
  handler: null as ((localOnly?: boolean) => Promise<RemoteSessionsSnapshot>) | null,
}));

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(),
  clear: vi.fn(),
  update: vi.fn(),
  warm: vi.fn(),
  accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useDeferredValue: <T,>(v: T) => v,
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return { ...actual, createRemotePreloader: () => preloaderSpy };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    fetchRemoteSessionsSnapshot: vi.fn((_base?: string, localOnly?: boolean) => {
      if (snapshotQueue.handler) return snapshotQueue.handler(localOnly);
      return Promise.resolve({ configured: true, cursor: 0, runners: [], sessions: [] });
    }),
    fetchRemoteRunnerHello: vi.fn(async () => null),
    subscribeRemoteStream: () => () => {},
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { CdsSelect, type CdsSelectOption } from '../src/components/CdsSelect';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { conversationSelectionKey, type Conversation } from '../src/lib/conversationList';
import { fetchRemoteRunnerHello } from '../src/lib/agenthubRemoteClient';
import { useAgentHubStore } from '../src/state/useAgentHubStore';
import { useSidebarStoreSlice } from '../src/state/sidebarStoreSlice';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
}

function setupBrowserGlobals(href: string) {
  const url = new URL(href);
  const listeners = new Map<string, Set<EventListener>>();
  const mockWin = {
    location: {
      href: url.href,
      hostname: url.hostname,
      protocol: url.protocol,
      origin: url.origin,
      port: url.port,
      pathname: url.pathname,
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: () => true,
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('localStorage', createMemoryStorage());
  vi.stubGlobal('sessionStorage', createMemoryStorage());
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> & { id: string }): RemoteRunnerInfo {
  return {
    deviceName: 'Workstation',
    online: true,
    localDirect: false,
    hasFullDiscovery: true,
    models: [],
    workspaces: [],
    workspaceLabels: {},
    candidates: [],
    availableAgents: [],
    ...overrides,
  } as RemoteRunnerInfo;
}

function makeNativeSession(sessionId: string): PersistentChatSession {
  return {
    sessionId,
    title: 'Native chat',
    updatedAt: '2026-12-25T10:00:00Z',
    agentId: 'osmat',
    entries: [],
  } as unknown as PersistentChatSession;
}

function makeMirroredRemoteSession(runnerId: string, nativeId: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId: `osmat:${nativeId}`,
    providerSessionId: nativeId,
    title: 'Native chat',
    agent: 'osmat',
    online: true,
    executionState: 'idle',
    controlConnected: true,
    updatedAt: '2026-12-25T10:00:00Z',
  } as unknown as RemoteSessionInfo;
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function findCdsSelectOptions(tree: ReactNode): CdsSelectOption[] {
  let options: CdsSelectOption[] = [];
  const walk = (node: ReactNode) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const el = node as ReactElement<{ options?: CdsSelectOption[]; children?: ReactNode }>;
    if (el.type === CdsSelect && Array.isArray(el.props.options) && el.props.options.some((o) => o.value === 'local-1' || o.value === 'local:')) {
      options = el.props.options;
      return;
    }
    walk(el.props?.children);
  };
  walk(tree);
  return options;
}

function collectSidebarRows(tree: ReactNode): Conversation[] {
  const rows: Conversation[] = [];
  const walk = (node: ReactNode) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const el = node as ReactElement<{ item?: Conversation; items?: Conversation[]; children?: ReactNode }>;
    if (el.type === SidebarSessionRow && el.props.item) {
      rows.push(el.props.item);
    } else if (Array.isArray(el.props?.items)) {
      for (const item of el.props.items) rows.push(item);
    }
    walk(el.props?.children);
  };
  walk(tree);
  return rows;
}

describe('useAgentHubStore verifiedLocalRunnerId producer & sidebar integration', () => {
  afterEach(() => {
    reactHarness.reset();
    snapshotQueue.handler = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([false, true])('coalesces a fast local preview but hydrates it when the gateway stalls: slow=%s', async (slow) => {
    vi.useFakeTimers();
    setupBrowserGlobals('http://127.0.0.1:3430/');
    vi.mocked(fetchRemoteRunnerHello).mockClear();
    const runner = makeRunner({ id: 'local-1', localDirect: true, hasFullDiscovery: false });
    const snapshot = { configured: true, cursor: 1, runners: [runner], sessions: [] };
    const gateway = Promise.withResolvers<RemoteSessionsSnapshot>();
    snapshotQueue.handler = async localOnly => localOnly ? { ...snapshot, gateway: { state: 'pending' } } : gateway.promise;
    const mounted = reactHarness.mount(() => useAgentHubStore({
      native: { sessions: [], selectSession: vi.fn() },
      agentHubBaseUrl: 'http://127.0.0.1:3430', onToast: vi.fn(),
    }));
    await flushMicrotasks();
    expect(mounted.get().runners[0]?.id).toBe(runner.id);
    if (slow) await vi.advanceTimersByTimeAsync(200);
    expect(fetchRemoteRunnerHello).toHaveBeenCalledTimes(slow ? 1 : 0);
    if (slow) expect(fetchRemoteRunnerHello).toHaveBeenCalledWith(runner.id, expect.anything(), true);
    gateway.resolve(snapshot);
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchRemoteRunnerHello).toHaveBeenCalledTimes(slow ? 2 : 1);
    expect(fetchRemoteRunnerHello).toHaveBeenLastCalledWith(runner.id, expect.anything(), false);
  });

  it('produces verifiedLocalRunnerId on complete local snapshot, merges sidebar native+mirrored sessions, and invalidates on scope switch', async () => {
    setupBrowserGlobals('http://127.0.0.1:3430/');
    const localRunner = makeRunner({ id: 'local-1', deviceName: 'Workstation', online: true, localDirect: true });
    const remoteRunner = makeRunner({ id: 'remote-1', deviceName: 'Workstation', online: false, localDirect: false });
    const nativeSession = makeNativeSession('sess-1');
    const mirroredSession = makeMirroredRemoteSession('local-1', 'sess-1');

    // Phase 1: partial (gateway pending) snapshot must NOT verify local runner ID
    let currentSnapshot: RemoteSessionsSnapshot = {
      configured: true,
      cursor: 1,
      runners: [localRunner, remoteRunner],
      sessions: [mirroredSession],
      gateway: { state: 'pending' },
    };
    snapshotQueue.handler = async (localOnly) => (localOnly ? { ...currentSnapshot, gateway: { state: 'pending' } } : currentSnapshot);

    let authFingerprint = 'fp-a';
    const nativeStore = {
      sessions: [nativeSession],
      sessionsUnavailable: false,
      activeSessionId: 'sess-1',
      sessionFilter: 'all',
      sessionSearchQuery: '',
      connectionMode: 'browser-local',
      pendingApproval: null,
      pendingApprovals: [],
      setSessionSearchQuery: vi.fn(),
      setSessionFilter: vi.fn(),
      selectSession: vi.fn(),
      setDrawerOpen: vi.fn(),
      pushToast: vi.fn(),
      archiveSession: vi.fn(async () => true),
      renameSession: vi.fn(async () => {}),
      togglePinSession: vi.fn(async () => {}),
      exportSessionMarkdown: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
    } as unknown as OsmatProductStore;

    const mounted = reactHarness.mount(() => {
      const hub = useAgentHubStore({
        native: { sessions: nativeStore.sessions, selectSession: nativeStore.selectSession },
        agentHubBaseUrl: 'http://127.0.0.1:3430',
        agentHubAuthFingerprint: authFingerprint,
        onToast: vi.fn(),
      });
      const slices = useSidebarStoreSlice(nativeStore, hub);
      return { hub, slices };
    });

    await flushMicrotasks();
    expect(mounted.get().hub.verifiedLocalRunnerId).toBeNull();
    expect(mounted.get().slices.agentHubSlice.verifiedLocalRunnerId).toBeNull();

    // Phase 2: error snapshot must NOT verify local runner ID
    currentSnapshot = {
      configured: true,
      cursor: 2,
      runners: [localRunner, remoteRunner],
      sessions: [mirroredSession],
      error: 'temporary gateway error',
    };
    await mounted.get().hub.refreshSnapshot({ silent: true });
    await flushMicrotasks();
    expect(mounted.get().hub.verifiedLocalRunnerId).toBeNull();

    // Phase 3: complete local snapshot verifies exact online localDirect runner ID
    currentSnapshot = {
      configured: true,
      cursor: 3,
      runners: [localRunner, remoteRunner],
      sessions: [mirroredSession],
    };
    await mounted.get().hub.refreshSnapshot({ silent: true });
    await flushMicrotasks();
    expect(mounted.get().hub.verifiedLocalRunnerId).toBe('local-1');
    expect(mounted.get().slices.agentHubSlice.verifiedLocalRunnerId).toBe('local-1');

    // Render SidebarAgentHubPanel with the real production slices (no manual verifiedLocalRunnerId injection)
    const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    let panelTree: ReactNode = null;
    const panelState = { slices: mounted.get().slices };
    function CapturePanel() {
      panelTree = PanelInner({ productSlice: panelState.slices.productSlice, agentHubSlice: panelState.slices.agentHubSlice });
      return null;
    }
    const panelMount = reactHarness.mount(() => {
      renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(CapturePanel) }));
      return panelTree;
    });
    const renderedTree = panelMount.get();
    const deviceOpts = findCdsSelectOptions(renderedTree);
    expect(deviceOpts.some((o) => o.value === 'local:')).toBe(false);
    expect(deviceOpts.find((o) => o.value === 'all')?.badge).toBe('1/2');
    expect(deviceOpts.find((o) => o.value === 'local-1')?.label).toBe('Workstation（本机）');
    expect(deviceOpts.find((o) => o.value === 'remote-1')?.label).toBe('Workstation');

    // Native session and its mirrored local runner session merge into a single row (no duplicate)
    const rows = collectSidebarRows(renderedTree);
    expect(rows).toHaveLength(1);
    expect(conversationSelectionKey(rows[0]!)).toBe('local:sess-1');
    expect(rows[0]?.runnerLabel).toBe('Workstation（本机）');
    panelMount.unmount();

    // Re-mount store to verify synchronous endpoint scope invalidation & unconfigured reset
    const scopeMounted = reactHarness.mount(() =>
      useAgentHubStore({
        agentHubBaseUrl: 'http://127.0.0.1:3430',
        agentHubAuthFingerprint: authFingerprint,
        onToast: vi.fn(),
      }),
    );
    await flushMicrotasks();
    expect(scopeMounted.get().verifiedLocalRunnerId).toBe('local-1');

    // Phase 4: switching endpoint scope synchronously clears verifiedLocalRunnerId on the very same render
    snapshotQueue.handler = () => new Promise(() => {});
    authFingerprint = 'fp-b';
    const afterSwitch = scopeMounted.rerender();
    expect(afterSwitch.verifiedLocalRunnerId).toBeNull();
    scopeMounted.unmount();
  });

  it('keeps verifiedLocalRunnerId null on non-local hosts and clears it on unconfigured reset', async () => {
    setupBrowserGlobals('https://remote.example.test/');
    const localRunner = makeRunner({ id: 'local-1', deviceName: 'Workstation', online: true, localDirect: true });
    snapshotQueue.handler = async () => ({
      configured: true,
      cursor: 1,
      runners: [localRunner],
      sessions: [],
    });

    const mounted = reactHarness.mount(() =>
      useAgentHubStore({
        agentHubBaseUrl: 'https://remote.example.test',
        onToast: vi.fn(),
      }),
    );
    await flushMicrotasks();
    // Non-local origin: canReadLocalRunner() is false, so localDirect is never trusted
    expect(mounted.get().verifiedLocalRunnerId).toBeNull();
    mounted.unmount();

    // Unconfigured reset clears a previously verified local runner ID on localhost
    setupBrowserGlobals('http://127.0.0.1:3430/');
    let snap: RemoteSessionsSnapshot = {
      configured: true,
      cursor: 1,
      runners: [localRunner],
      sessions: [],
    };
    snapshotQueue.handler = async () => snap;
    const localMounted = reactHarness.mount(() =>
      useAgentHubStore({
        agentHubBaseUrl: 'http://127.0.0.1:3430',
        onToast: vi.fn(),
      }),
    );
    await flushMicrotasks();
    expect(localMounted.get().verifiedLocalRunnerId).toBe('local-1');

    snap = { configured: false, cursor: 0, runners: [], sessions: [] };
    await localMounted.get().refreshSnapshot({ silent: true });
    await flushMicrotasks();
    expect(localMounted.get().verifiedLocalRunnerId).toBeNull();
    localMounted.unmount();
  });

  it('preserves deterministic pending approval/question order in attention strip under large windowed lists and clears them on endpoint switch', async () => {
    vi.useFakeTimers();
    try {
      setupBrowserGlobals('http://127.0.0.1:3430/');

    const sessions: RemoteSessionInfo[] = Array.from({ length: 60 }, (_, idx) => {
      const id = `hub-s-${String(idx).padStart(2, '0')}`;
      return {
        runnerId: 'local-1',
        hubSessionId: id,
        agent: 'codex',
        title: `Remote Session ${idx}`,
        cwd: `/work/proj-${idx}`,
        online: true,
        controlConnected: true,
        hostGeneration: 'gen-1',
        currentTurnId: idx === 40 ? 'turn-2' : 'turn-1',
        executionState: idx === 5 || idx === 12 || idx === 40 ? 'running' : 'idle',
        updatedAtMs: 1_700_000_000_000 + (60 - idx) * 1_000,
      } as unknown as RemoteSessionInfo;
    });

    const localRunner: RemoteRunnerInfo = makeRunner({
      id: 'local-1',
      deviceName: 'Workstation',
      online: true,
      localDirect: true,
      hostGeneration: 'gen-1',
      hasFullDiscovery: true,
      pendingApprovals: [
        {
          approvalId: 'appr-late',
          hubSessionId: 'hub-s-40',
          hostGeneration: 'gen-1',
          turnId: 'turn-2',
          toolName: 'bash_late',
          createdAtMs: 1_700_000_050_000,
          sessionTitle: 'Late Approval Session',
        },
        {
          approvalId: 'appr-early',
          hubSessionId: 'hub-s-12',
          hostGeneration: 'gen-1',
          turnId: 'turn-1',
          toolName: 'bash_early',
          createdAtMs: 1_700_000_010_000,
          sessionTitle: 'Early Approval Session',
        },
      ],
      pendingQuestions: [
        {
          questionId: 'q-late',
          hubSessionId: 'hub-s-40',
          hostGeneration: 'gen-1',
          turnId: 'turn-2',
          header: 'Late Question',
          prompt: 'Which target?',
          createdAtMs: 1_700_000_040_000,
          sessionTitle: 'Late Question Session',
        },
        {
          questionId: 'q-early',
          hubSessionId: 'hub-s-05',
          hostGeneration: 'gen-1',
          turnId: 'turn-1',
          header: 'Early Question',
          prompt: 'Confirm branch?',
          createdAtMs: 1_700_000_005_000,
          sessionTitle: 'Early Question Session',
        },
      ],
    });

    snapshotQueue.handler = async () => ({
      configured: true,
      cursor: 10,
      runners: [localRunner],
      sessions,
    });

    const nativeStore = {
      sessions: [],
      sessionsUnavailable: false,
      activeSessionId: '',
      sessionFilter: 'all',
      sessionSearchQuery: '',
      connectionMode: 'browser-local',
      pendingApproval: null,
      pendingApprovals: [],
      setSessionSearchQuery: vi.fn(),
      setSessionFilter: vi.fn(),
      selectSession: vi.fn(),
      setDrawerOpen: vi.fn(),
      pushToast: vi.fn(),
      archiveSession: vi.fn(async () => true),
      renameSession: vi.fn(async () => {}),
      togglePinSession: vi.fn(async () => {}),
      exportSessionMarkdown: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
    } as unknown as OsmatProductStore;
    let authFingerprint = 'fp-endpoint-1';
    const mounted = reactHarness.mount(() => {
      const hub = useAgentHubStore({
        native: { sessions: nativeStore.sessions, selectSession: nativeStore.selectSession },
        agentHubBaseUrl: 'http://127.0.0.1:3430',
        agentHubAuthFingerprint: authFingerprint,
        onToast: vi.fn(),
      });
      const slices = useSidebarStoreSlice(nativeStore, hub);
      return { hub, slices };
    });

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    // 1. Store and narrow slice expose deterministically sorted approvals & questions (oldest first)
    const { hub, slices: beforeSlices } = mounted.get();
    expect(hub.verifiedLocalRunnerId).toBe('local-1');
    expect(beforeSlices.agentHubSlice.allPendingApprovals.map((a) => a.approvalId)).toEqual(['appr-early', 'appr-late']);
    expect(beforeSlices.agentHubSlice.allPendingQuestions.map((q) => q.questionId)).toEqual(['q-early', 'q-late']);

    // 2. Switching endpoint clears verifiedLocalRunnerId AND stale approvals/questions
    snapshotQueue.handler = () => new Promise(() => {});
    authFingerprint = 'fp-endpoint-2';
    const switched = mounted.rerender();
    await flushMicrotasks();
    const afterSlices = mounted.get().slices;
    expect(switched.hub.verifiedLocalRunnerId).toBeNull();
    expect(afterSlices.agentHubSlice.verifiedLocalRunnerId).toBeNull();
    expect(afterSlices.agentHubSlice.allPendingApprovals).toEqual([]);
    expect(afterSlices.agentHubSlice.allPendingQuestions).toEqual([]);
    mounted.unmount();

    // 3. Render SidebarAgentHubPanel via narrow slices only (no monolithic agentHub/store prop)
    const onOpenRemoteSession = vi.fn();
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(SidebarAgentHubPanel, {
          productSlice: beforeSlices.productSlice,
          agentHubSlice: beforeSlices.agentHubSlice,
          onOpenRemoteSession,
        }),
      }),
    );

    // Pinned attention strip surfaces combined count (4 pending: 2 approval, 2 question)
    // and deterministic top item (earliest approval: bash_early)
    expect(html).toContain('ah-sb-attention-strip');
    expect(html).toContain('待处理审批与提问');
    expect(html).toContain('bash_early');

    // Verify jump action invokes onOpenRemoteSession with the earliest approval's session
    // and pending sessions appear ahead of idle sessions in deterministic order
    const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    let capturedTree: ReactNode = null;
    function CaptureAttention() {
      capturedTree = PanelInner({
        productSlice: beforeSlices.productSlice,
        agentHubSlice: beforeSlices.agentHubSlice,
        onOpenRemoteSession,
      });
      return null;
    }
    const captureMount = reactHarness.mount(() => {
      renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(CaptureAttention) }));
      return capturedTree;
    });
    const findAttentionStrip = (node: ReactNode): Record<string, unknown> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findAttentionStrip(item);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as ReactElement<Record<string, unknown>>;
      if (el.props && 'approvals' in el.props && 'questions' in el.props && typeof el.props.onJump === 'function') {
        return el.props;
      }
      return findAttentionStrip(el.props?.children as ReactNode);
    };
    const stripProps = findAttentionStrip(captureMount.get());
    expect(stripProps).not.toBeNull();
    (stripProps!.onJump as (r: string, s: string) => void)('local-1', 'hub-s-12');
    expect(onOpenRemoteSession).toHaveBeenCalledWith('local-1', 'hub-s-12');

    // Pending sessions appear ahead of idle sessions in deterministic order
    // (approval sessions first, then question-only sessions, ahead of newer idle sessions)
    const rows = collectSidebarRows(captureMount.get());
    const topThreeKeys = rows.slice(0, 3).map((r) => conversationSelectionKey(r));
    expect(topThreeKeys).toEqual([
      'bound:local-1:hub-s-12',
      'bound:local-1:hub-s-40',
      'bound:local-1:hub-s-05',
    ]);
    captureMount.unmount();

    // 4. After endpoint switch, stale attention strip is completely cleared
    const switchedHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(SidebarAgentHubPanel, {
          productSlice: afterSlices.productSlice,
          agentHubSlice: afterSlices.agentHubSlice,
          onOpenRemoteSession,
        }),
      }),
    );
    expect(switchedHtml).not.toContain('ah-sb-attention-strip');
    } finally {
      vi.useRealTimers();
    }
  });
});
