/**
 * Server-side GatewayModelAdapter resolution and origin-safe upstream auth helpers
 * (`gateway-adapter-resolver.ts`).
 * Wraps `MagpiePluginStore` into a provider-neutral `GatewayModelAdapter` when enabled
 * while preserving strict origin gating and eliminating `'magpie-osmat'` key fallbacks.
 * Author: Tanner
 */
import type { GatewayModelAdapter, WireStreamFn } from '@osmat/protocol';
import { createMagpieGatewayAdapter } from '@osmat/plugins';
import { hasSameUrlOrigin } from './http-security.js';
import { isMaskedApiKeyPlaceholder, resolveEffectiveUpstreamBase } from './magpie-model-discovery.js';
import type { MagpiePluginAdapter } from './magpie-plugin-adapter.js';
import type { MagpiePluginLifecycleHost } from './magpie-plugin-lifecycle.js';
import { maskSecretKey } from './product-store.js';

export type GatewayAdapterPluginSource = Pick<
  MagpiePluginAdapter,
  'getPublicConfig' | 'resolveEffectiveConnection' | 'modelHeaders'
>;

export type GatewayAdapterLifecycleSource = Pick<
  MagpiePluginLifecycleHost,
  'isEnabled' | 'getAdapterIfInstalled'
>;

export function isFallbackMagpieAllowed(
  magpieLifecycle?: Pick<GatewayAdapterLifecycleSource, 'isEnabled'>,
  magpieUrl?: string,
): boolean {
  return magpieLifecycle ? magpieLifecycle.isEnabled() : Boolean(magpieUrl?.trim());
}

export function resolveFallbackMagpieUrl(
  magpieLifecycle?: Pick<GatewayAdapterLifecycleSource, 'isEnabled'>,
  magpieUrl?: string,
): string {
  return isFallbackMagpieAllowed(magpieLifecycle, magpieUrl) ? (magpieUrl?.trim() || '') : '';
}

export function resolveGatewayAdapter(
  magpiePlugin?: GatewayAdapterPluginSource,
  endpointBase?: string,
  magpieLifecycle?: GatewayAdapterLifecycleSource,
): GatewayModelAdapter | undefined {
  const resolveActivePlugin = (): GatewayAdapterPluginSource | undefined => {
    if (magpieLifecycle) {
      if (!magpieLifecycle.isEnabled()) return undefined;
      return magpieLifecycle.getAdapterIfInstalled();
    }
    return magpiePlugin?.getPublicConfig().enabled ? magpiePlugin : undefined;
  };
  const initialPlugin = resolveActivePlugin();
  if (!initialPlugin) return undefined;
  const normalizedEndpoint = resolveEffectiveUpstreamBase(endpointBase);
  const initialConnection = initialPlugin.resolveEffectiveConnection();
  if (
    !normalizedEndpoint ||
    !initialConnection.originBound ||
    !initialConnection.baseUrl ||
    !hasSameUrlOrigin(normalizedEndpoint, initialConnection.baseUrl)
  ) {
    return undefined;
  }
  return createMagpieGatewayAdapter({
    enabled: () => {
      const active = resolveActivePlugin();
      if (!active?.getPublicConfig().enabled) return false;
      const conn = active.resolveEffectiveConnection();
      return Boolean(conn.originBound && conn.baseUrl && hasSameUrlOrigin(normalizedEndpoint, conn.baseUrl));
    },
    matchOrigin: (targetBase: string) => {
      const active = resolveActivePlugin();
      if (!active?.getPublicConfig().enabled) return false;
      const conn = active.resolveEffectiveConnection();
      return Boolean(conn.originBound && conn.baseUrl && hasSameUrlOrigin(targetBase, conn.baseUrl));
    },
    resolveBaseHeaders: (targetBase: string) => {
      const active = resolveActivePlugin();
      if (!active?.getPublicConfig().enabled) return undefined;
      return active.modelHeaders(targetBase);
    },
  });
}

export function resolveUpstreamApiKey(params: {
  endpointBase: string;
  storedBaseUrl?: string;
  storedApiKey: string;
  requestedBaseOverride?: string;
  rawExplicitKey?: string;
}): { apiKey: string; hasExplicitKey: boolean; allowStoredKey: boolean } {
  const allowStoredKey =
    !params.requestedBaseOverride ||
    hasSameUrlOrigin(
      params.endpointBase,
      params.storedBaseUrl ? resolveEffectiveUpstreamBase(params.storedBaseUrl) : undefined,
    );
  const cleanExplicit = (params.rawExplicitKey ?? '').replace(/[\r\n]+/g, '').trim();
  const hasExplicitKey =
    cleanExplicit.length > 0 &&
    !isMaskedApiKeyPlaceholder(cleanExplicit, maskSecretKey(params.storedApiKey));
  const apiKey = hasExplicitKey
    ? cleanExplicit
    : allowStoredKey
      ? params.storedApiKey.trim()
      : '';
  return { apiKey, hasExplicitKey, allowStoredKey };
}

export function attachGatewayAdapterToStreamTurn(
  baseStreamTurn: WireStreamFn,
  gatewayAdapter?: GatewayModelAdapter,
  endpointBase?: string,
): WireStreamFn {
  if (!gatewayAdapter) return baseStreamTurn;
  return (wireReq) => {
    const targetEndpoint = wireReq.endpointBase || endpointBase || '';
    if (endpointBase && targetEndpoint && !hasSameUrlOrigin(targetEndpoint, endpointBase)) {
      return baseStreamTurn(wireReq);
    }
    return baseStreamTurn({
      ...wireReq,
      gatewayAdapter: wireReq.gatewayAdapter ?? gatewayAdapter,
    });
  };
}
