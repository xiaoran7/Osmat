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
  EmbeddedAgentDescriptor, ExecutionPlane, HarnessMode, MemoryTargetFile, ModelStrengthProfile,
  WireStreamFn, WorkspaceDirectoryEntry,
} from '@osmat/protocol';
import { estimateTextTokens, isPermissionPolicy, isReasoningEffort, projectActiveBranchEntries, validateAssistantPersonasPatch } from '@osmat/protocol';
import { resolveSessionCreationPersonaDefaults } from './assistant-persona-runtime.js';
import type { AdbCommandRunner } from './android-apk-inspector.js';
import type { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import type { CollabRuntime } from './routes-collab.js';
import type { CrossDeviceBridge } from './cross-device-bridge.js';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import type { DiagnosticsErrorRingBuffer } from './diagnostics-bundle.js';
import { JsonResponseCache } from './http-perf.js';
import { handleAutomationRoute, type AutomationServices } from './routes-automation.js';
import { SERVER_VERSION } from './index.js';
import type { DovetPluginStore } from './dovet-plugin-store.js';
import type { FcmPushService } from './fcm-push.js';
import { isFallbackMagpieAllowed, resolveFallbackMagpieUrl, resolveGatewayAdapter } from './gateway-adapter-resolver.js';
import type { MagpiePluginAdapter } from './magpie-plugin-adapter.js';
import type { MagpiePluginLifecycleHost } from './magpie-plugin-lifecycle.js';
import { maskSecretKey, type ProductSettings, type ProductStore } from './product-store.js';
import { parseWebSearchSettingsPatch } from './product-settings-helpers.js';
import { InvalidActiveLeafIdError } from './product-store-helpers.js';
import { parseSessionSearchRequest } from './product-search-params.js';
import { clampSessionPageLimit, clampSessionPageOffset, computeSiblingBranchDescriptors } from './session-page-helpers.js';
import { invalidatePreviewPromptCache } from './prompt-preview.js';
import { MAX_PROFILES, parseModelProfilesPatchFromBody } from './model-provider-profiles.js';
import { parseGenerationParamsFromBody, validateProfilePatchesGenerationParams } from './generation-params-helpers.js';
import { handleModelProbeRoute } from './routes-product-models.js';
import { handleWorkspaceDreams } from './routes-workspace-dreams.js';
import { handleSidechat } from './isolated-model-turn.js';
import { handleTranslateRoute } from './routes-translate.js';
import { handleProductSkillsRoute } from './routes-skills.js';
import { handleProductCommandsRoute } from './routes-commands.js';
import { handleProductRulesRoute } from './routes-rules.js';
import { handleProductHooksRoute } from './routes-hooks.js';
import {
  openOsmatHomeInExplorer,
  resolveDefaultOsmatHomeDir,
  serializeOsmatHomeMetadata,
  validateConfigBaseUrl,
  type OsmatConfigDiagnostic,
} from './osmat-home.js';
import { connectLocalIntegration, discoverLocalIntegrations } from './local-integrations.js';
import { getOrCreateWorkspaceOps, handleProductRuntimeRoute, probeHostCapabilities } from './routes-product-runtime.js';
import { handleLocalMcpRoute } from './routes-local-mcp.js';
import { handleConfigBackupRoute } from './routes-config-backup.js';
import { handleDiagnosticsRoute } from './routes-diagnostics.js';
import { handleDocumentExtractRoute } from './routes-document-extract.js';
import { handleNotificationsRoute } from './routes-notifications.js';
import {
  discoverMagpieModelsReadOnly,
  hasSameUrlOrigin,
  invalidateMagpieDiscoveryCache,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  resolveEffectiveUpstreamBase,
  sendJson,
} from './routes-v2.js';
import { handleSkillSourcesRoute } from './routes-skill-sources.js';
import { handleTurnRestoreRoute } from './turn-restore.js';
import type { OsmatHubStore } from './store.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatProductRouteOptions extends AutomationServices {
  productStore: ProductStore;
  workspace: NodeWorkspaceOperations;
  desktopBridge: DesktopNativeBridge;
  runnerSidecar?: AgentHubRunnerSidecarManager;
  diagnosticsErrors?: DiagnosticsErrorRingBuffer;
  workspaceBrowser?: RegisteredWorkspaceBrowser;
  collabRuntime?: CollabRuntime;
  magpiePlugin?: MagpiePluginAdapter;
  magpieLifecycle?: MagpiePluginLifecycleHost;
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

function buildBootstrapWorkspacesSig(workspaces: ReadonlyArray<WorkspaceDirectoryEntry>): string {
  return workspaces
    .map((w) => [
      w.id,
      w.path,
      w.label,
      w.exists ? '1' : '0',
      w.isGitRepo === undefined ? '' : w.isGitRepo ? '1' : '0',
      w.gitBranch ?? '',
      w.gitDirtyCount ?? '',
      w.gitAhead ?? '',
      w.gitBehind ?? '',
      w.gitRepoName ?? '',
      w.gitLastCommitHash ?? '',
      w.gitLastCommitSubject ?? '',
    ].join('\x1f'))
    .join('\x1e');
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
    const allowFallbackMagpie = isFallbackMagpieAllowed(options.magpieLifecycle, options.magpieUrl);
    const effectiveMagpieUrl = settings.upstreamBaseUrl.trim() || resolveFallbackMagpieUrl(options.magpieLifecycle, options.magpieUrl);
    const effectiveApiKey =
      settings.upstreamBaseUrl.trim() && hasSameUrlOrigin(effectiveMagpieUrl, settings.upstreamBaseUrl)
        ? settings.upstreamApiKey
        : '';
    const includeArchived = parseBoolParam(reqUrl.searchParams.get('includeArchived'));
    const forceRefresh = parseBoolParam(reqUrl.searchParams.get('refresh'));
    const summaryMode = parseBoolParam(reqUrl.searchParams.get('summary'));
    const fastMode = parseBoolParam(reqUrl.searchParams.get('fast'));
    const [discovery, hostCapabilities, workspaces] = await Promise.all([
      discoverMagpieModelsReadOnly(store, effectiveMagpieUrl, effectiveApiKey, options.fetchImpl, {
        useCache: !forceRefresh,
        allowStale: !forceRefresh,
        timeoutMs: fastMode ? 800 : 3_500,
        skipEnvFallback: !allowFallbackMagpie,
        gatewayAdapter: resolveGatewayAdapter(options.magpiePlugin, effectiveMagpieUrl, options.magpieLifecycle),
      }),
      probeHostCapabilities(fastMode ? { ...options, skipAdbProbe: true } : options),
      options.workspaceBrowser ? options.workspaceBrowser.listWorkspaces(forceRefresh) : Promise.resolve([]),
      productStore.syncDiskSkillsIfStaleAsync(forceRefresh),
    ]);
    const optionalPlugins = {
      magpie: Boolean(options.magpiePlugin?.getPublicConfig().enabled),
      dovet: Boolean(options.dovetPluginStore?.getRawConfig().enabled),
    };
    const bootstrapHostCapabilities = {
      ...hostCapabilities,
      optionalPlugins,
    };
    const wsSig = buildBootstrapWorkspacesSig(workspaces);
    const modelsSig = JSON.stringify(discovery.models);
    const dynHash = createHash('sha256')
      .update(`${discovery.errorCode ?? ''}\0${discovery.endpoint ?? ''}\0${modelsSig}\0${hostCapabilities.gitBranch ?? ''}\0${wsSig}`)
      .digest('hex')
      .slice(0, 16);
    const { cache, bootNonce } = getProductResponseCache(productStore);
    const etag = `W/"b-${bootNonce}-${productStore.getRevision()}-${store.getRevision()}-${summaryMode ? 1 : 0}-${includeArchived ? 1 : 0}-${fastMode ? 1 : 0}-${discovery.connected ? 1 : 0}-${discovery.discoveredCount}-${hostCapabilities.gitDirtyCount ?? 0}-${hostCapabilities.adbDevicesCount ?? 0}-${hostCapabilities.desktopDriverAvailable ? 1 : 0}-${optionalPlugins.magpie ? 1 : 0}${optionalPlugins.dovet ? 1 : 0}-${dynHash}"`;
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
      hostCapabilities: bootstrapHostCapabilities,
      models: discovery.models,
      magpieConnected: discovery.connected,
      magpieDiscovery: summaryMode ? { ...discovery, models: undefined } : discovery,
      agents: [getBuiltinOsmatAgent()],
      workspaces,
      osmatHome: serializeOsmatHomeMetadata(productStore.osmatHome),
    }));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/osmat-home') {
    sendJson(res, 200, {
      ok: true,
      osmatHome: serializeOsmatHomeMetadata(productStore.osmatHome),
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
      magpiePlugin: options.magpiePlugin,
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
    const enableMagpiePlugin = typeof body.enableMagpiePlugin === 'boolean' ? body.enableMagpiePlugin : true;
    if (rawTarget === 'magpie' && enableMagpiePlugin && options.magpieLifecycle && !options.magpieLifecycle.isInstalled()) {
      options.magpieLifecycle.install({ enabled: false });
    }
    const capturedMagpiePlugin = options.magpiePlugin;
    const outcome = await connectLocalIntegration({
      target: rawTarget,
      mode,
      providerAppType: typeof body.providerAppType === 'string' ? body.providerAppType.trim() : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId.trim() : undefined,
      enableMagpiePlugin,
      store,
      productStore,
      magpiePlugin: capturedMagpiePlugin,
      getCurrentMagpiePlugin: options.magpieLifecycle
        ? () => options.magpieLifecycle!.getAdapterIfInstalled()
        : undefined,
      discoveryOptions: { fetchImpl: options.fetchImpl },
    });
    if (outcome.ok) {
      options.magpieLifecycle?.syncStateFromStore();
      options.magpiePlugin?.invalidateDashboardCache();
    }
    sendJson(res, outcome.ok ? 200 : 400, { ...outcome, settings: productStore.getPublicSettings() });
    return true;
  }

  if (await handleNotificationsRoute(req, res, pathname, method, options.fcmPush)) return true;

  if (method === 'POST' && pathname === '/v1/models/probe') {
    await handleModelProbeRoute(req, res, store, options);
    return true;
  }

  if (method === 'GET' && pathname === '/v1/product/settings') {
    sendJson(res, 200, { ok: true, settings: productStore.getPublicSettings() });
    return true;
  }

  if ((method === 'POST' || method === 'PATCH' || method === 'PUT') && pathname === '/v1/product/settings') {
    const body = await readJsonBody(req);
    const current = productStore.getSettings();
    const clearKey = body.clearUpstreamApiKey === true || body.clearApiKey === true;
    const clearHubToken = body.clearAgentHubToken === true;
    const clearHubCookie = body.clearAgentHubCookie === true;
    const clearHubCfSecret = body.clearAgentHubCfSecret === true || body.clearAgentHubCfClientSecret === true;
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
    const urlDiagnostics: OsmatConfigDiagnostic[] = [];
    if (body.upstreamBaseUrl !== undefined) {
      validateConfigBaseUrl('upstreamBaseUrl', body.upstreamBaseUrl, urlDiagnostics);
    }
    if (body.apiBaseUrl !== undefined) {
      validateConfigBaseUrl('apiBaseUrl', body.apiBaseUrl, urlDiagnostics);
    }
    if (body.agentHubBaseUrl !== undefined) {
      validateConfigBaseUrl('agentHubBaseUrl', body.agentHubBaseUrl, urlDiagnostics);
    }
    if (Array.isArray(body.modelProfiles)) {
      body.modelProfiles.forEach((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return;
        const rawBaseUrl = (item as Record<string, unknown>).baseUrl;
        if (rawBaseUrl !== undefined) {
          validateConfigBaseUrl(`modelProfiles[${idx}].baseUrl`, rawBaseUrl, urlDiagnostics);
        }
      });
    }
    const webSearchParsed = parseWebSearchSettingsPatch({
      body,
      current: current.webSearch,
      isMaskedPlaceholder: isMaskedApiKeyPlaceholder,
    });
    if (webSearchParsed.searxngUrlToValidate !== undefined) {
      validateConfigBaseUrl('webSearch.searxngUrl', webSearchParsed.searxngUrlToValidate, urlDiagnostics);
    }
    if (urlDiagnostics.length > 0) {
      const first = urlDiagnostics[0]!;
      const field = first.field ?? 'baseUrl';
      const message =
        first.code === 'FORBIDDEN_CONTROL_PLANE_PORT'
          ? `${field}：端口 3430 为 Magpie 控制面保留端口，禁止配置`
          : `${field}：URL 校验失败（${first.message}）`;
      sendJson(res, 400, {
        ok: false,
        error: first.code,
        code: first.code,
        field,
        message,
      });
      return true;
    }
    const profileGenCheck = validateProfilePatchesGenerationParams(body.modelProfiles);
    const generationCheck = profileGenCheck.ok ? validateAssistantPersonasPatch(body.assistantPersonas) : profileGenCheck;
    if (!generationCheck.ok) {
      sendJson(res, 400, { ok: false, error: 'invalid_generation_params', field: generationCheck.field, message: generationCheck.message });
      return true;
    }
    const profilesPatch = parseModelProfilesPatchFromBody(body);
    if ((profilesPatch.modelProfiles?.length ?? 0) > MAX_PROFILES) {
      sendJson(res, 400, {
        ok: false,
        error: 'too_many_model_profiles',
        message: `最多保存 ${MAX_PROFILES} 个模型服务商配置，请先删除不用的配置`,
      });
      return true;
    }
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
      ...(body.autoApprove && typeof body.autoApprove === 'object' && !Array.isArray(body.autoApprove)
        ? { autoApprove: body.autoApprove as ProductSettings['autoApprove'] }
        : {}),
      ...(Array.isArray(body.sessionGroups) ? { sessionGroups: body.sessionGroups as ProductSettings['sessionGroups'] } : {}),
      ...(Array.isArray(body.promptSnippets) ? { promptSnippets: body.promptSnippets as ProductSettings['promptSnippets'] } : {}),
      ...(webSearchParsed.patch ? { webSearch: webSearchParsed.patch } : {}),
      ...(Array.isArray(body.assistantPersonas) ? { assistantPersonas: body.assistantPersonas as ProductSettings['assistantPersonas'] } : {}),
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
    invalidateMagpieDiscoveryCache(store, { preserveStale: true });
    options.magpiePlugin?.invalidateDashboardCache();
    sendJson(res, 200, { ok: true, settings: productStore.getPublicSettings() });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/sessions/search') {
    const parsed = parseSessionSearchRequest(reqUrl.searchParams);
    if (!parsed.ok) {
      sendJson(res, 400, parsed);
      return true;
    }
    const hits = productStore.searchSessions(parsed.query, parsed.limit, parsed.offset, parsed.options);
    sendJson(res, 200, { ok: true, query: parsed.query, hits, count: hits.length, offset: parsed.offset, limit: parsed.limit });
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
    if (sessionId && productStore.getSessionEntryCount(sessionId) !== undefined) {
      sendJson(res, 409, {
        ok: false,
        code: 'SESSION_ALREADY_EXISTS',
        error: 'SESSION_ALREADY_EXISTS',
        message: `Session "${sessionId}" already exists.`,
      });
      return true;
    }
    const parsedGen = parseGenerationParamsFromBody(body);
    if (!parsedGen.ok) {
      sendJson(res, 400, { ok: false, error: 'invalid_generation_params', field: parsedGen.field, message: parsedGen.message });
      return true;
    }
    const personaDefaults = resolveSessionCreationPersonaDefaults({
      body, settings: productStore.getSettings(),
      parsedGenParams: parsedGen.value, hasExplicitGenParams: parsedGen.hasField,
    });
    const session = productStore.createSession({
      sessionId,
      title: typeof body.title === 'string' ? body.title : undefined,
      workspaceLabel: typeof body.workspaceLabel === 'string' ? body.workspaceLabel : undefined,
      workspacePath: validatedWorkspacePath,
      agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
      ...personaDefaults,
      strengthProfile: typeof body.strengthProfile === 'string' ? (body.strengthProfile as ModelStrengthProfile) : undefined,
      harnessMode: typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : undefined,
      ...(isPermissionPolicy(body.permissionPolicy) ? { permissionPolicy: body.permissionPolicy } : {}),
      executionPlane: typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      archived: typeof body.archived === 'boolean' ? body.archived : undefined,
      ...(body.groupId === null ? { groupId: null } : typeof body.groupId === 'string' ? { groupId: body.groupId } : {}),
      ...(Array.isArray(body.allowedTools) ? { allowedTools: body.allowedTools.filter((t): t is string => typeof t === 'string') } : {}),
    });
    sendJson(res, 200, { ok: true, session });
    return true;
  }

  const branchMatch = method === 'POST' ? /^\/v1\/sessions\/([^/]+)\/branch$/.exec(pathname) : null;
  if (branchMatch) {
    const sid = decodeURIComponent(branchMatch[1]!);
    const body = await readJsonBody(req);
    const rawBeforeEntry = body.beforeEntryId;
    const beforeEntryId = typeof rawBeforeEntry === 'string' ? rawBeforeEntry.trim() : undefined;
    if (rawBeforeEntry !== undefined && !beforeEntryId) {
      sendJson(res, 400, { ok: false, error: 'invalid_entry_id', message: 'beforeEntryId must be a non-empty string.' });
      return true;
    }
    const entryId = !beforeEntryId && typeof body.entryId === 'string' && body.entryId.trim() ? body.entryId.trim() : undefined;
    const newTitle =
      typeof body.newTitle === 'string' && body.newTitle.trim()
        ? body.newTitle.trim()
        : typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : undefined;
    const branchGroupId = body.groupId === null ? null : typeof body.groupId === 'string' ? body.groupId : undefined;
    const branchOpts = beforeEntryId || branchGroupId !== undefined
      ? { ...(beforeEntryId ? { beforeEntryId } : {}), ...(branchGroupId !== undefined ? { groupId: branchGroupId } : {}) }
      : undefined;
    const branched = productStore.branchSession(sid, entryId, newTitle, branchOpts);
    if (!branched) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" or entry "${beforeEntryId ?? entryId ?? ''}" not found.` });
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
      const tailParam = reqUrl.searchParams.get('tail');
      const tail = tailParam === '1' || tailParam === 'true';
      const sRev = productStore.getSessionRevision(sid);
      if (sRev === undefined) {
        sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
        return true;
      }
      const { cache, bootNonce } = getProductResponseCache(productStore);
      if (limitParam !== null || tail) {
        const limitRaw = limitParam !== null ? Number.parseInt(limitParam, 10) : undefined;
        const limit = clampSessionPageLimit(limitRaw);
        const offsetRaw = offsetParam !== null ? Number.parseInt(offsetParam, 10) : undefined;
        const reqOffset = clampSessionPageOffset(offsetRaw);
        const modeTag = tail ? 't' : 'p';
        const etagPrefix = tail ? (activeBranchOnly ? 'sita' : 'sit') : (activeBranchOnly ? 'sipa' : 'sip');
        const cacheKey = `sess:${sid}:${activeBranchOnly ? 'active' : 'all'}:${modeTag}:${reqOffset}:${limit}`;
        const etag = `W/"${etagPrefix}-${bootNonce}-${sRev}-${encodeURIComponent(sid)}-${reqOffset}-${limit}"`;
        cache.send(req, res, cacheKey, etag, () => {
          const page = productStore.getSessionPage(sid, { offset: reqOffset, limit, activeBranchOnly, tail })!;
          return {
            ok: true,
            session: page.session,
            totalEntries: page.totalEntries,
            offset: page.offset,
            limit: page.limit,
            hasMore: page.hasMore,
            ...(page.siblingBranches ? { siblingBranches: page.siblingBranches } : {}),
            ...(page.contextSummary ? { contextSummary: page.contextSummary } : {}),
          };
        });
        return true;
      }
      const cacheKey = activeBranchOnly ? `sess:${sid}:active` : `sess:${sid}`;
      const etag = `W/"${activeBranchOnly ? 'sia' : 'si'}-${bootNonce}-${sRev}-${encodeURIComponent(sid)}"`;
      cache.send(req, res, cacheKey, etag, () => {
        const session = productStore.getSession(sid)!;
        if (!activeBranchOnly) return { ok: true, session };
        const activeEntries = projectActiveBranchEntries(session.entries, session.activeLeafId);
        return {
          ok: true,
          session: { ...session, entries: activeEntries },
          siblingBranches: computeSiblingBranchDescriptors(session.entries, activeEntries),
        };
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
      const parsedGen = parseGenerationParamsFromBody(body);
      if (!parsedGen.ok) {
        sendJson(res, 400, { ok: false, error: 'invalid_generation_params', field: parsedGen.field, message: parsedGen.message });
        return true;
      }
      const prevWorkspacePath = productStore.getSessionWorkspacePath(sid);
      let updated: ReturnType<ProductStore['updateSession']>;
      try {
        updated = productStore.updateSession(sid, {
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
          ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
          ...(body.groupId === null ? { groupId: null } : typeof body.groupId === 'string' ? { groupId: body.groupId } : {}),
          ...(typeof body.workspaceLabel === 'string' ? { workspaceLabel: body.workspaceLabel } : {}),
          ...(clearWorkspace ? { workspacePath: '', workspaceLabel: '' } : validatedWorkspacePath ? { workspacePath: validatedWorkspacePath } : {}),
          ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
          ...(body.assistantId === null ? { assistantId: null } : typeof body.assistantId === 'string' ? { assistantId: body.assistantId } : {}),
          ...(body.assistantInstruction === null ? { assistantInstruction: null } : typeof body.assistantInstruction === 'string' ? { assistantInstruction: body.assistantInstruction } : {}),
          ...(typeof body.strengthProfile === 'string' ? { strengthProfile: body.strengthProfile as ModelStrengthProfile } : {}),
          ...(body.effort === '' || isReasoningEffort(body.effort) ? { effort: body.effort } : {}),
          ...(parsedGen.hasField ? { generationParams: parsedGen.value ?? null } : {}),
          ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
          ...(typeof body.harnessMode === 'string' ? { harnessMode: body.harnessMode as HarnessMode } : {}),
          ...(body.permissionPolicy === null ? { permissionPolicy: null } : isPermissionPolicy(body.permissionPolicy) ? { permissionPolicy: body.permissionPolicy } : {}),
          ...(typeof body.executionPlane === 'string' ? { executionPlane: body.executionPlane as ExecutionPlane } : {}),
          ...(body.activeLeafId === null ? { activeLeafId: null } : typeof body.activeLeafId === 'string' ? { activeLeafId: body.activeLeafId } : {}),
          ...(Array.isArray(body.allowedTools) ? { allowedTools: body.allowedTools.filter((t): t is string => typeof t === 'string') } : {}),
          ...(Array.isArray(body.todos) ? { todos: body.todos as Parameters<ProductStore['updateSession']>[1]['todos'] } : {}),
        }, { summary: parseBoolParam(reqUrl.searchParams.get('summary')) });
      } catch (err) {
        if (err instanceof InvalidActiveLeafIdError) {
          sendJson(res, 400, { ok: false, error: err.code, message: err.message });
          return true;
        }
        throw err;
      }
      if (!updated) {
        sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sid}" not found.` });
      } else {
        if (clearWorkspace || (validatedWorkspacePath !== undefined && validatedWorkspacePath !== prevWorkspacePath)) {
          options.sessionCwds.delete(sid);
        }
        sendJson(res, 200, { ok: true, session: updated });
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = productStore.deleteSession(sid);
      options.sessionCwds.delete(sid);
      const { cache: respCache } = getProductResponseCache(productStore);
      respCache.delete(`sess:${sid}`);
      respCache.deletePrefix(`sess:${sid}:`);
      sendJson(res, 200, { ok: true, deleted, sessionId: sid });
      return true;
    }
  }

  const turnRestoreMatch = method === 'POST' ? /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/restore$/.exec(pathname) : null;
  if (turnRestoreMatch) {
    const sid = decodeURIComponent(turnRestoreMatch[1]!);
    const turnId = decodeURIComponent(turnRestoreMatch[2]!);
    return handleTurnRestoreRoute(req, res, sid, turnId, store, options, (id) => {
      const { cache: respCache } = getProductResponseCache(productStore);
      respCache.delete(`sess:${id}`);
      respCache.deletePrefix(`sess:${id}:`);
    });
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
      ?? (cpRec.sessionId ? productStore.getSessionWorkspacePath(cpRec.sessionId) : undefined);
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

  if (method === 'POST' && pathname === '/v1/sidechat') {
    await handleSidechat(req, res, store, options);
    return true;
  }

  if ((method === 'GET' || method === 'POST') && pathname === '/v1/memory/dream') {
    const path = reqUrl.searchParams.get('workspacePath')?.trim();
    const root = path ? resolveStrictRegisteredWorkspace(path, options) : workspace.rootDir;
    if (!root) sendJson(res, 403, { ok: false, error: 'workspace_not_registered' });
    else await handleWorkspaceDreams(req, res, root, store, options);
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
    if (result.ok && action !== 'read') {
      invalidatePreviewPromptCache(productStore.promptCache);
    }
    sendJson(res, result.ok ? 200 : 400, {
      ...result, memory: result.state,
      memoryMd: productStore.serializeMemory('MEMORY.md'),
      userMd: productStore.serializeMemory('USER.md'),
    });
    return true;
  }

  if (await handleTranslateRoute(req, res, pathname, method, store, options)) return true;
  if (await handleAutomationRoute(req, res, pathname, method, options)) return true;
  if (await handleConfigBackupRoute(req, res, reqUrl, store, options)) return true;
  if (await handleDiagnosticsRoute(req, res, reqUrl, store, options)) return true;
  if (await handleDocumentExtractRoute(req, res, pathname, method)) return true;
  if (await handleLocalMcpRoute(req, res, reqUrl, options)) return true;
  if (await handleSkillSourcesRoute(req, res, reqUrl, productStore)) return true;
  if (await handleProductSkillsRoute(req, res, reqUrl, options)) return true;
  if (await handleProductCommandsRoute(req, res, reqUrl, options)) return true;
  if (await handleProductRulesRoute(req, res, reqUrl, options)) return true;
  if (await handleProductHooksRoute(req, res, reqUrl, options)) return true;

  return handleProductRuntimeRoute(req, res, pathname, method, store, options);
}
