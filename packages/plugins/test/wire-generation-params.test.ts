import { describe, expect, it } from 'vitest';
import {
  normalizeGenerationParams,
  resolveEffectiveGenerationParams,
  validateGenerationParams,
  type ModelDescriptor,
  type WireTurnRequest,
} from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
  isSamplingLockedForModel,
} from '../src/index.js';

/**
 * Unit tests for typed generation parameters across all 4 wire protocols,
 * reasoning-model sampling guards, and maxOutputTokens clamping.
 * @author Tanner
 */

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4-5-20250929',
  displayName: 'Claude Sonnet 4.5',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['none', 'low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const GPT4O_MODEL: ModelDescriptor = {
  id: 'gpt-4o',
  displayName: 'GPT-4o',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 90,
  tierReasons: ['frontier'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const O3_MODEL: ModelDescriptor = {
  id: 'o3-mini',
  displayName: 'o3-mini',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 92,
  tierReasons: ['reasoning'],
  contextWindow: 200_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

const GEMINI_MODEL: ModelDescriptor = {
  id: 'gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  tier: 'frontier',
  tierScore: 94,
  tierReasons: ['frontier'],
  contextWindow: 1_000_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['none', 'low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

function baseReq(model: ModelDescriptor, overrides: Partial<WireTurnRequest> = {}): WireTurnRequest {
  return {
    endpointBase: 'https://api.example.com',
    apiKey: 'test-key',
    sessionId: 'sess-gen-params',
    model,
    effort: 'none',
    systemBlocks: ['You are Osmat.'],
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [],
    ...overrides,
  };
}

describe('ModelGenerationParams validation & wire builders (@osmat/plugins)', () => {
  it('validates finite bounds and resolves precedence (session > profile > omitted)', () => {
    expect(validateGenerationParams({ temperature: 0.7, topP: 0.9, maxOutputTokens: 2048 })).toEqual({
      ok: true,
      value: { temperature: 0.7, topP: 0.9, maxOutputTokens: 2048 },
    });
    expect(validateGenerationParams({ temperature: 2.5 }).ok).toBe(false);
    expect(validateGenerationParams({ temperature: -0.1 }).ok).toBe(false);
    expect(validateGenerationParams({ topP: 1.2 }).ok).toBe(false);
    expect(validateGenerationParams({ maxOutputTokens: 0 }).ok).toBe(false);
    expect(validateGenerationParams({ maxOutputTokens: 12.5 }).ok).toBe(false);
    expect(normalizeGenerationParams({})).toBeUndefined();

    expect(
      resolveEffectiveGenerationParams({ temperature: 0.3 }, { temperature: 0.8, topP: 0.9, maxOutputTokens: 4096 }),
    ).toEqual({ temperature: 0.3, topP: 0.9, maxOutputTokens: 4096 });
  });

  it('omits unset sampling fields across all 4 wire protocols', () => {
    const anthropic = buildAnthropicMessagesBody(baseReq(CLAUDE_MODEL, { effort: 'none' }));
    expect(anthropic).not.toHaveProperty('temperature');
    expect(anthropic).not.toHaveProperty('top_p');

    const responses = buildOpenAiResponsesBody(baseReq(GPT4O_MODEL));
    expect(responses).not.toHaveProperty('temperature');
    expect(responses).not.toHaveProperty('top_p');

    const completions = buildOpenAiCompletionsBody(baseReq(GPT4O_MODEL));
    expect(completions).not.toHaveProperty('temperature');
    expect(completions).not.toHaveProperty('top_p');

    const gemini = buildGeminiGenerateContentBody(baseReq(GEMINI_MODEL, { effort: 'none' })) as {
      generationConfig?: Record<string, unknown>;
    };
    expect(gemini.generationConfig?.temperature).toBeUndefined();
    expect(gemini.generationConfig?.topP).toBeUndefined();
  });

  it('emits temperature, top_p/topP, and clamped maxOutputTokens on non-reasoning turns', () => {
    const params = { temperature: 0.6, topP: 0.85, maxOutputTokens: 2048 };

    const anthropic = buildAnthropicMessagesBody(baseReq(CLAUDE_MODEL, { effort: 'none', generationParams: params }));
    expect(anthropic.temperature).toBe(0.6);
    expect(anthropic).not.toHaveProperty('top_p');
    expect(anthropic.max_tokens).toBe(2048);

    const responses = buildOpenAiResponsesBody(baseReq(GPT4O_MODEL, { generationParams: params }));
    expect(responses.temperature).toBe(0.6);
    expect(responses.top_p).toBe(0.85);
    expect(responses.max_output_tokens).toBe(2048);

    const completions = buildOpenAiCompletionsBody(baseReq(GPT4O_MODEL, { generationParams: params }));
    expect(completions.temperature).toBe(0.6);
    expect(completions.top_p).toBe(0.85);
    expect(completions.max_tokens).toBe(2048);

    const gemini = buildGeminiGenerateContentBody(
      baseReq(GEMINI_MODEL, { effort: 'none', generationParams: params }),
    ) as { generationConfig?: Record<string, unknown> };
    expect(gemini.generationConfig?.temperature).toBe(0.6);
    expect(gemini.generationConfig?.topP).toBe(0.85);
    expect(gemini.generationConfig?.maxOutputTokens).toBe(2048);
  });

  it('omits temperature and top_p when Anthropic extended thinking or OpenAI reasoning model is active', () => {
    const params = { temperature: 0.7, topP: 0.9, maxOutputTokens: 2048 };

    const anthropicThinking = buildAnthropicMessagesBody(
      baseReq(CLAUDE_MODEL, { effort: 'high', generationParams: params }),
    );
    expect(anthropicThinking).toHaveProperty('thinking');
    expect(anthropicThinking).not.toHaveProperty('temperature');
    expect(anthropicThinking).not.toHaveProperty('top_p');
    // Clamped above thinking budget (8192 + 4096 = 12288)
    expect(Number(anthropicThinking.max_tokens)).toBeGreaterThanOrEqual(8192 + 4096);

    const responsesReasoning = buildOpenAiResponsesBody(
      baseReq(O3_MODEL, { effort: 'medium', generationParams: params }),
    );
    expect(responsesReasoning).not.toHaveProperty('temperature');
    expect(responsesReasoning).not.toHaveProperty('top_p');
    expect(responsesReasoning.max_output_tokens).toBe(2048);

    const completionsReasoning = buildOpenAiCompletionsBody(
      baseReq(O3_MODEL, { effort: 'medium', generationParams: params }),
    );
    expect(completionsReasoning).not.toHaveProperty('temperature');
    expect(completionsReasoning).not.toHaveProperty('top_p');
    expect(completionsReasoning.max_completion_tokens).toBe(2048);

    expect(isSamplingLockedForModel(CLAUDE_MODEL, 'high')).toEqual({ locked: true, reason: 'anthropic_thinking' });
    expect(isSamplingLockedForModel(CLAUDE_MODEL, 'none')).toEqual({ locked: false });
    expect(isSamplingLockedForModel(O3_MODEL, 'low')).toEqual({ locked: true, reason: 'openai_reasoning' });
    expect(isSamplingLockedForModel(GPT4O_MODEL, 'none')).toEqual({ locked: false });
  });

  it('clamps maxOutputTokens to model.maxOutputTokens ceiling', () => {
    const completions = buildOpenAiCompletionsBody(
      baseReq(GPT4O_MODEL, { generationParams: { maxOutputTokens: 99_999 } }),
    );
    expect(completions.max_tokens).toBe(GPT4O_MODEL.maxOutputTokens);
  });

  it('clamps Anthropic temperature to [0, 1], gives temperature precedence over top_p, and emits top_p alone when temperature is omitted', () => {
    const clamped = buildAnthropicMessagesBody(
      baseReq(CLAUDE_MODEL, { effort: 'none', generationParams: { temperature: 1.8, topP: 0.9 } }),
    );
    expect(clamped.temperature).toBe(1);
    expect(clamped).not.toHaveProperty('top_p');

    const zeroTemp = buildAnthropicMessagesBody(
      baseReq(CLAUDE_MODEL, { effort: 'none', generationParams: { temperature: 0, topP: 0.9 } }),
    );
    expect(zeroTemp.temperature).toBe(0);
    expect(zeroTemp).not.toHaveProperty('top_p');

    const topPOnly = buildAnthropicMessagesBody(
      baseReq(CLAUDE_MODEL, { effort: 'none', generationParams: { topP: 0.85 } }),
    );
    expect(topPOnly).not.toHaveProperty('temperature');
    expect(topPOnly.top_p).toBe(0.85);

    const completionsHighTemp = buildOpenAiCompletionsBody(
      baseReq(GPT4O_MODEL, { generationParams: { temperature: 1.8, topP: 0.9 } }),
    );
    expect(completionsHighTemp.temperature).toBe(1.8);
    expect(completionsHighTemp.top_p).toBe(0.9);
  });
});
