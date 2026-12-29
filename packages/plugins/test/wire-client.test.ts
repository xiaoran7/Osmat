import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireStreamEvent, WireToolSchema } from '@osmat/protocol';
import {
  buildAnthropicMessagesBody, buildOpenAiCompletionsBody, buildOpenAiResponsesBody,
  buildWireRequestHeaders, consumeSseStream, createMagpieGatewayAdapter, getDefaultModelCatalog,
  parseAnthropicMessagesSse, parseGeminiGenerateContentSse, parseOpenAiCompletionsSse,
  parseOpenAiResponsesSse, resolveWireEndpointUrl, streamWireModelTurn,
} from '../src/index.js';

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const activeServers: Server[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function sseFrame(data: unknown, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

async function startMockServer(
  onRespond: (captured: CapturedHttpRequest, res: ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; captured: CapturedHttpRequest[] }> {
  const captured: CapturedHttpRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const item: CapturedHttpRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      captured.push(item);
      void onRespond(item, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, captured };
}

const SAMPLE_TOOLS: WireToolSchema[] = [
  {
    name: 'read_file',
    description: 'Read file content inside workspace',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'exec_shell',
    description: 'Execute jailed shell command',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
];

describe('Multi-Protocol SSE Wire Client (@osmat/plugins)', () => {
  it('resolves wire endpoints (stripping / and /v1) and builds protocol-specific headers', () => {
    expect(resolveWireEndpointUrl('http://127.0.0.1:3425/v1/', 'anthropic-messages')).toBe(
      'http://127.0.0.1:3425/v1/messages',
    );
    expect(resolveWireEndpointUrl('https://gw.example.com/v1', 'openai-responses')).toBe(
      'https://gw.example.com/v1/responses',
    );
    expect(resolveWireEndpointUrl('https://gw.example.com/', 'openai-completions')).toBe(
      'https://gw.example.com/v1/chat/completions',
    );

    const blankAnthHeaders = buildWireRequestHeaders({
      apiKey: '',
      sessionId: 'sess_anth_1',
      protocol: 'anthropic-messages',
    });
    expect(blankAnthHeaders).toMatchObject({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'User-Agent': 'osmat/2.12.0',
      'anthropic-version': '2023-06-01',
    });
    expect(blankAnthHeaders.Authorization).toBeUndefined();
    expect(blankAnthHeaders['x-api-key']).toBeUndefined();
    expect(blankAnthHeaders['X-Magpie-Session']).toBeUndefined();

    const responsesHeaders = buildWireRequestHeaders({
      apiKey: 'sk-custom',
      sessionId: 'sess_resp_1',
      protocol: 'openai-responses',
    });
    expect(responsesHeaders.Authorization).toBe('Bearer sk-custom');
    expect(responsesHeaders['anthropic-version']).toBeUndefined();
    expect(responsesHeaders['x-api-key']).toBeUndefined();
  });

  it('streams Anthropic /v1/messages SSE with cache_control, coalesced tool_results, thinking, and X-Magpie-Model', async () => {
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const events: WireStreamEvent[] = [];

    const { baseUrl, captured } = await startMockServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-Magpie-Model': 'anthropic/claude-sonnet-4-6-real',
        'X-Magpie-Provider': 'anthropic-direct',
      });
      const frames = [
        sseFrame(
          {
            type: 'message_start',
            message: {
              model: 'claude-sonnet-4-6',
              usage: { input_tokens: 512, output_tokens: 1, cache_read_input_tokens: 384, cache_creation_input_tokens: 64 },
            },
          },
          'message_start',
        ),
        sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start'),
        sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking git status first.' } }, 'content_block_delta'),
        sseFrame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
        sseFrame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start'),
        sseFrame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '检视文件结构 OK' } }, 'content_block_delta'),
        sseFrame({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
        sseFrame({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_99', name: 'read_file', input: {} } }, 'content_block_start'),
        sseFrame({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"src/' } }, 'content_block_delta'),
        sseFrame({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'index.ts"}' } }, 'content_block_delta'),
        sseFrame({ type: 'content_block_stop', index: 2 }, 'content_block_stop'),
        sseFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 77 } }, 'message_delta'),
        sseFrame({ type: 'message_stop' }, 'message_stop'),
      ];
      // Split multi-byte UTF-8 across arbitrary byte boundaries to verify TextDecoder stream fidelity
      const fullBytes = Buffer.from(frames.join(''), 'utf8');
      for (let offset = 0; offset < fullBytes.length; offset += 17) {
        res.write(fullBytes.subarray(offset, offset + 17));
      }
      res.end();
    });

    const result = await streamWireModelTurn({
      endpointBase: `${baseUrl}/v1/`,
      apiKey: 'caller-secret',
      sessionId: 'osmat_anth_sess',
      model: sonnet,
      systemBlocks: ['Static kernel constitution', '', 'Dynamic workspace summary'],
      messages: [
        { role: 'user', content: 'Inspect files' },
        {
          role: 'assistant',
          content: 'Running two reads',
          toolCalls: [
            { id: 't1', name: 'read_file', inputJson: '{"path":"a.ts"}', input: { path: 'a.ts' } },
            { id: 't2', name: 'read_file', inputJson: '{"path":"b.ts"}', input: { path: 'b.ts' } },
          ],
        },
        { role: 'tool_result', toolCallId: 't1', toolName: 'read_file', content: 'export const a = 1;' },
        { role: 'tool_result', toolCallId: 't2', toolName: 'read_file', content: 'ENOENT', isError: true },
      ],
      tools: SAMPLE_TOOLS,
      gatewayAdapter: createMagpieGatewayAdapter(),
      onEvent: (ev) => events.push(ev),
    });

    const req = captured[0]!;
    expect(req.url).toBe('/v1/messages');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.headers['x-api-key']).toBe('caller-secret');
    expect(req.body.system).toEqual([
      { type: 'text', text: 'Static kernel constitution', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Dynamic workspace summary' },
    ]);
    const sentTools = req.body.tools as Array<Record<string, unknown>>;
    expect(sentTools[0]?.cache_control).toBeUndefined();
    expect(sentTools[1]?.cache_control).toEqual({ type: 'ephemeral' });

    const sentMsgs = req.body.messages as Array<Record<string, unknown>>;
    expect(sentMsgs).toHaveLength(3);
    expect(sentMsgs[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'export const a = 1;', is_error: false },
        { type: 'tool_result', tool_use_id: 't2', content: 'ENOENT', is_error: true, cache_control: { type: 'ephemeral' } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: 'Checking git status first.',
      text: '检视文件结构 OK',
      toolCalls: [{ id: 'toolu_99', name: 'read_file', inputJson: '{"path":"src/index.ts"}', input: { path: 'src/index.ts' } }],
      usage: { inputTokens: 512, outputTokens: 77, cacheReadTokens: 384, cacheInputTokens: 960, cacheWriteTokens: 64 },
      resolvedModel: 'anthropic/claude-sonnet-4-6-real',
      resolvedProvider: 'anthropic-direct',
    });
    expect(result.ttftMs).toBeGreaterThanOrEqual(1);
    expect(events.map((e) => e.type)).toContain('tool_call_ready');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('streams OpenAI /v1/responses SSE with instructions, supported xhigh reasoning, and function_call roundtrip', async () => {
    const codexModel: ModelDescriptor = {
      ...getDefaultModelCatalog().find((m) => m.id === 'openai/gpt-5.4-pro')!,
      id: 'cloud/codex/gpt-6.2-codex',
      provider: 'codex',
      preferredWireApi: 'openai-responses',
    };

    const { baseUrl, captured } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frames = [
        sseFrame({ type: 'response.reasoning_summary_text.delta', delta: 'Planning shell check. ' }),
        sseFrame({ type: 'response.output_text.delta', delta: 'Running workspace verification.' }),
        sseFrame({
          type: 'response.output_item.added',
          output_index: 1,
          item: { id: 'fc_item_1', type: 'function_call', call_id: 'call_codex_1', name: 'exec_shell' },
        }),
        sseFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_item_1', delta: '{"command":"git status"}' }),
        sseFrame({
          type: 'response.output_item.done',
          output_index: 1,
          item: { id: 'fc_item_1', type: 'function_call', call_id: 'call_codex_1', name: 'exec_shell', arguments: '{"command":"git status"}' },
        }),
        sseFrame({
          type: 'response.completed',
          response: {
            model: 'cloud/codex/gpt-6.2-codex-2026',
            status: 'completed',
            output: [{ id: 'fc_item_1', type: 'function_call', call_id: 'call_codex_1', name: 'exec_shell', arguments: '{"command":"git status"}' }],
            usage: { input_tokens: 260, output_tokens: 48, input_tokens_details: { cached_tokens: 192 } },
          },
        }),
      ];
      for (const f of frames) res.write(f);
      res.end();
    });

    const result = await streamWireModelTurn({
      endpointBase: baseUrl,
      apiKey: 'magpie-key',
      sessionId: 'sess_codex',
      model: codexModel,
      effort: 'xhigh',
      systemBlocks: ['System rule A', 'System rule B'],
      messages: [
        { role: 'user', content: 'Check repo' },
        {
          role: 'assistant',
          content: 'Reading index',
          toolCalls: [{ id: 'prev_call', name: 'read_file', inputJson: '{"path":"README.md"}', input: { path: 'README.md' } }],
        },
        { role: 'tool_result', toolCallId: 'prev_call', toolName: 'read_file', content: '# Osmat' },
      ],
      tools: SAMPLE_TOOLS,
    });

    const req = captured[0]!;
    expect(req.url).toBe('/v1/responses');
    expect(req.body.prompt_cache_key).toBe('sess_codex');
    expect(req.body.instructions).toBe('System rule A\n\nSystem rule B');
    expect(req.body.reasoning).toEqual({ effort: 'xhigh', summary: 'auto' });
    expect(req.body.input).toEqual([
      { role: 'user', content: 'Check repo' },
      { role: 'assistant', content: 'Reading index' },
      { type: 'function_call', call_id: 'prev_call', name: 'read_file', arguments: '{"path":"README.md"}' },
      { type: 'function_call_output', call_id: 'prev_call', output: '# Osmat' },
    ]);

    expect(result.ok).toBe(true);
    expect(result.protocolUsed).toBe('openai-responses');
    expect(result.stopReason).toBe('tool_use');
    expect(result.thinking).toBe('Planning shell check. ');
    expect(result.text).toBe('Running workspace verification.');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({ id: 'call_codex_1', name: 'exec_shell', input: { command: 'git status' } });
    expect(result.usage).toEqual({
      inputTokens: 260,
      outputTokens: 48,
      totalInputTokens: 260,
      cacheReadTokens: 192,
      cacheInputTokens: 260,
      cacheWriteTokens: 0,
      reported: true,
    });
    expect(result.resolvedModel).toBe('cloud/codex/gpt-6.2-codex-2026');
  });

  it('streams OpenAI /v1/chat/completions SSE with chunked delta.tool_calls and finish_reason: length', async () => {
    const deepseek = getDefaultModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;

    const { baseUrl, captured } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frames = [
        sseFrame({ model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { reasoning_content: 'Need file content.', content: 'Reading now.' } }] }),
        sseFrame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_ds_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] } }] }),
        sseFrame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"packages/plugins/src/index.ts"}' } }] }, finish_reason: 'length' }] }),
        sseFrame({ choices: [], usage: { prompt_tokens: 140, completion_tokens: 64, prompt_tokens_details: { cached_tokens: 80 } } }),
        sseFrame('[DONE]'),
      ];
      for (const f of frames) res.write(f);
      res.end();
    });

    const result = await streamWireModelTurn({
      endpointBase: baseUrl,
      apiKey: 'ds-key',
      sessionId: 'sess_ds',
      model: deepseek,
      systemBlocks: ['Follow repo rules'],
      messages: [{ role: 'user', content: 'Read index' }],
      tools: SAMPLE_TOOLS,
    });

    expect(captured[0]?.url).toBe('/v1/chat/completions');
    expect(captured[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(result).toMatchObject({
      ok: true,
      protocolUsed: 'openai-completions',
      stopReason: 'length',
      thinking: 'Need file content.',
      text: 'Reading now.',
      toolCalls: [{ id: 'call_ds_1', name: 'read_file', inputJson: '{"path":"packages/plugins/src/index.ts"}', input: { path: 'packages/plugins/src/index.ts' } }],
      usage: { inputTokens: 140, outputTokens: 64, cacheReadTokens: 80, cacheInputTokens: 140, cacheWriteTokens: 0 },
    });
  });

  it('handles HTTP non-200 errors and AbortSignal gracefully without throwing', async () => {
    const deepseek = getDefaultModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const events: WireStreamEvent[] = [];

    const { baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Quota exhausted on upstream slot' } }));
    });

    const httpErrResult = await streamWireModelTurn({
      endpointBase: baseUrl,
      apiKey: 'k',
      sessionId: 's_err',
      model: deepseek,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Ping' }],
      tools: [],
      onEvent: (ev) => events.push(ev),
    });

    expect(httpErrResult.ok).toBe(false);
    expect(httpErrResult.stopReason).toBe('error');
    expect(httpErrResult.errorMessage).toContain('429');
    expect(httpErrResult.errorMessage).toContain('Quota exhausted on upstream slot');
    expect(events).toEqual([
      { type: 'error', statusCode: 429, message: 'HTTP 429 (openai-completions): Quota exhausted on upstream slot' },
    ]);

    const abortController = new AbortController();
    abortController.abort();
    const abortedResult = await streamWireModelTurn({
      endpointBase: baseUrl,
      apiKey: 'k',
      sessionId: 's_abort',
      model: deepseek,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Ping' }],
      tools: [],
      signal: abortController.signal,
    });
    expect(abortedResult.ok).toBe(false);
    expect(abortedResult.stopReason).toBe('error');
  });

  it('frames 1-byte CRLF SSE chunks, detects premature EOF, honors mid-read AbortSignal, and handles parallel/empty-id Responses tool calls', async () => {
    const streamFromChunks = (chunks: string[]): ReadableStream<Uint8Array> => {
      const enc = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const c of chunks) ctrl.enqueue(enc.encode(c));
          ctrl.close();
        },
      });
    };

    // 1-byte chunked CRLF framing with keepalive comment and multi-line data
    const rawCrlf = ': keepalive\r\nevent: delta\r\ndata: {"a":1}\r\ndata: {"b":2}\r\n\r\ndata: {"c":3}\n\n';
    const rawBytes = new TextEncoder().encode(rawCrlf);
    let byteIdx = 0;
    const oneByteStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (byteIdx >= rawBytes.length) { ctrl.close(); return; }
        ctrl.enqueue(rawBytes.subarray(byteIdx, byteIdx + 1));
        byteIdx += 1;
      },
    });
    const frames: Array<{ event?: string; data: string }> = [];
    await consumeSseStream(oneByteStream, (f) => frames.push(f));
    expect(frames).toEqual([
      { event: 'delta', data: '{"a":1}\n{"b":2}' },
      { event: undefined, data: '{"c":3}' },
    ]);

    // Premature EOF on Anthropic & OpenAI Completions streams
    const prematureAnth = await parseAnthropicMessagesSse(
      streamFromChunks([
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-4' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half' } })}\n\n`,
      ]),
      { markFirstDelta: () => {} },
    );
    expect(prematureAnth.streamError).toContain('Unexpected EOF');

    const prematureChat = await parseOpenAiCompletionsSse(
      streamFromChunks([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Cut off' } }] })}\n\n`]),
      { markFirstDelta: () => {} },
    );
    expect(prematureChat.streamError).toContain('Unexpected EOF');

    // Parallel OpenAI /v1/responses function calls at output_index 1 & 2 (no idx_0 collision)
    const parallelResp = await parseOpenAiResponsesSse(
      streamFromChunks([
        `data: ${JSON.stringify({ type: 'response.created', response: { model: 'gpt-5' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '{}' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 2, item: { id: 'fc_2', type: 'function_call', call_id: 'c2', name: 'read_file' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":"a.ts"}' })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_2', delta: '{"path":"b.ts"}' })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '{}' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 2, item: { id: 'fc_2', type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
      ]),
      { markFirstDelta: () => {} },
    );
    expect(parallelResp.streamError).toBeUndefined();
    expect(parallelResp.toolCalls.map((t) => t.input)).toEqual([{ path: 'a.ts' }, { path: 'b.ts' }]);

    // Empty item.id / item_id fallback keyed by output_index
    const emptyIdResp = await parseOpenAiResponsesSse(
      streamFromChunks([
        `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: '', type: 'function_call', call_id: 'call_empty_id', name: 'read_file' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: '', output_index: 0, delta: '{"path":"README.md"}' })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: '', type: 'function_call', call_id: 'call_empty_id', name: 'read_file', arguments: '' } })}\n\n`,
      ]),
      { markFirstDelta: () => {} },
    );
    expect(emptyIdResp.toolCalls[0]?.input).toEqual({ path: 'README.md' });

    // Mid-read blocking stream wakes immediately on AbortSignal
    const abortCtrl = new AbortController();
    const hangingStream = new ReadableStream<Uint8Array>({
      start() { setTimeout(() => abortCtrl.abort(), 15); },
    });
    await expect(
      parseOpenAiCompletionsSse(hangingStream, { markFirstDelta: () => {} }, abortCtrl.signal),
    ).rejects.toThrow(/aborted/i);
  });

  it('builds 3-tier Anthropic cache breakpoints, coalesces roles, sanitizes broken tool JSON, and preserves OpenAI reasoning_content', () => {
    const model = getDefaultModelCatalog()[0]!;

    const anth3Tier = buildAnthropicMessagesBody({
      endpointBase: 'http://127.0.0.1:3425',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: ['Layer0 stable', 'Layer1 AGENTS.md 24KB', 'Layer2 volatile'],
      messages: [
        { role: 'user', content: 'First' },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'Second' },
        { role: 'assistant', content: 'Reply A' },
        {
          role: 'assistant',
          content: 'Reply B',
          toolCalls: [{ id: 'tc1', name: 'read_file', inputJson: '{"broken', input: {}, parseError: 'Unexpected EOF' }],
        },
      ],
      tools: [],
      maxOutputTokens: 0,
    });
    expect(anth3Tier.max_tokens).toBeGreaterThan(0);
    expect(anth3Tier.system).toEqual([
      { type: 'text', text: 'Layer0 stable', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Layer1 AGENTS.md 24KB', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Layer2 volatile' },
    ]);
    expect((anth3Tier.messages as Array<{ role: string }>).map((m) => m.role)).toEqual(['user', 'assistant']);

    const brokenMsgReq = {
      endpointBase: 'http://127.0.0.1:3425',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: [],
      tools: [],
      messages: [{ role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc1', name: 'read_file', inputJson: '{"broken', input: {}, parseError: 'EOF' }] }],
    };
    expect((buildOpenAiResponsesBody(brokenMsgReq).input as Array<{ arguments?: string }>)[0]?.arguments).toBe('{}');
    expect((buildOpenAiCompletionsBody(brokenMsgReq).messages as Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>)[0]?.tool_calls?.[0]?.function.arguments).toBe('{}');

    const oaiWithThinking = buildOpenAiCompletionsBody({
      endpointBase: 'http://127.0.0.1:3425',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'check' },
        {
          role: 'assistant',
          content: '',
          thinking: 'Reasoning step 1',
          toolCalls: [{ id: 'tc_1', name: 'list_files', inputJson: '{}', input: {} }],
        },
      ],
      tools: [],
    });
    const sentMsgs = oaiWithThinking.messages as Array<Record<string, unknown>>;
    expect(sentMsgs[1]?.reasoning_content).toBe('Reasoning step 1');
  });

  it('blocks 3xx redirects without forwarding credentials and surfaces nested err.cause instead of opaque fetch failed', async () => {
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const { baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(302, { Location: 'https://evil.example/steal' });
      res.end();
    });

    const redirRes = await streamWireModelTurn({
      endpointBase: baseUrl,
      apiKey: 'sk-do-not-leak',
      sessionId: 'sess_redir',
      model: sonnet,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
    });
    expect(redirRes.ok).toBe(false);
    expect(redirRes.errorMessage).toContain('HTTP 302');
    expect(redirRes.errorMessage).toContain('Redirect blocked');

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' }),
      });
    }) as typeof fetch;
    try {
      const netRes = await streamWireModelTurn({
        endpointBase: 'https://api.example.com',
        apiKey: 'sk-test',
        sessionId: 'sess_cause',
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      });
      expect(netRes.ok).toBe(false);
      expect(netRes.errorMessage).not.toContain('fetch failed');
      expect(netRes.errorMessage).toContain('timed out');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
  it('keeps sparse and late indices attached to their call ids and emits each call once', async () => {
    const chunks = [
      { id: 'a', function: { name: 'read', arguments: '{"x":' } },
      { id: 'b', index: 2, function: { name: 'other', arguments: '{"x":' } },
      { function: { arguments: '2}' } },
      { id: 'c', function: { name: 'get', arguments: '{"x":' } },
      { id: 'a', index: 7, function: { name: 'read_file' } },
      { index: 7, function: { arguments: '1}' } },
      { id: 'c', function: { name: 'getter' } },
      { function: { arguments: '3}' } },
    ];
    const frames = chunks.map(call => sseFrame({ choices: [{ delta: { tool_calls: [call] } }] }));
    const events: WireStreamEvent[] = [];
    const stream = new Response(frames.join('') + sseFrame('[DONE]')).body!;
    const result = await parseOpenAiCompletionsSse(stream, {
      markFirstDelta() {}, onEvent: event => events.push(event), tools: [{ name: 'getgetter' }],
    });
    expect(result.toolCalls.map(call => [call.id, call.name, call.input.x])).toEqual([
      ['a', 'read_file', 1], ['b', 'other', 2], ['c', 'getgetter', 3],
    ]);
    expect(events.filter(event => event.type === 'tool_call_ready')).toHaveLength(3);
  });

  it('redacts apiKey and URL credentials across HTTP 401/403, non-SSE 200, SSE error frames, and network errors', async () => {
    const fixtureKey = 'sk-test-fixture-redaction-0001';
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const baseReq = {
      endpointBase: 'https://api.example.com',
      apiKey: fixtureKey,
      sessionId: 'sess_redact',
      model: sonnet,
      systemBlocks: [],
      messages: [{ role: 'user' as const, content: 'Hi' }],
      tools: [],
    };

    const cases: Array<{ name: string; fetchImpl: typeof fetch; expectMatch: RegExp }> = [
      {
        name: 'HTTP 401 JSON',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: {
                message: `Invalid key ${fixtureKey} via https://alice:s3cr3t@proxy.example/v1?api_key=q_secret_9`,
              },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
        expectMatch: /HTTP 401/,
      },
      {
        name: 'HTTP 403 text',
        fetchImpl: async () =>
          new Response(`Forbidden for token ${fixtureKey} (?token=tok_leak_1)`, {
            status: 403,
            headers: { 'content-type': 'text/plain' },
          }),
        expectMatch: /HTTP 403/,
      },
      {
        name: 'non-SSE HTTP 200',
        fetchImpl: async () =>
          new Response(JSON.stringify({ message: `Rejected ${fixtureKey}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        expectMatch: /Unexpected HTTP 200 Content-Type/,
      },
      {
        name: 'SSE error frame',
        fetchImpl: async () =>
          new Response(
            sseFrame({ type: 'error', error: { message: `Stream denied for ${fixtureKey}` } }, 'error'),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        expectMatch: /Stream denied for \*\*\*/,
      },
      {
        name: 'network exception',
        fetchImpl: async () => {
          throw new Error(`Dial failed with ${fixtureKey} at https://bob:pw99@gw.example/v1?secret=s99`);
        },
        expectMatch: /Wire network error/,
      },
    ];

    for (const tc of cases) {
      const errEvents: string[] = [];
      const res = await streamWireModelTurn({
        ...baseReq,
        fetchImpl: tc.fetchImpl,
        onEvent: (ev) => {
          if (ev.type === 'error') errEvents.push(ev.message);
        },
      });
      expect(res.ok, tc.name).toBe(false);
      expect(res.errorMessage, tc.name).toMatch(tc.expectMatch);
      expect(res.errorMessage, tc.name).not.toContain(fixtureKey);
      expect(res.errorMessage, tc.name).not.toContain('alice:s3cr3t');
      expect(res.errorMessage, tc.name).not.toContain('q_secret_9');
      expect(res.errorMessage, tc.name).not.toContain('tok_leak_1');
      expect(res.errorMessage, tc.name).not.toContain('bob:pw99');
      expect(res.errorMessage, tc.name).not.toContain('s99');
      expect(res.errorMessage, tc.name).toContain('***');
      expect(errEvents.length, tc.name).toBeGreaterThan(0);
      for (const msg of errEvents) {
        expect(msg, tc.name).not.toContain(fixtureKey);
      }
    }
  });

  it('handles CR-only, split CRLF chunks, UTF-8 BOM, coalesced data: lines, and multi-line JSON', async () => {
    const enc = new TextEncoder();
    const toStream = (parts: Array<string | Uint8Array>) =>
      new ReadableStream<Uint8Array>({
        start(c) { parts.forEach((p) => c.enqueue(typeof p === 'string' ? enc.encode(p) : p)); c.close(); },
      });
    const ctx = { markFirstDelta() {} };

    // UTF-8 BOM + CR-only Anthropic stream
    const crRes = await parseAnthropicMessagesSse(
      toStream([
        new Uint8Array([0xef, 0xbb, 0xbf]),
        'event: message_start\rdata: {"type":"message_start","message":{"usage":{"input_tokens":8}}}\r\r' +
          'event: content_block_delta\rdata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"cr-ok"}}\r\r' +
          'event: message_stop\rdata: {"type":"message_stop"}\r\r',
      ]),
      ctx,
    );
    expect(crRes.streamError).toBeUndefined();
    expect(crRes.text).toBe('cr-ok');
    expect(crRes.usage.inputTokens).toBe(8);

    // Split CRLF across Uint8Array boundaries must not double-flush
    const rawFrames: Array<{ event?: string; data: string }> = [];
    await consumeSseStream(toStream(['data: a\r', '\n\r', '\ndata: b\r', '\n\r\n']), (f) => rawFrames.push(f));
    expect(rawFrames).toEqual([{ event: undefined, data: 'a' }, { event: undefined, data: 'b' }]);

    // Coalesced data: lines across Completions (+[DONE]), Responses, Anthropic, Gemini, and pretty JSON
    const coalChat = await parseOpenAiCompletionsSse(
      toStream(['data: {"choices":[{"delta":{"content":"hi "}}]}\ndata: {"choices":[{"delta":{"content":"all"}}]}\ndata: [DONE]\n\n']),
      ctx,
    );
    expect([coalChat.streamError, coalChat.text]).toEqual([undefined, 'hi all']);

    const coalResp = await parseOpenAiResponsesSse(
      toStream(['data: {"type":"response.output_text.delta","delta":"r1"}\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n']),
      ctx,
    );
    expect([coalResp.streamError, coalResp.text]).toEqual([undefined, 'r1']);

    const coalAnthropic = await parseAnthropicMessagesSse(
      toStream(['event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a1"}}\ndata: {"type":"message_stop"}\n\n']),
      ctx,
    );
    expect([coalAnthropic.streamError, coalAnthropic.text]).toEqual([undefined, 'a1']);

    const coalGemini = await parseGeminiGenerateContentSse(
      toStream(['data: {"candidates":[{"content":{"parts":[{"text":"g1"}]}}]}\ndata: {"candidates":[{"content":{"parts":[{"text":"g2"}]},"finishReason":"STOP"}]}\n\n']),
      ctx,
    );
    expect([coalGemini.streamError, coalGemini.text]).toEqual([undefined, 'g1g2']);

    const pretty = await parseOpenAiCompletionsSse(
      toStream(['data: {\ndata:   "choices": [{"delta": {"content": "pretty"}, "finish_reason": "stop"}]\ndata: }\n\n']),
      ctx,
    );
    expect([pretty.streamError, pretty.text]).toEqual([undefined, 'pretty']);
  });

  it('preserves Anthropic thinking block index order when content_block_stop is omitted', async () => {
    const stream = new Response(
      sseFrame({ type: 'message_start', message: { usage: { input_tokens: 5 } } }, 'message_start') +
        sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start') +
        sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }, 'content_block_delta') +
        sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig0' } }, 'content_block_delta') +
        sseFrame({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'red1' } }, 'content_block_start') +
        sseFrame({ type: 'message_stop' }, 'message_stop'),
    ).body!;
    const res = await parseAnthropicMessagesSse(stream, { markFirstDelta() {} });
    expect(res.streamError).toBeUndefined();
    expect(res.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: 'plan', signature: 'sig0' },
      { type: 'redacted_thinking', data: 'red1' },
    ]);
    expect(res.thinkingSignature).toBe('sig0');
  });

  it('normalizes invalid cross-provider Anthropic tool IDs deterministically without collisions', () => {
    const sonnet = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const rawIds = ['toolu_valid-1', 'a_b', 'functions.read_file:0', 'a.b', 'a:b'];
    const body = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's1',
      model: sonnet,
      systemBlocks: [],
      tools: [],
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: '', toolCalls: rawIds.map((id, i) => ({ id, name: `t${i}`, inputJson: '{}', input: {} })) },
        ...rawIds.map((toolCallId, i) => ({ role: 'tool_result' as const, toolCallId, content: `r${i}` })),
      ],
    });
    const msgs = body.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const useIds = msgs[1]!.content.map((b) => String(b.id));
    const resIds = msgs[2]!.content.map((b) => String(b.tool_use_id));
    expect(useIds.slice(0, 2)).toEqual(['toolu_valid-1', 'a_b']);
    expect(useIds).toEqual(resIds);
    expect(new Set(useIds).size).toBe(useIds.length);
    for (const id of useIds) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it('strips image_url for explicit text-only completions models but keeps images when modalitiesUnknown is true', () => {
    const img = { mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgo=', name: 's.png' };
    const model = (modalitiesUnknown: boolean) => ({ ...getDefaultModelCatalog()[0]!, id: 'deepseek-chat', modalities: { input: ['text'] as Array<'text' | 'image'>, output: ['text'] as Array<'text'> }, modalitiesUnknown });
    const build = (u: boolean) => buildOpenAiCompletionsBody({ endpointBase: 'https://api.deepseek.com/v1', apiKey: 'k', sessionId: 's', model: model(u), systemBlocks: [], tools: [], messages: [{ role: 'user', content: '', images: [img] }] });
    const stripped = build(false);
    expect(JSON.stringify(stripped)).not.toContain('image_url');
    expect(((stripped.messages as Array<{ content: string }>)[0]!.content).length).toBeGreaterThan(0);
    expect(JSON.stringify(build(true))).toContain('image_url');
  });
});
