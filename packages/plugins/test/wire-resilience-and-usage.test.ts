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

  it('suppresses unfinished tool flushes on streamError/EOF across all three parsers while retaining prior completed tools', async () => {
    // 1. Anthropic: completed tool_1 retained; unfinished tool_2 suppressed on mid-stream error & EOF
    const anthEvents: WireStreamEvent[] = [];
    const anthErr = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4' } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_done', name: 'read_file' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"中文.md"}' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool_cut', name: 'write_file' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"未完成' } })}\n\n`,
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: 'overloaded_error' } })}\n\n`,
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => anthEvents.push(ev) });
    expect(anthErr.streamError).toBe('overloaded_error');
    expect(anthErr.toolCalls).toHaveLength(1);
    expect(anthErr.toolCalls[0]).toMatchObject({ id: 'tool_done', name: 'read_file', input: { path: '中文.md' } });
    expect(anthEvents.filter((e) => e.type === 'tool_call_ready')).toHaveLength(1);

    const anthEofEvents: WireStreamEvent[] = [];
    const anthEof = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4' } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_eof', name: 'exec' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"cmd":"ls' } })}\n\n`,
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => anthEofEvents.push(ev) });
    expect(anthEof.streamError).toContain('Unexpected EOF');
    expect(anthEof.toolCalls).toEqual([]);
    expect(anthEofEvents.filter((e) => e.type === 'tool_call_ready')).toEqual([]);

    // 2. OpenAI Responses: unfinished pending tool suppressed on response.failed and EOF
    const respEvents: WireStreamEvent[] = [];
    const respFailed = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_cut', name: 'exec' } }),
      sseFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"cmd":"echo 你好' }),
      sseFrame({ type: 'response.failed', response: { error: { message: 'server_error' } } }),
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => respEvents.push(ev) });
    expect(respFailed.streamError).toBe('server_error');
    expect(respFailed.toolCalls).toEqual([]);
    expect(respEvents.filter((e) => e.type === 'tool_call_ready')).toEqual([]);

    // 3. OpenAI Chat Completions: unfinished tool suppressed on string error + trailing [DONE], finish_reason, and EOF
    const chatEvents: WireStreamEvent[] = [];
    const chatStrErr = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({ error: null, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_chat_1', function: { name: 'read_file', arguments: '{"path":"测试' } }] } }] }),
      sseFrame({ error: 'upstream_timeout' }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => chatEvents.push(ev) });
    expect(chatStrErr.streamError).toBe('upstream_timeout');
    expect(chatStrErr.toolCalls).toEqual([]);
    expect(chatEvents.filter((e) => e.type === 'tool_call_ready')).toEqual([]);

    const chatEofEvents: WireStreamEvent[] = [];
    const chatEof = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_eof', function: { name: 'read_file', arguments: '{"p":' } }] } }] }),
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => chatEofEvents.push(ev) });
    expect(chatEof.streamError).toContain('Unexpected EOF');
    expect(chatEof.toolCalls).toEqual([]);
    expect(chatEofEvents.filter((e) => e.type === 'tool_call_ready')).toEqual([]);
  });

  it('rejects Anthropic ping-only streams, fast-paths high-frequency pings, and surfaces abnormal stop/refusal reasons', async () => {
    // 1. Anthropic ping-only streams (event: ping and data-only ping) report Unexpected EOF
    for (const raw of [
      `event: ping\ndata: {"type":"ping"}\n\n`,
      `data: {"type":"ping"}\n\n`,
    ]) {
      const pingOnly = await parseAnthropicMessagesSse(byteStream(raw), { markFirstDelta: () => {} });
      expect(pingOnly.streamError).toContain('no events');
    }

    // High-frequency duplicate pings mixed with normal stream succeed quickly without false EOF
    const manyPings = Array.from({ length: 500 }, () => 'event: ping\ndata: {"type":"ping"}\n\n').join('');
    const mixedPing = await parseAnthropicMessagesSse(byteStream([
      manyPings,
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4' } })}\n\n`,
      `event: ping\ndata: {"type":"ping"}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正常响应' } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(mixedPing.streamError).toBeUndefined();
    expect(mixedPing.text).toBe('正常响应');
    expect(mixedPing.stopReason).toBe('length');

    // 2. Anthropic stop_reason: refusal -> streamError + stopReason: 'error'
    const anthRefusal = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Cannot comply.' } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'refusal' } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(anthRefusal.text).toBe('Cannot comply.');
    expect(anthRefusal.stopReason).toBe('error');
    expect(anthRefusal.streamError).toContain('refusal');

    // 3. OpenAI Responses: response.refusal.delta + content_filter -> error; refusal message part fallback; max_output_tokens -> length
    const respFilter = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.refusal.delta', delta: '拒绝回答：安全策略' }),
      sseFrame({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }),
    ].join('')), { markFirstDelta: () => {} });
    expect(respFilter.text).toBe('拒绝回答：安全策略');
    expect(respFilter.stopReason).toBe('error');
    expect(respFilter.streamError).toContain('content_filter');

    const respRefusalPart = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Policy refusal' }] }],
        },
      }),
    ].join('')), { markFirstDelta: () => {} });
    expect(respRefusalPart.streamError).toBeUndefined();
    expect(respRefusalPart.text).toBe('Policy refusal');
    expect(respRefusalPart.stopReason).toBe('end_turn');

    const respMaxTokens = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_text.delta', delta: 'cut' }),
      sseFrame({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }),
    ].join('')), { markFirstDelta: () => {} });
    expect(respMaxTokens.streamError).toBeUndefined();
    expect(respMaxTokens.stopReason).toBe('length');

    // 4. OpenAI Chat Completions: delta.refusal + finish_reason: content_filter -> error; error: null parses normally
    const chatFilter = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({ error: null, choices: [{ index: 0, delta: { refusal: '内容被过滤' } }] }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {} });
    expect(chatFilter.text).toBe('内容被过滤');
    expect(chatFilter.stopReason).toBe('error');
    expect(chatFilter.streamError).toContain('content_filter');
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
