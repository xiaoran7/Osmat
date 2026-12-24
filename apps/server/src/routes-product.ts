/**
 * Osmat v2.0.0 Product State HTTP Routes (`routes-product.ts`).
 * - Bootstrap, Settings, Persistent Sessions (CRUD/branch/export), File Checkpoints & Rollback
 * - Bounded `MEMORY.md` / `USER.md`, `SKILL.md` Hub, and delegation to `handleProductRuntimeRoute`
 * Author: Tanner
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type {
  EmbeddedAgentDescriptor, ExecutionPlane, HarnessMode, MemoryTargetFile, ModelStrengthProfile, SkillCategory, WireStreamFn,
} from '@osmat/protocol';
import { sessionBranch } from '@osmat/harness';
import { estimateTextTokens, isReasoningEffort } from '@osmat/protocol';
import type { AdbCommandRunner } from './android-apk-inspector.js';
import type { CollabRuntime } from './routes-collab.js';
import type { CrossDeviceBridge } from './cross-device-bridge.js';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import { JsonResponseCache } from './http-perf.js';
import { SERVER_VERSION } from './index.js';
import type { DovetPluginStore } from './dovet-plugin-store.js';
import { OSMAT_FCM_CHANNEL_ID, type FcmPushService } from './fcm-push.js';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import { invalidateMagpieDashboardCache } from './routes-magpie-plugin.js';
import { maskSecretKey, type ProductSettings, type ProductStore } from './product-store.js';
import { parseModelProfilesPatchFromBody, resolveProfileApiKeyForProbe } from './model-provider-profiles.js';
import { resolveWorkspaceSkillsAsync } from './skill-sync.js';
import { openOsmatHomeInExplorer, resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { connectLocalIntegration, discoverLocalIntegrations } from './local-integrations.js';
import { getOrCreateWorkspaceOps, handleProductRuntimeRoute, probeHostCapabilities } from './routes-product-runtime.js';
import {
  discoverMagpieModelsReadOnly,
  hasSameUrlOrigin,
  invalidateMagpieDiscoveryCache,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  sendJson,
} from './routes-v2.js';
import type { OsmatHubStore } from './store.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatProductRouteOptions {
  productStore: ProductStore;
  workspace: NodeWorkspaceOperations;
  desktopBridge: DesktopNativeBridge;
  workspaceBrowser?: RegisteredWorkspaceBrowser;
  collabRuntime?: CollabRuntime;
  magpiePluginStore?: MagpiePluginStore;
  dovetPluginStore?: DovetPluginStore;
  crossDeviceBridge?: CrossDeviceBridge;
  fcmPush?: FcmPushService;
  sessionCwds: Map<string, string>;
  magpieUrl?: string;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  streamTurnOverride?: WireStreamFn;
  fetchImpl?: typeof fetch;
  onAgentHubAccountChanged?: () => void;
  onShutdownRequested?: () => void;
}

interface ProductResponseCacheEntry {
  cache: JsonResponseCache;
  bootNonce: string;
}

const parseBoolParam = (val: string | null): boolean => val === '1' || val?.toLowerCase() === 'true';
const productResponseCaches = new WeakMap<ProductStore, ProductResponseCacheEntry>();
function getProductResponseCache(store: ProductStore): ProductResponseCacheEntry {
  let entry = productResponseCaches.get(store);
  if (!entry) {
    entry = {
      cache: new JsonResponseCache(48),
      bootNonce: randomBytes(4).toString('hex'),
    };
    productResponseCaches.set(store, entry);
  }
  return entry;
}

export function resolveStrictRegisteredWorkspace(rawPath: string, options: OsmatProductRouteOptions): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (options.workspaceBrowser) return options.workspaceBrowser.resolveRegisteredWorkspacePath(trimmed);
  const abs = resolve(trimmed);
  const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const normRoot = process.platform === 'win32' ? options.workspace.rootDir.toLowerCase() : options.workspace.rootDir;
  return normAbs === normRoot ? options.workspace.rootDir : null;
}

function getBuiltinOsmatAgent(): EmbeddedAgentDescriptor {
  return {
    id: 'osmat',
    label: 'Osmat 内置引擎',
    kind: 'builtin',
    available: true,
    launchable: true,
    version: SERVER_VERSION,
    description: '由模型规划步骤，按需加载工具',
  };
}

export async function handleOsmatProductRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const { productStore, workspace } = options;

  if (method === 'GET' && pathname === '/v1/product/bootstrap') {
    const settings = productStore.getSettings();
    const effectiveMagpieUrl = settings.upstreamBaseUrl || options.magpieUrl;
    const includeArchived = parseBoolParam(reqUrl.searchParams.get('includeArchived'));
    const forceRefresh = parseBoolParam(reqUrl.searchParams.get('refresh'));
    const summaryMode = parseBoolParam(reqUrl.searchParams.get('summary'));
    const fastMode = parseBoolParam(reqUrl.searchParams.get('fast'));
    const [discovery, hostCapabilities, workspaces] = await Promise.all([
      discoverMagpieModelsReadOnly(store, effectiveMagpieUrl, settings.upstreamApiKey, options.fetchImpl, {
        useCache: !forceRefresh,
        allowStale: !forceRefresh,
        timeoutMs: fastMode ? 800 : 3_500,
      }),
      probeHostCapabilities(fastMode ? { ...options, skipAdbProbe: true } : options),
      options.workspaceBrowser ? options.workspaceBrowser.listWorkspaces() : Promise.resolve([]),
      productStore.syncDiskSkillsIfStaleAsync(forceRefresh),
    ]);
    const wsSig = workspaces.map((w) => w.path).join('|');
    const dynHash = createHash('sha256')
      .update(`${discovery.errorCode ?? ''}\0${discovery.endpoint ?? ''}\0${hostCapabilities.gitBranch ?? ''}\0${wsSig}`)
      .digest('hex')
      .slice(0, 16);
    const { cache, bootNonce } = getProductResponseCache(productStore);
    const etag = `W/"b-${bootNonce}-${productStore.getRevision()}-${store.getRevision()}-${summaryMode ? 1 : 0}-${includeArchived ? 1 : 0}-${fastMode ? 1 : 0}-${discovery.connected ? 1 : 0}-${discovery.discoveredCount}-${hostCapabilities.gitDirtyCount ?? 0}-${hostCapabilities.adbDevicesCount ?? 0}-${hostCapabilities.desktopDriverAvailable ? 1 : 0}-${dynHash}"`;
    const cacheKey = `bootstrap:${productStore.dataDir ?? 'mem'}:${includeArchived ? 1 : 0}:${summaryMode ? 1 : 0}:${fastMode ? 1 : 0}`;
    cache.send(req, res, cacheKey, etag, () => ({
      ok: true,
      version: SERVER_VERSION,
      sessions: summaryMode ? productStore.listSessionSummaries(includeArchived) : productStore.listSessions(includeArchived),
      approvals: store.listApprovals(),
      memory: summaryMode ? { ...productStore.getMemoryState(), memoryEntries: [], userEntries: [] } : productStore.getMemoryState(),
      skills: summaryMode ? productStore.listSkills({ skipSync: true }).map(skill => ({
        ...skill, content: '', contentTokenEstimate: estimateTextTokens(skill.content),
      })) : productStore.listSkills({ skipSync: true }),
      checkpoints: summaryMode ? productStore.listCheckpoints().map(cp =>
        cp.diffPatch ? { ...cp, diffPatch: '', diffDeferred: true } : cp) : productStore.listCheckpoints(),
      settings: productStore.getPublicSettings(),
      hostCapabilities,
      models: discovery.models,
      magpieConnected: discovery.connected,
      magpieDiscovery: summaryMode ? { ...discovery, models: undefined } : discovery,
      agents: [getBuiltinOsmatAgent()],
      workspaces,
      osmatHome: productStore.osmatHome
        ? {
            rootDir: productStore.osmatHome.rootDir,
            configFile: productStore.osmatHome.configFile,
            memoryDir: productStore.osmatHome.memoryDir,
            skillsDir: productStore.osmatHome.skillsDir,
            memoryPrivacy: productStore.osmatHome.memoryPrivacy,
            initialized: productStore.osmatHome.initialized,
          }
        : {
            rootDir: resolveDefaultOsmatHomeDir(),
            configFile: `${resolveDefaultOsmatHomeDir()}/config.json`,
            memoryDir: `${resolveDefaultOsmatHomeDir()}/memory`,
            skillsDir: `${resolveDefaultOsmatHomeDir()}/skills`,
            memoryPrivacy: 'file-only' as const,
            initialized: false,
          },
    }));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/osmat-home') {
    const layout = productStore.osmatHome;
    const fallbackRoot = resolveDefaultOsmatHomeDir();
    sendJson(res, 200, {
      ok: true,
      osmatHome: layout
        ? {
            rootDir: layout.rootDir,
            configFile: layout.configFile,
            memoryDir: layout.memoryDir,
            skillsDir: layout.skillsDir,
            memoryPrivacy: layout.memoryPrivacy,
            initialized: layout.initialized,
          }
        : {
            rootDir: fallbackRoot,
            configFile: `${fallbackRoot}/config.json`,
            memoryDir: `${fallbackRoot}/memory`,
            skillsDir: `${fallbackRoot}/skills`,
            memoryPrivacy: 'file-only' as const,
            initialized: false,
          },
    });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/osmat-home/open') {
    const targetDir = productStore.osmatHome?.rootDir ?? resolveDefaultOsmatHomeDir();
    const outcome = await openOsmatHomeInExplorer(targetDir);
    sendJson(res, outcome.ok ? 200 : 500, {
      ok: outcome.ok,
      rootDir: targetDir,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/local-integrations/discover') {
    const discovered = await discoverLocalIntegrations({
      fetchImpl: options.fetchImpl,
      productStore,
      magpiePluginStore: options.magpiePluginStore,
    });
    sendJson(res, 200, discovered);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/local-integrations/connect') {
    const body = await readJsonBody(req);
    const rawTarget = typeof body.target === 'string' ? body.target.trim().toLowerCase() : '';
    if (rawTarget !== 'magpie' && rawTarget !== 'ccs') {
      sendJson(res, 400, { ok: false, error: 'invalid_target', message: 'Target must be "magpie" or "ccs".' });
      return true;
    }
    const mode = body.mode === 'import-provider' ? 'import-provider' : 'proxy';
    const outcome = await connectLocalIntegration({
      target: rawTarget,
      mode,
      providerAppType: typeof body.providerAppType === 'string' ? body.providerAppType.trim() : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId.trim() : undefined,
      enableMagpiePlugin: typeof body.enableMagpiePlugin === 'boolean' ? body.enableMagpiePlugin : true,
      store,
      productStore,
      magpiePluginStore: options.magpiePluginStore,
      discoveryOptions: { fetchImpl: options.fetchImpl },
    });
    if (outcome.ok) invalidateMagpieDashboardCache(options.magpiePluginStore);
    sendJson(res, outcome.ok ? 200 : 400, { ...outcome, settings: productStore.getPublicSettings() });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/notifications/fcm/status') {
    if (!options.fcmPush) {
      sendJson(res, 200, { ok: true, configured: false, serviceAccountSource: 'none', deviceCount: 0, devices: [], channelId: OSMAT_FCM_CHANNEL_ID });
      return true;
    }
    sendJson(res, 200, options.fcmPush.getPublicStatus());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/notifications/fcm/register') {
    if (!options.fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const body = await readJsonBody(req);
    const token = typeof body.token === 'string' ? body.token : '';
    const reg = options.fcmPush.registerDevice({
      token,
      deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
      platform: typeof body.platform === 'string' ? body.platform : undefined,
      appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
    });
    if (!reg.ok) {
      sendJson(res, 400, { ok: false, error: reg.error ?? 'invalid_fcm_token', message: '无效的 Firebase 设备推送令牌。' });
      return true;
    }
    sendJson(res, 200, { ok: true, device: reg.device, status: options.fcmPush.getPublicStatus() });
    return true;
  }

  const fcmDevDeleteMatch = method === 'DELETE' ? /^\/v1\/notifications\/fcm\/devices\/([^/]+)$/.exec(pathname) : null;
  if (fcmDevDeleteMatch) {
    if (!options.fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const deviceId = decodeURIComponent(fcmDevDeleteMatch[1]!);
    const removed = options.fcmPush.removeDevice(deviceId);
    sendJson(res, removed ? 200 : 404, { ok: removed, removed, status: options.fcmPush.getPublicStatus() });
    return true;
  }

  if (method === 'POST' && (pathname === '/v1/notifications/fcm/test' || pathname === '/v1/notifications/fcm/send')) {
    if (!options.fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const body = await readJsonBody(req);
    const isTest = pathname.endsWith('/test');
    const title = typeof body.title === 'string' && body.title.trim()
      ? body.title.trim()
      : (isTest ? 'Osmat 推送测试' : 'Osmat');
    const msgBody = typeof body.body === 'string' && body.body.trim()
      ? body.body.trim()
      : (isTest ? 'Firebase Cloud Messaging 推送通道已就绪（非驻留微信式提醒）。' : '');
    const type = body.type === 'reply' || body.type === 'approval' || body.type === 'cancel_approval' || body.type === 'test' || body.type === 'alert'
      ? body.type
      : (isTest ? 'test' : 'alert');
    const outcome = await options.fcmPush.sendNotification({
      title,
      body: msgBody,
      type,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      runId: typeof body.runId === 'string' ? body.runId : undefined,
      approvalId: typeof body.approvalId === 'string' ? body.approvalId : undefined,
      deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
      suppressWhenPcActive: !isTest && body.suppressWhenPcActive === true,
    });
    sendJson(res, outcome.ok ? 200 : 400, outcome);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/models/probe') {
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
      return true;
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

    let extraHeaders: Record<string, string> | undefined;
    if (
      sameOriginWithPlugin &&
      effectiveBase.toLowerCase().startsWith('https://') &&
      effMagpie?.cfClientId &&
      effMagpie?.cfClientSecret
    ) {
      extraHeaders = {
        'CF-Access-Client-Id': effMagpie.cfClientId,
        'CF-Access-Client-Secret': effMagpie.cfClientSecret,
      };
    }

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
    return true;
  }

  if (method === 'GET' && pathname === '/v1/product/settings') {
    sendJson(res, 200, { ok: true, settings: productStore.getPublicSettings() });
    return true;
  }

  if ((method === 'POST' || method === 'PATCH') && pathname === '/v1/product/settings') {
    const body = await readJsonBody(req);
    const current = productStore.getSettings();
    const clearKey = body.clearUpstreamApiKey === true || body.clearApiKey === true;
    const clearHubToken = body.clearAgentHubToken === true;
    const clearHubCookie = body.clearAgentHubCookie === true;
    const clearHubCfSecret = body.clearAgentHubCfSecret === true;
    const rawUpstreamKey =
      typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim()
        ? body.upstreamApiKey.trim()
        : typeof body.apiKey === 'string' && body.apiKey.trim()
          ? body.apiKey.trim()
          : '';
    const nextUpstreamKey =
      rawUpstreamKey && !isMaskedApiKeyPlaceholder(rawUpstreamKey, maskSecretKey(current.upstreamApiKey))
        ? rawUpstreamKey
        : '';
    const rawHubToken = typeof body.agentHubToken === 'string' ? body.agentHubToken.trim() : '';
    const nextHubToken =
      rawHubToken && !isMaskedApiKeyPlaceholder(rawHubToken, maskSecretKey(current.agentHubToken))
        ? rawHubToken
        : '';
    const rawHubCookie = typeof body.agentHubCookie === 'string' ? body.agentHubCookie.trim() : '';
    const nextHubCookie =
      rawHubCookie && !isMaskedApiKeyPlaceholder(rawHubCookie)
        ? rawHubCookie
        : '';
    const rawHubCfSecret = typeof body.agentHubCfClientSecret === 'string' ? body.agentHubCfClientSecret.trim() : '';
    const nextHubCfSecret =
      rawHubCfSecret && !isMaskedApiKeyPlaceholder(rawHubCfSecret, maskSecretKey(current.agentHubCfClientSecret))
        ? rawHubCfSecret
        : '';
    const profilesPatch = parseModelProfilesPatchFromBody(body);
    const patch: Partial<ProductSettings> & { modelProfilePatches?: ReturnType<typeof parseModelProfilesPatchFromBody>['modelProfiles'] } = {
      ...(typeof body.startInstruction === 'string' ? { startInstruction: body.startInstruction } : {}),
      ...(typeof body.defaultModelId === 'string' ? { defaultModelId: body.defaultModelId } : {}),
      ...(typeof body.defaultHarnessMode === 'string' ? { defaultHarnessMode: body.defaultHarnessMode as HarnessMode } : {}),
      ...(typeof body.defaultExecutionPlane === 'string' ? { defaultExecutionPlane: body.defaultExecutionPlane as ExecutionPlane } : {}),
      ...(typeof body.upstreamBaseUrl === 'string'
        ? { upstreamBaseUrl: body.upstreamBaseUrl }
        : typeof body.apiBaseUrl === 'string'
          ? { upstreamBaseUrl: body.apiBaseUrl }
          : {}),
      ...(clearKey ? { upstreamApiKey: '' } : nextUpstreamKey ? { upstreamApiKey: nextUpstreamKey } : {}),
      ...(profilesPatch.modelProfiles !== undefined ? { modelProfilePatches: profilesPatch.modelProfiles } : {}),
      ...(profilesPatch.activeModelProfileId !== undefined ? { activeModelProfileId: profilesPatch.activeModelProfileId } : {}),
      ...(typeof body.agentHubBaseUrl === 'string' ? { agentHubBaseUrl: body.agentHubBaseUrl } : {}),
      ...(clearHubToken ? { agentHubToken: '' } : nextHubToken ? { agentHubToken: nextHubToken } : {}),
      ...(clearHubCookie ? { agentHubCookie: '' } : nextHubCookie ? { agentHubCookie: nextHubCookie } : {}),
      ...(typeof body.agentHubCfClientId === 'string' ? { agentHubCfClientId: body.agentHubCfClientId } : {}),
      ...(clearHubCfSecret ? { agentHubCfClientSecret: '' } : nextHubCfSecret ? { agentHubCfClientSecret: nextHubCfSecret } : {}),
      ...(Array.isArray(body.sidebarPages) ? { sidebarPages: body.sidebarPages.map((p) => String(p)) } : {}),
      ...(typeof body.smartPcActiveMute === 'boolean' ? { smartPcActiveMute: body.smartPcActiveMute } : {}),
      ...(typeof body.fcmEnabled === 'boolean' ? { fcmEnabled: body.fcmEnabled } : {}),
      ...(typeof body.notificationsEnabled === 'boolean' ? { notificationsEnabled: body.notificationsEnabled } : {}),
    };
    productStore.updateSettings(patch);
    const updated = productStore.getSettings();
    const agentHubAccountChanged =
      updated.agentHubBaseUrl !== current.agentHubBaseUrl ||
      updated.agentHubToken !== current.agentHubToken ||
      updated.agentHubCookie !== current.agentHubCookie;
    if (agentHubAccountChanged) {
      options.onAgentHubAccountChanged?.();
    }
    invalidateMagpieDiscoveryCache(store);
    invalidateMagpieDashboardCache(options.magpiePluginStore);
    sendJson(res, 200, { ok: true, settings: productStore.getPublicSettings() });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/sessions/search') {
    const q = (reqUrl.searchParams.get('q') ?? '').trim();
    const limitRaw = Number.parseInt(reqUrl.searchParams.get('limit') ?? '20', 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 20;
    const offsetRaw = Number.parseInt(reqUrl.searchParams.get('offset') ?? '0', 10);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
    const hits = productStore.searchSessions(q, limit, offset);
    sendJson(res, 200, { ok: true, query: q, hits, count: hits.length, offset, limit });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/sessions') {
    const includeArchived = parseBoolParam(reqUrl.searchParams.get('includeArchived'));
    const summaryMode = parseBoolParam(reqUrl.searchParams.get('summary'));
    const { cache, bootNonce } = getProductResponseCache(productStore);
    const etag = `W/"s-${bootNonce}-${productStore.getRevision()}-${includeArchived ? 1 : 0}-${summaryMode ? 1 : 0}"`;
    const cacheKey = `sessions:${productStore.dataDir ?? 'mem'}:${includeArchived ? 1 : 0}:${summaryMode ? 1 : 0}`;
    cache.send(req, res, cacheKey, etag, () => ({
      ok: true,
      sessions: summaryMode ? productStore.listSessionSummaries(includeArchived) : productStore.listSessions(includeArchived),
    }));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/sessions') {
    const body = await readJsonBody(req);
    let validatedWorkspacePath: string | undefined;
    if (typeof body.workspacePath === 'string' && body.workspacePath.trim()) {
      const reg = resolveStrictRegisteredWorkspace(body.workspacePath, options);
      if (!reg) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
        return true;
      }
      validatedWorkspacePath = reg;
    }
    const sessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : typeof body.id === 'string' && body.id.trim()
          ? body.id.trim()
          : undefined;
    if (sessionId && productStore.getSession(sessionId)) {
      sendJson(res, 409, {
        ok: false,
        code: 'SESSION_ALREADY_EXISTS',
        error: 'SESSION_ALREADY_EXISTS',
        message: `Session "${sessionId}" already exists.`,
      });
      return true;
    }
    const session = productStore.createSession({
      sessionId,
      title: typeof body.title === 'string' ? body.title : undefined,
      workspaceLabel: typeof body.workspaceLabel === 'string' ? body.workspaceLabel : undefined,
      workspacePath: validatedWorkspacePath,
      agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
      strengthProfile: typeof body.strengthProfile === 'string' ? (body.strengthProfile as ModelStrengthProfile) : undefined,
      effort: isReasoningEffort(body.effort) ? body.effort : '',
      modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
      harnessMode: typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : undefined,
      executionPlane: typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      archived: typeof body.archived === 'boolean' ? body.archived : undefined,
    });
    sendJson(res, 200, { ok: true, session });
    return true;
  }

  const branchMatch = method === 'POST' ? /^\/v1\/sessions\/([^/]+)\/branch$/.exec(pathname) : null;
  if (branchMatch) {
    const sid = decodeURIComponent(branchMatch[1]!);
    const body = await readJsonBody(req);
    const entryId = typeof body.entryId === 'string' && body.entryId.trim() ? body.entryId.trim() : undefined;
    const newTitle =
      typeof body.newTitle === 'string' && body.newTitle.trim()
        ? body.newTitle.trim()
        : typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : undefined;
    const branched = productStore.branchSession(sid, entryId, newTitle);
    if (!branched) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" or entry "${entryId ?? ''}" not found.` });
      return true;
    }
    sendJson(res, 200, { ok: true, session: branched });
    return true;
  }

  const exportMatch = method === 'GET' ? /^\/v1\/sessions\/([^/]+)\/export$/.exec(pathname) : null;
  if (exportMatch) {
    const sid = decodeURIComponent(exportMatch[1]!);
    const exported = productStore.exportSessionMarkdown(sid);
    if (!exported) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
      return true;
    }
    sendJson(res, 200, { ok: true, sessionId: sid, ...exported });
    return true;
  }

  const sessionItemMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionItemMatch) {
    const sid = decodeURIComponent(sessionItemMatch[1]!);
    if (method === 'GET') {
      const activeBranchOnly = reqUrl.searchParams.get('branch') === 'active';
      const limitParam = reqUrl.searchParams.get('limit');
      const offsetParam = reqUrl.searchParams.get('offset');
      if (limitParam !== null) {
        const limit = Number.parseInt(limitParam, 10) || 100;
        const offset = Number.parseInt(offsetParam ?? '0', 10) || 0;
        const page = productStore.getSessionPage(sid, { offset, limit, activeBranchOnly });
        if (!page) sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
        else sendJson(res, 200, { ok: true, session: page.session, totalEntries: page.totalEntries, offset, limit });
        return true;
      }
      const sRev = productStore.getSessionRevision(sid);
      if (sRev === undefined) {
        sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
        return true;
      }
      const cacheKey = activeBranchOnly ? `sess:${sid}:active` : `sess:${sid}`;
      const { cache, bootNonce } = getProductResponseCache(productStore);
      const etag = `W/"${activeBranchOnly ? 'sia' : 'si'}-${bootNonce}-${sRev}-${encodeURIComponent(sid)}"`;
      cache.send(req, res, cacheKey, etag, () => {
        const session = productStore.getSession(sid)!;
        if (!activeBranchOnly) return { ok: true, session };
        const leaf = session.activeLeafId === undefined ? session.entries.at(-1)?.id ?? null : session.activeLeafId;
        return { ok: true, session: { ...session, entries: sessionBranch(session.entries, leaf) } };
      });
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      let validatedWorkspacePath: string | undefined;
      const clearWorkspace = body.workspacePath === '';
      if (typeof body.workspacePath === 'string' && body.workspacePath.trim()) {
        const reg = resolveStrictRegisteredWorkspace(body.workspacePath, options);
        if (!reg) {
          sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
          return true;
        }
        validatedWorkspacePath = reg;
      }
      const updated = productStore.updateSession(sid, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
        ...(typeof body.workspaceLabel === 'string' ? { workspaceLabel: body.workspaceLabel } : {}),
        ...(clearWorkspace ? { workspacePath: '', workspaceLabel: '' } : validatedWorkspacePath ? { workspacePath: validatedWorkspacePath } : {}),
        ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
        ...(typeof body.strengthProfile === 'string' ? { strengthProfile: body.strengthProfile as ModelStrengthProfile } : {}),
        ...(body.effort === '' || isReasoningEffort(body.effort) ? { effort: body.effort } : {}),
        ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
        ...(typeof body.harnessMode === 'string' ? { harnessMode: body.harnessMode as HarnessMode } : {}),
        ...(typeof body.executionPlane === 'string' ? { executionPlane: body.executionPlane as ExecutionPlane } : {}),
        ...(body.activeLeafId === null ? { activeLeafId: null } : typeof body.activeLeafId === 'string' ? { activeLeafId: body.activeLeafId } : {}),
        ...(Array.isArray(body.allowedTools) ? { allowedTools: body.allowedTools.filter((t): t is string => typeof t === 'string') } : {}),
        ...(Array.isArray(body.todos) ? { todos: body.todos as Parameters<ProductStore['updateSession']>[1]['todos'] } : {}),
      });
      if (!updated) sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
      else sendJson(res, 200, { ok: true, session: updated });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = productStore.deleteSession(sid);
      options.sessionCwds.delete(sid);
      const { cache: respCache } = getProductResponseCache(productStore);
      respCache.delete(`sess:${sid}`);
      respCache.delete(`sess:${sid}:active`);
      if (!deleted) sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
      else sendJson(res, 200, { ok: true, deleted: true, sessionId: sid });
      return true;
    }
  }

  if (method === 'GET' && pathname === '/v1/checkpoints') {
    const sessionId = reqUrl.searchParams.get('sessionId') ?? undefined;
    sendJson(res, 200, { ok: true, checkpoints: productStore.listCheckpoints(sessionId) });
    return true;
  }

  const rollbackMatch = method === 'POST' ? /^\/v1\/checkpoints\/([^/]+)\/rollback$/.exec(pathname) : null;
  if (rollbackMatch) {
    const cpId = decodeURIComponent(rollbackMatch[1]!);
    const cpRec = productStore.getCheckpointMeta(cpId);
    if (!cpRec) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Checkpoint "${cpId}" not found.` });
      return true;
    }
    const cpWsRoot = cpRec.workspacePath
      ?? (cpRec.sessionId ? productStore.getSession(cpRec.sessionId)?.workspacePath : undefined);
    let resolvedRollbackRoot = workspace.rootDir;
    if (cpWsRoot?.trim()) {
      const regRoot = resolveStrictRegisteredWorkspace(cpWsRoot, options);
      if (!regRoot) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Checkpoint workspace is not registered.' });
        return true;
      }
      resolvedRollbackRoot = regRoot;
    }
    const targetWorkspace = getOrCreateWorkspaceOps(resolvedRollbackRoot, workspace, productStore.dataDir);
    const outcome = await productStore.rollbackCheckpoint(cpId, targetWorkspace);
    if (!outcome.ok || !outcome.checkpoint) {
      const isMissing = outcome.error?.includes('not found');
      sendJson(res, isMissing ? 404 : 409, { ok: false, error: isMissing ? 'not_found' : 'rollback_failed', message: outcome.error });
      return true;
    }
    store.publishEvent('checkpoint.rolled_back', { checkpointId: cpId, filePath: outcome.checkpoint.filePath });
    sendJson(res, 200, { ok: true, checkpoint: outcome.checkpoint });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/memory') {
    const state = productStore.getMemoryState();
    sendJson(res, 200, {
      ok: true, memory: state, state,
      memoryMd: productStore.serializeMemory('MEMORY.md'),
      userMd: productStore.serializeMemory('USER.md'),
      ...state,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/memory') {
    const body = await readJsonBody(req);
    const rawAction = String(body.action ?? body.operation ?? 'read').toLowerCase();
    const action: 'read' | 'add' | 'patch' | 'remove' =
      rawAction === 'add' || rawAction === 'patch' || rawAction === 'remove' ? rawAction : 'read';
    const target: MemoryTargetFile = String(body.target ?? 'MEMORY.md').trim().toLowerCase().startsWith('user')
      ? 'USER.md'
      : 'MEMORY.md';
    const result = productStore.mutateMemory({
      action, target,
      content: typeof body.content === 'string' ? body.content : undefined,
      oldText: typeof body.oldText === 'string' ? body.oldText : undefined,
    });
    sendJson(res, result.ok ? 200 : 400, {
      ...result, memory: result.state,
      memoryMd: productStore.serializeMemory('MEMORY.md'),
      userMd: productStore.serializeMemory('USER.md'),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/skills') {
    const wsParam = reqUrl.searchParams.get('workspacePath')?.trim();
    const resolvedWs = wsParam ? resolveStrictRegisteredWorkspace(wsParam, options) : null;
    let skills;
    if (resolvedWs) {
      skills = (await resolveWorkspaceSkillsAsync(productStore, resolvedWs)).skills;
    } else {
      await productStore.syncDiskSkillsIfStaleAsync();
      skills = productStore.listSkills({ skipSync: true });
    }
    sendJson(res, 200, { ok: true, skills });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/skills') {
    const body = await readJsonBody(req);
    if (typeof body.name !== 'string' || !body.name.trim() || typeof body.content !== 'string' || !body.content.trim()) {
      sendJson(res, 400, { ok: false, error: 'invalid_skill', message: 'Non-empty skill name and content are required.' });
      return true;
    }
    const created = productStore.createSkill({
      id: typeof body.id === 'string' ? body.id : undefined,
      name: body.name,
      category: typeof body.category === 'string' ? (body.category as SkillCategory) : 'custom',
      summary: typeof body.summary === 'string' ? body.summary : body.name,
      content: body.content,
      autoLoad: typeof body.autoLoad === 'boolean' ? body.autoLoad : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      requiresTools: Array.isArray(body.requiresTools) ? body.requiresTools.map((t) => String(t)) : undefined,
    });
    sendJson(res, created.ok ? 200 : 400, { ...created, skills: productStore.listSkills({ skipSync: true }) });
    return true;
  }

  const skillItemMatch = /^\/v1\/skills\/([^/]+)$/.exec(pathname);
  if (skillItemMatch) {
    const skillId = decodeURIComponent(skillItemMatch[1]!);
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const onlyToggle =
        typeof body.enabled === 'boolean' &&
        body.name === undefined && body.summary === undefined && body.content === undefined &&
        body.category === undefined && body.autoLoad === undefined && body.requiresTools === undefined;
      const updated = onlyToggle
        ? productStore.toggleSkill(skillId, Boolean(body.enabled))
        : productStore.patchSkill(skillId, {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.category === 'string' ? { category: body.category as SkillCategory } : {}),
            ...(typeof body.autoLoad === 'boolean' ? { autoLoad: body.autoLoad } : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(Array.isArray(body.requiresTools) ? { requiresTools: body.requiresTools.map((t) => String(t)) } : {}),
          });
      const status = updated.ok ? 200 : updated.error?.includes('not found') ? 404 : 400;
      sendJson(res, status, { ...updated, skills: productStore.listSkills({ skipSync: true }) });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = productStore.deleteSkill(skillId);
      const status = deleted.ok ? 200 : deleted.error?.includes('not found') ? 404 : 400;
      sendJson(res, status, { ...deleted, ...(deleted.ok ? { deleted: true, id: skillId } : {}), skills: productStore.listSkills({ skipSync: true }) });
      return true;
    }
  }

  return handleProductRuntimeRoute(req, res, pathname, method, store, options);
}
