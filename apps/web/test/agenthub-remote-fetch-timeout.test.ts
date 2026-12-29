/**
 * Regression tests for `agenthubRemoteFetch` timeout composition and structured `REQUEST_TIMEOUT`
 * mapping across `fetchRemoteJson`, `fetchRemoteEvents`, `fetchRemoteSessionsSnapshot`,
 * `fetchRemoteRunnerHello`, `dispatchRemoteCommand`, and `requestRemoteV3Json`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchRemoteCommand,
  fetchRemoteEvents,
  fetchRemoteRunnerHello,
  fetchRemoteSessionsSnapshot,
  requestRemoteV3Json,
} from '../src/lib/agenthubRemoteClient';
import { fetchRemoteJson } from '../src/lib/agenthubRemoteFetch';

function createBlackholeFetch(opts?: { rejectWithAbortError?: boolean }) {
  let calls = 0;
  const mock = vi.fn<typeof fetch>((_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => {
        if (opts?.rejectWithAbortError) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener('abort', fail, { once: true });
    });
  });
  return { mock, getCalls: () => calls };
}

function createDelayedBodyFetch(opts?: { status?: number; headers?: Record<string, string> }) {
  const status = opts?.status ?? 200;
  const ok = status >= 200 && status < 300;
  return vi.fn<typeof fetch>((_input, init) => {
    const signal = init?.signal;
    const response = {
      ok,
      status,
      headers: new Headers({ 'content-type': 'application/json', ...opts?.headers }),
      json: () =>
        new Promise<unknown>((_resolve, reject) => {
          const fail = () => {
            reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal?.addEventListener('abort', fail, { once: true });
        }),
    } as unknown as Response;
    return Promise.resolve(response);
  });
}

function installFakeAbortSignalTimeout() {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, ms);
    return controller.signal;
  });
}

describe('agenthubRemoteFetch timeout composition and REQUEST_TIMEOUT classification', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('cancels only the matching Android loopback history request, never a long poll or a completed read', async () => {
    vi.stubGlobal('window', { location: new URL('http://127.0.0.1:4391/') });
    const { mock } = createBlackholeFetch();
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'POST' || String(url).includes('/sessions/')) return Response.json({ ok: true });
      return mock(url, init);
    });
    vi.stubGlobal('fetch', fetcher);
    const request = new AbortController();
    const pending = fetchRemoteJson('/v3/remote/events?runner=pc&hub=test', { signal: request.signal });
    const historyId = new Headers(fetcher.mock.calls[0]![1]?.headers).get('X-Osmat-History-Id');
    expect(historyId).toBeTruthy();
    request.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher.mock.calls[1]![0]).toBe('http://127.0.0.1:4391/v1/agenthub/history/cancel');
    expect(new Headers(fetcher.mock.calls[1]![1]?.headers).get('X-Osmat-History-Id')).toBe(historyId);
    const other = new AbortController();
    await fetchRemoteJson('/v3/remote/sessions/pc/test', { signal: other.signal });
    const waiting = fetchRemoteJson('/v3/remote/events?wait_ms=60', { signal: other.signal });
    other.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher.mock.calls).toHaveLength(4);
  });

  it('enforces the 30,000ms default timeout across n=20 caller-signal requests and maps GET/HEAD to 408 and writes to 0', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock } = createBlackholeFetch();
    vi.stubGlobal('fetch', mock);

    const methods = ['GET', 'HEAD', 'POST', 'PUT'] as const;
    let settled = 0;
    const promises = Array.from({ length: 20 }, (_, idx) => {
      const ac = new AbortController();
      const method = methods[idx % methods.length]!;
      return fetchRemoteJson(`/v3/remote/test/${idx}`, { method, signal: ac.signal }).then((res) => {
        settled += 1;
        return { method, res };
      });
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    const results = await Promise.all(promises);
    expect(settled).toBe(20);
    for (const { method, res } of results) {
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('REQUEST_TIMEOUT');
      expect(res.status).toBe(method === 'GET' || method === 'HEAD' ? 408 : 0);
      expect(res.errorMessage).toContain('30s');
    }
  });

  it('rethrows genuine caller AbortController cancellation immediately for both bare and composed signals', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock } = createBlackholeFetch();
    vi.stubGlobal('fetch', mock);

    const bareAc = new AbortController();
    const barePromise = fetchRemoteJson('/v3/remote/sessions', { signal: bareAc.signal });
    const bareRejection = expect(barePromise).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1_000);
    bareAc.abort();
    await bareRejection;

    const composedAc = new AbortController();
    const composedSignal = AbortSignal.any([composedAc.signal, AbortSignal.timeout(22_000)]);
    const composedPromise = fetchRemoteJson('/v3/remote/sessions', { signal: composedSignal });
    const composedRejection = expect(composedPromise).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1_000);
    composedAc.abort();
    await composedRejection;
  });

  it('classifies shorter caller AbortSignal.timeout as REQUEST_TIMEOUT even when fetch rejects with AbortError', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock } = createBlackholeFetch({ rejectWithAbortError: true });
    vi.stubGlobal('fetch', mock);

    const promise = fetchRemoteJson('/v3/remote/events', {
      method: 'GET',
      signal: AbortSignal.timeout(12_000),
    });
    await vi.advanceTimersByTimeAsync(12_000);
    const res = await promise;
    expect(res).toMatchObject({
      ok: false,
      status: 408,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
    });
  });

  it('preserves structured REQUEST_TIMEOUT across fetchRemoteEvents, snapshot, runner hello, v3 JSON, and dispatchRemoteCommand (n=20, 0 duplicate writes)', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock, getCalls } = createBlackholeFetch();
    vi.stubGlobal('fetch', mock);

    // 1) fetchRemoteEvents (n=5): returns 408 REQUEST_TIMEOUT instead of 502 REMOTE_EVENTS_FAILED
    const eventPromises = Array.from({ length: 5 }, (_, i) => {
      const ac = new AbortController();
      return fetchRemoteEvents('runner-1', `sess-${i}`, 0, { signal: ac.signal });
    });
    // 2) fetchRemoteSessionsSnapshot (n=5): returns unavailable gateway with 408 REQUEST_TIMEOUT at 22s
    const snapshotPromises = Array.from({ length: 5 }, () => {
      const ac = new AbortController();
      return fetchRemoteSessionsSnapshot(undefined, false, ac.signal);
    });
    // 3) fetchRemoteRunnerHello (n=5): enforces 30s timeout with caller signal and returns 408 REQUEST_TIMEOUT
    const helloPromises = Array.from({ length: 5 }, (_, i) => {
      const ac = new AbortController();
      return fetchRemoteRunnerHello(`runner-${i}`, ac.signal);
    });
    // 4) requestRemoteV3Json (n=5): throws structured error with code=REQUEST_TIMEOUT & status 408/0
    const v3Promises = Array.from({ length: 5 }, (_, i) => {
      const ac = new AbortController();
      const body = i % 2 === 0 ? undefined : { action: 'draft' };
      return requestRemoteV3Json('/sessions/r1/s1/queue', body, i === 0 ? 15_000 : undefined, undefined, ac.signal)
        .then(() => ({ thrown: null as unknown }))
        .catch((err) => ({ thrown: err }));
    });

    await vi.advanceTimersByTimeAsync(30_000);

    const events = await Promise.all(eventPromises);
    for (const res of events) {
      expect(res.ok).toBe(false);
      expect(res.status).toBe(408);
      expect(res.errorCode).toBe('REQUEST_TIMEOUT');
    }

    const snapshots = await Promise.all(snapshotPromises);
    for (const snap of snapshots) {
      expect(snap.configured).toBe(true);
      expect(snap.gateway).toMatchObject({
        state: 'unavailable',
        status: 408,
        error: 'REQUEST_TIMEOUT',
        authError: false,
      });
    }

    const hellos = await Promise.all(helloPromises);
    for (const hello of hellos) {
      expect(hello).toMatchObject({
        ok: false,
        status: 408,
        runner: null,
        errorCode: 'REQUEST_TIMEOUT',
      });
    }

    const v3Results = await Promise.all(v3Promises);
    v3Results.forEach(({ thrown }, i) => {
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).toMatchObject({
        message: 'REQUEST_TIMEOUT',
        code: 'REQUEST_TIMEOUT',
        status: i % 2 === 0 ? 408 : 0,
      });
    });

    // 5) dispatchRemoteCommand with caller signal: times out at 30s, returns indeterminate, 0 duplicate writes
    const callsBeforeCommand = getCalls();
    const cmdAc = new AbortController();
    const cmdPromise = dispatchRemoteCommand(
      'runner-1',
      'sess-1',
      'gen-1',
      { action: 'take_control' },
      'cmd-timeout-1',
      cmdAc.signal,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const cmdResult = await cmdPromise;
    expect(getCalls() - callsBeforeCommand).toBe(1);
    expect(cmdResult).toMatchObject({
      ok: false,
      status: 0,
      data: null,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-timeout-1',
    });
  });

  it('classifies delayed response body timeouts as REQUEST_TIMEOUT for GET (408) and POST (0) instead of INVALID_JSON', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    vi.stubGlobal('fetch', createDelayedBodyFetch());

    // 1) Shorter caller timeout while body stalls after headers arrive
    const shortGet = fetchRemoteJson('/v3/remote/sessions', {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
    });
    const shortPost = fetchRemoteJson('/v3/remote/commands', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await shortGet).toMatchObject({
      ok: false,
      status: 408,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
    });
    expect(await shortPost).toMatchObject({
      ok: false,
      status: 0,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
    });

    // 2) Internal 30s timeout while body stalls after headers arrive
    const defaultGet = fetchRemoteJson('/v3/remote/sessions', { method: 'GET', signal: new AbortController().signal });
    const defaultPost = fetchRemoteJson('/v3/remote/commands', { method: 'POST', signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(30_000);
    const defaultGetRes = await defaultGet;
    const defaultPostRes = await defaultPost;
    expect(defaultGetRes).toMatchObject({
      ok: false,
      status: 408,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
    });
    expect(defaultGetRes.errorMessage).toContain('30s');
    expect(defaultPostRes).toMatchObject({
      ok: false,
      status: 0,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
    });
    expect(defaultPostRes.errorMessage).toContain('30s');
  });

  it('rethrows genuine caller cancellation during delayed response body reading instead of returning INVALID_JSON', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    vi.stubGlobal('fetch', createDelayedBodyFetch());

    const ac = new AbortController();
    const pending = fetchRemoteJson('/v3/remote/sessions', { method: 'GET', signal: ac.signal });
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(500);
    ac.abort();
    await rejection;

    const composedAc = new AbortController();
    const composedPending = fetchRemoteJson('/v3/remote/commands', {
      method: 'POST',
      signal: AbortSignal.any([composedAc.signal, AbortSignal.timeout(15_000)]),
    });
    const composedRejection = expect(composedPending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(500);
    composedAc.abort();
    await composedRejection;
  });

  it('preserves parsed retryAfterMs when 429 headers arrive before delayed response body times out', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    vi.stubGlobal('fetch', createDelayedBodyFetch({ status: 429, headers: { 'retry-after': '45' } }));

    const getPromise = fetchRemoteJson('/v3/remote/sessions', {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
    });
    const postPromise = fetchRemoteJson('/v3/remote/commands', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
    const eventsPromise = fetchRemoteEvents('runner-1', 'sess-429', 0, {
      signal: new AbortController().signal,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(await getPromise).toMatchObject({
      ok: false,
      status: 408,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
      retryAfterMs: 45_000,
    });
    expect(await postPromise).toMatchObject({
      ok: false,
      status: 0,
      data: null,
      errorCode: 'REQUEST_TIMEOUT',
      retryAfterMs: 45_000,
    });

    await vi.advanceTimersByTimeAsync(25_000);
    expect(await eventsPromise).toMatchObject({
      ok: false,
      status: 408,
      errorCode: 'REQUEST_TIMEOUT',
      retryAfterMs: 45_000,
    });
  });

  it('still returns INVALID_JSON for non-aborted malformed JSON body parse errors', async () => {
    const malformedFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
      } as unknown as Response),
    );
    vi.stubGlobal('fetch', malformedFetch);

    const res = await fetchRemoteJson('/v3/remote/sessions', { method: 'GET' });
    expect(res).toMatchObject({
      ok: false,
      status: 200,
      data: null,
      errorCode: 'INVALID_JSON',
    });
  });
});
