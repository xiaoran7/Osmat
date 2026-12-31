/**
 * Focused regression tests verifying that `hydrateRunnersHello` synchronizes
 * `authoritativeCursorsRef` so stale SSE intervention frames (`cursor <= helloStartCursor`)
 * cannot resurrect approvals/questions cleared by `/hello` after a compact `/sessions` snapshot,
 * while newer frames, stale/cold-start/non-full `/hello` responses, and `hostGeneration`
 * transitions behave as expected.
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

import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import { shouldSkipStaleInterventionFrame } from '../src/state/agentHubInterventions';
import { hydrateRunnersHello, type RunnerHelloHydrationDeps } from '../src/state/agentHubRunnerHello';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

function setupBrowserGlobals() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', {
    location: {
      origin: 'https://hub.example.test',
      protocol: 'https:',
      hostname: 'hub.example.test',
      href: 'https://hub.example.test/',
      port: '',
      pathname: '/',
    },
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    cancelAnimationFrame: vi.fn(),
  });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function wireRunner(id: string, opts: { hostGen?: string; full?: boolean; pendingApprovals?: unknown[]; pendingQuestions?: unknown[] } = {}) {
  const hostGen = opts.hostGen ?? 'gen-1';
  return {
    id,
    device_name: id.toUpperCase(),
    online: true,
    host_generation: hostGen,
    hello: {
      host_generation: hostGen,
      workspaces: ['ws-1'],
      workspace_labels: {},
      ...(opts.full ? {
        discovery: { candidates: [] },
        pending_approvals: opts.pendingApprovals ?? [],
        pending_questions: opts.pendingQuestions ?? [],
      } : {}),
    },
  };
}

function approvalFrame(cursor: number, runnerId: string, hubSid: string, approvalId: string, hostGen = 'gen-1') {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'approval_requested',
        binding: { hub_session_id: hubSid, runner_id: runnerId, host_generation: hostGen, current_turn_id: 't1' },
        approval: { approval_id: approvalId, hub_session_id: hubSid, host_generation: hostGen, turn_id: 't1', tool_name: 'Bash' },
      },
    },
  };
}

function questionFrame(cursor: number, runnerId: string, hubSid: string, questionId: string, hostGen = 'gen-1') {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'question_requested',
        binding: { hub_session_id: hubSid, runner_id: runnerId, host_generation: hostGen, current_turn_id: 't1' },
        question: { question_id: questionId, hub_session_id: hubSid, host_generation: hostGen, turn_id: 't1', prompt: 'Proceed?' },
      },
    },
  };
}

function makeRunnerInfo(id: string, extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id,
    deviceName: id.toUpperCase(),
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['ws-1'],
    workspaceLabels: {},
    candidates: [],
    pendingApprovals: [],
    pendingQuestions: [],
    hasFullDiscovery: false,
    ...extra,
  };
}

function makeHydrationDeps(opts: {
  runner: RemoteRunnerInfo;
  globalCursor: number;
  authoritativeCursors?: Map<string, number>;
}): { deps: RunnerHelloHydrationDeps; authoritativeCursorsRef: { current: Map<string, number> }; globalCursorRef: { current: number } } {
  const authoritativeCursorsRef = { current: opts.authoritativeCursors ?? new Map<string, number>() };
  const globalCursorRef = { current: opts.globalCursor };
  const deps: RunnerHelloHydrationDeps = {
    helloEpochRef: { current: 1 },
    helloTrackerRef: { current: createRunnerHelloTracker() },
    timersRef: { current: createTimerBag() },
    runnersRef: { current: [opts.runner] },
    sessionsRef: { current: [] },
    globalCursorRef,
    authoritativeCursorsRef,
    fromCacheRef: { current: false },
    shouldSkipRemote: () => false,
    setRunners: vi.fn(),
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: vi.fn(),
    writeCache: vi.fn(),
  };
  return { deps, authoritativeCursorsRef, globalCursorRef };
}

afterEach(() => {
  reactHarness.reset();
  streamSpy.onEvent = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('/hello authoritativeCursorsRef SSE intervention gate', () => {
  it('blocks stale cursor <= 50 approval & question replays after compact /sessions + /hello clear, while accepting cursor 51', async () => {
    setupBrowserGlobals();
    const helloGate = deferred<Response>();
    let helloCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/hello')) {
        helloCalls += 1;
        return helloGate.promise;
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 50,
          runners: [wireRunner('r1', { hostGen: 'gen-1', full: false })],
          sessions: [{
            runner_id: 'r1', title: 'Live Session', agent: 'codex',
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
      initialTarget: { runnerId: 'r1', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(streamSpy.onEvent).toBeTypeOf('function');
      expect(mounted.get().runners).toHaveLength(1);
      expect(helloCalls).toBe(1);
    });

    // Seed pre-existing approval & question via SSE at cursor <= 50 before /hello resolves.
    streamSpy.onEvent?.(approvalFrame(40, 'r1', 'hub-1', 'app-old'));
    streamSpy.onEvent?.(questionFrame(42, 'r1', 'hub-1', 'q-old'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['app-old']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-old']);
    });

    // /hello returns authoritative empty pending lists -> clears resolved approval & question and arms cursor=50 gate.
    helloGate.resolve(Response.json(
      wireRunner('r1', { hostGen: 'gen-1', full: true, pendingApprovals: [], pendingQuestions: [] }),
    ));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals).toHaveLength(0);
      expect(mounted.get().allPendingQuestions).toHaveLength(0);
    });

    // Positive case: replayed cursor=40 and cursor=50 approval_requested & question_requested frames are blocked.
    streamSpy.onEvent?.(approvalFrame(40, 'r1', 'hub-1', 'app-old'));
    streamSpy.onEvent?.(approvalFrame(50, 'r1', 'hub-1', 'app-boundary'));
    streamSpy.onEvent?.(questionFrame(40, 'r1', 'hub-1', 'q-old'));
    streamSpy.onEvent?.(questionFrame(50, 'r1', 'hub-1', 'q-boundary'));
    await Promise.resolve();
    expect(mounted.get().allPendingApprovals).toHaveLength(0);
    expect(mounted.get().allPendingQuestions).toHaveLength(0);

    // Negative case 1: cursor=51 (> helloStartCursor=50) new approval & question frames are accepted normally.
    streamSpy.onEvent?.(approvalFrame(51, 'r1', 'hub-1', 'app-new'));
    streamSpy.onEvent?.(questionFrame(51, 'r1', 'hub-1', 'q-new'));
    await vi.waitFor(() => {
      expect(mounted.get().allPendingApprovals.map((a) => a.approvalId)).toEqual(['app-new']);
      expect(mounted.get().allPendingQuestions.map((q) => q.questionId)).toEqual(['q-new']);
    });
  });

  it('does not write or raise authoritativeCursorsRef when /hello is stale, cold-start (cursor 0), or non-full', async () => {
    setupBrowserGlobals();

    // 1. Stale /hello: globalCursorRef advances while /hello is in-flight.
    const staleGate = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async () => staleGate.promise));
    const staleCase = makeHydrationDeps({
      runner: makeRunnerInfo('r-stale'),
      globalCursor: 50,
      authoritativeCursors: new Map([['r-stale', 30]]),
    });
    hydrateRunnersHello(['r-stale'], true, false, staleCase.deps);
    staleCase.globalCursorRef.current = 55;
    staleGate.resolve(Response.json(wireRunner('r-stale', { full: true })));
    await vi.waitFor(() => expect(staleCase.deps.setGlobalApprovals).toHaveBeenCalledTimes(1));
    expect(staleCase.authoritativeCursorsRef.current.get('r-stale')).toBe(30);

    // 2. Cold-start: helloStartCursor === 0 must not write cursor.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wireRunner('r-cold', { full: true }))));
    const coldCase = makeHydrationDeps({ runner: makeRunnerInfo('r-cold'), globalCursor: 0 });
    hydrateRunnersHello(['r-cold'], true, false, coldCase.deps);
    await vi.waitFor(() => expect(coldCase.deps.setGlobalApprovals).toHaveBeenCalledTimes(1));
    expect(coldCase.authoritativeCursorsRef.current.has('r-cold')).toBe(false);

    // 3. Non-full /hello response (hasFullDiscovery === false) must not write/raise cursor.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wireRunner('r-compact', { full: false }))));
    const compactCase = makeHydrationDeps({ runner: makeRunnerInfo('r-compact'), globalCursor: 50 });
    hydrateRunnersHello(['r-compact'], true, false, compactCase.deps);
    await vi.waitFor(() => expect(compactCase.deps.setGlobalApprovals).toHaveBeenCalledTimes(1));
    expect(compactCase.authoritativeCursorsRef.current.has('r-compact')).toBe(false);

    // 4. Monotonic guarantee: never regresses an already higher authoritative cursor.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wireRunner('r-mono', { full: true }))));
    const monoCase = makeHydrationDeps({
      runner: makeRunnerInfo('r-mono'),
      globalCursor: 50,
      authoritativeCursors: new Map([['r-mono', 80]]),
    });
    hydrateRunnersHello(['r-mono'], true, false, monoCase.deps);
    await vi.waitFor(() => expect(monoCase.deps.setGlobalApprovals).toHaveBeenCalledTimes(1));
    expect(monoCase.authoritativeCursorsRef.current.get('r-mono')).toBe(80);
  });

  it('deletes the stale authoritative cursor when /hello returns a new hostGeneration so new-gen frames pass', async () => {
    setupBrowserGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      wireRunner('r-gen', { hostGen: 'gen-2', full: true }),
    )));
    const genCase = makeHydrationDeps({
      runner: makeRunnerInfo('r-gen', { hostGeneration: 'gen-1' }),
      globalCursor: 50,
      authoritativeCursors: new Map([['r-gen', 50], ['r-other', 70]]),
    });

    hydrateRunnersHello(['r-gen'], true, false, genCase.deps);
    await vi.waitFor(() => expect(genCase.deps.setGlobalApprovals).toHaveBeenCalledTimes(1));

    // Old cursor for r-gen is deleted without touching other runners, and new-gen cursor=40 frame is not skipped.
    expect(genCase.authoritativeCursorsRef.current.has('r-gen')).toBe(false);
    expect(genCase.authoritativeCursorsRef.current.get('r-other')).toBe(70);
    expect(shouldSkipStaleInterventionFrame(
      approvalFrame(40, 'r-gen', 'hub-1', 'app-gen2', 'gen-2'),
      genCase.authoritativeCursorsRef.current,
    )).toBe(false);
  });
});
