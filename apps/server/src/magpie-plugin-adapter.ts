/**
 * Osmat Server Magpie Plugin-Adapter Boundary (`magpie-plugin-adapter.ts`).
 * - Decouples server routes, model header injection, local integration discovery, backup restore
 *   invalidation, and `magpie_mcp` runtime tools from concrete `MagpiePluginStore` / route / tool modules.
 * - Scoped strictly to Osmat's verified Magpie capabilities without inventing unmerged upstream
 *   `xiaoran7/agenthub` (A1/A2/A3) or `xiaoran7/agenthub-plugins` (P2) schemas.
 * - Switching the composition root to an official `agenthub-plugins` adapter or deleting built-in
 *   Magpie files is gated on all three milestones in `MAGPIE_CUTOVER_GATE_CHECKLIST`.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MagpiePluginConfigPatch, PublicMagpiePluginConfig, WireStreamFn } from '@osmat/protocol';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import { createMagpieMcpToolRuntime } from './magpie-runtime-tools.js';
import type { ProductStore } from './product-store.js';
import { handleMagpiePluginRoute, invalidateMagpieDashboardCache } from './routes-magpie-plugin.js';

export interface MagpieEffectiveConnection {
  baseUrl: string;
  apiKey: string;
  cfClientId: string;
  cfClientSecret: string;
  pinnedAccount: string;
  originBound: boolean;
}

export interface MagpiePluginRouteOptions {
  fetchImpl?: typeof fetch;
  onConfigChanged?: () => void;
  getCurrentStore?: () => MagpiePluginStore | undefined;
}

export interface MagpiePluginAdapter {
  readonly adapterId: string;
  getPublicConfig(): PublicMagpiePluginConfig;
  updateConfig(patch: MagpiePluginConfigPatch): PublicMagpiePluginConfig;
  resolveEffectiveConnection(override?: { reusePrimaryEndpoint?: boolean }): MagpieEffectiveConnection;
  modelHeaders(endpointBase: string): Record<string, string> | undefined;
  invalidateDashboardCache(): void;
  abortInFlight?(): void;
  handleRoute(
    req: IncomingMessage,
    res: ServerResponse,
    reqUrl: URL,
    options?: MagpiePluginRouteOptions,
  ): Promise<boolean>;
  createMcpToolRuntime(fetchImpl?: typeof fetch): ExtraToolRuntime | null;
}

export type MagpiePluginConfigPort = Pick<MagpiePluginAdapter, 'getPublicConfig' | 'updateConfig'>;

export function wrapStreamTurnWithLiveMagpieHeaders(
  baseStreamTurn: WireStreamFn,
  magpiePlugin: Pick<MagpiePluginAdapter, 'modelHeaders'> | undefined,
  endpointBase: string,
): WireStreamFn {
  if (!magpiePlugin) return baseStreamTurn;
  return (wireReq) => {
    const liveHeaders = magpiePlugin.modelHeaders(wireReq.endpointBase || endpointBase);
    if (!liveHeaders) return baseStreamTurn(wireReq);
    return baseStreamTurn({
      ...wireReq,
      extraHeaders: { ...liveHeaders, ...wireReq.extraHeaders },
    });
  };
}

export interface MagpiePluginAdapterFactoryContext {
  dataDir?: string;
  productStore: ProductStore;
  fallbackMagpieUrl?: string;
}

export type MagpiePluginAdapterFactory = (ctx: MagpiePluginAdapterFactoryContext) => MagpiePluginAdapter;

export interface BuiltinMagpiePluginAdapterOptions extends MagpiePluginAdapterFactoryContext {
  store?: MagpiePluginStore;
}

export interface MagpieCutoverGateMilestone {
  readonly id: 'agenthub_a1_a2_a3_synced' | 'agenthub_plugins_p2_merged' | 'parity_matrix_green';
  readonly required: true;
  readonly summary: string;
  readonly verificationEvidence: string;
}

/**
 * Explicit 3-milestone cutover gate required before switching `apps/server/src/index.ts` to the
 * official `agenthub-plugins` Magpie adapter or deleting built-in Magpie server/package files.
 */
export const MAGPIE_CUTOVER_GATE_CHECKLIST: readonly MagpieCutoverGateMilestone[] = [
  {
    id: 'agenthub_a1_a2_a3_synced',
    required: true,
    summary:
      'Upstream xiaoran7/agenthub A1 capability manifests, A2 dynamic lifecycle, and A3 permission gates are merged on main and synced into vendor/agenthub.',
    verificationEvidence: 'npm run sync:agenthub updates agenthub-compat.json and npm run verify:agenthub-compat passes.',
  },
  {
    id: 'agenthub_plugins_p2_merged',
    required: true,
    summary:
      'Official P2 Magpie gateway plugin is merged on xiaoran7/agenthub-plugins main with a verified contract.',
    verificationEvidence: 'Merged official plugin revision referenced by the cutover PR with zero speculative shims.',
  },
  {
    id: 'parity_matrix_green',
    required: true,
    summary:
      'Reusable Magpie plugin adapter parity contract suite passes 100% across uninstalled, migrate, disable, and reinstall lifecycle scenarios plus read-only :3425 and same-origin credential invariants.',
    verificationEvidence:
      'runMagpiePluginAdapterParitySuite passes 100% on the official adapter and full npm run verify is green.',
  },
];

export function createBuiltinMagpiePluginAdapter(
  options: BuiltinMagpiePluginAdapterOptions,
): MagpiePluginAdapter {
  const store =
    options.store ??
    new MagpiePluginStore({
      dataDir: options.dataDir,
      productStore: options.productStore,
      fallbackMagpieUrl: options.fallbackMagpieUrl,
    });

  const activeControllers = new Set<AbortController>();
  let lifecycleController = new AbortController();
  const abortInFlight = (): void => {
    const prevLifecycle = lifecycleController;
    lifecycleController = new AbortController();
    prevLifecycle.abort();
    for (const controller of Array.from(activeControllers)) {
      controller.abort();
    }
    activeControllers.clear();
  };

  return {
    adapterId: 'builtin-magpie',
    getPublicConfig: () => store.getPublicConfig(),
    updateConfig: (patch) => {
      const updated = store.updateConfig(patch);
      if (!updated.enabled) abortInFlight();
      return updated;
    },
    resolveEffectiveConnection: (override) => store.resolveEffectiveConnection(override),
    modelHeaders: (endpointBase) => store.modelHeaders(endpointBase),
    invalidateDashboardCache: () => invalidateMagpieDashboardCache(store),
    abortInFlight,
    handleRoute: (req, res, reqUrl, routeOptions) => {
      const controller = new AbortController();
      activeControllers.add(controller);
      const onResClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once('close', onResClose);
      return handleMagpiePluginRoute(req, res, reqUrl, {
        magpiePluginStore: store,
        getCurrentStore: routeOptions?.getCurrentStore,
        fetchImpl: routeOptions?.fetchImpl,
        signal: controller.signal,
        lifecycleSignal: lifecycleController.signal,
        onConfigChanged: () => {
          if (!store.getRawConfig().enabled) abortInFlight();
          routeOptions?.onConfigChanged?.();
        },
      }).finally(() => {
        res.off('close', onResClose);
        activeControllers.delete(controller);
      });
    },
    createMcpToolRuntime: (fetchImpl) => createMagpieMcpToolRuntime(store, fetchImpl),
  };
}
