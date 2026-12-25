/**
 * Web rate-limit cooldown regression tests (`agenthub-rate-limit-cooldown.test.ts`).
 * Verifies:
 * - `createRateLimitCooldownTracker` per-endpoint deadlines, clamping, and clear/reset.
 * - `createGuardedStreamFetch` + `openContentStream` pause SSE reconnects for `Retry-After` (1 request instead of 7 in 60s),
 *   abort cleanly on unmount, and cancel cooldown immediately on auth change or `osmat:hub-token-ready`.
 * - `useAgentHubStore` pauses HTTP `/v3/remote/sessions` polling and `preloader.resync()` during active 429 cooldown
 *   (1 request instead of 5 in 60s), keeps local-direct sessions readable, displays honest cooldown feedback,
 *   resumes automatically upon expiry, and resets immediately on account/endpoint switch.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import {
  createRateLimitCooldownTracker,
  resolveRateLimitedPollDelayMs,
  syncRateLimitFromFeedback,
} from '../src/lib/rateLimitCooldown';
import { createGuardedStreamFetch } from '../src/lib/remoteStreamGuard';
import { formatGatewayFeedbackMessage, parseSnapshotGateway } from '../src/state/agentHubGatewayFeedback';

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

const streamSpy = vi.hoisted(() => ({
  onReady: null as ((runnerIds: readonly string[]) => void) | null,
  onRawFrames: null as ((frames: ReadonlyArray<{ id?: string; event?: string; data: string }>) => void) | null,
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

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _afterCursor?: number,
      _onEvent?: unknown,
      _onState?: unknown,
      _onResync?: unknown,
      _onBindings?: unknown,
      onReady?: (runnerIds: readonly string[]) => void,
      onRawFrames?: (frames: ReadonlyArray<{ id?: string; event?: string; data: string }>) => void,
    ) => {
      streamSpy.onReady = onReady ?? null;
      streamSpy.onRawFrames = onRawFrames ?? null;
      return () => {
        if (streamSpy.onReady === onReady) streamSpy.onReady = null;
        if (streamSpy.onRawFrames === onRawFrames) streamSpy.onRawFrames = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';

function createMockWindow() {
  const listeners = new Map<string, Set<{ fn: EventListener; once: boolean }>>();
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
    addEventListener(type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add({ fn, once: typeof opts === 'object' ? Boolean(opts?.once) : false });
    },
    removeEventListener(type: string, fn: EventListener) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(event);
      }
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

describe('Web HTTP 429 Retry-After cooldown gating', () => {
  afterEach(() => {
    reactHarness.reset();
    preloaderSpy.resync.mockReset();
    preloaderSpy.clear.mockReset();
    preloaderSpy.update.mockReset();
    wakeSpy.trigger = null;
    streamSpy.onReady = null;
    streamSpy.onRawFrames = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('tracks per-endpoint cooldown deadlines on local clock, clamps oversized values, and resets cleanly', () => {
    const tracker = createRateLimitCooldownTracker(300_000);
    const now = 1_000_000;

    expect(tracker.record('ep-a', 60_000, now)).toBe(now + 60_000);
    expect(tracker.record('ep-b', 900_000, now)).toBe(now + 300_000);
    expect(tracker.getRemainingMs('ep-a', now + 15_000)).toBe(45_000);
    expect(tracker.isCoolingDown('ep-a', now + 59_999)).toBe(true);
    expect(tracker.isCoolingDown('ep-a', now + 60_000)).toBe(false);
    expect(tracker.getRemainingMs('ep-b', now + 100_000)).toBe(200_000);

    tracker.clear('ep-b');
    expect(tracker.isCoolingDown('ep-b', now + 100_000)).toBe(false);

    expect(tracker.recordHeader('ep-c', '0', now)).toBeNull();
    expect(tracker.recordHeader('ep-c', 'invalid', now)).toBeNull();
  });

  it('pauses SSE reconnects for Retry-After (1 request instead of 7 in 60s), aborts cleanly, and resets on auth change', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    let streamHits = 0;
    let recovered = false;
    const baseFetch = vi.fn<typeof fetch>(async () => {
      streamHits += 1;
      if (!recovered) {
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 55\nevent: message\ndata: {"cursor":55}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const receivedIds: string[] = [];
    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      headers: () => ({ authorization: 'Bearer acct-a' }),
      fetchImpl: createGuardedStreamFetch(baseFetch),
      onChange: (frames) => {
        for (const f of frames) if (f.id) receivedIds.push(f.id);
      },
    });

    // Initial 429 triggers 60s cooldown -> over 59.9s, still exactly 1 request (instead of 7)
    await vi.advanceTimersByTimeAsync(59_900);
    expect(streamHits).toBe(1);

    // At 60s, cooldown expires and stream recovers on request #2
    recovered = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(streamHits).toBe(2);
    expect(receivedIds).toEqual(['55']);
    handle.close();
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);

    // Verify abort during 429 cooldown and immediate bypass when auth header changes
    let authHits = 0;
    const authFetch = vi.fn<typeof fetch>(async (_input, init) => {
      authHits += 1;
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer old') {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response('ok', { status: 200 });
    });
    const guarded = createGuardedStreamFetch(authFetch);
    expect((await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer old' } })).status).toBe(429);
    expect(authHits).toBe(1);

    const ac = new AbortController();
    const abortedWait = guarded('/v3/remote/stream', { headers: { authorization: 'Bearer old' }, signal: ac.signal });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(authHits).toBe(1);
    ac.abort();
    await expect(abortedWait).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);

    // Switching to new account header immediately clears cooldown and succeeds
    const switched = await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer new' } });
    expect(switched.status).toBe(200);
    expect(authHits).toBe(2);
  });

  it('pauses /v3/remote/sessions polling and preloader.resync during 60s cooldown (1 request instead of 5), keeps local sessions readable, and resets on account switch', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let currentHub = 'https://hub-a.example.test';
    let currentAuthFp = 'fp-a';
    let rateLimited = true;
    let hubAFetches = 0;
    let hubBFetches = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        if (currentHub === 'https://hub-a.example.test') {
          hubAFetches += 1;
          if (rateLimited) {
            return Response.json({
              ok: true,
              local_direct: true,
              gateway_unavailable: true,
              gateway_status: 429,
              gateway_error: 'rate_limited',
              gateway_message: 'Slow down',
              gateway_auth_error: false,
              gateway_retry_after_ms: 60_000,
              runners: [{ runner_id: 'local-pc', local_direct: true, online: true }],
              sessions: [{ runner_id: 'local-pc', hub_session_id: 'local-chat', online: true }],
            });
          }
          return Response.json({
            ok: true,
            cursor: 77,
            runners: [{ runner_id: 'local-pc', local_direct: true, online: true }, { runner_id: 'cloud-1', online: true }],
            sessions: [
              { runner_id: 'local-pc', hub_session_id: 'local-chat', online: true },
              { runner_id: 'cloud-1', hub_session_id: 'cloud-chat', online: true },
            ],
          });
        }
        hubBFetches += 1;
        return Response.json({
          ok: true,
          cursor: 99,
          runners: [{ runner_id: 'cloud-b', online: true }],
          sessions: [{ runner_id: 'cloud-b', hub_session_id: 'chat-b', online: true }],
        });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: currentHub,
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: currentAuthFp,
      onToast: () => {},
    }));

    // Initial snapshot receives local-direct 200 + gateway_status 429 + gateway_retry_after_ms 60_000
    await vi.advanceTimersByTimeAsync(0);
    expect(hubAFetches).toBe(1);
    expect(mounted.get().sessions.map((s) => s.hubSessionId)).toEqual(['local-chat']);
    expect(mounted.get().error).toContain('60 秒');
    expect(mounted.get().error).toContain('429');
    preloaderSpy.resync.mockClear();

    // Advance 59 seconds: 0 extra /v3/remote/sessions polls (1 total instead of 5) and 0 preloader.resync() calls
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hubAFetches).toBe(1);
    expect(preloaderSpy.resync).not.toHaveBeenCalled();

    // Background wake during cooldown is also gated
    wakeSpy.trigger?.({ staleThresholdMs: 0 });
    await vi.advanceTimersByTimeAsync(500);
    expect(hubAFetches).toBe(1);
    expect(preloaderSpy.resync).not.toHaveBeenCalled();

    // At 60s expiry, polling resumes automatically and recovers remote sessions
    rateLimited = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hubAFetches).toBe(2);
    expect(mounted.get().error).toBe('');
    expect(mounted.get().sessions.map((s) => s.hubSessionId)).toEqual(['local-chat', 'cloud-chat']);

    // Trigger another 60s cooldown on hub-a, then switch to hub-b immediately
    rateLimited = true;
    await mounted.get().refreshSnapshot({ silent: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(hubAFetches).toBe(3);
    expect(mounted.get().error).toContain('60 秒');

    currentHub = 'https://hub-b.example.test';
    currentAuthFp = 'fp-b';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(0);
    expect(hubBFetches).toBe(1);
    expect(mounted.get().error).toBe('');
    expect(mounted.get().sessions.map((s) => s.hubSessionId)).toEqual(['chat-b']);

    // New account preloader resync is not blocked by old account's 60s cooldown
    preloaderSpy.resync.mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(preloaderSpy.resync).toHaveBeenCalled();

    mounted.unmount();
  });

  it('parses gateway_retry_after_ms and formats honest rate-limit feedback message', () => {
    const parsed = parseSnapshotGateway({
      gateway_unavailable: true,
      gateway_status: 429,
      gateway_error: 'rate_limited',
      gateway_retry_after_ms: 60_000,
    });
    expect(parsed).toEqual({
      state: 'unavailable',
      status: 429,
      error: 'rate_limited',
      retryAfterMs: 60_000,
    });
    expect(formatGatewayFeedbackMessage(parsed!)).toBe('AgentHub 网关请求过于频繁，约 60 秒后自动重试 (HTTP 429 · rate_limited)');
  });

  it('gates 3.5s active-session history polling, pending-hist retries, and SSE detail reconcile during 60s 429 cooldown while allowing explicit user refresh and pure local-direct snapshots', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let rateLimited = false;
    let cloudHistoryFetches = 0;
    let localSnapshotFetches = 0;
    let localFallbackFetches = 0;
    let localSnapshotAvailable = true;

    const cloudRunningSession = {
      runner_id: 'cloud-1',
      hub_session_id: 'cloud-running',
      provider_session_id: 'codex-cloud-1',
      agent: 'codex',
      online: true,
      execution_state: 'running',
      control_connected: false,
    };
    const localRunningSession = {
      runner_id: 'local-pc',
      hub_session_id: 'local-running',
      provider_session_id: 'codex-local-1',
      agent: 'codex',
      online: true,
      execution_state: 'running',
      control_connected: false,
    };
    const sampleHistoryEvent = {
      cursor: 10,
      runner_id: 'cloud-1',
      hub_session_id: 'cloud-running',
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          raw: {
            params: {
              items: [{ id: 'm1', type: 'userMessage', text: 'hello' }],
            },
          },
        },
      },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname === '/v3/remote/sessions') {
        if (rateLimited) {
          return Response.json({
            ok: true,
            local_direct: true,
            gateway_unavailable: true,
            gateway_status: 429,
            gateway_error: 'rate_limited',
            gateway_message: 'Slow down',
            gateway_auth_error: false,
            gateway_retry_after_ms: 60_000,
            runners: [
              { runner_id: 'local-pc', local_direct: true, online: true },
              { runner_id: 'cloud-1', online: true },
            ],
            sessions: [localRunningSession, cloudRunningSession],
          });
        }
        return Response.json({
          ok: true,
          cursor: 10,
          runners: [
            { runner_id: 'local-pc', local_direct: true, online: true },
            { runner_id: 'cloud-1', online: true },
          ],
          sessions: [localRunningSession, cloudRunningSession],
        });
      }
      if (url.pathname === '/v3/remote/sessions/cloud-1/cloud-running') {
        cloudHistoryFetches += 1;
        if (rateLimited) {
          return Response.json(
            { ok: false, error: 'rate_limited', message: 'Slow down' },
            { status: 429, headers: { 'Retry-After': '60' } },
          );
        }
        return Response.json({
          ok: true,
          cursor: 10,
          binding: { hub_session_id: 'cloud-running', provider_session_id: 'codex-cloud-1', execution_state: 'running' },
          // Pending command without receipt schedules `pending-hist` retry (900ms)
          commands: [{ command: { client_cmd_id: 'cmd-pending-1', command: { action: 'send_prompt', text: 'hi' } }, receipt: null }],
        });
      }
      if (url.pathname === '/v3/remote/events' && url.searchParams.get('runner') === 'cloud-1') {
        cloudHistoryFetches += 1;
        return Response.json({ ok: true, cursor: 10, events: [sampleHistoryEvent], truncated: false, has_more: false });
      }
      if (url.pathname === '/v3/remote/events' && url.searchParams.get('runner') === 'local-pc') {
        if (url.searchParams.get('osmat_snapshot') === '1') {
          localSnapshotFetches += 1;
          if (!localSnapshotAvailable) {
            return Response.json({ ok: false, error: 'local_snapshot_unavailable' }, { status: 404 });
          }
          return Response.json({
            ok: true,
            local_direct: true,
            cursor: 0,
            events: [{ ...sampleHistoryEvent, runner_id: 'local-pc', hub_session_id: 'local-running', cursor: 0 }],
            truncated: false,
            has_more: false,
          });
        }
        localFallbackFetches += 1;
        return Response.json({ ok: true, cursor: 0, events: [], truncated: false, has_more: false });
      }
      if (url.pathname === '/v3/remote/sessions/local-pc/local-running') {
        localFallbackFetches += 1;
        return Response.json({ ok: true, cursor: 0, commands: [] });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub-running.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-run',
      initialTarget: { runnerId: 'cloud-1', hubSessionId: 'cloud-running' },
      onToast: () => {},
    }));

    // Initial mount loads snapshot + cloud-running history (which schedules a 900ms `pending-hist` retry)
    await vi.advanceTimersByTimeAsync(0);
    expect(cloudHistoryFetches).toBeGreaterThan(0);

    // Gateway enters 60s 429 cooldown while cloud-running remains online & running
    rateLimited = true;
    await mounted.get().refreshSnapshot({ silent: true });
    await vi.advanceTimersByTimeAsync(0);
    const fetchesAtCooldownStart = cloudHistoryFetches;

    // 1) Scheduled 900ms `pending-hist` retry fires during cooldown -> 0 extra cloud history fetches
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cloudHistoryFetches).toBe(fetchesAtCooldownStart);

    // 2) SSE `needsDetailReconcile` (120ms timer) fires during cooldown -> 0 extra cloud history fetches
    streamSpy.onRawFrames?.([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(cloudHistoryFetches).toBe(fetchesAtCooldownStart);

    // 3) Full 58s window covers ~16 ticks of the 3.5s `needsCatchUp` active-history interval -> 0 extra cloud fetches
    await vi.advanceTimersByTimeAsync(57_500);
    expect(cloudHistoryFetches).toBe(fetchesAtCooldownStart);

    // 4) Explicit user refresh (`forceFull = true`) is still allowed during cooldown
    await mounted.get().refreshActiveHistory(true);
    expect(cloudHistoryFetches).toBeGreaterThan(fetchesAtCooldownStart);

    // 5) Switching to a pure local-direct running session during cooldown still uses `osmat_snapshot=1` only
    //    and never falls through to cloud detail/events even if the local snapshot returns 404
    localSnapshotFetches = 0;
    localFallbackFetches = 0;
    mounted.get().selectRemoteSession('local-pc', 'local-running');
    await vi.advanceTimersByTimeAsync(0);
    expect(localSnapshotFetches).toBeGreaterThan(0);
    const snapshotsAfterSelect = localSnapshotFetches;
    localSnapshotAvailable = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(localSnapshotFetches).toBeGreaterThan(snapshotsAfterSelect);
    expect(localFallbackFetches).toBe(0);

    // 6) Switch back to cloud-running, let 60s cooldown expire, and verify automatic history poll recovery
    rateLimited = false;
    mounted.get().selectRemoteSession('cloud-1', 'cloud-running');
    await vi.advanceTimersByTimeAsync(0);
    const fetchesBeforeRecovery = cloudHistoryFetches;
    await vi.advanceTimersByTimeAsync(64_000);
    expect(cloudHistoryFetches).toBeGreaterThan(fetchesBeforeRecovery);

    mounted.unmount();
  });

  it('preserves longer active deadlines monotonically, keeps cooldown on offline errors without Retry-After, and floors poll delay at baseDelayMs', () => {
    const tracker = createRateLimitCooldownTracker(300_000);
    const now = 2_000_000;

    // 1) Monotonic deadline preservation in record()
    expect(tracker.record('ep-1', 60_000, now)).toBe(now + 60_000);
    expect(tracker.record('ep-1', 5_000, now + 10_000)).toBe(now + 60_000);
    expect(tracker.record('ep-1', 0, now + 10_000)).toBe(now + 60_000);
    expect(tracker.record('ep-1', null, now + 10_000)).toBe(now + 60_000);
    expect(tracker.record('ep-1', 90_000, now + 10_000)).toBe(now + 100_000);

    // 2) syncRateLimitFromFeedback keeps active 429 cooldown on offline errors & pending, clears on recovery
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const syncTracker = createRateLimitCooldownTracker(300_000);
    syncRateLimitFromFeedback(syncTracker, 'ep-sync', { pending: false, offline: true, retryAfterMs: 60_000 });
    expect(syncTracker.getRetryUntilMs('ep-sync', now)).toBe(now + 60_000);

    syncRateLimitFromFeedback(syncTracker, 'ep-sync', { pending: false, offline: true });
    expect(syncTracker.getRetryUntilMs('ep-sync', now)).toBe(now + 60_000);

    syncRateLimitFromFeedback(syncTracker, 'ep-sync', { pending: true, offline: false });
    expect(syncTracker.getRetryUntilMs('ep-sync', now)).toBe(now + 60_000);

    syncRateLimitFromFeedback(syncTracker, 'ep-sync', { pending: false, offline: false });
    expect(syncTracker.isCoolingDown('ep-sync', now)).toBe(false);

    // 3) resolveRateLimitedPollDelayMs enforces Math.max(baseDelayMs, remainingMs) so Retry-After: 1s never amplifies polling
    const pollTracker = createRateLimitCooldownTracker(300_000);
    pollTracker.record('ep-poll', 1_000, now);
    expect(resolveRateLimitedPollDelayMs(pollTracker, 'ep-poll', 20_000, now)).toBe(20_000);
    expect(resolveRateLimitedPollDelayMs(pollTracker, 'ep-poll', 24_000, now)).toBe(24_000);
    pollTracker.record('ep-poll', 60_000, now);
    expect(resolveRateLimitedPollDelayMs(pollTracker, 'ep-poll', 20_000, now)).toBe(60_000);
  });

  it('forwards localOnly on throttled trailing /hello retries, blocks cloud /hello during 429 cooldown, and resumes after expiry', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let rateLimited = true;
    const localHelloUrls: string[] = [];
    const cloudHelloUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname === '/v3/remote/sessions') {
        if (rateLimited) {
          return Response.json({
            ok: true, local_direct: true, gateway_unavailable: true, gateway_status: 429,
            gateway_error: 'rate_limited', gateway_auth_error: false, gateway_retry_after_ms: 60_000,
            runners: [{ runner_id: 'runner-local', local_direct: true, online: true }],
            sessions: [],
          });
        }
        return Response.json({
          ok: true, cursor: 88,
          runners: [{ runner_id: 'runner-local', local_direct: true, online: true }, { runner_id: 'cloud-1', online: true }],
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
      agentHubBaseUrl: 'https://hub-hello-429.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-hello-429',
      onToast: () => {},
    }));

    await vi.advanceTimersByTimeAsync(0);
    expect(localHelloUrls.length).toBe(1);
    expect(cloudHelloUrls).toEqual([]);

    // Rapid localOnly hydration cycles within HELLO_READY_THROTTLE_MS (1500ms) schedule trailing retries
    for (let i = 0; i < 3; i += 1) {
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(100);
      await mounted.get().refreshSnapshot({ silent: true });
      await vi.advanceTimersByTimeAsync(1_700);
    }
    expect(localHelloUrls.length).toBeGreaterThanOrEqual(4);
    expect(cloudHelloUrls).toEqual([]);

    // Non-local SSE-triggered /hello is blocked while 429 cooldown is active
    streamSpy.onReady?.(['cloud-1']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cloudHelloUrls).toEqual([]);

    // After 60s cooldown expiry, normal cloud /hello resumes
    rateLimited = false;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(cloudHelloUrls).toContain('/v3/remote/runners/cloud-1/hello');

    mounted.unmount();
  });
});
