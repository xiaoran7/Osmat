/**
 * Real AgentHub Remote v3 Gateway Proxy & Local Workspace Routes (`routes-agenthub-v3.ts`).
 * - `/v3/remote/*`: Proxies directly to a real configured AgentHub Gateway (`xiaoran7/agenthub`, MIT).
 *   Zero fake `local-host` runners or mock fleets; returns `503 AGENTHUB_NOT_CONFIGURED` when unconfigured.
 * - `/v1/agenthub/status|login|logout|overview`: Manages real external AgentHub Gateway connection.
 * - `/v1/workspaces/*`: Osmat's own strictly registered local workspace browser.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { findBuiltinModelMatch, getDefaultModelCatalog } from '@osmat/plugins';
import { normalizeRemoteV3Path, stripOsmatTokenFromSearch, type AgentHubGatewayClient } from './agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import { findAntigravitySwarmForConversation, listAntigravitySwarms } from './antigravity-swarm.js';
import type { CrossDeviceBridge } from './cross-device-bridge.js';
import { handleDesktopPresenceRoute, type DesktopActivityTracker } from './desktop-activity-tracker.js';
import type { DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import { rejectUntrustedOrigin } from './http-security.js';
import { isRemoteWorkspaceId, type LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { tryHandleLocalRunnerFsRoute } from './local-runner-fs.js';
import { buildGatewayDegradationMeta, listOsmatSessionCandidates } from './local-runner-merge.js';
import { withLocalClaudeEfforts } from './local-runner-models.js';
import {
  isSyntheticLocalRunnerId,
  normalizeCommandReceiptResponse,
  syntheticRunnerUnavailableResult,
} from './local-runner-protocol.js';
import {
  isFallbackMagpieAllowed,
  resolveFallbackMagpieUrl,
  resolveGatewayAdapter,
  type GatewayAdapterLifecycleSource,
} from './gateway-adapter-resolver.js';
import type { MagpiePluginAdapter } from './magpie-plugin-adapter.js';
import type { ProductStore } from './product-store.js';
import { readJsonFileSafe } from './product-store-io.js';
import {
  buildAgentHubOverviewPayload,
  extractRemoteV3RunnerId,
  handleCrossDeviceRoute,
  handleDesktopSystemStatusRoute,
  handleRemoteRunnerSystemRoute,
  mergeProxyHeaders,
  sendAccountChangedUnauthenticated,
  sendFencedAgentHubOverviewResponse,
  sendFencedAgentHubStatusResponse,
  withClientAbort,
} from './routes-agenthub-v3-helpers.js';
import { discoverMagpieModelsReadOnly, hasSameUrlOrigin, readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import { handleWorkspaceRoute } from './routes-workspaces.js';
import {
  enrichRunnerAccountBindingStatus,
  handleDesktopRunnerAutoBindRoute,
  sendLoginSuperseded,
  tryAutoBindRunnerAfterLogin,
} from './runner-bind-helpers.js';
import type { OsmatHubStore } from './store.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';

const LOCAL_FALLBACK_CLOUD_TIMEOUT_MS = 2_500;
const READ_ONLY_DESKTOP_ACTIONS = new Set(['capture', 'screen_info', 'list_windows', 'clipboard_get']);

function sendSyntheticRunnerUnavailable(res: ServerResponse): true {
  const unavailable = syntheticRunnerUnavailableResult();
  if (!res.writableEnded) sendJson(res, unavailable.status, unavailable.body);
  return true;
}

export interface AgentHubRouteContext {
  workspaceBrowser: RegisteredWorkspaceBrowser;
  agentHubClient: AgentHubGatewayClient;
  runnerSidecar: AgentHubRunnerSidecarManager;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  systemTelemetry?: DesktopSystemTelemetryService;
  desktopActivity?: DesktopActivityTracker;
  crossDeviceBridge?: CrossDeviceBridge;
  productStore: ProductStore;
  store?: OsmatHubStore;
  magpiePlugin?: MagpiePluginAdapter;
  magpieLifecycle?: GatewayAdapterLifecycleSource;
  magpieUrl?: string;
  fetchImpl?: typeof fetch;
}

function buildFallbackOsmatModel(
  defaultModelId: string | undefined,
  store?: OsmatHubStore,
): Array<Record<string, unknown>> {
  const cleanId = (defaultModelId ?? '').trim();
  if (!cleanId) return [];
  const builtin = findBuiltinModelMatch(
    getDefaultModelCatalog(store?.getDiyProfile().tierOverrides),
    cleanId,
  );
  return [
    {
      id: cleanId,
      name: cleanId,
      display_name: builtin?.displayName || cleanId,
      ...(builtin
        ? {
            context_window: builtin.contextWindow,
            supported_reasoning_levels: [...builtin.supportedEfforts],
          }
        : {}),
      is_default: true,
    },
  ];
}

async function resolveLiveOsmatModels(ctx: AgentHubRouteContext): Promise<Array<Record<string, unknown>>> {
  const settings = ctx.productStore.getSettings();
  const allowFallbackMagpie = isFallbackMagpieAllowed(ctx.magpieLifecycle, ctx.magpieUrl);
  const baseRaw = settings.upstreamBaseUrl?.trim() || resolveFallbackMagpieUrl(ctx.magpieLifecycle, ctx.magpieUrl);
  if (!baseRaw.trim() || !ctx.store) {
    return buildFallbackOsmatModel(settings.defaultModelId, ctx.store);
  }
  try {
    const endpointBase = resolveEffectiveUpstreamBase(baseRaw);
    const sameOriginWithSaved = Boolean(
      settings.upstreamBaseUrl.trim() && hasSameUrlOrigin(endpointBase, settings.upstreamBaseUrl),
    );
    const apiKey = sameOriginWithSaved ? settings.upstreamApiKey.trim() : '';
    const gatewayAdapter = resolveGatewayAdapter(ctx.magpiePlugin, endpointBase, ctx.magpieLifecycle);
    const discovered = await discoverMagpieModelsReadOnly(ctx.store, baseRaw, apiKey, ctx.fetchImpl, {
      gatewayAdapter,
      skipEnvFallback: !allowFallbackMagpie,
    });
    if (!discovered.fallbackUsed && discovered.models.length > 0) {
      return discovered.models.map((m) => ({
        id: m.id,
        name: m.id,
        display_name: m.displayName || m.id,
        context_window: m.contextWindow,
        is_default: m.id === settings.defaultModelId,
        supported_reasoning_levels: m.supportedEfforts,
      }));
    }
  } catch { /* fall through */ }
  return buildFallbackOsmatModel(settings.defaultModelId, ctx.store);
}

export async function handleEmbeddedAgentHubRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  ctx: AgentHubRouteContext,
): Promise<boolean> {
  const { pathname, search } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const { workspaceBrowser, agentHubClient, runnerSidecar } = ctx;

  // =========================================================================
  // 0. Desktop Real `agenthub-runner` Sidecar Lifecycle (`/v1/desktop/agenthub-runner/*`)
  // =========================================================================

  if (method === 'GET' && pathname === '/v1/desktop/system-status') {
    return handleDesktopSystemStatusRoute(res, reqUrl, ctx);
  }

  if (await handleDesktopPresenceRoute(req, res, pathname, method, ctx)) return true;

  if (method === 'GET' && pathname === '/v1/antigravity/swarms') {
    const swarms = await listAntigravitySwarms();
    sendJson(res, 200, { ok: true, swarms });
    return true;
  }

  const swarmMatch = method === 'GET' ? /^\/v1\/antigravity\/swarm\/([^/]+)$/.exec(pathname) : null;
  if (swarmMatch) {
    const conversationId = decodeURIComponent(swarmMatch[1]!);
    const swarm = await findAntigravitySwarmForConversation(conversationId);
    sendJson(res, 200, { ok: true, swarm });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/osmat-runner/local-sessions') {
    const candidates = listOsmatSessionCandidates(ctx.productStore);
    sendJson(res, 200, {
      ok: true,
      provider: 'osmat',
      count: candidates.length,
      sessions: candidates,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/osmat-runner/models') {
    const models = await resolveLiveOsmatModels(ctx);
    sendJson(res, 200, { ok: true, provider: 'osmat', count: models.length, models });
    return true;
  }

  if (
    method === 'GET' &&
    (pathname === '/v1/desktop/osmat-runner/status' || pathname === '/v1/desktop/agenthub-runner/status')
  ) {
    const status = enrichRunnerAccountBindingStatus(await runnerSidecar.getStatus(), ctx);
    sendJson(res, 200, { ok: true, runner: status });
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/migrate-legacy' || pathname === '/v1/desktop/agenthub-runner/migrate-legacy')
  ) {
    const migrated = runnerSidecar.migrateLegacyConfig();
    ctx.localRunnerDirect?.invalidateRunnerStatusCache();
    const status = enrichRunnerAccountBindingStatus(await runnerSidecar.getStatus(true), ctx);
    sendJson(res, 200, {
      ...migrated,
      runner: status,
      message:
        migrated.migratedFiles.length > 0
          ? `已无损迁移 ${migrated.migratedFiles.length} 项配置至 ~/.Osmat/runner/`
          : '~/.Osmat/runner/ 已是最新配置，无需迁移',
    });
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/start' || pathname === '/v1/desktop/agenthub-runner/start')
  ) {
    const body = await readJsonBody(req);
    let workspaceDir: string | undefined;
    if (typeof body.workspacePath === 'string' && body.workspacePath.trim()) {
      const registered = workspaceBrowser.resolveRegisteredWorkspacePath(body.workspacePath.trim());
      if (!registered) {
        sendJson(res, 403, {
          ok: false,
          error: 'workspace_not_registered',
          code: 'workspace_not_registered',
          message: 'Workspace path is not registered.',
        });
        return true;
      }
      workspaceDir = registered;
    }
    const outcome = await runnerSidecar.start(workspaceDir);
    ctx.localRunnerDirect?.invalidateRunnerStatusCache();
    sendJson(res, outcome.statusCode, {
      ok: outcome.ok,
      runner: enrichRunnerAccountBindingStatus(outcome.status, ctx),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.message ? { message: outcome.message } : {}),
    });
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/auto-bind' || pathname === '/v1/desktop/agenthub-runner/auto-bind')
  ) {
    return handleDesktopRunnerAutoBindRoute(req, res, ctx);
  }

  if (await handleCrossDeviceRoute(req, res, pathname, method, ctx)) return true;

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/stop' || pathname === '/v1/desktop/agenthub-runner/stop')
  ) {
    const outcome = await runnerSidecar.stop();
    ctx.localRunnerDirect?.invalidateRunnerStatusCache();
    sendJson(res, outcome.statusCode, {
      ok: outcome.ok,
      runner: enrichRunnerAccountBindingStatus(outcome.status, ctx),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.message ? { message: outcome.message } : {}),
    });
    return true;
  }

  // =========================================================================
  // 1. Real External AgentHub Gateway Connection & Auth (`/v1/agenthub/*`)
  // =========================================================================

  if (method === 'GET' && pathname === '/v1/agenthub/status') {
    const gen = agentHubClient.loginGeneration;
    const summary = agentHubClient.getStatusSummary();
    if (!summary.configured) {
      sendJson(res, 200, {
        ok: true,
        configured: false,
        connected: false,
        baseUrl: '',
        hasAuth: false,
        code: 'AGENTHUB_NOT_CONFIGURED',
      });
      return true;
    }
    return withClientAbort(res, async (signal) => {
      if (signal.aborted) return true;
      const probe = await agentHubClient.proxyJson('GET', '/v3/remote/sessions', undefined, {
        timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS,
        maxRetries: 0,
        signal,
      });
      if (signal.aborted) return true;
      if (gen !== agentHubClient.loginGeneration || probe.status === 499) {
        return sendFencedAgentHubStatusResponse(res, agentHubClient);
      }
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, {
          ok: true,
          configured: true,
          connected: probe.ok,
          baseUrl: summary.baseUrl,
          hasAuth: summary.hasAuth,
          statusCode: probe.status,
          ...(probe.code ? { code: probe.code } : {}),
          ...(!probe.ok && probe.retryAfterMs !== undefined ? { retryAfterMs: probe.retryAfterMs } : {}),
          ...(!probe.ok && typeof probe.body.causeCode === 'string' ? { causeCode: probe.body.causeCode } : {}),
          ...(!probe.ok && typeof probe.body.message === 'string' ? { message: probe.body.message } : {}),
          runnersCount: Array.isArray(probe.body.runners) ? probe.body.runners.length : 0,
          sessionsCount: Array.isArray(probe.body.sessions) ? probe.body.sessions.length : 0,
        }, mergeProxyHeaders(probe));
      }
      return true;
    });
  }

  if (method === 'POST' && pathname === '/v1/agenthub/login') {
    const body = await readJsonBody(req);
    const pending = agentHubClient.login({
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      email: typeof body.email === 'string' ? body.email : '',
      password: typeof body.password === 'string' ? body.password : '',
      cfClientId: typeof body.cfClientId === 'string' ? body.cfClientId : undefined,
      cfClientSecret: typeof body.cfClientSecret === 'string' ? body.cfClientSecret : undefined,
    });
    const generation = agentHubClient.loginGeneration;
    const outcome = await pending;
    const current = () => generation === agentHubClient.loginGeneration;
    if (current() && outcome.status >= 200 && outcome.status < 300) {
      ctx.localRunnerDirect?.invalidateAccountCaches();
      const summary = agentHubClient.getStatusSummary();
      const boundBaseUrl = summary.baseUrl;
      if (boundBaseUrl) {
        // Best-effort single-sign-on auto-bind of local osmat-runner when installed on desktop
        try {
          await tryAutoBindRunnerAfterLogin(ctx, outcome.body, boundBaseUrl, summary.authFingerprint, current);
        } catch {
          /* best-effort single-sign-on runner sync never fails login */
        }
      }
    }
    if (current()) sendJson(res, outcome.status, outcome.body, mergeProxyHeaders(outcome));
    else sendLoginSuperseded(res);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/agenthub/logout') {
    agentHubClient.logout();
    ctx.localRunnerDirect?.invalidateAccountCaches();
    runnerSidecar.invalidateStatusCache();
    sendJson(res, 200, { ok: true, authenticated: false });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/agenthub/overview') {
    return withClientAbort(res, async (signal) => {
      const gen = agentHubClient.loginGeneration;
      const status = agentHubClient.getStatusSummary();
      const [workspaces, runner, remoteSnap] = await Promise.all([
        workspaceBrowser.listWorkspaces(),
        runnerSidecar.getStatus(),
        status.configured && !signal.aborted
          ? agentHubClient.proxyJson('GET', '/v3/remote/sessions', undefined, {
              timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS,
              maxRetries: 0,
              signal,
            })
          : Promise.resolve(null),
      ]);
      if (signal.aborted) return true;
      if (gen !== agentHubClient.loginGeneration || remoteSnap?.status === 499) {
        return sendFencedAgentHubOverviewResponse(res, agentHubClient, runner, workspaces);
      }
      if (!res.writableEnded && !res.destroyed) {
        sendJson(
          res,
          200,
          buildAgentHubOverviewPayload({
            status,
            remoteSnap,
            runner: enrichRunnerAccountBindingStatus(runner, ctx),
            workspaces,
          }),
          remoteSnap ? mergeProxyHeaders(remoteSnap) : undefined,
        );
      }
      return true;
    });
  }

  // =========================================================================
  // 2. Local Workspace Switcher, Scoped Registration & File Tree Routes
  // =========================================================================

  if (pathname === '/v1/workspaces' || pathname.startsWith('/v1/workspaces/')) {
    if (await handleWorkspaceRoute(req, res, reqUrl, ctx)) return true;
  }

  // =========================================================================
  // 3. Direct Remote v3 Proxy to Real External AgentHub Gateway (`/v3/remote/*`)
  // =========================================================================

  const forwardSearch = stripOsmatTokenFromSearch(search);

  if (pathname === '/v3/remote/stream' && method === 'GET') {
    await agentHubClient.proxySseStream(req, res, forwardSearch);
    return true;
  }

  if (pathname.startsWith('/v3/remote/')) {
    const safePath = normalizeRemoteV3Path(pathname);
    if (!safePath) {
      sendJson(res, 400, {
        ok: false,
        error: 'INVALID_REMOTE_PATH',
        message: 'Path traversal outside /v3/remote/ is forbidden.',
      });
      return true;
    }

    if (method === 'GET' && /^\/v3\/remote\/runners\/[^/]+\/desktop\/stream$/.test(safePath)) {
      if (rejectUntrustedOrigin(req, res)) return true;
      if (isSyntheticLocalRunnerId(extractRemoteV3RunnerId(safePath, reqUrl))) {
        return sendSyntheticRunnerUnavailable(res);
      }
      await agentHubClient.proxySseStream(req, res, forwardSearch, safePath);
      return true;
    }

    const localDirect = ctx.localRunnerDirect;
    const helloMatch = method === 'GET' ? /^\/v3\/remote\/runners\/([^/]+)\/hello$/.exec(safePath) : null;
    // Desktop opens this read alongside the ordinary gateway request. Never forward it upstream.
    if (reqUrl.searchParams.has('osmat_local')) {
      const unavailable = { ok: false, error: 'local_snapshot_unavailable' };
      if (!localDirect || method !== 'GET' || (!helloMatch && safePath !== '/v3/remote/sessions')) {
        sendJson(res, 404, unavailable);
        return true;
      }
      if (safePath === '/v3/remote/sessions' && reqUrl.searchParams.get('osmat_refresh') === '1') {
        localDirect.invalidateRunnerStatusCache();
      }
      const local = helloMatch
        ? await localDirect.enrichRemoteRunnerHelloResponse(
          decodeURIComponent(helloMatch[1]!), 404, unavailable, await resolveLiveOsmatModels(ctx), true,
        )
        : await localDirect.enrichRemoteSessionsResponse(404, unavailable, reqUrl.searchParams.get('osmat_local') === 'live' ? 'live' : true);
      sendJson(res, local.status, { ...local.body, gateway_pending: true });
      return true;
    }
    if (!localDirect && safePath === '/v3/remote/events' && reqUrl.searchParams.get('osmat_snapshot') === '1') {
      sendJson(res, 404, { ok: false, error: 'local_snapshot_unavailable' });
      return true;
    }

    if (localDirect && await tryHandleLocalRunnerFsRoute(req, res, method, safePath, reqUrl, localDirect, workspaceBrowser)) {
      return true;
    }

    // Local-First Direct Dispatch: `Osmat Desktop -> Local osmat-runner (:4200) -> Agent`,
    // while `osmat-runner`'s durable journal syncs events & bindings up to Cloud automatically.
    const cmdMatch = method === 'POST' ? /^\/v3\/remote\/runners\/([^/]+)\/commands$/.exec(safePath) : null;
    if (cmdMatch) {
      const targetRunnerId = decodeURIComponent(cmdMatch[1]!);
      const body = await readJsonBody(req, 30_000, MAX_REMOTE_COMMAND_BYTES);
      return withClientAbort(res, async (signal) => {
        if (signal.aborted) return true;
        const direct = localDirect ? await localDirect.executeCommandDirect(targetRunnerId, body, signal) : null;
        if (direct?.handled) {
          if (!res.writableEnded && !res.destroyed && !signal.aborted) {
            sendJson(res, direct.status, direct.body);
          }
          return true;
        }
        if (signal.aborted) return true;
        if (isSyntheticLocalRunnerId(targetRunnerId)) return sendSyntheticRunnerUnavailable(res);
        const rawCmd = localDirect ? (body.command as Record<string, unknown> | undefined) : undefined;
        if (rawCmd?.action === 'connect' && !isRemoteWorkspaceId(rawCmd.workspace_path)) {
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 400, {
              ok: false,
              error: 'workspace_not_authorized',
              message: '当前会话目录尚未映射为工作站有效工作区标识，请刷新工作站或重试。',
            });
          }
          return true;
        }
        const proxied = await agentHubClient.proxyJson('POST', `${safePath}${forwardSearch}`, body);
        const response = proxied.ok
          ? normalizeCommandReceiptResponse(proxied.status, proxied.body, {
            runnerId: targetRunnerId,
            fallbackHubSessionId: body.hub_session_id,
            fallbackCommandId: body.client_cmd_id,
          })
          : { status: proxied.status, body: proxied.body };
        if (!res.writableEnded && !res.destroyed) {
          sendJson(res, response.status, response.body, mergeProxyHeaders(proxied));
        }
        return true;
      });
    }

    // Merge live local `osmat-runner` status & bindings into `/v3/remote/sessions` (prefetch local in parallel with cloud).
    if (method === 'GET' && safePath === '/v3/remote/sessions' && localDirect) {
      return withClientAbort(res, async (signal) => {
        if (signal.aborted) return true;
        const gen = agentHubClient.loginGeneration;
        const isCurrent = (): boolean => gen === agentHubClient.loginGeneration;
        if (reqUrl.searchParams.get('osmat_refresh') === '1') {
          localDirect.invalidateRunnerStatusCache();
        }
        localDirect.prefetchLightSnapshot();
        const hasLocalFallback = Boolean(await localDirect.resolveLocalRunnerId());
        if (signal.aborted) return true;
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const proxyOpts = hasLocalFallback
          ? { timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS, maxRetries: 0, signal }
          : { signal };
        const proxied = await agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, proxyOpts);
        if (signal.aborted) return true;
        if (proxied.status === 499) {
          if (!res.writableEnded && !res.destroyed) sendJson(res, proxied.status, proxied.body);
          return true;
        }
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const enriched = await localDirect.enrichRemoteSessionsResponse(
          proxied.status,
          proxied.body,
          false,
          proxied.retryAfterMs,
          isCurrent,
          signal,
        );
        if (signal.aborted) return true;
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        if (!res.writableEnded && !res.destroyed) {
          sendJson(
            res,
            enriched.status,
            enriched.body,
            enriched.status === 429 || proxied.status === 429 ? mergeProxyHeaders(proxied) : undefined,
          );
        }
        return true;
      });
    }

    // Merge live local `osmat-runner` discovery (real-time running states) & models into `/hello`.
    if (helloMatch && !localDirect && isSyntheticLocalRunnerId(decodeURIComponent(helloMatch[1]!))) {
      return sendSyntheticRunnerUnavailable(res);
    }
    if (helloMatch && localDirect) {
      const targetRunnerId = decodeURIComponent(helloMatch[1]!);
      return withClientAbort(res, async (signal) => {
        if (signal.aborted) return true;
        const gen = agentHubClient.loginGeneration;
        const isCurrent = (): boolean => gen === agentHubClient.loginGeneration;
        const isSyntheticLocal = isSyntheticLocalRunnerId(targetRunnerId);
        const localMatches = isSyntheticLocal || await localDirect.matchesLocalRunnerId(targetRunnerId);
        if (signal.aborted) return true;
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const unavailable = isSyntheticLocal ? syntheticRunnerUnavailableResult() : null;
        const proxyOpts = localMatches
          ? { timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS, maxRetries: 0, signal }
          : { signal };
        const [proxied, osmatModels] = await Promise.all([
          unavailable ? Promise.resolve(unavailable) : agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, proxyOpts),
          resolveLiveOsmatModels(ctx),
          ...(localMatches ? [localDirect.fetchLiveSnapshot().catch(() => null)] : []),
        ]);
        if (signal.aborted) return true;
        if (proxied.status === 499) {
          if (!res.writableEnded && !res.destroyed) sendJson(res, proxied.status, proxied.body);
          return true;
        }
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const retryAfterMs = 'retryAfterMs' in proxied ? proxied.retryAfterMs : undefined;
        const enriched = await localDirect.enrichRemoteRunnerHelloResponse(
          targetRunnerId, proxied.status, proxied.body, osmatModels, isSyntheticLocal, retryAfterMs, isCurrent,
        );
        if (signal.aborted) return true;
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const summary = agentHubClient.getStatusSummary();
        const binding = summary.hasAuth
          ? runnerSidecar.hasConfirmedBindingFor(summary.baseUrl, summary.authFingerprint)
          : { bound: false, deviceId: null, boundGateway: null, routes: [] };
        const local = (binding.bound && binding.deviceId === targetRunnerId) || await localDirect.matchesLocalRunnerId(targetRunnerId);
        if (signal.aborted) return true;
        if (!isCurrent()) return sendAccountChangedUnauthenticated(res, agentHubClient);
        const fallbackBase = resolveFallbackMagpieUrl(ctx.magpieLifecycle, ctx.magpieUrl);
        const body = local && enriched.status === 200 ? withLocalClaudeEfforts(
          enriched.body,
          readJsonFileSafe(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')),
          resolveEffectiveUpstreamBase(ctx.productStore.getSettings().upstreamBaseUrl?.trim() || fallbackBase),
          osmatModels,
        ) : enriched.body;
        const proxyHeaders = (enriched.status === 429 || proxied.status === 429) && 'retryAfter' in proxied
          ? mergeProxyHeaders(proxied) : undefined;
        if (!res.writableEnded && !res.destroyed && !signal.aborted) {
          sendJson(res, enriched.status, body, proxyHeaders);
        }
        return true;
      });
    }

    // Local-First Session Detail: serve local osmat-runner in ~5ms before hitting Cloud.
    const detailMatch = method === 'GET' ? /^\/v3\/remote\/sessions\/([^/]+)\/([^/]+)$/.exec(safePath) : null;
    const gatewayHistory = reqUrl.searchParams.get('osmat_gateway') === '1';
    if (detailMatch && !localDirect && isSyntheticLocalRunnerId(decodeURIComponent(detailMatch[1]!))) {
      return sendSyntheticRunnerUnavailable(res);
    }
    if (detailMatch && localDirect) {
      const targetRunnerId = decodeURIComponent(detailMatch[1]!);
      const targetHubId = decodeURIComponent(detailMatch[2]!);
      return withClientAbort(res, async (signal) => {
        if (!gatewayHistory && await localDirect.matchesLocalRunnerId(targetRunnerId)) {
          const localDetail = await localDirect.fetchLocalSessionDetailFallback(targetRunnerId, targetHubId, signal);
          if (localDetail.handled) {
            if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, localDetail.status, localDetail.body);
            return true;
          }
        }
        if (signal.aborted) return true;
        if (isSyntheticLocalRunnerId(targetRunnerId)) return sendSyntheticRunnerUnavailable(res);
        const proxied = await agentHubClient.proxyJson('GET', gatewayHistory ? safePath : `${safePath}${forwardSearch}`, undefined, { signal });
        if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied));
        return true;
      });
    }

    // Local-First Events & Instant Conversation Snapshot: ~10-70ms loopback instead of waiting on Cloud replay.
    if (method === 'GET' && safePath === '/v3/remote/events' && !localDirect) {
      const reqRunner = reqUrl.searchParams.get('runner') ?? reqUrl.searchParams.get('runner_id') ?? '';
      if (isSyntheticLocalRunnerId(reqRunner)) return sendSyntheticRunnerUnavailable(res);
    }
    if (method === 'GET' && safePath === '/v3/remote/events' && localDirect) {
      const reqRunner = reqUrl.searchParams.get('runner') ?? reqUrl.searchParams.get('runner_id') ?? '';
      const reqHub = reqUrl.searchParams.get('hub') ?? reqUrl.searchParams.get('hub_session_id') ?? '';
      const hintProvider = reqUrl.searchParams.get('provider') ?? undefined;
      const hintNativeId = reqUrl.searchParams.get('native_id') ?? undefined;
      const afterCur = Number(reqUrl.searchParams.get('after') ?? '0') || 0;
      const limit = Number(reqUrl.searchParams.get('limit') ?? '200') || 200;
      const isSnapshotPreview = reqUrl.searchParams.get('osmat_snapshot') === '1';
      return withClientAbort(res, async (signal) => {
        const isLocalRunner = !gatewayHistory && reqRunner && await localDirect.matchesLocalRunnerId(reqRunner);
        if (signal.aborted) return true;
        if (isLocalRunner && isSnapshotPreview && afterCur === 0 && reqHub) {
          const convSnap = await localDirect.fetchLocalConversationSnapshotFallback(
            reqRunner, reqHub, hintProvider, hintNativeId, true, signal,
          );
          if (signal.aborted || convSnap.status === 499) return true;
          if (convSnap.handled) {
            if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, convSnap.status, convSnap.body);
            return true;
          }
        }
        if (isSnapshotPreview) {
          if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, 404, { ok: false, error: 'local_snapshot_unavailable' });
          return true;
        }
        let emptyLocalFallback: { status: number; body: Record<string, unknown> } | null = null;
        if (isLocalRunner) {
          const localEv = await localDirect.fetchLocalEventsFallback(
            reqRunner,
            afterCur,
            limit,
            reqHub || undefined,
            signal,
          );
          if (signal.aborted || localEv.status === 499) return true;
          const localEvents = Array.isArray(localEv.body?.events) ? localEv.body.events : [];
          if (localEv.handled) {
            if (localEvents.length === 0 && localEv.body?.truncated !== true && afterCur === 0 && reqHub) {
              const convSnap = await localDirect.fetchLocalConversationSnapshotFallback(
                reqRunner, reqHub, hintProvider, hintNativeId, false, signal,
              );
              if (signal.aborted || convSnap.status === 499) return true;
              if (convSnap.handled) {
                if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, convSnap.status, convSnap.body);
                return true;
              }
            }
            if (
              localEvents.length > 0 ||
              localEv.body?.truncated === true ||
              afterCur > 0 ||
              isSyntheticLocalRunnerId(reqRunner) ||
              !agentHubClient.getStatusSummary().configured
            ) {
              if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, localEv.status, localEv.body);
              return true;
            }
            emptyLocalFallback = localEv;
          }
        }
        if (signal.aborted) return true;
        if (isSyntheticLocalRunnerId(reqRunner)) return sendSyntheticRunnerUnavailable(res);
        const cloudQs = new URLSearchParams(forwardSearch.startsWith('?') ? forwardSearch.slice(1) : forwardSearch);
        cloudQs.delete('provider'); cloudQs.delete('native_id'); cloudQs.delete('osmat_gateway');
        const cloudSearch = cloudQs.toString() ? `?${cloudQs.toString()}` : '';
        const proxied = await agentHubClient.proxyJson(
          'GET',
          `${safePath}${cloudSearch}`,
          undefined,
          emptyLocalFallback
            ? { timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS, maxRetries: 0, signal }
            : { signal },
        );
        const useEmptyFallback = Boolean(emptyLocalFallback && !proxied.ok && proxied.status !== 401 && proxied.status !== 403 && proxied.status !== 499);
        const degradationMeta = useEmptyFallback
          ? buildGatewayDegradationMeta(proxied.status, proxied.body, false, proxied.retryAfterMs)
          : null;
        const reply = useEmptyFallback
          ? { status: emptyLocalFallback!.status, body: degradationMeta ? { ...emptyLocalFallback!.body, ...degradationMeta } : emptyLocalFallback!.body }
          : proxied;
        if (!res.writableEnded && !res.destroyed && !signal.aborted) {
          sendJson(res, reply.status, reply.body, reply === proxied || proxied.status === 429 ? mergeProxyHeaders(proxied) : undefined);
        }
        return true;
      });
    }

    const systemMatch = method === 'GET' ? /^\/v3\/remote\/runners\/([^/]+)\/system$/i.exec(safePath) : null;
    if (systemMatch) {
      return handleRemoteRunnerSystemRoute(res, reqUrl, safePath, forwardSearch, decodeURIComponent(systemMatch[1]!), ctx);
    }

    if (
      (method === 'GET' || method === 'DELETE' || method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      isSyntheticLocalRunnerId(extractRemoteV3RunnerId(safePath, reqUrl))
    ) {
      return sendSyntheticRunnerUnavailable(res);
    }

    if (method === 'GET' || method === 'DELETE') {
      const extraHeaders = safePath.endsWith('/desktop') ? { 'x-osmat-no-compress': '1' } : undefined;
      if (method === 'GET') {
        return withClientAbort(res, async (signal) => {
          if (signal.aborted) return true;
          const proxied = await agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, { signal });
          if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied, extraHeaders));
          return true;
        });
      }
      const proxied = await agentHubClient.proxyJson(method, `${safePath}${forwardSearch}`);
      if (!res.writableEnded) sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied, extraHeaders));
      return true;
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const queueRequest = method === 'POST' && /^\/v3\/remote\/sessions\/[^/]+\/[^/]+\/queue$/.test(safePath);
      const body = await readJsonBody(req, 30_000, queueRequest ? MAX_REMOTE_COMMAND_BYTES : undefined);
      const extraHeaders = safePath.endsWith('/desktop') ? { 'x-osmat-no-compress': '1' } : undefined;
      const isReadOnlyDesktopPost =
        method === 'POST' &&
        /^\/v3\/remote\/runners\/[^/]+\/desktop$/.test(safePath) &&
        typeof body.action === 'string' &&
        READ_ONLY_DESKTOP_ACTIONS.has(body.action);
      if (isReadOnlyDesktopPost) {
        return withClientAbort(res, async (signal) => {
          if (signal.aborted) return true;
          const proxied = await agentHubClient.proxyJson(method, `${safePath}${forwardSearch}`, body, { signal });
          if (!res.writableEnded && !res.destroyed && !signal.aborted) {
            sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied, extraHeaders));
          }
          return true;
        });
      }
      const proxied = await agentHubClient.proxyJson(method, `${safePath}${forwardSearch}`, body);
      if (!res.writableEnded) sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied, extraHeaders));
      return true;
    }
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }

  return false;
}
