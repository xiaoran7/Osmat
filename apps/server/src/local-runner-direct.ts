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
  buildGatewayDegradationMeta,
  buildLiveOsmatCandidates,
  buildLocalDirectDiscovery,
  buildLocalSessionEnvelope,
  buildWorkspacePathToIdMap,
  inferFallbackConversationAgent,
  inferProviderFromBinding,
  isRemoteWorkspaceId,
  mergeDedupedRemoteSessions,
  mergeDiscoveryCandidates,
  mergeLocalRunnerHelloCapabilities,
  mergeModelCatalogs,
  mergeRunnerWorkspaces,
  normalizeLocalSessionBinding,
  normalizeModelsPayload,
  normalizeProviderHint,
  normalizeProviderSessionKey,
  projectLocalRunnerCapabilities,
  unwrapDaemonResult,
} from './local-runner-merge.js';
import {
  detectBindingHostGenerationMismatch,
  isLocalBindingTurnActive,
  LOCAL_UNBOUND_RUNNER_ID,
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
import { LocalReplyDeltaCache } from './local-runner-reply-assembler.js';
import { buildRunnerHostGenerationMap } from './local-runner-session-dedup.js';
import type { ProductStore } from './product-store.js';
import {
  getFreshCachedLiveCatalog,
  LOCAL_SNAPSHOT_TTL_MS,
  parseLocalLiveSnapshot,
  selectFreshCachedLightSnapshot,
  upsertLocalRunnerEntry,
  type LocalRunnerLightSnapshot,
  type LocalRunnerLiveSnapshot,
  type VerifiedLocalRunnerStatus,
} from './local-runner-snapshot-helpers.js';

export { isRemoteWorkspaceId, LOCAL_UNBOUND_RUNNER_ID, type LocalDirectHttpResult, type LocalRunnerLiveSnapshot };

export interface LocalRunnerDirectOptions {
  runnerSidecar: AgentHubRunnerSidecarManager;
  productStore: ProductStore;
  fetchImpl?: typeof fetch;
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
  private readonly replyDeltaCache = new LocalReplyDeltaCache();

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
    this.replyDeltaCache.clear();
  }

  public invalidateRunnerStatusCache(): void {
    this.forceStatusRefresh = true;
    (this.runnerSidecar as { invalidateStatusCache?: () => void }).invalidateStatusCache?.();
    this.invalidateSnapshotCaches();
    this.replyDeltaCache.clear();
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

  private async getVerifiedLocalRunnerStatus(): Promise<VerifiedLocalRunnerStatus | null> {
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
    return selectFreshCachedLightSnapshot(this.cachedLightSnap, this.cachedLiveSnap, now);
  }

  private async fetchLocalSnapshotLight(
    bypassCache = false,
    verifiedStatus?: VerifiedLocalRunnerStatus,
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
    verifiedStatus?: VerifiedLocalRunnerStatus,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const now = Date.now();
    if (this.cachedLiveSnap && now - this.cachedLiveSnap.at < LOCAL_SNAPSHOT_TTL_MS) {
      return this.cachedLiveSnap.snap;
    }
    if (this.inFlightLiveSnap) {
      return this.inFlightLiveSnap;
    }
    let cacheGen = this.snapGeneration;
    const run = this.fetchLiveSnapshotUncached('catalog', verifiedStatus, (beforeInv, afterInv) => {
      if (cacheGen === beforeInv) cacheGen = afterInv;
    }).then((snap) => {
      if (snap && cacheGen === this.snapGeneration) this.cachedLiveSnap = { at: Date.now(), snap };
      return snap;
    }).finally(() => {
      if (this.inFlightLiveSnap === run) this.inFlightLiveSnap = null;
    });
    this.inFlightLiveSnap = run;
    return run;
  }

  private async fetchLiveSnapshotUncached(
    purpose: 'catalog' | 'takeover',
    verifiedStatus?: VerifiedLocalRunnerStatus,
    onSelfInvalidate?: (beforeInv: number, afterInv: number) => void,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
    if (!status) return null;
    const port = status.port;
    const [statusRes, snapRes, discoverRes, modelsRes] = await Promise.all([
      this.requestLocalApi(port, 'GET', '/api/status', undefined, 2_000),
      this.requestLocalApi(port, 'GET', '/api/snapshot', undefined, 2_500),
      this.requestLocalApi(port, 'GET', '/api/discover', undefined, 8_000),
      purpose === 'catalog' ? this.requestLocalApi(port, 'GET', '/api/models', undefined, 2_500) : null,
    ]);
    if (!snapRes.ok) return null;

    const parsed = parseLocalLiveSnapshot({
      status,
      statusResJson: statusRes.json,
      snapResJson: snapRes.json,
      discoverResOk: discoverRes.ok,
      discoverResJson: discoverRes.json,
      modelsResJson: modelsRes?.json,
      defaultRunnerId: LOCAL_UNBOUND_RUNNER_ID,
    });
    if (!parsed) return null;

    const statusDrifted = parsed.hostGeneration !== status.hostGeneration;
    const bindingMismatch = detectBindingHostGenerationMismatch(parsed.hostGeneration, parsed.sessions);
    if (statusDrifted || bindingMismatch) {
      const beforeInv = this.snapGeneration;
      this.invalidateRunnerStatusCache();
      onSelfInvalidate?.(beforeInv, this.snapGeneration);
      if (bindingMismatch) {
        const refreshed = await this.getVerifiedLocalRunnerStatus();
        if (refreshed) {
          parsed.hostGeneration = refreshed.hostGeneration;
          parsed.runnerId = refreshed.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
          parsed.deviceName = refreshed.deviceName?.trim() || '本机 osmat-runner';
          parsed.port = refreshed.port;
        }
      }
    }
    return parsed;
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
      hostGeneration: cmdPayload.host_generation,
      command: cmdPayload.command,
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
      replyDeltaCache: this.replyDeltaCache,
      port: status.port,
      runnerId: localId,
      hubSessionId,
      after,
      commandId,
      signal,
    });
    if (result.status >= 200 && result.status < 300 && result.body.reset === true) {
      const resetCursor =
        typeof result.body.cursor === 'number' && Number.isSafeInteger(result.body.cursor)
          ? result.body.cursor
          : undefined;
      this.replyDeltaCache.clearSession(localId, hubSessionId.trim(), resetCursor);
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
    const fresh = mode === 'live' ? await this.fetchLiveSnapshotUncached('takeover') : undefined;
    if (fresh === null) return { status: cloudStatus, body: cloudBody };
    let verifiedStatus: VerifiedLocalRunnerStatus | undefined;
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
    if (liveSnap === null && (mode || !cloudOk)) return { status: cloudStatus, body: cloudBody };
    const live = liveSnap ?? await this.fetchLocalSnapshotLight(false, verifiedStatus);
    if (!live) return { status: cloudStatus, body: cloudBody };
    // A normal listing can use the lightweight snapshot even if the richer catalog timed out.
    if (liveSnap === null) {
      const generation = this.snapGeneration;
      const current = await this.getVerifiedLocalRunnerStatus();
      if (generation !== this.snapGeneration || !current || live.runnerId !== (current.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID) ||
          live.hostGeneration !== current.hostGeneration || live.port !== current.port ||
          detectBindingHostGenerationMismatch(live.hostGeneration, live.sessions)) {
        return { status: cloudStatus, body: cloudBody };
      }
    }
    const catalog = liveSnap ?? getFreshCachedLiveCatalog(this.cachedLiveSnap);
    const local = catalog?.runnerId === live.runnerId && catalog.hostGeneration === live.hostGeneration ? catalog : undefined;
    const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
      ? (cloudBody.sessions as Array<Record<string, unknown>>).map(session => ({
          ...session, gateway_history: session.runner_id === live.runnerId,
        }))
      : [];

    const { prevCloudLabels } = upsertLocalRunnerEntry({ baseRunners, live, local, fresh });
    if (prevCloudLabels) this.rememberCloudWorkspaceLabels(prevCloudLabels);

    const pathToWsId = new Map([...buildWorkspacePathToIdMap(local?.workspaceLabels), ...this.cachedPathToWsId]);
    // Sidebar deduplication can hide a busy binding behind an idle preview of the same thread.
    const runnerHostGenerations = buildRunnerHostGenerationMap(baseRunners);
    const sessions = fresh
      ? fresh.sessions.map((binding) =>
          buildLocalSessionEnvelope(fresh.runnerId, fresh.hostGeneration, binding, pathToWsId),
        )
      : mergeDedupedRemoteSessions(baseSessions, live.runnerId, live.hostGeneration, live.sessions, pathToWsId, runnerHostGenerations);

    const localOnly = mode === true || mode === 'live';
    const gatewayMeta = buildGatewayDegradationMeta(cloudStatus, cloudBody, localOnly, cloudRetryAfterMs);
    const cloudCursor = cloudOk && typeof cloudBody.cursor === 'number' ? cloudBody.cursor : 0;
    const localCursor = Number.isSafeInteger(live.cursor) && live.cursor >= 0 ? live.cursor : 0;
    return {
      status: 200,
      body: {
        ...(cloudOk ? cloudBody : {}),
        ok: true,
        local_direct: true,
        local_cursor: localCursor,
        ...(gatewayMeta ?? { cursor: cloudCursor }),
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
    localOnly = false,
    cloudRetryAfterMs?: number,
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

    const gatewayMeta = buildGatewayDegradationMeta(cloudStatus, cloudBody, localOnly, cloudRetryAfterMs);
    return {
      status: 200,
      body: {
        ...(cloudOk ? cloudBody : {}),
        ok: true,
        local_direct: true,
        ...(gatewayMeta ?? {}),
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
    const unwrapped = unwrapDaemonResult(res.json);
    if (Array.isArray(unwrapped?.events)) {
      this.receiptBuffer.ingestRawEventReceipts(localId, unwrapped.events, hubSessionId);
    }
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
    let liveCursor = 0;

    const cachedSnap = this.getFreshCachedLight(Date.now());
    const canParallelFastPreview = !cachedSnap && fastPreviewOnly && Boolean(provider && providerSessionId);
    let convRes: { ok: boolean; status: number; json: unknown } | null = null;
    let fetchedAgent = '';
    let fetchedSessionId = '';
    let light: LocalRunnerLightSnapshot | null = cachedSnap;
    if (canParallelFastPreview) {
      fetchedAgent = inferFallbackConversationAgent(provider, providerSessionId);
      fetchedSessionId = providerSessionId;
      const [fetchedLight, fetchedConv] = await Promise.all([
        this.fetchLocalSnapshotLight(),
        this.requestLocalApi(
          status.port,
          'GET',
          `/api/conversation?agent=${encodeURIComponent(fetchedAgent)}&session_id=${encodeURIComponent(fetchedSessionId)}`,
          undefined,
          6_000,
        ),
      ]);
      light = fetchedLight;
      convRes = fetchedConv;
    } else if (!light) {
      light = await this.fetchLocalSnapshotLight();
    }
    if (light) {
      liveCursor = light.cursor;
      matchedBinding = light.sessions.find((session) => session.hub_session_id === cleanHub) ?? null;
      if (matchedBinding) {
        if (!fastPreviewOnly && isLocalBindingTurnActive(matchedBinding)) {
          return { handled: false, status: 409, body: {} };
        }
        if (typeof matchedBinding.provider_session_id === 'string' && matchedBinding.provider_session_id.trim()) {
          providerSessionId = matchedBinding.provider_session_id.trim();
        }
        const bindingProvider = normalizeProviderHint(matchedBinding.provider) || normalizeProviderHint(matchedBinding.agent);
        if (bindingProvider) provider = bindingProvider;
        else if (!provider) provider = inferProviderFromBinding(matchedBinding);
      }
    }
    if (!providerSessionId || !provider) {
      const live = await this.fetchLiveSnapshot();
      if (live) {
        liveCursor = live.cursor;
        const targetId = providerSessionId || cleanHub;
        const targetKey = normalizeProviderSessionKey(targetId);
        const cand = live.candidates?.find(
          (candidate) => targetKey && normalizeProviderSessionKey(candidate.provider_session_id) === targetKey,
        );
        if (cand) {
          if (!providerSessionId) {
            providerSessionId = typeof cand.provider_session_id === 'string' && cand.provider_session_id.trim()
              ? cand.provider_session_id.trim()
              : targetId;
          }
          if (!provider) provider = normalizeProviderHint(cand.provider);
        }
      }
    }
    if (!providerSessionId) return { handled: false, status: 404, body: {} };
    const normalizedAgent = inferFallbackConversationAgent(provider, providerSessionId);
    if (!convRes || fetchedSessionId !== providerSessionId || fetchedAgent !== normalizedAgent) {
      convRes = await this.requestLocalApi(
        status.port,
        'GET',
        `/api/conversation?agent=${encodeURIComponent(normalizedAgent)}&session_id=${encodeURIComponent(providerSessionId)}`,
        undefined,
        6_000,
      );
    }
    if (!convRes.ok || !convRes.json) return { handled: false, status: convRes.status || 502, body: {} };
    const rawResult = asObj(convRes.json)?.result;
    const items = Array.isArray(rawResult) ? rawResult : (Array.isArray(convRes.json) ? convRes.json : []);
    if (items.length === 0) return { handled: false, status: 404, body: {} };
    const snapshotCursor = isLocalBindingTurnActive(matchedBinding) ? 0 : liveCursor;
    const snapshotEnvelope = {
      cursor: snapshotCursor,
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
        cursor: snapshotCursor,
        server_cursor: snapshotCursor,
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
    const rawBinding = light.sessions.find((s) => String(s.hub_session_id ?? '') === hubSessionId) ?? null;
    if (!rawBinding) return { handled: false, status: 404, body: {} };
    const binding = normalizeLocalSessionBinding(rawBinding, light.hostGeneration);
    if (this.receiptBuffer.hasPendingIndeterminate(light.runnerId, hubSessionId)) {
      const eventsRes = await this.requestLocalApi(
        light.port,
        'GET',
        '/api/events?after=0&limit=200',
        undefined,
        3_000,
      );
      if (eventsRes.ok && eventsRes.json) {
        const unwrapped = unwrapDaemonResult(eventsRes.json);
        if (Array.isArray(unwrapped?.events)) {
          this.receiptBuffer.ingestRawEventReceipts(light.runnerId, unwrapped.events, hubSessionId);
        }
      }
    }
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
