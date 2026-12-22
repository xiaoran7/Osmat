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
import { join, resolve } from 'node:path';
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { normalizeRemoteV3Path, stripOsmatTokenFromSearch, type AgentHubGatewayClient } from './agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import { findAntigravitySwarmForConversation, listAntigravitySwarms } from './antigravity-swarm.js';
import type { CrossDeviceBridge } from './cross-device-bridge.js';
import type { DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import { isRemoteWorkspaceId, type LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { listOsmatSessionCandidates, withLocalClaudeEfforts } from './local-runner-merge.js';
import type { ProductStore } from './product-store.js';
import { readJsonFileSafe } from './product-store-io.js';
import { discoverMagpieModelsReadOnly, readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import { collectWorkspaceGitDiff } from './workspace-git-diff.js';

export interface AgentHubRouteContext {
  workspaceBrowser: RegisteredWorkspaceBrowser;
  agentHubClient: AgentHubGatewayClient;
  runnerSidecar: AgentHubRunnerSidecarManager;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  systemTelemetry?: DesktopSystemTelemetryService;
  crossDeviceBridge?: CrossDeviceBridge;
  productStore: ProductStore;
  store?: OsmatHubStore;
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
    const apiKey = settings.upstreamApiKey || 'magpie-osmat';
    const discovered = await discoverMagpieModelsReadOnly(ctx.store, endpointBase, apiKey, ctx.fetchImpl);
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
    if (!ctx.systemTelemetry) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Host telemetry service is unavailable.' });
      return true;
    }
    const force = reqUrl.searchParams.get('force') === '1' || reqUrl.searchParams.get('force') === 'true';
    const snapshot = await ctx.systemTelemetry.getSnapshot(force);
    sendJson(res, 200, snapshot);
    return true;
  }

  if (method === 'GET' && pathname === '/v1/desktop/presence') {
    if (!ctx.systemTelemetry) {
      sendJson(res, 200, {
        ok: true,
        hostname: '',
        activityState: 'unknown',
        idleSeconds: null,
        shouldSuppressMobilePush: false,
        sampledAt: new Date().toISOString(),
      });
      return true;
    }
    const snap = await ctx.systemTelemetry.getSnapshot(false);
    sendJson(res, 200, {
      ok: snap.ok,
      hostname: snap.hostname,
      activityState: snap.activityState,
      idleSeconds: snap.idleSeconds,
      shouldSuppressMobilePush: snap.activityState === 'active',
      sampledAt: snap.sampledAt,
    });
    return true;
  }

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
      const confirmed = runnerSidecar.hasConfirmedBindingFor(summary.baseUrl);
      if (confirmed.bound && confirmed.deviceId) {
        const st = await runnerSidecar.getStatus(false);
        runnerSidecar.syncGatewayHint(summary.baseUrl);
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
    const runnerState = await runnerSidecar.getStatus(false);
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
    });
    if (bindRes.ok) {
      runnerSidecar.syncGatewayHint(targetGateway);
      if (bindRes.deviceId) {
        await ctx.crossDeviceBridge?.announceLocalRemoteControl(bindRes.deviceId).catch(() => { /* best effort */ });
      }
    }
    sendJson(res, bindRes.ok ? 200 : 502, bindRes);
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cross-device/config') {
    const cfg = ctx.crossDeviceBridge?.getConfig() ?? {
      enablePcControlTools: true,
      enablePhoneControlTools: true,
      allowRemoteDeviceControl: true,
      reuseRunnerForRemoteControl: true,
    };
    sendJson(res, 200, { ok: true, config: cfg });
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cross-device/config') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Cross-device bridge is unavailable.' });
      return true;
    }
    const updated = ctx.crossDeviceBridge.updateConfig({
      ...(typeof body.enablePcControlTools === 'boolean' ? { enablePcControlTools: body.enablePcControlTools } : {}),
      ...(typeof body.enablePhoneControlTools === 'boolean' ? { enablePhoneControlTools: body.enablePhoneControlTools } : {}),
      ...(typeof body.allowRemoteDeviceControl === 'boolean' ? { allowRemoteDeviceControl: body.allowRemoteDeviceControl } : {}),
      ...(typeof body.reuseRunnerForRemoteControl === 'boolean' ? { reuseRunnerForRemoteControl: body.reuseRunnerForRemoteControl } : {}),
    });
    sendJson(res, 200, { ok: true, config: updated });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cross-device/peers') {
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 200, { ok: true, pcs: [], phones: [] });
      return true;
    }
    const peers = await ctx.crossDeviceBridge.listPeers();
    sendJson(res, 200, peers);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cross-device/invoke') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Cross-device bridge is unavailable.' });
      return true;
    }
    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input)
      ? (body.input as Record<string, unknown>)
      : {};
    if (!toolName) {
      sendJson(res, 400, { ok: false, error: 'TOOL_REQUIRED', message: 'tool name is required.' });
      return true;
    }
    const result = await ctx.crossDeviceBridge.executeTool(toolName, input);
    const errStatus =
      result.ok
        ? 200
        : result.code === 'CROSS_DEVICE_TOOL_DISABLED'
          ? 403
          : result.code === 'MISSING_RUNNER_ID' ||
              result.code === 'PROMPT_REQUIRED' ||
              result.code === 'INVALID_WORKSPACE_ID' ||
              result.code === 'INVALID_MEDIA_ACTION' ||
              result.code === 'UNSUPPORTED_ACTION' ||
              result.code === 'UNKNOWN_CROSS_DEVICE_TOOL'
            ? 400
            : result.code === 'RUNNER_OFFLINE' || result.code === 'NO_ONLINE_PHONE_NODE'
              ? 404
              : 502;
    sendJson(res, errStatus, result);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/remote-control/session') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Remote control session resolver unavailable.' });
      return true;
    }
    const plan = await ctx.crossDeviceBridge.resolveRunnerRemoteControlSession({
      runnerId: typeof body.runnerId === 'string' ? body.runnerId : undefined,
      deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
      isLocalHost: body.isLocalHost === true,
    });
    sendJson(res, 200, plan);
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/v1/desktop/osmat-runner/stop' || pathname === '/v1/desktop/agenthub-runner/stop')
  ) {
    const outcome = await runnerSidecar.stop();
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
    const probe = await agentHubClient.proxyJson('GET', '/v3/remote/sessions');
    sendJson(res, 200, {
      ok: true,
      configured: true,
      connected: probe.ok,
      baseUrl: summary.baseUrl,
      hasAuth: summary.hasAuth,
      statusCode: probe.status,
      ...(probe.code ? { code: probe.code } : {}),
      ...(!probe.ok && typeof probe.body.causeCode === 'string' ? { causeCode: probe.body.causeCode } : {}),
      ...(!probe.ok && typeof probe.body.message === 'string' ? { message: probe.body.message } : {}),
      runnersCount: Array.isArray(probe.body.runners) ? probe.body.runners.length : 0,
      sessionsCount: Array.isArray(probe.body.sessions) ? probe.body.sessions.length : 0,
    });
    return true;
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
      const boundBaseUrl = ctx.productStore.getSettings().agentHubBaseUrl;
      if (boundBaseUrl) {
        // Best-effort single-sign-on auto-bind of local osmat-runner when installed on desktop
        try {
          const confirmed = runnerSidecar.hasConfirmedBindingFor(boundBaseUrl);
          if (confirmed.bound) {
            outcome.body.runnerBinding = { attempted: false, bound: true, alreadyBound: true, deviceId: confirmed.deviceId };
            runnerSidecar.syncGatewayHint(boundBaseUrl);
            if (confirmed.deviceId) {
              await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
            }
          } else {
            const st = await runnerSidecar.getStatus(false);
            if (st.running || st.binaryFound) {
              const codeRes = await agentHubClient.createDeviceBindingCode(300);
              if (codeRes.ok && codeRes.bindingCode) {
                const targetGateway = codeRes.baseUrl || boundBaseUrl;
                const bindRes = await runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode);
                outcome.body.runnerBinding = {
                  attempted: true,
                  bound: bindRes.ok,
                  alreadyBound: Boolean(bindRes.alreadyBound),
                  deviceId: bindRes.deviceId ?? null,
                  ...(bindRes.error ? { reason: bindRes.error } : {}),
                };
                if (bindRes.ok) {
                  runnerSidecar.syncGatewayHint(targetGateway);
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
    sendJson(res, outcome.status, outcome.body);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/agenthub/logout') {
    agentHubClient.logout();
    sendJson(res, 200, { ok: true, authenticated: false });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/agenthub/overview') {
    const status = agentHubClient.getStatusSummary();
    const [workspaces, runner, remoteSnap] = await Promise.all([
      workspaceBrowser.listWorkspaces(),
      runnerSidecar.getStatus(),
      status.configured ? agentHubClient.proxyJson('GET', '/v3/remote/sessions') : Promise.resolve(null),
    ]);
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
    return true;
  }

  // =========================================================================
  // 2. Local Workspace Switcher, Folder Browser & File Tree Preview Routes
  // =========================================================================

  if (method === 'GET' && pathname === '/v1/workspaces') {
    const refresh = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('refresh') === 'true';
    const workspaces = await workspaceBrowser.listWorkspaces(refresh);
    sendJson(res, 200, { ok: true, workspaces });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/git') {
    const targetPath = reqUrl.searchParams.get('path') ?? undefined;
    const refresh = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('refresh') === 'true';
    const workspace = await workspaceBrowser.getWorkspaceGitInfo(targetPath, refresh);
    if (!workspace) {
      sendJson(res, 404, { ok: false, error: 'workspace_not_found', message: 'Workspace is not registered or unavailable.' });
      return true;
    }
    sendJson(res, 200, { ok: true, workspace });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/workspaces/register') {
    const body = await readJsonBody(req);
    const outcome = workspaceBrowser.registerScopedWorkspace(typeof body.path === 'string' ? body.path : '');
    if (!outcome.ok || !outcome.workspace) {
      const status = outcome.error === 'forbidden_workspace_path' ? 403 : outcome.error === 'workspace_not_found' ? 404 : 400;
      sendJson(res, status, { ok: false, error: outcome.error ?? 'invalid_workspace_path', message: outcome.message ?? 'Workspace could not be registered.' });
    } else {
      sendJson(res, 200, { ok: true, scoped: true, workspace: outcome.workspace });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/v1/workspaces/select') {
    const body = await readJsonBody(req);
    const outcome = await workspaceBrowser.selectWorkspaceDetailed(typeof body.path === 'string' ? body.path : '');
    if (!outcome.ok || !outcome.workspace) {
      sendJson(res, 400, { ok: false, error: outcome.error ?? 'invalid_workspace_path', message: outcome.message ?? 'Selected directory could not be opened or created.' });
      return true;
    }
    sendJson(res, 200, { ok: true, created: outcome.created, workspace: outcome.workspace, workspaces: await workspaceBrowser.listWorkspaces() });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/browse') {
    const pathParam = reqUrl.searchParams.get('path') ?? undefined;
    sendJson(res, 200, workspaceBrowser.browseDirectory(pathParam));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/files') {
    const workspacePath = reqUrl.searchParams.get('workspacePath') ?? undefined;
    const readFile = reqUrl.searchParams.get('readFile');
    if (readFile) {
      const preview = workspaceBrowser.readWorkspaceFilePreview(workspacePath, readFile);
      sendJson(res, preview.status, preview);
      return true;
    }
    const subPath = reqUrl.searchParams.get('subPath') ?? undefined;
    const recursive = reqUrl.searchParams.get('recursive') === '1' || reqUrl.searchParams.get('recursive') === 'true';
    const listed = workspaceBrowser.listWorkspaceFiles(workspacePath, subPath, recursive);
    if (!listed.ok) {
      sendJson(res, 403, { ok: false, error: listed.error ?? 'workspace_not_registered', files: [] });
      return true;
    }
    sendJson(res, 200, { ok: true, workspacePath: listed.workspacePath, files: listed.files });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/diff') {
    const rawWs = reqUrl.searchParams.get('workspacePath') ?? undefined;
    let resolvedRoot = workspaceBrowser.resolveRegisteredWorkspacePath(rawWs);
    if (!resolvedRoot && rawWs?.trim() && ctx.localRunnerDirect) {
      const liveSnap = await ctx.localRunnerDirect.fetchLiveSnapshot().catch(() => null);
      const absReq = resolve(rawWs.trim());
      const normReq = absReq.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (liveSnap) {
        for (const ws of [...liveSnap.workspaces, ...Object.values(liveSnap.workspaceLabels)]) {
          const cleanWs = ws.trim();
          if (!cleanWs || isRemoteWorkspaceId(cleanWs)) continue;
          const normWs = resolve(cleanWs).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
          if (normWs && (normReq === normWs || normReq.startsWith(`${normWs}/`))) {
            resolvedRoot = absReq;
            break;
          }
        }
      }
    }
    if (!resolvedRoot) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] });
      return true;
    }
    const result = await collectWorkspaceGitDiff(resolvedRoot);
    sendJson(res, 200, result);
    return true;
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
        ? await localDirect.enrichRemoteRunnerHelloResponse(decodeURIComponent(helloMatch[1]!), 404, unavailable, [])
        : await localDirect.enrichRemoteSessionsResponse(404, unavailable, reqUrl.searchParams.get('osmat_local') === 'live' ? 'live' : true);
      sendJson(res, local.status, { ...local.body, gateway_pending: true });
      return true;
    }
    if (!localDirect && safePath === '/v3/remote/events' && reqUrl.searchParams.get('osmat_snapshot') === '1') {
      sendJson(res, 404, { ok: false, error: 'local_snapshot_unavailable' });
      return true;
    }

    // Local-First Direct Dispatch: `Osmat Desktop -> Local osmat-runner (:4200) -> Agent`,
    // while `osmat-runner`'s durable journal syncs events & bindings up to Cloud automatically.
    const cmdMatch = method === 'POST' ? /^\/v3\/remote\/runners\/([^/]+)\/commands$/.exec(safePath) : null;
    if (cmdMatch) {
      const targetRunnerId = decodeURIComponent(cmdMatch[1]!);
      const body = await readJsonBody(req, 30_000, MAX_REMOTE_COMMAND_BYTES);
      if (!localDirect) {
        const proxied = await agentHubClient.proxyJson('POST', `${safePath}${forwardSearch}`, body);
        sendJson(res, proxied.status, proxied.body);
        return true;
      }
      const direct = await localDirect.executeCommandDirect(targetRunnerId, body);
      if (direct.handled) {
        sendJson(res, direct.status, direct.body);
        return true;
      }
      const rawCmd = body.command as Record<string, unknown> | undefined;
      if (rawCmd?.action === 'connect' && !isRemoteWorkspaceId(rawCmd.workspace_path)) {
        sendJson(res, 400, {
          ok: false,
          error: 'workspace_not_authorized',
          message: '当前会话目录尚未映射为工作站有效工作区标识，请刷新工作站或重试。',
        });
        return true;
      }
      const proxied = await agentHubClient.proxyJson('POST', `${safePath}${forwardSearch}`, body);
      sendJson(res, proxied.status, proxied.body);
      return true;
    }

    // Merge live local `osmat-runner` status & bindings into `/v3/remote/sessions` (prefetch local in parallel with cloud).
    if (method === 'GET' && safePath === '/v3/remote/sessions' && localDirect) {
      localDirect.prefetchLightSnapshot();
      const proxied = await agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`);
      const enriched = await localDirect.enrichRemoteSessionsResponse(proxied.status, proxied.body);
      sendJson(res, enriched.status, enriched.body);
      return true;
    }

    // Merge live local `osmat-runner` discovery (real-time running states) & models into `/hello`.
    if (helloMatch && localDirect) {
      const targetRunnerId = decodeURIComponent(helloMatch[1]!);
      const localMatches = await localDirect.matchesLocalRunnerId(targetRunnerId);
      const [proxied, osmatModels] = await Promise.all([
        agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`),
        resolveLiveOsmatModels(ctx),
        ...(localMatches ? [localDirect.fetchLiveSnapshot().catch(() => null)] : []),
      ]);
      const enriched = await localDirect.enrichRemoteRunnerHelloResponse(
        targetRunnerId,
        proxied.status,
        proxied.body,
        osmatModels,
      );
      const binding = runnerSidecar.hasConfirmedBindingFor(agentHubClient.getStatusSummary().baseUrl);
      const local = (binding.bound && binding.deviceId === targetRunnerId) || await localDirect.matchesLocalRunnerId(targetRunnerId);
      const body = local && enriched.status === 200 ? withLocalClaudeEfforts(
        enriched.body,
        readJsonFileSafe(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')),
        resolveEffectiveUpstreamBase(ctx.productStore.getSettings().upstreamBaseUrl || ctx.magpieUrl),
        osmatModels,
      ) : enriched.body;
      sendJson(res, enriched.status, body);
      return true;
    }

    // Local-First Session Detail: serve local osmat-runner in ~5ms before hitting Cloud.
    const detailMatch = method === 'GET' ? /^\/v3\/remote\/sessions\/([^/]+)\/([^/]+)$/.exec(safePath) : null;
    const gatewayHistory = reqUrl.searchParams.get('osmat_gateway') === '1';
    if (detailMatch && localDirect) {
      const targetRunnerId = decodeURIComponent(detailMatch[1]!);
      const targetHubId = decodeURIComponent(detailMatch[2]!);
      const clientAbort = new AbortController();
      const onClose = (): void => { if (!res.writableEnded) clientAbort.abort(); };
      if (req.destroyed || res.destroyed || res.writableEnded) clientAbort.abort();
      else res.once('close', onClose);
      try {
        if (!gatewayHistory && await localDirect.matchesLocalRunnerId(targetRunnerId)) {
          const localDetail = await localDirect.fetchLocalSessionDetailFallback(targetRunnerId, targetHubId);
          if (localDetail.handled) {
            if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, localDetail.status, localDetail.body);
            return true;
          }
        }
        if (clientAbort.signal.aborted) return true;
        const proxied = await agentHubClient.proxyJson('GET', gatewayHistory ? safePath : `${safePath}${forwardSearch}`, undefined, { signal: clientAbort.signal });
        if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, proxied.status, proxied.body);
        return true;
      } finally {
        res.off('close', onClose);
      }
    }

    // Local-First Events & Instant Conversation Snapshot: ~10-70ms loopback instead of waiting on Cloud replay.
    if (method === 'GET' && safePath === '/v3/remote/events' && localDirect) {
      const reqRunner = reqUrl.searchParams.get('runner') ?? reqUrl.searchParams.get('runner_id') ?? '';
      const reqHub = reqUrl.searchParams.get('hub') ?? reqUrl.searchParams.get('hub_session_id') ?? '';
      const hintProvider = reqUrl.searchParams.get('provider') ?? undefined;
      const hintNativeId = reqUrl.searchParams.get('native_id') ?? undefined;
      const afterCur = Number(reqUrl.searchParams.get('after') ?? '0') || 0;
      const limit = Number(reqUrl.searchParams.get('limit') ?? '200') || 200;
      const isSnapshotPreview = reqUrl.searchParams.get('osmat_snapshot') === '1';
      const clientAbort = new AbortController();
      const onClose = (): void => { if (!res.writableEnded) clientAbort.abort(); };
      if (req.destroyed || res.destroyed || res.writableEnded) clientAbort.abort();
      else res.once('close', onClose);
      try {
        const isLocalRunner = !gatewayHistory && reqRunner && await localDirect.matchesLocalRunnerId(reqRunner);
        if (isLocalRunner && afterCur === 0 && reqHub) {
          const convSnap = await localDirect.fetchLocalConversationSnapshotFallback(
            reqRunner, reqHub, hintProvider, hintNativeId, isSnapshotPreview,
          );
          if (convSnap.handled) {
            if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, convSnap.status, convSnap.body);
            return true;
          }
        }
        if (isSnapshotPreview) {
          if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, 404, { ok: false, error: 'local_snapshot_unavailable' });
          return true;
        }
        if (isLocalRunner) {
          const localEv = await localDirect.fetchLocalEventsFallback(reqRunner, afterCur, limit, reqHub || undefined);
          const localEvents = Array.isArray(localEv.body?.events) ? localEv.body.events : [];
          if (localEv.handled && (localEvents.length > 0 || afterCur > 0)) {
            if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, localEv.status, localEv.body);
            return true;
          }
        }
        if (clientAbort.signal.aborted) return true;
        const cloudQs = new URLSearchParams(forwardSearch.startsWith('?') ? forwardSearch.slice(1) : forwardSearch);
        cloudQs.delete('provider'); cloudQs.delete('native_id'); cloudQs.delete('osmat_gateway');
        const cloudSearch = cloudQs.toString() ? `?${cloudQs.toString()}` : '';
        const proxied = await agentHubClient.proxyJson('GET', `${safePath}${cloudSearch}`, undefined, { signal: clientAbort.signal });
        if (!res.writableEnded && !clientAbort.signal.aborted) sendJson(res, proxied.status, proxied.body);
        return true;
      } finally {
        res.off('close', onClose);
      }
    }

    if (method === 'GET' || method === 'DELETE') {
      const proxied = await agentHubClient.proxyJson(method, `${safePath}${forwardSearch}`);
      sendJson(res, proxied.status, proxied.body, safePath.endsWith('/desktop') ? { 'x-osmat-no-compress': '1' } : undefined);
      return true;
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const queueRequest = method === 'POST' && /^\/v3\/remote\/sessions\/[^/]+\/[^/]+\/queue$/.test(safePath);
      const body = await readJsonBody(req, 30_000, queueRequest ? MAX_REMOTE_COMMAND_BYTES : undefined);
      const proxied = await agentHubClient.proxyJson(method, `${safePath}${forwardSearch}`, body);
      sendJson(res, proxied.status, proxied.body, safePath.endsWith('/desktop') ? { 'x-osmat-no-compress': '1' } : undefined);
      return true;
    }
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }

  return false;
}
