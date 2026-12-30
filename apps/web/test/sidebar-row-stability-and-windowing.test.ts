/**
 * Verification tests for sidebar store slice isolation, structural-sharing row reference
 * stability, zero-dependency scroll windowing, and 100-1000 session scale benchmarks.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  states: unknown[];
  refIdx: number;
  memoIdx: number;
  stateIdx: number;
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
      // Run effect synchronously on mount/dep change in harness so prevConversationsMapRef commits
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (!prev || !deps || !prev.deps || !depsEqual(prev.deps, deps)) {
        effect();
        h.memos[idx] = { value: null, deps };
      }
    },
    useDeferredValue<T>(value: T): T {
      const h = harnessBox.current;
      if (!h) return actual.useDeferredValue(value);
      return value;
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { CdsSelect, type CdsSelectOption } from '../src/components/CdsSelect';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import {
  computeScrollAnchorAdjustment,
  computeSidebarWindowRange,
  SIDEBAR_WINDOW_OVERSCAN,
  SIDEBAR_WINDOW_THRESHOLD,
} from '../src/hooks/useSidebarWindowing';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import {
  combineConversations,
  conversationSelectionKey,
  filterConversations,
  pickVisibleBatchItems,
  type Conversation,
} from '../src/lib/conversationList';
import { reconcileConversations } from '../src/lib/sidebarRowStability';
import { useSidebarStoreSlice } from '../src/state/sidebarStoreSlice';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { refs: [], memos: [], states: [], refIdx: 0, memoIdx: 0, stateIdx: 0 };
}

function runWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.stateIdx = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function shallowPropsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.is(a[k], b[k]));
}

function findElementByType(node: ReactNode, targetType: unknown): ReactElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElementByType(child, targetType);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (el.type === targetType) return el;
  return findElementByType(el.props?.children, targetType);
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    deviceName: `Workstation-${id}`,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeRemoteSessions(count: number, runnerId = 'ws-1'): RemoteSessionInfo[] {
  return Array.from({ length: count }, (_, idx) => ({
    runnerId,
    hubSessionId: `hub-${idx}`,
    providerSessionId: `prov-${idx}`,
    title: `Session ${idx}`,
    agent: idx % 2 === 0 ? 'codex' : 'claude',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${runnerId}`,
    online: true,
    lastActivityAtMs: 10_000_000 - idx * 100,
  }));
}

function makeLocalSession(idx: number): PersistentChatSession {
  return {
    sessionId: `loc-${idx}`,
    title: `Local Chat ${idx}`,
    updatedAt: new Date(10_000_000 - idx * 100).toISOString(),
    createdAt: new Date(9_000_000 - idx * 100).toISOString(),
    entries: [],
    archived: false,
    pinned: false,
  } as unknown as PersistentChatSession;
}

function makeBaseStores(sessions: RemoteSessionInfo[], runners: RemoteRunnerInfo[]) {
  const store = {
    connectionMode: 'platform-gateway',
    connectionLabel: 'Gateway',
    magpieConnected: false,
    sidebarCollapsed: false,
    sidebarWidth: 280,
    drawerOpen: true,
    activeSessionId: '',
    activeSession: null,
    sessions: [] as PersistentChatSession[],
    sessionsUnavailable: false,
    sessionFilter: 'all',
    sessionSearchQuery: '',
    streamingRun: null,
    pendingApproval: null,
    pendingApprovals: [],
    searchJumpTarget: null,
    setSessionSearchQuery: vi.fn(),
    setSessionFilter: vi.fn(),
    selectSession: vi.fn(),
    openWelcome: vi.fn(),
    setDrawerOpen: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setSettingsOpen: vi.fn(),
    setSidebarWidth: vi.fn(),
    resolvePendingApproval: vi.fn(async () => {}),
    pushToast: vi.fn(),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => {}),
    togglePinSession: vi.fn(async () => {}),
    exportSessionMarkdown: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    jumpToSessionEntry: vi.fn(async () => {}),
  } as unknown as OsmatProductStore;

  const agentHub = {
    configured: true,
    loading: false,
    hydratingRunnerIds: new Set<string>(),
    error: '',
    gatewayPhase: 'live',
    streamState: 'connected',
    runners,
    onlineRunners: runners,
    sessions,
    activeTarget: { runnerId: 'ws-1', hubSessionId: 'hub-0' },
    activeSession: sessions[0] ?? null,
    activeItems: [],
    activeContext: null,
    activePlanSteps: [],
    activeRetry: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    warmRemoteSession: vi.fn(),
    selectRemoteSession: vi.fn(),
    resumeCandidate: vi.fn(async () => null),
    clearRemoteTarget: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
  } as unknown as AgentHubGlobalStore;

  return { store, agentHub };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

describe('Sidebar row reference stability, store slice isolation, and windowing', () => {
  it('reuses 499/500 (99.8%) row references on single-session mutation and re-renders at most 1 SidebarSessionRow', () => {
    expect((SidebarSessionRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const runners = [makeRunner('ws-1')];
    const initialSessions = makeRemoteSessions(500);
    const pendingCountForSession = () => 0;

    const buildRaw = (list: RemoteSessionInfo[]) => {
      const remote = buildAgentHubSidebarModel({
        runners,
        sessions: list,
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession,
        isEn: true,
      });
      return combineConversations([], remote.items, undefined, undefined, undefined, true);
    };

    const rawBefore = buildRaw(initialSessions);
    const firstPass = reconcileConversations(new Map(), rawBefore);

    // Mutate 1 of 500 sessions (execution state + title)
    const mutatedSessions = initialSessions.map((s, idx) =>
      idx === 42 ? { ...s, title: 'Updated Session 42', executionState: 'running' } : s,
    );
    const rawAfter = buildRaw(mutatedSessions);

    // Baseline without structural sharing: 0 of 500 references reused
    const rawBeforeByKey = new Map(rawBefore.map((it) => [conversationSelectionKey(it), it]));
    const baselineReused = rawAfter.filter((it) => rawBeforeByKey.get(conversationSelectionKey(it)) === it).length;
    expect(baselineReused).toBe(0);

    // With reconcileConversations: 499 of 500 reused (>= 99.8%)
    const secondPass = reconcileConversations(firstPass.byKey, rawAfter);
    expect(secondPass.reusedCount).toBe(499);
    expect(secondPass.reusedCount / secondPass.items.length).toBeGreaterThanOrEqual(0.998);

    // Count React.memo row re-renders by key
    let memoRowRerenders = 0;
    for (const nextItem of secondPass.items) {
      const prevItem = firstPass.byKey.get(conversationSelectionKey(nextItem));
      if (!Object.is(prevItem, nextItem)) memoRowRerenders += 1;
    }
    expect(memoRowRerenders).toBe(1);
    expect(secondPass.items.find((it) => it.kind !== 'local' && it.hubSessionId === 'hub-42')?.title).toBe(
      'Updated Session 42',
    );
  });

  it('reuses 99/100 local session references when pinning 1 local session', () => {
    const locals = Array.from({ length: 100 }, (_, i) => makeLocalSession(i));
    const first = reconcileConversations(new Map(), combineConversations(locals, [], undefined, undefined, undefined, true));
    const updated = locals.map((s, i) => (i === 10 ? { ...s, pinned: true } : s));
    const second = reconcileConversations(
      first.byKey,
      combineConversations(updated, [], undefined, undefined, undefined, true),
    );
    expect(second.reusedCount).toBe(99);
  });

  it('triggers 0 SidebarAgentHubPanel and 0 SidebarSessionRow re-renders on streaming activeItems/activeContext frames', () => {
    expect((SidebarAgentHubPanel as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const runners = [makeRunner('ws-1')];
    const sessions = makeRemoteSessions(100);
    const { store, agentHub } = makeBaseStores(sessions, runners);

    const sliceHarness = createHarness();
    const initialSlices = runWithHarness(sliceHarness, () => useSidebarStoreSlice(store, agentHub));

    // Simulate 20 streaming frames mutating activeItems, activeContext, and local streamingRun.assistantText
    for (let frame = 1; frame <= 20; frame += 1) {
      const nextAgentHub = {
        ...agentHub,
        activeItems: [{ id: `msg-${frame}`, role: 'assistant', text: `token ${frame}` }],
        activeContext: { usedTokens: 1000 + frame * 10, maxTokens: 128000 },
        activePlanSteps: [{ step: `step-${frame}`, status: 'in_progress' }],
      } as unknown as AgentHubGlobalStore;
      const nextStore = {
        ...store,
        composerText: `typing ${frame}`,
        streamingRun: null,
      } as unknown as OsmatProductStore;

      const nextSlices = runWithHarness(sliceHarness, () => useSidebarStoreSlice(nextStore, nextAgentHub));
      expect(Object.is(nextSlices.productSlice, initialSlices.productSlice)).toBe(true);
      expect(Object.is(nextSlices.agentHubSlice, initialSlices.agentHubSlice)).toBe(true);
    }

    // Also verify OsmatRemoteSidebar passes identical memoized props (including openLocal/openLocalEntry)
    // to SidebarAgentHubPanel across streaming frames -> 0 panel re-renders and 0 row re-renders.
    const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const onSwitchStage = vi.fn();
    const onOpenRemoteSession = vi.fn();
    const sidebarHarness = createHarness();

    let capturedProps: Array<Record<string, unknown>> = [];
    const renderSidebarFrame = (frame: number) => {
      const nextAgentHub = {
        ...agentHub,
        activeItems: [{ id: `tok-${frame}`, role: 'assistant', text: `chunk-${frame}` }],
        activeContext: { usedTokens: 2000 + frame, maxTokens: 128000 },
      } as unknown as AgentHubGlobalStore;
      const nextStore = {
        ...store,
        streamingRun: {
          runId: 'run-1',
          sessionId: 'loc-streaming',
          startedAtMs: 1,
          thinkingText: '',
          assistantText: `delta-${frame}`,
          activeTools: [],
          todos: [],
        },
      } as unknown as OsmatProductStore;

      let tree: ReactNode = null;
      function Capture() {
        tree = runWithHarness(sidebarHarness, () =>
          SidebarInner({
            store: nextStore,
            agentHub: nextAgentHub,
            primaryStage: 'local',
            onSwitchStage,
            onOpenRemoteSession: (runnerId: string, sessionId: string) => onOpenRemoteSession(frame, runnerId, sessionId),
            isMobile: false,
          }),
        );
        return null;
      }
      renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }));
      const panelEl = findElementByType(tree, SidebarAgentHubPanel);
      expect(panelEl).not.toBeNull();
      capturedProps.push(panelEl!.props as Record<string, unknown>);
    };

    renderSidebarFrame(1);
    let panelRerenders = 0;
    for (let frame = 2; frame <= 10; frame += 1) {
      renderSidebarFrame(frame);
      if (!shallowPropsEqual(capturedProps[frame - 2]!, capturedProps[frame - 1]!)) {
        panelRerenders += 1;
      }
    }
    expect(panelRerenders).toBe(0);
    (capturedProps[0]!.onOpenRemoteSession as (runner: string, session: string) => void)('pc', 'thread');
    expect(onOpenRemoteSession).toHaveBeenCalledWith(10, 'pc', 'thread');
    // Verify callbacks are memoized and identical across frames
    expect(capturedProps[0]!.onOpenLocalSession).toBe(capturedProps[9]!.onOpenLocalSession);
    expect(capturedProps[0]!.onOpenLocalSessionEntry).toBe(capturedProps[9]!.onOpenLocalSessionEntry);
  });

  it('bounds mounted DOM rows for 500 expanded sessions and keeps scroll anchor stable on subagent resize', () => {
    // 1. Below threshold (<= 48): windowing disabled, renders all items directly
    const smallKeys = Array.from({ length: SIDEBAR_WINDOW_THRESHOLD }, (_, i) => `k-${i}`);
    const smallRange = computeSidebarWindowRange({
      itemKeys: smallKeys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 600,
    });
    expect(smallRange.windowed).toBe(false);
    expect(smallRange.startIndex).toBe(0);
    expect(smallRange.endIndex).toBe(SIDEBAR_WINDOW_THRESHOLD);

    // 2. Above threshold (500 items): bounded slice with overscan + top/bottom spacers
    const largeKeys = Array.from({ length: 500 }, (_, i) => `k-${i}`);
    const topRange = computeSidebarWindowRange({
      itemKeys: largeKeys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 600,
    });
    expect(topRange.windowed).toBe(true);
    expect(topRange.endIndex - topRange.startIndex).toBeLessThan(35);
    expect(topRange.topSpacerHeight).toBe(0);
    expect(topRange.bottomSpacerHeight).toBeGreaterThan(15_000);

    // Scrolled to middle: both top and bottom spacers are positive, overscan = 8
    const midRange = computeSidebarWindowRange({
      itemKeys: largeKeys,
      heights: new Map(),
      scrollTop: 4_700,
      viewportHeight: 600,
    });
    expect(midRange.startIndex).toBeGreaterThan(80);
    expect(midRange.endIndex - midRange.startIndex).toBeLessThanOrEqual(16 + SIDEBAR_WINDOW_OVERSCAN * 2);
    expect(midRange.topSpacerHeight).toBeGreaterThan(3_500);
    expect(midRange.bottomSpacerHeight).toBeGreaterThan(10_000);

    // 3. Render SidebarVirtualList with 500 items and verify bounded DOM mount
    const runners = [makeRunner('ws-1')];
    const remote = buildAgentHubSidebarModel({
      runners,
      sessions: makeRemoteSessions(500),
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    const items = combineConversations([], remote.items, undefined, undefined, undefined, true);
    const html = renderToStaticMarkup(
      createElement(
        'div',
        { className: 'ah-sb-list' },
        createElement(SidebarVirtualList<Conversation>, {
          items,
          getKey: conversationSelectionKey,
          scrollContainerRef: { current: null },
          renderItem: (item, key) => createElement('div', { key, className: 'ah-tree-slot' }, item.title),
        }),
      ),
    );
    const mountedCount = (html.match(/class="ah-tree-slot"/g) ?? []).length;
    expect(mountedCount).toBeGreaterThan(10);
    expect(mountedCount).toBeLessThan(35);
    expect(html).toContain('data-virtual-spacer="bottom"');

    // 4. Scroll anchor stability when toggling a subagent tree above vs inside viewport
    // Expanding a row above scrollTop (+120px) shifts scrollTop by +120px to keep anchor fixed
    expect(computeScrollAnchorAdjustment(200, 1_000, 44, 164)).toBe(120);
    // Collapsing a row above scrollTop (-120px) shifts scrollTop by -120px
    expect(computeScrollAnchorAdjustment(200, 1_000, 164, 44)).toBe(-120);
    // Expanding a row below scrollTop (inside viewport) produces 0 scroll jump
    expect(computeScrollAnchorAdjustment(1_100, 1_000, 44, 164)).toBe(0);

    // 5. Batch selection & filtering work identically across all 500 items
    const filtered = filterConversations(items, 'all', 'codex', 'Session 42', true);
    expect(filtered.items.length).toBeGreaterThan(0);
    const selectedKeys = new Set([conversationSelectionKey(items[0]!), conversationSelectionKey(items[499]!)]);
    expect(pickVisibleBatchItems(items, selectedKeys)).toHaveLength(2);
  });

  it('reports before and after 100 to 1000 session p95 pipeline timings and per-frame re-rendered row counts', () => {
    const runners = [makeRunner('ws-1'), makeRunner('ws-2')];
    const pendingCountForSession = () => 0;

    const measureScale = (count: number) => {
      const baseSessions = makeRemoteSessions(count, 'ws-1');
      const mutatedSessions = baseSessions.map((s, i) =>
        i === Math.floor(count / 2) ? { ...s, title: `Active ${i}`, executionState: 'running' } : s,
      );

      const buildOnce = (list: RemoteSessionInfo[]) => {
        const remote = buildAgentHubSidebarModel({
          runners,
          sessions: list,
          selectedRunnerId: 'all',
          selectedAgentId: 'all',
          searchQuery: '',
          pendingCountForSession,
          isEn: true,
        });
        const combined = combineConversations([], remote.items, undefined, undefined, undefined, true);
        return filterConversations(combined, 'all', 'all', '', true).items;
      };

      const prevItems = buildOnce(baseSessions);
      const prevRec = reconcileConversations(new Map(), prevItems);

      const beforeSamples: number[] = [];
      const afterSamples: number[] = [];
      let beforeRerenderedRows = 0;
      let afterRerenderedRows = 0;

      for (let run = 0; run < 20; run += 1) {
        const t0 = performance.now();
        const rawNext = buildOnce(mutatedSessions);
        const t1 = performance.now();
        const recNext = reconcileConversations(prevRec.byKey, rawNext);
        const t2 = performance.now();

        beforeSamples.push(t1 - t0);
        afterSamples.push(t2 - t0);
        if (run === 0) {
          beforeRerenderedRows = rawNext.filter((it, idx) => !Object.is(it, prevItems[idx])).length;
          afterRerenderedRows = recNext.items.filter(
            (it) => !Object.is(it, prevRec.byKey.get(conversationSelectionKey(it))),
          ).length;
        }
      }

      return {
        count,
        beforeP95Ms: Number(percentile(beforeSamples, 0.95).toFixed(2)),
        afterP95Ms: Number(percentile(afterSamples, 0.95).toFixed(2)),
        beforeRerenderedRows,
        afterRerenderedRows,
      };
    };

    const m100 = measureScale(100);
    const m500 = measureScale(500);
    const m1000 = measureScale(1000);

    // Emit structured benchmark metrics in test log for PR evidence
    console.info('[sidebar-perf-bench]', JSON.stringify({ m100, m500, m1000 }));

    expect(m100.beforeRerenderedRows).toBe(100);
    expect(m100.afterRerenderedRows).toBe(1);
    expect(m500.beforeRerenderedRows).toBe(500);
    expect(m500.afterRerenderedRows).toBe(1);
    expect(m1000.beforeRerenderedRows).toBe(1000);
    expect(m1000.afterRerenderedRows).toBe(1);
  });

  it('projects verifiedLocalRunnerId through narrow slice, deduplicates runner counts, ignores stale localDirect, and reconciles labeled rows', () => {
    const cachedLocal: RemoteRunnerInfo = { ...makeRunner('local-id'), deviceName: 'Fixture PC', online: true, localDirect: true };
    const duplicateLocal: RemoteRunnerInfo = { ...makeRunner('local-id'), deviceName: 'Old listing', online: false, localDirect: false };
    const sameNameRemote: RemoteRunnerInfo = { ...makeRunner('remote-id'), deviceName: 'Fixture PC', online: false, localDirect: false };
    const staleOtherLocal: RemoteRunnerInfo = { ...makeRunner('stale-id'), deviceName: 'Stale PC', online: true, localDirect: true };
    const runners = [cachedLocal, duplicateLocal, sameNameRemote, staleOtherLocal];
    const remoteSessions = [
      ...makeRemoteSessions(1, 'local-id'),
      ...makeRemoteSessions(1, 'remote-id'),
    ];
    const { store, agentHub } = makeBaseStores(remoteSessions, runners);
    store.sessions = [makeLocalSession(0)];
    agentHub.onlineRunners = [cachedLocal, cachedLocal, staleOtherLocal];
    agentHub.verifiedLocalRunnerId = null;

    // 1. Slice projects verifiedLocalRunnerId and only invalidates when it changes
    const sliceHarness = createHarness();
    const coldSlices = runWithHarness(sliceHarness, () => useSidebarStoreSlice(store, agentHub));
    expect(coldSlices.agentHubSlice.verifiedLocalRunnerId).toBeNull();
    const coldStreamSlices = runWithHarness(sliceHarness, () =>
      useSidebarStoreSlice(store, { ...agentHub, activeItems: [{ id: 'tok-1' }] } as unknown as AgentHubGlobalStore),
    );
    expect(Object.is(coldStreamSlices.agentHubSlice, coldSlices.agentHubSlice)).toBe(true);

    // 2. Render SidebarAgentHubPanel with ONLY productSlice & agentHubSlice (no agentHub/store props)
    const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const panelHarness = createHarness();
    const renderPanel = (slices: ReturnType<typeof useSidebarStoreSlice>) => {
      let tree: ReactNode = null;
      function Capture() {
        tree = runWithHarness(panelHarness, () =>
          PanelInner({ productSlice: slices.productSlice, agentHubSlice: slices.agentHubSlice }),
        );
        return null;
      }
      renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }));
      return tree;
    };

    const collectSelectOptions = (tree: ReactNode): CdsSelectOption[] => {
      const sel = findElementByType(tree, CdsSelect);
      expect(sel).not.toBeNull();
      return (sel!.props as { options: CdsSelectOption[] }).options;
    };
    const collectRows = (tree: ReactNode): Map<string, Conversation> => {
      const map = new Map<string, Conversation>();
      const walk = (node: ReactNode) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        const el = node as ReactElement<{ item?: Conversation; items?: Conversation[]; children?: ReactNode }>;
        if (el.type === SidebarSessionRow && el.props.item) {
          map.set(conversationSelectionKey(el.props.item), el.props.item);
        } else if (el.type === SidebarVirtualList && Array.isArray(el.props.items)) {
          for (const item of el.props.items) {
            map.set(conversationSelectionKey(item), item);
          }
        }
        walk(el.props?.children);
      };
      walk(tree);
      return map;
    };

    // Cold cache (verifiedLocalRunnerId === null): stale localDirect must NOT merge native sessions or show "(This device)"
    const coldTree = renderPanel(coldSlices);
    const coldOpts = collectSelectOptions(coldTree);
    // 3 unique runners (2 online: local-id, stale-id) + 1 separate local = 3/4
    expect(coldOpts.find((o) => o.value === 'all')?.badge).toBe('3/4');
    expect(coldOpts.find((o) => o.value === 'local:')?.label).toBe('This device');
    expect(coldOpts.filter((o) => o.value === 'local-id')).toHaveLength(1);
    expect(coldOpts.find((o) => o.value === 'local-id')?.label).not.toContain('This device');
    expect(coldOpts.find((o) => o.value === 'stale-id')?.label).not.toContain('This device');
    // Same-name different-ID runners are disambiguated
    expect(coldOpts.find((o) => o.value === 'local-id')?.label).not.toBe(coldOpts.find((o) => o.value === 'remote-id')?.label);
    const coldRows = collectRows(coldTree);

    // Verified exact ID: merges native sessions into local-id, labels only local-id as "(This device)", keeps stale-id & remote-id separate
    const verifiedSlices = runWithHarness(sliceHarness, () =>
      useSidebarStoreSlice(store, { ...agentHub, verifiedLocalRunnerId: 'local-id' }),
    );
    expect(verifiedSlices.agentHubSlice.verifiedLocalRunnerId).toBe('local-id');
    expect(Object.is(verifiedSlices.agentHubSlice, coldSlices.agentHubSlice)).toBe(false);

    const verifiedTree = renderPanel(verifiedSlices);
    const verifiedOpts = collectSelectOptions(verifiedTree);
    // 3 unique runners (2 online), no separate local = 2/3
    expect(verifiedOpts.find((o) => o.value === 'all')?.badge).toBe('2/3');
    expect(verifiedOpts.some((o) => o.value === 'local:')).toBe(false);
    expect(verifiedOpts.find((o) => o.value === 'local-id')?.label).toBe('Fixture PC (This device)');
    expect(verifiedOpts.find((o) => o.value === 'remote-id')?.label).toBe('Fixture PC');
    expect(verifiedOpts.find((o) => o.value === 'stale-id')?.label).toBe('Stale PC');

    // Conversation rows receive updated runnerLabel before reconciliation
    const verifiedRows = collectRows(verifiedTree);
    const localRow = verifiedRows.get('local:loc-0');
    const localRemoteRow = [...verifiedRows.values()].find((it) => it.kind !== 'local' && it.runnerId === 'local-id');
    const remoteRow = [...verifiedRows.values()].find((it) => it.kind !== 'local' && it.runnerId === 'remote-id');
    expect(localRow?.runnerLabel).toBe('Fixture PC (This device)');
    expect(localRemoteRow?.runnerLabel).toBe('Fixture PC (This device)');
    expect(remoteRow?.runnerLabel).toBe('Fixture PC');

    // Re-rendering with same verifiedLocalRunnerId reuses exact Conversation object references
    const stableTree = renderPanel(verifiedSlices);
    const stableRows = collectRows(stableTree);
    for (const [key, item] of verifiedRows) {
      expect(Object.is(stableRows.get(key), item)).toBe(true);
    }
    const localRemoteKey = conversationSelectionKey(localRemoteRow!);
    expect(Object.is(coldRows.get(localRemoteKey), verifiedRows.get(localRemoteKey))).toBe(false);
  });

  it('keeps stable per-row ref callbacks in SidebarVirtualList across re-renders so ResizeObserver is not churned', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `row-${i}` }));
    const scrollContainerRef = { current: null as HTMLElement | null };
    const virtualHarness = createHarness();
    const renderVirtual = () =>
      runWithHarness(virtualHarness, () =>
        SidebarVirtualList({
          items,
          getKey: (it) => it.id,
          renderItem: (it, key) => createElement('div', { key }, it.id),
          scrollContainerRef,
        }),
      );

    const extractRowRefs = (tree: ReactNode): Map<string, unknown> => {
      const refs = new Map<string, unknown>();
      const walk = (node: ReactNode) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        const el = node as ReactElement<{ 'data-row-key'?: string; ref?: unknown; children?: ReactNode }>;
        if (el.props?.['data-row-key']) {
          refs.set(el.props['data-row-key'], el.props.ref);
        }
        walk(el.props?.children);
      };
      walk(tree);
      return refs;
    };

    const refs1 = extractRowRefs(renderVirtual());
    const refs2 = extractRowRefs(renderVirtual());
    expect(refs1.size).toBeGreaterThan(10);
    for (const [key, refFn] of refs1) {
      expect(typeof refFn).toBe('function');
      expect(Object.is(refs2.get(key), refFn)).toBe(true);
    }
  });
});
