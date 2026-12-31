/**
 * Isomorphic Model Discovery Pipeline Tests (`model-discovery-pipeline.test.ts`).
 * Verifies payload extraction, Gemini enrichment/filtering, OpenRouter metadata,
 * builtin capability backfill, pre-classified descriptor preservation, and probe headers.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  backfillModelDescriptorFromBuiltin,
  buildModelProbeHeaders,
  classifyModel,
  createMagpieGatewayAdapter,
  extractRawModelsPayload,
  findBuiltinModelMatch,
  getDefaultModelCatalog,
  isChatCapableDiscoveredModel,
  normalizeDiscoveredRawModel,
  parseDiscoveredModelsPayload,
} from '../src/index.js';

describe('@osmat/plugins model-discovery-pipeline', () => {
  it('extracts raw model arrays from data[], models[], and top-level arrays', () => {
    expect(extractRawModelsPayload({ data: [{ id: 'a' }] })).toEqual([{ id: 'a' }]);
    expect(extractRawModelsPayload({ models: [{ name: 'models/b' }] })).toEqual([{ name: 'models/b' }]);
    expect(extractRawModelsPayload(['c'])).toEqual(['c']);
    expect(extractRawModelsPayload({ ok: true })).toBeNull();
    expect(extractRawModelsPayload(null)).toBeNull();
  });

  it('enriches Gemini raw models with google provider and /v1beta/models native endpoint when absent', () => {
    const gemini = normalizeDiscoveredRawModel(
      {
        name: 'models/gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        inputTokenLimit: 1_048_576,
        outputTokenLimit: 65_536,
        thinking: true,
        supportedGenerationMethods: ['generateContent'],
      },
      true,
    );
    expect(gemini).toMatchObject({
      id: 'gemini-2.5-pro',
      display_name: 'Gemini 2.5 Pro',
      owned_by: 'google',
      context_window: 1_048_576,
      max_output_tokens: 65_536,
      reasoning: true,
      native_endpoints: ['/v1beta/models'],
    });

    const nonGemini = normalizeDiscoveredRawModel({ id: 'gpt-5.4' }, false);
    expect(nonGemini?.owned_by).toBeUndefined();
    expect(nonGemini?.native_endpoints).toBeUndefined();
  });

  it('filters non-chat models including embedding, rerank, whisper, moderation, tts-, non-text outputs, and non-generateContent Gemini models', () => {
    expect(isChatCapableDiscoveredModel({ id: 'text-embedding-3-large' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'bge-reranker-v2' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'whisper-1' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'omni-moderation-latest' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'tts-1-hd' })).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'flux-pro',
        architecture: { output_modalities: ['image'] },
      }),
    ).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'aqa',
        supportedGenerationMethods: ['generateAnswer'],
      }),
    ).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'gemini-2.5-pro',
        supportedGenerationMethods: ['generateContent', 'countTokens'],
      }),
    ).toBe(true);
  });

  it('filters speech synthesis models by model name, not by provider or substring', () => {
    const models = parseDiscoveredModelsPayload([
      'openai/tts-1-hd', 'gpt-4o-mini-tts', 'openai/gpt-4o-mini-tts-2025-12-15',
      'openai/gpt-4o-mini', 'tts-provider/chat', 'watts-chat',
    ]);
    expect(models.map(m => m.id)).toEqual(['openai/gpt-4o-mini', 'tts-provider/chat', 'watts-chat']);
  });

  it('classifies partial gateway records even when they already carry a tier', () => {
    const partial = { id: 'cloud-m', displayName: 'Cloud Model', provider: 'cloud', tier: 'workhorse' };
    const [model] = parseDiscoveredModelsPayload({ data: [partial] });
    expect(model).toEqual(parseDiscoveredModelsPayload([partial], { preservePreclassified: false })[0]);
    expect(model?.modalities.input).toContain('text');
    expect(model?.displayName).toBe('Cloud Model');
    expect(model?.provider).toBe('cloud');
  });

  it('backfills unknown capabilities from builtin catalog while preserving explicit upstream values', () => {
    const adapter = createMagpieGatewayAdapter();
    const catalog = getDefaultModelCatalog();
    const matchedOpus = findBuiltinModelMatch(catalog, 'claude-opus-4-6');
    expect(matchedOpus?.id).toBe('anthropic/claude-opus-4-6');
    const builtinOpus = adapter.enrichModelDescriptor!(matchedOpus!, {
      magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
    });

    const rawLive = classifyModel({ id: 'claude-opus-4-6' });
    const filled = backfillModelDescriptorFromBuiltin(rawLive, builtinOpus);
    expect(filled).toMatchObject({
      id: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(filled.modalities.input).toContain('image');
    expect(filled.price).toEqual(builtinOpus.price);
    expect(filled.contextWindowUnknown).toBeUndefined();
    expect(filled.supportedEffortsUnknown).toBeUndefined();

    const customContext = classifyModel({ id: 'gpt-5.4-pro', context_window: 500_000 });
    const builtinGpt = findBuiltinModelMatch(catalog, 'gpt-5.4-pro')!;
    const filledGpt = backfillModelDescriptorFromBuiltin(customContext, builtinGpt);
    expect(filledGpt.contextWindow).toBe(500_000);
    expect(filledGpt.maxOutputTokens).toBe(64_000);
    expect(filledGpt.supportedEfforts).toEqual(['medium', 'high', 'xhigh']);
  });

  it('preserves OpenRouter metadata, filters Gemini non-chat entries, and keeps pre-classified descriptors intact', () => {
    const openRouterModels = parseDiscoveredModelsPayload(
      {
        data: [
          {
            id: 'deepseek/deepseek-r1',
            display_name: 'DeepSeek R1',
            context_length: 163_840,
            top_provider: { max_completion_tokens: 32_768 },
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            supported_parameters: ['reasoning', 'include_reasoning'],
          },
          {
            id: 'black-forest-labs/flux-1.1-pro',
            architecture: { input_modalities: ['text'], output_modalities: ['image'] },
          },
        ],
      },
      { baseUrl: 'https://openrouter.ai/api/v1' },
    );
    expect(openRouterModels).toHaveLength(1);
    expect(openRouterModels[0]).toMatchObject({
      id: 'deepseek/deepseek-r1',
      displayName: 'DeepSeek R1',
      contextWindow: 163_840,
      maxOutputTokens: 32_768,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
    });

    const preclassified: ModelDescriptor = {
      id: 'custom/server-computed',
      displayName: 'Server Computed Model',
      provider: 'custom-hub',
      tier: 'frontier',
      tierScore: 99,
      tierReasons: ['override:pinned-frontier'],
      contextWindow: 256_000,
      maxOutputTokens: 16_384,
      reasoning: true,
      supportedEfforts: ['high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
      preferredWireApi: 'anthropic-messages',
    };
    const preserved = parseDiscoveredModelsPayload({ models: [preclassified] });
    expect(preserved).toEqual([preclassified]);
  });

  it('builds Gemini, CORS-safe non-Gemini relay, and Magpie headers consistently', () => {
    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test\r\n',
        includeMagpieHeaders: true,
      }),
    ).toEqual({
      Accept: 'application/json',
      'x-goog-api-key': 'AIza-test',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://custom-anthropic-relay.example.com/v1',
        apiKey: 'sk-relay-123',
        includeMagpieHeaders: false,
      }),
    ).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer sk-relay-123',
      'x-api-key': 'sk-relay-123',
      'anthropic-version': '2023-06-01',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://magpie.example.com',
        apiKey: 'mp-key-1',
        includeMagpieHeaders: true,
        userAgent: 'osmat/test',
        extraHeaders: { 'X-Magpie-Account': 'acct-1' },
      }),
    ).toEqual({
      Accept: 'application/json',
      'User-Agent': 'osmat/test',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
      'X-Magpie-Account': 'acct-1',
      Authorization: 'Bearer mp-key-1',
      'x-api-key': 'mp-key-1',
      'anthropic-version': '2023-06-01',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://magpie.example.com',
        apiKey: '',
        bearerFallback: 'magpie-osmat',
        includeMagpieHeaders: true,
      }),
    ).toEqual({
      Accept: 'application/json',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
      Authorization: 'Bearer magpie-osmat',
    });
  });

  it('classifies minimal OpenAI-compatible flagship /v1/models payloads as frontier after builtin backfill', () => {
    const models = parseDiscoveredModelsPayload({
      data: [{ id: 'anthropic/claude-opus-4-6' }, { id: 'openai/gpt-5.4-pro' }],
    });
    expect(models).toHaveLength(2);
    for (const model of models) {
      expect(model.tier).toBe('frontier');
      expect(model.tierScore).toBe(96);
      expect(model.reasoning).toBe(true);
      expect(model.supportedEfforts).toContain('xhigh');
      expect(model.tierReasons).not.toContain('reasoning:absent');
      expect(model.tierReasons).toContain('reasoning:xhigh-effort');
      expect(model.preferredWireApi).toBe('openai-completions');
    }
  });

  it('recomputes frontier tier in direct backfillModelDescriptorFromBuiltin while preserving wireApi, explicit overrides, tier pins, and price metadata', () => {
    const adapter = createMagpieGatewayAdapter();
    const catalog = getDefaultModelCatalog();
    const builtinOpus = findBuiltinModelMatch(catalog, 'anthropic/claude-opus-4-6')!;
    const builtinGpt = findBuiltinModelMatch(catalog, 'openai/gpt-5.4-pro')!;

    // 1. Sparse live descriptor recomputes to frontier while preserving live preferredWireApi
    const sparseLive = classifyModel({ id: 'anthropic/claude-opus-4-6' });
    expect(sparseLive.tier).toBe('workhorse');
    expect(sparseLive.tierScore).toBe(64);
    const backfilledOpus = backfillModelDescriptorFromBuiltin(sparseLive, builtinOpus);
    expect(backfilledOpus.tier).toBe('frontier');
    expect(backfilledOpus.tierScore).toBe(96);
    expect(backfilledOpus.preferredWireApi).toBe('openai-completions');
    expect(backfilledOpus.tierReasons).not.toContain('reasoning:absent');

    // 2. Explicit upstream overrides (reasoning: false, custom context_window) are preserved
    const disabledReasoning = classifyModel({
      id: 'anthropic/claude-opus-4-6',
      reasoning: false,
      context_window: 500_000,
    });
    const backfilledDisabled = backfillModelDescriptorFromBuiltin(disabledReasoning, builtinOpus);
    expect(backfilledDisabled.reasoning).toBe(false);
    expect(backfilledDisabled.supportedEfforts).toEqual([]);
    expect(backfilledDisabled.contextWindow).toBe(500_000);
    expect(backfilledDisabled.maxOutputTokens).toBe(64_000);
    expect(backfilledDisabled.tier).toBe('workhorse');
    expect(backfilledDisabled.tierScore).toBe(74);
    expect(backfilledDisabled.tierReasons).toContain('reasoning:absent');

    // 3. Pinned override:pinned-* tier override is preserved across backfill recomputation
    const pinnedLive = classifyModel({ id: 'openai/gpt-5.4-pro' }, 'workhorse');
    const backfilledPinned = backfillModelDescriptorFromBuiltin(pinnedLive, builtinGpt);
    expect(backfilledPinned.tier).toBe('workhorse');
    expect(backfilledPinned.tierScore).toBe(96);
    expect(backfilledPinned.tierReasons).toContain('override:pinned-workhorse');
    expect(backfilledPinned.tierReasons).not.toContain('reasoning:absent');

    // 4. Existing price metadata and price:* score delta are preserved on direct backfill
    const pricedRaw = {
      id: 'anthropic/claude-opus-4-6',
      magpie_price: { input: 0.05, output: 0.2 },
    };
    const pricedLive = adapter.enrichModelDescriptor!(classifyModel(pricedRaw), pricedRaw);
    expect(pricedLive.tierReasons).toContain('price:ultra-cheap-or-local');
    const backfilledPriced = backfillModelDescriptorFromBuiltin(pricedLive, builtinOpus);
    expect(backfilledPriced.price).toEqual({ input: 0.05, output: 0.2 });
    expect(backfilledPriced.tier).toBe('frontier');
    expect(backfilledPriced.tierScore).toBe(86);
    expect(backfilledPriced.tierReasons).toContain('price:ultra-cheap-or-local');
    expect(backfilledPriced.tierReasons).not.toContain('reasoning:absent');
  });

  it('composes Magpie gatewayAdapter price enrichment cleanly with backfilled frontier scores', () => {
    const adapter = createMagpieGatewayAdapter();
    const models = parseDiscoveredModelsPayload(
      {
        data: [
          {
            id: 'anthropic/claude-opus-4-6',
            magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
          },
          {
            id: 'openai/gpt-5.4-pro',
            magpie_price: { input: 0.05, output: 0.2 },
          },
        ],
      },
      {
        gatewayAdapter: adapter,
        tierOverrides: { 'openai/gpt-5.4-pro': 'workhorse' },
      },
    );
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: 'anthropic/claude-opus-4-6',
      tier: 'frontier',
      tierScore: 100,
      reasoning: true,
      price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    });
    expect(models[0]!.tierReasons).toContain('price:frontier-premium');
    expect(models[0]!.tierReasons).not.toContain('reasoning:absent');

    expect(models[1]).toMatchObject({
      id: 'openai/gpt-5.4-pro',
      tier: 'workhorse',
      tierScore: 86,
      reasoning: true,
      price: { input: 0.05, output: 0.2 },
    });
    expect(models[1]!.tierReasons).toContain('override:pinned-workhorse');
    expect(models[1]!.tierReasons).toContain('price:ultra-cheap-or-local');
    expect(models[1]!.tierReasons).not.toContain('reasoning:absent');
  });

  it('classifies native Anthropic endpoint models (builtin and non-builtin) as anthropic-messages while respecting explicit upstream fields', () => {
    const anthropicRaw = normalizeDiscoveredRawModel(
      { id: 'claude-sonnet-5-20260601', display_name: 'Claude Sonnet 5' },
      false,
      true,
    );
    expect(anthropicRaw).toMatchObject({
      id: 'claude-sonnet-5-20260601',
      owned_by: 'anthropic',
      native_endpoints: ['/v1/messages'],
    });

    const models = parseDiscoveredModelsPayload(
      {
        data: [
          { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
          { id: 'claude-sonnet-5-preview', display_name: 'Claude Sonnet 5 Preview' },
        ],
      },
      { baseUrl: 'https://api.anthropic.com/v1' },
    );
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: 'claude-opus-4-6',
      provider: 'anthropic',
      preferredWireApi: 'anthropic-messages',
      reasoning: true,
    });
    expect(models[1]).toMatchObject({
      id: 'claude-sonnet-5-preview',
      provider: 'anthropic',
      preferredWireApi: 'anthropic-messages',
    });

    // OpenAI-compatible path on Anthropic host must stay openai-completions
    const compatModels = parseDiscoveredModelsPayload(
      { data: [{ id: 'claude-opus-4-6' }] },
      { baseUrl: 'https://api.anthropic.com/v1/openai' },
    );
    expect(compatModels[0]?.preferredWireApi).toBe('openai-completions');
  });

  it('clears reasoningUnknown and supportedEffortsUnknown when backfilling known non-reasoning builtins', () => {
    const catalog = getDefaultModelCatalog();
    const builtinLocal = findBuiltinModelMatch(catalog, 'local/qwen3-8b-termux')!;
    expect(builtinLocal.reasoning).toBe(false);

    const sparseLocal = classifyModel({ id: 'local/qwen3-8b-termux' });
    expect(sparseLocal.reasoningUnknown).toBe(true);
    expect(sparseLocal.supportedEffortsUnknown).toBe(true);

    const backfilled = backfillModelDescriptorFromBuiltin(sparseLocal, builtinLocal);
    expect(backfilled.reasoning).toBe(false);
    expect(backfilled.supportedEfforts).toEqual([]);
    expect(backfilled.reasoningUnknown).toBeUndefined();
    expect(backfilled.supportedEffortsUnknown).toBeUndefined();
  });
});
