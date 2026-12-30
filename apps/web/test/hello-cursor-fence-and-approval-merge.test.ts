/**
 * Regression tests for:
 * 1. [REPRO-4] `/hello` globalCursorRef freshness fence in `useAgentHubStore` & `reconcileRunnerInterventions`.
 * 2. [REPRO-2] Turn-less `indeterminate` / `rejected` `resolve_approval` command fencing in
 *    `mergeGlobalPendingApprovals` and `syncAndroidWork` (`useAppNotifications.ts:L119`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot { deps?: unknown[]; cleanup?: Cleanup; }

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
    stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };
  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => { if (renderScheduled) render(); });
  };
  return {
    reset() {
      for (const slot of effects) if (slot?.cleanup) slot.cleanup();
      states = []; refs = []; memos = []; effects = []; pendingEffects = [];
      renderFn = null; renderScheduled = false; latestResult = null;
    },
    mount<T>(fn: () => T) {
      this.reset();
      renderFn = fn;
      render();
      return { get: () => latestResult as T, rerender: () => render() as T, unmount: () => this.reset() };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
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
      if (!slot || depsChanged(slot.deps, deps)) pendingEffects.push({ idx, fn, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
}));

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), accept: vi.fn(),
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
    subscribeRemoteStream: (_after: number, onEvent: (env: Record<string, unknown>) => void) => {
      streamSpy.onEvent = onEvent;
      return () => { if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null; };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import type { RemoteCommandRecord, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { reconcileRunnerInterventions } from '../src/state/agentHubDiff';
import {
  clearApprovalCommandAttempts,
  interventionKey,
  mergeGlobalPendingApprovals,
  rememberApprovalCommandAttempt,
  type GlobalRemoteApproval,
} from '../src/state/agentHubInterventions';
import { useAgentHubStore } from '../src/state/useAgentHubStore';
import { syncAndroidWork } from '../src/state/useAppNotifications';

function setupBrowserGlobals() {
  const ls = new Map<string, string>();
  const mockWin = {
    location: { href: 'https://osmat.example.test/', hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v); },
      removeItem: (k: string) => { ls.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    cancelAnimationFrame: vi.fn(),
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['ws-1'],
    workspaceLabels: { 'ws-1': 'Repo' },
    remoteFsSupported: true,
    candidates: [],
    hasFullDiscovery: true,
    pendingApprovals: [],
    pendingQuestions: [],
    ...overrides,
  };
}

const extractApprovals = (runner: RemoteRunnerInfo): Array<[string, GlobalRemoteApproval]> =>
  (runner.pendingApprovals ?? []).map((app) => [
    interventionKey(runner.id, app.hubSessionId, app.approvalId),
    { ...app, runnerId: runner.id },
  ]);

afterEach(() => {
  reactHarness.reset();
  clearApprovalCommandAttempts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  streamSpy.onEvent = null;
});

describe('[REPRO-4] /hello globalCursorRef freshness fence', () => {
  it('reconcileRunnerInterventions preserves live SSE entries when stale, fills missing entries, clears on non-stale or hostGeneration change', () => {
    const liveKey = interventionKey('pc', 'hub-1', 'ap-live');
    const missingKey = interventionKey('pc', 'hub-1', 'ap-missing');
    const liveApp: GlobalRemoteApproval = {
      runnerId: 'pc',
      hubSessionId: 'hub-1',
      approvalId: 'ap-live',
      hostGeneration: 'gen-1',
      turnId: 't2',
      toolName: 'Bash',
    };
    const prev: Record<string, GlobalRemoteApproval> = { [liveKey]: liveApp };

    // 1. Stale /hello with empty pendingApprovals preserves ap-live.
    const emptyFresh = makeRunner({ pendingApprovals: [] });
    const afterStaleEmpty = reconcileRunnerInterventions(
      prev,
      new Map([['pc', emptyFresh]]),
      extractApprovals,
      { stale: true, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(afterStaleEmpty).toBe(prev);
    expect(afterStaleEmpty[liveKey]?.approvalId).toBe('ap-live');

    // 2. Stale /hello with a missing approval fills it in without dropping or overwriting ap-live.
    const withMissing = makeRunner({
      pendingApprovals: [
        { hubSessionId: 'hub-1', approvalId: 'ap-missing', hostGeneration: 'gen-1', turnId: 't1', toolName: 'Read' },
      ],
    });
    const afterStaleFill = reconcileRunnerInterventions(
      prev,
      new Map([['pc', withMissing]]),
      extractApprovals,
      { stale: true, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterStaleFill).sort()).toEqual([liveKey, missingKey].sort());

    // 3. Stale /hello with changed hostGeneration clears old gen-1 entries while adopting new gen-2 entries.
    const restartedRunner = makeRunner({
      hostGeneration: 'gen-2',
      pendingApprovals: [
        { hubSessionId: 'hub-1', approvalId: 'ap-gen2', hostGeneration: 'gen-2', turnId: 't1', toolName: 'Edit' },
      ],
    });
    const afterGenChange = reconcileRunnerInterventions(
      prev,
      new Map([['pc', restartedRunner]]),
      extractApprovals,
      { stale: true, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterGenChange)).toEqual([interventionKey('pc', 'hub-1', 'ap-gen2')]);

    // 4. Non-stale /hello (cursor unchanged) authoritatively clears disappeared approvals.
    const afterFreshEmpty = reconcileRunnerInterventions(
      prev,
      new Map([['pc', emptyFresh]]),
      extractApprovals,
      { stale: false, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterFreshEmpty)).toEqual([]);
  });

  it('keeps live SSE approval ap-live in useAgentHubStore when an in-flight /hello resolves with pendingApprovals: [] after cursor advances, and clears when cursor did not advance', async () => {
    setupBrowserGlobals();
    let resolveHello!: (res: Response) => void;
    let helloCallCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/runners/pc/hello')) {
        helloCallCount += 1;
        return new Promise<Response>((resolve) => {
          resolveHello = resolve;
        });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Response.json({ binding: null, cursor: 10, events: [], commands: [] });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 10,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
            has_full_discovery: false,
          }],
          sessions: [{
            runner_id: 'pc',
            title: 'Live Session',
            agent: 'codex',
            binding: {
              hub_session_id: 'hub-1', workspace_path: 'ws-1', host_generation: 'gen-1',
              execution_state: 'awaiting_permission', control_connected: true, current_turn_id: 't1',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(helloCallCount).toBe(1);
      expect(streamSpy.onEvent).toBeTypeOf('function');
    });

    // While /hello #1 is in flight (helloStartCursor = 10), SSE advances cursor to 11 and pushes ap-live.
    streamSpy.onEvent?.({
      cursor: 11,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          approval: {
            approval_id: 'ap-live',
            hub_session_id: 'hub-1',
            host_generation: 'gen-1',
            turn_id: 't1',
            tool_name: 'Bash',
            command_preview: 'npm test',
          },
        },
      },
    });

    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-live']);
    });

    // Now stale /hello #1 returns pending_approvals: []. ap-live MUST remain visible.
    resolveHello(Response.json({
      ok: true,
      runner: {
        id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
        workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
        has_full_discovery: true, pending_approvals: [], pending_questions: [],
      },
    }));
    await new Promise((r) => setTimeout(r, 20));
    mounted.rerender();

    expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-live']);

    // Now trigger a fresh /hello #2 with forceHello when cursor does NOT advance -> empty list clears ap-live.
    void mounted.get().refreshSnapshot({ silent: true, forceHello: true });
    await vi.waitFor(() => {
      expect(helloCallCount).toBe(2);
    });
    resolveHello(Response.json({
      ok: true,
      runner: {
        id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
        workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
        has_full_discovery: true, pending_approvals: [], pending_questions: [],
      },
    }));

    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
    });
  });

  it('reconcileRunnerInterventions with helloStartCursor clears pre-existing entries while keeping newer SSE entries on the same runner', () => {
    const snapKey = interventionKey('pc', 'hub-1', 'ap-snap');
    const oldSseKey = interventionKey('pc', 'hub-1', 'ap-old-sse');
    const newSseKey = interventionKey('pc', 'hub-1', 'ap-new-sse');
    const prev: Record<string, GlobalRemoteApproval> = {
      [snapKey]: {
        runnerId: 'pc', hubSessionId: 'hub-1', approvalId: 'ap-snap',
        hostGeneration: 'gen-1', turnId: 't1', toolName: 'Read',
      },
      [oldSseKey]: {
        runnerId: 'pc', hubSessionId: 'hub-1', approvalId: 'ap-old-sse',
        hostGeneration: 'gen-1', turnId: 't1', toolName: 'Edit', sseCursor: 100,
      },
      [newSseKey]: {
        runnerId: 'pc', hubSessionId: 'hub-1', approvalId: 'ap-new-sse',
        hostGeneration: 'gen-1', turnId: 't2', toolName: 'Bash', sseCursor: 101,
      },
    };

    // 1. Stale /hello started at cursor 100 with empty list clears ap-snap and ap-old-sse, keeps ap-new-sse.
    const emptyFresh = makeRunner({ pendingApprovals: [] });
    const afterEmpty = reconcileRunnerInterventions(
      prev,
      new Map([['pc', emptyFresh]]),
      extractApprovals,
      { stale: true, helloStartCursor: 100, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterEmpty)).toEqual([newSseKey]);

    // 2. Entry still returned by /hello is refreshed without stale sseCursor.
    const stillPendingFresh = makeRunner({
      pendingApprovals: [
        { hubSessionId: 'hub-1', approvalId: 'ap-old-sse', hostGeneration: 'gen-1', turnId: 't1', toolName: 'Edit' },
      ],
    });
    const afterStillPending = reconcileRunnerInterventions(
      prev,
      new Map([['pc', stillPendingFresh]]),
      extractApprovals,
      { stale: true, helloStartCursor: 100, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterStillPending).sort()).toEqual([oldSseKey, newSseKey].sort());
    expect(afterStillPending[oldSseKey]?.sseCursor).toBeUndefined();
    expect(afterStillPending[newSseKey]?.sseCursor).toBe(101);

    // 3. Host generation change still clears even newer SSE entries from the old generation.
    const restarted = makeRunner({ hostGeneration: 'gen-2', pendingApprovals: [] });
    const afterRestart = reconcileRunnerInterventions(
      prev,
      new Map([['pc', restarted]]),
      extractApprovals,
      { stale: true, helloStartCursor: 100, prevGenById: new Map([['pc', 'gen-1']]) },
    );
    expect(Object.keys(afterRestart)).toEqual([]);
  });

  it('clears pre-existing approvals and questions on /hello during active SSE streaming while preserving newly arrived SSE interventions on the same runner', async () => {
    setupBrowserGlobals();
    let resolveHello!: (res: Response) => void;
    let helloCallCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/runners/pc/hello')) {
        helloCallCount += 1;
        return new Promise<Response>((resolve) => {
          resolveHello = resolve;
        });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Response.json({ binding: null, cursor: 100, events: [], commands: [] });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 100,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
            has_full_discovery: false,
          }],
          sessions: [{
            runner_id: 'pc',
            title: 'Streaming Session',
            agent: 'codex',
            binding: {
              hub_session_id: 'hub-1', workspace_path: 'ws-1', host_generation: 'gen-1',
              execution_state: 'running', control_connected: true, current_turn_id: 't1',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(helloCallCount).toBe(1);
      expect(streamSpy.onEvent).toBeTypeOf('function');
    });

    const helloResponse = (
      pendingApprovals: Array<Record<string, unknown>>,
      pendingQuestions: Array<Record<string, unknown>>,
    ) => Response.json({
      id: 'pc',
      online: true,
      hello: {
        device_name: 'PC',
        host_generation: 'gen-1',
        workspaces: ['ws-1'],
        workspace_labels: { 'ws-1': 'Repo' },
        discovery: { candidates: [] },
        pending_approvals: pendingApprovals,
        pending_questions: pendingQuestions,
      },
    });

    // /hello #1 hydrates pre-existing approval & question (no sseCursor).
    resolveHello(helloResponse(
      [{ approval_id: 'ap-hello', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', tool_name: 'Read' }],
      [{ question_id: 'q-hello', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', prompt: 'Pick one', options: [{ label: 'A', value: 'a' }] }],
    ));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-hello']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-hello']);
    });

    // Pre-existing SSE approval & question arrive at cursor 101 before /hello #2 starts.
    streamSpy.onEvent?.({
      cursor: 101,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          approval: {
            approval_id: 'ap-old-sse', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', tool_name: 'Edit',
          },
        },
      },
    });
    streamSpy.onEvent?.({
      cursor: 101,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          question: {
            question_id: 'q-old-sse', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1',
            prompt: 'Earlier question', options: [{ label: 'B', value: 'b' }],
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-hello', 'ap-old-sse']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-hello', 'q-old-sse']);
    });

    // Start recovery /hello #2 (helloStartCursor = 101).
    void mounted.get().refreshSnapshot({ silent: true, forceHello: true });
    await vi.waitFor(() => {
      expect(helloCallCount).toBe(2);
    });

    // While /hello #2 is in flight, unrelated streaming advances cursor to 102, and new interventions arrive at 103/104.
    streamSpy.onEvent?.({
      cursor: 102,
      runner_id: 'pc',
      payload: { type: 'event', event: { kind: 'agent_message_delta', hub_session_id: 'hub-1', delta: 'streaming...' } },
    });
    streamSpy.onEvent?.({
      cursor: 103,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'approval_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          approval: {
            approval_id: 'ap-new-sse', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1', tool_name: 'Bash',
          },
        },
      },
    });
    streamSpy.onEvent?.({
      cursor: 104,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'question_requested',
          binding: { hub_session_id: 'hub-1', runner_id: 'pc', host_generation: 'gen-1', current_turn_id: 't1' },
          question: {
            question_id: 'q-new-sse', hub_session_id: 'hub-1', host_generation: 'gen-1', turn_id: 't1',
            prompt: 'New question', options: [{ label: 'C', value: 'c' }],
          },
        },
      },
    });

    // /hello #2 returns empty lists: pre-existing entries clear, newly arrived SSE entries stay visible.
    resolveHello(helloResponse([], []));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['ap-new-sse']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-new-sse']);
    });

    // Recovery /hello #3 (helloStartCursor = 104) returns empty while unrelated streaming advances cursor to 105 -> clears ap-new-sse and q-new-sse.
    void mounted.get().refreshSnapshot({ silent: true, forceHello: true });
    await vi.waitFor(() => {
      expect(helloCallCount).toBe(3);
    });
    streamSpy.onEvent?.({
      cursor: 105,
      runner_id: 'pc',
      payload: { type: 'event', event: { kind: 'agent_message_delta', hub_session_id: 'hub-1', delta: 'more...' } },
    });
    resolveHello(helloResponse([], []));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
      expect(mounted.get().allPendingQuestions).toHaveLength(0);
    });
  });
});

describe('[REPRO-2] turn-less approval command fencing in mergeGlobalPendingApprovals & useAppNotifications', () => {
  it('blocks Turn 1 turn-less indeterminate and rejected commands from polluting Turn 2 decision and keeps actionableApproval non-null', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');
    const turn2Approval: GlobalRemoteApproval = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't2',
      toolName: 'Bash',
      commandPreview: 'rm -rf dist',
      canApprove: true,
      canDecline: true,
    };

    const turn1IndeterminateCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t1-indet',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'indeterminate' },
    };
    const turn1RejectedCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t1-rej',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: false },
      },
      receipt: { status: 'rejected', code: 'command_rejected' },
    };

    const afterIndet = mergeGlobalPendingApprovals(
      { [mapKey]: turn2Approval },
      target,
      [turn2Approval],
      new Map(),
      [turn1IndeterminateCmd],
    );
    expect(afterIndet).toHaveLength(1);
    expect(afterIndet[0]?.decision).toBeUndefined();

    const afterRej = mergeGlobalPendingApprovals(
      { [mapKey]: turn2Approval },
      target,
      [turn2Approval],
      new Map(),
      [turn1RejectedCmd],
    );
    expect(afterRej).toHaveLength(1);
    expect(afterRej[0]?.decision).toBeUndefined();

    // Verify useAppNotifications.ts:L119 (`actionableApproval`) stays non-null for Turn 2.
    const sent: Array<Record<string, unknown>> = [];
    const session: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      title: 'Turn 2 Session',
      agent: 'codex',
      workspacePath: '/ws',
      executionState: 'awaiting_permission',
      controlConnected: true,
      hostGeneration: 'g1',
      currentTurnId: 't2',
      online: true,
    };
    syncAndroidWork(
      {
        configured: true,
        fromCache: false,
        activeSession: session,
        sessions: [session],
        runners: [makeRunner({ id: 'r1', hostGeneration: 'g1' })],
        allPendingApprovals: afterIndet,
        allPendingQuestions: [],
        activeItems: [],
        activePlanSteps: [],
      },
      new Map(),
      (payload) => { sent.push(JSON.parse(payload) as Record<string, unknown>); },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.approval).toMatchObject({ id: 'ap-1', turnId: 't2', generation: 'g1' });
  });

  it('still reflects pending and failed decisions for current-turn commands confirmed via attempt memory or explicit turn_id', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');
    const turn2Approval: GlobalRemoteApproval = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't2',
      toolName: 'Bash',
    };

    // 1. Confirmed via lookupApprovalCommandAttempt (local attempt memory) -> indeterminate shows pending.
    rememberApprovalCommandAttempt('cmd-t2-indet', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't2',
    });
    const indetCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t2-indet',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'indeterminate' },
    };
    const mergedIndet = mergeGlobalPendingApprovals(
      { [mapKey]: turn2Approval },
      target,
      [turn2Approval],
      new Map(),
      [indetCmd],
    );
    expect(mergedIndet[0]?.decision).toEqual({ approved: true, status: 'pending', clientCmdId: 'cmd-t2-indet' });

    // 2. Confirmed via explicit turn_id on receipt -> rejected shows failed.
    const rejCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t2-rej',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: false },
      },
      receipt: { status: 'rejected', code: 'command_rejected', result: { turn: { id: 't2' } } },
    };
    const mergedRej = mergeGlobalPendingApprovals(
      { [mapKey]: turn2Approval },
      target,
      [turn2Approval],
      new Map(),
      [rejCmd],
    );
    expect(mergedRej[0]?.decision).toEqual({ approved: false, status: 'failed', clientCmdId: 'cmd-t2-rej' });
  });
});
