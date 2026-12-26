/**
 * End-to-end behavioral regression tests for synchronous `frameBatcher.flush()`
 * before `refreshActiveHistory` on SSE `turn/completed` in `useAgentHubStore`:
 * - HTTP reconcile path: lagging snapshot arriving before rAF must not drop `item/completed`.
 * - Local-direct (`preferLocal: true`) path: lagging local snapshot arriving before rAF must not drop `item/completed`.
 * - High-frequency token deltas (`item/agentMessage/delta`) stay rAF-batched.
 * - Edge cases: `turn/completed` without `item/completed`, target switch isolation,
 *   2 foreground/background toggles + SSE fault replay, and clean subscription disposal.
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
  let mountGen = 0;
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
  const scheduleRender = (gen: number) => {
    if (gen !== mountGen || renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => { if (gen === mountGen && renderScheduled) render(); });
  };
  return {
    reset() {
      mountGen += 1;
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
      const gen = mountGen;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        if (gen !== mountGen) return;
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender(gen);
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
      const gen = mountGen;
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender(gen)), [subscribe]);
      return snap;
    },
  };
});

interface StreamFrameLike { event: string; id: string; data: string; }

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
  onStatus: null as ((state: 'connected' | 'disconnected') => void) | null,
  onResync: null as (() => void) | null,
  onFrames: null as ((frames: readonly StreamFrameLike[]) => void) | null,
  activeSubscriptions: 0,
  totalSubscriptions: 0,
  reviveCount: 0,
  reset() {
    this.onEvent = null;
    this.onStatus = null;
    this.onResync = null;
    this.onFrames = null;
    this.activeSubscriptions = 0;
    this.totalSubscriptions = 0;
    this.reviveCount = 0;
  },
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

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _after: number,
      onEvent: (env: Record<string, unknown>) => void,
      onStatus?: (state: 'connected' | 'disconnected') => void,
      onResync?: () => void,
      _onBindingUpdates?: unknown,
      _onReadyRunners?: unknown,
      onFrames?: (frames: readonly StreamFrameLike[]) => void,
    ) => {
      streamSpy.activeSubscriptions += 1;
      streamSpy.totalSubscriptions += 1;
      streamSpy.onEvent = onEvent;
      streamSpy.onStatus = onStatus ?? null;
      streamSpy.onResync = onResync ?? null;
      streamSpy.onFrames = onFrames ?? null;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        streamSpy.activeSubscriptions -= 1;
        if (streamSpy.onFrames === onFrames) streamSpy.onFrames = null;
        if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null;
        if (streamSpy.onStatus === onStatus) streamSpy.onStatus = null;
        if (streamSpy.onResync === onResync) streamSpy.onResync = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => {
      streamSpy.reviveCount += 1;
      return true;
    }),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';
import { clearCachedRemoteSessionEvents, getCachedRemoteSessionEvents } from '../src/state/agentHubPreload';

function setupDeferredRafGlobals() {
  const ls = new Map<string, string>();
  let nextRafId = 1;
  const rafCallbacks = new Map<number, FrameRequestCallback>();
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  let hidden = false;

  const requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafCallbacks.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = (id: number) => {
    rafCallbacks.delete(id);
  };
  const flushRaf = () => {
    const pending = Array.from(rafCallbacks.entries());
    rafCallbacks.clear();
    for (const [, cb] of pending) cb(performance.now());
  };

  const mockDoc = {
    get hidden() { return hidden; },
    get visibilityState() { return hidden ? 'hidden' : 'visible'; },
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const mockWin = {
    location: { href: 'https://osmat.example.test/', hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v); },
      removeItem: (k: string) => { ls.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame,
    cancelAnimationFrame,
  };

  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', mockDoc);

  return {
    flushRaf,
    pendingRafCount: () => rafCallbacks.size,
    visibilityListenerCount: () => docListeners.get('visibilitychange')?.size ?? 0,
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) fn();
    },
  };
}

function makeSnapshotEvent(cursor: number, hubSessionId: string, items: Array<Record<string, unknown>>) {
  return {
    cursor,
    runner_id: 'pc',
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hubSessionId,
        raw: { params: { items } },
      },
    },
  };
}

function makeSseFrame(cursor: number, hubSessionId: string, kind: string, params: Record<string, unknown>): StreamFrameLike {
  return {
    event: 'remote',
    id: String(cursor),
    data: JSON.stringify({
      runner_id: 'pc',
      cursor,
      payload: {
        type: 'event',
        event: { kind, hub_session_id: hubSessionId, raw: { params } },
      },
    }),
  };
}

const TURN_1_ITEMS = [
  { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'First question' },
  { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'First answer', phase: 'final_answer' },
];

async function settleMicrotasks(ticks = 16) {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

describe('useAgentHubStore synchronous SSE flush before turn/completed history refresh', () => {
  afterEach(() => {
    reactHarness.reset();
    clearCachedRemoteSessionEvents();
    streamSpy.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('HTTP reconcile path: preserves item/completed when a lagging HTTP snapshot resolves before rAF', async () => {
    const env = setupDeferredRafGlobals();
    let historyReadPhase: 'initial' | 'lagging' | 'confirmed' = 'initial';
    let eventsFetchCount = 0;
    const finalText = 'Turn 2 HTTP final answer';

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        eventsFetchCount += 1;
        if (historyReadPhase === 'initial') {
          return Response.json({ events: [makeSnapshotEvent(10, 'hub-1', TURN_1_ITEMS)] });
        }
        if (historyReadPhase === 'lagging') {
          // Lagging snapshot with higher cursor (15 > 11/12) that still only has Turn 1
          return Response.json({ events: [makeSnapshotEvent(15, 'hub-1', TURN_1_ITEMS)] });
        }
        return Response.json({
          events: [makeSnapshotEvent(16, 'hub-1', [
            ...TURN_1_ITEMS,
            { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: finalText, phase: 'final_answer' },
          ])],
        });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        const cursor = historyReadPhase === 'initial' ? 10 : historyReadPhase === 'lagging' ? 15 : 16;
        return Response.json({
          provider: 'codex',
          cursor,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: cursor, approvals: null },
          binding: {
            hub_session_id: 'hub-1', provider_session_id: 'native-hub-1', workspace_path: 'ws-1',
            host_generation: 'gen-1', execution_state: 'idle', control_connected: true, current_turn_id: null,
          },
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 10,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
          }],
          sessions: [{
            runner_id: 'pc', title: 'HTTP Reconcile Session', agent: 'codex', gateway_history: true,
            binding: {
              hub_session_id: 'hub-1', provider_session_id: 'native-hub-1', workspace_path: 'ws-1',
              host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't2',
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

    await settleMicrotasks(24);
    mounted.rerender();
    expect(mounted.get().activeItems.some((item) => item.text === 'First answer')).toBe(true);
    expect(streamSpy.onFrames).toBeTypeOf('function');
    streamSpy.onStatus?.('connected');
    await settleMicrotasks();

    const eventsBeforeTurnComplete = eventsFetchCount;
    historyReadPhase = 'lagging';

    // Deliver item/completed + turn/completed in the same SSE batch while rAF has NOT fired yet
    streamSpy.onFrames?.([
      makeSseFrame(11, 'hub-1', 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'a2', text: finalText, phase: 'final_answer' },
      }),
      makeSseFrame(12, 'hub-1', 'turn/completed', { turnId: 't2', status: 'completed' }),
    ]);

    // Let the lagging HTTP refresh fully resolve BEFORE rAF fires
    await settleMicrotasks(24);
    expect(eventsFetchCount).toBeGreaterThan(eventsBeforeTurnComplete);
    mounted.rerender();

    // Now fire any remaining rAF callbacks
    env.flushRaf();
    await settleMicrotasks();
    mounted.rerender();

    expect(mounted.get().activeItems.filter((item) => item.text === finalText)).toHaveLength(1);
    expect(getCachedRemoteSessionEvents('pc', 'hub-1')?.cursorMeta.cursor).toBe(10);

    // Confirming HTTP snapshot at cursor 16 reconciles cleanly with monotonic cursor and zero duplicates
    historyReadPhase = 'confirmed';
    await mounted.get().refreshActiveHistory(false, { background: true });
    await settleMicrotasks(24);
    mounted.rerender();

    expect(mounted.get().activeItems.filter((item) => item.text === finalText)).toHaveLength(1);
    expect(getCachedRemoteSessionEvents('pc', 'hub-1')?.cursorMeta.cursor).toBe(16);
  });

  it('local-direct (preferLocal: true) path: preserves item/completed when a fast lagging local snapshot resolves before rAF', async () => {
    const env = setupDeferredRafGlobals();
    let localPhase: 'initial' | 'lagging' | 'confirmed' = 'initial';
    let localSnapshotFetchCount = 0;
    const finalText = 'Turn 2 local-direct final answer';

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events') && url.includes('osmat_snapshot=1')) {
        localSnapshotFetchCount += 1;
        if (localPhase === 'initial' || localPhase === 'lagging') {
          return Response.json({
            local_direct: true,
            events: [makeSnapshotEvent(900, 'hub-local', TURN_1_ITEMS)],
          });
        }
        return Response.json({
          local_direct: true,
          events: [makeSnapshotEvent(910, 'hub-local', [
            ...TURN_1_ITEMS,
            { kind: 'message', role: 'assistant', id: 'a2-local', turn_id: 't2', text: finalText, phase: 'final_answer' },
          ])],
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 20,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, local_direct: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
          }],
          sessions: [{
            runner_id: 'pc', title: 'Local Direct Session', agent: 'codex', gateway_history: false,
            binding: {
              hub_session_id: 'hub-local', provider_session_id: 'native-hub-local', workspace_path: 'ws-1',
              host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't2',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: null,
      onToast: vi.fn(),
    }));

    await settleMicrotasks(24);
    mounted.rerender();
    expect(mounted.get().runners[0]?.localDirect).toBe(true);
    mounted.get().selectRemoteSession('pc', 'hub-local');
    await settleMicrotasks(24);
    mounted.rerender();
    expect(mounted.get().activeItems.some((item) => item.text === 'First answer')).toBe(true);
    expect(localSnapshotFetchCount).toBeGreaterThan(0);
    expect(streamSpy.onFrames).toBeTypeOf('function');
    streamSpy.onStatus?.('connected');
    await settleMicrotasks();

    const fetchesBefore = localSnapshotFetchCount;
    localPhase = 'lagging';

    streamSpy.onFrames?.([
      makeSseFrame(21, 'hub-local', 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'a2-local', text: finalText, phase: 'final_answer' },
      }),
      makeSseFrame(22, 'hub-local', 'turn/completed', { turnId: 't2', status: 'completed' }),
    ]);

    // Let lagging local snapshot resolve BEFORE rAF fires
    await settleMicrotasks(24);
    expect(localSnapshotFetchCount).toBeGreaterThan(fetchesBefore);
    mounted.rerender();

    // Even BEFORE flushRaf, finalText must already be committed (no stale-snapshot flash)
    expect(mounted.get().activeItems.filter((item) => item.text === finalText)).toHaveLength(1);

    env.flushRaf();
    await settleMicrotasks();
    mounted.rerender();

    expect(mounted.get().activeItems.filter((item) => item.text === finalText)).toHaveLength(1);

    // Confirming local snapshot reconciles without duplicating the final message
    localPhase = 'confirmed';
    await mounted.get().refreshActiveHistory(false, { background: true, preferLocal: true });
    await settleMicrotasks(24);
    mounted.rerender();

    expect(mounted.get().activeItems.filter((item) => item.text === finalText)).toHaveLength(1);
  });

  it('keeps token deltas rAF-batched, handles turn/completed without item/completed, and cleans up across foreground/background toggles and fault replay', async () => {
    const env = setupDeferredRafGlobals();
    let nowMs = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    let historyFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        historyFetchCount += 1;
        return Response.json({ events: [makeSnapshotEvent(30, 'hub-1', TURN_1_ITEMS)] });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Response.json({
          provider: 'codex', cursor: 30, replay_epoch: 'epoch-1', commands: [],
          resume: { transcript: 30, approvals: null },
          binding: {
            hub_session_id: 'hub-1', provider_session_id: 'native-hub-1', workspace_path: 'ws-1',
            host_generation: 'gen-1', execution_state: 'idle', control_connected: true, current_turn_id: null,
          },
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true, cursor: 30,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
          }],
          sessions: [{
            runner_id: 'pc', title: 'Session 1', agent: 'codex', gateway_history: true,
            binding: {
              hub_session_id: 'hub-1', provider_session_id: 'native-hub-1', workspace_path: 'ws-1',
              host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't2',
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

    await settleMicrotasks(24);
    mounted.rerender();
    expect(mounted.get().activeItems.some((item) => item.text === 'First answer')).toBe(true);
    expect(streamSpy.onFrames).toBeTypeOf('function');
    streamSpy.onStatus?.('connected');
    await settleMicrotasks();

    // 1. Token deltas stay rAF-batched (not synchronously flushed)
    streamSpy.onFrames?.([
      makeSseFrame(31, 'hub-1', 'item/agentMessage/delta', {
        turnId: 't2', itemId: 'a2-delta', delta: 'Streaming token',
      }),
    ]);
    mounted.rerender();
    expect(env.pendingRafCount()).toBeGreaterThan(0);
    expect(mounted.get().activeItems.some((item) => item.text.includes('Streaming token'))).toBe(false);

    env.flushRaf();
    await settleMicrotasks();
    mounted.rerender();
    expect(mounted.get().activeItems.some((item) => item.text.includes('Streaming token'))).toBe(true);

    // 2. turn/completed without preceding item/completed is a safe flush + refresh
    const fetchesBeforeSoloTurn = historyFetchCount;
    streamSpy.onFrames?.([
      makeSseFrame(32, 'hub-1', 'turn/completed', { turnId: 't2', status: 'completed' }),
    ]);
    await settleMicrotasks(24);
    expect(historyFetchCount).toBeGreaterThan(fetchesBeforeSoloTurn);
    expect(mounted.get().activeItems.filter((item) => item.text.includes('Streaming token'))).toHaveLength(1);

    // 2b. Target switch isolation: queued frames for hub-1 do not bleed into hub-2 on hub-2 turn/completed
    streamSpy.onFrames?.([
      makeSseFrame(33, 'hub-1', 'item/agentMessage/delta', {
        turnId: 't3', itemId: 'a3-hub1', delta: 'Hub-1 queued delta',
      }),
    ]);
    mounted.get().selectRemoteSession('pc', 'hub-2');
    await settleMicrotasks(24);
    mounted.rerender();
    streamSpy.onFrames?.([
      makeSseFrame(34, 'hub-2', 'item/completed', {
        turnId: 't1-b',
        item: { type: 'agentMessage', id: 'a1-hub2', text: 'Hub-2 final answer', phase: 'final_answer' },
      }),
      makeSseFrame(35, 'hub-2', 'turn/completed', { turnId: 't1-b', status: 'completed' }),
    ]);
    await settleMicrotasks(24);
    env.flushRaf();
    await settleMicrotasks();
    mounted.rerender();
    expect(mounted.get().activeItems.some((item) => item.text === 'Hub-2 final answer')).toBe(true);
    expect(mounted.get().activeItems.some((item) => item.text.includes('Hub-1 queued delta'))).toBe(false);

    // 3. Two foreground/background toggles (past 1s wake cooldown) + SSE fault replay
    const capturedOnFrames = streamSpy.onFrames;
    const revivesBefore = streamSpy.reviveCount;
    env.setHidden(true);
    nowMs += 4_000;
    env.setHidden(false);
    env.setHidden(true);
    nowMs += 4_000;
    env.setHidden(false);
    streamSpy.onResync?.();
    await settleMicrotasks(24);
    expect(streamSpy.reviveCount).toBe(revivesBefore + 2);
    expect(streamSpy.activeSubscriptions).toBe(1);

    // 4. Disposal cleans up subscriptions and wake listeners; late frames after dispose are safe no-ops
    mounted.unmount();
    expect(streamSpy.activeSubscriptions).toBe(0);
    expect(env.visibilityListenerCount()).toBe(0);
    expect(() => capturedOnFrames?.([
      makeSseFrame(33, 'hub-1', 'turn/completed', { turnId: 't2', status: 'completed' }),
    ])).not.toThrow();
  });

  it('passes 50/50 deterministic trials on both HTTP and local-direct paths with zero drops or duplicates', async () => {
    for (const mode of ['http', 'local'] as const) {
      let dropped = 0;
      let duplicated = 0;
      for (let trial = 0; trial < 50; trial += 1) {
        const env = setupDeferredRafGlobals();
        let phase: 'initial' | 'lagging' = 'initial';
        let eventsCalls = 0;
        const hubId = `hub-${mode}-${trial}`;
        const finalText = `Final answer ${mode} #${trial}`;

        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (mode === 'local' && url.includes('/v3/remote/events') && url.includes('osmat_snapshot=1')) {
            eventsCalls += 1;
            return Response.json({ local_direct: true, events: [makeSnapshotEvent(900, hubId, TURN_1_ITEMS)] });
          }
          if (mode === 'http' && url.includes('/v3/remote/events')) {
            eventsCalls += 1;
            const cursor = phase === 'initial' ? 10 : 15;
            return Response.json({ events: [makeSnapshotEvent(cursor, hubId, TURN_1_ITEMS)] });
          }
          if (mode === 'http' && url.includes(`/v3/remote/sessions/pc/${hubId}`)) {
            const cursor = phase === 'initial' ? 10 : 15;
            return Response.json({
              provider: 'codex', cursor, replay_epoch: 'epoch-1', commands: [],
              resume: { transcript: cursor, approvals: null },
              binding: {
                hub_session_id: hubId, provider_session_id: `native-${hubId}`, workspace_path: 'ws-1',
                host_generation: 'gen-1', execution_state: 'idle', control_connected: true, current_turn_id: null,
              },
            });
          }
          if (url.includes('/v3/remote/sessions')) {
            return Response.json({
              configured: true, cursor: 10,
              runners: [{
                id: 'pc', device_name: 'PC', online: true, local_direct: mode === 'local', host_generation: 'gen-1',
                workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
              }],
              sessions: [{
                runner_id: 'pc', title: hubId, agent: 'codex', gateway_history: mode === 'http',
                binding: {
                  hub_session_id: hubId, provider_session_id: `native-${hubId}`, workspace_path: 'ws-1',
                  host_generation: 'gen-1', execution_state: 'running', control_connected: true, current_turn_id: 't2',
                },
              }],
            });
          }
          return Response.json({ ok: true });
        }));

        const mounted = reactHarness.mount(() => useAgentHubStore({
          agentHubBaseUrl: 'https://hub.example.test',
          hasAgentHubAuth: true,
          initialTarget: mode === 'local' ? null : { runnerId: 'pc', hubSessionId: hubId },
          onToast: vi.fn(),
        }));

        await settleMicrotasks(24);
        mounted.rerender();
        if (mode === 'local') {
          mounted.get().selectRemoteSession('pc', hubId);
          await settleMicrotasks(24);
          mounted.rerender();
        }
        streamSpy.onStatus?.('connected');
        await settleMicrotasks();

        const beforeCalls = eventsCalls;
        phase = 'lagging';
        streamSpy.onFrames?.([
          makeSseFrame(11, hubId, 'item/completed', {
            turnId: 't2',
            item: { type: 'agentMessage', id: `a2-${trial}`, text: finalText, phase: 'final_answer' },
          }),
          makeSseFrame(12, hubId, 'turn/completed', { turnId: 't2', status: 'completed' }),
        ]);

        // Let lagging snapshot fully resolve BEFORE rAF fires
        await settleMicrotasks(24);
        expect(eventsCalls).toBeGreaterThan(beforeCalls);
        mounted.rerender();

        // Check immediate visibility before rAF (local-direct stale-snapshot flash check)
        const preRafCount = mounted.get().activeItems.filter((item) => item.text === finalText).length;
        env.flushRaf();
        await settleMicrotasks();
        mounted.rerender();

        const postRafCount = mounted.get().activeItems.filter((item) => item.text === finalText).length;
        if (preRafCount === 0 || postRafCount === 0) dropped += 1;
        if (preRafCount > 1 || postRafCount > 1) duplicated += 1;

        mounted.unmount();
        clearCachedRemoteSessionEvents();
        streamSpy.reset();
        vi.unstubAllGlobals();
      }
      expect(dropped).toBe(0);
      expect(duplicated).toBe(0);
    }
  });
});
