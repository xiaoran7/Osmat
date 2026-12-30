import { createHash } from 'node:crypto';
import type { GatewayModelAdapter, MagpieDiscoveryResult, ModelDescriptor, WireProtocol } from '@osmat/protocol';
import {
  MagpieCloudError,
  backfillModelDescriptorFromBuiltin,
  buildModelProbeHeaders,
  classifyModel,
  extractRawModelsPayload,
  findBuiltinModelMatch,
  getDefaultModelCatalog,
  isAnthropicEndpointBase,
  isGeminiEndpointBase,
  isOpenAiCompatEndpointBase,
  parseDiscoveredModelsPayload,
  redactUrlSecretsInMessage,
  resolveModelListUrl,
  sanitizeUrlForError,
  validateMagpieEndpoint,
} from '@osmat/plugins';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { SERVER_VERSION } from './server-version.js';
import type { OsmatHubStore } from './store.js';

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
  if (typeof configuredMagpieUrl === 'string') {
    return configuredMagpieUrl.trim();
  }
  return (
    process.env.OSMAT_MAGPIE_URL?.trim() ||
    process.env.MAGPIE_BASE_URL?.trim() ||
    process.env.MAGPIE_URL?.trim() ||
    ''
  ).trim();
}

export function normalizeUpstreamBaseUrl(rawUrl?: string): string {
  return (rawUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1beta\/models$/i, '/v1beta')
    .replace(/\/v1(?:\/(?:models|chat\/completions|responses|messages))?$/i, '')
    .replace(/\/+$/, '');
}

export function resolveEffectiveUpstreamBase(configuredMagpieUrl?: string): string {
  return normalizeUpstreamBaseUrl(resolveConfiguredUpstreamUrl(configuredMagpieUrl));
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
  keyEpochs: Map<string, number>;
  cache: Map<string, MagpieDiscoveryCacheEntry>;
  inFlight: Map<string, Promise<MagpieDiscoveryOutcome>>;
}

const MAGPIE_DISCOVERY_TTL_MS = 15_000;
const MAGPIE_DISCOVERY_STALE_MS = 120_000;
const MAGPIE_DISCOVERY_MAX_PAGES = 10;
const MAGPIE_DISCOVERY_PAGE_SIZE = '100';
let globalMagpieDiscoveryEpoch = 0;
const magpieDiscoveryCacheStates = new WeakMap<OsmatHubStore, MagpieDiscoveryCacheState>();

function buildDiscoveryPageUrl(
  baseEndpoint: string,
  opts: { isGeminiNative: boolean; isAnthropicNative: boolean; pageToken?: string; afterId?: string },
): string {
  if (!opts.isGeminiNative && !opts.isAnthropicNative && !opts.afterId) {
    return baseEndpoint;
  }
  const url = new URL(baseEndpoint);
  if (opts.isGeminiNative) {
    url.searchParams.set('pageSize', MAGPIE_DISCOVERY_PAGE_SIZE);
    if (opts.pageToken) url.searchParams.set('pageToken', opts.pageToken);
  } else {
    url.searchParams.set('limit', MAGPIE_DISCOVERY_PAGE_SIZE);
    if (opts.afterId) url.searchParams.set('after_id', opts.afterId);
  }
  return url.toString();
}

function extractNextDiscoveryCursor(
  payload: unknown,
  isGeminiNative: boolean,
): { kind: 'gemini' | 'anthropic'; cursor: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  if (isGeminiNative) {
    const token = typeof obj.nextPageToken === 'string' ? obj.nextPageToken.trim() : '';
    return token ? { kind: 'gemini', cursor: token } : null;
  }
  if (obj.has_more === true) {
    const lastId = typeof obj.last_id === 'string' ? obj.last_id.trim() : '';
    return lastId ? { kind: 'anthropic', cursor: lastId } : null;
  }
  return null;
}

function getMagpieDiscoveryCacheState(store: OsmatHubStore): MagpieDiscoveryCacheState {
  let state = magpieDiscoveryCacheStates.get(store);
  if (!state) {
    state = {
      epoch: 0,
      globalEpoch: globalMagpieDiscoveryEpoch,
      keyEpochs: new Map(),
      cache: new Map(),
      inFlight: new Map(),
    };
    magpieDiscoveryCacheStates.set(store, state);
  } else if (state.globalEpoch !== globalMagpieDiscoveryEpoch) {
    state.globalEpoch = globalMagpieDiscoveryEpoch;
    state.epoch += 1;
    state.keyEpochs.clear();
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
    state.keyEpochs.clear();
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
    bypassCache?: boolean;
    allowStale?: boolean;
    timeoutMs?: number;
    extraHeaders?: Record<string, string>;
    gatewayAdapter?: GatewayModelAdapter;
    omitDefaultPlaceholderKey?: boolean;
    skipEnvFallback?: boolean;
  },
): Promise<MagpieDiscoveryOutcome> {
  const magpieBase = cacheOptions?.skipEnvFallback
    ? (configuredMagpieUrl?.trim() ? resolveEffectiveUpstreamBase(configuredMagpieUrl) : '')
    : resolveEffectiveUpstreamBase(configuredMagpieUrl);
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
  const isAnthropicNative = isAnthropicEndpointBase(magpieBase);
  const explicitKey = (configuredApiKey ?? '').replace(/[\r\n]+/g, '').trim();
  const isDefaultFetch = fetchImpl === undefined || fetchImpl === fetch;
  const bypassCache = Boolean(cacheOptions?.bypassCache);
  const useCache = cacheOptions?.useCache !== false && !bypassCache && isDefaultFetch;
  const allowStale = Boolean(cacheOptions?.allowStale);
  const timeoutMs = cacheOptions?.timeoutMs ?? 3_500;
  const adapterHeaders = cacheOptions?.gatewayAdapter?.buildRequestHeaders?.({
    endpointBase: magpieBase,
    purpose: 'discovery',
    isGeminiNative,
  });
  const mergedExtraHeaders =
    adapterHeaders || cacheOptions?.extraHeaders
      ? { ...(adapterHeaders ?? {}), ...(cacheOptions?.extraHeaders ?? {}) }
      : undefined;
  const keyDigest = createHash('sha256').update(explicitKey).digest('hex').slice(0, 16);
  const headersDigest = digestExtraHeaders(mergedExtraHeaders);
  const adapterId = cacheOptions?.gatewayAdapter?.id ?? '';
  const cacheKey = `${endpoint}|${keyDigest}|${headersDigest}|${adapterId}|${JSON.stringify(diyProfile.tierOverrides)}`;

  const runProbe = async (probeTimeoutMs = timeoutMs): Promise<MagpieDiscoveryOutcome> => {
    try {
      const buildPageHeaders = (): Record<string, string> =>
        buildModelProbeHeaders({
          baseUrl: magpieBase,
          apiKey: explicitKey,
          gatewayAdapter: cacheOptions?.gatewayAdapter,
          userAgent: `osmat/${SERVER_VERSION}`,
          extraHeaders: cacheOptions?.extraHeaders,
        });
      const effectiveFetch = createProxyAwareServerFetch(fetchImpl);
      const deadline = Date.now() + probeTimeoutMs;
      const seenCursors = new Set<string>();
      const seenModelIds = new Set<string>();
      const defaultCatalog = getDefaultModelCatalog(diyProfile.tierOverrides);
      const models: ModelDescriptor[] = [];
      let pageToken: string | undefined;
      let afterId: string | undefined;
      let lastStatus = 200;

      for (let page = 1; page <= MAGPIE_DISCOVERY_MAX_PAGES; page += 1) {
        const remainingMs = page === 1 ? probeTimeoutMs : deadline - Date.now();
        if (remainingMs <= 0) {
          throw Object.assign(new Error('Model discovery timed out'), { name: 'TimeoutError' });
        }
        const pageUrl = buildDiscoveryPageUrl(endpoint, { isGeminiNative, isAnthropicNative, pageToken, afterId });
        const response = await effectiveFetch(pageUrl, {
          headers: buildPageHeaders(),
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(1, remainingMs)),
        });
        lastStatus = response.status;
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

        const pageModels = parseDiscoveredModelsPayload(rawList, {
          isGeminiEndpoint: isGeminiNative,
          isAnthropicEndpoint: isAnthropicNative,
          tierOverrides: diyProfile.tierOverrides,
          builtinCatalog: defaultCatalog,
          gatewayAdapter: cacheOptions?.gatewayAdapter,
          preservePreclassified: false,
        });
        for (const model of pageModels) {
          if (seenModelIds.has(model.id)) continue;
          seenModelIds.add(model.id);
          models.push(model);
        }

        const nextCursor = extractNextDiscoveryCursor(payload, isGeminiNative);
        if (!nextCursor || seenCursors.has(nextCursor.cursor)) break;
        seenCursors.add(nextCursor.cursor);
        if (nextCursor.kind === 'gemini') {
          pageToken = nextCursor.cursor;
        } else {
          afterId = nextCursor.cursor;
        }
      }

      if (models.length === 0) {
        return {
          connected: false,
          endpoint: safeEndpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: lastStatus,
          errorCode: 'UPSTREAM_EMPTY_MODELS',
          note: '接口连接成功，但未返回可用的对话模型。',
          models: [],
        };
      }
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
    capturedKeyEpoch: number,
    capturedGlobalEpoch: number,
    evictOnFailure = false,
  ): MagpieDiscoveryOutcome => {
    const currentKeyEpoch = cacheState.keyEpochs.get(cacheKey) ?? 0;
    if (
      capturedEpoch === cacheState.epoch &&
      capturedKeyEpoch === currentKeyEpoch &&
      capturedGlobalEpoch === globalMagpieDiscoveryEpoch
    ) {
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
    const capturedKeyEpoch = cacheState.keyEpochs.get(cacheKey) ?? 0;
    const capturedGlobalEpoch = globalMagpieDiscoveryEpoch;
    const promise = runProbe(probeTimeoutMs)
      .then((result) => storeCacheResult(cacheState, result, capturedEpoch, capturedKeyEpoch, capturedGlobalEpoch))
      .finally(() => {
        if (cacheState.inFlight.get(flightKey) === promise) {
          cacheState.inFlight.delete(flightKey);
        }
      });
    cacheState.inFlight.set(flightKey, promise);
    return promise;
  };

  if (bypassCache) {
    return runProbe();
  }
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
    const nextKeyEpoch = (cacheState.keyEpochs.get(cacheKey) ?? 0) + 1;
    cacheState.keyEpochs.set(cacheKey, nextKeyEpoch);
    if (cacheState.keyEpochs.size > 64) {
      const oldestKey = cacheState.keyEpochs.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== cacheKey) {
        cacheState.keyEpochs.delete(oldestKey);
      }
    }
    for (const flightKey of cacheState.inFlight.keys()) {
      if (flightKey.startsWith(`${cacheKey}|`)) {
        cacheState.inFlight.delete(flightKey);
      }
    }
    const capturedEpoch = cacheState.epoch;
    const capturedGlobalEpoch = globalMagpieDiscoveryEpoch;
    return storeCacheResult(cacheState, await runProbe(), capturedEpoch, nextKeyEpoch, capturedGlobalEpoch, true);
  }
  return runProbe();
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
  gatewayAdapter?: GatewayModelAdapter;
  skipEnvFallback?: boolean;
  fetchImpl?: typeof fetch;
  onDiscovery?: (outcome: MagpieDiscoveryOutcome) => void;
}): Promise<ModelDescriptor> {
  const diy = params.store.getDiyProfile();
  const builtin = findBuiltinModelMatch(getDefaultModelCatalog(diy.tierOverrides), params.requestedModelId);
  let discovered: MagpieDiscoveryOutcome | null = null;
  if (params.probeLiveMagpie) {
    discovered = await discoverMagpieModelsReadOnly(
      params.store,
      params.upstreamBaseUrl,
      params.upstreamApiKey,
      params.fetchImpl,
      params.extraHeaders || params.gatewayAdapter || params.skipEnvFallback
        ? {
            ...(params.extraHeaders ? { extraHeaders: params.extraHeaders } : {}),
            ...(params.gatewayAdapter ? { gatewayAdapter: params.gatewayAdapter } : {}),
            ...(params.skipEnvFallback ? { skipEnvFallback: true } : {}),
          }
        : undefined,
    );
    if (discovered.invalidEndpoint) {
      throw new MagpieCloudError(
        400,
        discovered.errorCode || 'MAGPIE_INVALID_URL',
        discovered.note || 'Invalid Magpie Gateway URL.',
      );
    }
    params.onDiscovery?.(discovered);
    const liveHit = discovered.models.find((m) => m.id === params.requestedModelId);
    if (liveHit) {
      return builtin ? backfillModelDescriptorFromBuiltin(liveHit, builtin) : liveHit;
    }
  }
  const effectiveBase = resolveEffectiveUpstreamBase(params.upstreamBaseUrl);
  if (builtin) {
    return {
      ...builtin,
      id: params.requestedModelId,
      preferredWireApi: resolveFallbackWireApi(builtin, effectiveBase, discovered),
    };
  }
  const classified = classifyModel({ id: params.requestedModelId }, diy.tierOverrides[params.requestedModelId]);
  const base: ModelDescriptor = {
    ...classified,
    preferredWireApi: resolveFallbackWireApi(classified, effectiveBase, discovered),
  };
  return params.gatewayAdapter?.enrichModelDescriptor?.(base) ?? base;
}

