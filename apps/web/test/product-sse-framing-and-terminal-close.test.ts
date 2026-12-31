/**
 * Regression tests for Web SSE CRLF/CR chunk framing, comment lines, and post-terminal close handling.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRODUCT_SETTINGS,
  attachActiveProductRunStream,
  streamProductRun,
  type NormalizedRunStreamEvent,
  type StreamProductRunParams,
} from '../src/state/productSseClient';
import { normalizeSseChunk, parseSseBlock } from '../src/state/productSseFraming';
import { runAttachActiveRunLoop } from '../src/state/productSseReplayRecovery';
import { reconcileDetachedRunDisconnect } from '../src/state/productRunDisconnectReconciler';
import { getActiveStoreMessages } from '../src/i18n/storeToastMessages';

const encoder = new TextEncoder();

function makeChunkedSseResponse(
  chunks: string[],
  headers: Record<string, string> = {},
  errorAfterChunks?: Error,
): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!));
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

function baseStreamParams(
  signal: AbortSignal,
  onEvent: (ev: NormalizedRunStreamEvent) => void,
  overrides: Partial<StreamProductRunParams> = {},
): StreamProductRunParams {
  return {
    connectionMode: 'server-hub',
    streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
    runId: 'run-sse-1',
    sessionId: 'sess-sse-1',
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  [false, undefined, false],
  [false, 'osmat', false],
  [true, 'osmat', true],
  [true, 'codex', false],
] as const)('sends suggestedReplies=%s for agent %s as suggestNextPrompt=%s', async (suggestedReplies, agentId, expected) => {
  vi.stubGlobal('window', {
    location: new URL('https://example.org/'),
    localStorage: { getItem: () => JSON.stringify({ chat: { suggestedReplies } }) },
  });
  let body: unknown;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return makeChunkedSseResponse(['event: run_done\ndata: {"type":"run_done","finalText":"ok"}\n\n']);
  });
  await streamProductRun(baseStreamParams(new AbortController().signal, () => {}, { agentId }));
  expect(body).toMatchObject({ suggestNextPrompt: expected });
});

describe('productSseFraming pure helpers', () => {
  it('normalizes split CRLF and standalone CR sequences across chunk boundaries', () => {
    const step1 = normalizeSseChunk('data: {"a":1}\r', false);
    expect(step1).toEqual({ text: 'data: {"a":1}\n', pendingCr: true });

    const empty = normalizeSseChunk('', step1.pendingCr);
    expect(empty).toEqual({ text: '', pendingCr: true });

    const step2 = normalizeSseChunk('\n\r\ndata: {"b":2}\r', empty.pendingCr);
    expect(step2).toEqual({ text: '\ndata: {"b":2}\n', pendingCr: true });

    const step3 = normalizeSseChunk('\rdata: {"c":3}', step2.pendingCr);
    expect(step3).toEqual({ text: '\ndata: {"c":3}', pendingCr: false });
  });

  it('parses blocks with leading comment lines and ignores comment-only blocks', () => {
    expect(parseSseBlock(': keepalive\n: ping')).toBeNull();
    expect(parseSseBlock(': keepalive\nid: 9')).toBeNull();
    expect(
      parseSseBlock(': keepalive\nid: 7\nevent: text_delta\ndata: {"delta":"ok"}'),
    ).toEqual({
      eventName: 'text_delta',
      seq: 7,
      data: '{"delta":"ok"}',
    });
  });
});

describe('consumeSseResponse framing and comments', () => {
  it('splits adjacent events when \\r\\n\\r\\n is divided across chunks and preserves onEventId', async () => {
    const raw =
      'id: 1\r\nevent: text_delta\r\ndata: {"type":"text_delta","runId":"r1","sessionId":"s1","turn":1,"delta":"hello "}\r\n\r\n' +
      'id: 2\r\nevent: text_delta\r\ndata: {"type":"text_delta","runId":"r1","sessionId":"s1","turn":1,"delta":"world"}\r\n\r\n' +
      'id: 3\r\nevent: run_done\r\ndata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"hello world"}\r\n\r\n';
    // Split specifically right after the first `\r` of the first `\r\n\r\n` delimiter,
    // and also split inside the second `\r\n\r\n` between `\r\n\r` and `\n`.
    const firstSep = raw.indexOf('\r\n\r\n');
    const secondSep = raw.indexOf('\r\n\r\n', firstSep + 4);
    const chunks = [
      raw.slice(0, firstSep + 1), // ends with `\r`
      raw.slice(firstSep + 1, secondSep + 3), // starts with `\n\r\n`, ends with `\r\n\r`
      raw.slice(secondSep + 3), // starts with `\n`
    ];

    vi.stubGlobal('fetch', vi.fn(async () => makeChunkedSseResponse(chunks)));

    const events: NormalizedRunStreamEvent[] = [];
    const seenIds: number[] = [];
    const ctrl = new AbortController();

    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/r1/events',
      sessionId: 's1',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onEvent: (ev) => events.push(ev),
      onEventId: (seq) => seenIds.push(seq),
    });

    expect(completed).toBe(true);
    expect(seenIds).toEqual([1, 2, 3]);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'text_delta', 'run_done']);
    expect(
      events
        .filter((e): e is Extract<NormalizedRunStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join(''),
    ).toBe('hello world');
  });

  it('handles standalone \\r line endings including chunk-split \\r\\r delimiters', async () => {
    const chunks = [
      'id: 10\revent: text_delta\rdata: {"type":"text_delta","runId":"r1","sessionId":"s1","turn":1,"delta":"cr"}\r',
      '\rid: 11\revent: run_done\rdata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"cr"}\r\r',
    ];

    vi.stubGlobal('fetch', vi.fn(async () => makeChunkedSseResponse(chunks)));

    const events: NormalizedRunStreamEvent[] = [];
    const seenIds: number[] = [];
    const ctrl = new AbortController();

    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/r1/events',
      sessionId: 's1',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onEvent: (ev) => events.push(ev),
      onEventId: (seq) => seenIds.push(seq),
    });

    expect(completed).toBe(true);
    expect(seenIds).toEqual([10, 11]);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });

  it('dispatches CR-delimited terminal frame before EOF and ignores a subsequent trailing LF', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      })),
    );

    const events: NormalizedRunStreamEvent[] = [];
    const seenIds: number[] = [];
    const ctrl = new AbortController();

    const attachPromise = attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/r1/events',
      sessionId: 's1',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onEvent: (ev) => events.push(ev),
      onEventId: (seq) => seenIds.push(seq),
    });

    const waitTick = () => new Promise<void>((resolve) => setTimeout(resolve, 15));
    await waitTick();

    controller.enqueue(
      encoder.encode(
        'id: 11\revent: run_done\rdata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"done"}\r',
      ),
    );
    controller.enqueue(encoder.encode('\r'));
    await waitTick();

    // Must dispatch both callbacks once before EOF while the stream stays open.
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('run_done');
    expect(seenIds).toEqual([11]);

    // A subsequent trailing LF (completing a split CRLF) must not duplicate or trigger callbacks again.
    controller.enqueue(encoder.encode('\n'));
    await waitTick();

    expect(events).toHaveLength(1);
    expect(seenIds).toEqual([11]);

    controller.close();
    const completed = await attachPromise;
    expect(completed).toBe(true);
    expect(events).toHaveLength(1);
    expect(seenIds).toEqual([11]);
  });

  it('emits events after leading : keepalive comments while keeping comment-only blocks no-ops', async () => {
    const chunks = [
      ': keepalive\n\n',
      ': keepalive\nid: 99\n\n',
      ': keepalive\nid: 4\nevent: text_delta\ndata: {"type":"text_delta","runId":"r1","sessionId":"s1","turn":1,"delta":"after-comment"}\n\n',
      ': heartbeat\n: another comment\nid: 5\nevent: run_done\ndata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"after-comment"}\n\n',
    ];

    vi.stubGlobal('fetch', vi.fn(async () => makeChunkedSseResponse(chunks)));

    const events: NormalizedRunStreamEvent[] = [];
    const seenIds: number[] = [];
    const ctrl = new AbortController();

    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/r1/events',
      sessionId: 's1',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onEvent: (ev) => events.push(ev),
      onEventId: (seq) => seenIds.push(seq),
    });

    expect(completed).toBe(true);
    // Comment-only blocks (including `: keepalive\nid: 99` without data) must not advance onEventId.
    expect(seenIds).toEqual([4, 5]);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });

  it('streamProductRun consumes split CRLF and leading comments cleanly end-to-end', async () => {
    const chunks = [
      ': keepalive\r\nid: 1\r\nevent: text_delta\r\ndata: {"type":"text_delta","runId":"r-stream","sessionId":"sess-sse-1","turn":1,"delta":"ok"}\r',
      '\n\r\nid: 2\r\nevent: run_done\r\ndata: {"type":"run_done","runId":"r-stream","sessionId":"sess-sse-1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"ok"}\r\n\r\n',
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeChunkedSseResponse(chunks, { 'x-osmat-run-id': 'r-stream', 'x-osmat-session-id': 'sess-sse-1' })),
    );

    const events: NormalizedRunStreamEvent[] = [];
    const ctrl = new AbortController();
    await streamProductRun(baseStreamParams(ctrl.signal, (ev) => events.push(ev)));

    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });
});

it('reports the selected DAG mode when compiling a weak model plan offline', async () => {
  const events: NormalizedRunStreamEvent[] = [];
  await streamProductRun(baseStreamParams(new AbortController().signal, event => events.push(event), {
    connectionMode: 'browser-local',
    harnessMode: 'omo-dag',
    strengthProfile: 'weak-omo',
    permissionPolicy: 'plan',
  }));
  expect(events.find(event => event.type === 'run_start')).toMatchObject({ resolvedMode: 'omo-dag' });
  const compiled = events.find(event => event.type === 'prompt_compiled');
  expect(compiled?.prompt.combinedText).toContain('<plan_mode_readonly>');
});

describe('post-terminal stream close handling', () => {
  it('runAttachActiveRunLoop returns true cleanly when stream throws after run_done or run_error', async () => {
    for (const terminalType of ['run_done', 'run_error'] as const) {
      const fetchWithTimeout = vi.fn(async () => new Response(null, { status: 200 }));
      const emitted: Array<{ type: string }> = [];
      const ctrl = new AbortController();

      const completed = await runAttachActiveRunLoop<{ type: string }>({
        eventsUrl: 'http://127.0.0.1:4390/v1/runs/r-term/events',
        sessionId: 's-term',
        modelId: 'gpt-5.4',
        signal: ctrl.signal,
        onEvent: (ev) => emitted.push(ev),
        defaultIdleTimeoutMs: 45_000,
        buildRequestInit: (_url, _lastSeq, signal) => ({ method: 'GET', signal }),
        fetchWithTimeout,
        consumeSse: async (_res, _sid, _model, emit, _idle, onEventId) => {
          onEventId?.(1);
          emit({ type: 'text_delta' });
          onEventId?.(2);
          emit({ type: terminalType });
          throw new TypeError('terminated');
        },
      });

      expect(completed).toBe(true);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(emitted.map((e) => e.type)).toEqual(['text_delta', terminalType]);
    }
  });

  it('attachActiveProductRunStream returns true when TCP reset occurs after run_done', async () => {
    const chunks = [
      'id: 1\nevent: run_done\ndata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"done"}\n\n',
    ];
    const fetchMock = vi.fn(async () => makeChunkedSseResponse(chunks, {}, new TypeError('terminated')));
    vi.stubGlobal('fetch', fetchMock);

    const events: NormalizedRunStreamEvent[] = [];
    const ctrl = new AbortController();

    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/r1/events',
      sessionId: 's1',
      modelId: 'gpt-5.4',
      signal: ctrl.signal,
      onEvent: (ev) => events.push(ev),
    });

    expect(completed).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events.map((e) => e.type)).toEqual(['run_done']);
  });

  it('runAttachActiveRunLoop still retries and throws on genuine pre-terminal stream errors', async () => {
    vi.useFakeTimers();
    try {
      const fetchWithTimeout = vi.fn(async () => new Response(null, { status: 200 }));
      const ctrl = new AbortController();

      const promise = runAttachActiveRunLoop<{ type: string }>({
        eventsUrl: 'http://127.0.0.1:4390/v1/runs/r-err/events',
        sessionId: 's-err',
        modelId: 'gpt-5.4',
        signal: ctrl.signal,
        onEvent: () => {},
        defaultIdleTimeoutMs: 45_000,
        buildRequestInit: (_url, _lastSeq, signal) => ({ method: 'GET', signal }),
        fetchWithTimeout,
        consumeSse: async () => {
          throw new Error('ECONNRESET');
        },
      });
      const assertion = expect(promise).rejects.toThrow('ECONNRESET');
      await vi.runAllTimersAsync();
      await assertion;
      expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconcileDetachedRunDisconnect suppresses connection-interrupted toast when sawTerminal is true', async () => {
    const pushToast = vi.fn();
    const appendErrorTextIfEmpty = vi.fn();
    const finalizeTail = vi.fn();
    const cancelPendingDelta = vi.fn();
    const clearRunApproval = vi.fn();
    const ctrl = new AbortController();

    const result = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4390',
      sessionId: 's-term',
      runIds: ['r-term'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: ctrl.signal,
      sawTerminal: true,
      streamError: new Error('terminated'),
      processor: { cancelPendingDelta, finalizeTail, appendErrorTextIfEmpty },
      streamingRunRef: { current: null },
      runAbortRef: { current: null },
      setStreamingRun: vi.fn(),
      upsertApproval: vi.fn(),
      clearRunApproval,
      pushToast,
    });

    expect(result.keepActiveState).toBe(false);
    expect(pushToast).not.toHaveBeenCalled();
    expect(appendErrorTextIfEmpty).not.toHaveBeenCalled();
    expect(finalizeTail).toHaveBeenCalledTimes(1);
    expect(clearRunApproval).toHaveBeenCalledWith(['r-term'], 's-term');
  });

  it('reconcileDetachedRunDisconnect still reports pre-terminal stream errors when run is no longer active', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
    );

    const pushToast = vi.fn();
    const appendErrorTextIfEmpty = vi.fn();
    const finalizeTail = vi.fn();
    const cancelPendingDelta = vi.fn();
    const ctrl = new AbortController();

    const result = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4390',
      sessionId: 's-fail',
      runIds: ['r-fail'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: ctrl.signal,
      sawTerminal: false,
      streamError: new Error('socket hang up'),
      processor: { cancelPendingDelta, finalizeTail, appendErrorTextIfEmpty },
      streamingRunRef: { current: null },
      runAbortRef: { current: null },
      setStreamingRun: vi.fn(),
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast,
    });

    const expectedMsg = getActiveStoreMessages().toastConnectionInterrupted('socket hang up');
    expect(result.keepActiveState).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(expectedMsg);
    expect(appendErrorTextIfEmpty).toHaveBeenCalledWith(expectedMsg);
    expect(finalizeTail).toHaveBeenCalledTimes(1);
  });
});
