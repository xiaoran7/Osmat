import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireStreamEvent } from '@osmat/protocol';
import {
  buildOpenAiCompletionsBody,
  getBuiltinModelCatalog,
  parseOpenAiCompletionsSse,
} from '../src/index.js';

function sseFrame(data: unknown, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

describe('wire Chat Completions reasoning fallback, thinkingBlocks replay, and token limits', () => {
  it('falls back to delta.reasoning on empty reasoning_content while preserving whitespace chunks', async () => {
    const frames = [
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '', reasoning: 'Step 1' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: ' ', reasoning: 'ignored-space' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '\n', reasoning: 'ignored-nl' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '', reasoning: 'Step 2' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] }),
      sseFrame('[DONE]'),
    ];
    const events: WireStreamEvent[] = [];
    const out = await parseOpenAiCompletionsSse(new Response(frames.join('')).body!, {
      markFirstDelta() {},
      onEvent: (ev) => events.push(ev),
    });
    expect(out.streamError).toBeUndefined();
    expect(out.thinking).toBe('Step 1 \nStep 2');
    expect(out.text).toBe('Done');
    expect(events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta)).toEqual(['Step 1', ' ', '\n', 'Step 2']);
  });

  it('replays thinkingBlocks into reasoning_content (skipping redacted_thinking) and gates max_completion_tokens to OpenAI reasoning families', () => {
    const baseModel = getBuiltinModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const fireworksR1: ModelDescriptor = {
      ...baseModel,
      id: 'accounts/fireworks/models/deepseek-r1',
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };
    const azureO3: ModelDescriptor = {
      ...baseModel,
      id: 'azure/openai/o3-mini',
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };

    const fwBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://api.fireworks.ai/inference/v1',
      apiKey: 'k',
      sessionId: 's_fw',
      model: fireworksR1,
      effort: 'high',
      maxOutputTokens: 4096,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'run' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [
            { type: 'thinking', thinking: 'First thought' },
            { type: 'redacted_thinking', data: 'opaque_redacted_payload' },
            { type: 'thinking', thinking: ' + second' },
          ],
          toolCalls: [{ id: 'tc_r1', name: 'read_file', inputJson: '{"path":"a.ts"}', input: { path: 'a.ts' } }],
        },
      ],
      tools: [],
    });
    expect(fwBody.max_tokens).toBe(4096);
    expect(fwBody.max_completion_tokens).toBeUndefined();
    expect(fwBody.reasoning_effort).toBe('high');
    const fwAssistant = (fwBody.messages as Array<Record<string, unknown>>)[1];
    expect(fwAssistant?.reasoning_content).toBe('First thought + second');

    // OpenAI reasoning family with multi-segment prefix uses max_completion_tokens and omits reasoning_content on official OpenAI endpoint
    const o3Body = buildOpenAiCompletionsBody({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'k',
      sessionId: 's_o3',
      model: azureO3,
      effort: 'medium',
      maxOutputTokens: 2048,
      systemBlocks: [],
      messages: [
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [{ type: 'thinking', thinking: 'Hidden on OpenAI' }],
          toolCalls: [{ id: 'tc_o3', name: 'read_file', inputJson: '{}', input: {} }],
        },
      ],
      tools: [],
    });
    expect(o3Body.max_completion_tokens).toBe(2048);
    expect(o3Body.max_tokens).toBeUndefined();
    expect(o3Body.reasoning_effort).toBe('medium');
    expect((o3Body.messages as Array<Record<string, unknown>>)[0]?.reasoning_content).toBeUndefined();
  });
});
