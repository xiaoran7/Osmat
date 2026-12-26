/**
 * Behavioral regression tests for `useAgentHubStore` auth-expired polling pause and recovery.
 * Verifies:
 * - HTTP 401/403 stop background `/v3/remote/sessions` polling (0 polls over 5 minutes) and `preloader.resync()`.
 * - Background wake skips refresh while `authPaused` is true, while manual `refreshSnapshot` still runs.
 * - `osmat:hub-token-ready` clears `authPaused`, resets backoff, and triggers immediate refresh.
 * - HTTP 429 and 5xx keep `authError: false` and continue normal exponential backoff polling.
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

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(),
  clear: vi.fn(),
  update: vi.fn(),
  warm: vi.fn(),
  accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

const wakeSpy = vi.hoisted(() => ({
  trigger: null as ((args: { staleThresholdMs: number }) => void) | null,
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
  return {
    ...actual,
    createRemotePreloader: () => preloaderSpy,
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: (opts: { onWake: (args: { staleThresholdMs: number }) => void }) => {
    wakeSpy.trigger = opts.onWake;
    return {
      attach: () => () => {
        if (wakeSpy.trigger === opts.onWake) wakeSpy.trigger = null;
      },
    };
  },
}));

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
  onReady: null as ((runnerIds: readonly string[]) => void) | null,
  revive: vi.fn(() => true),
  resetAuthBlocks: vi.fn(),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _after: number,
      onEvent: (env: Record<string, unknown>) => void,
      _onState?: unknown,
      _onResync?: unknown,
      _onBindings?: unknown,
      onReady?: (runnerIds: readonly string[]) => void,
    ) => {
      streamSpy.onEvent = onEvent;
      streamSpy.onReady = onReady ?? null;
      return () => {
        if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null;
        if (streamSpy.onReady === onReady) streamSpy.onReady = null;
      };
    },
    reviveRemoteStreams: streamSpy.revive,
    resetRemoteStreamAuthBlocks: streamSpy.resetAuthBlocks,
  };
});

import { resolveBackgroundHistoryGate } from '../src/state/agentHubHistory';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

function createMockWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const fn of [...set]) fn(event);
      return true;
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function setupBrowserGlobals() {
  const mockWin = createMockWindow();
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('navigator', { onLine: true });
  return mockWin;
}

describe('useAgentHubStore auth-expired polling pause', () => {
  afterEach(() => {
    reactHarness.reset();
    preloaderSpy.resync.mockReset();
    preloaderSpy.clear.mockReset();
    preloaderSpy.update.mockReset();
    wakeSpy.trigger = null;
    streamSpy.onReady = null;
    streamSpy.revive.mockClear();
    streamSpy.resetAuthBlocks.mockClear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('stops background /v3/remote/sessions polling and preloader.resync on HTTP 401, skips wake, allows manual refresh, and resumes on osmat:hub-token-ready', async () => {
    vi.useFakeTimers();
    const mockWin = setupBrowserGlobals();

    let mode: '401' | '200' = '401';
    let sessionFetchCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        sessionFetchCount += 1;
        if (mode === '401') {
          return Response.json({ error: 'unauthorized', message: 'Session expired' }, { status: 401 });
        }
        return Response.json({ ok: true, cursor: 42, runners: [], sessions: [] }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    // Initial mount snapshot hits 401 and pauses background polling
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(1);
    expect(mounted.get().error).toContain('401');
    preloaderSpy.resync.mockClear();

    // Advance 5 full minutes: 0 background polls and 0 preloader.resync() calls
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sessionFetchCount).toBe(1);
    expect(preloaderSpy.resync).not.toHaveBeenCalled();

    // Background wake is skipped while authPaused is true
    wakeSpy.trigger?.({ staleThresholdMs: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessionFetchCount).toBe(1);
    expect(preloaderSpy.resync).not.toHaveBeenCalled();

    // Explicit manual refreshSnapshot still runs
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(2);

    // Still paused after manual refresh returns 401
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessionFetchCount).toBe(2);

    // Re-authentication via osmat:hub-token-ready immediately resumes ONCE and clears error
    mode = '200';
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(3);
    expect(mounted.get().error).toBe('');

    // Additional token-ready events while unpaused do not trigger redundant refreshes
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(3);

    // After recovery, preloader.resync() interval resumes
    await vi.advanceTimersByTimeAsync(4_000);
    expect(preloaderSpy.resync).toHaveBeenCalled();

    mounted.unmount();
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);
  });

  it('stops background /v3/remote/sessions polling and preloader.resync on HTTP 403', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let sessionFetchCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v3/remote/sessions')) {
        sessionFetchCount += 1;
        return Response.json({ error: 'forbidden', message: 'Access denied' }, { status: 403 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(1);
    expect(mounted.get().error).toContain('403');
    preloaderSpy.resync.mockClear();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(sessionFetchCount).toBe(1);
    expect(preloaderSpy.resync).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it('keeps normal exponential backoff polling active on HTTP 429 and 503', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    for (const status of [429, 503] as const) {
      let sessionFetchCount = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/v3/remote/sessions')) {
          sessionFetchCount += 1;
          return Response.json(
            { error: status === 429 ? 'rate_limited' : 'service_unavailable' },
            { status },
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }));

      const mounted = reactHarness.mount(() => useAgentHubStore({
        agentHubBaseUrl: 'https://hub.example.test',
        hasAgentHubAuth: true,
        onToast: () => {},
      }));

      await vi.advanceTimersByTimeAsync(0);
      expect(sessionFetchCount).toBe(1);
      preloaderSpy.resync.mockClear();

      await vi.advanceTimersByTimeAsync(300_000);
      expect(sessionFetchCount).toBeGreaterThanOrEqual(10);
      expect(preloaderSpy.resync).toHaveBeenCalled();

      mounted.unmount();
    }
  });

  it('preserves pending-receipt waiting and active history loading on accepted receipt frames', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let detailFetches = 0;
    let hasHistoryEvent = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        return Response.json({
          ok: true,
          next_cursor: hasHistoryEvent ? 12 : 10,
          has_more: false,
          events: hasHistoryEvent
            ? [{
              cursor: 12,
              runner_id: 'r1',
              payload: {
                event: {
                  kind: 'item/agentMessage/delta',
                  hub_session_id: 'hub-1',
                  raw: { params: { delta: 'hello' } },
                },
              },
            }]
            : [],
        }, { status: 200 });
      }
      if (url.includes('/v3/remote/sessions/r1/hub-1')) {
        detailFetches += 1;
        return Response.json({
          ok: true,
          cursor: hasHistoryEvent ? 12 : 10,
          binding: {
            runner_id: 'r1',
            hub_session_id: 'hub-1',
            provider_session_id: 'prov-1',
            execution_state: 'running',
            control_connected: true,
          },
          commands: hasHistoryEvent
            ? [{
              command: { client_cmd_id: 'cmd-1', status: 'executed', command: { action: 'send_prompt', text: 'hi' } },
              receipt: { status: 'accepted', client_cmd_id: 'cmd-1' },
            }]
            : [{
              command: { client_cmd_id: 'cmd-1', status: 'pending', command: { action: 'send_prompt', text: 'hi' } },
              receipt: null,
            }],
        }, { status: 200 });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          ok: true,
          cursor: 10,
          runners: [{ id: 'r1', online: true, host_generation: 'g1', device_name: 'PC', has_full_discovery: true, models: [] }],
          sessions: [{
            runner_id: 'r1',
            hub_session_id: 'hub-1',
            provider_session_id: 'prov-1',
            online: true,
            control_connected: true,
            execution_state: 'running',
          }],
        }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'r1', hubSessionId: 'hub-1' },
      onToast: () => {},
    }));

    // Initial mount loads snapshot and session detail; pending command keeps loadingHistory true
    await vi.advanceTimersByTimeAsync(0);
    expect(detailFetches).toBeGreaterThanOrEqual(1);
    expect(mounted.get().loadingHistory).toBe(true);

    // Accepted receipt frame triggers background history reload and settles loadingHistory to false
    hasHistoryEvent = true;
    const beforeReceiptFetches = detailFetches;
    streamSpy.onEvent?.({
      cursor: 11,
      runner_id: 'r1',
      payload: {
        receipt: {
          client_cmd_id: 'cmd-1',
          hub_session_id: 'hub-1',
          status: 'accepted',
        },
      },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(detailFetches).toBeGreaterThan(beforeReceiptFetches);
    expect(mounted.get().loadingHistory).toBe(false);
    expect(mounted.get().historyFailed).toBe(false);

    mounted.unmount();
  });

  it('aborts and epoch-fences old gateway snapshot responses on endpoint switch so stale 401/200 never writes back', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let resolveOldGateway: ((res: Response) => void) | null = null;
    let oldSignal: AbortSignal | undefined;
    let currentHub = 'https://hub-old.example.test';
    let fetchCount = 0;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        fetchCount += 1;
        if (fetchCount === 1) {
          oldSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveOldGateway = resolve;
          });
        }
        return Promise.resolve(Response.json({
          ok: true,
          cursor: 88,
          runners: [{ id: 'runner-new', online: true, host_generation: 'g-new', device_name: 'NewPC', has_full_discovery: true, models: [] }],
          sessions: [],
        }, { status: 200 }));
      }
      return Promise.resolve(Response.json({ ok: true }, { status: 200 }));
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: currentHub,
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    expect(fetchCount).toBe(1);
    expect(oldSignal?.aborted).toBe(false);

    // Switch to new gateway while old gateway snapshot is still in flight
    streamSpy.resetAuthBlocks.mockClear();
    currentHub = 'https://hub-new.example.test';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(0);

    // Old gateway request signal must be aborted and SSE auth blocks reset on endpoint switch
    expect(oldSignal?.aborted).toBe(true);
    expect(streamSpy.resetAuthBlocks).toHaveBeenCalled();
    expect(mounted.get().runners.map((r) => r.id)).toEqual(['runner-new']);
    expect(mounted.get().error).toBe('');

    // Even if old gateway resolves late with 401/runners despite abort, epoch + signal fencing blocks write-back and auth pause
    resolveOldGateway?.(Response.json({ error: 'unauthorized', message: 'Old gateway expired' }, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mounted.get().runners.map((r) => r.id)).toEqual(['runner-new']);
    expect(mounted.get().error).toBe('');

    // New gateway poller must remain unpaused and keep working
    preloaderSpy.resync.mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(preloaderSpy.resync).toHaveBeenCalled();

    mounted.unmount();
  });

  it('forwards localOnly on throttled trailing /hello retries during 401 auth pause, blocks cloud /hello, and resumes on osmat:hub-token-ready', async () => {
    vi.useFakeTimers();
    const mockWin = setupBrowserGlobals();

    let authPaused = true;
    const localHelloUrls: string[] = [];
    const cloudHelloUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname === '/v3/remote/sessions') {
        if (authPaused) {
          return Response.json({
            ok: true,
            local_direct: true,
            gateway_unavailable: true,
            gateway_status: 401,
            gateway_error: 'unauthorized',
            gateway_auth_error: true,
            runners: [{ runner_id: 'runner-local', local_direct: true, online: true }],
            sessions: [],
          });
        }
        return Response.json({
          ok: true,
          cursor: 55,
          runners: [
            { runner_id: 'runner-local', local_direct: true, online: true },
            { runner_id: 'cloud-1', online: true },
          ],
          sessions: [],
        });
      }
      if (url.pathname.endsWith('/hello')) {
        if (url.searchParams.get('osmat_local') === '1') localHelloUrls.push(url.pathname + url.search);
        else cloudHelloUrls.push(url.pathname + url.search);
        return Response.json({ ok: true, runner: { runner_id: 'runner-local', online: true, local_direct: true } });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub-hello-401.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-hello-401',
      onToast: () => {},
    }));

    // Initial mount hits gateway 401 with local-direct runner -> localOnly /hello succeeds
    await vi.advanceTimersByTimeAsync(0);
    expect(localHelloUrls.length).toBe(1);
    expect(cloudHelloUrls).toEqual([]);

    // Rapid localOnly hydration cycles within HELLO_READY_THROTTLE_MS (1500ms) trigger trailing timers
    for (let i = 0; i < 3; i += 1) {
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(100);
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(1_700);
    }
    expect(localHelloUrls.length).toBeGreaterThanOrEqual(4);
    expect(cloudHelloUrls).toEqual([]);

    // Non-local SSE-triggered /hello is blocked while auth pause is active
    streamSpy.onReady?.(['cloud-1']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cloudHelloUrls).toEqual([]);

    // Re-authentication via osmat:hub-token-ready resumes normal cloud /hello hydration
    authPaused = false;
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await vi.advanceTimersByTimeAsync(0);
    expect(cloudHelloUrls).toContain('/v3/remote/runners/cloud-1/hello');

    mounted.unmount();
  });

  it('unblocks SSE immediately on manual HTTP 200 cookie recovery without osmat:hub-token-ready, but not on 503', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let mode: '401' | '503' | '200' = '401';
    let sessionFetchCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v3/remote/sessions')) {
        sessionFetchCount += 1;
        if (mode === '401') return Response.json({ error: 'unauthorized' }, { status: 401 });
        if (mode === '503') return Response.json({ error: 'service_unavailable' }, { status: 503 });
        return Response.json({ ok: true, cursor: 99, runners: [], sessions: [] }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub-cookie-200.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    // Initial mount hits 401 -> authPaused becomes true
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionFetchCount).toBe(1);
    expect(mounted.get().error).toContain('401');
    streamSpy.resetAuthBlocks.mockClear();
    streamSpy.revive.mockClear();

    // Transitioning 401 -> 503 (offline: true) must NOT falsely unblock SSE as auth recovery
    mode = '503';
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy.resetAuthBlocks).not.toHaveBeenCalled();
    expect(streamSpy.revive).not.toHaveBeenCalled();

    // Back to 401 -> authPaused is true again
    mode = '401';
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(mounted.get().error).toContain('401');
    streamSpy.resetAuthBlocks.mockClear();
    streamSpy.revive.mockClear();

    // Manual HTTP 200 snapshot recovery immediately resets SSE auth blocks and revives SSE
    mode = '200';
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(mounted.get().error).toBe('');
    expect(streamSpy.resetAuthBlocks).toHaveBeenCalledTimes(1);
    expect(streamSpy.revive).toHaveBeenCalledTimes(1);
    expect(streamSpy.revive).toHaveBeenCalledWith(0);

    // Subsequent HTTP 200 refreshes while already unpaused do not redundantly reset/revive
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy.resetAuthBlocks).toHaveBeenCalledTimes(1);
    expect(streamSpy.revive).toHaveBeenCalledTimes(1);

    mounted.unmount();
  });

  it('blocks background cloud history polling and retries over 300s during 401/403 pause and offline/online flips, reports auth_required with readable cached sessions, and recovers cleanly on osmat:hub-token-ready', async () => {
    vi.useFakeTimers();
    const mockWin = setupBrowserGlobals();
    const navState = { onLine: true };
    vi.stubGlobal('navigator', navState);

    for (const authStatus of [401, 403] as const) {
      let mode: 'ok' | 'auth_fail' | 'rate_limit' = 'ok';
      let snapshotFetches = 0;
      let cloudHistoryFetches = 0;

      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'https://osmat.example.test');
        if (url.pathname === '/v3/remote/sessions') {
          snapshotFetches += 1;
          if (mode === 'auth_fail') return Response.json({ error: authStatus === 401 ? 'unauthorized' : 'forbidden' }, { status: authStatus });
          if (mode === 'rate_limit') return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
          return Response.json({
            ok: true, cursor: 20,
            runners: [{ id: 'cloud-1', online: true, host_generation: 'g1', device_name: 'CloudPC', has_full_discovery: true, models: [] }],
            sessions: [{ runner_id: 'cloud-1', hub_session_id: 'hub-run', provider_session_id: 'prov-1', online: true, control_connected: false, execution_state: 'running' }],
          });
        }
        if (url.pathname === '/v3/remote/sessions/cloud-1/hub-run') {
          cloudHistoryFetches += 1;
          if (mode === 'auth_fail') return Response.json({ error: 'unauthorized' }, { status: authStatus });
          return Response.json({
            ok: true, cursor: 20,
            binding: { runner_id: 'cloud-1', hub_session_id: 'hub-run', provider_session_id: 'prov-1', execution_state: 'running', control_connected: false },
            commands: [{ command: { client_cmd_id: 'cmd-1', status: 'pending', command: { action: 'send_prompt', text: 'hi' } }, receipt: null }],
          });
        }
        if (url.pathname === '/v3/remote/events') {
          cloudHistoryFetches += 1;
          if (mode === 'auth_fail') return Response.json({ error: 'unauthorized' }, { status: authStatus });
          return Response.json({
            ok: true, cursor: 20, has_more: false,
            events: [{ cursor: 20, runner_id: 'cloud-1', payload: { event: { kind: 'item/agentMessage/delta', hub_session_id: 'hub-run', raw: { params: { delta: 'cached reply' } } } } }],
          });
        }
        return Response.json({ ok: true });
      }));

      const mounted = reactHarness.mount(() => useAgentHubStore({
        agentHubBaseUrl: `https://hub-hist-${authStatus}.example.test`,
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: `fp-hist-${authStatus}`,
        initialTarget: { runnerId: 'cloud-1', hubSessionId: 'hub-run' },
        onToast: () => {},
      }));

      await vi.advanceTimersByTimeAsync(0);
      expect(mounted.get().sessions.map((s) => s.hubSessionId)).toEqual(['hub-run']);
      expect(cloudHistoryFetches).toBeGreaterThan(0);

      // Enter 401/403 auth pause while cached running session remains active
      mode = 'auth_fail';
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(mounted.get().gatewayPhase).toBe('auth_required');
      expect(mounted.get().sessions.map((s) => s.hubSessionId)).toEqual(['hub-run']);
      const snapshotsAtPause = snapshotFetches;
      const historyAtPause = cloudHistoryFetches;

      // 300s of 3.5s active-session polling + pending-hist retries -> 0 cloud history or snapshot requests
      await vi.advanceTimersByTimeAsync(300_000);
      expect(snapshotFetches).toBe(snapshotsAtPause);
      expect(cloudHistoryFetches).toBe(historyAtPause);

      // Offline -> online transition while auth-paused: offline_cached takes precedence, 0 cloud requests on either edge
      navState.onLine = false;
      mockWin.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(50);
      expect(mounted.get().gatewayPhase).toBe('offline_cached');
      expect(snapshotFetches).toBe(snapshotsAtPause);
      expect(cloudHistoryFetches).toBe(historyAtPause);

      navState.onLine = true;
      mockWin.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(50);
      expect(mounted.get().gatewayPhase).toBe('auth_required');
      expect(snapshotFetches).toBe(snapshotsAtPause);
      expect(cloudHistoryFetches).toBe(historyAtPause);

      // Double osmat:hub-token-ready resumes cleanly once (1 snapshot + 1 background history refresh)
      mode = 'ok';
      mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
      mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshotFetches).toBe(snapshotsAtPause + 1);
      expect(cloudHistoryFetches).toBeGreaterThan(historyAtPause);
      expect(mounted.get().error).toBe('');
      expect(mounted.get().gatewayPhase).not.toBe('auth_required');

      // During 429 cooldown, offline -> online transition also triggers 0 cloud requests
      mode = 'rate_limit';
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(0);
      const snapshotsAt429 = snapshotFetches;
      const historyAt429 = cloudHistoryFetches;
      navState.onLine = false;
      mockWin.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(50);
      navState.onLine = true;
      mockWin.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(50);
      expect(snapshotFetches).toBe(snapshotsAt429);
      expect(cloudHistoryFetches).toBe(historyAt429);

      mounted.unmount();
    }
  });

  it('resolveBackgroundHistoryGate blocks cloud background polls while preserving pure-local and manual forceFull reads', () => {
    const runners = [{ id: 'local-1', localDirect: true }, { id: 'cloud-1', localDirect: false }];
    const sessions = [
      { runnerId: 'local-1', hubSessionId: 's-local', providerSessionId: 'prov-local' },
      { runnerId: 'cloud-1', hubSessionId: 's-cloud', providerSessionId: 'prov-cloud' },
    ];
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: false, authPaused: true, rateLimited: false,
      target: { runnerId: 'cloud-1', hubSessionId: 's-cloud' }, runners, sessions,
    })).toEqual({ blocked: true, localOnly: false });
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: false, authPaused: true, rateLimited: false,
      target: { runnerId: 'local-1', hubSessionId: 's-local' }, runners, sessions,
    })).toEqual({ blocked: false, localOnly: true });
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: true, authPaused: true, rateLimited: true,
      target: { runnerId: 'cloud-1', hubSessionId: 's-cloud' }, runners, sessions,
    })).toEqual({ blocked: false, localOnly: false });
  });
});
