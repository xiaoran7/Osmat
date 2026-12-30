/**
 * Behavioral regression tests for `createGuardedStreamFetch` (`remote-stream-guard.test.ts`).
 * Covers S1 (cookie-auth 401/403 retry pause), S2a (`osmat:hub-token-ready` stale-header wake),
 * S2b (abort before/during jitter sleep), and preserved stream guard invariants.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import {
  resetRemoteStreamAuthBlocks,
  reviveRemoteStreams,
  subscribeRemoteStream,
  type StreamChangeMeta,
} from '../src/lib/agenthubRemoteClient';
import { createGuardedStreamFetch } from '../src/lib/remoteStreamGuard';
import { PLATFORM_AUTH_EXPIRED_EVENT } from '../src/lib/platformGateway';

function createMockWindow() {
  const listeners = new Map<string, Set<{ fn: EventListener; once: boolean }>>();
  const dispatched: Event[] = [];
  return {
    dispatched,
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
      dispatched.push(event);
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

describe('createGuardedStreamFetch', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('S1: pauses 401 and 403 retry loops in cookie-auth mode and allows one bounded probe after AUTH_RETRY_WAIT_MS', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    let calls = 0;
    const baseFetch = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) return new Response('Unauthorized', { status: 401 });
      if (calls === 2) return new Response('Forbidden', { status: 403 });
      return new Response('ok', { status: 200 });
    });
    const guarded = createGuardedStreamFetch(baseFetch);

    // First attempt without auth headers (headers undefined) gets 401 -> blocks canonical '\0'.
    const first = await guarded('/v3/remote/stream');
    expect(first.status).toBe(401);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Second attempt with non-auth headers only ({ accept }) normalizes to '\0' and must pause.
    const secondPromise = guarded('/v3/remote/stream', { headers: { accept: 'text/event-stream' } });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // At 45_000 ms, exactly one bounded probe is allowed and receives 403 -> blocks '\0' again.
    await vi.advanceTimersByTimeAsync(1);
    const second = await secondPromise;
    expect(second.status).toBe(403);
    expect(baseFetch).toHaveBeenCalledTimes(2);

    // Third attempt with explicit empty auth headers also normalizes to '\0' and pauses for 45s.
    const thirdPromise = guarded('/v3/remote/stream', {
      headers: { authorization: '', 'x-osmat-token': '' },
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(baseFetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    const third = await thirdPromise;
    expect(third.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(3);
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);
  });

  it('S2a: aborts instead of falling through to baseFetch with stale headers on osmat:hub-token-ready', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    const seenAuthHeaders: string[] = [];
    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenAuthHeaders.push(auth);
      if (auth === 'Bearer old-token') return new Response('Unauthorized', { status: 401 });
      return new Response('ok', { status: 200 });
    });
    const guarded = createGuardedStreamFetch(baseFetch);

    // Attempt 1 with stale token -> 401
    const res1 = await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer old-token' } });
    expect(res1.status).toBe(401);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Attempt 2 with same stale token enters auth pause
    const attempt2 = guarded('/v3/remote/stream', { headers: { authorization: 'Bearer old-token' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(1);

    // Token ready event wakes the paused attempt: must reject with AbortError and NOT call baseFetch with stale headers
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await expect(attempt2).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);

    // Subsequent call (e.g. from followContentStream / reviveRemoteStreams rebuilding headers) proceeds immediately
    const res3 = await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer fresh-token' } });
    expect(res3.status).toBe(200);
    expect(seenAuthHeaders).toEqual(['Bearer old-token', 'Bearer fresh-token']);
  });

  it('S2a integration: openContentStream rebuilds fresh headers on osmat:hub-token-ready without sending stale 401', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    let currentToken = 'old-token';
    const seenAuthHeaders: string[] = [];
    const receivedFrames: string[] = [];
    let resolved!: () => void;
    const gotDelta = new Promise<void>((r) => {
      resolved = r;
    });

    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenAuthHeaders.push(auth);
      if (auth !== 'Bearer fresh-token') {
        return new Response('Unauthorized', { status: 401 });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 7\nevent: message\ndata: {"cursor":7}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      headers: () => ({ authorization: `Bearer ${currentToken}` }),
      fetchImpl: createGuardedStreamFetch(baseFetch),
      onChange: (frames) => {
        for (const f of frames) {
          if (f.id) receivedFrames.push(f.id);
        }
        if (receivedFrames.includes('7')) resolved();
      },
    });

    // Wait for attempt 1 (401) then force revive so attempt 2 enters auth pause immediately
    await new Promise((r) => setTimeout(r, 15));
    handle.revive({ force: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(1);

    // Even if revive runs after token-ready on the next tick, attempt 2 must not call baseFetch with old-token
    const onTokenReady = () => {
      setTimeout(() => handle.revive({ force: true }), 0);
    };
    mockWin.addEventListener('osmat:hub-token-ready', onTokenReady);

    currentToken = 'fresh-token';
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));

    await gotDelta;
    mockWin.removeEventListener('osmat:hub-token-ready', onTokenReady);
    handle.close();

    expect(seenAuthHeaders).toEqual(['Bearer old-token', 'Bearer fresh-token']);
    expect(receivedFrames).toEqual(['7']);
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);
  });

  it('S2b: throws AbortError without calling baseFetch or leaking listeners when aborted before or during jitter sleep', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // 225ms jitter

    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    const guarded = createGuardedStreamFetch(baseFetch);

    // Attempt 1 succeeds and sets lastAttemptAt
    await guarded('/v3/remote/stream');
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Pre-aborted signal must reject immediately without sleeping or calling baseFetch
    const preCtrl = new AbortController();
    const customReason = new Error('custom_pre_abort');
    preCtrl.abort(customReason);
    await expect(guarded('/v3/remote/stream', { signal: preCtrl.signal })).rejects.toBe(customReason);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Abort mid-jitter must reject without calling baseFetch
    const midCtrl = new AbortController();
    const removeSpy = vi.spyOn(midCtrl.signal, 'removeEventListener');
    const midPromise = guarded('/v3/remote/stream', { signal: midCtrl.signal });
    await vi.advanceTimersByTimeAsync(100);
    midCtrl.abort();
    await expect(midPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Normal jitter completion cleans up its abort listener and calls baseFetch
    const okCtrl = new AbortController();
    const okRemoveSpy = vi.spyOn(okCtrl.signal, 'removeEventListener');
    const okPromise = guarded('/v3/remote/stream', { signal: okCtrl.signal });
    await vi.advanceTimersByTimeAsync(225);
    const okRes = await okPromise;
    expect(okRes.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(2);
    expect(okRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('preserves abort reason on auth wait, connect timeout, platform auth expired dispatch, and credentials default', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');

    const observedCredentials: Array<RequestCredentials | undefined> = [];
    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      observedCredentials.push(init?.credentials);
      if (observedCredentials.length === 1) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (observedCredentials.length === 2) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }
      return new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const guarded = createGuardedStreamFetch(baseFetch);

    // 401 in platform gateway build dispatches PLATFORM_AUTH_EXPIRED_EVENT and defaults credentials to 'same-origin'
    const res1 = await guarded('/v3/remote/stream');
    expect(res1.status).toBe(401);
    expect(observedCredentials[0]).toBe('same-origin');
    expect(mockWin.dispatched.some((e) => e.type === PLATFORM_AUTH_EXPIRED_EVENT)).toBe(true);

    // Abort during auth wait preserves custom Error reason
    const waitCtrl = new AbortController();
    const waitErr = new Error('wait_cancelled');
    const waitPromise = guarded('/v3/remote/stream', { signal: waitCtrl.signal });
    waitCtrl.abort(waitErr);
    await expect(waitPromise).rejects.toBe(waitErr);

    // Connect timeout fires at 25_000 ms after auth headers change (bypassing blocked '\0')
    const timeoutPromise = guarded('/v3/remote/stream', {
      headers: { authorization: 'Bearer probe' },
      credentials: 'include',
    });
    const timeoutAssertion = expect(timeoutPromise).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(25_000);
    await timeoutAssertion;
    expect(observedCredentials[1]).toBe('include');

    // Normal 2xx SSE stream succeeds and clears connect timer
    const res3 = await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer probe' } });
    expect(res3.status).toBe(200);
    expect(observedCredentials[2]).toBe('same-origin');
  });

  it('subscribeRemoteStream cookie-auth reconnects in under 100ms on osmat:hub-token-ready instead of stalling 45s', async () => {
    vi.useFakeTimers();
    const mockWin = {
      ...createMockWindow(),
      location: { hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    };
    vi.stubGlobal('window', mockWin);

    let authRestored = false;
    let fetchCalls = 0;
    const receivedCursors: number[] = [];
    const baseFetch = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (!authRestored) {
        return new Response('Unauthorized', { status: 401 });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('id: 11\nevent: message\ndata: {"cursor":11,"runner_id":"r1","payload":{"ok":true}}\n\n'),
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', baseFetch);

    const unsub = subscribeRemoteStream(0, (env) => {
      receivedCursors.push(env.cursor);
    });

    // Attempt 1 hits 401 in cookie-auth mode (sig === '\0') and enters backoff -> Attempt 2 pauses in waitForAuthChangeOrAbort.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchCalls).toBe(1);
    // Listener 1 is subscribeRemoteStream's onTokenReady; Listener 2 is waitForAuthChangeOrAbort's once listener.
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(2);

    // User re-authenticates in cookie-auth mode (sig still '\0'): must reconnect in < 100ms, not 45,000ms.
    authRestored = true;
    const startedAt = Date.now();
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await vi.advanceTimersByTimeAsync(99);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(100);
    expect(fetchCalls).toBe(2);
    expect(receivedCursors).toEqual([11]);

    unsub();
    expect(mockWin.listenerCount('osmat:hub-token-ready')).toBe(0);
  });

  it('preserves blockedAuthUntilMs wall-clock deadline across n=5 revives spaced 20s apart and reconnects within 45,000ms', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = createMockWindow();
    vi.stubGlobal('window', mockWin);

    let authRestored = false;
    let reconnectsAfterRecovery = 0;
    let connected = false;
    const reconnectTimesMs: number[] = [];
    const baseFetch = vi.fn<typeof fetch>(async () => {
      if (!authRestored) return new Response('Unauthorized', { status: 401 });
      reconnectsAfterRecovery += 1;
      reconnectTimesMs.push(Date.now());
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 19\nevent: message\ndata: {"cursor":19}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const t0 = Date.now();
    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      fetchImpl: createGuardedStreamFetch(baseFetch),
      onConnected: (c) => { connected = c; },
      onChange: () => {},
    });

    // Initial 401 sets blockedAuthUntilMs = t0 + 45_000; attempt 2 enters waitForAuthChangeOrAbort after 1s backoff
    await vi.advanceTimersByTimeAsync(2_100);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(connected).toBe(false);

    // Cookie auth restores without osmat:hub-token-ready; 5 revives spaced 20s apart must NOT restart the 45s wait
    authRestored = true;
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      handle.revive({ force: true });
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(reconnectsAfterRecovery).toBeGreaterThanOrEqual(1);
    expect(reconnectTimesMs[0] - t0).toBeLessThanOrEqual(45_000);
    expect(connected).toBe(true);
    handle.close();
  });

  it('unblocks cookie-auth SSE in < 100ms via resetRemoteStreamAuthBlocks() + reviveRemoteStreams(0) and deregisters on cleanup', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = {
      ...createMockWindow(),
      location: { hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    };
    vi.stubGlobal('window', mockWin);

    let authRestored = false;
    let fetchCalls = 0;
    let streamState: 'connected' | 'disconnected' = 'disconnected';
    const receivedCursors: number[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (!authRestored) return new Response('Unauthorized', { status: 401 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('id: 24\nevent: message\ndata: {"cursor":24,"runner_id":"r1","payload":{"ok":true}}\n\n'),
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));

    const unsub = subscribeRemoteStream(
      0,
      (env) => { receivedCursors.push(env.cursor); },
      (state) => { streamState = state; },
    );

    await vi.advanceTimersByTimeAsync(2_100);
    expect(fetchCalls).toBe(1);
    expect(streamState).toBe('disconnected');

    // Simulate HTTP 200 cookie recovery across n=3 wake cycles: recovery completes in < 100ms on first trigger
    authRestored = true;
    const startedAt = Date.now();
    resetRemoteStreamAuthBlocks();
    reviveRemoteStreams(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(Date.now() - startedAt).toBeLessThan(100);
    expect(fetchCalls).toBe(2);
    expect(streamState).toBe('connected');
    expect(receivedCursors).toEqual([24]);

    unsub();
    expect(() => resetRemoteStreamAuthBlocks()).not.toThrow();
  });

  it('bounds idle auth-paused SSE probes to <= 1 per 45,000ms over 300,000ms', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('window', createMockWindow());

    let sseFetches = 0;
    const baseFetch = vi.fn<typeof fetch>(async () => {
      sseFetches += 1;
      return new Response('Forbidden', { status: 403 });
    });

    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      fetchImpl: createGuardedStreamFetch(baseFetch),
      onChange: () => {},
    });

    await vi.advanceTimersByTimeAsync(300_000);
    // Initial attempt + at most floor(300_000 / 45_000) = 6 bounded probes -> <= 7 total
    expect(sseFetches).toBeGreaterThanOrEqual(6);
    expect(sseFetches).toBeLessThanOrEqual(7);
    handle.close();
  });

  it('forwards StreamChangeMeta to onResync and preserves Last-Event-ID / after cursor continuity vs non-replayable HTTP 400 reset', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = {
      ...createMockWindow(),
      location: { hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    };
    vi.stubGlobal('window', mockWin);

    const requestedUrls: string[] = [];
    const resyncMetas: Array<StreamChangeMeta | undefined> = [];
    const receivedCursors: number[] = [];
    let attempt = 0;
    const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      attempt += 1;
      requestedUrls.push(String(input));
      if (attempt === 3) {
        return new Response('cursor_expired', { status: 400 });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller);
          if (attempt === 1) {
            controller.enqueue(new TextEncoder().encode('id: 15\nevent: message\ndata: {"cursor":15,"runner_id":"r1","payload":{"ok":true}}\n\n'));
          } else if (attempt === 2) {
            controller.enqueue(new TextEncoder().encode('id: 16\nevent: message\ndata: {"cursor":16,"runner_id":"r1","payload":{"ok":true}}\n\n'));
          }
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));

    const unsub = subscribeRemoteStream(
      0,
      (env) => { receivedCursors.push(env.cursor); },
      undefined,
      (meta) => { resyncMetas.push(meta); },
    );

    // Attempt 1 connects at after=0 and advances cursor to 15
    await vi.advanceTimersByTimeAsync(10);
    expect(receivedCursors).toEqual([15]);
    expect(resyncMetas).toEqual([]);

    // Drop stream -> Attempt 2 reconnects with ?after=15 and emits replayableReconnect: true
    controllers[0]?.close();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(requestedUrls[1]).toContain('after=15');
    expect(resyncMetas).toEqual([{ replayableReconnect: true }]);
    expect(receivedCursors).toEqual([15, 16]);

    // Drop stream -> Attempt 3 hits HTTP 400 -> non-replayable reset (meta === undefined) -> Attempt 4 reconnects without ?after=
    controllers[1]?.close();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(requestedUrls[2]).toContain('after=16');
    expect(requestedUrls[3]).not.toContain('after=');
    expect(resyncMetas[1]).toBeUndefined();

    unsub();
  });

  it('inherits external isAuthPaused and getRateLimitRemainingMs across recreated subscriptions and wakes on osmat:hub-token-ready, cooldown expiry, or abort', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = {
      ...createMockWindow(),
      location: { hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    };
    vi.stubGlobal('window', mockWin);

    let authPaused = true;
    const onAuthStatus = vi.fn((paused: boolean) => {
      authPaused = paused;
    });
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));

    // Fresh guardedFetch simulating a recreated subscription after a network.online flap while auth-paused
    const authGuarded = createGuardedStreamFetch(baseFetch, {
      isAuthPaused: () => authPaused,
      onAuthStatus,
    });
    const pausedAttempt = authGuarded('/v3/remote/stream');
    await vi.advanceTimersByTimeAsync(40_000);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // Token-ready wakes the wait, clears auth status, and rejects with AbortError without invoking baseFetch
    mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
    await expect(pausedAttempt).rejects.toMatchObject({ name: 'AbortError' });
    expect(onAuthStatus).toHaveBeenCalledWith(false);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // Once authPaused is cleared, subsequent call proceeds to baseFetch
    const recoveredRes = await authGuarded('/v3/remote/stream');
    expect(recoveredRes.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Abort during external auth pause rejects cleanly with 0 baseFetch calls
    authPaused = true;
    const acAuth = new AbortController();
    const abortedAuth = authGuarded('/v3/remote/stream', { signal: acAuth.signal });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    acAuth.abort();
    await expect(abortedAuth).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Fresh guardedFetch inheriting an active 60s rate-limit cooldown waits until expiry, or aborts cleanly
    let cooldownUntilMs = Date.now() + 60_000;
    const rlFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    const rlGuarded = createGuardedStreamFetch(rlFetch, {
      getRateLimitRemainingMs: () => Math.max(0, cooldownUntilMs - Date.now()),
    });
    const rlAttempt = rlGuarded('/v3/remote/stream');
    await vi.advanceTimersByTimeAsync(59_900);
    expect(rlFetch).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(100);
    expect((await rlAttempt).status).toBe(200);
    expect(rlFetch).toHaveBeenCalledTimes(1);

    cooldownUntilMs = Date.now() + 60_000;
    const acRl = new AbortController();
    const abortedRl = rlGuarded('/v3/remote/stream', { signal: acRl.signal });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rlFetch).toHaveBeenCalledTimes(1);
    acRl.abort();
    await expect(abortedRl).rejects.toMatchObject({ name: 'AbortError' });

    // subscribeRemoteStream forwards isAuthPaused and getRateLimitRemainingMs into createGuardedStreamFetch
    let subFetchCalls = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      subFetchCalls += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 33\nevent: message\ndata: {"cursor":33,"runner_id":"r1","payload":{"ok":true}}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const subCooldownUntil = Date.now() + 30_000;
    const unsub = subscribeRemoteStream(
      0,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
      () => Math.max(0, subCooldownUntil - Date.now()),
    );
    await vi.advanceTimersByTimeAsync(29_900);
    expect(subFetchCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(subFetchCalls).toBe(1);
    unsub();
  });
});
