/**
 * Behavioral regression tests for cookie-auth 401 SSE stream recovery,
 * bounded 45s probing, auth-unpause snapshot/history recovery, and pauseAuth cleanup.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import {
  createAuthPauseGuard,
  createGuardedStreamFetch,
  HUB_TOKEN_READY_EVENT,
  subscribeAuthUnpause,
} from '../src/lib/remoteStreamGuard';
import { cancelPendingHistoryOnAuthPause } from '../src/state/agentHubHistory';
import { createTimerBag } from '../src/state/ephemeralStores';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';

function createMockWindow() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) {
        if (typeof listener === 'function') listener(event);
        else listener.handleEvent(event);
      }
      return true;
    },
  };
}

function createSseResponse(cursor: number): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(`id: ${cursor}\nevent: message\ndata: {"cursor":${cursor},"runner_id":"r1","payload":{"ok":true}}\n\n`),
      );
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('cookie-auth 401 SSE recovery and auth-unpause history refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('(a) cookie-auth 401 pauses for one 45s window then probes once and recovers on 200 OK', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('window', createMockWindow());

    const authGuard = createAuthPauseGuard();
    const refreshSnapshot = vi.fn();
    const refreshActiveHistory = vi.fn();
    const unsubRecovery = subscribeAuthUnpause(authGuard, () => {
      refreshSnapshot({ silent: true, forceHello: true });
      refreshActiveHistory(false, { background: true });
    });

    let fetchCount = 0;
    const baseFetch = vi.fn<typeof fetch>(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Response('Unauthorized', { status: 401 });
      }
      return createSseResponse(42);
    });

    const receivedIds: string[] = [];
    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      fetchImpl: createGuardedStreamFetch(baseFetch, {
        isAuthPaused: () => authGuard.isPaused(),
        onAuthStatus: (paused) => authGuard.setPaused(paused),
      }),
      onChange: (frames) => {
        for (const frame of frames) {
          if (frame.id) receivedIds.push(frame.id);
        }
      },
    });

    // Initial 401 pauses authGuard
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchCount).toBe(1);
    expect(authGuard.isPaused()).toBe(true);
    expect(refreshSnapshot).not.toHaveBeenCalled();
    expect(refreshActiveHistory).not.toHaveBeenCalled();

    // Must stay paused with no probe before 45s elapses
    await vi.advanceTimersByTimeAsync(44_000);
    expect(fetchCount).toBe(1);
    expect(authGuard.isPaused()).toBe(true);

    // At 45s window boundary, one bounded probe fires, receives 200 OK, unpauses authGuard, and triggers recovery
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetchCount).toBe(2);
    expect(authGuard.isPaused()).toBe(false);
    expect(receivedIds).toEqual(['42']);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledWith(false, { background: true });

    handle.close();
    unsubRecovery();
  });

  it('(b) repeated 401 stays rate-limited to one probe per 45s window', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('window', createMockWindow());

    const authGuard = createAuthPauseGuard();
    const fetchTimes: number[] = [];
    const baseFetch = vi.fn<typeof fetch>(async () => {
      fetchTimes.push(Date.now());
      return new Response('Unauthorized', { status: 401 });
    });

    const startMs = Date.now();
    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      fetchImpl: createGuardedStreamFetch(baseFetch, {
        isAuthPaused: () => authGuard.isPaused(),
        onAuthStatus: (paused) => authGuard.setPaused(paused),
      }),
      onChange: () => {},
    });

    // Advance 136 seconds: initial attempt at t~0, then at most 1 probe per 45s window (45s, 90s, 135s)
    await vi.advanceTimersByTimeAsync(136_000);
    expect(authGuard.isPaused()).toBe(true);
    expect(fetchTimes.length).toBeGreaterThanOrEqual(3);
    expect(fetchTimes.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < fetchTimes.length; i += 1) {
      expect(fetchTimes[i]! - fetchTimes[i - 1]!).toBeGreaterThanOrEqual(45_000);
    }
    expect(fetchTimes[0]! - startMs).toBeLessThan(1_000);

    handle.close();
  });

  it('(c) token-auth osmat:hub-token-ready resumes immediately and abort exits immediately', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    const authGuard = createAuthPauseGuard();
    const onUnpause = vi.fn();
    const unsub = subscribeAuthUnpause(authGuard, onUnpause);

    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    const guarded = createGuardedStreamFetch(baseFetch, {
      isAuthPaused: () => authGuard.isPaused(),
      onAuthStatus: (paused) => authGuard.setPaused(paused),
    });

    // Externally paused (simulating token-auth 401)
    authGuard.setPaused(true);
    const pending = guarded('/v3/remote/stream', { headers: { authorization: 'Bearer old-token' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // Token-ready wakes immediately without waiting 45s and triggers onUnpause exactly once
    mockWin.dispatchEvent(new Event(HUB_TOKEN_READY_EVENT));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(authGuard.isPaused()).toBe(false);
    expect(onUnpause).toHaveBeenCalledTimes(1);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // Subsequent fetch proceeds immediately
    const res = await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer fresh-token' } });
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Abort while paused exits immediately without calling baseFetch
    authGuard.setPaused(true);
    const ac = new AbortController();
    const aborted = guarded('/v3/remote/stream', { signal: ac.signal });
    await vi.advanceTimersByTimeAsync(50);
    ac.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(onUnpause).toHaveBeenCalledTimes(1);

    unsub();
  });

  it('(d) pauseAuth cancels pending-hist, resets pendingHistoryRetryRef, and transitions stuck loading to failed; unpause recovers', () => {
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    const authGuard = createAuthPauseGuard();
    const timers = createTimerBag();
    const retryCallback = vi.fn();
    timers.schedule('pending-hist:r1::s1', retryCallback, 1_500);
    const pendingHistoryRetryRef = { current: { key: 'r1::s1', count: 3 } };
    let historyState: 'loading' | 'ready' | 'failed' = 'loading';
    const setHistoryState = (updater: (prev: 'loading' | 'ready' | 'failed') => 'loading' | 'ready' | 'failed') => {
      historyState = updater(historyState);
    };

    // 1) No active request and no loaded history -> transitions stuck 'loading' to 'failed'
    cancelPendingHistoryOnAuthPause({
      authGuard,
      pendingHistoryRetryRef,
      timers,
      hasActiveRequest: false,
      activeEvents: [],
      setHistoryState,
    });
    expect(authGuard.isPaused()).toBe(true);
    expect(pendingHistoryRetryRef.current).toEqual({ key: '', count: 0 });
    expect(historyState).toBe('failed');

    // 2) Active request in flight -> leaves historyState alone so request's finally block settles it
    historyState = 'loading';
    pendingHistoryRetryRef.current = { key: 'r1::s2', count: 1 };
    cancelPendingHistoryOnAuthPause({
      authGuard,
      pendingHistoryRetryRef,
      timers,
      hasActiveRequest: true,
      activeEvents: [],
      setHistoryState,
    });
    expect(pendingHistoryRetryRef.current).toEqual({ key: '', count: 0 });
    expect(historyState).toBe('loading');

    // 3) Loaded history already exists -> does not clobber 'loading' or 'ready'
    const loadedEvent: RemoteEventEnvelope = {
      cursor: 5,
      runner_id: 'r1',
      payload: {
        type: 'event',
        hub_session_id: 's1',
        event: {
          kind: 'item/completed',
          raw: { params: { item: { type: 'agent_message', text: 'hello' } } },
        },
      },
    };
    historyState = 'loading';
    cancelPendingHistoryOnAuthPause({
      authGuard,
      pendingHistoryRetryRef,
      timers,
      hasActiveRequest: false,
      activeEvents: [loadedEvent],
      setHistoryState,
    });
    expect(historyState).toBe('loading');

    // 4) subscribeAuthUnpause triggers on setPaused(false) and token-ready, ignores silent reset
    const onResume = vi.fn();
    const unsub = subscribeAuthUnpause(authGuard, onResume);

    // Silent reset (e.g. resetConnection / endpoint switch) must NOT trigger recovery refresh
    authGuard.setPaused(false, { silent: true });
    expect(authGuard.isPaused()).toBe(false);
    expect(onResume).toHaveBeenCalledTimes(0);

    // Cookie-auth probe 200 OK unpause triggers recovery refresh once
    authGuard.setPaused(true);
    authGuard.setPaused(false);
    authGuard.setPaused(false);
    expect(onResume).toHaveBeenCalledTimes(1);

    // Token-auth osmat:hub-token-ready unpause triggers recovery refresh once
    authGuard.setPaused(true);
    mockWin.dispatchEvent(new Event(HUB_TOKEN_READY_EVENT));
    expect(authGuard.isPaused()).toBe(false);
    expect(onResume).toHaveBeenCalledTimes(2);

    unsub();
    timers.clearAll();
  });

  it('(e) N=50 cookie-auth recovery benchmark achieves 0/50 deadlocks within one 45s probe window', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('window', createMockWindow());

    const trials = 50;
    const latencies: number[] = [];
    let deadlocked = 0;

    for (let trial = 0; trial < trials; trial += 1) {
      const authGuard = createAuthPauseGuard();
      let calls = 0;
      let recoveredAtMs: number | null = null;
      const trialStartMs = Date.now();

      const baseFetch = vi.fn<typeof fetch>(async () => {
        calls += 1;
        if (calls === 1) return new Response('Unauthorized', { status: 401 });
        return createSseResponse(trial + 1);
      });

      const handle = openContentStream({
        gatewayBase: '',
        event: '*',
        fetchImpl: createGuardedStreamFetch(baseFetch, {
          isAuthPaused: () => authGuard.isPaused(),
          onAuthStatus: (paused) => {
            authGuard.setPaused(paused);
            if (!paused && recoveredAtMs === null) {
              recoveredAtMs = Date.now() - trialStartMs;
            }
          },
        }),
        onChange: () => {},
      });

      await vi.advanceTimersByTimeAsync(136_000);
      handle.close();

      if (recoveredAtMs === null) {
        deadlocked += 1;
        latencies.push(136_000);
      } else {
        latencies.push(recoveredAtMs);
      }
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    expect(deadlocked).toBe(0);
    expect(p50).toBeLessThanOrEqual(46_000);
    expect(p95).toBeLessThanOrEqual(46_000);
  });
});
