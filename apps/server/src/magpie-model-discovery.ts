import { createHash } from 'node:crypto';
import type { MagpieDiscoveryResult, ModelDescriptor, WireProtocol } from '@osmat/protocol';
import {
  MagpieCloudError,
  classifyMagpieModel,
  getBuiltinModelCatalog,
  isAnthropicEndpointBase,
  isGeminiEndpointBase,
  isOpenAiCompatEndpointBase,
  normalizeRawMagpieModel,
  redactUrlSecretsInMessage,
  resolveModelListUrl,
  sanitizeUrlForError,
  validateMagpieEndpoint,
  type RawMagpieModel,
} from '@osmat/plugins';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { SERVER_VERSION } from './server-version.js';
import type { OsmatHubStore } from './store.js';

function normalizeRawModelItem(item: unknown, isGeminiEndpoint = false): RawMagpieModel | null {
  const normalized = normalizeRawMagpieModel(item);
  if (!normalized || !isGeminiEndpoint) return normalized;
  return {
    ...normalized,
    ...(normalized.owned_by ? {} : { owned_by: 'google' }),
    ...(!normalized.native_endpoints && !normalized.endpoints ? { native_endpoints: ['/v1beta/models'] } : {}),
  };
}

function isChatCapableMagpieModel(item: unknown): item is RawMagpieModel {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  const lower = candidate.id.toLowerCase();
  if (
    lower.includes('embedding') ||
    lower.includes('rerank') ||
    lower.includes('whisper') ||
    lower.includes('moderation') ||
    lower.startsWith('tts-')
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

function extractRawModelsPayload(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return null;
}

function redactSensitiveErrorText(raw: string, secretToRedact?: string): string {
  let out = redactUrlSecretsInMessage(raw).replace(/\b(Bearer\s+)[^\s'",;)}\]]+/gi, '$1***');
  if (secretToRedact && secretToRedact.length >= 6) {
    out = out.split(secretToRedact).join('***');
  }
  return out;
}

function extractUpstreamErrorMessage(rawText: string, secretToRedact?: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  let detail = '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
      const candidate =
        (typeof nested?.message === 'string' && nested.message.trim()) ||
        (typeof parsed.message === 'string' && parsed.message.trim()) ||
        (typeof parsed.error === 'string' && parsed.error.trim()) ||
        '';
      detail = candidate;
    } catch { /* fall through */ }
  }
  if (!detail) {
    detail = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return redactSensitiveErrorText(detail, secretToRedact).slice(0, 180);
}

function formatModelDiscoveryNetworkError(endpoint: string, err: unknown, secretToRedact?: string): { code: string; message: string } {
  const errObj = err instanceof Error ? err : null;
  const cause = (errObj as { cause?: unknown } | null)?.cause as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const name = String(errObj?.name ?? cause?.name ?? '');
  const causeCode = typeof cause?.code === 'string' ? cause.code : '';
  const causeMsg = typeof cause?.message === 'string' ? redactSensitiveErrorText(cause.message, secretToRedact) : '';
  const baseMsg = redactSensitiveErrorText(errObj?.message ?? String(err ?? 'unreachable'), secretToRedact);
  const safeEndpoint = redactUrlSecretsInMessage(sanitizeUrlForError(endpoint));
  let host = safeEndpoint;
  try { host = new URL(endpoint).host || safeEndpoint; } catch { /* ignore */ }

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    causeCode === 'ETIMEDOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    causeCode === 'UND_ERR_HEADERS_TIMEOUT'
  ) {
    return { code: 'UPSTREAM_TIMEOUT', message: `连接模型网关超时（${host}），请检查网络或代理设置。` };
  }
  if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN' || /ENOTFOUND|getaddrinfo/i.test(causeMsg || baseMsg)) {
    return { code: 'UPSTREAM_DNS_ERROR', message: `无法解析模型网关域名（${host}），请检查接口地址是否拼写正确。` };
  }
  if (causeCode === 'ECONNREFUSED' || /ECONNREFUSED/i.test(causeMsg || baseMsg)) {
    return { code: 'UPSTREAM_CONNECTION_REFUSED', message: `无法连接到模型网关（${host}，连接被拒绝），请确认目标服务已启动。` };
  }
  if (/CERT_|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(`${causeCode} ${causeMsg} ${baseMsg}`)) {
    return { code: 'UPSTREAM_TLS_ERROR', message: `模型网关 TLS 证书校验失败（${causeCode || causeMsg || baseMsg}）。` };
  }
  const detail = [causeCode, causeMsg || baseMsg].filter(Boolean).join(': ').slice(0, 160);
  return { code: 'UPSTREAM_UNREACHABLE', message: `无法连接模型网关（${safeEndpoint}）：${detail || 'unreachable'}。` };
}

export function isMaskedApiKeyPlaceholder(rawKey: string | undefined, savedMasked?: string): boolean {
  const trimmed = (rawKey ?? '').trim();
  if (!trimmed) return false;
  if (savedMasked && trimmed === savedMasked.trim()) return true;
  return /^.{0,8}(?:\u2022{4,}|\*{4,}).{0,8}$/.test(trimmed);
}

function resolveConfiguredUpstreamUrl(configuredMagpieUrl?: string): string {
  return (
    configuredMagpieUrl?.trim() ||
    process.env.OSMAT_MAGPIE_URL?.trim() ||
    process.env.MAGPIE_BASE_URL?.trim() ||
    process.env.MAGPIE_URL?.trim() ||
    ''
  ).trim();
}

export function resolveEffectiveUpstreamBase(configuredMagpieUrl?: string): string {
  return resolveConfiguredUpstreamUrl(configuredMagpieUrl)
    .replace(/\/+$/, '')
    .replace(/\/v1beta\/models$/i, '/v1beta')
    .replace(/\/v1(?:\/(?:models|chat\/completions|responses|messages))?$/i, '')
    .replace(/\/+$/, '');
}

export type MagpieDiscoveryOutcome = MagpieDiscoveryResult & {
  upstreamStatus?: number;
  errorCode?: string;
  invalidEndpoint?: boolean;
};

interface MagpieDiscoveryCacheEntry {
  result: MagpieDiscoveryOutcome;
  freshUntil: number;
  staleUntil: number;
}

interface MagpieDiscoveryCacheState {
  epoch: number;
  globalEpoch: number;
  cache: Map<string, MagpieDiscoveryCacheEntry>;
  inFlight: Map<string, Promise<MagpieDiscoveryOutcome>>;
}

const MAGPIE_DISCOVERY_TTL_MS = 15_000;
const MAGPIE_DISCOVERY_STALE_MS = 120_000;
let globalMagpieDiscoveryEpoch = 0;
const magpieDiscoveryCacheStates = new WeakMap<OsmatHubStore, MagpieDiscoveryCacheState>();

function getMagpieDiscoveryCacheState(store: OsmatHubStore): MagpieDiscoveryCacheState {
  let state = magpieDiscoveryCacheStates.get(store);
  if (!state) {
    state = { epoch: 0, globalEpoch: globalMagpieDiscoveryEpoch, cache: new Map(), inFlight: new Map() };
    magpieDiscoveryCacheStates.set(store, state);
  } else if (state.globalEpoch !== globalMagpieDiscoveryEpoch) {
    state.globalEpoch = globalMagpieDiscoveryEpoch;
    state.epoch += 1;
    state.cache.clear();
    state.inFlight.clear();
  }
  return state;
}

function digestExtraHeaders(extraHeaders?: Record<string, string>): string {
  if (!extraHeaders) return '';
  const entries = Object.entries(extraHeaders)
    .map(([k, v]) => [k.trim().toLowerCase(), v.trim()] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  const hash = createHash('sha256');
  for (const [k, v] of entries) hash.update(`${k}\0${v}\0`);
  return hash.digest('hex').slice(0, 16);
}

function formatSafeDiscoveryEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
    // Fall back to sanitized error URL below
  }
  return redactUrlSecretsInMessage(sanitizeUrlForError(rawUrl));
}

export function invalidateMagpieDiscoveryCache(
  store?: OsmatHubStore,
  options?: { preserveStale?: boolean },
): void {
  if (store) {
    const state = magpieDiscoveryCacheStates.get(store);
    if (!state) return;
    state.epoch += 1;
    state.inFlight.clear();
    if (options?.preserveStale) {
      for (const entry of state.cache.values()) {
        entry.freshUntil = 0;
      }
    } else {
      state.cache.clear();
    }
    return;
  }
  globalMagpieDiscoveryEpoch += 1;
}

export async function discoverMagpieModelsReadOnly(
  store: OsmatHubStore,
  configuredMagpieUrl?: string,
  configuredApiKey?: string,
  fetchImpl?: typeof fetch,
  cacheOptions?: {
    useCache?: boolean;
    allowStale?: boolean;
    timeoutMs?: number;
    extraHeaders?: Record<string, string>;
    omitDefaultPlaceholderKey?: boolean;
  },
): Promise<MagpieDiscoveryOutcome> {
  const magpieBase = resolveEffectiveUpstreamBase(configuredMagpieUrl);
  if (!magpieBase) {
    return {
      connected: false,
      endpoint: '',
      discoveredCount: 0,
      fallbackUsed: false,
      errorCode: 'MODEL_ENDPOINT_NOT_CONFIGURED',
      note: 'Model API endpoint is not configured.',
      models: [],
    };
  }
  const endpointValidation = validateMagpieEndpoint(magpieBase);
  if (!endpointValidation.ok) {
    const safeEndpoint = redactUrlSecretsInMessage(sanitizeUrlForError(resolveModelListUrl(magpieBase)));
    return {
      connected: false,
      endpoint: safeEndpoint,
      discoveredCount: 0,
      fallbackUsed: false,
      invalidEndpoint: true,
      errorCode: endpointValidation.code,
      note: `Blocked unsafe model endpoint (${endpointValidation.code}): ${redactSensitiveErrorText(endpointValidation.message)}`,
      models: [],
    };
  }
  const endpoint = resolveModelListUrl(resolveConfiguredUpstreamUrl(configuredMagpieUrl));
  const safeEndpoint = formatSafeDiscoveryEndpoint(endpoint);
  const diyProfile = store.getDiyProfile();
  const isGeminiNative = isGeminiEndpointBase(magpieBase);
  const explicitKey = (configuredApiKey ?? '').replace(/[\r\n]+/g, '').trim();
  const bearerKey = explicitKey || (cacheOptions?.omitDefaultPlaceholderKey ? '' : 'magpie-osmat');
  const isDefaultFetch = fetchImpl === undefined || fetchImpl === fetch;
  const useCache = cacheOptions?.useCache !== false && isDefaultFetch;
  const allowStale = Boolean(cacheOptions?.allowStale);
  const timeoutMs = cacheOptions?.timeoutMs ?? 3_500;
  const keyDigest = createHash('sha256').update(isGeminiNative ? explicitKey : bearerKey).digest('hex').slice(0, 16);
  const headersDigest = digestExtraHeaders(cacheOptions?.extraHeaders);
  const cacheKey = `${endpoint}|${keyDigest}|${headersDigest}|${JSON.stringify(diyProfile.tierOverrides)}`;

  const runProbe = async (probeTimeoutMs = timeoutMs): Promise<MagpieDiscoveryOutcome> => {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': `osmat/${SERVER_VERSION}`,
        ...(isGeminiNative ? {} : { 'X-Magpie-Prices': '1', 'X-Magpie-Drawers': '1' }),
        ...(cacheOptions?.extraHeaders ?? {}),
      };
      if (isGeminiNative) {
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
      const effectiveFetch = createProxyAwareServerFetch(fetchImpl);
      const response = await effectiveFetch(endpoint, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'MAGPIE_REDIRECT_BLOCKED',
          note: `Redirect blocked (HTTP ${response.status}): ${safeEndpoint}`,
          models: [],
        };
      }
      const rawText = await response.text();
      if (!response.ok) {
        const detail = extractUpstreamErrorMessage(rawText, explicitKey);
        const note =
          response.status === 401 || response.status === 403
            ? `模型网关鉴权失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}，请检查访问密钥 (API Key)。`
            : response.status === 404
              ? `模型列表接口不存在 (HTTP 404)：${safeEndpoint}，请检查模型接口地址。`
              : response.status === 429
                ? `模型网关请求受限 (HTTP 429)${detail ? `：${detail}` : ''}，请稍后重试。`
                : `模型网关返回错误 (HTTP ${response.status})${detail ? `：${detail}` : ''}。`;
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: `UPSTREAM_HTTP_${response.status}`,
          note,
          models: [],
        };
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_INVALID_JSON',
          note: '模型网关未返回有效的 JSON 模型列表，请检查接口地址是否正确。',
          models: [],
        };
      }

      const rawList = extractRawModelsPayload(payload);
      if (!rawList) {
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_INVALID_PAYLOAD',
          note: '接口响应中未包含 data[] 或 models[] 模型列表。',
          models: [],
        };
      }

      const chatModels = rawList
        .map((item) => normalizeRawModelItem(item, isGeminiNative))
        .filter(isChatCapableMagpieModel);
      if (chatModels.length === 0) {
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_EMPTY_MODELS',
          note: '接口连接成功，但未返回可用的对话模型。',
          models: [],
        };
      }

      const builtinCatalog = getBuiltinModelCatalog(diyProfile.tierOverrides);
      const models = chatModels.map((raw) => {
        const classified = classifyMagpieModel(raw, diyProfile.tierOverrides[raw.id]);
        const builtin = findBuiltinModelMatch(builtinCatalog, classified.id);
        return builtin ? backfillModelDescriptorFromBuiltin(classified, builtin) : classified;
      });
      return {
        connected: true,
        endpoint: safeEndpoint,
        discoveredCount: models.length,
        fallbackUsed: false,
        note: `Read-only discovered ${models.length} chat model(s) from ${safeEndpoint}.`,
        models,
      };
    } catch (err) {
      const formatted = formatModelDiscoveryNetworkError(endpoint, err, explicitKey);
      return {
        connected: false,
        endpoint: safeEndpoint,
        discoveredCount: 0,
        fallbackUsed: false,
        errorCode: formatted.code,
        note: formatted.message,
        models: [],
      };
    }
  };

  const storeCacheResult = (
    cacheState: MagpieDiscoveryCacheState,
    result: MagpieDiscoveryOutcome,
    capturedEpoch: number,
    capturedGlobalEpoch: number,
    evictOnFailure = false,
  ): MagpieDiscoveryOutcome => {
    if (capturedEpoch === cacheState.epoch && capturedGlobalEpoch === globalMagpieDiscoveryEpoch) {
      if (result.connected) {
        const now = Date.now();
        cacheState.cache.set(cacheKey, {
          result,
          freshUntil: now + MAGPIE_DISCOVERY_TTL_MS,
          staleUntil: now + MAGPIE_DISCOVERY_STALE_MS,
        });
        if (cacheState.cache.size > 16) {
          const oldest = cacheState.cache.keys().next().value;
          if (oldest !== undefined) cacheState.cache.delete(oldest);
        }
      } else if (evictOnFailure) {
        cacheState.cache.delete(cacheKey);
      }
    }
    return result;
  };

  const launchCachedProbe = (cacheState: MagpieDiscoveryCacheState, probeTimeoutMs = timeoutMs): Promise<MagpieDiscoveryOutcome> => {
    const tier = probeTimeoutMs <= 1_500 ? 'fast' : probeTimeoutMs <= 5_000 ? 'normal' : 'slow';
    const flightKey = `${cacheKey}|${tier}`;
    const existing = cacheState.inFlight.get(flightKey);
    if (existing) return existing;
    const capturedEpoch = cacheState.epoch;
    const capturedGlobalEpoch = globalMagpieDiscoveryEpoch;
    const promise = runProbe(probeTimeoutMs)
      .then((result) => storeCacheResult(cacheState, result, capturedEpoch, capturedGlobalEpoch))
      .finally(() => {
        if (cacheState.inFlight.get(flightKey) === promise) {
          cacheState.inFlight.delete(flightKey);
        }
      });
    cacheState.inFlight.set(flightKey, promise);
    return promise;
  };

  if (useCache) {
    const cacheState = getMagpieDiscoveryCacheState(store);
    const now = Date.now();
    const cached = cacheState.cache.get(cacheKey);
    if (cached && cached.freshUntil > now) return cached.result;
    if (allowStale && cached && cached.staleUntil > now) {
      void launchCachedProbe(cacheState, Math.max(timeoutMs, 3_500));
      return cached.result;
    }
    return launchCachedProbe(cacheState);
  }
  if (isDefaultFetch && cacheOptions?.useCache === false) {
    const cacheState = getMagpieDiscoveryCacheState(store);
    const capturedEpoch = cacheState.epoch;
    const capturedGlobalEpoch = globalMagpieDiscoveryEpoch;
    return storeCacheResult(cacheState, await runProbe(), capturedEpoch, capturedGlobalEpoch, true);
  }
  return runProbe();
}

function stripProviderPrefix(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

function findBuiltinModelMatch(
  catalog: readonly ModelDescriptor[],
  modelId: string,
): ModelDescriptor | undefined {
  const exact = catalog.find((m) => m.id === modelId);
  if (exact) return exact;
  const bareTarget = stripProviderPrefix(modelId).trim().toLowerCase();
  if (!bareTarget) return undefined;
  return catalog.find((m) => stripProviderPrefix(m.id).toLowerCase() === bareTarget);
}

function backfillModelDescriptorFromBuiltin(
  live: ModelDescriptor,
  builtin: ModelDescriptor,
): ModelDescriptor {
  const needsModalities = Boolean(live.modalitiesUnknown);
  const needsReasoning = Boolean(live.reasoningUnknown) && builtin.reasoning;
  const effectiveReasoning = live.reasoning || needsReasoning;
  const needsEfforts =
    Boolean(live.supportedEffortsUnknown) && effectiveReasoning && builtin.supportedEfforts.length > 0;
  const needsContext = Boolean(live.contextWindowUnknown);
  const needsMaxOut = Boolean(live.maxOutputTokensUnknown);
  const needsDisplayName = live.displayName === live.id && builtin.displayName !== builtin.id;
  const needsPrice = live.price === undefined && builtin.price !== undefined;

  if (!needsModalities && !needsEfforts && !needsReasoning && !needsContext && !needsMaxOut && !needsDisplayName && !needsPrice) {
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
  if (needsReasoning) delete merged.reasoningUnknown;
  if (needsEfforts) delete merged.supportedEffortsUnknown;
  return merged;
}

function resolveFallbackWireApi(
  builtin: ModelDescriptor,
  upstreamBaseUrl: string,
  discovered: MagpieDiscoveryOutcome | null,
): WireProtocol {
  const cleanBase = upstreamBaseUrl.trim();
  if (!cleanBase) return builtin.preferredWireApi;
  if (isOpenAiCompatEndpointBase(cleanBase)) return 'openai-completions';
  if (isAnthropicEndpointBase(cleanBase)) return 'anthropic-messages';
  if (isGeminiEndpointBase(cleanBase)) return 'gemini-generate-content';
  if (
    discovered?.connected &&
    discovered.models.some((model) => model.preferredWireApi === builtin.preferredWireApi)
  ) {
    return builtin.preferredWireApi;
  }
  return 'openai-completions';
}

export async function resolveModelDescriptor(params: {
  requestedModelId: string;
  store: OsmatHubStore;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  probeLiveMagpie: boolean;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<ModelDescriptor> {
  const diy = params.store.getDiyProfile();
  const builtin = findBuiltinModelMatch(getBuiltinModelCatalog(diy.tierOverrides), params.requestedModelId);
  let discovered: MagpieDiscoveryOutcome | null = null;
  if (params.probeLiveMagpie) {
    discovered = await discoverMagpieModelsReadOnly(
      params.store,
      params.upstreamBaseUrl,
      params.upstreamApiKey,
      params.fetchImpl,
      params.extraHeaders ? { extraHeaders: params.extraHeaders } : undefined,
    );
    if (discovered.invalidEndpoint) {
      throw new MagpieCloudError(
        400,
        discovered.errorCode || 'MAGPIE_INVALID_URL',
        discovered.note || 'Invalid Magpie Gateway URL.',
      );
    }
    const liveHit = discovered.models.find((m) => m.id === params.requestedModelId);
    if (liveHit) {
      return builtin ? backfillModelDescriptorFromBuiltin(liveHit, builtin) : liveHit;
    }
  }
  if (builtin) {
    return {
      ...builtin,
      id: params.requestedModelId,
      preferredWireApi: resolveFallbackWireApi(builtin, resolveEffectiveUpstreamBase(params.upstreamBaseUrl), discovered),
    };
  }
  return classifyMagpieModel({ id: params.requestedModelId }, diy.tierOverrides[params.requestedModelId]);
}

