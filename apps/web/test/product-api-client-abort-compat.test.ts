/**
 * Regression tests for `createLinkedTimeoutAbort` and `fetchProductJson`
 * compatibility on older Android WebView builds lacking `AbortSignal.any`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLinkedTimeoutAbort } from '../src/lib/abortSignal';
import { fetchProductJson } from '../src/state/productApiClient';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  } as unknown as Response;
}

function createPendingAbortableFetch() {
  let receivedSignal: AbortSignal | null | undefined;
  const mock = vi.fn<typeof fetch>((_input, init) => {
    receivedSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => {
        reject(receivedSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (receivedSignal?.aborted) {
        onAbort();
      } else {
        receivedSignal?.addEventListener('abort', onAbort, { once: true });
      }
    });
  });
  return { mock, getSignal: () => receivedSignal };
}

describe('createLinkedTimeoutAbort & fetchProductJson WebView compat', () => {
  const originalAbortSignalAny = Object.getOwnPropertyDescriptor(AbortSignal, 'any');

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalAbortSignalAny) {
      Object.defineProperty(AbortSignal, 'any', originalAbortSignalAny);
    } else {
      delete (AbortSignal as unknown as Record<string, unknown>).any;
    }
  });

  it('executes fetch and returns JSON when AbortSignal.any is undefined and caller passes a signal', async () => {
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const caller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ status: 'ok', count: 3 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchProductJson('/v1/config/backup', { signal: caller.signal }, 2_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    expect(result).toEqual({ ok: true, status: 200, data: { status: 'ok', count: 3 } });
  });

  it('propagates caller abort and reason when AbortSignal.any is unavailable', async () => {
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    vi.useFakeTimers();
    const caller = new AbortController();
    const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');
    const pending = createPendingAbortableFetch();
    vi.stubGlobal('fetch', pending.mock);

    const promise = fetchProductJson('/v1/sessions/s1', { signal: caller.signal }, 5_000);
    expect(pending.mock).toHaveBeenCalledTimes(1);
    expect(pending.getSignal()?.aborted).toBe(false);

    const reason = new Error('user cancelled');
    caller.abort(reason);

    const result = await promise;
    expect(result).toEqual({ ok: false, status: 0, data: null });
    expect(pending.getSignal()?.aborted).toBe(true);
    expect(pending.getSignal()?.reason).toBe(reason);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts in-flight fetch on timeout and removes caller abort listener', async () => {
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    vi.useFakeTimers();
    const caller = new AbortController();
    const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');
    const pending = createPendingAbortableFetch();
    vi.stubGlobal('fetch', pending.mock);

    const promise = fetchProductJson('/v1/sessions/s1', { signal: caller.signal }, 1_200);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1_200);

    const result = await promise;
    expect(result).toEqual({ ok: false, status: 0, data: null });
    expect(pending.getSignal()?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles pre-aborted caller signal immediately without starting a timer or attaching a listener', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const reason = new Error('already aborted');
    caller.abort(reason);
    const addSpy = vi.spyOn(caller.signal, 'addEventListener');

    const linked = createLinkedTimeoutAbort(caller.signal, 3_000);
    expect(linked.signal.aborted).toBe(true);
    expect(linked.signal.reason).toBe(reason);
    expect(addSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => {
      linked.cleanup();
      linked.cleanup();
    }).not.toThrow();

    const pending = createPendingAbortableFetch();
    vi.stubGlobal('fetch', pending.mock);
    const result = await fetchProductJson('/v1/sessions/s1', { signal: caller.signal }, 3_000);
    expect(result).toEqual({ ok: false, status: 0, data: null });
    expect(pending.getSignal()?.aborted).toBe(true);
    expect(pending.getSignal()?.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up timer and caller abort listener on success and HTTP error, and cleanup is idempotent', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const addSpy = vi.spyOn(caller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }, 200)));
    const okRes = await fetchProductJson('/v1/health', { signal: caller.signal }, 3_000);
    expect(okRes).toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ error: 'bad_request' }, 400)));
    const errRes = await fetchProductJson('/v1/health', { signal: caller.signal }, 3_000);
    expect(errRes).toEqual({ ok: false, status: 400, data: { error: 'bad_request' } });
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    const linked = createLinkedTimeoutAbort(caller.signal, 3_000);
    linked.cleanup();
    linked.cleanup();
    expect(removeSpy).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});
