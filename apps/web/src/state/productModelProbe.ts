/**
 * Browser-local & Android-standalone Direct Model Probing Helpers (`productModelProbe.ts`).
 * Extracted from `productApiClient.ts` to keep modules cohesive and under 800 lines.
 * Author: Tanner
 */
import { createMagpieGatewayAdapter } from '@osmat/plugins/magpie-plugin';
import { buildModelProbeHeaders, parseDiscoveredModelsPayload } from '@osmat/plugins/model-discovery-pipeline';
import { isGeminiEndpointBase, resolveModelListUrl } from '@osmat/plugins/wire-protocol-helpers';
import type { GatewayModelAdapter, ModelDescriptor } from '@osmat/protocol';
import type { ProductSettingsState } from '../types/product';
import { readOptionalPluginActivationHint } from './pluginAvailability';
import { parseAndroidProbedModels } from './productAndroidBridge';

export type DirectProbeJsonFetcher = (
  url: string,
  init?: RequestInit,
  timeoutMs?: number,
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;

export interface ClientProbeMagpieOptions {
  baseUrl?: string;
  enableMagpie?: boolean;
  magpieOrigin?: string | null;
}

export interface ClientMagpieProbeRuntimeState {
  enabled: boolean;
  origin?: string | null;
}

let activeClientMagpieProbeState: ClientMagpieProbeRuntimeState | null = null;

function normalizeHttpOrigin(raw?: string | null): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function setClientMagpieProbeState(state: ClientMagpieProbeRuntimeState | null): void {
  activeClientMagpieProbeState = state
    ? {
        enabled: state.enabled === true,
        origin: typeof state.origin === 'string' && state.origin.trim() ? state.origin.trim() : null,
      }
    : null;
}

export function shouldEnableClientMagpieProbe(options?: ClientProbeMagpieOptions): boolean {
  if (!options || options.enableMagpie === false) return false;
  if (options.baseUrl && isGeminiEndpointBase(options.baseUrl)) return false;
  const targetOrigin = normalizeHttpOrigin(options.baseUrl);
  const magpieOrigin = normalizeHttpOrigin(options.magpieOrigin);
  if (magpieOrigin) {
    return targetOrigin ? targetOrigin === magpieOrigin : options.enableMagpie === true;
  }
  return options.enableMagpie === true;
}

export function resolveClientProbeGatewayAdapter(
  options?: ClientProbeMagpieOptions,
): GatewayModelAdapter | undefined {
  if (!shouldEnableClientMagpieProbe(options)) return undefined;
  const magpieOrigin = normalizeHttpOrigin(options?.magpieOrigin);
  return createMagpieGatewayAdapter({
    enabled: true,
    ...(magpieOrigin
      ? { matchOrigin: (endpointBase: string) => normalizeHttpOrigin(endpointBase) === magpieOrigin }
      : {}),
  });
}

export function resolveAndroidMagpieProbeOptions(
  baseUrl?: string,
  override?: { enableMagpie?: boolean; magpieOrigin?: string | null },
): ClientProbeMagpieOptions {
  if (override?.enableMagpie !== undefined || override?.magpieOrigin !== undefined) {
    return {
      baseUrl,
      enableMagpie: override.enableMagpie,
      magpieOrigin: override.magpieOrigin,
    };
  }
  if (activeClientMagpieProbeState !== null) {
    return {
      baseUrl,
      enableMagpie: activeClientMagpieProbeState.enabled,
      magpieOrigin: activeClientMagpieProbeState.origin ?? undefined,
    };
  }
  return {
    baseUrl,
    enableMagpie: readOptionalPluginActivationHint().magpie === true,
  };
}

export function buildDirectModelProbeHeaders(
  baseUrl: string,
  apiKey: string,
  includeMagpieHeaders = false,
): Record<string, string> {
  return buildModelProbeHeaders({ baseUrl, apiKey, includeMagpieHeaders });
}

export async function probeDirectModels(
  settings: ProductSettingsState,
  deps: {
    androidOrigin: string | null;
    fetchJson: DirectProbeJsonFetcher;
    resolveHubApiUrl: (path: string) => string;
    includeMagpieHeaders?: boolean;
    magpieOrigin?: string | null;
  },
): Promise<ModelDescriptor[]> {
  const base = settings.upstreamBaseUrl.trim();
  if (deps.androidOrigin !== null) {
    const probeUrl = deps.androidOrigin
      ? `${deps.androidOrigin}/v1/models/probe`
      : deps.resolveHubApiUrl('/v1/models/probe');
    const probed = await deps.fetchJson(probeUrl, {}, 6_000);
    const probedBase =
      typeof probed.data?.endpoint === 'string' && probed.data.endpoint.trim()
        ? probed.data.endpoint.trim()
        : base;
    const androidMagpieOpts = resolveAndroidMagpieProbeOptions(probedBase || undefined, {
      enableMagpie: deps.includeMagpieHeaders,
      magpieOrigin: deps.magpieOrigin,
    });
    const parsed = probed.ok
      ? parseAndroidProbedModels(probed.data, {
          baseUrl: probedBase || undefined,
          gatewayAdapter: resolveClientProbeGatewayAdapter(androidMagpieOpts),
        })
      : [];
    if (parsed.length > 0) return parsed;
  }
  if (!base) return [];
  const directMagpieOpts: ClientProbeMagpieOptions = {
    baseUrl: base,
    enableMagpie: deps.includeMagpieHeaders,
    magpieOrigin: deps.magpieOrigin,
  };
  const includeMagpieHeaders = shouldEnableClientMagpieProbe(directMagpieOpts);
  const headers = buildDirectModelProbeHeaders(
    base,
    settings.upstreamApiKey,
    includeMagpieHeaders,
  );
  const res = await deps.fetchJson(resolveModelListUrl(base), { headers }, 3_500);
  if (res.ok && res.data) {
    return parseDiscoveredModelsPayload(res.data, {
      baseUrl: base,
      gatewayAdapter: resolveClientProbeGatewayAdapter(directMagpieOpts),
    });
  }
  return [];
}
