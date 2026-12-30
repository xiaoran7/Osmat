/**
 * Wire Client Retry Backoff Guards, Non-SSE Rejection, Responses Dedup/Cancellation & Usage Accounting Tests.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { WireStreamEvent } from '@osmat/protocol';
import {
  getDefaultModelCatalog,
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
  it.each(['insufficient_quota', 'usageLimitReached', '额度已用尽'])('stops on explicit quota exhaustion: %s', async code => {
    let requests = 0;
    const events: WireStreamEvent[] = [];
    const result = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1', apiKey: 'test', sessionId: 'exhausted',
      model: getDefaultModelCatalog()[0]!, systemBlocks: [], messages: [{ role: 'user', content: 'Hi' }], tools: [],
      onEvent: event => events.push(event),
      fetchImpl: async () => {
        requests++;
        return Response.json({ error: { code, message: 'Quota unavailable' } }, { status: 429, headers: { 'retry-after-ms': '1' } });
      },
    });
    expect(requests).toBe(1);
    expect(result.errorMessage).toContain('HTTP 429');
    expect(events).toMatchObject([{ type: 'error', statusCode: 429 }]);
  });

  it.each(['none', 'prefix', 'complete'])('preserves all Responses messages with %s streamed before completion', async mode => {
    const output = ['前言', '完整答案'].map((text, index) => ({
      type: 'message', id: `item-${index}`, content: [{ type: 'output_text', text }],
    }));
    const deltas: string[] = [];
    const parsed = await parseOpenAiResponsesSse(byteStream([
      mode === 'none' ? '' : sseFrame({ type: 'response.output_text.delta', item_id: 'item-0', delta: mode === 'prefix' ? '前' : '前言' }),
      mode === 'none' ? '' : sseFrame({ type: 'response.output_item.done', output_index: 0, item: output[0] }),
      sseFrame({ type: 'response.completed', response: { output } }),
    ].join('')), {
      markFirstDelta: () => {},
      onEvent: event => { if (event.type === 'text_delta') deltas.push(event.delta); },
    });
    expect(parsed.streamError).toBeUndefined();
    expect(parsed.text).toBe('前言完整答案');
    expect(deltas.join('')).toBe(parsed.text);
  });

  it('does not report a delta-only Responses stream as complete when the connection closes', async () => {
    const chunk = sseFrame({ type: 'response.output_text.delta', delta: 'partial' });
    const parsed = await parseOpenAiResponsesSse(byteStream(chunk), { markFirstDelta: () => {} });
    expect(parsed.text).toBe('partial');
    expect(parsed.stopReason).toBe('error');
    expect(parsed.streamError).toContain('Unexpected EOF');
  });

  it('honors retry-after-ms and Retry-After up to 60s, emits clean backoff abort error, rejects non-SSE HTTP 200, and guards empty SSE streams', async () => {
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;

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

  it('preserves positive Anthropic prompt/cache usage when message_delta reports zeros while applying positive updates', async () => {
    // 1. message_delta with zero prompt/cache fields and positive output_tokens preserves message_start counts
    const zeroPromptEvents: WireStreamEvent[] = [];
    const preserved = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 12000,
            cache_read_input_tokens: 48000,
            cache_creation_input_tokens: 2000,
            output_tokens: 1,
          },
        },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 85,
        },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => zeroPromptEvents.push(ev) });
    expect(preserved.usage).toEqual({
      inputTokens: 12000,
      outputTokens: 85,
      totalInputTokens: 62000,
      cacheInputTokens: 62000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 2000,
      reported: true,
    });
    const preservedUsageEvents = zeroPromptEvents.filter((e) => e.type === 'usage');
    expect(preservedUsageEvents).toHaveLength(2);
    expect(preservedUsageEvents[1]?.type === 'usage' && preservedUsageEvents[1].usage).toEqual(preserved.usage);

    // 2. message_delta with only zero values after positive message_start does not overwrite or emit degraded usage
    const allZeroEvents: WireStreamEvent[] = [];
    const noDegrade = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 12000,
            cache_read_input_tokens: 48000,
            cache_creation_input_tokens: 2000,
          },
        },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
        },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => allZeroEvents.push(ev) });
    expect(noDegrade.usage).toEqual({
      inputTokens: 12000,
      outputTokens: 0,
      totalInputTokens: 62000,
      cacheInputTokens: 62000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 2000,
      reported: true,
    });
    expect(allZeroEvents.filter((e) => e.type === 'usage')).toHaveLength(1);

    // 3. message_delta with positive updated prompt/cache/output counts still applies them
    const posUpdateEvents: WireStreamEvent[] = [];
    const updated = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 1 },
        },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 1500, cache_read_input_tokens: 800, cache_creation_input_tokens: 200, output_tokens: 90 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => posUpdateEvents.push(ev) });
    expect(updated.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 90,
      totalInputTokens: 2500,
      cacheInputTokens: 2500,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      reported: true,
    });
    expect(posUpdateEvents.filter((e) => e.type === 'usage')).toHaveLength(2);

    // 4. message_start omitting usage followed by message_delta with 0 fields still marks reported: true
    const zeroOnly = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-6' } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 0, output_tokens: 0 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(zeroOnly.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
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

  it('preserves usage, model, stopReason, and structured error codes on response.failed, SSE errors, and HTTP error responses', async () => {
    // 1. OpenAI Responses response.failed preserves billed usage, resolved model, stopReason: 'error', and error.code
    const respFailed = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5-preview' } }),
      sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_fail', type: 'function_call', call_id: 'call_fail', name: 'read_file' } }),
      sseFrame({
        type: 'response.failed',
        response: {
          model: 'gpt-5-2026-04-01',
          status: 'failed',
          usage: {
            input_tokens: 1500,
            output_tokens: 42,
            input_tokens_details: { cached_tokens: 500, cache_write_tokens: 100 },
          },
          error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' },
        },
      }),
    ].join('')), { markFirstDelta: () => {} });
    expect(respFailed.stopReason).toBe('error');
    expect(respFailed.payloadModel).toBe('gpt-5-2026-04-01');
    expect(respFailed.streamError).toBe('rate_limit_exceeded: Rate limit reached');
    expect(respFailed.toolCalls).toEqual([]);
    expect(respFailed.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 42,
      totalInputTokens: 1500,
      cacheInputTokens: 1500,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      reported: true,
    });

    // 2. Anthropic SSE error retains overloaded_error type without duplicating when already in message
    const anthOverloaded = await parseAnthropicMessagesSse(byteStream([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-6' } })}\n\n`,
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(anthOverloaded.streamError).toBe('overloaded_error: Overloaded');

    const anthNoDup = await parseAnthropicMessagesSse(byteStream([
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'overloaded_error: busy' } })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(anthNoDup.streamError).toBe('overloaded_error: busy');

    // 3. OpenAI Completions SSE error retains context_length_exceeded code
    const chatOverflow = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({
        error: {
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
          message: 'Please reduce the length of the messages.',
        },
      }),
    ].join('')), { markFirstDelta: () => {} });
    expect(chatOverflow.streamError).toBe('context_length_exceeded: Please reduce the length of the messages.');

    // 4. HTTP error extraction preserves structured error.code/type and still redacts apiKey
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const secretKey = 'sk-secret-http-err-999999';
    const httpErr = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: secretKey,
      sessionId: 's_http_code',
      model: sonnet,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => new Response(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
            message: `Rejected for key ${secretKey}`,
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    });
    expect(httpErr.ok).toBe(false);
    expect(httpErr.errorMessage).toContain('context_length_exceeded: Rejected for key ***');
    expect(httpErr.errorMessage).not.toContain(secretKey);
  });

  it('flags metadata-only, no-start, and empty EOF with stopReason="error" across Anthropic, Completions, and Responses', async () => {
    const anthNoStart = await parseAnthropicMessagesSse(byteStream(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}\n\n`,
    ), { markFirstDelta: () => {} });
    expect(anthNoStart.streamError).toContain('Unexpected EOF');
    expect(anthNoStart.stopReason).toBe('error');

    const anthEmpty = await parseAnthropicMessagesSse(byteStream(''), { markFirstDelta: () => {} });
    expect(anthEmpty.streamError).toContain('Unexpected EOF');
    expect(anthEmpty.stopReason).toBe('error');

    const chatMetaOnly = await parseOpenAiCompletionsSse(byteStream(
      sseFrame({ id: 'chatcmpl-1', model: 'gpt-4o', choices: [] }),
    ), { markFirstDelta: () => {} });
    expect(chatMetaOnly.streamError).toContain('Unexpected EOF');
    expect(chatMetaOnly.stopReason).toBe('error');

    const chatEmpty = await parseOpenAiCompletionsSse(byteStream(''), { markFirstDelta: () => {} });
    expect(chatEmpty.streamError).toContain('Unexpected EOF');
    expect(chatEmpty.stopReason).toBe('error');

    const respEmpty = await parseOpenAiResponsesSse(byteStream(''), { markFirstDelta: () => {} });
    expect(respEmpty.streamError).toContain('Unexpected EOF');
    expect(respEmpty.stopReason).toBe('error');

    // Proxy [DONE] without response.created still terminates cleanly
    const respDoneProxy = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.output_text.delta', delta: 'ok' }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {} });
    expect(respDoneProxy.streamError).toBeUndefined();
    expect(respDoneProxy.text).toBe('ok');
    expect(respDoneProxy.stopReason).toBe('end_turn');
  });

  it('reconciles anonymous Responses text deltas at output_index > 0 after reasoning without duplicating text', async () => {
    const deltas: string[] = [];
    const exact = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_text.delta', delta: 'Hello' }),
      sseFrame({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'reasoning', id: 'rs_0' },
            { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'Hello' }] },
          ],
        },
      }),
    ].join('')), {
      markFirstDelta: () => {},
      onEvent: (ev) => { if (ev.type === 'text_delta') deltas.push(ev.delta); },
    });
    expect(exact.streamError).toBeUndefined();
    expect(exact.text).toBe('Hello');
    expect(deltas).toEqual(['Hello']);

    // Partial anonymous prefix emits only the remaining suffix and preserves subsequent messages
    const suffixDeltas: string[] = [];
    const multi = await parseOpenAiResponsesSse(byteStream([
      sseFrame({ type: 'response.created', response: { model: 'gpt-5' } }),
      sseFrame({ type: 'response.output_text.delta', delta: '你好' }),
      sseFrame({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'reasoning', id: 'rs_0' },
            { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: '你好世界' }] },
            { type: 'message', id: 'msg_2', content: [{ type: 'output_text', text: '！' }] },
          ],
        },
      }),
    ].join('')), {
      markFirstDelta: () => {},
      onEvent: (ev) => { if (ev.type === 'text_delta') suffixDeltas.push(ev.delta); },
    });
    expect(multi.text).toBe('你好世界！');
    expect(suffixDeltas).toEqual(['你好', '世界', '！']);
  });

  it('preserves positive Chat Completions prompt/cache usage when trailing frames report zeros', async () => {
    const events: WireStreamEvent[] = [];
    const preserved = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({
        choices: [{ index: 0, delta: { content: 'hi' } }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 },
        },
      }),
      sseFrame({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 35,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      }),
      sseFrame({
        choices: [],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {}, onEvent: (ev) => events.push(ev) });
    expect(preserved.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 35,
      totalInputTokens: 1200,
      cacheInputTokens: 1200,
      cacheReadTokens: 400,
      cacheWriteTokens: 100,
      reported: true,
    });
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(2);

    // Legitimate initial zero cacheReadTokens is preserved when no prior positive count exists
    const initialZero = await parseOpenAiCompletionsSse(byteStream([
      sseFrame({
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 500, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 0 } },
      }),
      sseFrame('[DONE]'),
    ].join('')), { markFirstDelta: () => {} });
    expect(initialZero.usage).toEqual({
      inputTokens: 500,
      outputTokens: 12,
      totalInputTokens: 500,
      cacheInputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
  });
});
