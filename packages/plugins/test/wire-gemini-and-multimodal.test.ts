import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, WireTurnRequest } from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
  classifyModel,
  parseGeminiGenerateContentSse,
  parseOpenAiResponsesSse,
  resolveGeminiStreamUrl,
  resolveWireEndpointUrl,
  streamWireModelTurn,
} from '../src/index.js';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
});

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
}

const GEMINI_MODEL: ModelDescriptor = {
  id: 'google/gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 1_000_000,
  maxOutputTokens: 8_192,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

const CLAUDE_MODEL: ModelDescriptor = {
  ...GEMINI_MODEL,
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  maxOutputTokens: 8_192,
  preferredWireApi: 'anthropic-messages',
};

const OPENAI_MODEL: ModelDescriptor = {
  ...GEMINI_MODEL,
  id: 'openai/gpt-5.2-codex',
  displayName: 'GPT-5.2 Codex',
  provider: 'openai',
  maxOutputTokens: 16_384,
  preferredWireApi: 'openai-responses',
};

describe('@osmat/plugins Gemini thoughtSignature, multimodal batching & Anthropic thinkingBlocks', () => {
  it('keeps routed model IDs intact and normalizes Gemini model names', () => {
    const base = 'https://gateway.example/v1beta';
    expect(resolveGeminiStreamUrl(base, 'cloud/group/model a')).toBe(
      'https://gateway.example/v1beta/models/cloud%2Fgroup%2Fmodel%20a:streamGenerateContent?alt=sse',
    );
    expect(resolveGeminiStreamUrl(base, 'google/models/gemini-2.5-pro')).toBe(
      resolveGeminiStreamUrl(base, 'gemini-2.5-pro'),
    );
  });

  it('captures Gemini thoughtSignature on functionCall/thought, detects unexpected EOF, and keeps functionResponse turns pure', async () => {
    expect(resolveGeminiStreamUrl('https://generativelanguage.googleapis.com/v1beta', 'models/gemini-2.5-pro')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );

    const stream = sseStreamFromChunks([
      `data: ${JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { text: 'Thinking step', thought: true, thoughtSignature: 'sig_thought_1' },
              { functionCall: { id: 'fc_1', name: 'read_file', args: { path: 'a.ts' } }, thoughtSignature: 'sig_call_1' },
            ],
          },
          finishReason: 'STOP',
        }],
      })}\n\n`,
    ]);
    const parsed = await parseGeminiGenerateContentSse(stream, { markFirstDelta: () => {} });
    expect(parsed.streamError).toBeUndefined();
    expect(parsed.toolCalls[0]?.thoughtSignature).toBe('sig_call_1');
    expect(parsed.thinkingBlocks?.[0]).toMatchObject({ type: 'thinking', thoughtSignature: 'sig_thought_1' });

    // Unexpected EOF without finishReason reports streamError
    const eofStream = sseStreamFromChunks([
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}\n\n`,
    ]);
    const eofParsed = await parseGeminiGenerateContentSse(eofStream, { markFirstDelta: () => {} });
    expect(eofParsed.streamError).toContain('Unexpected EOF');

    // Request builder round-trips thoughtSignature and separates visual inlineData from functionResponse user turn
    const req: WireTurnRequest = {
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      sessionId: 's_gem',
      model: GEMINI_MODEL,
      effort: 'high',
      systemBlocks: ['System'],
      tools: [],
      messages: [
        { role: 'user', content: 'Inspect screen' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [{ type: 'thinking', thinking: 'Checking', thoughtSignature: 'sig_thought_1' }],
          toolCalls: [{ id: 'fc_1', name: 'desktop_inspect', input: { action: 'capture' }, thoughtSignature: 'sig_call_1' }],
        },
        {
          role: 'tool_result',
          toolCallId: 'fc_1',
          toolName: 'desktop_inspect',
          content: '{"ok":true}',
          images: [{ mediaType: 'image/png', dataBase64: 'AAAA', name: 'cap.png' }],
        },
      ],
    };
    const body = buildGeminiGenerateContentBody(req);
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelTurn = contents.find((c) => c.role === 'model');
    expect(modelTurn?.parts.some((p) => p.thoughtSignature === 'sig_call_1' && p.functionCall)).toBe(true);
    const fnRespTurn = contents.find((c) => c.parts.some((p) => p.functionResponse));
    expect(fnRespTurn?.parts.every((p) => 'functionResponse' in p)).toBe(true);
    const visualTurn = contents.find((c) => c.parts.some((p) => p.inlineData));
    expect(visualTurn?.role).toBe('user');
  });

  it('omits empty Anthropic multimodal tool_result text, replays ordered thinkingBlocks, clamps max_tokens, and prefers Gemini wire in Magpie', async () => {
    const gemModel = classifyModel({ id: 'google/gemini-2.5-pro', endpoints: ['/v1beta/models/gemini-2.5-pro:generateContent'] });
    expect(gemModel.preferredWireApi).toBe('gemini-generate-content');

    let capturedAnthropicBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedAnthropicBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-4-6","usage":{"input_tokens":10}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_live_1"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ];
      return new Response(sseStreamFromChunks(sse), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const res = await streamWireModelTurn({
      endpointBase: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      sessionId: 's_anth',
      model: { ...CLAUDE_MODEL, maxOutputTokens: 4096 },
      effort: 'high',
      maxOutputTokens: 99999,
      systemBlocks: ['Sys'],
      tools: [],
      messages: [
        { role: 'user', content: 'Look' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [
            { type: 'thinking', thinking: 'Valid signed thought', signature: 'sig_1' },
            { type: 'thinking', thinking: 'Unsigned thought dropped' },
            { type: 'redacted_thinking', data: 'enc_blob' },
          ],
          toolCalls: [{ id: 'tc_img', name: 'desktop_inspect', input: {} }],
        },
        {
          role: 'tool_result',
          toolCallId: 'tc_img',
          toolName: 'desktop_inspect',
          content: '   ',
          images: [{ mediaType: 'image/png', dataBase64: 'BBBB' }],
        },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.thinkingBlocks).toEqual([{ type: 'thinking', thinking: 'Step 1', signature: 'sig_live_1' }]);
    expect(capturedAnthropicBody).toBeTruthy();
    expect(Number(capturedAnthropicBody!.max_tokens)).toBeLessThanOrEqual(4096);
    const msgs = capturedAnthropicBody!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const assistantBlocks = msgs[1]!.content;
    expect(assistantBlocks.filter((b) => b.type === 'thinking')).toHaveLength(1);
    expect(assistantBlocks.some((b) => b.type === 'redacted_thinking' && b.data === 'enc_blob')).toBe(true);
    const toolResBlock = msgs[2]!.content[0]!;
    const toolContentArr = toolResBlock.content as Array<Record<string, unknown>>;
    expect(toolContentArr.some((p) => p.type === 'text')).toBe(false);
    expect(toolContentArr.some((p) => p.type === 'image')).toBe(true);
  });

  it('batches consecutive multimodal tool_results before deferred image user turn on OpenAI Completions & Responses', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      const isResp = String(url).includes('/responses');
      const sse = isResp
        ? ['data: {"type":"response.output_text.delta","delta":"done"}\n\n', 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2}}}\n\n']
        : ['data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n'];
      return new Response(sseStreamFromChunks(sse), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const parallelMessages: WireTurnRequest['messages'] = [
      { role: 'user', content: 'Capture two windows' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'desktop_inspect', input: { id: 1 } },
          { id: 'c2', name: 'desktop_inspect', input: { id: 2 } },
        ],
      },
      { role: 'tool_result', toolCallId: 'c1', toolName: 'desktop_inspect', content: 'ok1', images: [{ mediaType: 'image/png', dataBase64: 'AAA' }] },
      { role: 'tool_result', toolCallId: 'c2', toolName: 'desktop_inspect', content: 'ok2', images: [{ mediaType: 'image/png', dataBase64: 'BBB' }] },
    ];

    // 1. OpenAI Responses API
    const respRes = await streamWireModelTurn({
      endpointBase: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      sessionId: 's_oai_resp',
      model: OPENAI_MODEL,
      effort: 'medium',
      systemBlocks: ['Sys'],
      tools: [],
      messages: parallelMessages,
    });
    expect(respRes.ok).toBe(true);
    const respInput = capturedBodies[0]!.input as Array<{ type?: string; role?: string }>;
    const types = respInput.map((item) => item.type ?? item.role);
    // Both function_call_outputs MUST appear contiguously BEFORE the deferred visual user message!
    const firstOut = types.indexOf('function_call_output');
    const lastOut = types.lastIndexOf('function_call_output');
    expect(lastOut - firstOut).toBe(1);
    expect(types.slice(lastOut + 1)).toContain('user');

    // 2. OpenAI Chat Completions API (also verifies /openai base is NOT hijacked as Gemini!)
    const compRes = await streamWireModelTurn({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'k',
      sessionId: 's_oai_comp',
      model: { ...OPENAI_MODEL, id: 'gemini-2.5-flash', preferredWireApi: 'openai-completions' },
      effort: 'low',
      systemBlocks: ['Sys'],
      tools: [],
      messages: parallelMessages,
    });
    expect(compRes.ok).toBe(true);
    const compMsgs = capturedBodies[1]!.messages as Array<{ role: string }>;
    const roles = compMsgs.map((m) => m.role);
    const firstToolIdx = roles.indexOf('tool');
    const lastToolIdx = roles.lastIndexOf('tool');
    expect(lastToolIdx - firstToolIdx).toBe(1);
    expect(roles[lastToolIdx + 1]).toBe('user');
  });

  it('invalidates mutated WeakMap tools cache, accumulates multi-chunk Gemini thought + empty signature frame, and guards OpenAI reasoning_content', async () => {
    // 1. In-place mutated tools array must invalidate WeakMap caches across all 3 wire builders
    const mutableTools: WireTurnRequest['tools'] = [
      { name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    ];
    const baseReq: WireTurnRequest = {
      endpointBase: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      sessionId: 's_cache',
      model: CLAUDE_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: mutableTools,
    };
    expect((buildAnthropicMessagesBody(baseReq).tools as unknown[]).length).toBe(1);
    expect((buildOpenAiResponsesBody(baseReq).tools as unknown[]).length).toBe(1);
    expect((buildOpenAiCompletionsBody(baseReq).tools as unknown[]).length).toBe(1);

    mutableTools.push({ name: 'skill_manage', description: 'Manage skills', inputSchema: { type: 'object', properties: {} } });
    expect((buildAnthropicMessagesBody(baseReq).tools as unknown[]).length).toBe(2);
    expect((buildOpenAiResponsesBody(baseReq).tools as unknown[]).length).toBe(2);
    expect((buildOpenAiCompletionsBody(baseReq).tools as unknown[]).length).toBe(2);

    // 2. Multi-chunk Gemini thought text + trailing empty-text signature frame + normal text does NOT fabricate empty thinking block
    const multiThoughtStream = sseStreamFromChunks([
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Part 1 ', thought: true }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Part 2', thought: true }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '', thought: true, thoughtSignature: 'gem_sig_final' }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Final answer' }] }, finishReason: 'STOP' }] })}\n\n`,
    ]);
    const parsedMulti = await parseGeminiGenerateContentSse(multiThoughtStream, { markFirstDelta: () => {} });
    expect(parsedMulti.streamError).toBeUndefined();
    expect(parsedMulti.thinking).toBe('Part 1 Part 2');
    expect(parsedMulti.thinkingSignature).toBeUndefined();
    expect(parsedMulti.thinkingBlocks).toEqual([{ type: 'thinking', thinking: 'Part 1 Part 2', thoughtSignature: 'gem_sig_final' }]);
    expect(parsedMulti.text).toBe('Final answer');

    // 3. Google /v1beta/openai URL resolves without inserting /v1, and strict OpenAI / Google /openai omit reasoning_content
    expect(resolveWireEndpointUrl('https://generativelanguage.googleapis.com/v1beta/openai', 'openai-completions', 'gemini-2.5-pro')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    const thinkingMsgs: WireTurnRequest['messages'] = [
      { role: 'user', content: 'test' },
      { role: 'assistant', content: '', thinking: 'Deep thought', toolCalls: [{ id: 'tc1', name: 'read_file', input: {}, inputJson: '{}' }] },
    ];
    const officialOai = buildOpenAiCompletionsBody({ ...baseReq, endpointBase: 'https://api.openai.com/v1', model: OPENAI_MODEL, messages: thinkingMsgs });
    expect((officialOai.messages as Array<Record<string, unknown>>)[1]?.reasoning_content).toBeUndefined();
    const googleCompat = buildOpenAiCompletionsBody({ ...baseReq, endpointBase: 'https://generativelanguage.googleapis.com/v1beta/openai', model: GEMINI_MODEL, messages: thinkingMsgs });
    expect((googleCompat.messages as Array<Record<string, unknown>>)[1]?.reasoning_content).toBeUndefined();
    const deepseekRelay = buildOpenAiCompletionsBody({
      ...baseReq,
      endpointBase: 'https://api.deepseek.com/v1',
      model: { ...OPENAI_MODEL, id: 'deepseek/deepseek-reasoner', preferredWireApi: 'openai-completions' },
      messages: thinkingMsgs,
    });
    expect((deepseekRelay.messages as Array<Record<string, unknown>>)[1]?.reasoning_content).toBe('Deep thought');
  });

  it('preserves non-thought and empty Gemini thoughtSignatures, maps blocked/abnormal finish reasons, counts thoughtsTokenCount, and guards empty streams', async () => {
    const byteStream = (text: string): ReadableStream<Uint8Array> => {
      const bytes = new TextEncoder().encode(text);
      let i = 0;
      return new ReadableStream({
        pull(ctrl) {
          if (i >= bytes.length) { ctrl.close(); return; }
          ctrl.enqueue(bytes.subarray(i, i + 1));
          i += 1;
        },
      });
    };

    // 1. Non-thought text signature + empty signature-only part + split usageMetadata (cachedContentTokenCount before promptTokenCount) + thoughtsTokenCount
    const sigAndUsage = await parseGeminiGenerateContentSse(byteStream([
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好', thoughtSignature: 'sig_text_1' }] }, finishReason: 'FINISH_REASON_UNSPECIFIED' }], usageMetadata: { cachedContentTokenCount: 8000, thoughtsTokenCount: 400 } })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '', thoughtSignature: 'sig_empty_2' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10000, candidatesTokenCount: 115 } })}\n\n`,
    ].join('')), { markFirstDelta: () => {} });
    expect(sigAndUsage.streamError).toBeUndefined();
    expect(sigAndUsage.stopReason).toBe('end_turn');
    expect(sigAndUsage.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: '', thoughtSignature: 'sig_text_1' },
      { type: 'thinking', thinking: '', thoughtSignature: 'sig_empty_2' },
    ]);
    expect(sigAndUsage.usage).toEqual({
      inputTokens: 10000,
      outputTokens: 515,
      totalInputTokens: 10000,
      cacheReadTokens: 8000,
      cacheInputTokens: 10000,
      cacheWriteTokens: 0,
      reported: true,
    });

    // Replay attaches first empty-thinking signature to text part without fabricating empty thought:true parts
    const replayBody = buildGeminiGenerateContentBody({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      sessionId: 's_replay',
      model: GEMINI_MODEL,
      systemBlocks: [],
      tools: [],
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: sigAndUsage.text, thinkingBlocks: sigAndUsage.thinkingBlocks },
      ],
    });
    const modelParts = (replayBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>)[1]!.parts;
    expect(modelParts).toEqual([
      { text: '你好', thoughtSignature: 'sig_text_1' },
      { text: '', thoughtSignature: 'sig_empty_2' },
    ]);
    expect(modelParts.some((p) => p.thought === true && p.text === '')).toBe(false);

    // 2. promptFeedback.blockReason (zero candidates) and abnormal finishReason values map to streamError + stopReason: 'error'
    const blocked = await parseGeminiGenerateContentSse(byteStream(
      `data: ${JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT', blockReasonMessage: 'Policy block' } })}\n\n`,
    ), { markFirstDelta: () => {} });
    expect(blocked.stopReason).toBe('error');
    expect(blocked.streamError).toContain('PROHIBITED_CONTENT');
    expect(blocked.streamError).toContain('Policy block');

    for (const reason of ['SAFETY', 'RECITATION', 'MALFORMED_FUNCTION_CALL', 'OTHER']) {
      const abnormal = await parseGeminiGenerateContentSse(byteStream(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: reason }] })}\n\n`,
      ), { markFirstDelta: () => {} });
      expect(abnormal.stopReason).toBe('error');
      expect(abnormal.streamError).toContain(reason);
    }

    // 3. FINISH_REASON_UNSPECIFIED alone is non-terminal (triggers Unexpected EOF), and empty/keepalive streams fail fast
    const unspecifiedEof = await parseGeminiGenerateContentSse(byteStream(
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'half' }] }, finishReason: 'FINISH_REASON_UNSPECIFIED' }] })}\n\n`,
    ), { markFirstDelta: () => {} });
    expect(unspecifiedEof.streamError).toContain('Unexpected EOF');

    const emptyGem = await parseGeminiGenerateContentSse(byteStream(': keepalive\n\n'), { markFirstDelta: () => {} });
    expect(emptyGem.streamError).toContain('no events');
  });

  it('raises Gemini maxOutputTokens above thinkingBudget, clamps to model limits, gates on supportedEfforts, and maps minimal effort', () => {
    const fullGeminiModel: ModelDescriptor = {
      ...GEMINI_MODEL,
      maxOutputTokens: 65_536,
      supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    };
    const baseReq: WireTurnRequest = {
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      sessionId: 's_gem_budget',
      model: fullGeminiModel,
      systemBlocks: [],
      tools: [],
      messages: [{ role: 'user', content: 'hi' }],
    };

    const cases: Array<{ effort: WireTurnRequest['effort']; maxOutputTokens?: number; expectedBudget: number; expectedMax: number }> = [
      { effort: 'minimal', maxOutputTokens: undefined, expectedBudget: 512, expectedMax: 4608 },
      { effort: 'low', maxOutputTokens: undefined, expectedBudget: 1024, expectedMax: 5120 },
      { effort: 'low', maxOutputTokens: 8192, expectedBudget: 1024, expectedMax: 8192 },
      { effort: 'medium', maxOutputTokens: 4096, expectedBudget: 4096, expectedMax: 8192 },
      { effort: 'high', maxOutputTokens: 8192, expectedBudget: 8192, expectedMax: 12288 },
      { effort: 'xhigh', maxOutputTokens: 8192, expectedBudget: 16384, expectedMax: 20480 },
      { effort: 'xhigh', maxOutputTokens: undefined, expectedBudget: 16384, expectedMax: 20480 },
    ];
    for (const tc of cases) {
      const body = buildGeminiGenerateContentBody({
        ...baseReq,
        effort: tc.effort,
        maxOutputTokens: tc.maxOutputTokens,
      });
      const gen = body.generationConfig as { maxOutputTokens: number; thinkingConfig: { includeThoughts: boolean; thinkingBudget: number } };
      expect(gen.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: tc.expectedBudget });
      expect(gen.maxOutputTokens).toBe(tc.expectedMax);
      expect(gen.maxOutputTokens).toBeGreaterThan(gen.thinkingConfig.thinkingBudget);
    }

    // Model maxOutputTokens clamping caps both maxOutputTokens and thinkingBudget strictly below limit
    const clampedHigh = buildGeminiGenerateContentBody({
      ...baseReq,
      model: GEMINI_MODEL,
      effort: 'high',
      maxOutputTokens: 8192,
    });
    expect(clampedHigh.generationConfig).toEqual({
      maxOutputTokens: 8192,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 7168 },
    });

    // Unsupported effort in supportedEfforts omits thinkingConfig and still clamps maxOutputTokens
    const unsupportedEffort = buildGeminiGenerateContentBody({
      ...baseReq,
      model: GEMINI_MODEL,
      effort: 'xhigh',
      maxOutputTokens: 20_000,
    });
    expect(unsupportedEffort.generationConfig).toEqual({ maxOutputTokens: 8192 });

    // Small model maxOutputTokens (<= 1024) disables thinkingConfig cleanly
    const smallLimit = buildGeminiGenerateContentBody({
      ...baseReq,
      model: { ...fullGeminiModel, maxOutputTokens: 1024 },
      effort: 'minimal',
      maxOutputTokens: 4096,
    });
    expect(smallLimit.generationConfig).toEqual({ maxOutputTokens: 1024 });

    // effort: 'none' and non-reasoning models preserve caller maxOutputTokens (clamped) without adding thinkingConfig
    const noneBody = buildGeminiGenerateContentBody({ ...baseReq, effort: 'none', maxOutputTokens: 2048 });
    expect(noneBody.generationConfig).toEqual({ maxOutputTokens: 2048 });

    const nonReasoningBody = buildGeminiGenerateContentBody({
      ...baseReq,
      model: { ...GEMINI_MODEL, reasoning: false },
      effort: 'high',
      maxOutputTokens: 3000,
    });
    expect(nonReasoningBody.generationConfig).toEqual({ maxOutputTokens: 3000 });
  });

  it('preserves trailing parallel OpenAI Responses tool arguments over 1-byte UTF-8 chunks and keeps keyless fallback', async () => {
    const byteStream = (text: string): ReadableStream<Uint8Array> => {
      const bytes = new TextEncoder().encode(text);
      let i = 0;
      return new ReadableStream({
        pull(ctrl) {
          if (i >= bytes.length) { ctrl.close(); return; }
          ctrl.enqueue(bytes.subarray(i, i + 1));
          i += 1;
        },
      });
    };

    const parallelSse = [
      `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_par', model: 'gpt-5.2-codex' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"path":"a.ts"}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read_file', arguments: '' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_2', output_index: 1, delta: '{"path":"中文.ts",' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_2', output_index: 1, delta: '"line":42}' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
            { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read_file', arguments: '' },
          ],
          usage: { input_tokens: 50, output_tokens: 12 },
        },
      })}\n\n`,
    ].join('');

    const parsed = await parseOpenAiResponsesSse(byteStream(parallelSse), { markFirstDelta: () => {} });
    expect(parsed.streamError).toBeUndefined();
    expect(parsed.stopReason).toBe('tool_use');
    expect(parsed.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, input: tc.input }))).toEqual([
      { id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
      { id: 'call_2', name: 'read_file', input: { path: '中文.ts', line: 42 } },
    ]);

    // Proxy frames omitting both item_id and output_index still match the sole pending item
    const keylessSse = [
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_solo', call_id: 'call_solo', name: 'ping', arguments: '' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', delta: '{"ok":true}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', id: 'fc_solo', call_id: 'call_solo', name: 'ping', arguments: '' }] } })}\n\n`,
    ].join('');
    const keylessParsed = await parseOpenAiResponsesSse(byteStream(keylessSse), { markFirstDelta: () => {} });
    expect(keylessParsed.streamError).toBeUndefined();
    expect(keylessParsed.toolCalls.map((tc) => ({ id: tc.id, input: tc.input }))).toEqual([
      { id: 'call_solo', input: { ok: true } },
    ]);
  });

  it('replays Gemini non-thought text thoughtSignature on text part after thoughts and flushes pendingThoughtText on functionCall', async () => {
    const stream = sseStreamFromChunks([
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Internal reasoning', thought: true }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Visible answer', thoughtSignature: 'SIG_TEXT_PART_1' }] }, finishReason: 'STOP' }] })}\n\n`,
    ]);
    const parsed = await parseGeminiGenerateContentSse(stream, { markFirstDelta: () => {} });
    expect(parsed.streamError).toBeUndefined();
    expect(parsed.thinking).toBe('Internal reasoning');
    expect(parsed.text).toBe('Visible answer');
    expect(parsed.thinkingBlocks).toEqual([{ type: 'thinking', thinking: '', thoughtSignature: 'SIG_TEXT_PART_1' }]);

    const replayBody = buildGeminiGenerateContentBody({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      sessionId: 's_gem_sig',
      model: GEMINI_MODEL,
      systemBlocks: [],
      tools: [],
      messages: [
        { role: 'user', content: 'Explain' },
        { role: 'assistant', content: parsed.text, thinkingBlocks: parsed.thinkingBlocks },
      ],
    });
    const modelParts = (replayBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>)[1]!.parts;
    expect(modelParts).toEqual([{ text: 'Visible answer', thoughtSignature: 'SIG_TEXT_PART_1' }]);
    expect(modelParts.some((p) => p.thought === true)).toBe(false);

    // hasFnCall flushes unsigned pendingThoughtText so subsequent thoughtSignature does not inherit stale thought text
    const fnFlushStream = sseStreamFromChunks([
      `data: ${JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { text: 'Stale thought', thought: true },
              { functionCall: { id: 'fc_1', name: 'read_file', args: { path: 'x.ts' } }, thoughtSignature: 'SIG_FC_1' },
              { text: '', thought: true, thoughtSignature: 'SIG_AFTER_FC' },
            ],
          },
          finishReason: 'STOP',
        }],
      })}\n\n`,
    ]);
    const fnParsed = await parseGeminiGenerateContentSse(fnFlushStream, { markFirstDelta: () => {} });
    expect(fnParsed.toolCalls[0]?.thoughtSignature).toBe('SIG_FC_1');
    expect(fnParsed.thinkingBlocks).toEqual([{ type: 'thinking', thinking: '', thoughtSignature: 'SIG_AFTER_FC' }]);
  });

  it('preserves Anthropic empty-text signed thinking blocks before tool_use and maps minimal effort to 1024', () => {
    const body = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's_anth_empty',
      model: { ...CLAUDE_MODEL, maxOutputTokens: 16_384, supportedEfforts: ['minimal', 'low', 'medium', 'high'] },
      effort: 'minimal',
      systemBlocks: [],
      tools: [],
      messages: [
        { role: 'user', content: 'run' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [
            { type: 'thinking', thinking: '', signature: 'sig_empty_1' },
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'thinking', thinking: '' },
          ],
          toolCalls: [{ id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } }],
        },
        { role: 'tool_result', toolCallId: 'toolu_1', toolName: 'read_file', content: 'ok' },
        {
          role: 'assistant',
          content: '',
          thinking: '',
          thinkingSignature: 'sig_legacy_empty',
          toolCalls: [{ id: 'toolu_2', name: 'read_file', input: { path: 'b.ts' } }],
        },
        { role: 'tool_result', toolCallId: 'toolu_2', toolName: 'read_file', content: 'ok2' },
      ],
    });
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[1]!.content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig_empty_1' },
      { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
    ]);
    expect(msgs[3]!.content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig_legacy_empty' },
      { type: 'tool_use', id: 'toolu_2', name: 'read_file', input: { path: 'b.ts' } },
    ]);
  });

  it('strips user and tool_result images across all four wire builders for explicit text-only models and preserves them for vision or modalitiesUnknown', () => {
    const img = { mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgo=', name: 'screen.png' };
    const messages: WireTurnRequest['messages'] = [
      { role: 'user', content: '', images: [img] },
      { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'tc_1', name: 'phone_screen_observe', input: {}, inputJson: '{}' }] },
      { role: 'tool_result', toolCallId: 'tc_1', toolName: 'phone_screen_observe', content: 'ok', images: [img] },
      { role: 'user', content: 'Follow up', images: [img] },
    ];
    const textOnlyModel: ModelDescriptor = {
      ...OPENAI_MODEL,
      id: 'deepseek-chat',
      modalities: { input: ['text'], output: ['text'] },
      modalitiesUnknown: false,
    };
    const unknownModalityModel: ModelDescriptor = { ...textOnlyModel, modalitiesUnknown: true };

    const makeReq = (model: ModelDescriptor): WireTurnRequest => ({
      endpointBase: 'https://example.invalid/v1',
      apiKey: 'k',
      sessionId: 's_strip',
      model,
      systemBlocks: ['sys'],
      tools: [],
      messages,
    });

    // 1. Explicit text-only model: zero image blocks across all 4 protocols + non-empty placeholder for image-only user turn
    const anthropicTextOnly = buildAnthropicMessagesBody(makeReq(textOnlyModel));
    const responsesTextOnly = buildOpenAiResponsesBody(makeReq(textOnlyModel));
    const completionsTextOnly = buildOpenAiCompletionsBody(makeReq(textOnlyModel));
    const geminiTextOnly = buildGeminiGenerateContentBody(makeReq(textOnlyModel));

    expect(JSON.stringify(anthropicTextOnly)).not.toContain('"type":"image"');
    expect(JSON.stringify(responsesTextOnly)).not.toContain('input_image');
    expect(JSON.stringify(responsesTextOnly)).not.toContain('[Visual output from tool');
    expect(JSON.stringify(completionsTextOnly)).not.toContain('image_url');
    expect(JSON.stringify(completionsTextOnly)).not.toContain('[Visual output from tool');
    expect(JSON.stringify(geminiTextOnly)).not.toContain('inlineData');
    expect(JSON.stringify(geminiTextOnly)).not.toContain('[Visual output from tool');

    const anthMsgs = anthropicTextOnly.messages as Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
    expect(typeof anthMsgs[0]!.content === 'string' && anthMsgs[0]!.content.trim().length > 0).toBe(true);
    const respInput = responsesTextOnly.input as Array<{ role?: string; content?: unknown }>;
    expect(typeof respInput[0]!.content === 'string' && respInput[0]!.content.trim().length > 0).toBe(true);
    const compMsgs = completionsTextOnly.messages as Array<{ role: string; content: unknown }>;
    expect(typeof compMsgs[1]!.content === 'string' && compMsgs[1]!.content.trim().length > 0).toBe(true);
    const gemContents = geminiTextOnly.contents as Array<{ role: string; parts: Array<{ text?: string }> }>;
    expect((gemContents[0]!.parts[0]!.text ?? '').trim().length).toBeGreaterThan(0);

    // 2. modalitiesUnknown: true preserves all image payloads across all 4 protocols
    expect(JSON.stringify(buildAnthropicMessagesBody(makeReq(unknownModalityModel)))).toContain('"type":"image"');
    expect(JSON.stringify(buildOpenAiResponsesBody(makeReq(unknownModalityModel)))).toContain('input_image');
    expect(JSON.stringify(buildOpenAiCompletionsBody(makeReq(unknownModalityModel)))).toContain('image_url');
    expect(JSON.stringify(buildGeminiGenerateContentBody(makeReq(unknownModalityModel)))).toContain('inlineData');

    // 3. Vision-capable models preserve all image payloads unchanged
    expect(JSON.stringify(buildAnthropicMessagesBody(makeReq(CLAUDE_MODEL)))).toContain('"type":"image"');
    expect(JSON.stringify(buildOpenAiResponsesBody(makeReq(OPENAI_MODEL)))).toContain('input_image');
    expect(JSON.stringify(buildOpenAiCompletionsBody(makeReq(OPENAI_MODEL)))).toContain('image_url');
    expect(JSON.stringify(buildGeminiGenerateContentBody(makeReq(GEMINI_MODEL)))).toContain('inlineData');

    // 4. DeepSeek reasoning text-only model strips images while preserving empty-thinking reasoning_content on tool turns
    const deepseekReasonerBody = buildOpenAiCompletionsBody(makeReq({ ...textOnlyModel, id: 'deepseek-reasoner', reasoning: true }));
    expect(JSON.stringify(deepseekReasonerBody)).not.toContain('image_url');
    expect(JSON.stringify(deepseekReasonerBody)).not.toContain('[Visual output from tool');
    const dsMsgs = deepseekReasonerBody.messages as Array<{ role: string; reasoning_content?: string; tool_calls?: unknown[] }>;
    const dsToolTurn = dsMsgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(dsToolTurn?.reasoning_content).toBe('');
  });

  it('defers Gemini cacheInputTokens until promptTokenCount arrives on partial usageMetadata chunks', async () => {
    const partialOnlyEvents: Array<{ cacheInputTokens?: number; cacheReadTokens: number; inputTokens: number }> = [];
    const partialOnly = await parseGeminiGenerateContentSse(
      sseStreamFromChunks([
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Cached reply' }] }, finishReason: 'STOP' }],
          usageMetadata: { cachedContentTokenCount: 400, candidatesTokenCount: 12 },
        })}\n\n`,
      ]),
      {
        markFirstDelta: () => {},
        onEvent: (ev) => {
          if (ev.type === 'usage') {
            partialOnlyEvents.push({
              cacheInputTokens: ev.usage.cacheInputTokens,
              cacheReadTokens: ev.usage.cacheReadTokens,
              inputTokens: ev.usage.inputTokens,
            });
          }
        },
      },
    );
    expect(partialOnly.usage.reported).toBe(true);
    expect(partialOnly.usage.cacheReadTokens).toBe(400);
    expect(partialOnly.usage.cacheInputTokens).toBeUndefined();
    expect(partialOnlyEvents).toEqual([{ cacheInputTokens: undefined, cacheReadTokens: 400, inputTokens: 0 }]);

    // When promptTokenCount arrives in a later chunk, cacheInputTokens is populated accurately
    const twoChunkEvents: Array<number | undefined> = [];
    const twoChunk = await parseGeminiGenerateContentSse(
      sseStreamFromChunks([
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Part 1 ' }] } }],
          usageMetadata: { cachedContentTokenCount: 400 },
        })}\n\n`,
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Part 2' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 25 },
        })}\n\n`,
      ]),
      {
        markFirstDelta: () => {},
        onEvent: (ev) => {
          if (ev.type === 'usage') twoChunkEvents.push(ev.usage.cacheInputTokens);
        },
      },
    );
    expect(twoChunkEvents).toEqual([undefined, 1000]);
    expect(twoChunk.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 25,
      totalInputTokens: 1000,
      cacheInputTokens: 1000,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      reported: true,
    });
  });

  it('flags Gemini metadata-only EOF with stopReason="error" and preserves positive usage against trailing zero chunks', async () => {
    const metaEof = await parseGeminiGenerateContentSse(
      sseStreamFromChunks([`data: ${JSON.stringify({ modelVersion: 'gemini-2.5-pro', usageMetadata: { promptTokenCount: 10 } })}\n\n`]),
      { markFirstDelta: () => {} },
    );
    expect(metaEof.streamError).toContain('Unexpected EOF');
    expect(metaEof.stopReason).toBe('error');

    const usageEvents: number[] = [];
    const preserved = await parseGeminiGenerateContentSse(
      sseStreamFromChunks([
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }], usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 400, candidatesTokenCount: 10, thoughtsTokenCount: 5 } })}\n\n`,
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '!' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 25, thoughtsTokenCount: 0 } })}\n\n`,
        `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 } })}\n\n`,
      ]),
      { markFirstDelta: () => {}, onEvent: (ev) => { if (ev.type === 'usage') usageEvents.push(ev.usage.outputTokens); } },
    );
    expect(preserved.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 30,
      totalInputTokens: 1200,
      cacheInputTokens: 1200,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      reported: true,
    });
    expect(usageEvents).toEqual([15, 30]);
  });
});
