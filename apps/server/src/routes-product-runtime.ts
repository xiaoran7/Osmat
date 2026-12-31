/**
 * Osmat v2.0.0 Runtime Execution, Prompt Compiler, Terminal & SSE Streaming Routes (`routes-product-runtime.ts`).
 * - `POST /v1/prompt/compile`
 * - `POST /v1/terminal/exec`
 * - `POST /v1/runs/stream` (Real-time SSE agent loop)
 * - `POST /v1/runs/:runId/steer` & `POST /v1/runs/:runId/abort`
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { classifyRunError, deriveBranchPromptKey, isReasoningEffort, isWebSearchMode, parseContextPolicy, resolveBranchTodos } from '@osmat/protocol';
import type {
  ExecutionPlane, HarnessMode, ModelDescriptor, ModelStrengthProfile,
  ResolvedHarnessMode, TerminalEngineKind, WebSearchMode,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt, initializeLoopToolSurface,
  parseManualCompactSlashCommand, routeTaskAndModel, runAdaptiveAgentLoop,
} from '@osmat/harness';
import { validateMagpieEndpoint } from '@osmat/plugins';
import { getOrCreateWorkspaceOps, probeHostCapabilities } from './host-capabilities.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import {
  conversationDate, createRunCheckpointHandler, InvalidActiveLeafIdError, isRunAuthoritativeForSession,
  materializeLegacyFlatSessionParents, resolveAndValidateStreamRunLeaf,
} from './product-store-helpers.js';
import {
  createDetachedRunEventSink, dispatchRunOutcomeFcmPush, handleDetachedRunControlRoute,
  sanitizeIncomingDocuments, sanitizeIncomingImages,
} from './product-run-stream.js';
import { MAX_RUN_BODY_BYTES, RunIdConflictError, type ActiveRunController } from './product-run-registry.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers, executeInteractiveTerminal } from './production-executors.js';
import { botRunContext } from './routes-bots.js';
import { resolveEffectiveSessionStartInstruction, resolveSessionCreationPersonaDefaults } from './assistant-persona-runtime.js';
import { leadRunLimits } from './routes-teams.js';
import { parseDispatchMode, parseWriteScopeInput } from './routes-collab.js';
import { createServerHookRunner } from './hooks-runner.js';
import { resolveEnabledProjectRulesAsync } from './rules-sync-async.js';
import { composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { sessionToolRuntimes } from './session-tool-runtimes.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import {
  attachGatewayAdapterToStreamTurn, attachKeyPoolToStreamTurn,
  isFallbackMagpieAllowed, resolveFallbackMagpieUrl, resolveGatewayAdapter, resolveUpstreamApiKey,
} from './gateway-adapter-resolver.js';
import { isRealUserTurnEntry } from './workspace-dreams.js';
import { dreamSummarizer } from './routes-workspace-dreams.js';
import { PRE_LOOP_ABORT_MESSAGE, PreLoopAbortError, raceWithDetachedAbort } from './pre-loop-abort.js';
import { resolvePreviewPrompt } from './prompt-preview.js';
import { formatBgProcessScopeKey } from './bg-process-manager.js';
import { resolvePromptMentions } from './prompt-mention-resolver.js';
import { suggestNextPrompt } from './prompt-suggestion.js';
import { resolveWorkspaceSkillsAsync } from './skill-sync.js';
import { resolveModelDescriptor, type MagpieDiscoveryOutcome } from './magpie-model-discovery.js';
import { parseRequestedPermissionPolicy, resolveRuntimePermissionConfig } from './runtime-permission-policy.js';
import { parseExpectedSteerConfig, resolveEffectiveHarnessMode } from './steer-config.js';
import { parseGenerationParamsFromBody, resolveRunGenerationParams } from './generation-params-helpers.js';
import { handleCompareRuntimeRoute } from './routes-compare-runtime.js';
import { discoverMagpieModelsReadOnly, readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export { getOrCreateWorkspaceOps, probeHostCapabilities };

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
  if (await handleCompareRuntimeRoute(req, res, pathname, method, store, options)) {
    return true;
  }
  const { productStore, workspace, desktopBridge } = options;
  function resolveBinding(requested: unknown, bound?: string): string | null | undefined {
    const path = (typeof requested === 'string' && requested.trim()) || bound;
    if (!path) return undefined;
    const registered = resolveStrictRegisteredWorkspace(path, options);
    if (!registered) sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: '工作区未登记或已不可用，请重新选择工作区。' });
    return registered;
  }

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
    const { permissionPolicy } = resolveRuntimePermissionConfig({
      requestedPolicy: parseRequestedPermissionPolicy(body.permissionPolicy) ?? existingSession?.permissionPolicy,
      requestedMode: harnessMode,
    });
    const executionPlane: ExecutionPlane = typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : (existingSession?.executionPlane ?? settings.defaultExecutionPlane);
    // A standalone preview may ignore an unknown path. Session previews must match execution.
    const resolvedWsRoot = !sessionId && typeof body.workspacePath === 'string'
      ? resolveStrictRegisteredWorkspace(body.workspacePath, options) ?? workspace.rootDir
      : resolveBinding(body.workspacePath, existingSession?.workspacePath);
    if (resolvedWsRoot === null) return true;
    const previewRoot = resolvedWsRoot ?? workspace.rootDir;

    const allowFallbackMagpie = isFallbackMagpieAllowed(options.magpieLifecycle, options.magpieUrl);
    const upstreamBaseUrl = settings.upstreamBaseUrl?.trim() || resolveFallbackMagpieUrl(options.magpieLifecycle, options.magpieUrl);
    const gatewayAdapter = resolveGatewayAdapter(options.magpiePlugin, upstreamBaseUrl, options.magpieLifecycle);
    const [model, capabilities, scopedSkills, resolvedRules] = await Promise.all([
      resolveModelDescriptor({
        requestedModelId, store, upstreamBaseUrl,
        upstreamApiKey: settings.upstreamApiKey,
        probeLiveMagpie: Boolean(upstreamBaseUrl),
        gatewayAdapter,
        skipEnvFallback: !allowFallbackMagpie,
        fetchImpl: options.fetchImpl,
      }),
      probeHostCapabilities(options, previewRoot),
      resolveWorkspaceSkillsAsync(productStore, previewRoot, { invalidatePromptCache: false }),
      resolveEnabledProjectRulesAsync(productStore.osmatHome?.rootDir, previewRoot),
    ]);
    const diy = { ...store.getDiyProfile(), defaultExecutionPlane: executionPlane };
    const samplePrompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : 'Inspect workspace and verify changes.';
    const surface = executionPlane === 'phone-direct-api' ? 'android' : 'desktop';
    const decision = routeTaskAndModel(model, analyzeTaskPrompt(samplePrompt, surface), diy, harnessMode);
    const useTieredTools = body.tiered !== undefined ? body.tiered !== false : body.tieredTools !== false;
    const adbConnected = (capabilities.adbDevicesCount ?? 0) > 0;
    const effectiveActiveLeafId = Object.prototype.hasOwnProperty.call(body, 'activeLeafId')
      ? (body.activeLeafId === null ? null : typeof body.activeLeafId === 'string' && body.activeLeafId.trim() ? body.activeLeafId.trim() : undefined)
      : existingSession?.activeLeafId;
    const magpieRuntime = options.magpiePlugin?.createMcpToolRuntime(options.fetchImpl) ?? null;
    const extraTools = composeExtraToolRuntimes([magpieRuntime, ...sessionToolRuntimes(options, previewRoot, sessionId ?? '')]).extraTools ?? [];
    const { activeTools, deferredToolPool, toolSchemaMap } = initializeLoopToolSurface({
      decision, surface: decision.executionPlane === 'phone-direct-api' ? 'android' : 'desktop', adbConnected,
      subagentDepth: 0, readonlySubagent: false, permissionPolicy,
      options: { tieredTools: useTieredTools, extraTools, allowedToolNames: leadRunLimits(options.teams, sessionId ?? '')?.toolNames, priorEntries: existingSession?.entries, activeLeafId: effectiveActiveLeafId },
    });
    const deferredTools = deferredToolPool.filter((tool) => !toolSchemaMap.has(tool.name));
    const deferredToolNames = deferredTools.map((tool) => tool.name);
    const registeredTools = [...activeTools, ...deferredTools].map(({ name, description }) => ({ name, description }));
    const own = botRunContext(options, sessionId ?? '', resolveEffectiveSessionStartInstruction({
      options, sessionId: sessionId ?? '', session: existingSession, settings, preview: body,
    }));

    const compileParams = {
      model, decision, diy, strengthProfile, permissionPolicy, capabilities, agentsMdContent: resolvedRules.content,
      skills: scopedSkills.skills,
      memory: own.memoryStore.getState(),
      startInstruction: own.startInstruction, activeToolNames: activeTools.map(tool => tool.name), toolSchemas: activeTools, registeredTools, conversationDate: conversationDate(existingSession?.createdAt),
    };
    const branchKey = deriveBranchPromptKey(existingSession?.entries ?? [], effectiveActiveLeafId);
    const { prompt: basePrompt, fromCache } = resolvePreviewPrompt({
      liveCache: productStore.promptCache, sessionId, branchKey, compileParams,
      invalidate: body.invalidate === true, unfreezeSnapshots: body.unfreezeSnapshots === true,
    });
    const prompt = { ...basePrompt, deferredToolNames, registeredTools, rulesSummary: resolvedRules.summary };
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
    const reqWsPath = typeof body.workspacePath === 'string' ? body.workspacePath.trim() : '';
    const binding = resolveBinding(reqWsPath, productStore.getSessionWorkspacePath(sessionId));
    if (binding === null) return true;
    const fromCwd = !reqWsPath && cwd ? options.workspaceBrowser?.findRegisteredWorkspaceForPath(cwd) : null;
    const resolvedTermRoot = fromCwd ?? binding ?? workspace.rootDir;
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
    const documents = sanitizeIncomingDocuments(body.documents);
    if (body.documents !== undefined && (!Array.isArray(body.documents) || body.documents.length !== (documents?.length ?? 0))) {
      sendJson(res, 400, { ok: false, error: 'invalid_documents', message: 'Invalid or oversized PDF document attachment.' });
      return true;
    }
    if (!msg.trim() && !images && !documents) {
      sendJson(res, 400, { ok: false, error: 'invalid_message', message: 'Non-empty steer message is required.' });
      return true;
    }
    const parsedExpectedConfig = parseExpectedSteerConfig(body.expectedConfig);
    if (!parsedExpectedConfig.ok) {
      sendJson(res, 400, { ok: false, error: parsedExpectedConfig.error });
      return true;
    }
    const steerId = typeof body.steerId === 'string' && body.steerId.length <= 128 ? body.steerId : undefined;
    const defaultSteerText = documents && !images ? '请分析附带的文档。' : '请分析附带的图片。';
    const enq = productStore.enqueueSteer(
      runId,
      { role: 'user', content: msg.trim() || defaultSteerText, images, documents, steerId },
      parsedExpectedConfig.config,
    );
    if (enq.error) {
      sendJson(res, enq.status, {
        ok: false,
        error: enq.error,
        ...('mismatchField' in enq && enq.mismatchField ? { mismatchField: enq.mismatchField } : {}),
      });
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
    const attachedDocuments = sanitizeIncomingDocuments(body.documents);
    if (body.documents !== undefined && (!Array.isArray(body.documents) || body.documents.length !== (attachedDocuments?.length ?? 0))) {
      sendJson(res, 400, { ok: false, error: 'invalid_documents', message: 'Invalid or oversized PDF document attachment.' });
      return true;
    }
    if (!prompt && !attachedImages && !attachedDocuments) {
      sendJson(res, 400, { ok: false, error: 'prompt_required', message: 'Non-empty prompt or attachment is required.' });
      return true;
    }
    const rawRunId = typeof body.runId === 'string' ? body.runId : undefined;
    const requestedRunId = rawRunId?.trim() || undefined;
    if (requestedRunId !== undefined && (!/^[\x21-\x7E]+$/.test(requestedRunId) || /[\r\n]/.test(rawRunId!))) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_run_id',
        message: 'runId must contain only printable ASCII characters without whitespace.',
      });
      return true;
    }
    const effectivePrompt = prompt || (attachedDocuments && !attachedImages ? '请分析附带的文档。' : '请分析附带的图片。');

    const settings = productStore.getSettings();
    const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    let session = requestedSessionId ? productStore.getSession(requestedSessionId) : undefined;
    const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 64);

    const parsedGenParams = parseGenerationParamsFromBody(body);
    if (!parsedGenParams.ok) {
      sendJson(res, 400, { ok: false, error: 'invalid_generation_params', field: parsedGenParams.field, message: parsedGenParams.message });
      return true;
    }
    const personaDefaultsForNew = !session
      ? resolveSessionCreationPersonaDefaults({ body, settings, parsedGenParams: parsedGenParams.value, hasExplicitGenParams: parsedGenParams.hasField })
      : null;
    const requestedModelId = typeof body.modelId === 'string' && body.modelId.trim()
      ? body.modelId.trim()
      : (session?.modelId ?? personaDefaultsForNew?.modelId ?? settings.defaultModelId);
    const requestedAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : (session?.agentId ?? 'osmat');
    const strengthProfile: ModelStrengthProfile =
      body.strengthProfile === 'strong-pi' || body.strengthProfile === 'weak-omo' || body.strengthProfile === 'auto'
        ? body.strengthProfile
        : (session?.strengthProfile ?? 'auto');
    const rawMode: HarnessMode = typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : (session?.harnessMode ?? settings.defaultHarnessMode);
    const requestedMode = resolveEffectiveHarnessMode(rawMode, strengthProfile);
    const webSearchMode: WebSearchMode = isWebSearchMode(body.webSearchMode) ? body.webSearchMode : 'auto';
    const requestedPermissionPolicy = parseRequestedPermissionPolicy(body.permissionPolicy);
    const explicitBodyEffort = body.effort === '' ? '' : isReasoningEffort(body.effort) ? body.effort : undefined;
    const requestedEffort = explicitBodyEffort !== undefined
      ? explicitBodyEffort
      : (isReasoningEffort(session?.effort) ? session.effort : (personaDefaultsForNew?.effort ?? ''));
    const requestedPlane: ExecutionPlane = typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : (session?.executionPlane ?? settings.defaultExecutionPlane);
    const requestedWsPath = resolveBinding(body.workspacePath, session?.workspacePath);
    if (requestedWsPath === null) return true;
    const hasBranchParent = Object.hasOwn(body, 'branchParentId');
    const branchParent = typeof body.branchParentId === 'string' ? body.branchParentId.trim() : null;
    const truncateBefore = typeof body.truncateBeforeEntryId === 'string' ? body.truncateBeforeEntryId.trim() : '';
    if (hasBranchParent && body.branchParentId !== null && !branchParent) {
      sendJson(res, 400, { ok: false, error: 'invalid_branch_parent', message: '分支父节点须为有效消息 ID 或 null。' });
      return true;
    }
    let explicitActiveLeaf: string | null | undefined;
    try {
      explicitActiveLeaf = resolveAndValidateStreamRunLeaf({
        entries: session?.entries ?? [],
        hasBranchParent,
        branchParent,
        truncateBefore,
        rawActiveLeafId: body.activeLeafId,
      });
    } catch (err) {
      if (!(err instanceof InvalidActiveLeafIdError)) throw err;
      sendJson(res, 400, { ok: false, error: err.code, message: err.message });
      return true;
    }

    if (!session) {
      session = productStore.createSession({
        sessionId: requestedSessionId, title: autoTitle,
        workspacePath: requestedWsPath, agentId: requestedAgentId, strengthProfile,
        ...(personaDefaultsForNew ?? {}),
        ...(explicitBodyEffort !== undefined ? { effort: explicitBodyEffort } : {}),
        ...(requestedModelId ? { modelId: requestedModelId } : {}),
        ...(requestedPermissionPolicy ? { permissionPolicy: requestedPermissionPolicy } : {}),
        harnessMode: requestedMode, executionPlane: requestedPlane,
      });
    } else {
      if (truncateBefore) {
        session = productStore.truncateSessionEntries(session.sessionId, { beforeEntryId: truncateBefore }) ?? session;
      }
      const persistModel = body.persistModel !== false;
      const shouldRetitle = !session.title.trim() || session.title === 'New Session' || session.title === '新建对话' || session.title === 'Untitled';
      session = productStore.updateSession(session.sessionId, {
        ...(shouldRetitle ? { title: autoTitle } : {}),
        ...(requestedWsPath ? { workspacePath: requestedWsPath } : {}),
        ...(explicitActiveLeaf !== undefined ? { activeLeafId: explicitActiveLeaf } : {}),
        ...(persistModel && explicitBodyEffort !== undefined ? { effort: explicitBodyEffort } : {}),
        ...(persistModel && parsedGenParams.hasField ? { generationParams: parsedGenParams.value ?? null } : {}),
        agentId: requestedAgentId, strengthProfile,
        ...(persistModel ? { modelId: requestedModelId } : {}),
        ...(persistModel && requestedPermissionPolicy ? { permissionPolicy: requestedPermissionPolicy } : {}),
        harnessMode: requestedMode, executionPlane: requestedPlane,
      }) ?? session;
    }

    if (hasBranchParent) {
      session = materializeLegacyFlatSessionParents(productStore, session);
    }
    const effectiveActiveLeafId = hasBranchParent ? branchParent : session.activeLeafId;
    let streamedPersistCount = 0;
    let fallbackHarnessMode: ResolvedHarnessMode = requestedMode === 'auto' ? 'pi-sovereign' : requestedMode;

    const runEpoch = productStore.getSessionEpoch(session.sessionId);
    const maxTurns = typeof body.maxTurns === 'number' && Number.isFinite(body.maxTurns) ? Math.max(1, Math.min(64, Math.floor(body.maxTurns))) : 25;
    let activeRunCtrl: ActiveRunController | undefined;
    let activeSink: ReturnType<typeof createDetachedRunEventSink> | undefined;
    let currentTurnNum = 1;
    let releaseCollabLease: (() => void) | undefined;
    const writeSse: Parameters<typeof runAdaptiveAgentLoop>[0]['onLoopEvent'] = (ev) => {
      if (ev.type === 'turn_start') {
        currentTurnNum = ev.turn;
        if (ev.turn >= maxTurns && activeRunCtrl) activeRunCtrl.steerClosed = true;
      }
      activeSink?.publishEvent(ev);
    };

    try {
      const runCtrl = productStore.registerRun(requestedRunId, session.sessionId);
      activeRunCtrl = runCtrl;
      const runSignal = runCtrl.abortController.signal;
      const waitSetup = <T>(p: Promise<T>) => raceWithDetachedAbort(p, runSignal);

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
      activeSink = sink;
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
        writeScope: parseWriteScopeInput(body.writeScope),
        slotId: requestedSlotId,
      });
      if (collabPrep && !collabPrep.ok) {
        writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: collabPrep.error || 'Workspace collaboration lease rejected.' });
        return true;
      }
      releaseCollabLease = collabPrep?.release;
      const effectiveWorkspace = baseWorkspace;
      const lead = leadRunLimits(options.teams, session.sessionId);
      const effectiveStartInstruction = resolveEffectiveSessionStartInstruction({
        options, sessionId: session.sessionId, session, settings,
      });
      const own = botRunContext(options, session.sessionId, effectiveStartInstruction);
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
      const allowFallbackMagpie = isFallbackMagpieAllowed(options.magpieLifecycle, options.magpieUrl);
      const fallbackMagpieUrl = resolveFallbackMagpieUrl(options.magpieLifecycle, options.magpieUrl);
      const configuredStoredBase = settings.upstreamBaseUrl?.trim() || fallbackMagpieUrl;
      const configuredBase = requestedBaseOverride || configuredStoredBase;
      const endpointBase = resolveEffectiveUpstreamBase(configuredBase);
      if (endpointBase) {
        const endpointValidation = validateMagpieEndpoint(endpointBase);
        if (!endpointValidation.ok) {
          writeSse({
            type: 'run_error',
            sessionId: session.sessionId,
            turn: 0,
            code: endpointValidation.code,
            message: endpointValidation.message,
          });
          return true;
        }
      }
      const rawRunKey =
        typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim()
          ? body.upstreamApiKey
          : typeof body.apiKey === 'string' && body.apiKey.trim()
            ? body.apiKey
            : '';
      const activeProfile =
        (settings.modelProfiles ?? []).find((p) => p.id === settings.activeModelProfileId) ??
        settings.modelProfiles?.[0];
      const {
        apiKey,
        apiKeyPool,
        enabledPoolKeys,
        poolScopeKey,
        hasExplicitKey: hasExplicitRunKey,
        allowStoredKey,
      } = resolveUpstreamApiKey({
        endpointBase,
        storedBaseUrl: configuredStoredBase,
        storedApiKey: settings.upstreamApiKey,
        storedApiKeys: activeProfile?.apiKeys,
        profileId: activeProfile?.id,
        requestedBaseOverride,
        rawExplicitKey: rawRunKey,
      });

      const gatewayAdapter = resolveGatewayAdapter(options.magpiePlugin, endpointBase, options.magpieLifecycle);
      const manual = parseManualCompactSlashCommand(effectivePrompt);
      // Setup can await model discovery before the first turn starts.
      runCtrl.steerClosed = maxTurns === 1 || Boolean(manual);
      let effectiveModelId = requestedModelId;
      let preDiscoveredModel: ModelDescriptor | undefined;
      let liveDiscovery: MagpieDiscoveryOutcome | null = null;
      if (!manual && !effectiveModelId) {
        liveDiscovery = await waitSetup(
          discoverMagpieModelsReadOnly(store, configuredBase, apiKey, options.fetchImpl, {
            gatewayAdapter,
            skipEnvFallback: !allowFallbackMagpie,
          }),
        );
        preDiscoveredModel = liveDiscovery.models[0];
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

      const [model, hostCapabilities, scopedSkills, resolvedRules] = await waitSetup(Promise.all([
        preDiscoveredModel
          ? Promise.resolve(preDiscoveredModel)
          : resolveModelDescriptor({
              requestedModelId: effectiveModelId, store, upstreamBaseUrl: configuredBase, upstreamApiKey: apiKey,
              probeLiveMagpie: !manual && Boolean(configuredBase),
              gatewayAdapter, skipEnvFallback: !allowFallbackMagpie, fetchImpl: options.fetchImpl,
              onDiscovery: (outcome) => { liveDiscovery = outcome; },
            }),
        probeHostCapabilities(options, effectiveWsRoot),
        resolveWorkspaceSkillsAsync(productStore, effectiveWsRoot, { invalidatePromptCache: false }),
        resolveEnabledProjectRulesAsync(productStore.osmatHome?.rootDir, effectiveWsRoot),
      ]));

      const effectiveDiy = { ...store.getDiyProfile(), defaultExecutionPlane: requestedPlane };
      const taskProfile = analyzeTaskPrompt(effectivePrompt, requestedPlane === 'phone-direct-api' ? 'android' : 'desktop');
      if (attachedImages) taskProfile.hasVisualInput = true;
      const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, requestedMode);
      fallbackHarnessMode = decision.resolvedMode;
      // DAG workers can still select a different main model during the prelude.
      runCtrl.acceptsSteerImages = decision.resolvedMode !== 'omo-dag' && !decision.enabledGuards.includes('multimodal-context-firewall');
      if (isReasoningEffort(requestedEffort) && model.supportedEfforts.includes(requestedEffort)) {
        decision.recommendedEffort = requestedEffort;
      }
      const agentsMdContent = resolvedRules.content;

      const isRunStillAuthoritative = (): boolean =>
        isRunAuthoritativeForSession(productStore, session!.sessionId, runEpoch, runCtrl);

      let activeTurnId: string | undefined;
      let activeEntryId: string | undefined;
      const hostHandlers = createServerHostToolHandlers({
        workspace: effectiveWorkspace, desktopBridge, sessionId: session.sessionId, sessionCwds: options.sessionCwds,
        skipAdbProbe: options.skipAdbProbe, adbBinPath: options.adbBinPath, adbRunner: options.adbRunner,
        signal: runCtrl.abortController.signal, fetchImpl: options.fetchImpl, webSearchConfig: settings.webSearch,
        shellError: collabPrep?.shellError,
        onCheckpointCreated: createRunCheckpointHandler({
          store: productStore, sessionId: session.sessionId, runEpoch, runCtrl, workspacePath: effectiveWsRoot,
          currentEntry: () => ({ turnId: activeTurnId, entryId: activeEntryId ?? activeTurnId }),
        }),
        onTodoUpdate: (todos) => {
          if (isRunStillAuthoritative()) productStore.updateSessionTodosFast(session!.sessionId, todos, runEpoch);
        },
        onMemoryMutated: () => { productStore.persistMemoryFiles(); },
        drainSteerMessages: () => productStore.drainSteer(runCtrl.runId, runCtrl),
      });

      const baseStreamTurn = createMultiProtocolWireStreamer(options.streamTurnOverride, options.fetchImpl);
      const streamTurnWithPool = !hasExplicitRunKey && allowStoredKey && enabledPoolKeys.length > 0
        ? attachKeyPoolToStreamTurn(baseStreamTurn, {
            poolScopeKey,
            enabledPoolKeys,
            initialCandidates: apiKeyPool,
          })
        : baseStreamTurn;
      const streamTurnWithAdapter = attachGatewayAdapterToStreamTurn(streamTurnWithPool, gatewayAdapter, endpointBase);

      const composedExtras = composeExtraToolRuntimes([
        options.magpiePlugin?.createMcpToolRuntime(options.fetchImpl) ?? null,
        ...sessionToolRuntimes(options, effectiveWsRoot, session.sessionId, runCtrl.abortController.signal, collabPrep),
      ]);

      const useTieredTools = body.tieredTools !== false;
      const priorCount = session.entries.length;
      const { permissionPolicy: effectivePermissionPolicy, enableLiveApprovals } = resolveRuntimePermissionConfig({
        requestedPolicy: requestedPermissionPolicy ?? session.permissionPolicy,
        requestedMode,
        disableApprovals: body.disableApprovals === true,
        enableApprovals: body.enableApprovals === true,
      });
      runCtrl.lockedConfig = {
        modelId: model.id,
        ...(effectiveModelId ? { requestedModelId: effectiveModelId } : {}),
        effort: decision.recommendedEffort,
        requestedEffort,
        harnessMode: decision.resolvedMode,
        requestedHarnessMode: requestedMode,
        permissionPolicy: effectivePermissionPolicy,
      };
      let availableModels: ModelDescriptor[] | undefined;
      if (!manual && decision.resolvedMode === 'omo-dag') {
        const discovered = liveDiscovery
          ?? await waitSetup(discoverMagpieModelsReadOnly(store, configuredBase, apiKey, options.fetchImpl, { gatewayAdapter }).catch(() => null));
        availableModels = discovered && discovered.models.length > 0 ? discovered.models : [model];
      }
      const mentionRes = !manual
        ? await waitSetup(resolvePromptMentions({
            prompt: effectivePrompt, workspaceRoot: effectiveWsRoot, hasWorkspace: Boolean(requestedWsPath),
            sessionId: session.sessionId, scopeKey: formatBgProcessScopeKey(collabPrep), signal: runSignal, fetchImpl: options.fetchImpl,
          }))
        : null;
      if (runSignal.aborted) {
        writeSse({ type: 'run_error', sessionId: session.sessionId, turn: 0, message: PRE_LOOP_ABORT_MESSAGE, aborted: true });
        return true;
      }
      if (mentionRes && mentionRes.unresolvedNotices.length > 0) {
        activeSink?.publishEvent({ type: 'mention_warning', sessionId: session.sessionId, notices: mentionRes.unresolvedNotices } as never);
      }

      const useDreams = !manual && !own.isBot && endpointBase === resolveEffectiveUpstreamBase(configuredStoredBase) && !hasExplicitRunKey
        && !requestedSlotId && (!session.workspacePath || !!requestedWsPath);
      const webSearchGroundingNote = webSearchMode === 'on'
        ? 'Web search is enabled for this turn: use the `web_search` tool to verify recent, time-sensitive, or external facts before answering.'
        : '';
      const coordinationContext = [
        collabPrep?.coordinationContext, lead?.context, mentionRes?.contextBlock,
        webSearchGroundingNote,
        useDreams && productStore.dreams.context(effectiveWsRoot, effectivePrompt),
      ].filter(Boolean).join('\n\n');
      const resolvedGenerationParams = resolveRunGenerationParams({
        requestParams: parsedGenParams.value,
        hasExplicitRequestParams: parsedGenParams.hasField,
        sessionParams: session.generationParams,
        modelProfiles: settings.modelProfiles,
        activeModelProfileId: settings.activeModelProfileId,
      });
      const loopRes = await runAdaptiveAgentLoop({
        prompt: effectivePrompt, images: attachedImages, documents: attachedDocuments, sessionId: session.sessionId, runId: runCtrl.runId, model, decision, diy: effectiveDiy,
        strengthProfile, ...(resolvedGenerationParams ? { generationParams: resolvedGenerationParams } : {}),
        tieredTools: useTieredTools, webSearchMode, contextPolicy: parseContextPolicy(body.contextPolicy),
        permissionPolicy: effectivePermissionPolicy, autoApprove: settings.autoApprove,
        sessionAllowedTools: session.allowedTools,
        getSessionAllowedTools: () => (isRunStillAuthoritative() ? productStore.getSessionAllowedTools(session!.sessionId) : []),
        onAllowToolInSession: (toolName) => {
          if (isRunStillAuthoritative()) productStore.allowToolInSession(session!.sessionId, toolName, runEpoch);
        },
        ...(availableModels ? { availableModels } : {}),
        ...(effectiveActiveLeafId !== undefined ? { activeLeafId: effectiveActiveLeafId } : {}),
        ...(enableLiveApprovals ? { awaitToolApproval: sink.createApprovalWaiter(() => currentTurnNum, runCtrl.abortController.signal) } : {}),
        extraTools: composedExtras.extraTools, allowedToolNames: lead?.toolNames,
        extraToolExecutor: composedExtras.extraToolExecutor,
        hookRunner: createServerHookRunner({ osmatHomeDir: productStore.osmatHome?.rootDir, workspaceRoot: effectiveWsRoot }),
        streamTurn: streamTurnWithAdapter,
        workspace: guardedWorkspace,
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace: guardedWorkspace,
            productionOnly: true,
            signal: cmOpts?.signal ?? runCtrl.abortController.signal,
            hostHandlers: cmOpts?.hostHandlers ?? hostHandlers,
            memoryStore: cmOpts?.memoryStore === undefined ? own.memoryStore : cmOpts.memoryStore,
            sessionId: cmOpts?.sessionId ?? session!.sessionId,
          }),
        endpointBase, apiKey, maxTurns,
        priorEntries: session.entries, initialTodos: resolveBranchTodos(session.entries, effectiveActiveLeafId, session.todos),
        conversationDate: conversationDate(session.createdAt),
        promptCache: productStore.promptCache, memoryStore: own.memoryStore, skillsRegistry: scopedSkills.registry,
        startInstruction: own.startInstruction, ...(coordinationContext ? { coordinationContext } : {}), agentsMdContent, hostCapabilities, hostHandlers,
        signal: runCtrl.abortController.signal,
        onEntry: (entry) => {
          if (isRealUserTurnEntry(entry) || entry.title === 'Live Steer Instruction') activeTurnId = entry.id;
          activeEntryId = entry.id;
          if (isRunStillAuthoritative()) {
            if (isRealUserTurnEntry(entry)) entry.memoryWorkspace = useDreams ? effectiveWsRoot : null;
            productStore.appendSessionEntriesFast(session!.sessionId, [entry], undefined, runEpoch);
            streamedPersistCount += 1;
          }
        },
        onSteerImagesReady: (allowed) => { runCtrl.acceptsSteerImages = allowed; },
        onLoopEvent: writeSse,
      });
      sink.flushPendingDelta();
      // Epoch-fenced final persist: upsert full deltaEntries so post-stream fields (receiptCheck, dagSnapshot) persist!
      const deltaEntries = loopRes.entries.length > priorCount ? loopRes.entries.slice(priorCount) : [];
      if (isRunStillAuthoritative()) {
        if (deltaEntries.length > 0) productStore.appendSessionEntriesFast(session.sessionId, deltaEntries, loopRes.todos, runEpoch);
        if (body.suggestNextPrompt === true && requestedAgentId === 'osmat' && loopRes.ok && loopRes.turnsExecuted > 0 && !runSignal.aborted) {
          const entries = loopRes.entries.slice(priorCount);
          const answer = entries.findLast(entry => entry.kind === 'assistant' && typeof entry.content === 'string' && entry.content.trim());
          const user = entries.findLast(entry => isRealUserTurnEntry(entry) || entry.title === 'Live Steer Instruction');
          if (typeof answer?.content === 'string' && typeof user?.content === 'string') {
            runCtrl.promptSuggestion = suggestNextPrompt(streamTurnWithAdapter, {
              endpointBase, apiKey, sessionId: session.sessionId, model, signal: runSignal,
            }, answer.id, user.content, answer.content);
          }
        }
        if (loopRes.ok && useDreams) {
          productStore.dreams.schedule(effectiveWsRoot, dreamSummarizer(store, options, model.id));
        }
      }
      if (deltaEntries.length > 0) {
        dispatchRunOutcomeFcmPush(options, {
          kind: 'reply',
          aborted: runCtrl.abortController.signal.aborted,
          sessionId: session.sessionId,
          sessionTitle: session.title,
          runId: runCtrl.runId,
          deltaEntries,
        });
      }
    } catch (err) {
      activeSink?.flushPendingDelta();
      const runCtrl = activeRunCtrl;
      if (!runCtrl || !activeSink) {
        if (!res.headersSent) {
          if (err instanceof RunIdConflictError) {
            sendJson(res, 409, {
              ok: false,
              error: err.code,
              runId: err.runId,
              message: err.message,
            });
          } else {
            sendJson(res, 500, {
              ok: false,
              error: 'run_start_failed',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return true;
      }
      const runSignal = runCtrl.abortController.signal;
      const stillAuth =
        !runSignal.aborted &&
        isRunAuthoritativeForSession(productStore, session.sessionId, runEpoch, runCtrl);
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
              ...(attachedDocuments ? { documents: attachedDocuments } : {}),
              harnessMode: fallbackHarnessMode,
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
      activeSink?.cleanup();
      if (activeRunCtrl) productStore.finishRun(activeRunCtrl.runId, activeRunCtrl);
    }
    return true;
  }

  return false;
}
