/**
 * Wire Client Retry Backoff Guards, Non-SSE Rejection, Responses Dedup/Cancellation & Usage Accounting Tests.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { WireStreamEvent } from '@osmat/protocol';
import {
  getBuiltinModelCatalog,
  parseAnthropicMessagesSse,
  parseOpenAiCompletionsSse,
  parseOpenAiResponsesSse,
  redactSecretInErrorText,
  streamWireModelTurn,
} from '../src/index.js';

function sseFrame(data: unknown): string {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

function byteStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i >= bytes.length) {
        ctrl.close();
        return;
      }
      ctrl.enqueue(bytes.subarray(i, i + 1));
      i += 1;
    },
  });
}

describe('Wire Client Retry Guards, Responses Dedup & Usage Accounting (@osmat/plugins)', () => {
  it('honors retry-after-ms and Retry-After up to 60s, emits clean backoff abort error, rejects non-SSE HTTP 200, and guards empty SSE streams', async () => {
    const sonnet = getBuiltinModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;

    // 1. Retry-After (30s, >60s clamped to 60_000ms) & retry-after-ms & HTTP-date & blank fallback
    const recordedDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === 'number' && ms < 80_000) recordedDelays.push(ms);
      return origSetTimeout(fn, 0, ...args);
    }) as typeof setTimeout;
    try {
      let attempt = 0;
      const retryHeaders: Array<Record<string, string>> = [
        { 'Retry-After': '30' },
        { 'retry-after-ms': '90000' },
      ];
      await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: 's_retry',
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        fetchImpl: async () => {
          const hdrs = retryHeaders[attempt] ?? {};
          attempt += 1;
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: hdrs });
        },
      });
      expect(recordedDelays).toEqual([30_000, 60_000]);

      recordedDelays.length = 0;
      let dateAttempt = 0;
      const futureDate = new Date(Date.now() + 25_000).toUTCString();
      await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: 's_retry_date',
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        fetchImpl: async () => {
          dateAttempt += 1;
          const hdrs = dateAttempt === 1 ? { 'Retry-After': futureDate } : { 'Retry-After': '   ', 'retry-after-ms': '   ' };
          return new Response('', { status: 529, headers: hdrs });
        },
      });
      expect(recordedDelays[0]).toBeGreaterThanOrEqual(20_000);
      expect(recordedDelays[0]).toBeLessThanOrEqual(30_000);
      expect(recordedDelays[1]).toBe(1500);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // 2. Abort during 429/529 retry backoff emits clean abort error without statusCode
    for (const status of [429, 529]) {
      const ac = new AbortController();
      const events: WireStreamEvent[] = [];
      const res = await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: `s_abort_${status}`,
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        signal: ac.signal,
        onEvent: (ev) => events.push(ev),
        fetchImpl: async () => {
          setTimeout(() => ac.abort(), 10);
          return new Response(JSON.stringify({ error: { message: 'busy' } }), { status, headers: { 'Retry-After': '10' } });
        },
      });
      expect(res.ok).toBe(false);
      expect(res.stopReason).toBe('error');
      expect(res.usage.reported).toBe(false);
      expect(res.errorMessage).toContain('aborted during retry backoff');
      expect(events).toEqual([{ type: 'error', message: 'Wire request aborted during retry backoff' }]);
    }

    // 3. HTTP 200 non-SSE Content-Type rejected fast; empty/keepalive-only SSE rejected across protocols
    const nonSse = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'k',
      sessionId: 's_nonsse',
      model: sonnet,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Proxy error page' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    });
    expect(nonSse.ok).toBe(false);
    expect(nonSse.errorMessage).toContain('Unexpected HTTP 200 Content-Type');
    expect(nonSse.errorMessage).toContain('Proxy error page');

    for (const parser of [parseAnthropicMessagesSse, parseOpenAiResponsesSse, parseOpenAiCompletionsSse]) {
      const empty = await parser(byteStream(''), { markFirstDelta: () => {} });
      expect(empty.streamError).toContain('no events');
      const keepalive = await parser(byteStream(': keepalive\r\n\r\n: ping\n\n'), { markFirstDelta: () => {} });
      expect(keepalive.streamError).toContain('no events');
    }
  });

  it('deduplicates OpenAI Responses tool calls, handles arguments.done, clears pending on terminal, and surfaces response.cancelled', async () => {
    // 1. output_item.done omits call_id with multi-byte UTF-8 args -> emitted once with real call_id
    const dedup = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_item_1', type: 'function_call', call_id: 'call_real_1', name: 'read_file' } }),
      sseFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_item_1', delta: '{"path":"文档/说明.md"}' }),
      sseFrame({ type: 'response.output_item.done', output_index: 0, item: { id: 'fc_item_1', type: 'function_call', name: 'read_file', arguments: '{"path":"文档/说明.md"}' } }),
      sseFrame({ type: 'response.completed', response: { status: 'completed', output: [{ id: 'fc_item_1', type: 'function_call', call_id: 'call_real_1', name: 'read_file', arguments: '{"path":"文档/说明.md"}' }] } }),
    ].join('')), { markFirstDelta: () => {} });
    expect(dedup.streamError).toBeUndefined();
    expect(dedup.toolCalls).toHaveLength(1);
    expect(dedup.toolCalls[0]).toMatchObject({ id: 'call_real_1', name: 'read_file', input: { path: '文档/说明.md' } });

    // 2. response.function_call_arguments.done as sole argument source + response.completed / incomplete without output_item.done
    for (const termType of ['response.completed', 'response.incomplete'] as const) {
      const doneOnly = await parseOpenAiResponsesSse(byteStream([
        sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
        sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'list_files' } }),
        sseFrame({ type: 'response.function_call_arguments.done', item_id: 'fc_2', arguments: '{"dir":"packages"}' }),
        sseFrame({ type: termType, response: { status: termType === 'response.incomplete' ? 'incomplete' : 'completed', output: [{ id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'list_files' }] } }),
      ].join('')), { markFirstDelta: () => {} });
      expect(doneOnly.streamError).toBeUndefined();
      expect(doneOnly.toolCalls).toHaveLength(1);
      expect(doneOnly.toolCalls[0]?.input).toEqual({ dir: 'packages' });
    }

    // 3. response.cancelled clears pendingItems and reports cancellation instead of Unexpected EOF
    const cancelled = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_c', type: 'function_call', call_id: 'call_c', name: 'read_file' } }),
      sseFrame({ type: 'response.cancelled', response: { model: 'gpt-5-live', status: 'cancelled' } }),
    ].join('')), { markFirstDelta: () => {} });
    expect(cancelled.streamError).toBe('OpenAI Responses stream cancelled');
    expect(cancelled.payloadModel).toBe('gpt-5-live');
  });

  it('tracks reported flag, Anthropic cold-cache cacheInputTokens, normalized totalInputTokens, and DeepSeek miss-only usage', async () => {
    const stream = (text: string) => new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(text));
        ctrl.close();
      },
    });

    // Anthropic cold-cache write (1200 uncached + 4920 cache_creation = 6120)
    const anthCold = await parseAnthropicMessagesSse(stream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4', usage: { input_tokens: 1200, cache_creation_input_tokens: 4920 } } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(anthCold.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 50,
      totalInputTokens: 6120,
      cacheInputTokens: 6120,
      cacheReadTokens: 0,
      cacheWriteTokens: 4920,
      reported: true,
    });

    // DeepSeek miss-only fallback
    const dsMiss = await parseOpenAiCompletionsSse(stream([
      sseFrame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      sseFrame({ choices: [], usage: { prompt_cache_miss_tokens: 2000, completion_tokens: 30 } }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {} });
    expect(dsMiss.usage).toEqual({
      inputTokens: 2000,
      outputTokens: 30,
      totalInputTokens: 2000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });

    // Omitted usage reports reported: false
    const omitted = await parseOpenAiCompletionsSse(stream([
      sseFrame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {} });
    expect(omitted.usage.reported).toBe(false);
    expect(omitted.usage.totalInputTokens).toBeUndefined();
  });

  it('redactSecretInErrorText scrubs apiKey (>=6 chars) and URL credentials without corrupting short keys', () => {
    const key = 'sk-test-fixture-redaction-0001';
    const raw = `Auth failed for ${key} (repeat ${key}) on https://u:p@host.example/v1?api_key=abc123&token=xyz`;
    const redacted = redactSecretInErrorText(raw, `  ${key}  `);
    expect(redacted).not.toContain(key);
    expect(redacted).not.toContain('u:p');
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('xyz');
    expect(redacted).toContain('Auth failed for *** (repeat ***) on https://***@host.example/v1?api_key=***&token=***');

    // Keys shorter than 6 chars must not corrupt ordinary error words
    expect(redactSecretInErrorText('Upstream error occurred', 'error')).toBe('Upstream error occurred');
    expect(redactSecretInErrorText('Plain error', '')).toBe('Plain error');
  });
});
