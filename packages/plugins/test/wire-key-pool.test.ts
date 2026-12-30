import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireApiKeyFailureInfo } from '@osmat/protocol';
import { streamWireModelTurn } from '../src/wire-client.js';
import { createWireKeyPoolController } from '../src/wire-key-pool.js';

const TEST_MODEL: ModelDescriptor = {
  id: 'gpt-4o-mini',
  provider: 'openai',
  displayName: 'GPT-4o Mini',
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  preferredWireApi: 'openai-completions',
  reasoning: false,
  supportedEfforts: [],
  modalities: { input: ['text'], output: ['text'] },
  supportsTools: true,
  supportsStreaming: true,
  supportsImages: false,
  costTier: 'low',
  available: true,
};

function sseResponse(lines: string[]): Response {
  const payload = lines.join('\n') + '\n';
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('wire-client API key pool failover', () => {
  it('shares the retry budget between a transient HTTP failure and an empty stream', () => {
    const pool = createWireKeyPoolController('first', ['first', 'second'], 2);
    const failure = {
      status: 503, rawErr: '', headers: new Headers(), retryableStatuses: new Set([503]),
      retryDelaysMs: [600, 1500], maxRetryAfterMs: 60_000, firstDeltaMs: undefined,
    };
    expect(pool.onHttpFailure({ ...failure, rawErr: 'insufficient_quota' }).action).toBe('abort');
    expect(pool.onHttpFailure(failure)).toMatchObject({ action: 'wait_retry', delayMs: 600 });
    expect(pool.onTransientNetworkError(undefined)).toEqual({ canRetry: true, retryIndex: 1 });
    expect(pool.onTransientNetworkError(undefined).canRetry).toBe(false);
    expect(pool.currentKey()).toBe('first');
  });

  it('respects both retry delays when restarting a rate-limited key pool', () => {
    const pool = createWireKeyPoolController('first', ['first', 'second'], 1);
    const rateLimited = (delayMs: string) => pool.onHttpFailure({
      status: 429,
      rawErr: 'rate limit',
      headers: new Headers({ 'retry-after-ms': delayMs }),
      retryableStatuses: new Set([429]),
      retryDelaysMs: [500],
      maxRetryAfterMs: 5000,
      firstDeltaMs: undefined,
    });
    expect(rateLimited('4000').action).toBe('switch_key');
    expect(rateLimited('100')).toMatchObject({ action: 'wait_retry', delayMs: 4000 });
    expect(pool.currentKey()).toBe('first');
  });

  it('switches to the second key on HTTP 401 before first delta and notifies onApiKeyFailure', async () => {
    const usedKeys: string[] = [];
    const failures: WireApiKeyFailureInfo[] = [];

    const result = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-key-alpha-111111',
      apiKeyPool: ['sk-key-alpha-111111', 'sk-key-beta-222222'],
      sessionId: 'sess-pool-401',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onApiKeyFailure: (info) => failures.push(info),
      fetchImpl: async (_url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        usedKeys.push(auth);
        if (auth.includes('sk-key-alpha-111111')) {
          return new Response(JSON.stringify({ error: { message: 'Invalid API key sk-key-alpha-111111' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return sseResponse([
          'data: {"id":"1","choices":[{"delta":{"content":"hello from beta"}}]}',
          '',
          'data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ]);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('hello from beta');
    expect(usedKeys).toEqual(['Bearer sk-key-alpha-111111', 'Bearer sk-key-beta-222222']);
    expect(failures).toEqual([{ apiKey: 'sk-key-alpha-111111', statusCode: 401 }]);
  });

  it('switches to the second key on quota-exhausted HTTP 429 before first delta', async () => {
    const failures: WireApiKeyFailureInfo[] = [];
    const usedKeys: string[] = [];

    const result = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-quota-dead-1111',
      apiKeyPool: ['sk-quota-dead-1111', 'sk-healthy-2222'],
      sessionId: 'sess-pool-429-quota',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onApiKeyFailure: (info) => failures.push(info),
      fetchImpl: async (_url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        usedKeys.push(auth);
        if (auth.includes('sk-quota-dead-1111')) {
          return new Response(JSON.stringify({ error: { type: 'insufficient_quota', message: 'You exceeded your current quota' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        return sseResponse([
          'data: {"id":"2","choices":[{"delta":{"content":"recovered"}}]}',
          '',
          'data: {"id":"2","choices":[{"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ]);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('recovered');
    expect(usedKeys).toEqual(['Bearer sk-quota-dead-1111', 'Bearer sk-healthy-2222']);
    expect(failures).toEqual([{ apiKey: 'sk-quota-dead-1111', statusCode: 429, quotaExhausted: true }]);
  });

  it('waits Retry-After when all keys return rate-limit 429 and retries next round', async () => {
    const usedKeys: string[] = [];
    let callCount = 0;

    const result = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-rl-one-1111',
      apiKeyPool: ['sk-rl-one-1111', 'sk-rl-two-2222'],
      sessionId: 'sess-pool-429-all',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (_url, init) => {
        callCount += 1;
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        usedKeys.push(auth);
        if (callCount <= 2) {
          return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after-ms': '100' },
          });
        }
        return sseResponse([
          'data: {"id":"3","choices":[{"delta":{"content":"after wait"}}]}',
          '',
          'data: {"id":"3","choices":[{"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ]);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('after wait');
    expect(usedKeys).toEqual(['Bearer sk-rl-one-1111', 'Bearer sk-rl-two-2222', 'Bearer sk-rl-one-1111']);
  });

  it('redacts every pooled key in error messages when all keys fail', async () => {
    const result = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-secret-pool-alpha-9999',
      apiKeyPool: ['sk-secret-pool-alpha-9999', 'sk-secret-pool-beta-8888'],
      sessionId: 'sess-pool-redact',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (_url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        if (auth.includes('alpha')) {
          return new Response('Unauthorized sk-secret-pool-alpha-9999', { status: 401 });
        }
        return new Response('Rejected sk-secret-pool-beta-8888 and sk-secret-pool-alpha-9999', { status: 401 });
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toBeDefined();
    expect(result.errorMessage).not.toContain('sk-secret-pool-alpha-9999');
    expect(result.errorMessage).not.toContain('sk-secret-pool-beta-8888');
  });

  it('does not fail over mid-stream after first delta has been emitted', async () => {
    let calls = 0;
    const result = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-stream-one-1111',
      apiKeyPool: ['sk-stream-one-1111', 'sk-stream-two-2222'],
      sessionId: 'sess-pool-midstream',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async () => {
        calls += 1;
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                new TextEncoder().encode('data: {"id":"4","choices":[{"delta":{"content":"partial"}}]}\n\n'),
              );
            } else {
              controller.error(new Error('socket hang up'));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.text).toBe('partial');
  });
});
