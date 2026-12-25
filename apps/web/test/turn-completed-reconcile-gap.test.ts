/**
 * Behavioral regression tests for propagating `reconcileGap` on active-session
 * `turn/completed` SSE batches in `useAgentHubStore`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot {
  deps?: unknown[];
  cleanup?: Cleanup;
}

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
  let idCounter = 0;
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
      for (const slot of effects) {
        if (slot?.cleanup) slot.cleanup();
      }
      states = [];
      refs = [];
      memos = [];
      effects = [];
      pendingEffects = [];
      idCounter = 0;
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
    useId(): string {
      return `:r${idCounter++}:`;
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

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(),
  clear: vi.fn(),
  update: vi.fn(),
  warm: vi.fn(),
  accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
  onStatus: null as ((state: 'connected' | 'disconnected') => void) | null,
  onFrames: null as ((frames: ReadonlyArray<{ event: string; id: string; data: string }>) => void) | null,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: reactHarness.useId.bind(reactHarness),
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
  return {
    ...actual,
    createRemotePreloader: () => preloaderSpy,
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _after: number,
      onEvent: (env: Record<string, unknown>) => void,
      onStatus?: (state: 'connected' | 'disconnected') => void,
      _onResync?: () => void,
      _onBindingUpdates?: unknown,
      _onReadyRunners?: unknown,
      onFrames?: (frames: ReadonlyArray<{ event: string; id: string; data: string }>) => void,
    ) => {
      streamSpy.onEvent = onEvent;
      streamSpy.onStatus = onStatus ?? null;
      streamSpy.onFrames = onFrames ?? null;
      return () => {
        if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null;
        if (streamSpy.onStatus === onStatus) streamSpy.onStatus = null;
        if (streamSpy.onFrames === onFrames) streamSpy.onFrames = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

function setupBrowserGlobals() {
  const bag = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  const listeners = new Map<string, Set<EventListener>>();
  const mockWin = {
    localStorage: storage,
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
      search: '',
      hash: '',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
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
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('requestAnimationFrame', mockWin.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', mockWin.cancelAnimationFrame);
}

function makeSnapshotEvent(runnerId: string, hubSessionId: string, cursor: number, tailText: string, turnId: string) {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            items: [
              { kind: 'message', role: 'user', id: 'u-0', turn_id: 'turn-0', text: 'Initial prompt' },
              { kind: 'message', role: 'assistant', id: `a-${turnId}`, turn_id: turnId, text: tailText, phase: 'final_answer' },
            ],
          },
        },
      },
    },
  };
}

function makeSnapshotUpdatedAndTurnCompletedBatch(runnerId: string, hubSessionId: string, turnId: string, turnCursor = 100) {
  return [
    {
      event: 'remote',
      id: '0',
      data: JSON.stringify({
        cursor: 0,
        runner_id: runnerId,
        payload: {
          type: 'event',
          event: {
            kind: 'history/snapshot_updated',
            hub_session_id: hubSessionId,
          },
        },
      }),
    },
    {
      event: 'remote',
      id: String(turnCursor),
      data: JSON.stringify({
        cursor: turnCursor,
        runner_id: runnerId,
        payload: {
          type: 'event',
          event: {
            kind: 'turn/completed',
            hub_session_id: hubSessionId,
            raw: { params: { turn: { id: turnId, status: 'completed' } } },
          },
        },
      }),
    },
  ];
}

async function flushMicrotasksAndRaf() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(16);
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('useAgentHubStore turn/completed reconcileGap propagation', () => {
  afterEach(() => {
    reactHarness.reset();
    clearCachedRemoteSessionEvents();
    preloaderSpy.resync.mockReset();
    preloaderSpy.clear.mockReset();
    preloaderSpy.update.mockReset();
    preloaderSpy.warm.mockReset();
    preloaderSpy.accept.mockReset();
    preloaderSpy.waitInFlight.mockReset();
    preloaderSpy.waitInFlight.mockResolvedValue(false);
    streamSpy.onEvent = null;
    streamSpy.onStatus = null;
    streamSpy.onFrames = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fetches /v3/remote/events and recovers missing tail replies across N=50 turn/completed + snapshot_updated(cursor 0) batches without duplicate polling loops', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const runnerId = 'desk-1';
    const hubSessionId = 'hub-1';
    let currentTailText = 'Initial reply';
    let currentTurnId = 'turn-0';
    let currentEventCursor = 100;
    let eventsFetchCount = 0;
    let detailFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions/') && !url.includes('/events')) {
        detailFetchCount += 1;
        return Response.json({
          provider: 'codex',
          cursor: 100,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: 100, approvals: null },
          binding: {
            hub_session_id: hubSessionId,
            provider_session_id: 'native-hub-1',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
            workspace_path: '/ws/demo',
            host_generation: 'gen-1',
          },
        });
      }
      if (url.includes('/v3/remote/events')) {
        eventsFetchCount += 1;
        return Response.json({
          events: [makeSnapshotEvent(runnerId, hubSessionId, currentEventCursor, currentTailText, currentTurnId)],
          cursor: currentEventCursor,
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          ok: true,
          cursor: 100,
          runners: [{
            id: runnerId,
            online: true,
            host_generation: 'gen-1',
            universal_preview: true,
            has_full_discovery: true,
            workspaces: ['/ws/demo'],
            models: [{ id: 'gpt-5', label: 'GPT-5' }],
          }],
          sessions: [{
            runner_id: runnerId,
            hub_session_id: hubSessionId,
            provider_session_id: 'native-hub-1',
            agent: 'codex',
            online: true,
            control_connected: true,
            host_generation: 'gen-1',
            workspace_path: '/ws/demo',
            execution_state: 'idle',
            current_turn_id: null,
            last_activity_at_ms: 1000,
            title: 'Demo session',
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    await flushMicrotasksAndRaf();
    streamSpy.onStatus?.('connected');
    mounted.get().selectRemoteSession(runnerId, hubSessionId);
    await flushMicrotasksAndRaf();

    expect(mounted.get().activeItems.some(item => item.text === 'Initial reply')).toBe(true);
    expect(streamSpy.onFrames).not.toBeNull();

    let droppedTails = 0;
    const trials = 50;
    for (let trial = 1; trial <= trials; trial += 1) {
      const expectedText = `Recovered tail reply #${trial}`;
      const turnId = `turn-${trial}`;
      currentTailText = expectedText;
      currentTurnId = turnId;
      currentEventCursor = 100 + trial;
      const eventsBefore = eventsFetchCount;
      const detailsBefore = detailFetchCount;

      streamSpy.onFrames?.(makeSnapshotUpdatedAndTurnCompletedBatch(runnerId, hubSessionId, turnId, 100));
      await flushMicrotasksAndRaf();

      const eventsDelta = eventsFetchCount - eventsBefore;
      const detailsDelta = detailFetchCount - detailsBefore;
      expect(eventsDelta).toBe(1);
      expect(detailsDelta).toBe(1);

      const recovered = mounted.get().activeItems.some(item => item.text === expectedText);
      if (!recovered) droppedTails += 1;
    }

    expect(droppedTails).toBe(0);

    // Advance timers well past the 120ms reconcile debounce to ensure no duplicate polling loop fires
    const eventsAfterTrials = eventsFetchCount;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(eventsFetchCount).toBe(eventsAfterTrials);
  });

  it('handles local-direct + gatewayHistory sessions on turn/completed: recovers gateway gap when fresh and keeps local fast-path when stale without looping', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const runnerId = 'local-desk';
    const hubSessionId = 'hub-local';
    let localSnapshotText = 'Local fast-path reply';
    let gatewayTailText = 'Initial gateway reply';
    let currentTurnId = 'turn-0';
    let gatewayEventCursor = 100;
    let localSnapshotCalls = 0;
    let gatewayEventsCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions/') && !url.includes('/events')) {
        return Response.json({
          provider: 'codex',
          cursor: 100,
          replay_epoch: 'epoch-local',
          commands: [],
          resume: { transcript: 100, approvals: null },
          binding: {
            hub_session_id: hubSessionId,
            provider_session_id: 'native-local-1',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
            workspace_path: '/ws/local',
            host_generation: 'gen-1',
          },
        });
      }
      if (url.includes('/v3/remote/events') && url.includes('osmat_snapshot=1')) {
        localSnapshotCalls += 1;
        return Response.json({
          local_direct: true,
          events: [makeSnapshotEvent(runnerId, hubSessionId, 0, localSnapshotText, currentTurnId)],
        });
      }
      if (url.includes('/v3/remote/events')) {
        gatewayEventsCalls += 1;
        return Response.json({
          events: [makeSnapshotEvent(runnerId, hubSessionId, gatewayEventCursor, gatewayTailText, currentTurnId)],
          cursor: gatewayEventCursor,
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          ok: true,
          cursor: 100,
          runners: [{
            id: runnerId,
            online: true,
            local_direct: true,
            host_generation: 'gen-1',
            universal_preview: true,
            has_full_discovery: true,
            workspaces: ['/ws/local'],
            models: [{ id: 'gpt-5', label: 'GPT-5' }],
          }],
          sessions: [{
            runner_id: runnerId,
            hub_session_id: hubSessionId,
            provider_session_id: 'native-local-1',
            agent: 'codex',
            online: true,
            control_connected: true,
            gateway_history: true,
            host_generation: 'gen-1',
            workspace_path: '/ws/local',
            execution_state: 'idle',
            current_turn_id: null,
            last_activity_at_ms: 1000,
            title: 'Local session',
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    await flushMicrotasksAndRaf();
    streamSpy.onStatus?.('connected');
    mounted.get().selectRemoteSession(runnerId, hubSessionId);
    await flushMicrotasksAndRaf();

    // Cold open uses local fast-path then reconciles once with gateway
    expect(localSnapshotCalls).toBe(1);
    expect(gatewayEventsCalls).toBe(1);

    // Case 1: Fresh cached gateway history (< 15s) -> skips local bounce, uses /v3/remote/events to recover gap
    gatewayTailText = 'Gateway gap recovered while fresh';
    currentTurnId = 'turn-fresh';
    gatewayEventCursor = 101;
    const localBeforeFresh = localSnapshotCalls;
    const gatewayBeforeFresh = gatewayEventsCalls;
    streamSpy.onFrames?.(makeSnapshotUpdatedAndTurnCompletedBatch(runnerId, hubSessionId, 'turn-fresh', 100));
    await flushMicrotasksAndRaf();

    expect(localSnapshotCalls - localBeforeFresh).toBe(0);
    expect(gatewayEventsCalls - gatewayBeforeFresh).toBe(1);
    expect(mounted.get().activeItems.some(item => item.text === 'Gateway gap recovered while fresh')).toBe(true);

    // Case 2: Stale cached gateway history (> 15s) -> still uses local fast-path first, then single gateway reconcile
    await vi.advanceTimersByTimeAsync(16_000);
    localSnapshotText = 'Fresh local direct answer';
    gatewayTailText = 'Fresh local direct answer';
    currentTurnId = 'turn-stale';
    gatewayEventCursor = 102;
    const localBeforeStale = localSnapshotCalls;
    const gatewayBeforeStale = gatewayEventsCalls;
    streamSpy.onFrames?.(makeSnapshotUpdatedAndTurnCompletedBatch(runnerId, hubSessionId, 'turn-stale', 100));
    await flushMicrotasksAndRaf();

    expect(localSnapshotCalls - localBeforeStale).toBe(1);
    expect(gatewayEventsCalls - gatewayBeforeStale).toBe(1);
    expect(mounted.get().activeItems.some(item => item.text === 'Fresh local direct answer')).toBe(true);

    // Confirm no duplicate polling loop after timers advance
    const totalLocal = localSnapshotCalls;
    const totalGateway = gatewayEventsCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(localSnapshotCalls).toBe(totalLocal);
    expect(gatewayEventsCalls).toBe(totalGateway);
  });

  it('ignores turn/completed + snapshot_updated batches for non-active sessions', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const runnerId = 'desk-1';
    let eventsFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions/') && !url.includes('/events')) {
        return Response.json({
          provider: 'codex',
          cursor: 100,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: 100, approvals: null },
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: 'native-hub-1',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
            workspace_path: '/ws/demo',
            host_generation: 'gen-1',
          },
        });
      }
      if (url.includes('/v3/remote/events')) {
        eventsFetchCount += 1;
        return Response.json({
          events: [makeSnapshotEvent(runnerId, 'hub-1', 100, 'Active reply', 'turn-0')],
          cursor: 100,
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          ok: true,
          cursor: 100,
          runners: [{
            id: runnerId,
            online: true,
            host_generation: 'gen-1',
            universal_preview: true,
            has_full_discovery: true,
            workspaces: ['/ws/demo'],
            models: [{ id: 'gpt-5', label: 'GPT-5' }],
          }],
          sessions: [{
            runner_id: runnerId,
            hub_session_id: 'hub-1',
            provider_session_id: 'native-hub-1',
            agent: 'codex',
            online: true,
            control_connected: true,
            host_generation: 'gen-1',
            workspace_path: '/ws/demo',
            execution_state: 'idle',
            current_turn_id: null,
            last_activity_at_ms: 1000,
            title: 'Active session',
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    await flushMicrotasksAndRaf();
    streamSpy.onStatus?.('connected');
    mounted.get().selectRemoteSession(runnerId, 'hub-1');
    await flushMicrotasksAndRaf();

    const before = eventsFetchCount;
    streamSpy.onFrames?.(makeSnapshotUpdatedAndTurnCompletedBatch(runnerId, 'hub-other', 'turn-other', 100));
    await flushMicrotasksAndRaf();
    await vi.advanceTimersByTimeAsync(500);

    expect(eventsFetchCount).toBe(before);
  });
});
