/**
 * Isomorphic Model Discovery Pipeline (`model-discovery-pipeline.ts`).
 * Pure browser- and server-safe helpers for probe headers, raw payload extraction,
 * Gemini-aware normalization, non-chat model filtering, and builtin catalog backfill.
 * Zero `node:*` imports and zero DOM globals.
 * Author: Tanner
 */
import type {
  GatewayModelAdapter,
  ModelCapabilityTier,
  ModelDescriptor,
  WireProtocol,
} from '@osmat/protocol';
import {
  classifyModel,
  getDefaultModelCatalog,
  normalizeRawModel,
  resolveTierFromScore,
  type RawModelMetadata,
} from './model-catalog.js';
import { isAnthropicEndpointBase, isGeminiEndpointBase } from './wire-protocol-helpers.js';

export interface BuildModelProbeHeadersOptions {
  baseUrl: string;
  apiKey?: string;
  bearerFallback?: string;
  includeMagpieHeaders?: boolean;
  gatewayAdapter?: GatewayModelAdapter;
  userAgent?: string;
  extraHeaders?: Record<string, string>;
}

export interface ParseDiscoveredModelsOptions {
  baseUrl?: string;
  isGeminiEndpoint?: boolean;
  isAnthropicEndpoint?: boolean;
  tierOverrides?: Record<string, ModelCapabilityTier>;
  builtinCatalog?: readonly ModelDescriptor[];
  gatewayAdapter?: GatewayModelAdapter;
  preservePreclassified?: boolean;
}

export function extractRawModelsPayload(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return null;
}

export function normalizeDiscoveredRawModel(
  item: unknown,
  isGeminiEndpoint = false,
  isAnthropicEndpoint = false,
): RawModelMetadata | null {
  const normalized = normalizeRawModel(item);
  if (!normalized) return null;
  if (isGeminiEndpoint) {
    return {
      ...normalized,
      ...(normalized.owned_by ? {} : { owned_by: 'google' }),
      ...(!normalized.native_endpoints && !normalized.endpoints ? { native_endpoints: ['/v1beta/models'] } : {}),
    };
  }
  if (isAnthropicEndpoint) {
    return {
      ...normalized,
      ...(normalized.owned_by ? {} : { owned_by: 'anthropic' }),
      ...(!normalized.native_endpoints && !normalized.endpoints ? { native_endpoints: ['/v1/messages'] } : {}),
    };
  }
  return normalized;
}

export function isChatCapableDiscoveredModel(item: unknown): item is RawModelMetadata {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  const lower = candidate.id.toLowerCase();
  if (
    lower.includes('embedding') ||
    lower.includes('rerank') ||
    lower.includes('whisper') ||
    lower.includes('moderation') ||
    /(^|[-_])tts([-_]|$)/.test(lower.slice(lower.lastIndexOf('/') + 1))
  ) {
    return false;
  }
  const genMethods = candidate.supportedGenerationMethods;
  if (
    Array.isArray(genMethods) &&
    genMethods.length > 0 &&
    !genMethods.some((m) => typeof m === 'string' && /generateContent/i.test(m))
  ) {
    return false;
  }
  const outMods =
    (candidate.modalities as { output?: unknown } | undefined)?.output ??
    (candidate.architecture as { output_modalities?: unknown } | undefined)?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) return false;
  return true;
}

function stripProviderPrefix(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

export function findBuiltinModelMatch(
  catalog: readonly ModelDescriptor[],
  modelId: string,
): ModelDescriptor | undefined {
  const exact = catalog.find((m) => m.id === modelId);
  if (exact) return exact;
  const bareTarget = stripProviderPrefix(modelId).trim().toLowerCase();
  if (!bareTarget) return undefined;
  return catalog.find((m) => stripProviderPrefix(m.id).toLowerCase() === bareTarget);
}

const PRICE_REASON_DELTAS: Readonly<Record<string, number>> = {
  'price:frontier-premium': 12,
  'price:workhorse-band': 3,
  'price:ultra-cheap-or-local': -10,
};

const WIRE_API_NATIVE_ENDPOINT: Readonly<Record<WireProtocol, string>> = {
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
  'gemini-generate-content': '/v1beta/models',
  'openai-completions': '/v1/chat/completions',
};

function extractPinnedTierOverride(live: ModelDescriptor): ModelCapabilityTier | undefined {
  const pinned = live.tierReasons.find((r) => r.startsWith('override:pinned-'));
  if (!pinned) return undefined;
  const tier = pinned.slice('override:pinned-'.length);
  return tier === 'frontier' || tier === 'workhorse' || tier === 'fast_weak' ? tier : live.tier;
}

export function backfillModelDescriptorFromBuiltin(
  live: ModelDescriptor,
  builtin: ModelDescriptor,
): ModelDescriptor {
  const needsModalities = Boolean(live.modalitiesUnknown);
  const clearsReasoningUnknown = Boolean(live.reasoningUnknown) && !builtin.reasoningUnknown;
  const needsReasoning = clearsReasoningUnknown && builtin.reasoning;
  const effectiveReasoning = live.reasoning || needsReasoning;
  const needsEfforts =
    Boolean(live.supportedEffortsUnknown) && effectiveReasoning && builtin.supportedEfforts.length > 0;
  const clearsEffortsUnknown =
    needsEfforts || (Boolean(live.supportedEffortsUnknown) && !effectiveReasoning && !builtin.reasoning);
  const needsContext = Boolean(live.contextWindowUnknown);
  const needsMaxOut = Boolean(live.maxOutputTokensUnknown);
  const needsDisplayName = live.displayName === live.id && builtin.displayName !== builtin.id;
  const needsPrice = live.price === undefined && builtin.price !== undefined;

  if (
    !needsModalities &&
    !needsEfforts &&
    !needsReasoning &&
    !clearsReasoningUnknown &&
    !clearsEffortsUnknown &&
    !needsContext &&
    !needsMaxOut &&
    !needsDisplayName &&
    !needsPrice
  ) {
    return live;
  }

  const merged: ModelDescriptor = {
    ...live,
    ...(needsDisplayName ? { displayName: builtin.displayName } : {}),
    ...(needsContext ? { contextWindow: builtin.contextWindow } : {}),
    ...(needsMaxOut ? { maxOutputTokens: builtin.maxOutputTokens } : {}),
    ...(needsReasoning ? { reasoning: true } : {}),
    ...(needsEfforts ? { supportedEfforts: [...builtin.supportedEfforts] } : {}),
    ...(needsModalities
      ? { modalities: { input: [...builtin.modalities.input], output: [...builtin.modalities.output] } }
      : {}),
    ...(needsPrice && builtin.price ? { price: { ...builtin.price } } : {}),
    preferredWireApi: live.preferredWireApi,
  };
  if (needsModalities) delete merged.modalitiesUnknown;
  if (needsContext) delete merged.contextWindowUnknown;
  if (needsMaxOut) delete merged.maxOutputTokensUnknown;
  if (clearsReasoningUnknown) delete merged.reasoningUnknown;
  if (clearsEffortsUnknown) delete merged.supportedEffortsUnknown;

  if (needsDisplayName || needsReasoning || needsEfforts || needsContext || needsMaxOut) {
    const pinnedOverride = extractPinnedTierOverride(live);
    const recomputed = classifyModel(
      {
        id: merged.id,
        display_name: merged.displayName,
        owned_by: merged.provider,
        reasoning: merged.reasoning,
        supportedEfforts: merged.supportedEfforts,
        context_window: merged.contextWindow,
        max_output_tokens: merged.maxOutputTokens,
        native_endpoints: [WIRE_API_NATIVE_ENDPOINT[merged.preferredWireApi] ?? '/v1/chat/completions'],
      },
      pinnedOverride,
    );
    let score = recomputed.tierScore;
    const reasons = [...recomputed.tierReasons];
    for (const reason of live.tierReasons) {
      if (reason.startsWith('price:')) {
        const delta = PRICE_REASON_DELTAS[reason];
        if (delta !== undefined) score += delta;
        reasons.push(reason);
      }
    }
    const clampedScore = Math.max(0, Math.min(100, score));
    merged.tierScore = clampedScore;
    merged.tier = resolveTierFromScore(clampedScore, pinnedOverride);
    merged.tierReasons = reasons;
  }

  return merged;
}

function isPreclassifiedModelDescriptor(item: unknown): item is ModelDescriptor {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const rec = item as Partial<ModelDescriptor>;
  return (
    typeof rec.id === 'string' &&
    rec.id.trim().length > 0 &&
    typeof rec.tier === 'string' &&
    typeof rec.displayName === 'string' &&
    typeof rec.provider === 'string' &&
    Number.isFinite(rec.tierScore) &&
    Array.isArray(rec.tierReasons) &&
    Number.isFinite(rec.contextWindow) &&
    Number.isFinite(rec.maxOutputTokens) &&
    typeof rec.reasoning === 'boolean' &&
    Array.isArray(rec.supportedEfforts) &&
    Array.isArray(rec.modalities?.input) &&
    Array.isArray(rec.modalities?.output) &&
    typeof rec.preferredWireApi === 'string'
  );
}

export function parseDiscoveredModelsPayload(
  payload: unknown,
  options?: ParseDiscoveredModelsOptions,
): ModelDescriptor[] {
  const rawList = extractRawModelsPayload(payload);
  if (!rawList) return [];
  const isGemini = options?.isGeminiEndpoint ?? (options?.baseUrl ? isGeminiEndpointBase(options.baseUrl) : false);
  const isAnthropic =
    options?.isAnthropicEndpoint ?? (options?.baseUrl ? isAnthropicEndpointBase(options.baseUrl) : false);
  const preservePreclassified = options?.preservePreclassified !== false;
  let builtinCatalog = options?.builtinCatalog;

  const out: ModelDescriptor[] = [];
  for (const item of rawList) {
    if (preservePreclassified && isPreclassifiedModelDescriptor(item)) {
      if (isChatCapableDiscoveredModel(item)) {
        out.push(item);
      }
      continue;
    }
    const normalized = normalizeDiscoveredRawModel(item, isGemini, isAnthropic);
    if (!normalized || !isChatCapableDiscoveredModel(normalized)) continue;
    const classified = classifyModel(normalized, options?.tierOverrides?.[normalized.id]);
    if (!builtinCatalog) {
      builtinCatalog = getDefaultModelCatalog(options?.tierOverrides);
    }
    const builtin = findBuiltinModelMatch(builtinCatalog, classified.id);
    const backfilled = builtin ? backfillModelDescriptorFromBuiltin(classified, builtin) : classified;
    const enriched =
      options?.gatewayAdapter?.enrichModelDescriptor?.(
        backfilled,
        normalized as unknown as Record<string, unknown>,
      ) ?? backfilled;
    out.push(enriched);
  }
  return out;
}

export function buildModelProbeHeaders(
  options: BuildModelProbeHeadersOptions,
): Record<string, string> {
  const isGemini = isGeminiEndpointBase(options.baseUrl);
  const explicitKey = (options.apiKey ?? '').replace(/[\r\n]+/g, '').trim();
  const bearerKey = explicitKey || (options.bearerFallback ?? '').replace(/[\r\n]+/g, '').trim();
  const adapterHeaders = options.gatewayAdapter?.buildRequestHeaders?.({
    endpointBase: options.baseUrl,
    purpose: 'discovery',
    isGeminiNative: isGemini,
  });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
    ...(!isGemini && options.includeMagpieHeaders
      ? { 'X-Magpie-Prices': '1', 'X-Magpie-Drawers': '1' }
      : {}),
    ...(adapterHeaders ?? {}),
    ...(options.extraHeaders ?? {}),
  };
  if (isGemini) {
    if (explicitKey) {
      headers['x-goog-api-key'] = explicitKey;
    }
  } else {
    if (bearerKey) {
      headers.Authorization = `Bearer ${bearerKey}`;
    }
    if (explicitKey) {
      headers['x-api-key'] = explicitKey;
      headers['anthropic-version'] = '2023-06-01';
    }
  }
  return headers;
}
