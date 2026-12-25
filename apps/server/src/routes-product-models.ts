/**
 * Osmat Model Provider Probe HTTP Route (`routes-product-models.ts`).
 * Handles `POST /v1/models/probe` with per-profile origin-isolated credential resolution.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import { maskSecretKey } from './product-store.js';
import { resolveProfileApiKeyForProbe } from './model-provider-profiles.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import {
  discoverMagpieModelsReadOnly,
  hasSameUrlOrigin,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  sendJson,
} from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export function resolveOriginMatchedCfAccessHeaders(
  effectiveBase: string | undefined,
  magpiePluginStore?: MagpiePluginStore,
): Record<string, string> | undefined {
  const base = (effectiveBase ?? '').trim();
  if (!base || !base.toLowerCase().startsWith('https://')) return undefined;
  const effMagpie = magpiePluginStore?.getRawConfig().enabled
    ? magpiePluginStore.resolveEffectiveConnection()
    : undefined;
  if (
    effMagpie?.baseUrl &&
    hasSameUrlOrigin(base, effMagpie.baseUrl) &&
    effMagpie.cfClientId &&
    effMagpie.cfClientSecret
  ) {
    return {
      'CF-Access-Client-Id': effMagpie.cfClientId,
      'CF-Access-Client-Secret': effMagpie.cfClientSecret,
    };
  }
  return undefined;
}

export async function handleModelProbeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<void> {
  const { productStore } = options;
  const body = await readJsonBody(req);
  const saved = productStore.getSettings();
  const overrideBase =
    typeof body.baseUrl === 'string' && body.baseUrl.trim()
      ? body.baseUrl.trim()
      : typeof body.apiBaseUrl === 'string' && body.apiBaseUrl.trim()
        ? body.apiBaseUrl.trim()
        : '';
  const effectiveBase = overrideBase || saved.upstreamBaseUrl || options.magpieUrl || '';
  if (!effectiveBase.trim()) {
    sendJson(res, 400, {
      ok: false,
      connected: false,
      models: [],
      count: 0,
      error: 'MODEL_ENDPOINT_NOT_CONFIGURED',
      message: '请先填写模型接口地址后再拉取模型列表。',
    });
    return;
  }
  const savedPrimaryBase = saved.upstreamBaseUrl || options.magpieUrl;
  const sameOriginWithPrimary = !overrideBase || hasSameUrlOrigin(effectiveBase, savedPrimaryBase);
  const clearApiKey = body.clearApiKey === true || body.clearUpstreamApiKey === true;
  const rawBodyKey =
    typeof body.apiKey === 'string'
      ? body.apiKey.trim()
      : typeof body.upstreamApiKey === 'string'
        ? body.upstreamApiKey.trim()
        : '';
  const hasExplicitKey =
    rawBodyKey.length > 0 && !isMaskedApiKeyPlaceholder(rawBodyKey, maskSecretKey(saved.upstreamApiKey));

  const effMagpie = options.magpiePluginStore?.getRawConfig().enabled
    ? options.magpiePluginStore.resolveEffectiveConnection()
    : undefined;
  const sameOriginWithPlugin = Boolean(effMagpie?.baseUrl && hasSameUrlOrigin(effectiveBase, effMagpie.baseUrl));
  const profileSavedKey = resolveProfileApiKeyForProbe({
    profiles: saved.modelProfiles ?? [],
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    effectiveBase,
    hasSameOrigin: hasSameUrlOrigin,
  });
  const effectiveKey = hasExplicitKey
    ? rawBodyKey
    : clearApiKey
      ? ''
      : profileSavedKey !== undefined
        ? profileSavedKey
        : sameOriginWithPrimary && saved.upstreamApiKey
          ? saved.upstreamApiKey
          : sameOriginWithPlugin && effMagpie?.apiKey
            ? effMagpie.apiKey
            : '';

  const extraHeaders = resolveOriginMatchedCfAccessHeaders(effectiveBase, options.magpiePluginStore);

  const discovery = await discoverMagpieModelsReadOnly(store, effectiveBase, effectiveKey, options.fetchImpl, {
    useCache: false,
    timeoutMs: 8_000,
    extraHeaders,
    omitDefaultPlaceholderKey: true,
  });
  const status = discovery.connected ? 200 : discovery.invalidEndpoint ? 400 : 502;
  sendJson(res, status, {
    ok: discovery.connected,
    connected: discovery.connected,
    endpoint: discovery.endpoint,
    models: discovery.models,
    count: discovery.models.length,
    message: discovery.note,
    ...(discovery.errorCode ? { error: discovery.errorCode } : {}),
    ...(discovery.upstreamStatus !== undefined ? { upstreamStatus: discovery.upstreamStatus } : {}),
  });
}
