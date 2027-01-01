/**
 * Osmat v2.4.8 — Cloud-Only Read-Only Magpie `:3425` Plugin HTTP Routes (`routes-magpie-plugin.ts`).
 * - Exposes `/v1/plugins/magpie/{config,probe,dashboard,models,statusline,quotas,quotas/refresh,accounts,usage,usage/requests,concurrency,limit,route,trace,mcp,mcp/call}`.
 * - Strictly proxies read/telemetry/MCP `:3425` endpoints via `@osmat/plugins` `MagpieCloudClient`.
 * - Zero writes to `:3430` control server; zero local Magpie process spawning.
 * - Enforces same-origin secret isolation on `/probe` overrides (never forwards stored keys to an override URL of a different origin).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MagpiePluginConfigPatch } from '@osmat/protocol';
import { MagpieCloudClient, MagpieCloudError, describeFetchError } from '@osmat/plugins';
import type { MagpieEffectiveConnection } from './magpie-plugin-adapter.js';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { HttpPayloadError, hasSameUrlOrigin, isMaskedApiKeyPlaceholder, readJsonBody, sendJson } from './routes-v2.js';

export interface MagpiePluginProbeTarget {
  baseUrl: string;
  apiKey: string;
  cfClientId: string;
  cfClientSecret: string;
}

export interface MagpiePluginTransportResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface MagpiePluginRouteContext {
  magpiePluginStore: MagpiePluginStore;
  getCurrentStore?: () => MagpiePluginStore | undefined;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  lifecycleSignal?: AbortSignal;
  onConfigChanged?: () => void;
  probeTransport?: (target: MagpiePluginProbeTarget) => Promise<MagpiePluginTransportResponse>;
  modelsTransport?: (connection: MagpieEffectiveConnection) => Promise<MagpiePluginTransportResponse>;
}

const PROBE_DISABLED_MESSAGE = 'Magpie 云网关插件尚未启用，请先启用插件或显式提供探测地址。';
const ROUTE_DISABLED_MESSAGE = 'Magpie 云网关插件尚未启用，请先在「设置 -> Magpie 网关」开启。';

function ensureCurrentStore(res: ServerResponse, ctx: MagpiePluginRouteContext): boolean {
  if (!ctx.getCurrentStore) return true;
  const current = ctx.getCurrentStore();
  if (current === ctx.magpiePluginStore) return true;
  if (!current) {
    sendJson(res, 404, {
      ok: false,
      code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
      error: 'MAGPIE_PLUGIN_NOT_INSTALLED',
      message: 'Magpie plugin is not installed.',
    });
    return false;
  }
  sendJson(res, 409, {
    ok: false,
    code: 'MAGPIE_PLUGIN_INSTANCE_STALE',
    error: 'MAGPIE_PLUGIN_INSTANCE_STALE',
    message: 'Magpie plugin was reinstalled while the request was in flight; retry against the new instance.',
  });
  return false;
}

function ensureLifecycleActiveAfterAwait(
  res: ServerResponse,
  ctx: MagpiePluginRouteContext,
  options: { requireEnabled: boolean; disabledMessage: string },
): boolean {
  if (res.writableEnded || res.destroyed) return false;
  if (!ensureCurrentStore(res, ctx)) return false;
  if (options.requireEnabled && !ctx.magpiePluginStore.getRawConfig().enabled) {
    sendJson(res, 403, {
      ok: false,
      code: 'MAGPIE_PLUGIN_DISABLED',
      error: 'MAGPIE_PLUGIN_DISABLED',
      enabled: false,
      message: options.disabledMessage,
    });
    return false;
  }
  return true;
}

function sendMagpieError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpPayloadError) {
    sendJson(res, err.statusCode, { ok: false, error: err.errorCode, code: err.errorCode, message: err.message });
    return;
  }
  if (err instanceof MagpieCloudError) {
    sendJson(res, err.status, {
      ok: false,
      error: err.errorCode,
      code: err.errorCode,
      ...(err.causeCode ? { causeCode: err.causeCode } : {}),
      heldKey: err.isHeldKey,
      message: err.message,
    });
    return;
  }
  const info = describeFetchError(err);
  sendJson(res, 502, {
    ok: false,
    error: 'MAGPIE_GATEWAY_UNREACHABLE',
    code: 'MAGPIE_GATEWAY_UNREACHABLE',
    causeCode: info.code,
    message: info.detail,
  });
}

function summarizeProbeFailure(results: PromiseSettledResult<unknown>[]): { causeCode?: string; detail?: string } {
  let networkFallback: { causeCode?: string; detail?: string } | null = null;
  for (const r of results) {
    if (r.status !== 'rejected') continue;
    const reason = r.reason;
    if (reason instanceof MagpieCloudError) {
      if (reason.status >= 400 && reason.status < 500) {
        return { causeCode: reason.errorCode || `HTTP_${reason.status}`, detail: `HTTP ${reason.status}: ${reason.message}` };
      }
      if (!networkFallback) {
        networkFallback = { causeCode: reason.causeCode ?? reason.errorCode, detail: reason.message };
      }
    } else if (!networkFallback) {
      const info = describeFetchError(reason);
      networkFallback = { causeCode: info.code, detail: info.detail };
    }
  }
  return networkFallback ?? {};
}

function createConfiguredClient(ctx: MagpiePluginRouteContext): MagpieCloudClient {
  const eff = ctx.magpiePluginStore.resolveEffectiveConnection();
  return new MagpieCloudClient({
    baseUrl: eff.baseUrl,
    apiKey: eff.apiKey,
    cfClientId: eff.cfClientId,
    cfClientSecret: eff.cfClientSecret,
    fetchImpl: createProxyAwareServerFetch(ctx.fetchImpl),
  });
}

interface DashboardCacheState {
  generation: number;
  cache: Map<string, { at: number; data: Record<string, unknown> }>;
  inFlight: Map<string, Promise<Record<string, unknown>>>;
}

const DASHBOARD_CACHE_TTL_MS = 8_000;
const dashboardCacheStates = new WeakMap<MagpiePluginStore, DashboardCacheState>();

function getDashboardCacheState(store: MagpiePluginStore): DashboardCacheState {
  let state = dashboardCacheStates.get(store);
  if (!state) {
    state = {
      generation: 0,
      cache: new Map(),
      inFlight: new Map(),
    };
    dashboardCacheStates.set(store, state);
  }
  return state;
}

export function invalidateMagpieDashboardCache(store?: MagpiePluginStore): void {
  if (!store) return;
  const state = dashboardCacheStates.get(store);
  if (!state) return;
  state.generation += 1;
  state.cache.clear();
  state.inFlight.clear();
}

export async function handleMagpiePluginRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  ctx: MagpiePluginRouteContext,
): Promise<boolean> {
  const { pathname, searchParams } = reqUrl;
  if (!pathname.startsWith('/v1/plugins/magpie')) return false;
  const method = (req.method ?? 'GET').toUpperCase();

  // 1. Plugin Config Read / Patch
  if (method === 'GET' && pathname === '/v1/plugins/magpie/config') {
    sendJson(res, 200, { ok: true, config: ctx.magpiePluginStore.getPublicConfig() });
    return true;
  }

  if ((method === 'PATCH' || method === 'PUT' || method === 'POST') && pathname === '/v1/plugins/magpie/config') {
    try {
      const body = await readJsonBody(req);
      const rawApiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      const rawCfSecret = typeof body.cfClientSecret === 'string' ? body.cfClientSecret : '';
      const patch: MagpiePluginConfigPatch = {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.reusePrimaryEndpoint === 'boolean' ? { reusePrimaryEndpoint: body.reusePrimaryEndpoint } : {}),
        ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
        ...(rawApiKey && !isMaskedApiKeyPlaceholder(rawApiKey) ? { apiKey: rawApiKey } : {}),
        ...(body.clearApiKey === true ? { clearApiKey: true } : {}),
        ...(typeof body.cfClientId === 'string' ? { cfClientId: body.cfClientId } : {}),
        ...(rawCfSecret && !isMaskedApiKeyPlaceholder(rawCfSecret) ? { cfClientSecret: rawCfSecret } : {}),
        ...(body.clearCfSecret === true ? { clearCfSecret: true } : {}),
        ...(typeof body.pinnedAccount === 'string' ? { pinnedAccount: body.pinnedAccount } : {}),
        ...(body.pinnedAccountExplicit === true ? { pinnedAccountExplicit: true } : {}),
        ...(Array.isArray(body.enabledMcpServers) ? { enabledMcpServers: body.enabledMcpServers as string[] } : {}),
      };
      if (!ensureCurrentStore(res, ctx)) return true;
      const updated = ctx.magpiePluginStore.updateConfig(patch);
      invalidateMagpieDashboardCache(ctx.magpiePluginStore);
      ctx.onConfigChanged?.();
      sendJson(res, 200, { ok: true, config: updated });
    } catch (err) {
      sendMagpieError(res, err);
    }
    return true;
  }

  // 2. Live Connectivity Probe (supports draft URL/key override with strict same-origin secret isolation)
  if (method === 'POST' && pathname === '/v1/plugins/magpie/probe') {
    let requireEnabledForProbe = false;
    try {
      const body = await readJsonBody(req);
      if (!ensureCurrentStore(res, ctx)) return true;
      const rawCfg = ctx.magpiePluginStore.getRawConfig();
      const rawDraftBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
      requireEnabledForProbe = body.reusePrimaryEndpoint === true || !rawDraftBase;
      if (requireEnabledForProbe && !rawCfg.enabled) {
        sendJson(res, 403, {
          ok: false,
          code: 'MAGPIE_PLUGIN_DISABLED',
          error: 'MAGPIE_PLUGIN_DISABLED',
          enabled: false,
          message: PROBE_DISABLED_MESSAGE,
        });
        return true;
      }
      const hasReuseOverride = typeof body.reusePrimaryEndpoint === 'boolean';
      const reuseOverride = hasReuseOverride ? { reusePrimaryEndpoint: body.reusePrimaryEndpoint as boolean } : undefined;
      const eff = ctx.magpiePluginStore.resolveEffectiveConnection(reuseOverride);
      const targetBase =
        body.reusePrimaryEndpoint === true
          ? eff.baseUrl
          : body.reusePrimaryEndpoint === false
            ? (rawDraftBase !== undefined ? rawDraftBase : eff.baseUrl)
            : (rawDraftBase || eff.baseUrl);
      const sameOrigin = Boolean(targetBase && eff.baseUrl && hasSameUrlOrigin(targetBase, eff.baseUrl));
      const rawProbeKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const targetKey = body.clearApiKey === true
        ? ''
        : rawProbeKey && !isMaskedApiKeyPlaceholder(rawProbeKey)
          ? rawProbeKey
          : (sameOrigin ? eff.apiKey : '');
      const targetCfId = typeof body.cfClientId === 'string'
        ? body.cfClientId.trim()
        : (sameOrigin ? eff.cfClientId : '');
      const rawProbeCfSecret = typeof body.cfClientSecret === 'string' ? body.cfClientSecret.trim() : undefined;
      const resolvedCfSecret = body.clearCfSecret === true
        ? ''
        : rawProbeCfSecret === undefined
          ? (body.cfClientSecret === undefined && sameOrigin ? eff.cfClientSecret : '')
          : !rawProbeCfSecret
            ? ''
            : isMaskedApiKeyPlaceholder(rawProbeCfSecret)
              ? (sameOrigin ? eff.cfClientSecret : '')
              : rawProbeCfSecret;
      const targetCfSecret = targetCfId ? resolvedCfSecret : '';

      if (ctx.probeTransport) {
        const result = await ctx.probeTransport({
          baseUrl: targetBase,
          apiKey: targetKey,
          cfClientId: targetCfId,
          cfClientSecret: targetCfSecret,
        });
        if (!ensureLifecycleActiveAfterAwait(res, ctx, { requireEnabled: requireEnabledForProbe, disabledMessage: PROBE_DISABLED_MESSAGE })) {
          return true;
        }
        sendJson(res, result.status, result.body);
        return true;
      }

      const client = new MagpieCloudClient({
        baseUrl: targetBase,
        apiKey: targetKey,
        cfClientId: targetCfId,
        cfClientSecret: targetCfSecret,
        fetchImpl: createProxyAwareServerFetch(ctx.fetchImpl),
      });
      const probeResults = await Promise.allSettled([
        client.probeHello(ctx.signal),
        client.getKeyLimit(ctx.signal),
        client.getStatusline(ctx.signal),
        client.listModels({ timeoutMs: 6_000, signal: ctx.signal }),
      ]);
      if (!ensureLifecycleActiveAfterAwait(res, ctx, { requireEnabled: requireEnabledForProbe, disabledMessage: PROBE_DISABLED_MESSAGE })) {
        return true;
      }
      const [helloRes, limitRes, statusRes, modelsRes] = probeResults;
      const hello = helloRes.status === 'fulfilled' ? helloRes.value : null;
      const limit = limitRes.status === 'fulfilled' ? limitRes.value : null;
      const statusline = statusRes.status === 'fulfilled' ? statusRes.value : null;
      const modelsCount = modelsRes.status === 'fulfilled' ? modelsRes.value.length : (hello?.modelsCount ?? 0);
      const heldKey = Boolean(
        (limit && (limit.held || limit.full === false)) ||
          (statusRes.status === 'rejected' && statusRes.reason instanceof MagpieCloudError && statusRes.reason.isHeldKey),
      );
      const reachable = Boolean(hello || limit || statusline || modelsRes.status === 'fulfilled');
      const failure = reachable ? {} : summarizeProbeFailure(probeResults);
      sendJson(res, reachable ? 200 : 502, {
        ok: reachable,
        baseUrl: client.getBaseUrl(),
        hello,
        limit,
        statusline,
        modelsCount,
        heldKey,
        ...(!reachable
          ? {
              error: 'MAGPIE_GATEWAY_UNREACHABLE',
              ...(failure.causeCode ? { causeCode: failure.causeCode } : {}),
              message: failure.detail
                ? `无法连通该 Magpie 网关地址：${failure.detail}`
                : '无法连通该 Magpie 网关地址，请检查网络或鉴权。',
            }
          : {}),
      });
    } catch (err) {
      if (!ensureLifecycleActiveAfterAwait(res, ctx, { requireEnabled: requireEnabledForProbe, disabledMessage: PROBE_DISABLED_MESSAGE })) {
        return true;
      }
      sendMagpieError(res, err);
    }
    return true;
  }

  // Enforce current store, `rawCfg.enabled`, and origin binding on all proxy routes (except `/config` and `/probe` above)
  if (!ensureCurrentStore(res, ctx)) return true;
  const rawCfg = ctx.magpiePluginStore.getRawConfig();
  if (!rawCfg.enabled) {
    sendJson(res, 403, {
      ok: false,
      code: 'MAGPIE_PLUGIN_DISABLED',
      error: 'MAGPIE_PLUGIN_DISABLED',
      enabled: false,
      message: ROUTE_DISABLED_MESSAGE,
    });
    return true;
  }

  const ensureProxyActive = (): boolean =>
    ensureLifecycleActiveAfterAwait(res, ctx, { requireEnabled: true, disabledMessage: ROUTE_DISABLED_MESSAGE });

  try {
    const activeConnection = ctx.magpiePluginStore.resolveEffectiveConnection();
    if (activeConnection.baseUrl && !activeConnection.originBound) {
      throw new MagpieCloudError(409, 'MAGPIE_ORIGIN_CHANGED', 'Confirm the new gateway in Magpie settings.');
    }

    // 3. Aggregated Read-Only Dashboard Snapshot (TTL + single-flight coalesced)
    if (method === 'GET' && pathname === '/v1/plugins/magpie/dashboard') {
      const eff = activeConnection;
      if (!eff.baseUrl) {
        sendJson(res, 200, {
          ok: false,
          configured: false,
          enabled: rawCfg.enabled,
          probedAt: new Date().toISOString(),
          effectiveBaseUrl: '',
          heldKeyMode: false,
          degradedEndpoints: [],
        });
        return true;
      }
      const state = getDashboardCacheState(ctx.magpiePluginStore);
      const window = searchParams.get('window')?.trim() || '24h';
      const forceRefresh = searchParams.get('refresh') === '1';
      const credDigest = createHash('sha256')
        .update(`${eff.apiKey}|${eff.cfClientId}|${eff.cfClientSecret}`)
        .digest('hex')
        .slice(0, 16);
      const cacheKey = `${eff.baseUrl}|${credDigest}|${window}|${rawCfg.enabled ? 1 : 0}`;
      if (!forceRefresh) {
        const hit = state.cache.get(cacheKey);
        if (hit && Date.now() - hit.at < DASHBOARD_CACHE_TTL_MS) {
          sendJson(res, 200, hit.data);
          return true;
        }
        const pending = state.inFlight.get(cacheKey);
        if (pending) {
          const data = await pending;
          if (!ensureProxyActive()) return true;
          sendJson(res, 200, data);
          return true;
        }
      } else {
        state.generation += 1;
        state.cache.delete(cacheKey);
        state.inFlight.delete(cacheKey);
      }
      const capturedGeneration = state.generation;
      const dashboardSignal = ctx.lifecycleSignal ?? ctx.signal;
      const client = createConfiguredClient(ctx);
      const tracked = client
        .fetchDashboardSnapshot(window, dashboardSignal)
        .then((snapshot) => {
          const payload: Record<string, unknown> = { ...snapshot, enabled: rawCfg.enabled };
          const stillCurrent = !ctx.getCurrentStore || ctx.getCurrentStore() === ctx.magpiePluginStore;
          if (
            payload.ok &&
            state.generation === capturedGeneration &&
            stillCurrent &&
            ctx.magpiePluginStore.getRawConfig().enabled &&
            !dashboardSignal?.aborted
          ) {
            state.cache.set(cacheKey, { at: Date.now(), data: payload });
            if (state.cache.size > 8) {
              const oldest = state.cache.keys().next().value;
              if (oldest !== undefined) state.cache.delete(oldest);
            }
          }
          return payload;
        })
        .finally(() => {
          if (state.inFlight.get(cacheKey) === tracked) state.inFlight.delete(cacheKey);
        });
      state.inFlight.set(cacheKey, tracked);
      const data = await tracked;
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, data);
      return true;
    }

    // 4. Granular Read-Only Gateway Proxy Endpoints
    if (method === 'GET' && pathname === '/v1/plugins/magpie/models') {
      if (ctx.modelsTransport) {
        const result = await ctx.modelsTransport(activeConnection);
        if (!ensureProxyActive()) return true;
        sendJson(res, result.status, result.body);
        return true;
      }
      const client = createConfiguredClient(ctx);
      const models = await client.listModels({ signal: ctx.signal });
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, { ok: true, count: models.length, models });
      return true;
    }

    const client = createConfiguredClient(ctx);

    if (method === 'GET' && pathname === '/v1/plugins/magpie/statusline') {
      const statusline = await client.getStatusline(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, { ok: true, statusline });
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/quotas') {
      const quotas = await client.getQuotaCards(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, quotas);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/quotas/refresh') {
      const quotas = await client.refreshQuotas(ctx.signal);
      if (!ensureProxyActive()) return true;
      invalidateMagpieDashboardCache(ctx.magpiePluginStore);
      sendJson(res, 200, quotas);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/accounts') {
      const accounts = await client.getAccounts(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, { ok: true, accounts });
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/usage') {
      const window = searchParams.get('window')?.trim() || '24h';
      const usage = await client.getUsage(window, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, usage);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/usage/requests') {
      const limit = Number(searchParams.get('limit') ?? 30) || 30;
      const cursor = searchParams.get('cursor') ?? undefined;
      const model = searchParams.get('model') ?? undefined;
      const page = await client.getUsageRequests({ limit, cursor, model, signal: ctx.signal });
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, page);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/usage/requests') {
      const body = await readJsonBody(req);
      if (!ensureProxyActive()) return true;
      const page = await client.queryUsageRequests(body, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, page);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/concurrency') {
      const concurrency = await client.getConcurrency(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, concurrency);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/limit') {
      const limit = await client.getKeyLimit(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, limit);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/route') {
      const session = searchParams.get('session')?.trim() || '';
      if (!session) {
        sendJson(res, 400, { ok: false, error: 'missing_session', message: 'Query parameter `session` is required.' });
        return true;
      }
      const route = await client.getSessionRoute(session, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, route);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/trace') {
      const limit = Number(searchParams.get('limit') ?? 30) || 30;
      const trace = await client.getTrace(limit, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, trace);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/magpie/mcp') {
      const servers = await client.listMcpServers(ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, 200, { ok: true, servers });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/mcp/tools') {
      const body = await readJsonBody(req);
      if (!ensureProxyActive()) return true;
      const server = typeof body.server === 'string' ? body.server.trim() : '';
      if (!server) {
        sendJson(res, 400, { ok: false, error: 'invalid_mcp_server', message: 'Field `server` is required.' });
        return true;
      }
      if (!ctx.magpiePluginStore.getRawConfig().enabledMcpServers.includes(server)) {
        sendJson(res, 403, {
          ok: false,
          code: 'MAGPIE_MCP_SERVER_NOT_ENABLED',
          error: 'MAGPIE_MCP_SERVER_NOT_ENABLED',
          message: `MCP server "${server}" is not enabled in Magpie plugin settings.`,
        });
        return true;
      }
      const listed = await client.listMcpTools(server, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, listed.ok ? 200 : 502, listed);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/mcp/call') {
      const body = await readJsonBody(req);
      if (!ensureProxyActive()) return true;
      const server = typeof body.server === 'string' ? body.server.trim() : '';
      const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
      const args = body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : {};
      if (!server || !tool) {
        sendJson(res, 400, { ok: false, error: 'invalid_mcp_call', message: 'Fields `server` and `tool` are required.' });
        return true;
      }
      if (!ctx.magpiePluginStore.getRawConfig().enabledMcpServers.includes(server)) {
        sendJson(res, 403, {
          ok: false,
          code: 'MAGPIE_MCP_SERVER_NOT_ENABLED',
          error: 'MAGPIE_MCP_SERVER_NOT_ENABLED',
          message: `MCP server "${server}" is not enabled in Magpie plugin settings.`,
        });
        return true;
      }
      const result = await client.callMcpTool(server, tool, args, ctx.signal);
      if (!ensureProxyActive()) return true;
      sendJson(res, result.ok ? 200 : 502, result);
      return true;
    }
  } catch (err) {
    if (!ensureProxyActive()) return true;
    sendMagpieError(res, err);
    return true;
  }

  return false;
}
