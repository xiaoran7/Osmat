/**
 * Osmat v2.0.0 Runtime Execution, Prompt Compiler, Terminal & SSE Streaming Routes (`routes-product-runtime.ts`).
 * - `POST /v1/prompt/compile`
 * - `POST /v1/terminal/exec`
 * - `POST /v1/runs/stream` (Real-time SSE agent loop)
 * - `POST /v1/runs/:runId/steer` & `POST /v1/runs/:runId/abort`
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { classifyRunError, deriveBranchPromptKey, isReasoningEffort, parseContextPolicy, resolveBranchTodos } from '@osmat/protocol';
import type {
  ExecutionPlane, HarnessMode, ModelDescriptor, ModelStrengthProfile, PermissionPolicy, ProductHostCapabilities,
  TerminalEngineKind, WireToolSchema,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt, formatShanghaiDate, initializeLoopToolSurface,
  parseManualCompactSlashCommand, routeTaskAndModel, runAdaptiveAgentLoop,
} from '@osmat/harness';
import { MagpieCloudClient, getBuiltinModelCatalog } from '@osmat/plugins';
import { listConnectedAdbDevicesFast } from './android-apk-inspector.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import {
  createDetachedRunEventSink,
  dispatchRunOutcomeFcmPush,
  handleDetachedRunControlRoute,
  sanitizeIncomingImages,
} from './product-run-stream.js';
import { MAX_RUN_BODY_BYTES } from './product-run-registry.js';
import {
  createMultiProtocolWireStreamer, createServerHostToolHandlers, executeInteractiveTerminal,
} from './production-executors.js';
import { buildScheduleToolsRuntime } from './routes-schedules.js';
import { buildBoardToolsRuntime } from './routes-board.js';
import { botRunContext } from './routes-bots.js';
import { buildTeamToolsRuntime, leadRunLimits } from './routes-teams.js';
import { parseDispatchMode, type PrepareRunWorkspaceResult } from './routes-collab.js';
import { buildBgProcessToolsRuntime } from './bg-process-manager.js';
import { readWorkspaceAgentsMd } from './context-bootstrap.js';
import { buildCrossDeviceAgentToolsRuntime } from './cross-device-bridge.js';
import { buildDovetAgentToolsRuntime, composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { magpieToolSchema } from './magpie-plugin-store.js';
import { isRealUserTurnEntry } from './workspace-dreams.js';
import { dreamSummarizer } from './routes-workspace-dreams.js';
import { maskSecretKey } from './product-store.js';
import { PRE_LOOP_ABORT_MESSAGE, PreLoopAbortError, raceWithDetachedAbort } from './pre-loop-abort.js';
import { resolvePreviewPrompt } from './prompt-preview.js';
import { resolveWorkspaceSkillsAsync } from './skill-sync.js';
import { resolveModelDescriptor } from './magpie-model-discovery.js';
import { discoverMagpieModelsReadOnly, hasSameUrlOrigin, isMaskedApiKeyPlaceholder, readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

const HOST_CAPS_TTL_MS = 3_000;
const hostCapsCache = new Map<string, { at: number; value: ProductHostCapabilities }>();
const hostCapsInFlight = new Map<string, Promise<ProductHostCapabilities>>();
const customWorkspacePool = new Map<string, NodeWorkspaceOperations>();

function sessionToolRuntimes(
  options: OsmatProductRouteOptions, workspaceRoot: string, sessionId: string,
  signal?: AbortSignal, lease?: PrepareRunWorkspaceResult,
) {
  const { fetchImpl, dovetPluginStore, productStore, crossDeviceBridge } = options;
  return [
    buildLocalMcpToolsRuntime({
      osmatHomeDir: productStore.osmatHome?.rootDir ?? productStore.dataDir,
      workspaceRoot,
      fetchImpl,
      signal,
    }),
    buildBgProcessToolsRuntime({ workspaceRoot, shellError: lease?.shellError, readonly: lease?.mode === 'readonly' }),
    buildDovetAgentToolsRuntime({ dovetPluginStore, workspaceRoot, sessionId, dataDir: productStore.dataDir, fetchImpl, workspace: lease?.workspace }),
    buildCrossDeviceAgentToolsRuntime(crossDeviceBridge),
    buildScheduleToolsRuntime(options.schedules, sessionId, { ...productStore.getSession(sessionId), ...(options.bots?.forSession(sessionId) ? { target: 'session' } : {}) }),
    buildTeamToolsRuntime(options.teams, sessionId, productStore.getSession(sessionId) ?? undefined),
    buildBoardToolsRuntime(options.board, productStore.getSession(sessionId) ?? undefined),
  ];
}

function conversationDate(createdAt?: string): string {
  const start = createdAt ? Date.parse(createdAt) : NaN;
  return formatShanghaiDate(Number.isFinite(start) ? new Date(start) : undefined);
}

export function getOrCreateWorkspaceOps(
  rootDir: string,
  defaultWorkspace: NodeWorkspaceOperations,
  dataDir?: string | null,
): NodeWorkspaceOperations {
  const absRoot = resolve(rootDir);
  const normKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const defKey = process.platform === 'win32' ? resolve(defaultWorkspace.rootDir).toLowerCase() : resolve(defaultWorkspace.rootDir);
  if (normKey === defKey) return defaultWorkspace;
  const cached = customWorkspacePool.get(normKey);
  if (cached) return cached;
  const created = new NodeWorkspaceOperations(absRoot, { dataDir });
  if (customWorkspacePool.size >= 24) {
    const oldest = customWorkspacePool.keys().next().value;
    if (oldest !== undefined) customWorkspacePool.delete(oldest);
  }
  customWorkspacePool.set(normKey, created);
  return created;
}

function resolveEffectiveHarnessMode(baseMode: HarnessMode, strengthProfile?: ModelStrengthProfile): HarnessMode {
  if (strengthProfile === 'strong-pi') return 'pi-sovereign';
  if (strengthProfile === 'weak-omo') return baseMode === 'omo-dag' ? 'omo-dag' : 'omo-guarded';
  return baseMode;
}

function execGitReadOnly(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolveOut) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 1_500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      resolveOut(err ? null : typeof stdout === 'string' ? stdout : String(stdout ?? ''));
    });
  });
}

export async function probeHostCapabilities(
  options: OsmatProductRouteOptions,
  workspaceRootOverride?: string,
): Promise<ProductHostCapabilities> {
  const targetRoot = workspaceRootOverride?.trim() || options.workspace.rootDir;
  const cacheKey = `${targetRoot}::${options.skipAdbProbe ? '1' : '0'}`;
  if (!options.adbRunner) {
    const cached = hostCapsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < HOST_CAPS_TTL_MS) return { ...cached.value };
    const inFlight = hostCapsInFlight.get(cacheKey);
    if (inFlight) return { ...(await inFlight) };
  }

  const runProbe = async (): Promise<ProductHostCapabilities> => {
    const platform: ProductHostCapabilities['platform'] =
      process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'browser';

    // Single `git status --porcelain=v1 -b` replaces 2 separate git spawns (branch + dirty count).
    const [gitStatusRaw, adbDevices] = await Promise.all([
      execGitReadOnly(targetRoot, ['status', '--porcelain=v1', '-b']),
      options.skipAdbProbe && !options.adbRunner
        ? Promise.resolve([])
        : listConnectedAdbDevicesFast({
            skipAdbProbe: false,
            adbBinPath: options.adbBinPath,
            adbRunner: options.adbRunner,
          }),
    ]);

    let gitBranch: string | undefined;
    let gitDirtyCount: number | undefined;
    if (gitStatusRaw !== null) {
      const lines = gitStatusRaw.split(/\r?\n/);
      let dirty = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (i === 0 && line.startsWith('## ')) {
          const rest = line.slice(3).trim();
          const dots = rest.indexOf('...');
          const rawBranch = (dots === -1 ? rest : rest.slice(0, dots)).replace(/^No commits yet on /, '').trim();
          if (rawBranch && !rawBranch.startsWith('HEAD (')) gitBranch = rawBranch;
          else if (rawBranch.startsWith('HEAD (')) gitBranch = 'HEAD';
        } else if (line.trim().length > 0) {
          dirty += 1;
        }
      }
      gitDirtyCount = dirty;
    }

    const result: ProductHostCapabilities = {
      platform,
      workspaceRoot: targetRoot,
      ...(gitBranch ? { gitBranch } : {}),
      ...(gitDirtyCount !== undefined ? { gitDirtyCount } : {}),
      desktopDriverAvailable: options.desktopBridge.resolveDriverBinaryPath() !== null,
      adbDevicesCount: adbDevices.filter((d) => d.state === 'device').length,
    };
    if (!options.adbRunner) {
      hostCapsCache.set(cacheKey, { at: Date.now(), value: result });
      if (hostCapsCache.size > 32) {
        const oldestKey = hostCapsCache.keys().next().value;
        if (oldestKey) hostCapsCache.delete(oldestKey);
      }
    }
    return result;
  };

  if (!options.adbRunner) {
    const p = runProbe().finally(() => { hostCapsInFlight.delete(cacheKey); });
    hostCapsInFlight.set(cacheKey, p);
    return { ...(await p) };
  }
  return { ...(await runProbe()) };
}

export async function handleProductRuntimeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  if (await handleDetachedRunControlRoute(req, res, pathname, method, store, options)) {
    return true;
  }
  const { productStore, workspace, desktopBridge } = options;

  if (method === 'POST' && pathname === '/v1/prompt/compile') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    const settings = productStore.getSettings();
    const existingSession = sessionId ? productStore.getSession(sessionId) : undefined;

    const requestedModelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : (existingSession?.modelId ?? settings.defaultModelId);
    const strengthProfile: ModelStrengthProfile =
      body.strengthProfile === 'strong-pi' || body.strengthProfile === 'weak-omo' || body.strengthProfile === 'auto'
        ? body.strengthProfile
        : (existingSession?.strengthProfile ?? 'auto');
    const rawMode: HarnessMode = typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : (existingSession?.harnessMode ?? settings.defaultHarnessMode);
    const harnessMode = resolveEffectiveHarnessMode(rawMode, strengthProfile);
    const executionPlane: ExecutionPlane = typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : (existingSession?.executionPlane ?? settings.defaultExecutionPlane);
    const candidateWs = typeof body.workspacePath === 'string' && body.workspacePath.trim()
      ? body.workspacePath.trim()
      : existingSession?.workspacePath;
    const resolvedWsRoot =
      (candidateWs ? resolveStrictRegisteredWorkspace(candidateWs, options) : null)
      ?? workspace.rootDir;

    const upstreamBaseUrl = settings.upstreamBaseUrl || options.magpieUrl || '';
    const model = await resolveModelDescriptor({
      requestedModelId, store, upstreamBaseUrl,
      upstreamApiKey: settings.upstreamApiKey,
      probeLiveMagpie: Boolean(upstreamBaseUrl),
      extraHeaders: options.magpiePluginStore?.modelHeaders(resolveEffectiveUpstreamBase(upstreamBaseUrl)),
      fetchImpl: options.fetchImpl,
    });
    const diy = { ...store.getDiyProfile(), defaultExecutionPlane: executionPlane };
    const samplePrompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : 'Inspect workspace and verify changes.';
    const surface = executionPlane === 'phone-direct-api' ? 'android' : 'desktop';
    const decision = routeTaskAndModel(model, analyzeTaskPrompt(samplePrompt, surface), diy, harnessMode);
    const capabilities = await probeHostCapabilities(options, resolvedWsRoot);
    const useTieredTools = body.tiered !== undefined ? body.tiered !== false : body.tieredTools !== false;
    const adbConnected = (capabilities.adbDevicesCount ?? 0) > 0;
    const effectiveActiveLeafId = Object.prototype.hasOwnProperty.call(body, 'activeLeafId')
      ? (body.activeLeafId === null ? null : typeof body.activeLeafId === 'string' && body.activeLeafId.trim() ? body.activeLeafId.trim() : undefined)
      : existingSession?.activeLeafId;
    const magpie = options.magpiePluginStore;
    const config = magpie?.getRawConfig();
    const magpieRuntime = config?.enabled && config.enabledMcpServers.length && magpie?.resolveEffectiveConnection().baseUrl
      ? { runtimeId: 'magpie_mcp', tools: [magpieToolSchema(config.enabledMcpServers)], execute: async () => null }
      : null;
    const extraTools = composeExtraToolRuntimes([magpieRuntime, ...sessionToolRuntimes(options, resolvedWsRoot, sessionId ?? '')]).extraTools ?? [];
    const { activeTools, deferredToolPool, toolSchemaMap } = initializeLoopToolSurface({
      decision, surface: decision.executionPlane === 'phone-direct-api' ? 'android' : 'desktop', adbConnected,
      subagentDepth: 0, readonlySubagent: false,
      options: { tieredTools: useTieredTools, extraTools, allowedToolNames: leadRunLimits(options.teams, sessionId ?? '')?.toolNames, priorEntries: existingSession?.entries, activeLeafId: effectiveActiveLeafId },
    });
    const deferredTools = deferredToolPool.filter((tool) => !toolSchemaMap.has(tool.name));
    const deferredToolNames = deferredTools.map((tool) => tool.name);
    const registeredTools = [...activeTools, ...deferredTools].map(({ name, description }) => ({ name, description }));
    const own = botRunContext(options, sessionId ?? '', typeof body.startInstruction === 'string' ? body.startInstruction : settings.startInstruction);
    const agentsMdContent = readWorkspaceAgentsMd(resolvedWsRoot);

    const compileParams = {
      model, decision, diy, strengthProfile, capabilities, agentsMdContent,
      skills: (await resolveWorkspaceSkillsAsync(productStore, resolvedWsRoot)).skills,
      memory: own.memoryStore.getState(),
      startInstruction: own.startInstruction, activeToolNames: activeTools.map(tool => tool.name), toolSchemas: activeTools, conversationDate: conversationDate(existingSession?.createdAt),
    };
    const branchKey = deriveBranchPromptKey(existingSession?.entries ?? [], effectiveActiveLeafId);
    const { prompt: basePrompt, fromCache } = resolvePreviewPrompt({
      liveCache: productStore.promptCache, sessionId, branchKey, compileParams, invalidate: body.invalidate === true,
    });
    const prompt = { ...basePrompt, deferredToolNames, registeredTools };
    sendJson(res, 200, { ok: true, ...(sessionId ? { sessionId } : {}), fromCache, prompt, ...prompt });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/terminal/exec') {
    const body = await readJsonBody(req);
    const command = typeof body.command === 'string' ? body.command : '';
    if (!command.trim()) {
      sendJson(res, 400, { ok: false, error: 'empty_command', message: 'Non-empty terminal command is required.' });
      return true;
    }
    const engine = typeof body.engine === 'string' ? (body.engine as TerminalEngineKind) : 'host-shell';
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
    const timeoutMs = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default';
    const reqWsPath = typeof body.workspacePath === 'string' && body.workspacePath.trim() ? body.workspacePath.trim() : undefined;
    let resolvedTermRoot = workspace.rootDir;
    if (reqWsPath) {
      const regReq = resolveStrictRegisteredWorkspace(reqWsPath, options);
      if (!regReq) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Terminal workspacePath is not registered.' });
        return true;
      }
      resolvedTermRoot = regReq;
    } else {
      const sessionWsPath = productStore.getSessionWorkspacePath(sessionId);
      const fromCwd = cwd && options.workspaceBrowser ? options.workspaceBrowser.findRegisteredWorkspaceForPath(cwd) : null;
      const fromSession = sessionWsPath ? resolveStrictRegisteredWorkspace(sessionWsPath, options) : null;
      resolvedTermRoot = fromCwd ?? fromSession ?? workspace.rootDir;
    }
    const effectiveTermWorkspace = getOrCreateWorkspaceOps(resolvedTermRoot, workspace, productStore.dataDir);

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    if (res.destroyed && !res.writableEnded) controller.abort();
    else res.once('close', onClose);
    try {
      const result = await executeInteractiveTerminal(
        { engine, command, cwd, timeoutMs, sessionId },
        {
          workspace: effectiveTermWorkspace, sessionCwds: options.sessionCwds,
          skipAdbProbe: options.skipAdbProbe, adbBinPath: options.adbBinPath,
          adbRunner: options.adbRunner, signal: controller.signal,
        },
      );
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { ...result, result });
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  const steerMatch = method === 'POST' ? /^\/v1\/runs\/([^/]+)\/steer$/.exec(pathname) : null;
  if (steerMatch) {
    const runId = decodeURIComponent(steerMatch[1]!);
    const body = await readJsonBody(req, 30_000, MAX_RUN_BODY_BYTES);
    const msg = typeof body.message === 'string' ? body.message : typeof body.text === 'string' ? body.text : '';
    const images = sanitizeIncomingImages(body.images);
    if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length !== (images?.length ?? 0))) {
      sendJson(res, 400, { ok: false, error: 'invalid_images' });
      return true;
    }
    if (!msg.trim() && !images) {
      sendJson(res, 400, { ok: false, error: 'invalid_message', message: 'Non-empty steer message is required.' });
      return true;
    }
    const enq = productStore.enqueueSteer(runId, { role: 'user', content: msg.trim() || '请分析附带的图片。', images });
    if (enq.error) {
      sendJson(res, enq.status, { ok: false, error: enq.error });
      return true;
    }
    sendJson(res, 200, { ok: true, runId, sessionId: enq.sessionId, queuedCount: enq.queuedCount });
    return true;
  }

  const abortMatch = method === 'POST' ? /^\/v1\/runs\/([^/]+)\/abort$/.exec(pathname) : null;
  if (abortMatch) {
    const runId = decodeURIComponent(abortMatch[1]!);
    const aborted = productStore.abortRun(runId);
    if (!aborted.ok) {
      sendJson(res, 404, { ok: false, error: 'run_not_active', message: `Active run "${runId}" not found.` });
      return true;
    }
    sendJson(res, 200, { ok: true, runId, sessionId: aborted.sessionId, aborted: true });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/runs/stream') {
    const body = await readJsonBody(req, 30_000, MAX_RUN_BODY_BYTES);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const attachedImages = sanitizeIncomingImages(body.images);
    if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length !== (attachedImages?.length ?? 0))) {
      sendJson(res, 400, { ok: false, error: 'invalid_images' });
      return true;
    }
    if (!prompt && !attachedImages) {
      sendJson(res, 400, { ok: false, error: 'prompt_required', message: 'Non-empty prompt or image attachment is required.' });
      return true;
    }
    const effectivePrompt = prompt || '请分析附带的图片。';

    const settings = productStore.getSettings();
    const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    let session = requestedSessionId ? productStore.getSession(requestedSessionId) : undefined;
    const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 64);

    const requestedModelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : (session?.modelId ?? settings.defaultModelId);
    const requestedAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : (session?.agentId ?? 'osmat');
    const strengthProfile: ModelStrengthProfile =
      body.strengthProfile === 'strong-pi' || body.strengthProfile === 'weak-omo' || body.strengthProfile === 'auto'
        ? body.strengthProfile
        : (session?.strengthProfile ?? 'auto');
    const rawMode: HarnessMode = typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : (session?.harnessMode ?? settings.defaultHarnessMode);
    const requestedMode = resolveEffectiveHarnessMode(rawMode, strengthProfile);
    const permissionPolicy: PermissionPolicy | undefined =
      body.permissionPolicy === 'strict' || body.permissionPolicy === 'full' || body.permissionPolicy === 'auto'
        ? body.permissionPolicy
        : undefined;
    const explicitBodyEffort = body.effort === '' ? '' : isReasoningEffort(body.effort) ? body.effort : undefined;
    const requestedEffort = explicitBodyEffort !== undefined
      ? explicitBodyEffort
      : (isReasoningEffort(session?.effort) ? session.effort : '');
    const requestedPlane: ExecutionPlane = typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : (session?.executionPlane ?? settings.defaultExecutionPlane);
    let requestedWsPath: string | undefined;
    if (typeof body.workspacePath === 'string' && body.workspacePath.trim()) {
      const regWs = resolveStrictRegisteredWorkspace(body.workspacePath, options);
      if (!regWs) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
        return true;
      }
      requestedWsPath = regWs;
    } else if (session?.workspacePath) {
      requestedWsPath = resolveStrictRegisteredWorkspace(session.workspacePath, options) ?? undefined;
    }

    if (!session) {
      session = productStore.createSession({
        sessionId: requestedSessionId, title: autoTitle,
        workspacePath: requestedWsPath, agentId: requestedAgentId, strengthProfile,
        ...(explicitBodyEffort !== undefined ? { effort: explicitBodyEffort } : {}),
        modelId: requestedModelId, harnessMode: requestedMode, executionPlane: requestedPlane,
      });
    } else {
      if (typeof body.truncateBeforeEntryId === 'string' && body.truncateBeforeEntryId.trim()) {
        session = productStore.truncateSessionEntries(session.sessionId, { beforeEntryId: body.truncateBeforeEntryId.trim() }) ?? session;
      }
      const hasBranchParent = Object.prototype.hasOwnProperty.call(body, 'branchParentId');
      const explicitActiveLeaf = !hasBranchParent && Object.prototype.hasOwnProperty.call(body, 'activeLeafId')
        ? (body.activeLeafId === null
          ? null
          : typeof body.activeLeafId === 'string' && body.activeLeafId.trim()
            ? body.activeLeafId.trim()
            : undefined)
        : undefined;
      const shouldRetitle = !session.title.trim() || session.title === 'New Session' || session.title === '新建对话' || session.title === 'Untitled';
      session = productStore.updateSession(session.sessionId, {
        ...(shouldRetitle ? { title: autoTitle } : {}),
        ...(requestedWsPath ? { workspacePath: requestedWsPath } : {}),
        ...(explicitActiveLeaf !== undefined ? { activeLeafId: explicitActiveLeaf } : {}),
        ...(explicitBodyEffort !== undefined ? { effort: explicitBodyEffort } : {}),
        agentId: requestedAgentId, strengthProfile,
        modelId: requestedModelId, harnessMode: requestedMode, executionPlane: requestedPlane,
      }) ?? session;
    }

    const effectiveActiveLeafId = Object.prototype.hasOwnProperty.call(body, 'branchParentId')
      ? (typeof body.branchParentId === 'string' && body.branchParentId.trim() ? body.branchParentId.trim() : null)
      : session.activeLeafId;
    let streamedPersistCount = 0;

    const runEpoch = productStore.getSessionEpoch(session.sessionId);
    const requestedRunId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : undefined;
    const runCtrl = productStore.registerRun(requestedRunId, session.sessionId);
    const runSignal = runCtrl.abortController.signal;
    const waitSetup = <T>(p: Promise<T>) => raceWithDetachedAbort(p, runSignal);
    const maxTurns = typeof body.maxTurns === 'number' && Number.isFinite(body.maxTurns) ? Math.max(1, Math.min(64, Math.floor(body.maxTurns))) : 25;

    res.socket?.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Osmat-Run-Id': runCtrl.runId,
      'X-Osmat-Session-Id': session.sessionId,
    });
    res.flushHeaders?.();

    const sink = createDetachedRunEventSink({ runId: runCtrl.runId, runCtrl, sessionId: session.sessionId, res, store, options });
    let currentTurnNum = 1;
    let releaseCollabLease: (() => void) | undefined;
    const writeSse: Parameters<typeof runAdaptiveAgentLoop>[0]['onLoopEvent'] = (ev) => {
      if (ev.type === 'turn_start') currentTurnNum = ev.turn;
      sink.publishEvent(ev);
    };

    try {
      const requestedSlotId = typeof body.slotId === 'string' && body.slotId.trim() ? body.slotId.trim() : undefined;
      const requestedCollabMode = parseDispatchMode(body.collabMode);
      const slotResolution = options.collabRuntime?.resolveRunWorkspaceTarget({
        workspaceRoot: requestedWsPath ?? workspace.rootDir,
        slotId: requestedSlotId,
        collabMode: requestedCollabMode,
      });
      if (slotResolution && !slotResolution.ok) {
        writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: slotResolution.error });
        return true;
      }
      const effectiveWsRoot = slotResolution?.effectiveRoot ?? requestedWsPath ?? workspace.rootDir;
      const baseWorkspace = getOrCreateWorkspaceOps(effectiveWsRoot, workspace, productStore.dataDir);
      const collabPrep = options.collabRuntime?.prepareRunWorkspace({
        runId: runCtrl.runId,
        sessionId: session.sessionId,
        workspaceRoot: effectiveWsRoot,
        baseWorkspace,
        agentLabel: requestedAgentId,
        taskTitle: session.title || effectivePrompt.slice(0, 80),
        intentSummary: typeof body.intentSummary === 'string' && body.intentSummary.trim() ? body.intentSummary.trim() : effectivePrompt.slice(0, 200),
        collabMode: requestedCollabMode,
        writeScope: body.writeScope && typeof body.writeScope === 'object' && !Array.isArray(body.writeScope) ? (body.writeScope as { allowGlobs: string[]; protectedHotspots?: string[]; allowHotspots?: boolean }) : undefined,
        slotId: requestedSlotId,
      });
      if (collabPrep && !collabPrep.ok) {
        writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: collabPrep.error || 'Workspace collaboration lease rejected.' });
        return true;
      }
      releaseCollabLease = collabPrep?.release;
      const effectiveWorkspace = baseWorkspace;
      const lead = leadRunLimits(options.teams, session.sessionId);
      const own = botRunContext(options, session.sessionId, settings.startInstruction);
      const guardedWorkspace = collabPrep?.workspace ?? baseWorkspace;

      // External CLIs (Claude Code / Codex / Gemini CLI / OpenCode) run through the official
      // AgentHub Remote v3 runner (`/v3/remote/runners/:id/commands`), never via ad-hoc local subprocesses.
      if (requestedAgentId !== 'osmat') {
        writeSse({
          type: 'run_error',
          sessionId: session.sessionId,
          turn: 0,
          message: `External CLI agent "${requestedAgentId}" is managed by AgentHub Remote v3. Open or create a workstation session via /v3/remote/runners/:id/commands instead of /v1/runs/stream.`,
        });
        return true;
      }

      const requestedBaseOverride = typeof body.upstreamBaseUrl === 'string' && body.upstreamBaseUrl.trim()
        ? body.upstreamBaseUrl.trim()
        : typeof body.apiBaseUrl === 'string' && body.apiBaseUrl.trim()
          ? body.apiBaseUrl.trim()
          : undefined;
      const configuredStoredBase = settings.upstreamBaseUrl || options.magpieUrl;
      const configuredBase = requestedBaseOverride || configuredStoredBase;
      const endpointBase = resolveEffectiveUpstreamBase(configuredBase);
      const allowStoredKey =
        !requestedBaseOverride ||
        hasSameUrlOrigin(endpointBase, configuredStoredBase ? resolveEffectiveUpstreamBase(configuredStoredBase) : undefined);
      const rawRunKey =
        typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim()
          ? body.upstreamApiKey.replace(/[\r\n]+/g, '').trim()
          : typeof body.apiKey === 'string' && body.apiKey.trim()
            ? body.apiKey.replace(/[\r\n]+/g, '').trim()
            : '';
      const hasExplicitRunKey =
        rawRunKey.length > 0 && !isMaskedApiKeyPlaceholder(rawRunKey, maskSecretKey(settings.upstreamApiKey));
      const apiKey = hasExplicitRunKey
        ? rawRunKey
        : ((allowStoredKey ? settings.upstreamApiKey : '') || 'magpie-osmat');

      const magpieExtraHeaders = options.magpiePluginStore?.modelHeaders(endpointBase);
      const manual = parseManualCompactSlashCommand(effectivePrompt);
      let effectiveModelId = requestedModelId;
      let preDiscoveredModel: ModelDescriptor | undefined;
      if (!manual && !effectiveModelId) {
        const discovered = await waitSetup(discoverMagpieModelsReadOnly(store, configuredBase, apiKey, options.fetchImpl, { extraHeaders: magpieExtraHeaders }));
        preDiscoveredModel = discovered.models[0];
        effectiveModelId = preDiscoveredModel?.id ?? '';
      }
      if (!manual && !effectiveModelId) {
        writeSse({
          type: 'run_error',
          sessionId: session.sessionId,
          turn: 0,
          code: 'no_model',
          message: 'No model selected or discovered. Configure an API endpoint or select a model in Settings.',
        });
        return true;
      }

      const [model, hostCapabilities] = await waitSetup(Promise.all([
        preDiscoveredModel
          ? Promise.resolve(preDiscoveredModel)
          : resolveModelDescriptor({
              requestedModelId: effectiveModelId, store, upstreamBaseUrl: configuredBase ?? '', upstreamApiKey: apiKey,
              probeLiveMagpie: !manual && Boolean(options.magpieUrl || body.upstreamBaseUrl || settings.upstreamBaseUrl),
              extraHeaders: magpieExtraHeaders, fetchImpl: options.fetchImpl,
            }),
        probeHostCapabilities(options, effectiveWsRoot),
      ]));

      const effectiveDiy = { ...store.getDiyProfile(), defaultExecutionPlane: requestedPlane };
      const taskProfile = analyzeTaskPrompt(effectivePrompt, requestedPlane === 'phone-direct-api' ? 'android' : 'desktop');
      if (attachedImages) taskProfile.hasVisualInput = true;
      const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, requestedMode);
      runCtrl.acceptsSteerImages = !decision.enabledGuards.includes('multimodal-context-firewall');
      if (isReasoningEffort(requestedEffort) && model.supportedEfforts.includes(requestedEffort)) {
        decision.recommendedEffort = requestedEffort;
      }
      // Always provide mtime-cached AGENTS.md so mid-run compaction never loses project rules & breaks upstream KV-Cache!
      const agentsMdContent = readWorkspaceAgentsMd(effectiveWsRoot);
      // Resolve layered builtin + global + project skills without persisting project skills globally
      const scopedSkills = await waitSetup(resolveWorkspaceSkillsAsync(productStore, effectiveWsRoot));

      const hostHandlers = createServerHostToolHandlers({
        workspace: effectiveWorkspace, desktopBridge, sessionId: session.sessionId, sessionCwds: options.sessionCwds,
        skipAdbProbe: options.skipAdbProbe, adbBinPath: options.adbBinPath, adbRunner: options.adbRunner,
        signal: runCtrl.abortController.signal, fetchImpl: options.fetchImpl,
        shellError: collabPrep?.shellError,
        onCheckpointCreated: (cp) => { cp.checkpointId = productStore.addCheckpoint({ ...cp, workspacePath: effectiveWsRoot }).checkpointId; },
        onTodoUpdate: (todos) => { productStore.updateSessionTodosFast(session!.sessionId, todos); },
        onMemoryMutated: () => { productStore.persistMemoryFiles(); },
        drainSteerMessages: () => productStore.drainSteer(runCtrl.runId, runCtrl),
      });

      const baseStreamTurn = createMultiProtocolWireStreamer(options.streamTurnOverride, options.fetchImpl);
      let magpieExtraTools: WireToolSchema[] | undefined;
      let magpieExtraToolExecutor:
        | ((call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>)
        | undefined;
      if (options.magpiePluginStore?.getRawConfig().enabled) {
        const rawMp = options.magpiePluginStore.getRawConfig();
        const effMp = options.magpiePluginStore.resolveEffectiveConnection();
        if (effMp.baseUrl && rawMp.enabledMcpServers.length > 0) {
          const allowedServers = rawMp.enabledMcpServers;
          magpieExtraTools = [magpieToolSchema(allowedServers)];
          magpieExtraToolExecutor = async (call) => {
            if (call.name !== 'magpie_mcp') return null;
            const server = typeof call.input.server === 'string' ? call.input.server.trim() : '';
            if (!allowedServers.includes(server)) {
              return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `MCP server "${server}" is not enabled in Magpie plugin settings.` }) };
            }
            try {
              const mpClient = new MagpieCloudClient({
                baseUrl: effMp.baseUrl,
                apiKey: effMp.apiKey,
                cfClientId: effMp.cfClientId,
                cfClientSecret: effMp.cfClientSecret,
                fetchImpl: createProxyAwareServerFetch(options.fetchImpl),
              });
              const action = typeof call.input.action === 'string' ? call.input.action : 'call_tool';
              if (action === 'list_tools') {
                const listed = await mpClient.listMcpTools(server);
                return { ok: listed.ok, isError: !listed.ok, content: JSON.stringify(listed).slice(0, 12_000) };
              }
              const tool = typeof call.input.tool === 'string' ? call.input.tool.trim() : '';
              if (!tool) {
                return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: 'tool name is required for action=call_tool' }) };
              }
              const args = call.input.arguments && typeof call.input.arguments === 'object' && !Array.isArray(call.input.arguments)
                ? (call.input.arguments as Record<string, unknown>)
                : {};
              const out = await mpClient.callMcpTool(server, tool, args);
              return { ok: out.ok, isError: !out.ok, content: (out.ok ? out.contentText : JSON.stringify(out)).slice(0, 16_000) };
            } catch (err) {
              return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) };
            }
          };
        }
      }
      const streamTurnWithMagpie = magpieExtraHeaders
        ? (wireReq: Parameters<typeof baseStreamTurn>[0]) =>
            baseStreamTurn({ ...wireReq, extraHeaders: { ...magpieExtraHeaders, ...wireReq.extraHeaders } })
        : baseStreamTurn;

    const composedExtras = composeExtraToolRuntimes([
      magpieExtraTools && magpieExtraToolExecutor
        ? { runtimeId: 'magpie_mcp', tools: magpieExtraTools, execute: magpieExtraToolExecutor }
        : null,
      ...sessionToolRuntimes(options, effectiveWorkspace.rootDir, session.sessionId, runCtrl.abortController.signal, collabPrep),
    ]);

      const useTieredTools = body.tieredTools !== false;
      const priorCount = session.entries.length;
      const effectivePermissionPolicy: PermissionPolicy =
        permissionPolicy ??
        (requestedMode === 'omo-guarded'
          ? 'strict'
          : requestedMode === 'pi-sovereign'
            ? 'full'
            : 'auto');
      const enableLiveApprovals =
        body.disableApprovals !== true &&
        (effectivePermissionPolicy === 'strict' || effectivePermissionPolicy === 'auto' || body.enableApprovals === true);
      let availableModels: ModelDescriptor[] | undefined;
      if (!manual && decision.resolvedMode === 'omo-dag') {
        const discovered = await waitSetup(discoverMagpieModelsReadOnly(store, configuredBase, apiKey, options.fetchImpl, { extraHeaders: magpieExtraHeaders }).catch(() => null));
        availableModels = discovered && discovered.models.length > 0 ? discovered.models : getBuiltinModelCatalog(effectiveDiy.tierOverrides);
      }
      if (runSignal.aborted) {
        writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: PRE_LOOP_ABORT_MESSAGE, aborted: true });
        return true;
      }
      const isRunStillAuthoritative = (): boolean =>
        !runSignal.aborted &&
        productStore.getSessionEpoch(session!.sessionId) === runEpoch &&
        productStore.getActiveRun(session!.sessionId) === runCtrl;

      const useDreams = !manual && endpointBase === resolveEffectiveUpstreamBase(configuredStoredBase) && !hasExplicitRunKey
        && !requestedSlotId && (!session.workspacePath || !!requestedWsPath);
      const coordinationContext = [
        collabPrep?.coordinationContext, lead?.context, useDreams && productStore.dreams.context(effectiveWsRoot, effectivePrompt),
      ].filter(Boolean).join('\n\n');
      const loopRes = await runAdaptiveAgentLoop({
        prompt: effectivePrompt, images: attachedImages, sessionId: session.sessionId, runId: runCtrl.runId, model, decision, diy: effectiveDiy,
        strengthProfile, tieredTools: useTieredTools, contextPolicy: parseContextPolicy(body.contextPolicy),
        permissionPolicy: effectivePermissionPolicy, autoApprove: settings.autoApprove,
        sessionAllowedTools: session.allowedTools,
        onAllowToolInSession: (toolName) => { productStore.allowToolInSession(session!.sessionId, toolName); },
        ...(availableModels ? { availableModels } : {}),
        ...(effectiveActiveLeafId !== undefined ? { activeLeafId: effectiveActiveLeafId } : {}),
        ...(enableLiveApprovals ? { awaitToolApproval: sink.createApprovalWaiter(() => currentTurnNum, runCtrl.abortController.signal) } : {}),
        extraTools: composedExtras.extraTools, allowedToolNames: lead?.toolNames,
        extraToolExecutor: composedExtras.extraToolExecutor,
        streamTurn: streamTurnWithMagpie,
        workspace: guardedWorkspace,
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace: guardedWorkspace,
            productionOnly: true,
            signal: cmOpts?.signal ?? runCtrl.abortController.signal,
            hostHandlers,
            memoryStore: own.memoryStore,
            sessionId: session!.sessionId,
          }),
        endpointBase, apiKey: apiKey || 'magpie-osmat', maxTurns,
        priorEntries: session.entries, initialTodos: resolveBranchTodos(session.entries, effectiveActiveLeafId, session.todos),
        conversationDate: conversationDate(session.createdAt),
        promptCache: productStore.promptCache, memoryStore: own.memoryStore, skillsRegistry: scopedSkills.registry,
        startInstruction: own.startInstruction, ...(coordinationContext ? { coordinationContext } : {}), agentsMdContent, hostCapabilities, hostHandlers,
        signal: runCtrl.abortController.signal,
        onEntry: (entry) => {
          if (isRunStillAuthoritative()) {
            if (isRealUserTurnEntry(entry)) entry.memoryWorkspace = useDreams ? effectiveWsRoot : null;
            productStore.appendSessionEntriesFast(session!.sessionId, [entry], undefined, runEpoch);
            streamedPersistCount += 1;
          }
        },
        onLoopEvent: writeSse,
      });
      sink.flushPendingDelta();
      // Epoch-fenced final persist: upsert full deltaEntries so post-stream fields (receiptCheck, dagSnapshot) persist!
      const deltaEntries = loopRes.entries.length > priorCount ? loopRes.entries.slice(priorCount) : loopRes.entries;
      if (isRunStillAuthoritative()) {
        productStore.appendSessionEntriesFast(session.sessionId, deltaEntries, loopRes.todos, runEpoch);
        if (loopRes.ok && useDreams) {
          productStore.dreams.schedule(effectiveWsRoot, dreamSummarizer(store, options, model.id));
        }
      }
      dispatchRunOutcomeFcmPush(options, {
        kind: 'reply',
        aborted: runCtrl.abortController.signal.aborted,
        sessionId: session.sessionId,
        sessionTitle: session.title,
        runId: runCtrl.runId,
        deltaEntries,
      });
    } catch (err) {
      sink.flushPendingDelta();
      const stillAuth =
        !runCtrl.abortController.signal.aborted &&
        productStore.getSessionEpoch(session.sessionId) === runEpoch &&
        productStore.getActiveRun(session.sessionId) === runCtrl;
      if (stillAuth && streamedPersistCount === 0) {
        productStore.appendSessionEntriesFast(
          session.sessionId,
          [
            {
              id: `${runCtrl.runId}-user`,
              parentId: effectiveActiveLeafId !== undefined ? effectiveActiveLeafId : (session.entries.at(-1)?.id ?? null),
              timestamp: new Date().toISOString(),
              kind: 'user',
              title: 'User Prompt',
              content: effectivePrompt, memoryWorkspace: null,
              ...(attachedImages ? { images: attachedImages } : {}),
              harnessMode: 'pi-sovereign',
              modelId: requestedModelId || settings.defaultModelId,
            },
          ],
          undefined,
          runEpoch,
        );
      }
      const aborted = runSignal.aborted || err instanceof PreLoopAbortError;
      const errMsg = aborted ? PRE_LOOP_ABORT_MESSAGE : err instanceof Error ? err.message : String(err);
      writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: errMsg, ...(aborted ? { aborted: true } : { code: classifyRunError({ message: errMsg }) }) });
      dispatchRunOutcomeFcmPush(options, {
        kind: 'error',
        aborted,
        sessionId: session.sessionId,
        sessionTitle: session.title,
        runId: runCtrl.runId,
        errMsg,
      });
    } finally {
      releaseCollabLease?.();
      sink.cleanup();
      productStore.finishRun(runCtrl.runId, runCtrl);
    }
    return true;
  }

  return false;
}
