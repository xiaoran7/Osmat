/**
 * Osmat v0.4.0 (Milestone M1) HTTP Routes:
 * - `GET  /v1/workspace/files`
 * - `POST /v1/workspace/read`
 * - `POST /v1/workspace/write`
 * - `POST /v1/runs/live` (and `POST /v1/runs` when `body.liveToolLoop === true`)
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WireStreamFn, WorkspaceOperations } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '@osmat/harness';
import {
  MagpieCloudClient,
  classifyModel,
  getDefaultModelCatalog,
  streamWireModelTurn,
} from '@osmat/plugins';
import type { AdbCommandRunner } from './android-apk-inspector.js';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import {
  isFallbackMagpieAllowed,
  resolveFallbackMagpieUrl,
  type GatewayAdapterLifecycleSource,
} from './gateway-adapter-resolver.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { createServerHostToolHandlers } from './production-executors.js';
import { createServerHookRunner } from './hooks-runner.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { discoverMagpieModelsReadOnly, hasSameUrlOrigin, readJsonBody, sendJson } from './routes-v2.js';
import { normalizeCreateRunInput, type OsmatHubStore } from './store.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatM1RouteOptions {
  workspace: WorkspaceOperations;
  desktopBridge?: DesktopNativeBridge;
  magpieLifecycle?: GatewayAdapterLifecycleSource;
  magpieUrl?: string;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  streamTurnOverride?: WireStreamFn;
  fetchImpl?: typeof fetch;
}

export async function handleLiveRunBody(
  res: ServerResponse,
  body: Record<string, unknown>,
  store: OsmatHubStore,
  options: OsmatM1RouteOptions,
): Promise<void> {
  const diy = store.getDiyProfile();
  const builtinCatalog = getDefaultModelCatalog(diy.tierOverrides);
  const input = normalizeCreateRunInput(body, builtinCatalog[0]?.id ?? 'anthropic/claude-opus-4-6');
  if (!input) {
    sendJson(res, 400, { ok: false, error: 'invalid_request', message: 'prompt is required.' });
    return;
  }

  const semanticWithLive = { ...input.semanticPayload, liveToolLoop: true };
  const idem = store.checkRunIdempotency(input.clientId, input.clientRunId, semanticWithLive);
  if (idem.kind === 'conflict') {
    sendJson(res, 409, {
      ok: false,
      error: 'state_conflict',
      code: 'state_conflict',
      message: 'Idempotency conflict: clientRunId already exists with a different SHA-256 payload.',
      runId: idem.record.runId,
      expectedSha256: idem.expectedSha256,
      actualSha256: idem.actualSha256,
    });
    return;
  }
  if (idem.kind === 'replay') {
    sendJson(
      res,
      200,
      {
        ok: true,
        idempotentReplay: true,
        ...idem.record,
        run: idem.record,
        workspaceFiles: await options.workspace.listFiles(),
      },
      { 'X-Osmat-Idempotent-Replay': 'true' },
    );
    return;
  }

  const effectiveDiy = input.executionPlane
    ? { ...diy, defaultExecutionPlane: input.executionPlane }
    : diy;
  const requestedEndpointOverride =
    typeof body.endpointBase === 'string' && body.endpointBase.trim()
      ? body.endpointBase.trim()
      : typeof body.apiBaseUrl === 'string' && body.apiBaseUrl.trim()
        ? body.apiBaseUrl.trim()
        : undefined;
  const rawFallbackMagpieUrl = options.magpieUrl ?? process.env.OSMAT_MAGPIE_URL;
  const allowFallbackMagpie = isFallbackMagpieAllowed(options.magpieLifecycle, rawFallbackMagpieUrl);
  const fallbackMagpieUrl = resolveFallbackMagpieUrl(options.magpieLifecycle, rawFallbackMagpieUrl);
  const storedBase = fallbackMagpieUrl || effectiveDiy.liveApiEndpoint || '';
  const endpointBase = requestedEndpointOverride ?? storedBase;
  const allowStoredLiveKey = !requestedEndpointOverride || hasSameUrlOrigin(endpointBase, storedBase);
  const apiKey =
    typeof body.apiKey === 'string' && body.apiKey.trim()
      ? body.apiKey.replace(/[\r\n]+/g, '').trim()
      : (allowStoredLiveKey ? effectiveDiy.liveApiKey.replace(/[\r\n]+/g, '').trim() : '');

  const controller = new AbortController();
  const isDisconnected = (): boolean =>
    controller.signal.aborted || res.destroyed || res.writableEnded;
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed && !res.writableEnded) controller.abort();
  else res.once('close', onClose);

  try {
    let model = builtinCatalog.find((m) => m.id === input.requestedModelId);
    if (!model && endpointBase) {
      const discovery = await discoverMagpieModelsReadOnly(store, endpointBase, apiKey, options.fetchImpl, {
        skipEnvFallback: !allowFallbackMagpie,
      });
      if (isDisconnected()) return;
      model = discovery.models.find((m) => m.id === input.requestedModelId);
    }
    if (isDisconnected()) return;
    if (!model) {
      model = classifyModel(
        { id: input.requestedModelId },
        effectiveDiy.tierOverrides[input.requestedModelId],
      );
    }

    const baseProfile = analyzeTaskPrompt(input.prompt, input.targetSurface);
    const taskProfile = input.hasVisualInput ? { ...baseProfile, hasVisualInput: true } : baseProfile;
    const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, input.harnessMode);

    const priorEntries =
      body.continueSession === true
        ? store
            .listRuns()
            .filter((r) => r.sessionId === input.sessionId)
            .flatMap((r) => r.entries)
        : undefined;

    const runId = store.createRunId();
    const createdAt = new Date().toISOString();
    const maxTurns =
      typeof body.maxTurns === 'number' && Number.isFinite(body.maxTurns)
        ? Math.max(1, Math.min(20, Math.floor(body.maxTurns)))
        : undefined;

    const hostHandlers =
      'listFilePaths' in options.workspace
        ? createServerHostToolHandlers({
            workspace: options.workspace as NodeWorkspaceOperations,
            desktopBridge: options.desktopBridge,
            sessionId: input.sessionId,
            skipAdbProbe: options.skipAdbProbe,
            adbBinPath: options.adbBinPath,
            adbRunner: options.adbRunner,
            fetchImpl: options.fetchImpl,
          })
        : undefined;

    let loopRes: Awaited<ReturnType<typeof runAdaptiveAgentLoop>>;
    try {
      loopRes = await runAdaptiveAgentLoop({
        prompt: input.prompt,
        sessionId: input.sessionId,
        runId,
        model,
        decision,
        diy: effectiveDiy,
        streamTurn: options.streamTurnOverride ?? streamWireModelTurn,
        workspace: options.workspace,
        hostHandlers,
        hookRunner: createServerHookRunner({ workspaceRoot: options.workspace.rootDir }),
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace: options.workspace,
            productionOnly: true,
            signal: cmOpts?.signal ?? controller.signal,
            hostHandlers: cmOpts?.hostHandlers ?? hostHandlers,
            sessionId: cmOpts?.sessionId ?? input.sessionId,
          }),
        endpointBase,
        apiKey,
        maxTurns,
        priorEntries,
        signal: controller.signal,
        onEntry: (entry) => store.publishEvent('run.entry', { runId, sessionId: input.sessionId, entry }),
        onStreamDelta: (delta) =>
          store.publishTransientEvent('run.delta', { runId, sessionId: input.sessionId, ...delta }),
      });
    } catch (err) {
      if (isDisconnected()) return;
      throw err;
    }

    if (isDisconnected()) return;

    let liveRouteProvider = loopRes.resolvedProvider || model.provider;
    let liveRouteModel = loopRes.resolvedModel || model.id;
    let liveRouteHops: Array<{ candidate: string; status: 'selected'; latencyMs: number }> = [];
    const activeMagpieConnection =
      loopRes.usedLiveWire && endpointBase && options.magpieLifecycle?.isEnabled()
        ? options.magpieLifecycle.getAdapterIfInstalled()?.resolveEffectiveConnection()
        : undefined;
    const shouldProbeMagpieRoute = Boolean(
      activeMagpieConnection?.originBound &&
        activeMagpieConnection.baseUrl &&
        hasSameUrlOrigin(endpointBase, activeMagpieConnection.baseUrl),
    );
    if (shouldProbeMagpieRoute) {
      try {
        const probeClient = new MagpieCloudClient({
          baseUrl: endpointBase,
          apiKey,
          timeoutMs: 1_200,
          maxRetries: 0,
          fetchImpl: createProxyAwareServerFetch(options.fetchImpl),
        });
        const realRoute = await probeClient.getSessionRoute(input.sessionId);
        if (realRoute.provider) liveRouteProvider = realRoute.provider;
        if (realRoute.model) liveRouteModel = realRoute.model;
        if (realRoute.provider || realRoute.account) {
          liveRouteHops = [
            {
              candidate: `${realRoute.provider || liveRouteProvider}${realRoute.account ? `/${realRoute.account}` : ''}`,
              status: 'selected',
              latencyMs: loopRes.ttftMs > 0 ? loopRes.ttftMs : 0,
            },
          ];
        }
      } catch {
        // Non-Magpie OpenAI/Anthropic upstream or unreachable route probe — record honest empty hops + wire model/provider.
      }
    }

    if (isDisconnected()) return;

    const magpieRoute = {
      sessionId: input.sessionId.trim() || 'osmat_sess_default',
      askedModel: model.id,
      resolvedModel: liveRouteModel,
      resolvedProvider: liveRouteProvider,
      hops: liveRouteHops,
      ttftMs: loopRes.ttftMs > 0 ? loopRes.ttftMs : 0,
      cacheAffinityHit: loopRes.totalUsage.cacheReadTokens > 0,
      mountedMcpRelays: [] as string[],
    };

    const stored = store.saveRun({
      runId,
      sessionId: input.sessionId,
      clientId: input.clientId,
      clientRunId: input.clientRunId,
      payloadSha256: idem.payloadSha256,
      status: loopRes.ok ? 'completed' : 'failed',
      createdAt,
      updatedAt: new Date().toISOString(),
      prompt: input.prompt,
      modelId: model.id,
      taskProfile,
      decision,
      magpieRoute,
      entries: loopRes.entries,
    });

    const workspaceFiles = await options.workspace.listFiles('', { includeLineCounts: false });
    if (isDisconnected()) return;

    sendJson(
      res,
      200,
      {
        ...loopRes,
        ...stored,
        ok: loopRes.ok,
        idempotentReplay: false,
        usedLiveApi: loopRes.usedLiveWire,
        usedLiveWire: loopRes.usedLiveWire,
        loop: loopRes,
        result: loopRes,
        liveResult: loopRes,
        run: stored,
        workspaceFiles,
      },
      { 'X-Osmat-Idempotent-Replay': 'false' },
    );
  } finally {
    res.off('close', onClose);
  }
}

export async function handleOsmatM1Route(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options: OsmatM1RouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const { workspace } = options;

  if (req.method === 'GET' && pathname === '/v1/workspace/files') {
    const subPath = reqUrl.searchParams.get('subPath') ?? undefined;
    try {
      const files = await workspace.listFiles(subPath);
      sendJson(res, 200, { ok: true, rootDir: workspace.rootDir, files });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 403, { ok: false, error: 'forbidden_path', message });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/workspace/read') {
    const body = await readJsonBody(req);
    if (typeof body.path !== 'string' || !body.path.trim()) {
      sendJson(res, 400, { ok: false, error: 'invalid_path', message: 'Non-empty path is required.' });
      return true;
    }
    if (body.offsetByte !== undefined && typeof body.offsetByte !== 'number') {
      sendJson(res, 400, { ok: false, error: 'invalid_offset', message: 'offsetByte must be a number.' });
      return true;
    }
    const result = await workspace.readFile({
      path: body.path,
      offsetLine: typeof body.offsetLine === 'number' ? body.offsetLine : undefined,
      offsetByte: body.offsetByte,
      limitLines: typeof body.limitLines === 'number' ? body.limitLines : undefined,
      withHashlines: Boolean(body.withHashlines),
    });
    const status = result.ok ? 200 : result.error?.includes('WorkspaceBoundaryError') ? 403
      : result.error?.startsWith('Invalid offsetByte') ? 400 : 404;
    sendJson(res, status, { ...result, result });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/workspace/write') {
    const body = await readJsonBody(req);
    if (typeof body.path !== 'string' || !body.path.trim() || typeof body.content !== 'string') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_payload',
        message: 'Non-empty path and string content are required.',
      });
      return true;
    }
    const result = await workspace.writeFile({
      path: body.path,
      content: body.content,
      readToken: typeof body.readToken === 'string' ? body.readToken : undefined,
    });
    const status = result.ok ? 200 : result.error?.includes('WorkspaceBoundaryError') ? 403 : 409;
    if (result.ok) {
      store.publishEvent('workspace.file_written', { path: result.path, bytesWritten: result.bytesWritten });
    }
    sendJson(res, status, { ...result, result });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/runs/live') {
    const body = await readJsonBody(req);
    await handleLiveRunBody(res, body, store, options);
    return true;
  }

  return false;
}
