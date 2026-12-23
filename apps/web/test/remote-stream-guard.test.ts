import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGuardedStreamFetch } from '../src/lib/remoteStreamGuard';

class MockWindow extends EventTarget {}

describe('remoteStreamGuard', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('S1: pauses 401/403 retries in cookie auth mode and allows one bounded probe after timeout', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    let calls = 0;
    const guarded = createGuardedStreamFetch(async (_input, init) => {
      calls += 1;
      expect(init?.credentials).toBe('same-origin');
      if (calls === 1) return new Response('unauthorized', { status: 401 });
      if (calls === 2) return new Response('forbidden', { status: 403 });
      return new Response('ok', { status: 200 });
    });

    // First 401 with empty auth headers (same-origin cookie mode)
    const first = await guarded('/v3/remote/stream', { headers: { accept: 'text/event-stream' } });
    expect(first.status).toBe(401);
    expect(calls).toBe(1);

    // Retry with omitted headers must match the same canonical signature '\0' and stay paused
    let secondSettled = false;
    const secondPromise = guarded('/v3/remote/stream', {}).then((res) => {
      secondSettled = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(44_999);
    expect(secondSettled).toBe(false);
    expect(calls).toBe(1);

    // After AUTH_RETRY_WAIT_MS (45s), allow a single bounded recovery probe
    await vi.advanceTimersByTimeAsync(1);
    const second = await secondPromise;
    expect(second.status).toBe(403);
    expect(calls).toBe(2);

    // 403 pauses again until timeout, then 200 clears the pause
    let thirdSettled = false;
    const thirdPromise = guarded('/v3/remote/stream', { headers: { accept: 'text/event-stream' } }).then((res) => {
      thirdSettled = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(thirdSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const third = await thirdPromise;
    expect(third.status).toBe(200);
    expect(calls).toBe(3);

    // Subsequent call is not blocked after 200
    const fourth = await guarded('/v3/remote/stream', {});
    expect(fourth.status).toBe(200);
    expect(calls).toBe(4);
  });

  it('S2a: rejects paused attempt with AbortError on osmat:hub-token-ready instead of sending stale headers', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWindow = new MockWindow();
    (globalThis as { window?: unknown }).window = mockWindow;

    const observedTokens: string[] = [];
    const guarded = createGuardedStreamFetch(async (_input, init) => {
      const token = new Headers(init?.headers).get('x-osmat-token') ?? '';
      observedTokens.push(token);
      if (token === 'fresh-token') {
        return new Response('ok', { status: 200 });
      }
      return new Response('unauthorized', { status: 401 });
    });

    const first = await guarded('/v3/remote/stream', { headers: { 'x-osmat-token': 'expired-token' } });
    expect(first.status).toBe(401);
    expect(observedTokens).toEqual(['expired-token']);

    const pausedAttempt = guarded('/v3/remote/stream', { headers: { 'x-osmat-token': 'expired-token' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(observedTokens).toEqual(['expired-token']);

    mockWindow.dispatchEvent(new Event('osmat:hub-token-ready'));
    await expect(pausedAttempt).rejects.toMatchObject({ name: 'AbortError' });
    // Must not have called baseFetch with the stale token
    expect(observedTokens).toEqual(['expired-token']);

    // Subsequent upstream retry with fresh headers succeeds immediately without waiting
    const recovered = await guarded('/v3/remote/stream', { headers: { 'x-osmat-token': 'fresh-token' } });
    expect(recovered.status).toBe(200);
    expect(observedTokens).toEqual(['expired-token', 'fresh-token']);

    // Same-tick osmat:hub-token-ready + synchronous abort must still clear blockedAuthSig for cookie-auth recovery
    const cookieFirst = await guarded('/v3/remote/stream', {});
    expect(cookieFirst.status).toBe(401);
    const sameTickCtrl = new AbortController();
    const cookiePaused = guarded('/v3/remote/stream', { signal: sameTickCtrl.signal });
    await vi.advanceTimersByTimeAsync(100);
    mockWindow.dispatchEvent(new Event('osmat:hub-token-ready'));
    sameTickCtrl.abort();
    await expect(cookiePaused).rejects.toMatchObject({ name: 'AbortError' });
    // Next attempt with same empty signature must not re-enter the 45s pause
    const cookieNext = await guarded('/v3/remote/stream', {});
    expect(cookieNext.status).toBe(401);
  });

  it('S2b: skips baseFetch when aborted before or during reconnect jitter sleep', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.8); // deterministic 360ms jitter

    let calls = 0;
    const guarded = createGuardedStreamFetch(async () => {
      calls += 1;
      return new Response('ok', { status: 200 });
    });

    // Establish lastAttemptAt so the next attempt enters the jitter window
    const first = await guarded('/v3/remote/stream', {});
    expect(first.status).toBe(200);
    expect(calls).toBe(1);

    // Pre-aborted signal must reject immediately without scheduling jitter or calling baseFetch
    const preAborted = new AbortController();
    const customReason = new Error('cancelled_before_jitter');
    preAborted.abort(customReason);
    await expect(guarded('/v3/remote/stream', { signal: preAborted.signal })).rejects.toBe(customReason);
    expect(calls).toBe(1);

    // Signal aborted mid-jitter must reject and never call baseFetch
    const midJitter = new AbortController();
    const pending = guarded('/v3/remote/stream', { signal: midJitter.signal });
    await vi.advanceTimersByTimeAsync(100);
    midJitter.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
  });

  it('preserves abort reason during auth pause and enforces connect timeout', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    let calls = 0;
    const guarded = createGuardedStreamFetch(async (_input, init) => {
      calls += 1;
      if (calls === 1) return new Response('unauthorized', { status: 401 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    });

    await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer tok-1' } });

    // Abort while paused preserves Error reason
    const pauseCtrl = new AbortController();
    const pauseReason = new Error('stream_closed');
    const paused = guarded('/v3/remote/stream', {
      headers: { authorization: 'Bearer tok-1' },
      signal: pauseCtrl.signal,
    });
    pauseCtrl.abort(pauseReason);
    await expect(paused).rejects.toBe(pauseReason);
    expect(calls).toBe(1);

    // Connect timeout aborts a stalled fetch after 25s
    const stalled = guarded('/v3/remote/stream', { headers: { authorization: 'Bearer tok-2' } });
    const stalledExpectation = expect(stalled).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(25_000);
    await stalledExpectation;
    expect(calls).toBe(2);
  });
});
