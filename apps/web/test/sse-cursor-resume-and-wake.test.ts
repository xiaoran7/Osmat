import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  DEFAULT_PRODUCT_SETTINGS,
  attachActiveProductRunStream,
  streamProductRun,
  type NormalizedRunStreamEvent,
  type StreamProductRunParams,
} from '../src/state/productSseClient';
import {
  fetchWakeSessionSummaries,
  mergeBootstrapSessionsPreservingEntries,
  registerWakeFreshnessListeners,
  shouldReloadActiveSessionOnWake,
} from '../src/state/useProductStoreAux';
import { fetchProductBootstrap, fetchProductSession } from '../src/state/productApiClient';

const encoder = new TextEncoder();

function sseFrame(id: number, event: string, data: Record<string, unknown>): Uint8Array {
  return encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function makeResettingSseResponse(
  chunks: Uint8Array[],
  headers: Record<string, string>,
  errorAfterChunks?: Error,
): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
        return;
      }
      if (errorAfterChunks) {
        controller.error(errorAfterChunks);
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function makeEntry(id: string, parentId: string | null, kind: SessionTreeEntry['kind'] = 'assistant', content = ''): SessionTreeEntry {
  return { id, parentId, kind, timestamp: '2026-12-23T00:00:00Z', harnessMode: 'pi-sovereign', content };
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-1',
    title: 'Test Session',
    createdAt: '2026-12-23T00:00:00Z',
    updatedAt: '2026-12-23T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function baseStreamParams(
  signal: AbortSignal,
  onEvent: (ev: NormalizedRunStreamEvent) => void,
  overrides: Partial<StreamProductRunParams> = {},
): StreamProductRunParams {
  return {
    connectionMode: 'server-hub',
    streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
    runId: 'run-client',
    sessionId: 'sess-1',
    prompt: 'hello',
    modelId: 'gpt-5.4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    effort: '',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: 'browser', workspaceRoot: '' },
    models: [],
    signal,
    onEvent,
    ...overrides,
  };
}

function installMockStorage() {
  const bag = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    localStorage: storage,
    location: { origin: 'http://127.0.0.1:4391', hostname: '127.0.0.1', port: '4391', pathname: '/', search: '', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  return storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SSE cursor resume in streamProductRun and attachActiveProductRunStream', () => {
  it('resumes mid-stream transport reset from after=<lastSeq> with Last-Event-ID and zero duplicates', async () => {
    const events: NormalizedRunStreamEvent[] = [];
    const calls: Array<{ url: string; method: string; lastEventId: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', lastEventId: headers.get('Last-Event-ID') });
      if (calls.length === 1) {
        return makeResettingSseResponse(
          [
            sseFrame(1, 'run_start', { type: 'run_start', runId: 'run-42', sessionId: 'sess-1', modelId: 'gpt-5.4' }),
            sseFrame(2, 'text_delta', { type: 'text_delta', runId: 'run-42', sessionId: 'sess-1', turn: 1, delta: 'Hello ' }),
          ],
          { 'X-Osmat-Run-Id': 'run-42', 'X-Osmat-Session-Id': 'sess-1' },
          new TypeError('network reset'),
        );
      }
      return makeResettingSseResponse(
        [
          sseFrame(3, 'text_delta', { type: 'text_delta', runId: 'run-42', sessionId: 'sess-1', turn: 1, delta: 'world!' }),
          sseFrame(4, 'run_done', { type: 'run_done', runId: 'run-42', sessionId: 'sess-1', turnsExecuted: 1, resolvedModel: 'gpt-5.4', text: 'Hello world!' }),
        ],
        { 'X-Osmat-Run-Id': 'run-42' },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctrl = new AbortController();
    await streamProductRun(baseStreamParams(ctrl.signal, (ev) => events.push(ev)));

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:4390/v1/runs/stream', method: 'POST' });
    expect(calls[1]).toEqual({
      url: 'http://127.0.0.1:4390/v1/runs/run-42/events?after=2',
      method: 'GET',
      lastEventId: '2',
    });
    const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.delta);
    expect(deltas).toEqual(['Hello ', 'world!']);
    expect(events.map((e) => e.type)).toEqual(['run_start', 'text_delta', 'text_delta', 'run_done']);
  });

  it('resumes on SSE_IDLE_TIMEOUT and premature EOF in android-standalone mode', async () => {
    const events: NormalizedRunStreamEvent[] = [];
    const seenUrls: string[] = [];
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      seenUrls.push(String(input));
      attempt += 1;
      if (attempt === 1) {
        // Emit frame 1 then stall until idleTimeoutMs fires
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sseFrame(1, 'text_delta', { type: 'text_delta', runId: 'run-a1', sessionId: 'sess-1', delta: 'part1-' }));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run-a1' },
        });
      }
      return makeResettingSseResponse(
        [
          sseFrame(2, 'text_delta', { type: 'text_delta', runId: 'run-a1', sessionId: 'sess-1', delta: 'part2' }),
          sseFrame(3, 'run_done', { type: 'run_done', runId: 'run-a1', sessionId: 'sess-1', turnsExecuted: 1, resolvedModel: 'gpt-5.4' }),
        ],
        { 'X-Osmat-Run-Id': 'run-a1' },
      );
    }));

    const ctrl = new AbortController();
    await streamProductRun(baseStreamParams(ctrl.signal, (ev) => events.push(ev), {
      connectionMode: 'android-standalone',
      streamUrl: 'http://127.0.0.1:4391/v1/runs/stream',
      idleTimeoutMs: 25,
    }));

    expect(seenUrls).toEqual([
      'http://127.0.0.1:4391/v1/runs/stream',
      'http://127.0.0.1:4391/v1/runs/run-a1/events?after=1',
    ]);
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta)).toEqual(['part1-', 'part2']);
    expect(events.at(-1)?.type).toBe('run_done');
  });

  it('propagates error when cursor resume fails without a terminal event', async () => {
    const events: NormalizedRunStreamEvent[] = [];
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      count += 1;
      if (count === 1) {
        return makeResettingSseResponse(
          [sseFrame(1, 'text_delta', { type: 'text_delta', runId: 'run-404', sessionId: 'sess-1', delta: 'partial' })],
          { 'X-Osmat-Run-Id': 'run-404' },
          new Error('socket hang up'),
        );
      }
      return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
    }));

    const ctrl = new AbortController();
    await expect(streamProductRun(baseStreamParams(ctrl.signal, (ev) => events.push(ev)))).rejects.toThrow('socket hang up');
    expect(count).toBe(2);
  });

  it('stops immediately on explicit AbortSignal during streamProductRun and attachActiveProductRunStream backoff', async () => {
    const ctrl1 = new AbortController();
    const fetch1 = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(sseFrame(1, 'text_delta', { type: 'text_delta', runId: 'run-stop', sessionId: 'sess-1', delta: 'hi' }));
          ctrl1.abort();
          controller.error(new DOMException('Aborted', 'AbortError'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run-stop' },
      });
    });
    vi.stubGlobal('fetch', fetch1);

    await streamProductRun(baseStreamParams(ctrl1.signal, () => {}));
    expect(fetch1).toHaveBeenCalledTimes(1);

    // Abort during reconnect backoff in attachActiveProductRunStream
    const ctrl2 = new AbortController();
    const fetch2 = vi.fn(async () => {
      setTimeout(() => ctrl2.abort(), 15);
      return Response.json({ ok: false }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetch2);

    const attached = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-42/events?after=2',
      sessionId: 'sess-1',
      modelId: 'gpt-5.4',
      signal: ctrl2.signal,
      onEvent: () => {},
      initialLastSeq: 2,
    });
    expect(attached).toBe(false);
    expect(fetch2).toHaveBeenCalledTimes(1);
    const firstHeaders = new Headers((fetch2.mock.calls[0] as unknown as [string, RequestInit])[1]?.headers);
    expect(firstHeaders.get('Last-Event-ID')).toBe('2');
  });

  it('returns false on non-terminal SSE EOF retry exhaustion, true only on terminal events, and preserves streamProductRun throw', async () => {
    vi.useFakeTimers();
    try {
      // 1. Non-terminal SSE EOF exhausts retries -> attachActiveProductRunStream returns false
      let eofAttempts = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        eofAttempts += 1;
        return makeResettingSseResponse(
          eofAttempts === 1
            ? [sseFrame(1, 'text_delta', { type: 'text_delta', runId: 'run-eof', sessionId: 'sess-1', delta: 'partial' })]
            : [],
          { 'X-Osmat-Run-Id': 'run-eof' },
        );
      }));
      const eofEvents: NormalizedRunStreamEvent[] = [];
      const eofPromise = attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-eof/events?after=0',
        sessionId: 'sess-1',
        modelId: 'gpt-5.4',
        signal: new AbortController().signal,
        onEvent: (ev) => eofEvents.push(ev),
      });
      await vi.runAllTimersAsync();
      expect(await eofPromise).toBe(false);
      expect(eofAttempts).toBe(3);
      expect(eofEvents.map((e) => e.type)).toEqual(['text_delta']);

      // 2. run_done and run_error -> attachActiveProductRunStream returns true
      for (const terminalEvent of ['run_done', 'run_error'] as const) {
        vi.stubGlobal('fetch', vi.fn(async () => makeResettingSseResponse(
          [sseFrame(1, terminalEvent, terminalEvent === 'run_done'
            ? { type: 'run_done', runId: 'run-term', sessionId: 'sess-1', turnsExecuted: 1, resolvedModel: 'gpt-5.4' }
            : { type: 'run_error', runId: 'run-term', sessionId: 'sess-1', message: 'boom' })],
          { 'X-Osmat-Run-Id': 'run-term' },
        )));
        const ok = await attachActiveProductRunStream({
          eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-term/events?after=0',
          sessionId: 'sess-1',
          modelId: 'gpt-5.4',
          signal: new AbortController().signal,
          onEvent: () => {},
        });
        expect(ok).toBe(true);
      }

      // 3. streamProductRun still throws on non-terminal EOF retry exhaustion
      let initialAttempts = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        initialAttempts += 1;
        return makeResettingSseResponse(
          initialAttempts === 1
            ? [sseFrame(1, 'text_delta', { type: 'text_delta', runId: 'run-init-eof', sessionId: 'sess-1', delta: 'half' })]
            : [],
          { 'X-Osmat-Run-Id': 'run-init-eof', 'X-Osmat-Session-Id': 'sess-1' },
        );
      }));
      const streamErrPromise = streamProductRun(baseStreamParams(new AbortController().signal, () => {})).then(
        () => null,
        (err: unknown) => err,
      );
      await vi.runAllTimersAsync();
      const caught = await streamErrPromise;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('SSE stream ended before completion');
      expect(initialAttempts).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers from HTTP 410 replay_gap by invoking onReplayGap, advancing cursor to latestSeq, and resuming stream', async () => {
    const calls: Array<{ url: string; lastEventId: string | null }> = [];
    const gapCalls: Array<{ afterSeq: number; nextSeq: number; resyncAttempt: number }> = [];
    const events: NormalizedRunStreamEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), lastEventId: headers.get('Last-Event-ID') });
      if (calls.length === 1) {
        return Response.json({
          ok: false, error: 'replay_gap', resyncRequired: true, runId: 'run-gap',
          afterSeq: 0, oldestRetainedSeq: 205, latestSeq: 1228,
        }, { status: 410 });
      }
      return makeResettingSseResponse([
        sseFrame(1229, 'text_delta', { type: 'text_delta', runId: 'run-gap', sessionId: 'sess-1', delta: 'resumed' }),
        sseFrame(1230, 'run_done', { type: 'run_done', runId: 'run-gap', sessionId: 'sess-1', turnsExecuted: 1, resolvedModel: 'gpt-5.4' }),
      ], { 'X-Osmat-Run-Id': 'run-gap' });
    }));

    const ok = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-gap/events?after=0',
      sessionId: 'sess-1',
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
      onReplayGap: async (info) => {
        gapCalls.push({ afterSeq: info.afterSeq, nextSeq: info.nextSeq, resyncAttempt: info.resyncAttempt });
      },
    });
    expect(ok).toBe(true);
    expect(gapCalls).toEqual([{ afterSeq: 0, nextSeq: 1228, resyncAttempt: 1 }]);
    expect(calls).toEqual([
      { url: 'http://127.0.0.1:4391/v1/runs/run-gap/events?after=0', lastEventId: null },
      { url: 'http://127.0.0.1:4391/v1/runs/run-gap/events?after=1228', lastEventId: '1228' },
    ]);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });

  it('bounds HTTP 410 replay_gap resyncs to 2 attempts and fails fast on non-replay_gap 410', async () => {
    let seq = 1100;
    const resyncs: number[] = [];
    const fetchGap = vi.fn(async () => {
      seq += 1100;
      return Response.json({
        ok: false, error: 'replay_gap', resyncRequired: true,
        oldestRetainedSeq: seq - 500, latestSeq: seq,
      }, { status: 410 });
    });
    vi.stubGlobal('fetch', fetchGap);
    const capped = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-fast/events?after=0',
      sessionId: 'sess-1',
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
      onEvent: () => {},
      onReplayGap: (info) => { resyncs.push(info.nextSeq); },
    });
    expect(capped).toBe(false);
    expect(resyncs).toEqual([2200, 3300]);
    expect(fetchGap).toHaveBeenCalledTimes(3);

    const onNonGap = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, error: 'gone' }, { status: 410 })));
    const nonGap = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-gone/events?after=0',
      sessionId: 'sess-1',
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
      onEvent: () => {},
      onReplayGap: onNonGap,
    });
    expect(nonGap).toBe(false);
    expect(onNonGap).not.toHaveBeenCalled();
  });
});

describe('Stale summary invalidation and wake freshness re-hydration', () => {
  it('preserves entries only when updatedAt and activeLeafId match and activeLeafId exists in cached entries', () => {
    const e1 = makeEntry('e1', null, 'user', 'hi');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'hello');
    const cached = makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e2', entries: [e1, e2] });
    const prev = [cached];

    // Exact match -> preserves reference (zero-flash)
    const sameSummary = [makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e2', entries: [] })];
    expect(mergeBootstrapSessionsPreservingEntries(prev, sameSummary)).toBe(prev);

    // Advanced updatedAt -> invalidates stale entries
    const newerTime = [makeSession({ updatedAt: '2026-12-23T01:05:00Z', activeLeafId: 'e2', entries: [] })];
    expect(mergeBootstrapSessionsPreservingEntries(prev, newerTime)[0]?.entries).toEqual([]);

    // Advanced activeLeafId -> invalidates stale entries
    const newerLeaf = [makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e3', entries: [] })];
    expect(mergeBootstrapSessionsPreservingEntries(prev, newerLeaf)[0]?.entries).toEqual([]);

    // Same metadata but cached entries missing activeLeafId -> invalidates stale entries
    const brokenCache = [makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e3', entries: [e1, e2] })];
    const matchingLeafSummary = [makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e3', entries: [] })];
    expect(mergeBootstrapSessionsPreservingEntries(brokenCache, matchingLeafSummary)[0]?.entries).toEqual([]);
  });

  it('decides wake history reload accurately from exact server metadata without cross-clock comparison', () => {
    const e1 = makeEntry('e1', null, 'user', 'hi');
    const e2 = makeEntry('e2', 'e1', 'assistant', 'done');
    const before = makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e1', entries: [e1] });
    const unchanged = makeSession({ updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e1', entries: [] });
    const advanced = makeSession({ updatedAt: '2026-12-23T01:02:00Z', activeLeafId: 'e2', entries: [] });
    const fullAdvanced = makeSession({ updatedAt: '2026-12-23T01:02:00Z', activeLeafId: 'e2', entries: [e1, e2] });

    expect(shouldReloadActiveSessionOnWake(before, unchanged, before)).toBe(false);
    expect(shouldReloadActiveSessionOnWake(before, advanced, { ...advanced, entries: [] })).toBe(true);
    expect(shouldReloadActiveSessionOnWake(before, fullAdvanced, fullAdvanced)).toBe(false);
    expect(shouldReloadActiveSessionOnWake(before, undefined, { ...before, entries: [] })).toBe(true);
    expect(shouldReloadActiveSessionOnWake(before, undefined, before)).toBe(false);
  });

  it('fetches and maps wake summaries for both server-hub and android-standalone modes', async () => {
    // 1. server-hub mode
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      }
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({
          ok: true,
          sessions: [makeSession({ sessionId: 'hub-1', updatedAt: '2026-12-23T02:00:00Z', activeLeafId: 'e2', entries: [] })],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');
    const hubRows = await fetchWakeSessionSummaries('server-hub');
    expect(hubRows).toHaveLength(1);
    expect(hubRows?.[0]).toMatchObject({ sessionId: 'hub-1', activeLeafId: 'e2', entries: [] });

    // 2. android-standalone mode
    installMockStorage();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/android/status')) {
        return Response.json({ ok: true, version: '2.10.7', config: {} });
      }
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({
          ok: true,
          sessions: [{
            id: 'and-1',
            title: 'Android Task',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_060_000,
            activeLeafId: 'e2',
            summary: true,
          }],
        });
      }
      if (url.includes('/v1/sessions/and-1')) {
        return Response.json({
          ok: true,
          session: {
            id: 'and-1',
            title: 'Android Task',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_060_000,
            activeLeafId: 'e2',
            entries: [
              { id: 'e1', parentId: null, kind: 'user', content: 'run it', timestampMs: 1_700_000_000_000 },
              { id: 'e2', parentId: 'e1', kind: 'assistant', content: 'finished reply', timestampMs: 1_700_000_060_000 },
            ],
          },
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');
    const androidRows = await fetchWakeSessionSummaries('android-standalone');
    expect(androidRows).toHaveLength(1);
    expect(androidRows?.[0]).toMatchObject({ sessionId: 'and-1', title: 'Android Task', entries: [] });
    const fullAndroid = await fetchProductSession('and-1');
    expect(fullAndroid?.entries.map((e) => e.content)).toEqual(['run it', 'finished reply']);
  });

  it('reloads stale active session on focus, online, and visibilitychange in both server-hub and android-standalone modes', async () => {
    const winListeners = new Map<string, Set<(ev?: Event) => void>>();
    const docListeners = new Map<string, Set<(ev?: Event) => void>>();
    const storage = installMockStorage();
    const mockWin = {
      localStorage: storage,
      location: { origin: 'http://127.0.0.1:4391', hostname: '127.0.0.1', port: '4391', pathname: '/', search: '', hash: '' },
      addEventListener: (type: string, fn: (ev?: Event) => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: Event) => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    const mockDoc = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: (ev?: Event) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: Event) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal('window', mockWin);
    vi.stubGlobal('document', mockDoc);

    const flush = async () => {
      await new Promise((r) => setTimeout(r, 10));
    };

    // --- server-hub: focus & online trigger summary refresh + loadHistory after background run finishes ---
    const e1 = makeEntry('e1', null, 'user', 'hi');
    const cachedHub = makeSession({ sessionId: 'hub-1', updatedAt: '2026-12-23T01:00:00Z', activeLeafId: 'e1', entries: [e1] });
    const hubSessionsRef = { current: [cachedHub] };
    const hubLoadHistory = vi.fn(async () => {});
    const hubReattach = vi.fn(async () => false);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({
          ok: true,
          sessions: [makeSession({ sessionId: 'hub-1', updatedAt: '2026-12-23T01:05:00Z', activeLeafId: 'e2', entries: [] })],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    await fetchProductBootstrap();

    const disposeHub = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      sessionsRef: hubSessionsRef,
      activeSessionIdRef: { current: 'hub-1' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => {
        hubSessionsRef.current = typeof updater === 'function' ? updater(hubSessionsRef.current) : updater;
      },
      reattachActiveSessionRun: hubReattach,
      loadHistory: hubLoadHistory,
    });

    for (const fn of winListeners.get('focus') ?? []) fn({ type: 'focus' } as Event);
    await flush();
    expect(hubReattach).toHaveBeenCalledWith('hub-1');
    expect(hubSessionsRef.current[0]?.entries).toEqual([e1]);
    expect(hubLoadHistory).toHaveBeenCalledWith('hub-1');

    // online bypasses 1s throttle and reloads while activeLeafId is still missing from preserved entries
    for (const fn of winListeners.get('online') ?? []) fn({ type: 'online' } as Event);
    await flush();
    expect(hubLoadHistory).toHaveBeenCalledTimes(2);
    disposeHub();

    // --- android-standalone: visibilitychange triggers Android summary refresh + loadHistory ---
    const cachedAndroid = makeSession({
      sessionId: 'and-1',
      updatedAt: new Date(1_700_000_000_000).toISOString(),
      activeLeafId: 'e1',
      entries: [e1],
    });
    const androidSessionsRef = { current: [cachedAndroid] };
    const androidLoadHistory = vi.fn(async () => {});
    const androidReattach = vi.fn(async () => false);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.10.7', config: {} });
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        return Response.json({
          ok: true,
          sessions: [{
            id: 'and-1',
            title: 'Android Task',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_090_000,
            activeLeafId: 'e2',
            summary: true,
          }],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
    await fetchProductBootstrap();

    const disposeAndroid = registerWakeFreshnessListeners({
      connectionMode: 'android-standalone',
      sessionsRef: androidSessionsRef,
      activeSessionIdRef: { current: 'and-1' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => {
        androidSessionsRef.current = typeof updater === 'function' ? updater(androidSessionsRef.current) : updater;
      },
      reattachActiveSessionRun: androidReattach,
      loadHistory: androidLoadHistory,
    });

    for (const fn of docListeners.get('visibilitychange') ?? []) fn({ type: 'visibilitychange' } as Event);
    await flush();
    expect(androidReattach).toHaveBeenCalledWith('and-1');
    expect(androidSessionsRef.current[0]?.entries).toEqual([e1]);
    expect(androidLoadHistory).toHaveBeenCalledWith('and-1');
    disposeAndroid();
  });

  it('requests includeArchived=1 on Android standalone wake and preserves archived sessions in sessionsRef', async () => {
    const docListeners = new Map<string, Set<(ev?: Event) => void>>();
    const storage = installMockStorage();
    vi.stubGlobal('window', {
      localStorage: storage,
      location: { origin: 'http://127.0.0.1:4391', hostname: '127.0.0.1', port: '4391', pathname: '/', search: '', hash: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: (ev?: Event) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: Event) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    });

    const requestedSessionUrls: string[] = [];
    const activeRecord = {
      id: 'and-active',
      title: 'Active Task',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_060_000,
      activeLeafId: 'e1',
      archived: false,
      summary: true,
    };
    const archivedRecord = {
      id: 'and-archived',
      title: 'Archived Task',
      createdAt: 1_699_999_000_000,
      updatedAt: 1_700_000_000_000,
      activeLeafId: 'a1',
      archived: true,
      summary: true,
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/android/status')) return Response.json({ ok: true, version: '2.10.9', config: {} });
      if (url.includes('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
      if (url.includes('/v1/skills')) return Response.json({ ok: true, skills: [] });
      if (url.includes('/v1/sessions')) {
        requestedSessionUrls.push(url);
        const includeArchived = url.includes('includeArchived=1') || url.includes('includeArchived=true');
        return Response.json({
          ok: true,
          sessions: includeArchived ? [activeRecord, archivedRecord] : [activeRecord],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));

    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');
    requestedSessionUrls.length = 0;

    const wakeRows = await fetchWakeSessionSummaries('android-standalone');
    expect(requestedSessionUrls).toHaveLength(1);
    expect(requestedSessionUrls[0]).toContain('/v1/sessions?includeArchived=1&summary=1');
    expect(wakeRows?.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
      { id: 'and-active', archived: false },
      { id: 'and-archived', archived: true },
    ]);

    const e1 = makeEntry('e1', null, 'user', 'active');
    const a1 = makeEntry('a1', null, 'user', 'archived');
    const sessionsRef = {
      current: [
        makeSession({
          sessionId: 'and-active',
          title: 'Active Task',
          updatedAt: new Date(1_700_000_060_000).toISOString(),
          activeLeafId: 'e1',
          archived: false,
          entries: [e1],
        }),
        makeSession({
          sessionId: 'and-archived',
          title: 'Archived Task',
          updatedAt: new Date(1_700_000_000_000).toISOString(),
          activeLeafId: 'a1',
          archived: true,
          entries: [a1],
        }),
      ],
    };

    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'android-standalone',
      sessionsRef,
      activeSessionIdRef: { current: 'and-active' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      reattachActiveSessionRun: vi.fn(async () => false),
      loadHistory: vi.fn(async () => {}),
    });

    for (const fn of docListeners.get('visibilitychange') ?? []) fn({ type: 'visibilitychange' } as Event);
    await new Promise((r) => setTimeout(r, 10));
    expect(requestedSessionUrls).toHaveLength(2);
    expect(requestedSessionUrls[1]).toContain('/v1/sessions?includeArchived=1&summary=1');
    expect(sessionsRef.current.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
      { id: 'and-active', archived: false },
      { id: 'and-archived', archived: true },
    ]);
    expect(sessionsRef.current.find((s) => s.sessionId === 'and-archived')?.entries).toEqual([a1]);
    dispose();
  });
});
