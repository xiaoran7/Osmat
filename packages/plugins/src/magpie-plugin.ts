import { REASONING_EFFORTS, readReasoningEfforts } from '@osmat/protocol';
import type {
  MagpieRouteHop,
  MagpieRouteTelemetry,
  ModelCapabilityTier,
  ModelDescriptor,
  ModelPricePerMillion,
  OsmatPluginManifest,
  WireProtocol,
} from '@osmat/protocol';

export interface RawMagpieModel {
  id: string;
  display_name?: string;
  owned_by?: string;
  reasoning?: boolean;
  thinking?: boolean;
  supported_reasoning_levels?: Array<string | { effort: string }>;
  supportedReasoningEfforts?: Array<string | { reasoningEffort: string }>;
  supportedEfforts?: string[];
  supported_parameters?: string[];
  context_window?: number;
  context_length?: number;
  max_model_len?: number;
  inputTokenLimit?: number;
  max_output_tokens?: number;
  max_completion_tokens?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
  native_endpoints?: string[];
  endpoints?: string[];
  modalities?: { input?: string[]; output?: string[] };
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
  };
  service_tiers?: string[];
  web_search?: boolean;
  tool_call?: boolean;
  magpie_label?: string;
  magpie_cards?: unknown[];
  magpie_price?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
}

const VALID_INPUT_MODALITIES = new Set<'text' | 'image' | 'pdf' | 'audio'>(['text', 'image', 'pdf', 'audio']);
const VALID_OUTPUT_MODALITIES = new Set<'text' | 'image'>(['text', 'image']);

const FAST_WEAK_TOKENS = new Set([
  'flash', 'mini', 'lite', 'haiku', 'fast', 'nano',
  '8b', '7b', '4b', '3b', 'termux', 'edge',
]);

const WORKHORSE_FAMILIES = ['sonnet', 'deepseek', 'gpt-4.1', 'gemini-2.5', 'qwen-max', 'glm-5'];

function tokenizeSlug(value: string): string[] {
  return value.toLowerCase().split(/[/\-_.:@\s]+/).filter(Boolean);
}

function firstPositiveFinite(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

export function normalizeRawMagpieModel(item: unknown): RawMagpieModel | null {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id } : null;
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const candidate = item as Record<string, unknown>;
  const rawId =
    typeof candidate.id === 'string' && candidate.id.trim()
      ? candidate.id.trim()
      : typeof candidate.model === 'string' && candidate.model.trim()
        ? candidate.model.trim()
        : typeof candidate.name === 'string' && candidate.name.trim()
          ? candidate.name.trim().replace(/^models\//i, '')
          : '';
  if (!rawId) return null;
  return {
    ...(candidate as unknown as RawMagpieModel),
    id: rawId,
    ...(candidate.display_name === undefined && typeof candidate.displayName === 'string'
      ? { display_name: candidate.displayName }
      : {}),
    ...(candidate.owned_by === undefined && typeof candidate.provider === 'string'
      ? { owned_by: candidate.provider }
      : {}),
    ...(candidate.context_window === undefined && typeof candidate.inputTokenLimit === 'number'
      ? { context_window: candidate.inputTokenLimit }
      : {}),
    ...(candidate.max_output_tokens === undefined && typeof candidate.outputTokenLimit === 'number'
      ? { max_output_tokens: candidate.outputTokenLimit }
      : {}),
    ...(candidate.reasoning === undefined && typeof candidate.thinking === 'boolean'
      ? { reasoning: candidate.thinking }
      : {}),
  };
}

function resolveWireProtocol(
  endpoints: string[] | undefined,
  provider: string,
  lowerId: string,
  hasNativeGeminiMetadata = false,
): WireProtocol {
  const lowerProvider = provider.toLowerCase();
  const isGoogleGemini = lowerProvider === 'google' || lowerProvider === 'gemini' || lowerId.includes('gemini');
  if (endpoints && endpoints.length > 0) {
    if (endpoints.some((ep) => ep.includes('/v1/messages'))) return 'anthropic-messages';
    if (endpoints.some((ep) => ep.includes('/v1/responses'))) return 'openai-responses';
    if (isGoogleGemini && endpoints.some((ep) => ep.includes('/v1beta'))) return 'gemini-generate-content';
    if (endpoints.some((ep) => ep.includes('/v1/chat/completions'))) return 'openai-completions';
    if (endpoints.some((ep) => ep.includes('/v1beta'))) return 'gemini-generate-content';
    return 'openai-completions';
  }
  return hasNativeGeminiMetadata ? 'gemini-generate-content' : 'openai-completions';
}

function normalizePrice(rawPrice: RawMagpieModel['magpie_price']): ModelPricePerMillion | undefined {
  if (!rawPrice) return undefined;
  const input = typeof rawPrice.input === 'number' && Number.isFinite(rawPrice.input) ? rawPrice.input : undefined;
  const output = typeof rawPrice.output === 'number' && Number.isFinite(rawPrice.output) ? rawPrice.output : undefined;
  const cacheRead =
    typeof rawPrice.cache_read === 'number' && Number.isFinite(rawPrice.cache_read) ? rawPrice.cache_read : undefined;
  const cacheWrite =
    typeof rawPrice.cache_write === 'number' && Number.isFinite(rawPrice.cache_write) ? rawPrice.cache_write : undefined;
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/**
 * 5-signal deterministic Frontier / Workhorse / Fast-Weak model classifier
 * built for Magpie `/v1/models` metadata without mutating host state.
 */
export function classifyMagpieModel(
  raw: RawMagpieModel,
  overrideTier?: ModelCapabilityTier,
): ModelDescriptor {
  const lowerId = raw.id.toLowerCase();
  const idTokens = tokenizeSlug(lowerId);
  const slugSource = `${raw.id} ${raw.display_name ?? ''}`.toLowerCase();
  const tokens = tokenizeSlug(slugSource);
  const isVirtualGroup = lowerId.startsWith('group/');
  const provider =
    raw.owned_by?.trim() ||
    (raw.id.includes('/') ? (raw.id.split('/')[0] ?? 'unknown') : 'unknown');

  let score = 50;
  const reasons: string[] = [];

  // Signal 1: Slug & virtual group tokens
  const matchedWeak = idTokens.filter((t) => FAST_WEAK_TOKENS.has(t));
  const hasStrongFamily =
    tokens.includes('opus') ||
    tokens.includes('pro') ||
    tokens.includes('deep') ||
    lowerId.includes('sonnet-5') ||
    lowerId.includes('gpt-5') ||
    lowerId.includes('gemini-4');
  const hasWorkhorseFamily = WORKHORSE_FAMILIES.some((fam) => lowerId.includes(fam));

  if (hasStrongFamily && matchedWeak.length === 0) {
    score += 22;
    reasons.push('slug:frontier-signature');
  } else if (hasWorkhorseFamily && matchedWeak.length > 0) {
    score -= 8;
    reasons.push(`slug:hybrid-workhorse-fast(${matchedWeak.join(',')})`);
  } else if (matchedWeak.length > 0) {
    score -= 18;
    reasons.push(`slug:fast-weak-tokens(${matchedWeak.join(',')})`);
  } else if (hasWorkhorseFamily) {
    score += 4;
    reasons.push('slug:workhorse-family');
  }

  if (isVirtualGroup) {
    score -= 6;
    reasons.push('slug:virtual-failover-group');
  }

  // Signal 2: Reasoning capability & effort ceiling
  const declared = readReasoningEfforts(raw)?.map(level => level.toLowerCase());
  const supportedParams = Array.isArray(raw.supported_parameters)
    ? new Set(raw.supported_parameters.filter((p): p is string => typeof p === 'string').map((p) => p.trim().toLowerCase()))
    : null;
  const hasReasoningEffortParam = Boolean(
    supportedParams?.has('reasoning') || supportedParams?.has('reasoning_effort'),
  );
  const hasIncludeReasoningParam = Boolean(supportedParams?.has('include_reasoning'));
  const supportedEfforts =
    declared !== undefined
      ? REASONING_EFFORTS.filter((level) => declared.includes(level))
      : hasReasoningEffortParam
        ? (['low', 'medium', 'high'] as const).slice()
        : [];
  const rawReasoning =
    typeof raw.reasoning === 'boolean'
      ? raw.reasoning
      : typeof raw.thinking === 'boolean'
        ? raw.thinking
        : undefined;
  const reasoning = Boolean(
    rawReasoning || hasReasoningEffortParam || hasIncludeReasoningParam || supportedEfforts.some((effort) => effort !== 'none'),
  );
  const reasoningUnknown =
    rawReasoning === undefined &&
    supportedParams === null &&
    !supportedEfforts.some((effort) => effort !== 'none');
  const supportedEffortsUnknown =
    declared === undefined &&
    supportedParams === null &&
    rawReasoning !== false;
  if (supportedEfforts.includes('xhigh')) {
    score += 14;
    reasons.push('reasoning:xhigh-effort');
  } else if (supportedEfforts.includes('high')) {
    score += 6;
    reasons.push('reasoning:high-effort');
  } else if (reasoning) {
    score += 3;
    reasons.push('reasoning:standard');
  } else {
    score -= 8;
    reasons.push('reasoning:absent');
  }

  // Signal 3: Magpie token pricing signal (USD / 1M tokens)
  const price = normalizePrice(raw.magpie_price);
  if (price) {
    if (price.output >= 20 || price.input >= 5) {
      score += 12;
      reasons.push('price:frontier-premium');
    } else if (price.output >= 1.2 || price.input >= 0.3) {
      score += 3;
      reasons.push('price:workhorse-band');
    } else {
      score -= 10;
      reasons.push('price:ultra-cheap-or-local');
    }
  }

  // Signal 4: Context window & max output token capacity
  const declaredContextWindow = firstPositiveFinite(
    raw.context_window,
    raw.context_length,
    raw.max_model_len,
    raw.inputTokenLimit,
    raw.top_provider?.context_length,
  );
  const contextWindowUnknown = declaredContextWindow === undefined;
  const contextWindow = declaredContextWindow ?? 128_000;
  const declaredMaxOutputTokens = firstPositiveFinite(
    raw.max_output_tokens,
    raw.outputTokenLimit,
    raw.top_provider?.max_completion_tokens,
    raw.max_completion_tokens,
  );
  const maxOutputTokensUnknown = declaredMaxOutputTokens === undefined;
  const maxOutputTokens = declaredMaxOutputTokens ?? 8_192;
  if (contextWindow >= 300_000 && maxOutputTokens >= 32_000) {
    score += 10;
    reasons.push(`capacity:large-context(${Math.round(contextWindow / 1000)}k)`);
  } else if (contextWindow >= 128_000 && maxOutputTokens >= 16_000) {
    score += 3;
    reasons.push(`capacity:standard-context(${Math.round(contextWindow / 1000)}k)`);
  } else if (contextWindow <= 64_000 || maxOutputTokens <= 4_096) {
    score -= 10;
    reasons.push(`capacity:compact-context(${Math.round(contextWindow / 1000)}k)`);
  }

  // Signal 5: Native wire protocol endpoint fidelity
  const rawEndpoints = raw.native_endpoints ?? raw.endpoints;
  const hasNativeGeminiMetadata = Boolean(
    (Array.isArray(raw.supportedGenerationMethods) &&
      raw.supportedGenerationMethods.some((m) => typeof m === 'string' && /generateContent/i.test(m))) ||
      typeof raw.inputTokenLimit === 'number' ||
      typeof raw.outputTokenLimit === 'number' ||
      typeof raw.thinking === 'boolean',
  );
  const preferredWireApi = resolveWireProtocol(rawEndpoints, provider, lowerId, hasNativeGeminiMetadata);
  if (
    preferredWireApi === 'anthropic-messages' ||
    preferredWireApi === 'openai-responses' ||
    preferredWireApi === 'gemini-generate-content'
  ) {
    score += 2;
    reasons.push(`wire:${preferredWireApi}`);
  } else {
    reasons.push('wire:openai-completions');
  }

  const clampedScore = Math.max(0, Math.min(100, score));
  let computedTier: ModelCapabilityTier = 'workhorse';
  if (clampedScore >= 75) {
    computedTier = 'frontier';
  } else if (clampedScore < 42) {
    computedTier = 'fast_weak';
  }

  const finalTier = overrideTier ?? computedTier;
  if (overrideTier) {
    reasons.push(`override:pinned-${overrideTier}`);
  }

  const declaredInputs =
    Array.isArray(raw.modalities?.input) && raw.modalities.input.length > 0
      ? raw.modalities.input
      : Array.isArray(raw.architecture?.input_modalities) && raw.architecture.input_modalities.length > 0
        ? raw.architecture.input_modalities
        : undefined;
  const modalitiesUnknown = declaredInputs === undefined;
  const inputModalities = (declaredInputs ?? ['text'])
    .map((m) => (typeof m === 'string' ? m.trim().toLowerCase() : ''))
    .filter((m): m is 'text' | 'image' | 'pdf' | 'audio' =>
      VALID_INPUT_MODALITIES.has(m as 'text' | 'image' | 'pdf' | 'audio'),
    );
  const declaredOutputs =
    Array.isArray(raw.modalities?.output) && raw.modalities.output.length > 0
      ? raw.modalities.output
      : Array.isArray(raw.architecture?.output_modalities) && raw.architecture.output_modalities.length > 0
        ? raw.architecture.output_modalities
        : undefined;
  const outputModalities = (declaredOutputs ?? ['text'])
    .map((m) => (typeof m === 'string' ? m.trim().toLowerCase() : ''))
    .filter((m): m is 'text' | 'image' =>
      VALID_OUTPUT_MODALITIES.has(m as 'text' | 'image'),
    );

  return {
    id: raw.id,
    displayName: raw.display_name ?? raw.id,
    provider,
    tier: finalTier,
    tierScore: clampedScore,
    tierReasons: reasons,
    contextWindow,
    maxOutputTokens,
    reasoning,
    supportedEfforts,
    modalities: {
      input: inputModalities.length > 0 ? inputModalities : ['text'],
      output: outputModalities.length > 0 ? outputModalities : ['text'],
    },
    ...(modalitiesUnknown ? { modalitiesUnknown: true } : {}),
    ...(contextWindowUnknown ? { contextWindowUnknown: true } : {}),
    ...(maxOutputTokensUnknown ? { maxOutputTokensUnknown: true } : {}),
    ...(reasoningUnknown ? { reasoningUnknown: true } : {}),
    ...(supportedEffortsUnknown ? { supportedEffortsUnknown: true } : {}),
    preferredWireApi,
    ...(isVirtualGroup ? { isVirtualGroup: true } : {}),
    ...(price ? { price } : {}),
  };
}

const BUILTIN_RAW_MODELS: RawMagpieModel[] = [
  {
    id: 'anthropic/claude-opus-4-6',
    display_name: 'Claude Opus 4.6',
    owned_by: 'anthropic',
    reasoning: true,
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
    context_window: 1_000_000,
    max_output_tokens: 64_000,
    native_endpoints: ['/v1/messages', '/v1/chat/completions'],
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  },
  {
    id: 'openai/gpt-5.4-pro',
    display_name: 'GPT-5.4 Pro',
    owned_by: 'openai',
    reasoning: true,
    supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
    context_window: 400_000,
    max_output_tokens: 64_000,
    native_endpoints: ['/v1/responses', '/v1/chat/completions'],
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    magpie_price: { input: 10, output: 40, cache_read: 2.5 },
  },
  {
    id: 'anthropic/claude-sonnet-4-6',
    display_name: 'Claude Sonnet 4.6',
    owned_by: 'anthropic',
    reasoning: true,
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
    context_window: 200_000,
    max_output_tokens: 32_000,
    native_endpoints: ['/v1/messages', '/v1/chat/completions'],
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    magpie_price: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  },
  {
    id: 'workbuddy/deepseek-v4.1-flash',
    display_name: 'DeepSeek V4.1 Flash (Text-Only)',
    owned_by: 'workbuddy',
    reasoning: true,
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
    context_window: 128_000,
    max_output_tokens: 32_000,
    native_endpoints: ['/v1/chat/completions'],
    modalities: { input: ['text'], output: ['text'] },
    magpie_price: { input: 0.35, output: 1.4, cache_read: 0.07 },
  },
  {
    id: 'group/fast-flash',
    display_name: 'Magpie Virtual Group · Fast Flash',
    owned_by: 'magpie-group',
    reasoning: false,
    supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }],
    context_window: 64_000,
    max_output_tokens: 8_192,
    native_endpoints: ['/v1/chat/completions'],
    modalities: { input: ['text'], output: ['text'] },
    magpie_price: { input: 0.08, output: 0.3, cache_read: 0.02 },
  },
  {
    id: 'local/qwen3-8b-termux',
    display_name: 'Qwen3 8B (Termux On-Device)',
    owned_by: 'termux-local',
    reasoning: false,
    supported_reasoning_levels: [{ effort: 'none' }],
    context_window: 32_000,
    max_output_tokens: 4_096,
    native_endpoints: ['/v1/chat/completions'],
    modalities: { input: ['text'], output: ['text'] },
    magpie_price: { input: 0, output: 0 },
  },
];

let CACHED_BASE_MODEL_CATALOG: readonly ModelDescriptor[] | null = null;

function getBaseModelCatalogReadOnly(): readonly ModelDescriptor[] {
  if (!CACHED_BASE_MODEL_CATALOG) {
    CACHED_BASE_MODEL_CATALOG = BUILTIN_RAW_MODELS.map((raw) => classifyMagpieModel(raw));
  }
  return CACHED_BASE_MODEL_CATALOG;
}

function cloneModelDescriptor(m: ModelDescriptor): ModelDescriptor {
  return {
    ...m,
    tierReasons: [...m.tierReasons],
    supportedEfforts: [...m.supportedEfforts],
    modalities: { input: [...m.modalities.input], output: [...m.modalities.output] },
    ...(m.price ? { price: { ...m.price } } : {}),
  };
}

export function getBuiltinModelCatalog(
  tierOverrides?: Record<string, ModelCapabilityTier>,
): ModelDescriptor[] {
  const base = getBaseModelCatalogReadOnly();
  const hasOverrides = tierOverrides !== undefined && Object.keys(tierOverrides).length > 0;
  if (!hasOverrides) {
    return base.map(cloneModelDescriptor);
  }
  return BUILTIN_RAW_MODELS.map((raw, i) => {
    const override = tierOverrides[raw.id];
    return override === undefined ? cloneModelDescriptor(base[i]!) : classifyMagpieModel(raw, override);
  });
}

export function simulateMagpieRoute(
  sessionId: string,
  model: ModelDescriptor,
): MagpieRouteTelemetry {
  const cleanSession = sessionId.trim() || 'osmat_anon_session';
  const cacheAffinityHit = sessionId.trim().length > 0;
  const needsVisionRelay = !model.modalities.input.includes('image');
  const mountedMcpRelays = needsVisionRelay
    ? ['magpie-memory', 'magpie-artifacts', 'magpie-vision-looker']
    : ['magpie-memory', 'magpie-artifacts'];

  if (model.isVirtualGroup || model.id === 'group/fast-flash') {
    const hops: MagpieRouteHop[] = [
      {
        candidate: 'gemini-2.5-flash-primary',
        effort: 'low',
        status: 'rate_limited_429',
        latencyMs: 38,
      },
      {
        candidate: 'workbuddy/deepseek-v4.1-flash-lite',
        effort: 'low',
        status: 'healthy_fallback',
        latencyMs: 74,
      },
    ];
    return {
      sessionId: cleanSession,
      askedModel: model.id,
      resolvedModel: 'workbuddy/deepseek-v4.1-flash-lite',
      resolvedProvider: 'workbuddy',
      cacheAffinityHit,
      ttftMs: 112,
      hops,
      mountedMcpRelays,
    };
  }

  if (model.id.startsWith('local/')) {
    return {
      sessionId: cleanSession,
      askedModel: model.id,
      resolvedModel: model.id,
      resolvedProvider: 'termux-loopback',
      cacheAffinityHit,
      ttftMs: 68,
      hops: [
        {
          candidate: model.id,
          effort: 'none',
          status: 'selected',
          latencyMs: 68,
        },
      ],
      mountedMcpRelays: ['termux-local-tools'],
    };
  }

  const defaultEffort =
    model.tier === 'frontier' ? 'high' : model.tier === 'workhorse' ? 'medium' : 'low';
  const ttftMs = model.tier === 'frontier' ? 235 : model.tier === 'workhorse' ? 148 : 96;

  return {
    sessionId: cleanSession,
    askedModel: model.id,
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    cacheAffinityHit,
    ttftMs,
    hops: [
      {
        candidate: model.id,
        effort: defaultEffort,
        status: 'selected',
        latencyMs: ttftMs,
      },
    ],
    mountedMcpRelays,
  };
}

export function createMagpiePluginManifest(enabled: boolean): OsmatPluginManifest {
  return {
    id: 'magpie',
    name: 'Magpie AI Gateway (Read-Only Client)',
    version: '0.3.0',
    category: 'gateway',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint: 'http://127.0.0.1:3425/v1',
    description:
      '只读对接 Magpie `/v1/models`、Caller-Key 鉴权、`X-Magpie-Session` 缓存亲和路由与 429 自动故障转移遥测。',
    capabilities: [
      'v1-models-discovery',
      'caller-key-bearer',
      'session-cache-affinity',
      'route-failover-telemetry',
    ],
    redlineNote:
      '严守只读客户端边界：仅发起标准 `/v1` 与只读路由探测请求，绝不重启、热改或重建宿主与云端 `magpie.service`。',
  };
}
