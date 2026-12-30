/**
 * Regression tests for arming `cursorRegressionRef` inside `onWake` (`agentHubStreamSync.ts`).
 * Covers gateway restart cursor regression during background suspension, normal foreground wake,
 * and out-of-order pre-sleep snapshot superseding.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope, SnapshotBindingUpdate } from '../src/lib/agenthubRemoteClient';
import { bindRateLimitCooldown, createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { createAuthPauseGuard } from '../src/lib/remoteStreamGuard';
import {
  resolveGatewaySnapshotFeedback,
  type GatewayCursorRegressionState,
} from '../src/state/agentHubGatewayFeedback';
import { createSnapshotRequestRunner } from '../src/state/agentHubSnapshot';
import { startAgentHubStreamSync } from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';

interface EventTargetHost {
  addEventListener: (type: string, cb: EventListener) => void;
  removeEventListener: (type: string, cb: EventListener) => void;
  dispatchEvent: (event: Event) => boolean;
}

function createEventTargetHost(): EventTargetHost {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener(type, cb) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(event) {
      for (const cb of [...(listeners.get(event.type) ?? [])]) {
        cb(event);
      }
      return true;
    },
  };
}

function setupDom(origin = 'https://gateway.example.test') {
  const winHost = createEventTargetHost();
  const docHost = createEventTargetHost();
  let hidden = false;
  const mockWin = {
    ...winHost,
    location: {
      href: `${origin}/`,
      hostname: new URL(origin).hostname,
      protocol: 'https:',
      origin,
      port: '',
      pathname: '/',
    },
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

function encodeBindingSseFrame(cursor: number, turnId: string): Uint8Array {
  return new TextEncoder().encode(
    `id: ${cursor}\nevent: message\ndata: ${JSON.stringify({
      cursor,
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: 'prov-1',
            workspace_path: '/work/project',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: turnId,
          },
        },
      },
    })}\n\n`,
  );
}

function encodeReadySseFrame(cursor: number): Uint8Array {
  return new TextEncoder().encode(
    `id: ${cursor}\nevent: message\ndata: ${JSON.stringify({
      cursor,
      runner_id: 'r1',
      payload: { type: 'ready' },
    })}\n\n`,
  );
}

interface HarnessOptions {
  endpointKey?: string;
  timersRef?: { current: ReturnType<typeof createTimerBag> };
  preCooldownMs?: number;
}

function createHarness(initialCursor: number, opts: HarnessOptions = {}) {
  const endpointKey = opts.endpointKey ?? 'ep-wake';
  const globalCursorRef = { current: initialCursor };
  const snapshotCursorRef = { current: initialCursor };
  const cursorRegressionRef: { current: GatewayCursorRegressionState } = {
    current: { armed: false, regressedWatermark: null },
  };
  const activeTargetRef = { current: { runnerId: 'r1', hubSessionId: 'hub-1' } };
  const activeEventsRef = { current: [] as RemoteEventEnvelope[] };
  const activeEventsOwnerKeyRef = { current: null as string | null };
  const streamStateRef = { current: 'disconnected' as 'connected' | 'disconnected' };
  const backoffAttemptRef = { current: 0 };
  const authGuardRef = { current: createAuthPauseGuard() };
  const rateLimitRef = { current: createRateLimitCooldownTracker() };
  if (opts.preCooldownMs && opts.preCooldownMs > 0) {
    bindRateLimitCooldown(rateLimitRef.current, endpointKey).onRateLimited(opts.preCooldownMs);
  }
  const timersRef = opts.timersRef ?? { current: createTimerBag() };
  const ownsTimersRef = !opts.timersRef;
  const preloader = {
    resync: vi.fn(),
    accept: vi.fn(),
    clear: vi.fn(),
    update: vi.fn(),
    warm: vi.fn(),
    waitInFlight: vi.fn(async () => false),
  };
  const appliedBindings: SnapshotBindingUpdate[] = [];
  const applyBindings = vi.fn((updates: SnapshotBindingUpdate[]) => {
    appliedBindings.push(...updates);
  });
  const hydrateRunnerHello = vi.fn();
  const feedbackResults: Array<ReturnType<typeof resolveGatewaySnapshotFeedback>> = [];
  const snapshotRunner = createSnapshotRequestRunner(() => 1);
  const refreshSnapshot = vi.fn(async () => {
    await snapshotRunner.read(
      false,
      () => ({ cursor: globalCursorRef.current, runners: [], sessions: [] }),
      (snap) => {
        const feedback = resolveGatewaySnapshotFeedback({
          gateway: snap.gateway,
          error: snap.error,
          currentBackoffAttempt: backoffAttemptRef.current,
          currentGlobalCursor: globalCursorRef.current,
          currentSnapshotCursor: snapshotCursorRef.current,
          incomingCursor: snap.cursor,
          regression: cursorRegressionRef.current,
        });
        feedbackResults.push(feedback);
        globalCursorRef.current = feedback.nextGlobalCursor;
        snapshotCursorRef.current = feedback.nextSnapshotCursor;
      },
    );
  });
  const refreshActiveHistory = vi.fn(async () => {});

  const stop = startAgentHubStreamSync({
    endpointKey,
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
    applyBindings,
    commitActiveEvents: () => {},
    hydrateRunnerHello,
    refreshSnapshot,
    refreshActiveHistory,
    setStreamState: () => {},
    setOptimisticPrompts: () => {},
    setGlobalApprovals: () => {},
    setGlobalQuestions: () => {},
  });

  return {
    globalCursorRef,
    snapshotCursorRef,
    cursorRegressionRef,
    timersRef,
    preloader,
    appliedBindings,
    applyBindings,
    hydrateRunnerHello,
    feedbackResults,
    refreshSnapshot,
    refreshActiveHistory,
    stop,
    cleanup() {
      stop();
      snapshotRunner.abort();
      if (ownsTimersRef) timersRef.current.clearAll();
    },
  };
}

describe('onWake cursor regression arming', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resets regressed cursor on first wake snapshot after gateway restart, accepts post-restart SSE binding at cursor 13, and avoids duplicate wake snapshot storm', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom();

    let streamAttempt = 0;
    let snapshotHttpCalls = 0;
    let postRestartStreamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/v3/remote/stream')) {
          streamAttempt += 1;
          const attempt = streamAttempt;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              if (attempt === 1) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'id: 500\nevent: message\ndata: {"cursor":500,"runner_id":"r1","payload":{"ok":true}}\n\n',
                  ),
                );
              } else {
                // Reconnected SSE after gateway restart (replayableReconnect: true on stream open)
                postRestartStreamController = controller;
              }
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.includes('/v3/remote/sessions')) {
          snapshotHttpCalls += 1;
          return Response.json({ ok: true, cursor: 12, runners: [], sessions: [] }, { status: 200 });
        }
        return Response.json({ ok: true }, { status: 200 });
      }),
    );

    const h = createHarness(500);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(streamAttempt).toBe(1);
      // Simulate 10s background suspension across gateway restart (cursor 500 -> 12)
      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(10_000);
      h.refreshSnapshot.mockClear();
      h.refreshActiveHistory.mockClear();
      h.preloader.resync.mockClear();
      mockDoc.setHidden(false);

      // Wake snapshot resolves with cursor 12 and SSE revives within 5s (replayableReconnect: true)
      await vi.advanceTimersByTimeAsync(50);

      expect(h.snapshotCursorRef.current).toBe(12);
      expect(h.cursorRegressionRef.current.armed).toBe(false);
      expect(h.feedbackResults.at(-1)?.cursorReset).toBe(true);
      expect(streamAttempt).toBe(2);

      // 5s wake deduplication window suppresses replayableReconnect duplicate wake snapshot/history HTTP storm
      expect(snapshotHttpCalls).toBe(1);
      expect(h.refreshSnapshot).toHaveBeenCalledTimes(1);
      expect(h.refreshActiveHistory).toHaveBeenCalledTimes(1);
      expect(h.preloader.resync).toHaveBeenCalledTimes(1);

      // Post-restart SSE delivers binding frame at cursor 13
      expect(postRestartStreamController).not.toBeNull();
      postRestartStreamController!.enqueue(encodeBindingSseFrame(13, 'turn-post-restart'));
      await vi.advanceTimersByTimeAsync(20);

      expect(h.appliedBindings).toHaveLength(1);
      expect(h.appliedBindings[0]).toMatchObject({
        runnerId: 'r1',
        cursor: 13,
        binding: expect.objectContaining({ hub_session_id: 'hub-1', current_turn_id: 'turn-post-restart' }),
      });
      expect(h.globalCursorRef.current).toBe(13);
    } finally {
      h.cleanup();
    }
  });

  it('clears cursorRegressionRef.current.armed cleanly on normal wake without restart (500 -> 505)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom();

    let streamAttempt = 0;
    let snapshotHttpCalls = 0;
    let revivedController: ReadableStreamDefaultController<Uint8Array> | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/v3/remote/stream')) {
          streamAttempt += 1;
          const attempt = streamAttempt;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              if (attempt === 1) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'id: 500\nevent: message\ndata: {"cursor":500,"runner_id":"r1","payload":{"ok":true}}\n\n',
                  ),
                );
              } else {
                revivedController = controller;
              }
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.includes('/v3/remote/sessions')) {
          snapshotHttpCalls += 1;
          return Response.json({ ok: true, cursor: 505, runners: [], sessions: [] }, { status: 200 });
        }
        return Response.json({ ok: true }, { status: 200 });
      }),
    );

    const h = createHarness(500);
    try {
      await vi.advanceTimersByTimeAsync(20);
      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(10_000);
      h.refreshSnapshot.mockClear();
      h.refreshActiveHistory.mockClear();
      mockDoc.setHidden(false);
      await vi.advanceTimersByTimeAsync(50);

      expect(h.snapshotCursorRef.current).toBe(505);
      expect(h.globalCursorRef.current).toBe(505);
      expect(h.cursorRegressionRef.current.armed).toBe(false);
      expect(h.cursorRegressionRef.current.regressedWatermark).toBeNull();
      expect(h.feedbackResults.at(-1)?.cursorReset).toBeUndefined();

      revivedController!.enqueue(encodeBindingSseFrame(506, 'turn-506'));
      await vi.advanceTimersByTimeAsync(20);
      expect(h.appliedBindings).toHaveLength(1);
      expect(h.appliedBindings[0]?.cursor).toBe(506);
      expect(snapshotHttpCalls).toBe(1);
      expect(h.refreshSnapshot).toHaveBeenCalledTimes(1);
      expect(h.refreshActiveHistory).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('ignores an out-of-order pre-sleep snapshot response so it does not erroneously reset a newer cursor', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom();

    let snapshotRequestIndex = 0;
    let resolvePreSleepSnapshot: ((resp: Response) => void) | null = null;
    let resolveWakeSnapshot: ((resp: Response) => void) | null = null;
    let preSleepSignalAborted = false;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>((input, init) => {
        const url = String(input);
        if (url.includes('/v3/remote/stream')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'id: 500\nevent: message\ndata: {"cursor":500,"runner_id":"r1","payload":{"ok":true}}\n\n',
                ),
              );
            },
          });
          return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        }
        if (url.includes('/v3/remote/sessions')) {
          snapshotRequestIndex += 1;
          const idx = snapshotRequestIndex;
          return new Promise<Response>((resolve) => {
            if (idx === 1) {
              // Simulate a pre-sleep transport that records abort but still resolves late out-of-order
              init?.signal?.addEventListener('abort', () => {
                preSleepSignalAborted = true;
              }, { once: true });
              resolvePreSleepSnapshot = resolve;
            } else {
              resolveWakeSnapshot = resolve;
            }
          });
        }
        return Promise.resolve(Response.json({ ok: true }, { status: 200 }));
      }),
    );

    const h = createHarness(500);
    try {
      await vi.advanceTimersByTimeAsync(20);

      // Start an in-flight pre-sleep snapshot (will resolve late with stale cursor 480)
      const preSleepPromise = h.refreshSnapshot();
      await vi.advanceTimersByTimeAsync(10);
      expect(resolvePreSleepSnapshot).not.toBeNull();

      // Background suspend + foreground wake arms cursorRegressionRef and issues a newer wake snapshot
      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(10_000);
      mockDoc.setHidden(false);
      await vi.advanceTimersByTimeAsync(20);

      expect(preSleepSignalAborted).toBe(true);
      expect(resolveWakeSnapshot).not.toBeNull();

      // Late out-of-order pre-sleep response arrives first with cursor 480 -> must be ignored
      resolvePreSleepSnapshot!(Response.json({ ok: true, cursor: 480, runners: [], sessions: [] }, { status: 200 }));
      await preSleepPromise;
      await vi.advanceTimersByTimeAsync(10);

      expect(h.snapshotCursorRef.current).toBe(500);
      expect(h.globalCursorRef.current).toBe(500);
      expect(h.feedbackResults).toHaveLength(0);

      // Fresh wake snapshot resolves with cursor 505 -> advances cleanly without cursor reset
      resolveWakeSnapshot!(Response.json({ ok: true, cursor: 505, runners: [], sessions: [] }, { status: 200 }));
      await vi.advanceTimersByTimeAsync(20);

      expect(h.snapshotCursorRef.current).toBe(505);
      expect(h.globalCursorRef.current).toBe(505);
      expect(h.cursorRegressionRef.current.armed).toBe(false);
      expect(h.feedbackResults).toHaveLength(1);
      expect(h.feedbackResults[0]?.cursorReset).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('accepts a post-wake ": cursor" rollback heartbeat inside the 5s window and delivers post-restart frames', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom();

    let gatewayCursor = 500;
    let resolveInitialStream: ((resp: Response) => void) | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.includes('/v3/remote/stream')) {
          return new Promise<Response>((resolve) => {
            resolveInitialStream = resolve;
          });
        }
        if (url.includes('/v3/remote/sessions')) {
          return Promise.resolve(
            Response.json({ ok: true, cursor: gatewayCursor, runners: [], sessions: [] }, { status: 200 }),
          );
        }
        return Promise.resolve(Response.json({ ok: true }, { status: 200 }));
      }),
    );

    const h = createHarness(500);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(resolveInitialStream).not.toBeNull();

      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(10_000);
      h.refreshSnapshot.mockClear();
      h.refreshActiveHistory.mockClear();
      h.preloader.resync.mockClear();
      mockDoc.setHidden(false);
      await vi.advanceTimersByTimeAsync(20);
      expect(h.refreshSnapshot).toHaveBeenCalledTimes(1);

      // Stream opens for the first time inside the 5s post-wake window (onConnected(true), no replayableReconnect)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      resolveInitialStream!(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      await vi.advanceTimersByTimeAsync(20);
      expect(streamController).not.toBeNull();

      // Gateway restarts and emits ": cursor 12" rollback heartbeat (meta === undefined) inside the 5s wake window
      gatewayCursor = 12;
      streamController!.enqueue(new TextEncoder().encode(': cursor 12\n\n'));
      await vi.advanceTimersByTimeAsync(30);

      expect(h.refreshSnapshot).toHaveBeenCalledTimes(2);
      expect(h.refreshActiveHistory).toHaveBeenCalledTimes(2);
      expect(h.preloader.resync).toHaveBeenCalledTimes(2);
      expect(h.snapshotCursorRef.current).toBe(12);
      expect(h.feedbackResults.at(-1)?.cursorReset).toBe(true);

      // Post-restart SSE binding at cursor 13 must be accepted instead of dropped
      streamController!.enqueue(encodeBindingSseFrame(13, 'turn-after-rollback'));
      await vi.advanceTimersByTimeAsync(20);

      expect(h.appliedBindings).toHaveLength(1);
      expect(h.appliedBindings[0]).toMatchObject({
        runnerId: 'r1',
        cursor: 13,
        binding: expect.objectContaining({ hub_session_id: 'hub-1', current_turn_id: 'turn-after-rollback' }),
      });
    } finally {
      h.cleanup();
    }
  });

  it('cancels hello-bind, hello, reconcile, and sse-cooldown timers on cleanup while preserving unrelated timers', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    setupDom();

    let streamFetchCalls = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/v3/remote/stream')) {
          streamFetchCalls += 1;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ ok: true }, { status: 200 });
      }),
    );

    const sharedTimersRef = { current: createTimerBag() };
    const unrelatedFired = vi.fn();
    sharedTimersRef.current.schedule('unrelated:store-timer', unrelatedFired, 200);

    const hActive = createHarness(500, { endpointKey: 'ep-active', timersRef: sharedTimersRef });
    const hCooldown = createHarness(500, {
      endpointKey: 'ep-cooldown',
      timersRef: sharedTimersRef,
      preCooldownMs: 500,
    });
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(streamFetchCalls).toBe(1);
      expect(streamController).not.toBeNull();

      // Schedule hello-bind:* (1200ms), hello:* (150ms), and reconcile:* (120ms)
      streamController!.enqueue(encodeBindingSseFrame(501, 'turn-501'));
      streamController!.enqueue(encodeReadySseFrame(502));
      await vi.advanceTimersByTimeAsync(20);

      // Dispose both instances before any owned timer fires
      hActive.stop();
      hCooldown.stop();

      // Advance past all owned delays (120ms, 150ms, 500ms, 1200ms) and unrelated delay (200ms)
      await vi.advanceTimersByTimeAsync(1_500);

      expect(hActive.hydrateRunnerHello).not.toHaveBeenCalled();
      expect(hActive.refreshActiveHistory).not.toHaveBeenCalled();
      expect(streamFetchCalls).toBe(1);
      expect(unrelatedFired).toHaveBeenCalledTimes(1);
    } finally {
      hActive.cleanup();
      hCooldown.cleanup();
      sharedTimersRef.current.clearAll();
    }
  });

  it('passes N=50 deterministic regression trials for post-wake rollback acceptance and dispose timer cleanup', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    let rollbackAcceptedCount = 0;
    let droppedPostRestartFrames = 0;
    let leakedTimerCallbacks = 0;
    let unrelatedPreservedCount = 0;

    for (let trial = 0; trial < 50; trial += 1) {
      const { mockDoc } = setupDom();
      let gatewayCursor = 500;
      let resolveStream: ((resp: Response) => void) | null = null;
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      let streamFetches = 0;

      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>((input) => {
          const url = String(input);
          if (url.includes('/v3/remote/stream')) {
            streamFetches += 1;
            return new Promise<Response>((resolve) => {
              resolveStream = resolve;
            });
          }
          if (url.includes('/v3/remote/sessions')) {
            return Promise.resolve(
              Response.json({ ok: true, cursor: gatewayCursor, runners: [], sessions: [] }, { status: 200 }),
            );
          }
          return Promise.resolve(Response.json({ ok: true }, { status: 200 }));
        }),
      );

      const sharedTimersRef = { current: createTimerBag() };
      const unrelatedFired = vi.fn();
      const h = createHarness(500, { endpointKey: `ep-trial-${trial}`, timersRef: sharedTimersRef });
      const hCooldown = createHarness(500, {
        endpointKey: `ep-cool-${trial}`,
        timersRef: sharedTimersRef,
        preCooldownMs: 400,
      });

      try {
        await vi.advanceTimersByTimeAsync(10);
        mockDoc.setHidden(true);
        await vi.advanceTimersByTimeAsync(10_000);
        mockDoc.setHidden(false);
        await vi.advanceTimersByTimeAsync(10);

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
          },
        });
        resolveStream!(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        await vi.advanceTimersByTimeAsync(10);

        gatewayCursor = 12;
        controllerRef!.enqueue(new TextEncoder().encode(': cursor 12\n\n'));
        await vi.advanceTimersByTimeAsync(20);
        if (h.snapshotCursorRef.current === 12) rollbackAcceptedCount += 1;

        controllerRef!.enqueue(encodeBindingSseFrame(13, `turn-${trial}`));
        await vi.advanceTimersByTimeAsync(10);
        if (h.appliedBindings.length !== 1) droppedPostRestartFrames += 1;

        // Schedule hello-bind, hello, reconcile, and unrelated timer then dispose immediately
        h.hydrateRunnerHello.mockClear();
        h.refreshActiveHistory.mockClear();
        sharedTimersRef.current.schedule(`unrelated:${trial}`, unrelatedFired, 200);
        controllerRef!.enqueue(encodeReadySseFrame(14));
        await vi.advanceTimersByTimeAsync(10);

        h.stop();
        hCooldown.stop();
        await vi.advanceTimersByTimeAsync(1_500);

        if (
          h.hydrateRunnerHello.mock.calls.length > 0 ||
          h.refreshActiveHistory.mock.calls.length > 0 ||
          streamFetches > 1
        ) {
          leakedTimerCallbacks += 1;
        }
        if (unrelatedFired.mock.calls.length === 1) unrelatedPreservedCount += 1;
      } finally {
        h.cleanup();
        hCooldown.cleanup();
        sharedTimersRef.current.clearAll();
      }
    }

    expect(rollbackAcceptedCount).toBe(50);
    expect(droppedPostRestartFrames).toBe(0);
    expect(leakedTimerCallbacks).toBe(0);
    expect(unrelatedPreservedCount).toBe(50);
  });
});
