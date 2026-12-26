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
import { normalizeRemoteV3Path, stripOsmatTokenFromSearch, type AgentHubGatewayClient } from './agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import { findAntigravitySwarmForConversation, listAntigravitySwarms } from './antigravity-swarm.js';
import type { CrossDeviceBridge } from './cross-device-bridge.js';
import { handleDesktopPresenceRoute, type DesktopActivityTracker } from './desktop-activity-tracker.js';
import type { DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import { rejectUntrustedOrigin } from './http-security.js';
import { isRemoteWorkspaceId, type LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { tryHandleLocalRunnerFsRoute } from './local-runner-fs.js';
import { buildGatewayDegradationMeta, listOsmatSessionCandidates, withLocalClaudeEfforts } from './local-runner-merge.js';
import {
  isSyntheticLocalRunnerId,
  normalizeCommandReceiptResponse,
  syntheticRunnerUnavailableResult,
} from './local-runner-protocol.js';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import type { ProductStore } from './product-store.js';
import { readJsonFileSafe } from './product-store-io.js';
import {
  extractRemoteV3RunnerId,
  handleCrossDeviceRoute,
  handleDesktopSystemStatusRoute,
  handleRemoteRunnerSystemRoute,
  mergeProxyHeaders,
  withClientAbort,
} from './routes-agenthub-v3-helpers.js';
import { discoverMagpieModelsReadOnly, hasSameUrlOrigin, readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import { handleWorkspaceRoute } from './routes-workspaces.js';
import { doesBindOutcomeMatchTarget, resolveAutoBindPreflightFailure } from './runner-status-probe.js';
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
  magpiePluginStore?: MagpiePluginStore;
  magpieUrl?: string;
  fetchImpl?: typeof fetch;
}

async function resolveLiveOsmatModels(ctx: AgentHubRouteContext): Promise<Array<Record<string, unknown>>> {
  const settings = ctx.productStore.getSettings();
  const baseRaw = settings.upstreamBaseUrl || ctx.magpieUrl || '';
  if (!baseRaw.trim() || !ctx.store) {
    return settings.defaultModelId
      ? [{ id: settings.defaultModelId, name: settings.defaultModelId, display_name: settings.defaultModelId }]
      : [];
  }
  try {
    const endpointBase = resolveEffectiveUpstreamBase(baseRaw);
    const sameOriginWithSaved = Boolean(
      settings.upstreamBaseUrl.trim() && hasSameUrlOrigin(endpointBase, settings.upstreamBaseUrl),
    );
    const apiKey = (sameOriginWithSaved ? settings.upstreamApiKey : '') || 'magpie-osmat';
    const extraHeaders = ctx.magpiePluginStore?.modelHeaders(endpointBase);
    const discovered = await discoverMagpieModelsReadOnly(ctx.store, baseRaw, apiKey, ctx.fetchImpl, { extraHeaders });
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
  return settings.defaultModelId
    ? [{ id: settings.defaultModelId, name: settings.defaultModelId, display_name: settings.defaultModelId }]
    : [];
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
    const status = await runnerSidecar.getStatus();
    sendJson(res, 200, { ok: true, runner: status });
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/migrate-legacy' || pathname === '/v1/desktop/agenthub-runner/migrate-legacy')
  ) {
    const migrated = runnerSidecar.migrateLegacyConfig();
    const status = await runnerSidecar.getStatus(true);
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
      runner: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.message ? { message: outcome.message } : {}),
    });
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/auto-bind' || pathname === '/v1/desktop/agenthub-runner/auto-bind')
  ) {
    const body = await readJsonBody(req);
    const forceRebind = body.forceRebind === true;
    const summary = agentHubClient.getStatusSummary();
    if (!summary.configured || !summary.hasAuth) {
      sendJson(res, 401, {
        ok: false,
        error: 'AGENTHUB_UNAUTHENTICATED',
        message: '请先使用 AgentHub 账号登录，再一键绑定本机 osmat-runner。',
      });
      return true;
    }
    if (!forceRebind) {
      const confirmed = runnerSidecar.hasConfirmedBindingFor(summary.baseUrl, summary.authFingerprint);
      if (confirmed.bound && confirmed.deviceId) {
        const st = await runnerSidecar.getStatus(false);
        runnerSidecar.syncGatewayHint(summary.baseUrl, summary.authFingerprint);
        await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
        sendJson(res, 200, {
          ok: true,
          alreadyBound: true,
          deviceId: confirmed.deviceId,
          boundGateway: confirmed.boundGateway,
          status: st,
          message: '本机 osmat-runner 已绑定至同一平台网关',
        });
        return true;
      }
    }
    const runnerState = await runnerSidecar.getStatus(true);
    const preflightFailure = resolveAutoBindPreflightFailure(runnerState);
    if (preflightFailure) {
      sendJson(res, preflightFailure.statusCode, preflightFailure);
      return true;
    }
    if (!runnerState.running && !runnerState.binaryFound) {
      sendJson(res, 502, {
        ok: false,
        status: runnerState,
        error: 'RUNNER_BINARY_MISSING',
        message: '未检测到本机 osmat-runner 程序，无法自动绑定。',
      });
      return true;
    }
    const codeRes = await agentHubClient.createDeviceBindingCode(300);
    if (!codeRes.ok || !codeRes.bindingCode) {
      sendJson(res, codeRes.status || 502, {
        ok: false,
        error: codeRes.code ?? 'BINDING_CODE_FAILED',
        message: codeRes.message ?? '向平台申请一次性设备绑定码失败。',
      });
      return true;
    }
    const targetGateway = codeRes.baseUrl || summary.baseUrl;
    const bindRes = await runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode, {
      forceRebind,
      authFingerprint: summary.authFingerprint,
    });
    if (doesBindOutcomeMatchTarget(bindRes, targetGateway, summary.authFingerprint)) {
      runnerSidecar.syncGatewayHint(targetGateway, summary.authFingerprint);
      ctx.localRunnerDirect?.invalidateAccountCaches();
      if (bindRes.deviceId) {
        await ctx.crossDeviceBridge?.announceLocalRemoteControl(bindRes.deviceId).catch(() => { /* best effort */ });
      }
    }
    sendJson(res, bindRes.statusCode ?? (bindRes.ok ? 200 : 502), bindRes);
    return true;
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
      runner: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.message ? { message: outcome.message } : {}),
    });
    return true;
  }

  // =========================================================================
  // 1. Real External AgentHub Gateway Connection & Auth (`/v1/agenthub/*`)
  // =========================================================================

  if (method === 'GET' && pathname === '/v1/agenthub/status') {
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
      if (!res.writableEnded && !res.destroyed && !signal.aborted) {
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
    const outcome = await agentHubClient.login({
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      email: typeof body.email === 'string' ? body.email : '',
      password: typeof body.password === 'string' ? body.password : '',
      cfClientId: typeof body.cfClientId === 'string' ? body.cfClientId : undefined,
      cfClientSecret: typeof body.cfClientSecret === 'string' ? body.cfClientSecret : undefined,
    });
    if (outcome.status >= 200 && outcome.status < 300) {
      ctx.localRunnerDirect?.invalidateAccountCaches();
      const summary = agentHubClient.getStatusSummary();
      const boundBaseUrl = summary.baseUrl;
      if (boundBaseUrl) {
        // Best-effort single-sign-on auto-bind of local osmat-runner when installed on desktop
        try {
          const confirmed = runnerSidecar.hasConfirmedBindingFor(boundBaseUrl, summary.authFingerprint);
          if (confirmed.bound) {
            outcome.body.runnerBinding = { attempted: false, bound: true, alreadyBound: true, deviceId: confirmed.deviceId };
            runnerSidecar.syncGatewayHint(boundBaseUrl, summary.authFingerprint);
            if (confirmed.deviceId) {
              await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
            }
          } else {
            const st = await runnerSidecar.getStatus(false);
            if (st.running || st.binaryFound) {
              const codeRes = await agentHubClient.createDeviceBindingCode(300);
              if (codeRes.ok && codeRes.bindingCode) {
                const targetGateway = codeRes.baseUrl || boundBaseUrl;
                const bindRes = await runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode, { authFingerprint: summary.authFingerprint });
                const matchedTarget = doesBindOutcomeMatchTarget(bindRes, targetGateway, summary.authFingerprint);
                outcome.body.runnerBinding = {
                  attempted: true,
                  bound: matchedTarget,
                  alreadyBound: matchedTarget && Boolean(bindRes.alreadyBound),
                  deviceId: matchedTarget ? (bindRes.deviceId ?? null) : null,
                  ...(bindRes.error ? { reason: bindRes.error } : (!matchedTarget ? { reason: 'BIND_TARGET_MISMATCH' } : {})),
                };
                if (matchedTarget) {
                  runnerSidecar.syncGatewayHint(targetGateway, summary.authFingerprint);
                  ctx.localRunnerDirect?.invalidateAccountCaches();
                  if (bindRes.deviceId) {
                    await ctx.crossDeviceBridge?.announceLocalRemoteControl(bindRes.deviceId).catch(() => { /* best effort */ });
                  }
                }
              }
            }
          }
        } catch {
          /* best-effort single-sign-on runner sync never fails login */
        }
      }
    }
    sendJson(res, outcome.status, outcome.body, mergeProxyHeaders(outcome));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/agenthub/logout') {
    agentHubClient.logout();
    ctx.localRunnerDirect?.invalidateAccountCaches();
    sendJson(res, 200, { ok: true, authenticated: false });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/agenthub/overview') {
    return withClientAbort(res, async (signal) => {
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
      if (!res.writableEnded && !res.destroyed && !signal.aborted) {
        sendJson(res, 200, {
          ok: true,
          configured: status.configured,
          connected: Boolean(remoteSnap?.ok),
          agentHubBaseUrl: status.baseUrl,
          hasAuth: status.hasAuth,
          ...(!status.configured
            ? { code: 'AGENTHUB_NOT_CONFIGURED' }
            : remoteSnap && !remoteSnap.ok
              ? {
                  code: remoteSnap.code,
                  ...(typeof remoteSnap.body.causeCode === 'string' ? { causeCode: remoteSnap.body.causeCode } : {}),
                  ...(typeof remoteSnap.body.message === 'string' ? { message: remoteSnap.body.message } : {}),
                }
              : {}),
          runners: remoteSnap?.ok && Array.isArray(remoteSnap.body.runners) ? remoteSnap.body.runners : [],
          sessions: remoteSnap?.ok && Array.isArray(remoteSnap.body.sessions) ? remoteSnap.body.sessions : [],
          runner,
          workspaces,
        });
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
      const direct = localDirect ? await localDirect.executeCommandDirect(targetRunnerId, body) : null;
      if (direct?.handled) {
        sendJson(res, direct.status, direct.body);
        return true;
      }
      if (isSyntheticLocalRunnerId(targetRunnerId)) return sendSyntheticRunnerUnavailable(res);
      const rawCmd = localDirect ? (body.command as Record<string, unknown> | undefined) : undefined;
      if (rawCmd?.action === 'connect' && !isRemoteWorkspaceId(rawCmd.workspace_path)) {
        sendJson(res, 400, {
          ok: false,
          error: 'workspace_not_authorized',
          message: '当前会话目录尚未映射为工作站有效工作区标识，请刷新工作站或重试。',
        });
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
      sendJson(res, response.status, response.body, mergeProxyHeaders(proxied));
      return true;
    }

    // Merge live local `osmat-runner` status & bindings into `/v3/remote/sessions` (prefetch local in parallel with cloud).
    if (method === 'GET' && safePath === '/v3/remote/sessions' && localDirect) {
      return withClientAbort(res, async (signal) => {
        if (signal.aborted) return true;
        localDirect.prefetchLightSnapshot();
        const hasLocalFallback = Boolean(await localDirect.resolveLocalRunnerId());
        if (signal.aborted) return true;
        const proxyOpts = hasLocalFallback
          ? { timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS, maxRetries: 0, signal }
          : { signal };
        const proxied = await agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, proxyOpts);
        if (signal.aborted) return true;
        const enriched = await localDirect.enrichRemoteSessionsResponse(proxied.status, proxied.body, false, proxied.retryAfterMs);
        if (!res.writableEnded && !res.destroyed && !signal.aborted) {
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
        const isSyntheticLocal = isSyntheticLocalRunnerId(targetRunnerId);
        const localMatches = isSyntheticLocal || await localDirect.matchesLocalRunnerId(targetRunnerId);
        if (signal.aborted) return true;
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
        const retryAfterMs = 'retryAfterMs' in proxied ? proxied.retryAfterMs : undefined;
        const enriched = await localDirect.enrichRemoteRunnerHelloResponse(
          targetRunnerId, proxied.status, proxied.body, osmatModels, isSyntheticLocal, retryAfterMs,
        );
        if (signal.aborted) return true;
        const summary = agentHubClient.getStatusSummary();
        const binding = summary.hasAuth
          ? runnerSidecar.hasConfirmedBindingFor(summary.baseUrl, summary.authFingerprint)
          : { bound: false, deviceId: null, boundGateway: null, routes: [] };
        const local = (binding.bound && binding.deviceId === targetRunnerId) || await localDirect.matchesLocalRunnerId(targetRunnerId);
        const body = local && enriched.status === 200 ? withLocalClaudeEfforts(
          enriched.body,
          readJsonFileSafe(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')),
          resolveEffectiveUpstreamBase(ctx.productStore.getSettings().upstreamBaseUrl || ctx.magpieUrl),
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
          const localDetail = await localDirect.fetchLocalSessionDetailFallback(targetRunnerId, targetHubId);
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
        if (isLocalRunner && isSnapshotPreview && afterCur === 0 && reqHub) {
          const convSnap = await localDirect.fetchLocalConversationSnapshotFallback(
            reqRunner, reqHub, hintProvider, hintNativeId, true,
          );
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
                reqRunner, reqHub, hintProvider, hintNativeId, false,
              );
              if (signal.aborted) return true;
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
        const useEmptyFallback = Boolean(emptyLocalFallback && !proxied.ok && proxied.status !== 401 && proxied.status !== 403);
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
