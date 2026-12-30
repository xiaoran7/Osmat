import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireProtocol, WireStreamEvent } from '@osmat/protocol';
import {
  consumeSseStream,
  describeFetchError,
  getDefaultModelCatalog,
  OSMAT_FRESH_SOCKET_SYMBOL,
  parseOpenAiCompletionsSse,
  streamWireModelTurn,
} from '../src/index.js';

const MODEL = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
const ENCODER = new TextEncoder();

function encodeSse(frames: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const f of frames) ctrl.enqueue(ENCODER.encode(f));
      ctrl.close();
    },
  });
}

function sseResponse(frames: string[]): Response {
  return new Response(encodeSse(frames), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function validFramesFor(protocol: WireProtocol, text: string): string[] {
  if (protocol === 'anthropic-messages') {
    return [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', model: 'claude-test', usage: { input_tokens: 10 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ];
  }
  if (protocol === 'openai-responses') {
    return [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'r1', model: 'gpt-test' } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'i1', output_index: 0, content_index: 0, delta: text })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', usage: { input_tokens: 10, output_tokens: 3 } } })}\n\n`,
    ];
  }
  if (protocol === 'gemini-generate-content') {
    return [
      `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } })}\n\n`,
    ];
  }
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\n`,
    'data: [DONE]\n\n',
  ];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Wire pre-delta retry, SSE watchdog, and error finish_reason', () => {
  it('retries HTTP 408 with fresh socket and fails cleanly after max retries', async () => {
    const freshFlags: unknown[] = [];
    const recovered = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-408-ok',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'ping' }],
      fetchImpl: async (_url, init) => {
        freshFlags.push((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
        if (freshFlags.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'Request Timeout' } }), {
            status: 408,
            statusText: 'Request Timeout',
            headers: { 'content-type': 'application/json', 'retry-after-ms': '10' },
          });
        }
        return sseResponse(validFramesFor('openai-completions', 'recovered-408'));
      },
    });
    expect(recovered).toMatchObject({ ok: true, text: 'recovered-408', stopReason: 'end_turn' });
    expect(freshFlags).toEqual([undefined, true]);

    let exhaustedCalls = 0;
    const exhausted = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-408-fail',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'ping' }],
      fetchImpl: async () => {
        exhaustedCalls += 1;
        return new Response('timeout', {
          status: 408,
          statusText: 'Request Timeout',
          headers: { 'retry-after-ms': '10' },
        });
      },
    });
    expect(exhaustedCalls).toBe(3);
    expect(exhausted.ok).toBe(false);
    expect(exhausted.errorMessage).toContain('HTTP 408');
  });

  it('retries pre-delta empty SSE EOF across all four protocols', async () => {
    const protocols: WireProtocol[] = [
      'openai-completions',
      'anthropic-messages',
      'openai-responses',
      'gemini-generate-content',
    ];
    await Promise.all(
      protocols.map(async (protocol) => {
        const freshFlags: unknown[] = [];
        const res = await streamWireModelTurn({
          endpointBase: 'https://api.example.com/v1',
          apiKey: 'sk-test-fixture',
          sessionId: `sess-eof-${protocol}`,
          model: MODEL,
          systemBlocks: [],
          tools: [],
          protocolOverride: protocol,
          messages: [{ role: 'user', content: 'hello' }],
          fetchImpl: async (_url, init) => {
            freshFlags.push((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
            if (freshFlags.length === 1) return sseResponse([]);
            return sseResponse(validFramesFor(protocol, `ok-${protocol}`));
          },
        });
        expect(res).toMatchObject({ ok: true, text: `ok-${protocol}` });
        expect(freshFlags).toEqual([undefined, true]);
      }),
    );
  });

  it('stops pre-delta EOF retry immediately when caller aborts during backoff', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const res = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-eof-abort',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      signal: ctrl.signal,
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'hello' }],
      fetchImpl: async () => {
        calls += 1;
        setTimeout(() => ctrl.abort(), 15);
        return sseResponse([]);
      },
    });
    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.errorMessage).toBe('Wire request aborted during retry backoff');
    expect(res.streamInterrupted).toBeUndefined();
  });

  it('does not retry post-delta EOF and preserves streamInterrupted: true', async () => {
    let calls = 0;
    const res = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-post-delta-eof',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'hello' }],
      fetchImpl: async () => {
        calls += 1;
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial-token' } }] })}\n\n`,
        ]);
      },
    });
    expect(calls).toBe(1);
    expect(res).toMatchObject({ ok: false, streamInterrupted: true, text: 'partial-token' });
  });

  it('does not retry non-EOF streamError frames (content_filter / API error)', async () => {
    for (const frames of [
      [`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] })}\n\n`],
      [`data: ${JSON.stringify({ error: { message: 'invalid request payload' } })}\n\n`],
    ]) {
      let calls = 0;
      const res = await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'sk-test-fixture',
        sessionId: 'sess-non-eof',
        model: MODEL,
        systemBlocks: [],
        tools: [],
        protocolOverride: 'openai-completions',
        messages: [{ role: 'user', content: 'hello' }],
        fetchImpl: async () => {
          calls += 1;
          return sseResponse(frames);
        },
      });
      expect(calls).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.streamInterrupted).toBeUndefined();
    }
  });

  it('rejects SSE idle watchdog with TimeoutError before reader.cancel() resolves read and unrefs timer', async () => {
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
      const handle = realSetTimeout(cb, ms, ...args);
      if (handle && typeof handle === 'object' && 'unref' in handle) {
        const origUnref = (handle as { unref: () => unknown }).unref.bind(handle);
        (handle as { unref: () => unknown }).unref = () => {
          unrefSpy();
          return origUnref();
        };
      }
      return handle;
    }) as typeof setTimeout);

    const stalled = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
    });

    await expect(consumeSseStream(stalled, () => undefined, undefined, 25)).rejects.toSatisfy((err: unknown) => {
      return err instanceof DOMException && err.name === 'TimeoutError' && /idle timeout after 25ms/.test(err.message);
    });
    expect(unrefSpy).toHaveBeenCalledTimes(1);
  });

  it('retries stalled pre-delta SSE stream after idle watchdog timeout', async () => {
    vi.useFakeTimers();
    const freshFlags: unknown[] = [];
    const turnPromise = streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-idle-retry',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'hello' }],
      fetchImpl: async (_url, init) => {
        freshFlags.push((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
        if (freshFlags.length === 1) {
          const stalled = new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => undefined);
            },
          });
          return new Response(stalled, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return sseResponse(validFramesFor('openai-completions', 'recovered-idle'));
      },
    });

    await vi.advanceTimersByTimeAsync(92_000);
    const res = await turnPromise;
    expect(res).toMatchObject({ ok: true, text: 'recovered-idle' });
    expect(freshFlags).toEqual([undefined, true]);
  });

  it('classifies SSE idle timeout errors as retryable FETCH_TIMEOUT in describeFetchError', () => {
    const plain = describeFetchError(new Error('SSE stream idle timeout after 90000ms'), 90_000);
    expect(plain).toMatchObject({
      code: 'FETCH_TIMEOUT',
      retryable: true,
      timedOut: true,
    });

    const domTimeout = describeFetchError(
      new DOMException('SSE stream idle timeout after 90000ms', 'TimeoutError'),
      90_000,
    );
    expect(domTimeout).toMatchObject({
      code: 'FETCH_TIMEOUT',
      retryable: true,
      timedOut: true,
    });
  });

  it('fails Chat Completions finish_reason "error" without flushing tools or retrying', async () => {
    const errorFrames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'halfway', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'error' }] })}\n\n`,
      'data: [DONE]\n\n',
    ];

    const parsed = await parseOpenAiCompletionsSse(encodeSse(errorFrames), {
      markFirstDelta: () => undefined,
    });
    expect(parsed.stopReason).toBe('error');
    expect(parsed.streamError).toContain('finish_reason "error"');
    expect(parsed.toolCalls).toEqual([]);

    let calls = 0;
    const events: WireStreamEvent[] = [];
    const res = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-fixture',
      sessionId: 'sess-finish-error',
      model: MODEL,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'hello' }],
      onEvent: (ev) => events.push(ev),
      fetchImpl: async () => {
        calls += 1;
        return sseResponse(errorFrames);
      },
    });
    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.stopReason).toBe('error');
    expect(res.toolCalls).toEqual([]);
    expect(res.streamInterrupted).toBeUndefined();
    expect(events.some((ev) => ev.type === 'error')).toBe(true);
    expect(events.some((ev) => ev.type === 'done')).toBe(false);
  });
});
