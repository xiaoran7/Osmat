/**
 * Regression tests for pre-truncation secret redaction, URL scrubbing, RFC 9110 Retry-After
 * fallback, DeepSeek tool-turn reasoning_content, and Chat Completions cache_write_tokens.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  buildOpenAiCompletionsBody,
  describeFetchError,
  getBuiltinModelCatalog,
  parseOpenAiCompletionsSse,
  redactUrlSecretsInMessage,
  sanitizeUrlForError,
  streamWireModelTurn,
} from '../src/index.js';

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(frames.join(''));
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
}

function sseFrame(data: unknown): string {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

describe('Wire Redaction, Retry-After, DeepSeek Payload & Cache Write Usage (@osmat/plugins)', () => {
  it('redacts apiKey before 180-char truncation in describeFetchError and streamWireModelTurn while keeping short-secret guard', async () => {
    const syntheticKey = 'sk-test-secret-boundary-0001-xyz';
    const prefix = 'E'.repeat(167); // 167 + 13 = 180 chars: key straddles char 180
    const rawMsg = `${prefix} ${syntheticKey} trailing diagnostic text`;

    const info = describeFetchError(new Error(rawMsg), undefined, syntheticKey);
    expect(info.detail).not.toContain('sk-test-secre');
    expect(info.detail).not.toContain(syntheticKey);
    expect(info.detail).toContain('***');
    expect(info.detail.length).toBeLessThanOrEqual(180);

    // Short secret (< 6 chars) must not mask ordinary English words
    const shortInfo = describeFetchError(new Error('Upstream error connecting to host'), undefined, 'error');
    expect(shortInfo.detail).toBe('Upstream error connecting to host');

    // End-to-end streamWireModelTurn network failure with key straddling 180-char boundary
    const model = getBuiltinModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const result = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: syntheticKey,
      sessionId: 's_redact_180',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => {
        throw new Error(rawMsg);
      },
    });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).not.toContain('sk-test-secre');
    expect(result.errorMessage).not.toContain(syntheticKey);
    expect(result.errorMessage).toContain('***');
  });

  it('strips userinfo@ from unparseable URLs in sanitizeUrlForError and redacts access_token/apikey/x-goog-api-key', () => {
    const unparseableWithSpace = 'https://user:s3cr3tPass@bad host/v1/chat?api_key=leak1#frag';
    const cleanedSpace = sanitizeUrlForError(unparseableWithSpace);
    expect(cleanedSpace).not.toContain('s3cr3tPass');
    expect(cleanedSpace).not.toContain('user:');
    expect(cleanedSpace).not.toContain('leak1');
    expect(cleanedSpace).toBe('https://bad host/v1/chat');

    const unparseableSingleSlash = 'https:/user:p@ss@host:99999/v1';
    const cleanedSlash = sanitizeUrlForError(unparseableSingleSlash);
    expect(cleanedSlash).not.toContain('p@ss');
    expect(cleanedSlash).toBe('https:/host:99999/v1');

    const schemelessCreds = 'user:s3cr3tPass@bad host/v1';
    expect(sanitizeUrlForError(schemelessCreds)).toBe('bad host/v1');

    // '@' in path must not be stripped
    expect(sanitizeUrlForError('https://bad host/users/@tanner')).toBe('https://bad host/users/@tanner');

    const msg =
      'Failed GET https://api.example.com/v1?access_token=tok_123&apikey=ak_456&X-Goog-Api-Key=gk_789&ok=1';
    const redacted = redactUrlSecretsInMessage(msg);
    expect(redacted).not.toContain('tok_123');
    expect(redacted).not.toContain('ak_456');
    expect(redacted).not.toContain('gk_789');
    expect(redacted).toContain('access_token=***');
    expect(redacted).toContain('apikey=***');
    expect(redacted).toContain('X-Goog-Api-Key=***');
    expect(redacted).toContain('ok=1');
  });

  it('falls back to backoff on negative Retry-After, clamps Retry-After: 0 to 100ms, and preserves retry-after-ms precedence', async () => {
    const sonnet = getBuiltinModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
    const recordedDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === 'number' && ms < 80_000) recordedDelays.push(ms);
      return origSetTimeout(fn, 0, ...args);
    }) as typeof setTimeout;

    try {
      // Negative Retry-After must fall back to [600, 1500] instead of Date.parse('-10') -> 100ms
      await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: 's_neg_retry',
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: 'busy' } }), {
            status: 429,
            headers: { 'Retry-After': '-10' },
          }),
      });
      expect(recordedDelays).toEqual([600, 1500]);

      // Retry-After: 0 clamps to 100ms; retry-after-ms takes precedence over Retry-After
      recordedDelays.length = 0;
      let attempt = 0;
      await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: 's_zero_and_ms_retry',
        model: sonnet,
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        fetchImpl: async () => {
          attempt += 1;
          const headers: Record<string, string> =
            attempt === 1
              ? { 'Retry-After': '0' }
              : { 'retry-after-ms': '2500', 'Retry-After': '30' };
          return new Response('', { status: 429, headers });
        },
      });
      expect(recordedDelays).toEqual([100, 2500]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('emits empty reasoning_content on DeepSeek reasoner tool turns while keeping strict OpenAI/Azure/Gemini omitting it', () => {
    const baseModel = getBuiltinModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const toolMessages = [
      { role: 'user' as const, content: 'read file' },
      {
        role: 'assistant' as const,
        content: '',
        thinking: '',
        toolCalls: [{ id: 'tc_1', name: 'read_file', inputJson: '{"path":"a.ts"}', input: { path: 'a.ts' } }],
      },
      { role: 'tool_result' as const, toolCallId: 'tc_1', toolName: 'read_file', content: 'ok' },
    ];

    const buildFor = (endpointBase: string, modelId: string) => {
      const model: ModelDescriptor = { ...baseModel, id: modelId, preferredWireApi: 'openai-completions' };
      const body = buildOpenAiCompletionsBody({
        endpointBase,
        apiKey: 'k',
        sessionId: 's_ds',
        model,
        systemBlocks: [],
        messages: toolMessages,
        tools: [],
      });
      return (body.messages as Array<Record<string, unknown>>)[1]!;
    };

    // DeepSeek reasoner model on DeepSeek endpoint and third-party gateway -> emits ""
    const dsReasoner = buildFor('https://api.deepseek.com/v1', 'deepseek-reasoner');
    expect(Object.prototype.hasOwnProperty.call(dsReasoner, 'reasoning_content')).toBe(true);
    expect(dsReasoner.reasoning_content).toBe('');

    const dsRelayR1 = buildFor('https://openrouter.ai/api/v1', 'deepseek/deepseek-r1');
    expect(Object.prototype.hasOwnProperty.call(dsRelayR1, 'reasoning_content')).toBe(true);
    expect(dsRelayR1.reasoning_content).toBe('');

    const dsEndpointChat = buildFor('https://api.deepseek.com/v1', 'deepseek-chat');
    expect(dsEndpointChat.reasoning_content).toBe('');

    // Strict OpenAI, Azure, Gemini, and non-DeepSeek generic models omit reasoning_content when empty
    for (const [ep, modelId] of [
      ['https://api.openai.com/v1', 'gpt-4.1'],
      ['https://demo.openai.azure.com/openai/v1', 'deepseek-reasoner'],
      ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro'],
      ['https://gateway.example.com/v1', 'qwen-max'],
    ] as const) {
      const assistant = buildFor(ep, modelId);
      expect(Object.prototype.hasOwnProperty.call(assistant, 'reasoning_content')).toBe(false);
    }
  });

  it('parses cache_write_tokens in parseOpenAiCompletionsSse from prompt_tokens_details and top-level fallbacks', async () => {
    const detailsOut = await parseOpenAiCompletionsSse(
      sseStream([
        sseFrame({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }),
        sseFrame({
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 300 },
          },
        }),
        sseFrame('[DONE]'),
      ]),
      { markFirstDelta() {} },
    );
    expect(detailsOut.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      totalInputTokens: 1000,
      cacheInputTokens: 1000,
      cacheReadTokens: 400,
      cacheWriteTokens: 300,
      reported: true,
    });

    const topLevelOut = await parseOpenAiCompletionsSse(
      sseStream([
        sseFrame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
        sseFrame({
          choices: [],
          usage: {
            prompt_tokens: 800,
            completion_tokens: 20,
            prompt_cache_write_tokens: 250,
          },
        }),
        sseFrame('[DONE]'),
      ]),
      { markFirstDelta() {} },
    );
    expect(topLevelOut.usage.cacheWriteTokens).toBe(250);
    expect(topLevelOut.usage.cacheInputTokens).toBe(800);
  });
});
