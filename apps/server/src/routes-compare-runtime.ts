/**
 * Osmat — In-Session Parallel Model Comparison SSE Route (`routes-compare-runtime.ts`).
 * - `POST /v1/runs/compare`: Writes one shared user entry, launches 2–4 parallel read-only/chat-only
 *   model runs anchored to that user entry ID, and multiplexes tagged SSE events over one HTTP stream.
 * - `POST /v1/runs/compare/:compareGroupId/abort`: Aborts all active runs in a compare group.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  classifyRunError,
  isReasoningEffort,
  parseContextPolicy,
  resolveBranchTodos,
} from '@osmat/protocol';
import type {
  ExecutionPlane,
  HarnessMode,
  ModelStrengthProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireTokenUsage,
} from '@osmat/protocol';
import {
  READONLY_SUBAGENT_TOOLS,
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '@osmat/harness';
import { validateMagpieEndpoint } from '@osmat/plugins';
import { parseGenerationParamsFromBody, resolveRunGenerationParams } from './generation-params-helpers.js';
import { getOrCreateWorkspaceOps, probeHostCapabilities } from './host-capabilities.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import {
  assertValidPatchActiveLeafId,
  conversationDate,
  InvalidActiveLeafIdError,
  isRunAuthoritativeForSession,
  materializeLegacyFlatSessionParents,
} from './product-store-helpers.js';
import { sanitizeIncomingImages } from './product-run-stream.js';
import { MAX_RUN_BODY_BYTES, type ActiveRunController } from './product-run-registry.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers } from './production-executors.js';
import { botRunContext } from './routes-bots.js';
import { createServerHookRunner } from './hooks-runner.js';
import { resolveEnabledProjectRulesAsync } from './rules-sync-async.js';
import { resolveEffectiveSessionStartInstruction } from './assistant-persona-runtime.js';
import {
  attachGatewayAdapterToStreamTurn,
  attachKeyPoolToStreamTurn,
  isFallbackMagpieAllowed,
  resolveFallbackMagpieUrl,
  resolveGatewayAdapter,
  resolveUpstreamApiKey,
} from './gateway-adapter-resolver.js';
import { PRE_LOOP_ABORT_MESSAGE, PreLoopAbortError, raceWithDetachedAbort } from './pre-loop-abort.js';
import { resolvePromptMentions } from './prompt-mention-resolver.js';
import { resolveWorkspaceSkillsAsync } from './skill-sync.js';
import { resolveModelDescriptor } from './magpie-model-discovery.js';
import { readJsonBody, resolveEffectiveUpstreamBase, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

const MIN_COMPARE_MODELS = 2;
const MAX_COMPARE_MODELS = 4;
const MAX_COMPARE_TURNS = 8;

function resolveEffectiveHarnessMode(baseMode: HarnessMode, strengthProfile?: ModelStrengthProfile): HarnessMode {
  if (strengthProfile === 'strong-pi') return 'pi-sovereign';
  if (strengthProfile === 'weak-omo') return baseMode === 'omo-dag' ? 'omo-dag' : 'omo-guarded';
  return baseMode;
}

function writeTaggedSse(res: ServerResponse, payload: Record<string, unknown>): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch { /* ignore closed client socket */ }
}

function parseDistinctModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeUsageOrNull(usage: WireTokenUsage | undefined): WireTokenUsage | null {
  if (!usage || usage.reported === false) return null;
  if (usage.inputTokens === 0 && usage.outputTokens === 0 && usage.cacheReadTokens === 0 && usage.cacheWriteTokens === 0) {
    return null;
  }
  return usage;
}

export interface CompareEntryRemapperOptions {
  sharedUserEntryId: string;
  compareGroupId: string;
  requestedModelId: string;
  priorEntryIds: Iterable<string>;
}

/**
 * Strips only the initial synthetic `user` prompt and any leading synthetic `system_delta`
 * seeded by `runAdaptiveAgentLoop` for a compare target, while preserving mid-run `user`
 * nudges and `system_delta` entries and remapping `parentId`, `compaction.firstKeptEntryId`,
 * and `contextEdit.targetEntryId` so no persisted entry references an ID outside the session tree.
 */
export function createCompareEntryRemapper(options: CompareEntryRemapperOptions) {
  const { sharedUserEntryId, compareGroupId, requestedModelId } = options;
  const droppedIdMap = new Map<string, string>();
  const knownTreeIds = new Set<string>(options.priorEntryIds);
  knownTreeIds.add(sharedUserEntryId);
  let initialUserDropped = false;
  let sawPersistedEntry = false;

  const resolveMappedId = (id: string | null | undefined): string | null => {
    if (!id) return null;
    let cur = id;
    const seen = new Set<string>();
    while (droppedIdMap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = droppedIdMap.get(cur)!;
    }
    return cur;
  };

  const resolveParentInTree = (rawParentId: string | null | undefined, selfId?: string): string => {
    const mapped = resolveMappedId(rawParentId);
    if (mapped && mapped !== selfId && knownTreeIds.has(mapped)) return mapped;
    return sharedUserEntryId;
  };

  const remap = (rawEntries: readonly SessionTreeEntry[]): SessionTreeEntry[] => {
    const out: SessionTreeEntry[] = [];
    for (const entry of rawEntries) {
      if (droppedIdMap.has(entry.id)) continue;

      if (!sawPersistedEntry && !initialUserDropped && entry.kind === 'user') {
        initialUserDropped = true;
        droppedIdMap.set(entry.id, sharedUserEntryId);
        continue;
      }

      if (!sawPersistedEntry && entry.kind === 'system_delta') {
        droppedIdMap.set(entry.id, resolveParentInTree(entry.parentId, entry.id));
        continue;
      }

      sawPersistedEntry = true;
      const remappedParentId = resolveParentInTree(entry.parentId, entry.id);

      let contextEdit = entry.contextEdit;
      if (contextEdit) {
        const mappedTarget = resolveMappedId(contextEdit.targetEntryId);
        if (!mappedTarget || !knownTreeIds.has(mappedTarget)) {
          droppedIdMap.set(entry.id, remappedParentId);
          continue;
        }
        if (mappedTarget !== contextEdit.targetEntryId) {
          contextEdit = { ...contextEdit, targetEntryId: mappedTarget };
        }
      }

      let compaction = entry.compaction;
      if (compaction && typeof compaction.firstKeptEntryId === 'string') {
        const mappedFirstKept = resolveMappedId(compaction.firstKeptEntryId);
        const safeFirstKept = mappedFirstKept && knownTreeIds.has(mappedFirstKept)
          ? mappedFirstKept
          : sharedUserEntryId;
        if (safeFirstKept !== compaction.firstKeptEntryId) {
          compaction = { ...compaction, firstKeptEntryId: safeFirstKept };
        }
      }

      const stamped: SessionTreeEntry = {
        ...entry,
        parentId: remappedParentId,
        compareGroupId,
        modelId: entry.modelId || requestedModelId,
        ...(compaction !== entry.compaction ? { compaction } : {}),
        ...(contextEdit !== entry.contextEdit ? { contextEdit } : {}),
      };
      knownTreeIds.add(stamped.id);
      out.push(stamped);
    }
    return out;
  };

  return { remap };
}

export async function handleCompareRuntimeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { productStore, workspace, desktopBridge } = options;

  const abortGroupMatch = method === 'POST' ? /^\/v1\/runs\/compare\/([^/]+)\/abort$/.exec(pathname) : null;
  if (abortGroupMatch) {
    const compareGroupId = decodeURIComponent(abortGroupMatch[1]!);
    const result = productStore.abortCompareGroup(compareGroupId);
    if (!result.ok) {
      sendJson(res, 404, {
        ok: false,
        error: 'compare_group_not_active',
        message: `Active compare group "${compareGroupId}" not found.`,
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      compareGroupId,
      sessionId: result.sessionId,
      abortedRunIds: result.abortedRunIds,
    });
    return true;
  }

  if (method !== 'POST' || pathname !== '/v1/runs/compare') {
    return false;
  }

  const body = await readJsonBody(req, 30_000, MAX_RUN_BODY_BYTES);
  if (body.documents !== undefined && (!Array.isArray(body.documents) || body.documents.length > 0)) {
    sendJson(res, 400, { ok: false, error: 'compare_documents_unsupported' });
    return true;
  }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  const attachedImages = sanitizeIncomingImages(body.images);
  if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length !== (attachedImages?.length ?? 0))) {
    sendJson(res, 400, { ok: false, error: 'invalid_images' });
    return true;
  }
  const sharedUserEntryIdReq = typeof body.sharedUserEntryId === 'string' && body.sharedUserEntryId.trim()
    ? body.sharedUserEntryId.trim()
    : undefined;
  const modelIds = parseDistinctModelIds(body.modelIds);
  const minModels = sharedUserEntryIdReq ? 1 : MIN_COMPARE_MODELS;
  if (modelIds.length < minModels || modelIds.length > MAX_COMPARE_MODELS) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_compare_models',
      message: `Parallel comparison requires ${minModels} to ${MAX_COMPARE_MODELS} distinct models.`,
    });
    return true;
  }

  const settings = productStore.getSettings();
  const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
  let session = requestedSessionId ? productStore.getSession(requestedSessionId) : undefined;

  const existingSharedUser = sharedUserEntryIdReq && session
    ? session.entries.find((e) => e.id === sharedUserEntryIdReq && e.kind === 'user')
    : undefined;
  if (sharedUserEntryIdReq && !existingSharedUser) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_shared_user_entry',
      message: `Shared user entry "${sharedUserEntryIdReq}" was not found in session.`,
    });
    return true;
  }

  const effectivePrompt = prompt || existingSharedUser?.content?.trim() || (attachedImages ? '请分析附带的图片。' : '');
  const effectiveImages = attachedImages ?? existingSharedUser?.images;
  if (!effectivePrompt && !effectiveImages?.length) {
    sendJson(res, 400, { ok: false, error: 'prompt_required', message: 'Non-empty prompt or image attachment is required.' });
    return true;
  }

  const requestedAgentId = typeof body.agentId === 'string' && body.agentId.trim()
    ? body.agentId.trim()
    : (session?.agentId ?? 'osmat');
  if (requestedAgentId !== 'osmat') {
    sendJson(res, 400, {
      ok: false,
      error: 'compare_unsupported_agent',
      message: `Parallel model comparison is only supported on the native Osmat runtime (received "${requestedAgentId}").`,
    });
    return true;
  }

  const requestedWsPathRaw = (typeof body.workspacePath === 'string' && body.workspacePath.trim()) || session?.workspacePath;
  let requestedWsPath: string | undefined;
  if (requestedWsPathRaw) {
    const registered = resolveStrictRegisteredWorkspace(requestedWsPathRaw, options);
    if (!registered) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: '工作区未登记或已不可用，请重新选择工作区。' });
      return true;
    }
    requestedWsPath = registered;
  }

  const strengthProfile: ModelStrengthProfile =
    body.strengthProfile === 'strong-pi' || body.strengthProfile === 'weak-omo' || body.strengthProfile === 'auto'
      ? body.strengthProfile
      : (session?.strengthProfile ?? 'auto');
  const rawMode: HarnessMode = typeof body.harnessMode === 'string'
    ? (body.harnessMode as HarnessMode)
    : (session?.harnessMode ?? settings.defaultHarnessMode);
  const requestedMode = resolveEffectiveHarnessMode(rawMode, strengthProfile);
  const explicitBodyEffort = body.effort === '' ? '' : isReasoningEffort(body.effort) ? body.effort : undefined;
  const requestedEffort = explicitBodyEffort !== undefined
    ? explicitBodyEffort
    : (isReasoningEffort(session?.effort) ? session.effort : '');
  const parsedGenParams = parseGenerationParamsFromBody(body);
  if (!parsedGenParams.ok) {
    sendJson(res, 400, { ok: false, error: 'invalid_generation_params', field: parsedGenParams.field, message: parsedGenParams.message });
    return true;
  }
  const requestedPlane: ExecutionPlane = typeof body.executionPlane === 'string'
    ? (body.executionPlane as ExecutionPlane)
    : (session?.executionPlane ?? settings.defaultExecutionPlane);

  const hasBranchParent = Object.hasOwn(body, 'branchParentId');
  const branchParent = typeof body.branchParentId === 'string' ? body.branchParentId.trim() : null;
  if (hasBranchParent && body.branchParentId !== null && !branchParent) {
    sendJson(res, 400, { ok: false, error: 'invalid_branch_parent', message: '分支父节点须为有效消息 ID 或 null。' });
    return true;
  }
  try {
    assertValidPatchActiveLeafId(session?.entries ?? [], branchParent);
  } catch (err) {
    if (!(err instanceof InvalidActiveLeafIdError)) throw err;
    sendJson(res, 400, { ok: false, error: err.code, message: err.message });
    return true;
  }

  const requestedBaseOverride = typeof body.upstreamBaseUrl === 'string' && body.upstreamBaseUrl.trim()
    ? body.upstreamBaseUrl.trim()
    : typeof body.apiBaseUrl === 'string' && body.apiBaseUrl.trim()
      ? body.apiBaseUrl.trim()
      : undefined;
  const allowFallbackMagpie = isFallbackMagpieAllowed(options.magpieLifecycle, options.magpieUrl);
  const configuredStoredBase = settings.upstreamBaseUrl?.trim() || resolveFallbackMagpieUrl(options.magpieLifecycle, options.magpieUrl);
  const configuredBase = requestedBaseOverride || configuredStoredBase;
  const endpointBase = resolveEffectiveUpstreamBase(configuredBase);
  if (endpointBase) {
    const endpointValidation = validateMagpieEndpoint(endpointBase);
    if (!endpointValidation.ok) {
      sendJson(res, 400, {
        ok: false,
        error: endpointValidation.code,
        message: endpointValidation.message,
      });
      return true;
    }
  }
  const rawRunKey = typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim()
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

  const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 64);
  if (!session) {
    session = productStore.createSession({
      sessionId: requestedSessionId,
      title: autoTitle,
      workspacePath: requestedWsPath,
      agentId: 'osmat',
      strengthProfile,
      ...(parsedGenParams.hasField && parsedGenParams.value ? { generationParams: parsedGenParams.value } : {}),
      modelId: settings.defaultModelId || modelIds[0]!,
      harnessMode: requestedMode,
      executionPlane: requestedPlane,
    });
  } else {
    // persistModel: false — never mutate session.modelId or session.effort on compare runs.
    const shouldRetitle = !session.title.trim() || session.title === 'New Session' || session.title === '新建对话' || session.title === 'Untitled';
    session = productStore.updateSession(session.sessionId, {
      ...(shouldRetitle ? { title: autoTitle } : {}),
      ...(requestedWsPath ? { workspacePath: requestedWsPath } : {}),
      agentId: 'osmat',
      strengthProfile,
      harnessMode: requestedMode,
      executionPlane: requestedPlane,
    }) ?? session;
  }

  session = materializeLegacyFlatSessionParents(productStore, session);
  const compareGroupId = (typeof body.compareGroupId === 'string' && body.compareGroupId.trim())
    || existingSharedUser?.compareGroupId
    || `cmp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

  const runEpoch = productStore.getSessionEpoch(session.sessionId);
  const priorEntriesSnapshot = existingSharedUser
    ? session.entries.slice(0, session.entries.findIndex((e) => e.id === existingSharedUser.id))
    : [...session.entries];
  const priorActiveLeafId: string | null | undefined = existingSharedUser
    ? existingSharedUser.parentId
    : (hasBranchParent ? branchParent : session.activeLeafId);

  const resolvedFallbackMode = requestedMode === 'auto' ? 'pi-sovereign' : requestedMode;
  const sharedUserEntryId = existingSharedUser
    ? existingSharedUser.id
    : `${compareGroupId}_user`;

  if (!existingSharedUser) {
    const sharedUserParentId = priorActiveLeafId !== undefined
      ? priorActiveLeafId
      : (priorEntriesSnapshot.at(-1)?.id ?? null);
    const sharedUserEntry: SessionTreeEntry = {
      id: sharedUserEntryId,
      parentId: sharedUserParentId,
      compareGroupId,
      timestamp: new Date().toISOString(),
      kind: 'user',
      title: 'User Prompt',
      content: effectivePrompt,
      ...(effectiveImages?.length ? { images: effectiveImages } : {}),
      harnessMode: resolvedFallbackMode,
      modelId: modelIds[0],
    };
    productStore.appendSessionEntriesFast(session.sessionId, [sharedUserEntry], undefined, runEpoch, false);
  }

  // Register all N target runs under compareGroupId before launching so they execute concurrently.
  const targetCtrls: Array<{ runCtrl: ActiveRunController; modelId: string; targetIndex: number }> = modelIds.map(
    (modelId, targetIndex) => ({
      runCtrl: productStore.registerRun(`${compareGroupId}_m${targetIndex}_${randomUUID().slice(0, 6)}`, session!.sessionId, {
        compareGroupId, modelId, targetIndex, userEntryId: sharedUserEntryId,
      }),
      modelId,
      targetIndex,
    }),
  );

  res.socket?.setNoDelay(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Osmat-Session-Id': session.sessionId,
    'X-Osmat-Compare-Group-Id': compareGroupId,
  });
  res.flushHeaders?.();

  writeTaggedSse(res, {
    type: 'compare_start',
    sessionId: session.sessionId,
    compareGroupId,
    userEntryId: sharedUserEntryId,
    targets: targetCtrls.map(({ runCtrl, modelId, targetIndex }) => ({
      runId: runCtrl.runId,
      modelId,
      targetIndex,
    })),
  });

  const effectiveWsRoot = requestedWsPath ?? workspace?.rootDir ?? process.cwd();
  const effectiveWorkspace = getOrCreateWorkspaceOps(effectiveWsRoot, workspace, productStore.dataDir);
  const gatewayAdapter = resolveGatewayAdapter(options.magpiePlugin, endpointBase, options.magpieLifecycle);
  const baseStreamTurn = createMultiProtocolWireStreamer(options.streamTurnOverride, options.fetchImpl);
  const streamTurnWithPool = !hasExplicitRunKey && allowStoredKey && enabledPoolKeys.length > 0
    ? attachKeyPoolToStreamTurn(baseStreamTurn, {
        poolScopeKey,
        enabledPoolKeys,
        initialCandidates: apiKeyPool,
      })
    : baseStreamTurn;
  const streamTurnWithAdapter = attachGatewayAdapterToStreamTurn(streamTurnWithPool, gatewayAdapter, endpointBase);
  const maxTurns = typeof body.maxTurns === 'number' && Number.isFinite(body.maxTurns)
    ? Math.max(1, Math.min(MAX_COMPARE_TURNS, Math.floor(body.maxTurns)))
    : MAX_COMPARE_TURNS;
  const effectiveStartInstruction = resolveEffectiveSessionStartInstruction({
    options, sessionId: session.sessionId, session, settings,
  });
  const own = botRunContext(options, session.sessionId, effectiveStartInstruction);
  const effectiveDiy = { ...store.getDiyProfile(), defaultExecutionPlane: requestedPlane };

  const [hostCapabilities, scopedSkills, resolvedRules, mentionRes] = await Promise.all([
    probeHostCapabilities(options, effectiveWsRoot),
    resolveWorkspaceSkillsAsync(productStore, effectiveWsRoot, { invalidatePromptCache: false }),
    resolveEnabledProjectRulesAsync(productStore.osmatHome?.rootDir, effectiveWsRoot),
    resolvePromptMentions({
      prompt: effectivePrompt,
      workspaceRoot: effectiveWsRoot,
      hasWorkspace: Boolean(requestedWsPath),
      sessionId: session.sessionId,
      fetchImpl: options.fetchImpl,
    }).catch(() => null),
  ]);
  const agentsMdContent = resolvedRules.content;

  let claimedInitialLeaf = Boolean(existingSharedUser);
  const sessionId = session.sessionId;
  const sessionCreatedAt = session.createdAt;
  const sessionInitialTodos = resolveBranchTodos(priorEntriesSnapshot, priorActiveLeafId, session.todos);
  const resolvedGenerationParams = resolveRunGenerationParams({
    requestParams: parsedGenParams.value,
    hasExplicitRequestParams: parsedGenParams.hasField,
    sessionParams: session.generationParams,
    modelProfiles: settings.modelProfiles,
    activeModelProfileId: settings.activeModelProfileId,
  });

  await Promise.allSettled(
    targetCtrls.map(async ({ runCtrl, modelId: requestedModelId, targetIndex }) => {
      const startedAtMs = Date.now();
      const runSignal = runCtrl.abortController.signal;
      runCtrl.steerClosed = true;
      const entryRemapper = createCompareEntryRemapper({
        sharedUserEntryId,
        compareGroupId,
        requestedModelId,
        priorEntryIds: priorEntriesSnapshot.map((e) => e.id),
      });
      let lastAssistantEntryId: string | undefined;

      const emitTargetEvent = (ev: RunStreamSseEvent) => {
        productStore.pushRunEvent(runCtrl.runId, ev, runCtrl);
        writeTaggedSse(res, {
          ...ev,
          compareGroupId,
          runId: runCtrl.runId,
          modelId: requestedModelId,
          targetIndex,
        });
      };

      const isStillAuthoritative = () =>
        isRunAuthoritativeForSession(productStore, sessionId, runEpoch, runCtrl);

      const remapAndPersistEntries = (
        rawEntries: SessionTreeEntry[],
        isFinal = false,
        finalTelemetry?: { usage?: WireTokenUsage | null; ttftMs?: number | null },
      ): void => {
        if (!isStillAuthoritative()) return;
        const toPersist = entryRemapper.remap(rawEntries);
        let lastAssistantIdx = -1;
        for (let i = 0; i < toPersist.length; i += 1) {
          const stamped = toPersist[i]!;
          if (stamped.kind === 'assistant') {
            lastAssistantEntryId = stamped.id;
            lastAssistantIdx = i;
          }
        }
        if (isFinal && lastAssistantIdx >= 0 && finalTelemetry) {
          const target = toPersist[lastAssistantIdx]!;
          toPersist[lastAssistantIdx] = {
            ...target,
            ...(finalTelemetry.usage ? { usage: finalTelemetry.usage } : {}),
            ...(typeof finalTelemetry.ttftMs === 'number' && finalTelemetry.ttftMs > 0
              ? { ttftMs: finalTelemetry.ttftMs }
              : {}),
          };
        }
        if (toPersist.length === 0) return;
        const hasAssistant = toPersist.some((e) => e.kind === 'assistant');
        let preserveActiveLeaf = true;
        if (hasAssistant && !claimedInitialLeaf && isFinal) {
          const currentSession = productStore.getSession(sessionId);
          if (currentSession?.activeLeafId === sharedUserEntryId) {
            claimedInitialLeaf = true;
            preserveActiveLeaf = false;
          }
        }
        productStore.appendSessionEntriesFast(sessionId, toPersist, undefined, runEpoch, preserveActiveLeaf);
      };

      try {
        const model = await raceWithDetachedAbort(
          resolveModelDescriptor({
            requestedModelId,
            store,
            upstreamBaseUrl: configuredBase,
            upstreamApiKey: apiKey,
            probeLiveMagpie: Boolean(configuredBase),
            gatewayAdapter,
            skipEnvFallback: !allowFallbackMagpie,
            fetchImpl: options.fetchImpl,
          }),
          runSignal,
        );
        const taskProfile = analyzeTaskPrompt(effectivePrompt, requestedPlane === 'phone-direct-api' ? 'android' : 'desktop');
        if (effectiveImages?.length) taskProfile.hasVisualInput = true;
        const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, requestedMode);
        if (isReasoningEffort(requestedEffort) && model.supportedEfforts.includes(requestedEffort)) {
          decision.recommendedEffort = requestedEffort;
        }
        const hostHandlers = createServerHostToolHandlers({
          workspace: effectiveWorkspace,
          desktopBridge,
          sessionId,
          sessionCwds: options.sessionCwds,
          skipAdbProbe: options.skipAdbProbe,
          adbBinPath: options.adbBinPath,
          adbRunner: options.adbRunner,
          signal: runSignal,
          fetchImpl: options.fetchImpl,
        });
        const priorCount = priorEntriesSnapshot.length;
        const loopRes = await runAdaptiveAgentLoop({
          prompt: effectivePrompt,
          images: effectiveImages,
          sessionId,
          runId: runCtrl.runId,
          model,
          decision,
          diy: effectiveDiy,
          strengthProfile,
          ...(resolvedGenerationParams ? { generationParams: resolvedGenerationParams } : {}),
          tieredTools: false,
          contextPolicy: parseContextPolicy(body.contextPolicy),
          permissionPolicy: 'strict',
          allowedToolNames: READONLY_SUBAGENT_TOOLS,
          ...(priorActiveLeafId !== undefined ? { activeLeafId: priorActiveLeafId } : {}),
          streamTurn: streamTurnWithAdapter,
          workspace: effectiveWorkspace,
          hookRunner: createServerHookRunner({ osmatHomeDir: productStore.osmatHome?.rootDir, workspaceRoot: effectiveWsRoot }),
          endpointBase,
          apiKey,
          maxTurns,
          priorEntries: priorEntriesSnapshot,
          initialTodos: sessionInitialTodos,
          conversationDate: conversationDate(sessionCreatedAt),
          promptCache: new SessionPromptCache(),
          memoryStore: own.memoryStore,
          skillsRegistry: scopedSkills.registry,
          startInstruction: own.startInstruction,
          ...(mentionRes?.contextBlock ? { coordinationContext: mentionRes.contextBlock } : {}),
          agentsMdContent,
          hostCapabilities,
          hostHandlers,
          signal: runSignal,
          onEntry: (entry) => {
            remapAndPersistEntries([entry], false);
          },
          onLoopEvent: emitTargetEvent,
        });

        const normalizedUsage = normalizeUsageOrNull(loopRes.totalUsage);
        const targetTtftMs = loopRes.ttftMs > 0 ? loopRes.ttftMs : null;
        const deltaEntries = loopRes.entries.length > priorCount
          ? loopRes.entries.slice(priorCount)
          : loopRes.entries;
        remapAndPersistEntries(deltaEntries, true, {
          usage: normalizedUsage,
          ttftMs: targetTtftMs,
        });

        const aborted = runSignal.aborted;
        const errCode = !loopRes.ok && !aborted
          ? classifyRunError({ message: loopRes.errorMessage || 'Model run failed.' })
          : undefined;
        if (!loopRes.ok && !aborted && !lastAssistantEntryId && isStillAuthoritative()) {
          const errEntryId = `${runCtrl.runId}_err`;
          lastAssistantEntryId = errEntryId;
          productStore.appendSessionEntriesFast(
            sessionId,
            [{
              id: errEntryId,
              parentId: sharedUserEntryId,
              compareGroupId,
              timestamp: new Date().toISOString(),
              kind: 'assistant',
              harnessMode: decision.resolvedMode,
              modelId: model.id || requestedModelId,
              content: loopRes.errorMessage || 'Model run failed.',
              isError: true,
              errorCode: errCode,
            }],
            undefined,
            runEpoch,
            true,
          );
        }

        writeTaggedSse(res, {
          type: 'compare_target_done',
          sessionId,
          compareGroupId,
          runId: runCtrl.runId,
          modelId: requestedModelId,
          resolvedModel: loopRes.resolvedModel || requestedModelId,
          targetIndex,
          entryId: lastAssistantEntryId ?? null,
          ok: loopRes.ok && !aborted,
          aborted,
          ...(errCode ? { errorCode: errCode } : {}),
          ...(loopRes.errorMessage ? { errorMessage: loopRes.errorMessage } : {}),
          durationMs: Date.now() - startedAtMs,
          ttftMs: targetTtftMs,
          usage: normalizedUsage,
        });
      } catch (err) {
        const aborted = runSignal.aborted || err instanceof PreLoopAbortError;
        const errMsg = aborted
          ? PRE_LOOP_ABORT_MESSAGE
          : (err instanceof Error ? err.message : String(err));
        const errCode = aborted ? undefined : classifyRunError({ message: errMsg });
        emitTargetEvent({
          type: 'run_error',
          sessionId,
          turn: 0,
          message: errMsg,
          ...(aborted ? { aborted: true } : { code: errCode }),
        });
        if (!aborted && !lastAssistantEntryId && isStillAuthoritative()) {
          const errEntryId = `${runCtrl.runId}_err`;
          lastAssistantEntryId = errEntryId;
          productStore.appendSessionEntriesFast(
            sessionId,
            [{
              id: errEntryId,
              parentId: sharedUserEntryId,
              compareGroupId,
              timestamp: new Date().toISOString(),
              kind: 'assistant',
              harnessMode: resolvedFallbackMode,
              modelId: requestedModelId,
              content: errMsg,
              isError: true,
              errorCode: errCode,
            }],
            undefined,
            runEpoch,
            true,
          );
        }
        writeTaggedSse(res, {
          type: 'compare_target_done',
          sessionId,
          compareGroupId,
          runId: runCtrl.runId,
          modelId: requestedModelId,
          targetIndex,
          entryId: lastAssistantEntryId ?? null,
          ok: false,
          aborted,
          ...(errCode ? { errorCode: errCode } : {}),
          errorMessage: errMsg,
          durationMs: Date.now() - startedAtMs,
          ttftMs: null,
          usage: null,
        });
      } finally {
        productStore.finishRun(runCtrl.runId, runCtrl);
      }
    }),
  );

  writeTaggedSse(res, {
    type: 'compare_done',
    sessionId,
    compareGroupId,
    userEntryId: sharedUserEntryId,
  });
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
  return true;
}
