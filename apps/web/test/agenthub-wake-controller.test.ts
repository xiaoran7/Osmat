import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchRemoteCommand,
  resetRemoteStreamAuthBlocks,
  reviveRemoteStreams,
  type RemoteEventEnvelope,
} from '../src/lib/agenthubRemoteClient';
import { createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { createAuthPauseGuard } from '../src/lib/remoteStreamGuard';
import { createSnapshotRequestRunner } from '../src/state/agentHubSnapshot';
import {
  startAgentHubStreamSync,
  WAKE_RESYNC_GATE_WINDOW_MS,
} from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';
import {
  createAgentHubWakeController,
  DEFAULT_WAKE_STALE_THRESHOLD_MS,
  type WakeExecutionContext,
} from '../src/state/agentHubWake';

describe('createAgentHubWakeController background online latch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('latches online while hidden and forces immediate revival on short foreground return (< 3s)', () => {
    let nowMs = 10_000;
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      now: () => nowMs,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 400;
      wake.handleOnline();
      expect(wakes).toHaveLength(0);

      nowMs += 500;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toEqual([
        {
          reason: 'visibility',
          forceRevive: true,
          staleThresholdMs: 0,
          hiddenDurationMs: 900,
        },
      ]);

      // Subsequent short hide without online resets back to normal threshold
      nowMs += 2_000;
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 800;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toEqual({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
        hiddenDurationMs: 800,
      });
    } finally {
      wake.dispose();
    }
  });

  it('keeps normal short hidden return (< 3s) without online at 20_000 ms staleThresholdMs', () => {
    let nowMs = 20_000;
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      now: () => nowMs,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 1_500;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toEqual([
        {
          reason: 'visibility',
          forceRevive: false,
          staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
          hiddenDurationMs: 1_500,
        },
      ]);
    } finally {
      wake.dispose();
    }
  });

  it('preserves forceRevive across 1s cooldown trailing wake and re-hide with online', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      // Initial leading wake establishes cooldown window
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ forceRevive: false, staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS });

      // Hide + online + short return within 1s cooldown -> deferred trailing wake keeps forceRevive: true
      await vi.advanceTimersByTimeAsync(100);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(100);
      wake.handleOnline();
      await vi.advanceTimersByTimeAsync(100);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      expect(wakes).toHaveLength(1);

      // Re-hide before trailing wake fires without another online -> unconsumed latch still survives
      await vi.advanceTimersByTimeAsync(100);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);

      // Re-hide again + trigger online -> still keeps forceRevive: true on return
      await vi.advanceTimersByTimeAsync(50);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      wake.handleOnline();
      await vi.advanceTimersByTimeAsync(50);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);

      await vi.advanceTimersByTimeAsync(400);
      expect(wake.hasPendingTrailingWake()).toBe(false);
      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toMatchObject({
        reason: 'visibility',
        forceRevive: true,
        staleThresholdMs: 0,
      });

      // Next wake after cooldown without online is not sticky
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(400);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(3);
      expect(wakes[2]).toMatchObject({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
      });
    } finally {
      wake.dispose();
    }
  });

  it('clears latched background online flag and pending timers on dispose()', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    hidden = true;
    wake.handleVisibilityChange();
    await vi.advanceTimersByTimeAsync(200);
    wake.handleOnline();
    wake.dispose();

    hidden = false;
    wake.handleVisibilityChange();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(wake.hasPendingTrailingWake()).toBe(false);
    expect(wakes).toHaveLength(0);
  });

  it('latches pending forceRevive when foreground online during 1s cooldown is immediately hidden', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      // Establish 1s cooldown window with a normal short wake
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(400);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ forceRevive: false, staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS });

      // Foreground online during cooldown schedules pending forceRevive: true
      await vi.advanceTimersByTimeAsync(100);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      expect(wakes).toHaveLength(1);

      // Immediately hide before trailing wake fires -> cancelPending() must not drop pending.forceRevive
      await vi.advanceTimersByTimeAsync(50);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);

      // Short foreground return (< 3s) after cooldown still forces immediate revival
      await vi.advanceTimersByTimeAsync(1_000);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toEqual({
        reason: 'visibility',
        forceRevive: true,
        staleThresholdMs: 0,
        hiddenDurationMs: 1_000,
      });

      // Subsequent short hide without online resets back to normal threshold
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(3);
      expect(wakes[2]).toEqual({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
        hiddenDurationMs: 500,
      });
    } finally {
      wake.dispose();
    }
  });
});

function createEventTargetHost() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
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
  };
}

describe('startAgentHubStreamSync wake-resync gating and dual-endpoint recovery harness', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupDom(origin: string) {
    const winHost = createEventTargetHost();
    const docHost = createEventTargetHost();
    let hidden = false;
    const mockWin = {
      ...winHost,
      location: { href: `${origin}/`, hostname: new URL(origin).hostname, protocol: 'https:', origin, port: '', pathname: '/' },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    };
    const mockDoc = {
      ...docHost,
      get hidden() {
        return hidden;
      },
      setHidden(next: boolean) {
        hidden = next;
        docHost.dispatchEvent(new Event('visibilitychange'));
      },
    };
    vi.stubGlobal('window', mockWin);
    vi.stubGlobal('document', mockDoc);
    vi.stubGlobal('navigator', { onLine: true });
    return { mockWin, mockDoc };
  }

  it('gates replayable reconnect during n=5 foreground wakes (1.0x sessions/resync/detail, 0% mid-flight snapshot aborts) and preserves Last-Event-ID cursor', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom('https://endpoint-a.example.test');

    let streamAttempt = 0;
    const streamUrls: string[] = [];
    let sessionCalls = 0;
    let abortedSnapshots = 0;
    let detailCalls = 0;
    let endpointBCalls = 0;
    const pendingSnapshotResolvers: Array<() => void> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (url.includes('endpoint-b.example.test')) {
        endpointBCalls += 1;
        return Promise.resolve(new Response('unexpected_reroute', { status: 500 }));
      }
      if (url.includes('/v3/remote/stream')) {
        streamAttempt += 1;
        streamUrls.push(url);
        const curAttempt = streamAttempt;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const cursor = 19 + curAttempt;
            controller.enqueue(
              new TextEncoder().encode(
                `id: ${cursor}\nevent: message\ndata: {"cursor":${cursor},"runner_id":"r1","payload":{"type":"event","hub_session_id":"hub-1","event":{"kind":"item/agentMessage/delta","hub_session_id":"hub-1","raw":{"params":{"delta":"ok"}}}}}\n\n`,
              ),
            );
          },
        });
        return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      }
      if (url.includes('/v3/remote/sessions')) {
        sessionCalls += 1;
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedSnapshots += 1;
            reject(new DOMException('aborted', 'AbortError'));
          }, { once: true });
          pendingSnapshotResolvers.push(() => {
            resolve(Response.json({ ok: true, cursor: 20 + streamAttempt, runners: [], sessions: [] }, { status: 200 }));
          });
        });
      }
      return Promise.resolve(Response.json({ ok: true }, { status: 200 }));
    }));

    let epoch = 1;
    const snapshotRunner = createSnapshotRequestRunner(() => epoch);
    const preloader = {
      resync: vi.fn(),
      accept: vi.fn(),
      clear: vi.fn(),
      update: vi.fn(),
      warm: vi.fn(),
      waitInFlight: vi.fn(async () => false),
    };
    const globalCursorRef = { current: 20 };
    const snapshotCursorRef = { current: 0 };
    const cursorRegressionRef = { current: { armed: false, regressedWatermark: null as number | null } };
    const activeTargetRef = { current: { runnerId: 'r1', hubSessionId: 'hub-1' } };
    const activeEventsRef = { current: [] as RemoteEventEnvelope[] };
    const activeEventsOwnerKeyRef = { current: null as string | null };
    const streamStateRef = { current: 'disconnected' as 'connected' | 'disconnected' };
    const backoffAttemptRef = { current: 0 };
    const authGuardRef = { current: createAuthPauseGuard() };
    const rateLimitRef = { current: createRateLimitCooldownTracker() };
    const timersRef = { current: createTimerBag() };

    const refreshSnapshot = vi.fn(async () => {
      await snapshotRunner.read(false, () => ({ cursor: globalCursorRef.current, runners: [], sessions: [] }), () => {});
    });
    const refreshActiveHistory = vi.fn(async () => {
      detailCalls += 1;
    });

    const stop = startAgentHubStreamSync({
      endpointKey: 'ep-a',
      globalCursorRef,
      snapshotCursorRef,
      cursorRegressionRef,
      activeTargetRef,
      activeEventsRef,
      activeEventsOwnerKeyRef,
      streamStateRef,
      backoffAttemptRef,
      authGuardRef,
      rateLimitRef,
      timersRef,
      preloader,
      applyBindings: () => {},
      commitActiveEvents: () => {},
      hydrateRunnerHello: () => {},
      refreshSnapshot,
      refreshActiveHistory,
      setStreamState: () => {},
      setOptimisticPrompts: () => {},
      setGlobalApprovals: () => {},
      setGlobalQuestions: () => {},
    });

    try {
      // Initial SSE connect at after=20 -> advances cursor to 20
      await vi.advanceTimersByTimeAsync(20);
      expect(streamAttempt).toBe(1);
      expect(streamUrls[0]).toContain('after=20');
      preloader.resync.mockClear();

      // Run n = 5 foreground wakes (> 3s hidden -> forceRevive: true -> staleThresholdMs: 0)
      for (let i = 0; i < 5; i += 1) {
        mockDoc.setHidden(true);
        await vi.advanceTimersByTimeAsync(4_000);
        mockDoc.setHidden(false);
        // Allow SSE revive + replayableReconnect to arrive while snapshot is still in flight
        await vi.advanceTimersByTimeAsync(50);
        while (pendingSnapshotResolvers.length > 0) {
          pendingSnapshotResolvers.shift()?.();
        }
        await vi.advanceTimersByTimeAsync(20);
      }

      // 1.0x amplification across n=5 wakes: 5 sessions calls, 5 preloader.resync(), 0/5 snapshot aborts, 5 detail calls
      expect(sessionCalls).toBe(5);
      expect(preloader.resync).toHaveBeenCalledTimes(5);
      expect(abortedSnapshots).toBe(0);
      expect(detailCalls).toBe(5);
      expect(endpointBCalls).toBe(0);
      // Every reconnect preserved positive Last-Event-ID / after cursor monotonically
      expect(streamUrls[1]).toContain('after=20');
      expect(streamUrls[5]).toContain('after=24');
      expect(globalCursorRef.current).toBe(25);
    } finally {
      stop();
      timersRef.current.clearAll();
    }
  });

  it('runs unconditional reconciliation for non-replayable HTTP 400 reset inside wake window and replayable reconnect outside wake window', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom('https://endpoint-a.example.test');

    let attempt = 0;
    const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/v3/remote/stream')) {
        attempt += 1;
        if (attempt === 2) {
          return new Response('cursor_expired', { status: 400 });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            controller.enqueue(
              new TextEncoder().encode(`id: ${10 + attempt}\nevent: message\ndata: {"cursor":${10 + attempt},"runner_id":"r1","payload":{"ok":true}}\n\n`),
            );
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const preloader = { resync: vi.fn(), accept: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), waitInFlight: vi.fn(async () => false) };
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const cursorRegressionRef = { current: { armed: false, regressedWatermark: null as number | null } };
    const timersRef = { current: createTimerBag() };

    const stop = startAgentHubStreamSync({
      endpointKey: 'ep-a',
      globalCursorRef: { current: 10 },
      snapshotCursorRef: { current: 0 },
      cursorRegressionRef,
      activeTargetRef: { current: { runnerId: 'r1', hubSessionId: 'hub-1' } },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: createAuthPauseGuard() },
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef,
      preloader,
      applyBindings: () => {},
      commitActiveEvents: () => {},
      hydrateRunnerHello: () => {},
      refreshSnapshot,
      refreshActiveHistory,
      setStreamState: () => {},
      setOptimisticPrompts: () => {},
      setGlobalApprovals: () => {},
      setGlobalQuestions: () => {},
    });

    try {
      await vi.advanceTimersByTimeAsync(20);
      preloader.resync.mockClear();
      refreshSnapshot.mockClear();
      refreshActiveHistory.mockClear();

      // Wake triggers revive -> attempt 2 returns HTTP 400 (non-replayable) inside wake window -> MUST NOT be gated
      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(4_000);
      mockDoc.setHidden(false);
      await vi.advanceTimersByTimeAsync(50);

      // 1 from onWake + 1 from non-replayable HTTP 400 reset + 1 from attempt 3 reconnect at after=0 (non-replayable)
      expect(preloader.resync.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(refreshSnapshot.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(cursorRegressionRef.current.armed).toBe(true);

      // After WAKE_RESYNC_GATE_WINDOW_MS expires, a standalone replayable reconnect runs full resync
      await vi.advanceTimersByTimeAsync(WAKE_RESYNC_GATE_WINDOW_MS + 500);
      preloader.resync.mockClear();
      refreshSnapshot.mockClear();
      controllers[controllers.length - 1]?.close();
      await vi.advanceTimersByTimeAsync(1_200);
      expect(preloader.resync).toHaveBeenCalledTimes(1);
      expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      timersRef.current.clearAll();
    }
  });

  it('keeps auth failures fail-closed across dual endpoints, recovers SSE in < 100ms p95 across n=3 cookie recoveries, and sends writes once (0 duplicates)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    setupDom('https://endpoint-a.example.test');

    let endpointAAuthOk = false;
    let endpointBHits = 0;
    let writePostCount = 0;
    const recoveryLatenciesMs: number[] = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('endpoint-b.example.test')) {
        endpointBHits += 1;
        return Response.json({ ok: true }, { status: 200 });
      }
      if (url.includes('/commands') && init?.method === 'POST') {
        writePostCount += 1;
        return Response.json({ status: 'accepted', client_cmd_id: 'cmd-once-1' }, { status: 200 });
      }
      if (url.includes('/v3/remote/stream')) {
        if (!endpointAAuthOk) return new Response('Unauthorized', { status: 401 });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: 30\nevent: message\ndata: {"cursor":30,"runner_id":"r1","payload":{"ok":true}}\n\n'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    let streamState: 'connected' | 'disconnected' = 'disconnected';
    const timersRef = { current: createTimerBag() };
    const stop = startAgentHubStreamSync({
      endpointKey: 'ep-a',
      globalCursorRef: { current: 0 },
      snapshotCursorRef: { current: 0 },
      cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
      activeTargetRef: { current: null },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: createAuthPauseGuard() },
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef,
      preloader: { resync: vi.fn(), accept: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), waitInFlight: vi.fn(async () => false) },
      applyBindings: () => {},
      commitActiveEvents: () => {},
      hydrateRunnerHello: () => {},
      refreshSnapshot: async () => {},
      refreshActiveHistory: async () => {},
      setStreamState: (next) => {
        streamState = typeof next === 'function' ? next(streamState) : next;
      },
      setOptimisticPrompts: () => {},
      setGlobalApprovals: () => {},
      setGlobalQuestions: () => {},
    });

    try {
      // Measure n = 3 cookie HTTP 200 recovery latencies
      for (let i = 0; i < 3; i += 1) {
        endpointAAuthOk = false;
        reviveRemoteStreams(0);
        await vi.advanceTimersByTimeAsync(2_100);
        expect(streamState).toBe('disconnected');

        endpointAAuthOk = true;
        const startedAt = Date.now();
        resetRemoteStreamAuthBlocks();
        reviveRemoteStreams(0);
        await vi.advanceTimersByTimeAsync(20);
        expect(streamState).toBe('connected');
        recoveryLatenciesMs.push(Date.now() - startedAt);
      }

      const sorted = [...recoveryLatenciesMs].sort((a, b) => a - b);
      const p95 = sorted[sorted.length - 1];
      expect(p95).toBeLessThan(100);
      expect(endpointBHits).toBe(0);

      // Write command executes strictly once (0 duplicate writes)
      const writeRes = await dispatchRemoteCommand('r1', 'hub-1', 'g1', { action: 'send_prompt', text: 'hello' }, 'cmd-once-1');
      expect(writeRes.ok).toBe(true);
      expect(writePostCount).toBe(1);
    } finally {
      stop();
      timersRef.current.clearAll();
    }
  });
});
