/**
 * Local-First Direct Client for Desktop `osmat-runner` (`127.0.0.1:<port>`) (`local-runner-direct.ts`).
 * Implements the desktop dual-role execution path:
 *   Osmat Desktop -> Local `osmat-runner` (:4200) -> Local Agent (Codex / Claude / Antigravity / Osmat)
 *   while `osmat-runner`'s durable journal automatically syncs events & bindings up to Cloud.
 * Author: Tanner
 */
import type { AgentHubRunnerSidecarManager, DesktopRunnerStatus } from './agenthub-runner-sidecar.js';
import {
  asObj,
  buildLiveOsmatCandidates,
  buildLocalDirectDiscovery,
  buildWorkspacePathToIdMap,
  inferFallbackConversationAgent,
  inferProviderFromBinding,
  isRemoteWorkspaceId,
  mergeDedupedRemoteSessions,
  mergeDiscoveryCandidates,
  mergeLocalRunnerHelloCapabilities,
  mergeModelCatalogs,
  mergeRunnerWorkspaces,
  normalizeModelsPayload,
  normalizeProviderHint,
  localWorkspaces,
  projectLocalRunnerCapabilities,
  unwrapDaemonResult,
} from './local-runner-merge.js';
import {
  detectBindingHostGenerationMismatch,
  translateLocalEventsResponse,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import {
  clientAbortedHttpResult,
  fetchLocalCsrfToken,
  finalizeLocalExecuteResult,
  LocalCommandReceiptBuffer,
  readSessionDirect as readLocalSessionDirect,
  requestLocalApiWithTokens,
  systemStatusDirect as readLocalSystemStatusDirect,
} from './local-runner-readback.js';
import type { ProductStore } from './product-store.js';

export { isRemoteWorkspaceId, type LocalDirectHttpResult };

export const LOCAL_UNBOUND_RUNNER_ID = 'local-osmat-runner';

export interface LocalRunnerDirectOptions {
  runnerSidecar: AgentHubRunnerSidecarManager;
  productStore: ProductStore;
  fetchImpl?: typeof fetch;
}

export interface LocalRunnerLiveSnapshot {
  runnerId: string;
  deviceName: string;
  port: number;
  hostGeneration: string;
  remoteEnabled: boolean;
  remoteConnected: boolean;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: Array<Record<string, unknown>>;
  pendingQuestions: Array<Record<string, unknown>>;
  candidates: Array<Record<string, unknown>> | null;
  discoveryPartial: boolean;
  availableAgents: Array<Record<string, unknown>>;
  codexGoal: boolean;
  codexTurnSteer: boolean;
  models: Record<string, unknown> | null;
  cursor: number;
}

interface LocalRunnerLightSnapshot {
  runnerId: string;
  deviceName: string;
  hostGeneration: string;
  port: number;
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: unknown[];
  pendingQuestions: unknown[];
  cursor: number;
}

export class LocalOsmatRunnerDirectClient {
  private readonly runnerSidecar: AgentHubRunnerSidecarManager;
  private readonly productStore: ProductStore;
  private readonly fetchImpl: typeof fetch;
  private cachedCsrf: { port: number; token: string; at: number } | null = null;
  private cachedPathToWsId = new Map<string, string>();
  private cachedLiveSnap: { at: number; snap: LocalRunnerLiveSnapshot } | null = null;
  private inFlightLiveSnap: Promise<LocalRunnerLiveSnapshot | null> | null = null;
  private cachedLightSnap: { at: number; snap: LocalRunnerLightSnapshot } | null = null;
  private snapGeneration = 0;
  private inFlightLightSnap: Promise<LocalRunnerLightSnapshot | null> | null = null;
  private forceStatusRefresh = false;
  private readonly receiptBuffer = new LocalCommandReceiptBuffer();

  constructor(options: LocalRunnerDirectOptions) {
    this.runnerSidecar = options.runnerSidecar;
    this.productStore = options.productStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private invalidateSnapshotCaches(): void {
    this.snapGeneration += 1;
    this.cachedLightSnap = null;
    this.cachedLiveSnap = null;
    this.inFlightLiveSnap = null;
    this.inFlightLightSnap = null;
  }

  public invalidateAccountCaches(): void {
    this.invalidateSnapshotCaches();
    this.cachedPathToWsId.clear();
    this.receiptBuffer.clear();
  }

  public invalidateRunnerStatusCache(): void {
    this.forceStatusRefresh = true;
    (this.runnerSidecar as { invalidateStatusCache?: () => void }).invalidateStatusCache?.();
    this.invalidateSnapshotCaches();
  }

  private rememberCloudWorkspaceLabels(labels?: Record<string, string> | null): void {
    for (const [path, id] of buildWorkspacePathToIdMap(labels)) this.cachedPathToWsId.set(path, id);
  }

  public async authorizeWorkspaceDirect(runnerId: string, workspace: string) {
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status || runnerId !== (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID)) {
      return { error: 'runner_offline' };
    }
    const reply = await this.requestLocalApi(status.port, 'POST', '/api/authorize-workspace', { workspace }, 10_000);
    const envelope = asObj(reply.json);
    if (!reply.ok || envelope?.type !== 'workspace' || typeof envelope.result !== 'string' || !envelope.result.trim()) {
      const code = asObj(envelope?.result)?.code;
      return { error: typeof code === 'string' ? code : 'authorize_workspace_failed' };
    }
    this.snapGeneration++;
    this.cachedLiveSnap = null;
    this.inFlightLiveSnap = null;
    return { workspace: envelope.result };
  }

  private async getVerifiedLocalRunnerStatus(): Promise<(DesktopRunnerStatus & { hostGeneration: string }) | null> {
    const force = this.forceStatusRefresh;
    this.forceStatusRefresh = false;
    const status = await this.runnerSidecar.getStatus(force);
    if (!status.running || !status.hostGeneration || !status.hostGeneration.trim()) {
      return null;
    }
    return { ...status, hostGeneration: status.hostGeneration.trim() };
  }

  public async resolveLocalRunnerId(): Promise<string | null> {
    const st = await this.getVerifiedLocalRunnerStatus();
    if (!st) return null;
    return st.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
  }

  public async matchesLocalRunnerId(runnerId: string): Promise<boolean> {
    const clean = runnerId.trim();
    if (!clean) return false;
    const localId = await this.resolveLocalRunnerId();
    return Boolean(localId && localId === clean);
  }

  public async codexControlStatus(runnerId: string | null, hubSessionId: string | null) {
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { state: 'offline' };
    if (runnerId && runnerId !== (status.deviceId || LOCAL_UNBOUND_RUNNER_ID)) return { state: 'remote' };
    const query = hubSessionId ? '?hub_session_id=' + encodeURIComponent(hubSessionId) : '';
    const reply = await this.requestLocalApi(status.port, 'GET', '/api/codex-control' + query, undefined, 7_000);
    const envelope = asObj(reply.json);
    const report = asObj(envelope?.result);
    if (!reply.ok || envelope?.type !== 'codex_control' || typeof report?.state !== 'string') {
      return { state: 'unavailable' };
    }
    return {
      state: report.state, shared: report.shared === true,
      tools: Array.isArray(report.tools) ? report.tools.filter(name =>
        ['control_status', 'browser', 'browser_upload', 'desktop_act', 'desktop_inspect'].includes(name)) : [],
    };
  }

  private async fetchCsrfToken(
    port: number,
    localWebToken: string | null,
    force = false,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!force && this.cachedCsrf && this.cachedCsrf.port === port && Date.now() - this.cachedCsrf.at < 30_000) {
      return this.cachedCsrf.token;
    }
    const token = await fetchLocalCsrfToken({ fetchImpl: this.fetchImpl, port, localWebToken, signal });
    if (token) this.cachedCsrf = { port, token, at: Date.now() };
    return token;
  }

  private async requestLocalApi(
    port: number,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = 3_000,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number; json: unknown | null }> {
    return requestLocalApiWithTokens({
      fetchImpl: this.fetchImpl,
      candidateTokens: this.runnerSidecar.getCandidateLocalWebTokens(),
      fetchCsrf: this.fetchCsrfToken.bind(this),
      port,
      method,
      path,
      body,
      timeoutMs,
      signal,
    });
  }

  public prefetchLightSnapshot(): void {
    void this.fetchLocalSnapshotLight().catch(() => null);
  }

  private getFreshCachedLight(now: number): LocalRunnerLightSnapshot | null {
    const light = this.cachedLightSnap && now - this.cachedLightSnap.at < 2_000 ? this.cachedLightSnap : null;
    const live = this.cachedLiveSnap && now - this.cachedLiveSnap.at < 2_000 ? this.cachedLiveSnap : null;
    if (light && (!live || light.at >= live.at)) return light.snap;
    if (live) {
      const s = live.snap;
      return {
        runnerId: s.runnerId, deviceName: s.deviceName, hostGeneration: s.hostGeneration,
        port: s.port, sessions: s.sessions, pendingApprovals: s.pendingApprovals,
        pendingQuestions: s.pendingQuestions, cursor: s.cursor,
      };
    }
    return null;
  }

  private async fetchLocalSnapshotLight(
    bypassCache = false,
    verifiedStatus?: DesktopRunnerStatus & { hostGeneration: string },
  ): Promise<LocalRunnerLightSnapshot | null> {
    if (!bypassCache) {
      const cached = this.getFreshCachedLight(Date.now());
      if (cached) return cached;
      if (this.inFlightLightSnap) return this.inFlightLightSnap;
    }
    let cacheGen = this.snapGeneration;
    const run = (async (): Promise<LocalRunnerLightSnapshot | null> => {
      const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
      if (!status) return null;
      const snapRes = await this.requestLocalApi(status.port, 'GET', '/api/snapshot', undefined, 4_000);
      if (!snapRes.ok) return null;
      const snapObj = unwrapDaemonResult(snapRes.json) ?? {};
      if (!Array.isArray(snapObj.sessions)) return null;
      const sessions = snapObj.sessions.map((s) => asObj(s)).filter((s): s is Record<string, unknown> => Boolean(s));
      let resolvedStatus = status;
      if (detectBindingHostGenerationMismatch(status.hostGeneration, sessions)) {
        const beforeInv = this.snapGeneration;
        this.invalidateRunnerStatusCache();
        if (cacheGen === beforeInv) cacheGen = this.snapGeneration;
        const refreshed = await this.getVerifiedLocalRunnerStatus();
        if (refreshed) resolvedStatus = refreshed;
      }
      const snap: LocalRunnerLightSnapshot = {
        runnerId: resolvedStatus.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID,
        deviceName: resolvedStatus.deviceName?.trim() || '本机 osmat-runner',
        hostGeneration: resolvedStatus.hostGeneration,
        port: resolvedStatus.port,
        sessions,
        pendingApprovals: Array.isArray(snapObj.pending_approvals) ? snapObj.pending_approvals : [],
        pendingQuestions: Array.isArray(snapObj.pending_questions) ? snapObj.pending_questions : [],
        cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
      };
      if (cacheGen === this.snapGeneration) this.cachedLightSnap = { at: Date.now(), snap };
      return snap;
    })().finally(() => { if (this.inFlightLightSnap === run) this.inFlightLightSnap = null; });
    if (!bypassCache) this.inFlightLightSnap = run;
    return run;
  }

  public async fetchLiveSnapshot(
    verifiedStatus?: DesktopRunnerStatus & { hostGeneration: string },
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const now = Date.now();
    if (this.cachedLiveSnap && now - this.cachedLiveSnap.at < 2_000) {
      return this.cachedLiveSnap.snap;
    }
    if (this.inFlightLiveSnap) {
      return this.inFlightLiveSnap;
    }
    const gen = this.snapGeneration;
    const run = this.fetchLiveSnapshotUncached(verifiedStatus).then((snap) => {
      if (snap && gen === this.snapGeneration) this.cachedLiveSnap = { at: Date.now(), snap };
      return snap;
    }).finally(() => {
      if (this.inFlightLiveSnap === run) this.inFlightLiveSnap = null;
    });
    this.inFlightLiveSnap = run;
    return run;
  }

  private async fetchLiveSnapshotUncached(
    verifiedStatus?: DesktopRunnerStatus & { hostGeneration: string },
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
    if (!status) return null;
    const port = status.port;
    const [statusRes, snapRes, discoverRes, modelsRes] = await Promise.all([
      this.requestLocalApi(port, 'GET', '/api/status', undefined, 2_000),
      this.requestLocalApi(port, 'GET', '/api/snapshot', undefined, 2_500),
      this.requestLocalApi(port, 'GET', '/api/discover', undefined, 8_000),
      this.requestLocalApi(port, 'GET', '/api/models', undefined, 2_500),
    ]);
    if (!snapRes.ok) return null;

    const statusObj = unwrapDaemonResult(statusRes.json) ?? {};
    const snapObj = unwrapDaemonResult(snapRes.json) ?? {};
    const discoverObj = unwrapDaemonResult(discoverRes.json) ?? {};

    const hostGeneration =
      typeof statusObj.host_generation === 'string' && statusObj.host_generation.trim()
        ? statusObj.host_generation.trim()
        : status.hostGeneration;
    const { workspaces, workspaceLabels } = localWorkspaces(statusObj.workspaces);

    if (!Array.isArray(snapObj.sessions)) return null;
    const rawSessions = snapObj.sessions.map(asObj).filter((s): s is Record<string, unknown> => Boolean(s));
    const pendingApprovals = Array.isArray(snapObj.pending_approvals)
      ? snapObj.pending_approvals.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
      : [];
    const pendingQuestions = Array.isArray(snapObj.pending_questions)
      ? snapObj.pending_questions.map((q) => asObj(q)).filter((q): q is Record<string, unknown> => Boolean(q))
      : [];
    const candidates = discoverRes.ok && Array.isArray(discoverObj.candidates)
      ? discoverObj.candidates.map(asObj).filter((c): c is Record<string, unknown> => Boolean(c))
      : null;
    const availableAgents = Array.isArray(discoverObj.available_agents)
      ? discoverObj.available_agents.map(asObj).filter((agent): agent is Record<string, unknown> => typeof agent?.id === 'string')
      : [];

    const runnerId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const deviceName = status.deviceName?.trim() || '本机 osmat-runner';

    return {
      runnerId,
      deviceName,
      port,
      hostGeneration,
      remoteEnabled: statusObj.remote_enabled === true,
      remoteConnected: statusObj.remote_connected === true,
      workspaces,
      workspaceLabels,
      sessions: rawSessions,
      pendingApprovals,
      pendingQuestions,
      candidates,
      discoveryPartial: candidates === null || discoverObj.has_more === true || discoverObj.truncated === true,
      availableAgents,
      codexGoal: discoverObj.codex_goal === true,
      codexTurnSteer: discoverObj.codex_turn_steer === true,
      models: normalizeModelsPayload(modelsRes.json),
      cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
    };
  }

  public async executeCommandDirect(
    runnerId: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };
    if (signal?.aborted) return clientAbortedHttpResult(true);

    const cmdPayload: Record<string, unknown> = { ...payload };
    if (typeof cmdPayload.host_generation !== 'string' || !cmdPayload.host_generation.trim()) {
      cmdPayload.host_generation = status.hostGeneration;
    }

    const res = await this.requestLocalApi(status.port, 'POST', '/api/execute', cmdPayload, 30_000, signal);
    const translated = finalizeLocalExecuteResult({
      res,
      localId,
      hubSessionId: cmdPayload.hub_session_id,
      clientCmdId: cmdPayload.client_cmd_id,
      buffer: this.receiptBuffer,
    });
    if (translated.invalidateRunnerStatus) {
      this.invalidateRunnerStatusCache();
    } else if (translated.invalidateSnapshots) {
      this.invalidateSnapshotCaches();
    }
    return translated.result;
  }

  public async readSessionDirect(
    runnerId: string,
    hubSessionId: string,
    after: number,
    commandId?: string,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };
    const result = await readLocalSessionDirect({
      requestLocalApi: this.requestLocalApi.bind(this),
      receiptBuffer: this.receiptBuffer,
      port: status.port,
      runnerId: localId,
      hubSessionId,
      after,
      commandId,
      signal,
    });
    if (result.status >= 200 && result.status < 300 && result.body.reset === true) {
      this.invalidateSnapshotCaches();
    }
    return result;
  }

  public async systemStatusDirect(runnerId: string, signal?: AbortSignal): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };
    return readLocalSystemStatusDirect({
      requestLocalApi: this.requestLocalApi.bind(this),
      port: status.port,
      runnerId: localId,
      deviceName: status.deviceName?.trim() || '本机 osmat-runner',
      signal,
    });
  }

  public async enrichRemoteSessionsResponse(
    cloudStatus: number,
    cloudBody: Record<string, unknown>,
    mode: boolean | 'live' | 'catalog' = false,
    cloudRetryAfterMs?: number,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
    const baseRunners = cloudOk && Array.isArray(cloudBody.runners)
      ? (cloudBody.runners as Array<Record<string, unknown>>).map((r) => ({ ...r }))
      : [];
    // A takeover needs bindings, pending requests and discovery from the same uncached read.
    const fresh = mode === 'live' ? await this.fetchLiveSnapshotUncached() : undefined;
    if (fresh === null) return { status: cloudStatus, body: cloudBody };
    let verifiedStatus: (DesktopRunnerStatus & { hostGeneration: string }) | undefined;
    let hasLocalRunner = false;
    if (!mode && baseRunners.length > 0) {
      const status = await this.getVerifiedLocalRunnerStatus();
      if (!status) return { status: cloudStatus, body: cloudBody };
      verifiedStatus = status;
      const localRunnerId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
      hasLocalRunner = baseRunners.some((r) => String(r.runner_id ?? r.id ?? '') === localRunnerId);
    }
    const needsCatalog = mode === 'catalog' || (!mode && !hasLocalRunner);
    const liveSnap = fresh ?? (needsCatalog ? await this.fetchLiveSnapshot(verifiedStatus) : undefined);
    if (liveSnap === null) return { status: cloudStatus, body: cloudBody };
    const live = liveSnap ?? await this.fetchLocalSnapshotLight(false, verifiedStatus);
    if (!live) return { status: cloudStatus, body: cloudBody };
    const cachedCatalog = this.cachedLiveSnap && Date.now() - this.cachedLiveSnap.at < 2_000
      ? this.cachedLiveSnap.snap
      : undefined;
    const catalog = liveSnap ?? cachedCatalog;
    const local = catalog?.runnerId === live.runnerId && catalog.hostGeneration === live.hostGeneration ? catalog : undefined;
    const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
      ? (cloudBody.sessions as Array<Record<string, unknown>>).map(session => ({
          ...session, gateway_history: session.runner_id === live.runnerId,
        }))
      : [];

    const existingRunnerIdx = baseRunners.findIndex((r) => String(r.runner_id ?? r.id ?? '') === live.runnerId);
    const localCaps = projectLocalRunnerCapabilities(local?.codexTurnSteer);
    if (existingRunnerIdx >= 0) {
      const prev = baseRunners[existingRunnerIdx]!;
      const prevHello = asObj(prev.hello);
      const prevLabels = asObj(prevHello?.workspace_labels) as Record<string, string> | null;
      this.rememberCloudWorkspaceLabels(prevLabels);
      const mergedWs = local
        ? mergeRunnerWorkspaces(prevHello?.workspaces, prevLabels, local.workspaces, local.workspaceLabels)
        : null;
      baseRunners[existingRunnerIdx] = {
        ...prev,
        online: true,
        local_direct: true,
        ...localCaps,
        host_generation: live.hostGeneration,
        device_name: prev.device_name ?? live.deviceName,
        hello: {
          ...mergeLocalRunnerHelloCapabilities(prevHello, local?.codexTurnSteer),
          host_generation: live.hostGeneration,
          pending_approvals: live.pendingApprovals,
          pending_questions: live.pendingQuestions,
          ...(mergedWs ? { workspaces: mergedWs.workspaces, workspace_labels: mergedWs.workspaceLabels } : {}),
          ...(local?.availableAgents.length ? { available_agents: local.availableAgents } : {}),
        },
      };
    } else {
      baseRunners.unshift({
        runner_id: live.runnerId,
        online: true,
        local_direct: true,
        host_generation: live.hostGeneration,
        device_name: live.deviceName,
        ...localCaps,
        hello: {
          host_generation: live.hostGeneration,
          device_name: live.deviceName,
          workspaces: local?.workspaces,
          workspace_labels: local?.workspaceLabels,
          available_agents: local?.availableAgents,
          pending_approvals: live.pendingApprovals,
          pending_questions: live.pendingQuestions,
          ...(fresh?.candidates ? { discovery: { candidates: fresh.candidates, has_more: fresh.discoveryPartial } } : {}),
        },
      });
    }

    const pathToWsId = new Map([...buildWorkspacePathToIdMap(local?.workspaceLabels), ...this.cachedPathToWsId]);
    // Sidebar deduplication can hide a busy binding behind an idle preview of the same thread.
    const sessions = fresh
      ? fresh.sessions.map(binding => ({
          runner_id: fresh.runnerId, online: true, provider: inferProviderFromBinding(binding), binding,
        }))
      : mergeDedupedRemoteSessions(baseSessions, live.runnerId, live.hostGeneration, live.sessions, pathToWsId);

    const localOnly = mode === true || mode === 'live';
    const gatewayUnavailable = !localOnly && !cloudOk && cloudBody.error !== 'AGENTHUB_NOT_CONFIGURED';
    const gatewayMessage = typeof cloudBody.message === 'string' && cloudBody.message.trim()
      ? cloudBody.message.trim()
      : undefined;
    const cloudCursor = cloudOk && typeof cloudBody.cursor === 'number' ? cloudBody.cursor : 0;
    return {
      status: 200,
      body: {
        ...(cloudOk ? cloudBody : {}),
        ok: true,
        local_direct: true,
        ...(gatewayUnavailable
          ? {
              gateway_unavailable: true,
              gateway_status: cloudStatus,
              gateway_error: String(cloudBody.error ?? ''),
              ...(gatewayMessage ? { gateway_message: gatewayMessage } : {}),
              gateway_auth_error: cloudStatus === 401 || cloudStatus === 403,
              ...(typeof cloudRetryAfterMs === 'number' && Number.isFinite(cloudRetryAfterMs) && cloudRetryAfterMs >= 0
                ? { gateway_retry_after_ms: Math.round(cloudRetryAfterMs) }
                : {}),
            }
          : { cursor: cloudCursor }),
        runners: baseRunners,
        sessions,
      },
    };
  }

  public async enrichRemoteRunnerHelloResponse(
    runnerId: string,
    cloudStatus: number,
    cloudBody: Record<string, unknown>,
    osmatModels: Array<Record<string, unknown>>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { status: cloudStatus, body: cloudBody };
    }
    const live = await this.fetchLiveSnapshot();
    if (!live) return { status: cloudStatus, body: cloudBody };

    const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
    const cloudHello = cloudOk ? (asObj(cloudBody.hello) ?? {}) : {};
    const cloudDiscovery = asObj(cloudHello.discovery);
    const cloudCandidates = Array.isArray(cloudDiscovery?.candidates)
      ? cloudDiscovery.candidates.map((c) => asObj(c)).filter((c): c is Record<string, unknown> => Boolean(c))
      : [];
    const cloudLabels = asObj(cloudHello.workspace_labels) as Record<string, string> | null;
    const { workspaces: mergedWorkspaces, workspaceLabels: mergedLabels } = mergeRunnerWorkspaces(
      cloudHello.workspaces,
      cloudLabels,
      live.workspaces,
      live.workspaceLabels,
    );
    this.rememberCloudWorkspaceLabels(cloudLabels);
    const pathToWsId = new Map([
      ...buildWorkspacePathToIdMap(live.workspaceLabels),
      ...this.cachedPathToWsId,
      ...buildWorkspacePathToIdMap(cloudLabels, cloudCandidates),
    ]);
    const osmatCandidates = buildLiveOsmatCandidates(this.productStore);
    const localComplete = live.candidates !== null && !live.discoveryPartial;
    // An unavailable discovery is partial. Only an explicit candidates array can clear the sidebar.
    const mergedCandidates = live.candidates || Array.isArray(cloudDiscovery?.candidates)
      ? mergeDiscoveryCandidates(cloudCandidates, live.candidates ?? [], osmatCandidates, pathToWsId, localComplete)
      : undefined;

    const cloudAgents = Array.isArray(cloudHello.available_agents)
      ? cloudHello.available_agents.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
      : [];
    const availableAgents = live.availableAgents.length ? [...live.availableAgents] : cloudAgents;
    if (!availableAgents.some((a) => String(a.id ?? '').toLowerCase() === 'osmat')) {
      availableAgents.push({
        id: 'osmat',
        label: 'Osmat',
        kind: 'plugin',
        available: true,
        launchable: true,
      });
    }

    const mergedModels = mergeModelCatalogs(
      normalizeModelsPayload(cloudHello.models),
      live.models,
      osmatModels,
    );

    return {
      status: 200,
      body: {
        ...(cloudOk ? cloudBody : {}),
        ok: true,
        local_direct: true,
        runner_id: live.runnerId,
        online: true,
        ...projectLocalRunnerCapabilities(live.codexTurnSteer),
        hello: {
          ...mergeLocalRunnerHelloCapabilities(cloudHello, live.codexTurnSteer),
          host_generation: live.hostGeneration,
          device_name: typeof cloudHello.device_name === 'string' && cloudHello.device_name ? cloudHello.device_name : live.deviceName,
          workspaces: mergedWorkspaces,
          workspace_labels: mergedLabels,
          available_agents: availableAgents,
          ...(mergedModels ? { models: mergedModels } : {}),
          pending_approvals: live.pendingApprovals,
          pending_questions: live.pendingQuestions,
          discovery: buildLocalDirectDiscovery(cloudDiscovery, live, mergedCandidates),
        },
      },
    };
  }

  public async fetchLocalEventsFallback(
    runnerId: string,
    afterCursor: number,
    limit = 200,
    hubSessionId?: string,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const clampedLimit = Math.max(1, Math.min(500, limit));
    const res = await this.requestLocalApi(
      status.port,
      'GET',
      `/api/events?after=${Math.max(0, Math.trunc(afterCursor))}&limit=${clampedLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (res.status === 499 || signal?.aborted) return clientAbortedHttpResult(false);
    if (!res.ok || !res.json) return { handled: false, status: res.status || 502, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const translated = translateLocalEventsResponse(res.json, localId, afterCursor, clampedLimit, hubSessionId);
    if (translated.body.snapshot_required === true) {
      this.invalidateSnapshotCaches();
    }
    return translated;
  }

  public async fetchLocalConversationSnapshotFallback(
    runnerId: string,
    hubSessionId: string,
    hintProvider?: string,
    hintProviderSessionId?: string,
    fastPreviewOnly = false,
  ): Promise<LocalDirectHttpResult> {
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const cleanHub = hubSessionId.trim();
    let providerSessionId = hintProviderSessionId?.trim() || '';
    let provider = normalizeProviderHint(hintProvider);
    let matchedBinding: Record<string, unknown> | null = null;
    let liveCursor = 1;

    const cachedSnap = this.getFreshCachedLight(Date.now());
    const light = cachedSnap ?? (fastPreviewOnly && provider && providerSessionId ? (this.inFlightLightSnap ? await this.inFlightLightSnap : null) : await this.fetchLocalSnapshotLight());
    if (light) {
      liveCursor = Math.max(1, light.cursor);
      matchedBinding = light.sessions.find((session) => session.hub_session_id === cleanHub) ?? null;
      if (matchedBinding) {
        if (typeof matchedBinding.provider_session_id === 'string' && matchedBinding.provider_session_id.trim()) {
          providerSessionId = matchedBinding.provider_session_id.trim();
        }
        if (!provider) provider = inferProviderFromBinding(matchedBinding);
      }
    }
    if (!providerSessionId || !provider) {
      const live = await this.fetchLiveSnapshot();
      if (live) {
        liveCursor = Math.max(1, live.cursor);
        const targetId = providerSessionId || cleanHub;
        const cand = live.candidates?.find(
          (candidate) => typeof candidate.provider_session_id === 'string' && candidate.provider_session_id.trim() === targetId,
        );
        if (cand) {
          if (!providerSessionId) providerSessionId = targetId;
          if (!provider) provider = normalizeProviderHint(cand.provider);
        }
      }
    }
    if (!providerSessionId) return { handled: false, status: 404, body: {} };
    const normalizedAgent = inferFallbackConversationAgent(provider, providerSessionId);
    const convRes = await this.requestLocalApi(
      status.port,
      'GET',
      `/api/conversation?agent=${encodeURIComponent(normalizedAgent)}&session_id=${encodeURIComponent(providerSessionId)}`,
      undefined,
      6_000,
    );
    if (!convRes.ok || !convRes.json) return { handled: false, status: convRes.status || 502, body: {} };
    const rawResult = asObj(convRes.json)?.result;
    const items = Array.isArray(rawResult) ? rawResult : (Array.isArray(convRes.json) ? convRes.json : []);
    if (items.length === 0) return { handled: false, status: 404, body: {} };
    const snapshotEnvelope = {
      cursor: liveCursor,
      runner_id: localId,
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: cleanHub,
          ...(matchedBinding ? { binding: matchedBinding } : {}),
          raw: { params: { items } },
        },
      },
    };
    return {
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        events: [snapshotEnvelope],
        cursor: liveCursor,
        server_cursor: liveCursor,
        has_more: false,
      },
    };
  }

  public async fetchLocalSessionDetailFallback(
    runnerId: string,
    hubSessionId: string,
  ): Promise<LocalDirectHttpResult> {
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const light = await this.fetchLocalSnapshotLight(true);
    if (!light) return { handled: false, status: 503, body: {} };
    const binding = light.sessions.find((s) => String(s.hub_session_id ?? '') === hubSessionId) ?? null;
    if (!binding) return { handled: false, status: 404, body: {} };
    return {
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        runner_id: light.runnerId,
        hub_session_id: hubSessionId,
        provider: inferProviderFromBinding(binding),
        online: true,
        cursor: light.cursor,
        binding,
        commands: this.receiptBuffer.listForSession(light.runnerId, hubSessionId),
      },
    };
  }
}
