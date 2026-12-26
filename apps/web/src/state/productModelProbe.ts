/**
 * Browser-local & Android-standalone Direct Model Probing Helpers (`productModelProbe.ts`).
 * Extracted from `productApiClient.ts` to keep modules cohesive and under 800 lines.
 * Author: Tanner
 */
import {
  classifyMagpieModel,
  isAnthropicEndpointBase,
  isGeminiEndpointBase,
  resolveModelListUrl,
  type RawMagpieModel,
} from '@osmat/plugins';
import type { ModelDescriptor } from '@osmat/protocol';
import type { ProductSettingsState } from '../types/product';
import { parseAndroidProbedModels } from './productAndroidBridge';

export type DirectProbeJsonFetcher = (
  url: string,
  init?: RequestInit,
  timeoutMs?: number,
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;

export function buildDirectModelProbeHeaders(
  baseUrl: string,
  apiKey: string,
  includeMagpieHeaders = false,
): Record<string, string> {
  const isGemini = isGeminiEndpointBase(baseUrl);
  const isAnthropic = !isGemini && isAnthropicEndpointBase(baseUrl);
  const headers: Record<string, string> =
    isGemini || isAnthropic || !includeMagpieHeaders
      ? { Accept: 'application/json' }
      : { 'X-Magpie-Prices': '1', 'X-Magpie-Drawers': '1' };
  const cleanKey = apiKey.trim();
  if (cleanKey) {
    if (isGemini) {
      headers['x-goog-api-key'] = cleanKey;
    } else {
      headers.Authorization = `Bearer ${cleanKey}`;
      if (isAnthropic) {
        headers['x-api-key'] = cleanKey;
        headers['anthropic-version'] = '2023-06-01';
      }
    }
  }
  return headers;
}

function normalizeDirectProbeRawModel(item: unknown): RawMagpieModel | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const id =
    typeof rec.id === 'string' && rec.id.trim()
      ? rec.id.trim()
      : typeof rec.model === 'string' && rec.model.trim()
        ? rec.model.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim().replace(/^models\//i, '')
          : '';
  if (!id) return null;
  return {
    ...(rec as unknown as RawMagpieModel),
    id,
    ...(rec.display_name === undefined && typeof rec.displayName === 'string'
      ? { display_name: rec.displayName }
      : {}),
    ...(rec.owned_by === undefined && typeof rec.provider === 'string'
      ? { owned_by: rec.provider }
      : {}),
  };
}

export async function probeDirectModels(
  settings: ProductSettingsState,
  deps: {
    androidOrigin: string | null;
    fetchJson: DirectProbeJsonFetcher;
    resolveHubApiUrl: (path: string) => string;
  },
): Promise<ModelDescriptor[]> {
  if (deps.androidOrigin !== null) {
    const probeUrl = deps.androidOrigin
      ? `${deps.androidOrigin}/v1/models/probe`
      : deps.resolveHubApiUrl('/v1/models/probe');
    const probed = await deps.fetchJson(probeUrl, {}, 6_000);
    const parsed = probed.ok ? parseAndroidProbedModels(probed.data) : [];
    if (parsed.length > 0) return parsed;
  }
  const base = settings.upstreamBaseUrl.trim();
  if (!base) return [];
  const headers = buildDirectModelProbeHeaders(base, settings.upstreamApiKey, true);
  const res = await deps.fetchJson(resolveModelListUrl(base), { headers }, 3_500);
  const rawModels = Array.isArray(res.data?.models)
    ? res.data.models
    : Array.isArray(res.data?.data)
      ? res.data.data
      : null;
  if (res.ok && rawModels) {
    return rawModels
      .map(normalizeDirectProbeRawModel)
      .filter((m): m is RawMagpieModel => m !== null)
      .map((m) => classifyMagpieModel(m));
  }
  return [];
}
