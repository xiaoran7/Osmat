/**
 * Behavioral regression tests for `createGuardedStreamFetch` (`remote-stream-guard.test.ts`).
 * Covers S1 (cookie-auth 401/403 retry pause), S2a (`osmat:hub-token-ready` stale-header wake),
 * S2b (abort before/during jitter sleep), and preserved stream guard invariants.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import { subscribeRemoteStream } from '../src/lib/agenthubRemoteClient';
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
});
