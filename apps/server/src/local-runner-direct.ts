/**
 * Local-First Direct Client for Desktop `osmat-runner` (`127.0.0.1:<port>`) (`local-runner-direct.ts`).
 * Implements the desktop dual-role execution path:
 *   Osmat Desktop -> Local `osmat-runner` (:4200) -> Local Agent (Codex / Claude / Antigravity / Osmat)
 *   while `osmat-runner`'s durable journal automatically syncs events & bindings up to Cloud.
 * Author: Tanner
 */
import type { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import {
  asObj,
  buildGatewayDegradationMeta,
  buildLiveOsmatCandidates,
  buildLocalSessionEnvelope,
  buildWorkspacePathToIdMap,
  inferFallbackConversationAgent,
  inferProviderFromBinding,
  isRemoteWorkspaceId,
  mergeDedupedRemoteSessions,
  mergeDiscoveryCandidates,
  mergeRunnerWorkspaces,
  normalizeLocalSessionBinding,
  normalizeProviderHint,
} from './local-runner-merge.js';
import { fetchLocalEventsPaginated } from './local-runner-events-pagination.js';
import {
  detectBindingHostGenerationMismatch,
  LOCAL_UNBOUND_RUNNER_ID,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import {
  AbortScope,
  clientAbortedHttpResult,
  fetchLocalCsrfToken,
  finalizeLocalExecuteResult,
  LocalCommandReceiptBuffer,
  readSessionDirect as readLocalSessionDirect,
  requestLocalApiWithTokens,
  systemStatusDirect as readLocalSystemStatusDirect,
} from './local-runner-readback.js';
import { reconcilePendingLocalReceipts } from './local-runner-receipt-reconcile.js';
import { LocalReplyDeltaCache } from './local-runner-reply-assembler.js';
import { buildRunnerHostGenerationMap } from './local-runner-session-dedup.js';
import type { ProductStore } from './product-store.js';
import {
  accountSwitchedEnrichmentResult,
  awaitWithAbort,
  buildEnrichedRunnerHelloResponse,
  buildLocalConversationSnapshotResponse,
  buildLocalLightSnapshot,
  buildLocalRunnerIdentity,
  extractLocalSnapshotPayload,
  getFreshCachedLiveCatalog,
  isCacheableLocalLiveSnapshot,
  matchesLocalRunnerIdentity,
  parseLocalLiveSnapshot,
  reconcileLocalLiveCatalogMismatch,
  reconcileLocalSnapshotGenerationMismatch,
  resolveConversationHintFromLight,
  resolveConversationHintFromLive,
  selectFreshCachedLightSnapshot,
  syncCachedCloudWorkspaceLabels,
  toLocalLightSnapshot,
  upsertLocalRunnerEntry,
  type InFlightSnapshotEntry,
  type LocalRunnerIdentity,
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
  private inFlightLiveSnap: InFlightSnapshotEntry<LocalRunnerLiveSnapshot> | null = null;
  private cachedLightSnap: { at: number; snap: LocalRunnerLightSnapshot } | null = null;
  private snapGeneration = 0;
  private accountGeneration = 0;
  private inFlightLightSnap: InFlightSnapshotEntry<LocalRunnerLightSnapshot> | null = null;
  private forceStatusRefresh = false;
  private lastKnownCursor: { identity: LocalRunnerIdentity; cursor: number } | null = null;
  private readonly receiptBuffer = new LocalCommandReceiptBuffer();
  private readonly replyDeltaCache = new LocalReplyDeltaCache();
  private readonly accountAbort = new AbortScope();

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

  private noteLocalCursor(cursor: unknown, expectedGeneration: number, identity: LocalRunnerIdentity): void {
    if (expectedGeneration !== this.snapGeneration) return;
    if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) {
      this.lastKnownCursor = {
        identity: { runnerId: identity.runnerId, hostGeneration: identity.hostGeneration, port: identity.port },
        cursor,
      };
    }
  }

  public invalidateAccountCaches(): void {
    this.accountGeneration += 1;
    this.invalidateSnapshotCaches();
    this.cachedPathToWsId.clear();
    this.lastKnownCursor = null;
    this.receiptBuffer.clear();
    this.replyDeltaCache.clear();
    this.accountAbort.abortAndReset();
  }

  public invalidateRunnerStatusCache(): void {
    this.forceStatusRefresh = true;
    (this.runnerSidecar as { invalidateStatusCache?: () => void }).invalidateStatusCache?.();
    this.invalidateSnapshotCaches();
    this.lastKnownCursor = null;
    this.receiptBuffer.clear();
    this.replyDeltaCache.clear();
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

  private async getVerifiedLocalRunnerStatus(forceOverride = false): Promise<VerifiedLocalRunnerStatus | null> {
    const force = forceOverride || this.forceStatusRefresh;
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

  private getFreshCachedLight(now: number, verifiedStatus?: VerifiedLocalRunnerStatus): LocalRunnerLightSnapshot | null {
    const expected = verifiedStatus ? buildLocalRunnerIdentity(verifiedStatus) : undefined;
    return selectFreshCachedLightSnapshot(this.cachedLightSnap, this.cachedLiveSnap, expected, now);
  }

  private async fetchLocalSnapshotLight(
    bypassCache = false,
    verifiedStatus?: VerifiedLocalRunnerStatus,
    signal?: AbortSignal,
  ): Promise<LocalRunnerLightSnapshot | null> {
    if (signal?.aborted) return null;
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
    if (!status || signal?.aborted) return null;
    const identity = buildLocalRunnerIdentity(status);
    if (!bypassCache) {
      const cached = this.getFreshCachedLight(Date.now(), status);
      if (cached) return cached;
      if (this.inFlightLightSnap && matchesLocalRunnerIdentity(this.inFlightLightSnap.identity, identity)) {
        return this.inFlightLightSnap.promise;
      }
      if (this.inFlightLightSnap) this.snapGeneration += 1;
    }
    const requestSignal = bypassCache ? signal : undefined;
    let cacheGen = this.snapGeneration;
    const run = (async (): Promise<LocalRunnerLightSnapshot | null> => {
      const snapRes = await this.requestLocalApi(status.port, 'GET', '/api/snapshot', undefined, 4_000, requestSignal);
      if (!snapRes.ok) return null;
      let payload = extractLocalSnapshotPayload(snapRes.json);
      if (!payload) return null;
      let resolvedStatus = status;
      let allowCache = true;
      if (detectBindingHostGenerationMismatch(status.hostGeneration, payload.sessions)) {
        const isCurrent = cacheGen === this.snapGeneration;
        const beforeInv = this.snapGeneration;
        if (isCurrent) this.invalidateRunnerStatusCache();
        const afterInv = this.snapGeneration;
        const reconciled = await reconcileLocalSnapshotGenerationMismatch({
          currentStatus: status,
          payload,
          getVerifiedStatus: () => this.getVerifiedLocalRunnerStatus(!isCurrent),
          fetchSnapshot: (p) => this.requestLocalApi(p, 'GET', '/api/snapshot', undefined, 4_000, requestSignal),
        });
        resolvedStatus = reconciled.status;
        payload = reconciled.payload;
        allowCache = isCurrent && reconciled.allowCache;
        if (allowCache && cacheGen === beforeInv) cacheGen = afterInv;
      }
      const snap = buildLocalLightSnapshot(resolvedStatus, payload, LOCAL_UNBOUND_RUNNER_ID);
      if (allowCache && cacheGen === this.snapGeneration) {
        this.cachedLightSnap = { at: Date.now(), snap };
        this.noteLocalCursor(snap.cursor, cacheGen, snap);
      }
      return snap;
    })().finally(() => { if (this.inFlightLightSnap?.promise === run) this.inFlightLightSnap = null; });
    if (!bypassCache) this.inFlightLightSnap = { identity, promise: run };
    return run;
  }

  private async fetchLiveCatalogResponses(port: number, purpose: 'catalog' | 'takeover') {
    const [statusRes, snapRes, discoverRes, modelsRes] = await Promise.all([
      this.requestLocalApi(port, 'GET', '/api/status', undefined, 2_000),
      this.requestLocalApi(port, 'GET', '/api/snapshot', undefined, 2_500),
      this.requestLocalApi(port, 'GET', '/api/discover', undefined, 8_000),
      purpose === 'catalog' ? this.requestLocalApi(port, 'GET', '/api/models', undefined, 2_500) : null,
    ]);
    return { statusRes, snapRes, discoverRes, modelsRes };
  }

  public async fetchLiveSnapshot(
    verifiedStatus?: VerifiedLocalRunnerStatus,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
    if (!status) return null;
    const identity = buildLocalRunnerIdentity(status);
    const cached = getFreshCachedLiveCatalog(this.cachedLiveSnap, identity, Date.now());
    if (cached) return cached;
    if (this.inFlightLiveSnap && matchesLocalRunnerIdentity(this.inFlightLiveSnap.identity, identity)) {
      return this.inFlightLiveSnap.promise;
    }
    if (this.inFlightLiveSnap) this.snapGeneration += 1;
    let cacheGen = this.snapGeneration;
    let allowLiveCache = true;
    const run = this.fetchLiveSnapshotUncached('catalog', status, (beforeInv, afterInv, nextAllowLiveCache) => {
      if (cacheGen === beforeInv) cacheGen = afterInv;
      if (nextAllowLiveCache === false) allowLiveCache = false;
    }, cacheGen).then((snap) => {
      if (snap && allowLiveCache && cacheGen === this.snapGeneration && isCacheableLocalLiveSnapshot(snap)) {
        this.cachedLiveSnap = { at: Date.now(), snap };
      }
      return snap;
    }).finally(() => {
      if (this.inFlightLiveSnap?.promise === run) this.inFlightLiveSnap = null;
    });
    this.inFlightLiveSnap = { identity, promise: run };
    return run;
  }

  private async fetchLiveSnapshotUncached(
    purpose: 'catalog' | 'takeover',
    verifiedStatus?: VerifiedLocalRunnerStatus,
    onSelfInvalidate?: (beforeInv: number, afterInv: number, allowLiveCache?: boolean) => void,
    expectedCacheGen?: number,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus();
    if (!status) return null;
    let cursorGen = expectedCacheGen ?? this.snapGeneration;
    let allowLightCache = true;
    const { statusRes, snapRes, discoverRes, modelsRes } = await this.fetchLiveCatalogResponses(status.port, purpose);
    if (!snapRes.ok) return null;

    let resolved = parseLocalLiveSnapshot({
      status,
      statusResJson: statusRes.json,
      snapResJson: snapRes.json,
      discoverResOk: discoverRes.ok,
      discoverResJson: discoverRes.json,
      modelsResJson: modelsRes?.json,
      defaultRunnerId: LOCAL_UNBOUND_RUNNER_ID,
    });
    if (!resolved) return null;

    const statusDrifted = resolved.hostGeneration !== status.hostGeneration;
    const bindingMismatch = detectBindingHostGenerationMismatch(resolved.hostGeneration, resolved.sessions);
    if (statusDrifted || bindingMismatch) {
      const isCurrent = expectedCacheGen === undefined || expectedCacheGen === this.snapGeneration;
      const beforeInv = this.snapGeneration;
      if (isCurrent) this.invalidateRunnerStatusCache();
      const afterInv = this.snapGeneration;
      const reconciled = await reconcileLocalLiveCatalogMismatch({
        initialStatus: status,
        parsed: resolved,
        getVerifiedStatus: () => this.getVerifiedLocalRunnerStatus(!isCurrent),
        fetchCatalog: (p) => this.fetchLiveCatalogResponses(p, purpose),
        filterOnPersistentMismatch: purpose !== 'takeover',
        defaultRunnerId: LOCAL_UNBOUND_RUNNER_ID,
      });
      resolved = reconciled.snapshot;
      allowLightCache = isCurrent && reconciled.allowLightCache;
      const allowLiveCache = isCurrent && reconciled.allowLiveCache;
      if (allowLightCache && cursorGen === beforeInv) cursorGen = afterInv;
      onSelfInvalidate?.(beforeInv, afterInv, allowLiveCache);
    }
    if (allowLightCache && cursorGen === this.snapGeneration) {
      this.cachedLightSnap = { at: Date.now(), snap: toLocalLightSnapshot(resolved) };
      this.noteLocalCursor(resolved.cursor, cursorGen, resolved);
    }
    return resolved;
  }

  public async executeCommandDirect(
    runnerId: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    const execSignal = this.accountAbort.combine(signal);
    if (execSignal.aborted) return clientAbortedHttpResult(true);
    const expectedClearEpoch = this.receiptBuffer.getClearEpoch();
    const status = await this.getVerifiedLocalRunnerStatus();
    if (execSignal.aborted) return clientAbortedHttpResult(true);
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };

    const cmdPayload: Record<string, unknown> = { ...payload };
    if (typeof cmdPayload.host_generation !== 'string' || !cmdPayload.host_generation.trim()) {
      cmdPayload.host_generation = status.hostGeneration;
    }

    const identity = buildLocalRunnerIdentity(status);
    const anchorCursor =
      (this.lastKnownCursor && matchesLocalRunnerIdentity(this.lastKnownCursor.identity, identity)
        ? this.lastKnownCursor.cursor
        : undefined) ?? this.getFreshCachedLight(Date.now(), status)?.cursor;
    const res = await this.requestLocalApi(status.port, 'POST', '/api/execute', cmdPayload, 30_000, execSignal);
    const translated = finalizeLocalExecuteResult({
      res, localId, hubSessionId: cmdPayload.hub_session_id, clientCmdId: cmdPayload.client_cmd_id,
      hostGeneration: cmdPayload.host_generation, command: cmdPayload.command, anchorCursor,
      expectedClearEpoch, buffer: this.receiptBuffer,
      onInvalidateRunnerStatus: () => this.invalidateRunnerStatusCache(),
    });
    if (!translated.invalidateRunnerStatus && translated.invalidateSnapshots) {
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
    const expectedClearEpoch = this.receiptBuffer.getClearEpoch();
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };
    const cursorGen = this.snapGeneration;
    const result = await readLocalSessionDirect({
      requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: this.receiptBuffer,
      replyDeltaCache: this.replyDeltaCache, port: status.port, runnerId: localId,
      hubSessionId, after, commandId, signal, expectedClearEpoch,
    });
    if (result.status >= 200 && result.status < 300) {
      this.noteLocalCursor(result.body.cursor, cursorGen, buildLocalRunnerIdentity(status));
      if (result.body.reset === true) {
        const resetCursor =
          typeof result.body.cursor === 'number' && Number.isSafeInteger(result.body.cursor)
            ? result.body.cursor
            : undefined;
        this.replyDeltaCache.clearSession(localId, hubSessionId.trim(), resetCursor);
        this.invalidateSnapshotCaches();
      }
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
    isCurrent?: () => boolean,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (cloudStatus === 499) return { status: cloudStatus, body: cloudBody };
    const startAccountGen = this.accountGeneration;
    const isStale = (): boolean => startAccountGen !== this.accountGeneration || Boolean(isCurrent && !isCurrent());
    if (isStale()) return accountSwitchedEnrichmentResult();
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
    if (liveSnap === null && mode) return { status: cloudStatus, body: cloudBody };
    const live = liveSnap ?? await this.fetchLocalSnapshotLight(false, verifiedStatus);
    if (!live) return { status: cloudStatus, body: cloudBody };
    // A normal listing can use the lightweight snapshot even if the richer catalog timed out.
    if (liveSnap === null) {
      const generation = this.snapGeneration;
      const current = await this.getVerifiedLocalRunnerStatus();
      if (generation !== this.snapGeneration || !current || !matchesLocalRunnerIdentity(live, buildLocalRunnerIdentity(current)) ||
          detectBindingHostGenerationMismatch(live.hostGeneration, live.sessions)) {
        return { status: cloudStatus, body: cloudBody };
      }
    }
    const catalog = liveSnap ?? getFreshCachedLiveCatalog(this.cachedLiveSnap, live);
    const local = matchesLocalRunnerIdentity(catalog, live) ? catalog : undefined;
    const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
      ? (cloudBody.sessions as Array<Record<string, unknown>>).map(session => ({
          ...session, gateway_history: session.runner_id === live.runnerId,
        }))
      : [];

    if (isStale()) return accountSwitchedEnrichmentResult();
    const { prevCloudLabels, prevCloudWorkspaces } = upsertLocalRunnerEntry({ baseRunners, live, local, fresh });
    if (prevCloudWorkspaces !== null) {
      syncCachedCloudWorkspaceLabels(this.cachedPathToWsId, prevCloudWorkspaces, prevCloudLabels);
    }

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
    isCurrent?: () => boolean,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (cloudStatus === 499) return { status: cloudStatus, body: cloudBody };
    const startAccountGen = this.accountGeneration;
    const isStale = (): boolean => startAccountGen !== this.accountGeneration || Boolean(isCurrent && !isCurrent());
    if (isStale()) return accountSwitchedEnrichmentResult();
    const cleanRunnerId = runnerId.trim();
    const status = cleanRunnerId ? await this.getVerifiedLocalRunnerStatus() : null;
    if (isStale()) return accountSwitchedEnrichmentResult();
    if (!status || (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID) !== cleanRunnerId) {
      return { status: cloudStatus, body: cloudBody };
    }
    const live = await this.fetchLiveSnapshot(status);
    if (isStale()) return accountSwitchedEnrichmentResult();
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
    const sanitizedCloudLabels = cloudOk
      ? syncCachedCloudWorkspaceLabels(this.cachedPathToWsId, cloudHello.workspaces, cloudLabels)
      : null;
    const pathToWsId = new Map([
      ...buildWorkspacePathToIdMap(live.workspaceLabels),
      ...this.cachedPathToWsId,
      ...buildWorkspacePathToIdMap(sanitizedCloudLabels, cloudCandidates),
    ]);
    const osmatCandidates = buildLiveOsmatCandidates(this.productStore);
    const localComplete = live.candidates !== null && !live.discoveryPartial;
    // An unavailable discovery is partial. Only an explicit candidates array can clear the sidebar.
    const mergedCandidates = live.candidates || Array.isArray(cloudDiscovery?.candidates)
      ? mergeDiscoveryCandidates(cloudCandidates, live.candidates ?? [], osmatCandidates, pathToWsId, localComplete)
      : undefined;

    return buildEnrichedRunnerHelloResponse({
      cloudStatus,
      cloudBody,
      cloudHello,
      cloudDiscovery,
      live,
      mergedWorkspaces,
      mergedLabels,
      mergedCandidates,
      osmatModels,
      localOnly,
      cloudRetryAfterMs,
    });
  }

  public async fetchLocalEventsFallback(
    runnerId: string,
    afterCursor: number,
    limit = 200,
    hubSessionId?: string,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const expectedClearEpoch = this.receiptBuffer.getClearEpoch();
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const cursorGen = this.snapGeneration;
    const result = await fetchLocalEventsPaginated({
      requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: this.receiptBuffer,
      port: status.port, localId, afterCursor, limit, hubSessionId, signal, expectedClearEpoch,
      onSnapshotRequired: () => this.invalidateSnapshotCaches(),
    });
    if (result.handled) {
      this.noteLocalCursor(result.body.cursor, cursorGen, buildLocalRunnerIdentity(status));
    }
    return result;
  }

  public async fetchLocalConversationSnapshotFallback(
    runnerId: string,
    hubSessionId: string,
    hintProvider?: string,
    hintProviderSessionId?: string,
    fastPreviewOnly = false,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const cleanRunnerId = runnerId.trim();
    const status = cleanRunnerId ? await this.getVerifiedLocalRunnerStatus() : null;
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!status || (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID) !== cleanRunnerId) {
      return { handled: false, status: 404, body: {} };
    }
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const cleanHub = hubSessionId.trim();
    let providerSessionId = hintProviderSessionId?.trim() || '';
    let provider = normalizeProviderHint(hintProvider);
    let matchedBinding: Record<string, unknown> | null = null;
    let liveCursor = 0;

    const cachedSnap = this.getFreshCachedLight(Date.now(), status);
    const canParallelFastPreview = !cachedSnap && fastPreviewOnly && Boolean(provider && providerSessionId);
    let convRes: { ok: boolean; status: number; json: unknown } | null = null;
    let fetchedAgent = '';
    let fetchedSessionId = '';
    let light: LocalRunnerLightSnapshot | null = cachedSnap;
    if (canParallelFastPreview) {
      fetchedAgent = inferFallbackConversationAgent(provider, providerSessionId);
      fetchedSessionId = providerSessionId;
      const [fetchedLight, fetchedConv] = await Promise.all([
        awaitWithAbort(this.fetchLocalSnapshotLight(false, status), signal),
        this.requestLocalApi(
          status.port,
          'GET',
          `/api/conversation?agent=${encodeURIComponent(fetchedAgent)}&session_id=${encodeURIComponent(fetchedSessionId)}`,
          undefined,
          6_000,
          signal,
        ),
      ]);
      if (signal?.aborted) return clientAbortedHttpResult(true);
      light = fetchedLight;
      convRes = fetchedConv;
    } else if (!light) {
      light = await awaitWithAbort(this.fetchLocalSnapshotLight(false, status), signal);
      if (signal?.aborted) return clientAbortedHttpResult(true);
    }
    if (light) {
      const hint = resolveConversationHintFromLight({ light, cleanHub, fastPreviewOnly, provider, providerSessionId });
      if (hint.activeConflict) return { handled: false, status: 409, body: {} };
      matchedBinding = hint.matchedBinding;
      provider = hint.provider;
      providerSessionId = hint.providerSessionId;
      liveCursor = hint.liveCursor;
    }
    if (!providerSessionId || !provider) {
      const live = await awaitWithAbort(this.fetchLiveSnapshot(status), signal);
      if (signal?.aborted) return clientAbortedHttpResult(true);
      if (live) {
        const hint = resolveConversationHintFromLive({ live, cleanHub, provider, providerSessionId });
        provider = hint.provider;
        providerSessionId = hint.providerSessionId;
        liveCursor = hint.liveCursor;
      }
    }
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!providerSessionId) return { handled: false, status: 404, body: {} };
    const normalizedAgent = inferFallbackConversationAgent(provider, providerSessionId);
    if (!convRes || fetchedSessionId !== providerSessionId || fetchedAgent !== normalizedAgent) {
      convRes = await this.requestLocalApi(
        status.port,
        'GET',
        `/api/conversation?agent=${encodeURIComponent(normalizedAgent)}&session_id=${encodeURIComponent(providerSessionId)}`,
        undefined,
        6_000,
        signal,
      );
      if (signal?.aborted) return clientAbortedHttpResult(true);
    }
    if (!convRes.ok || !convRes.json) return { handled: false, status: convRes.status || 502, body: {} };
    const rawResult = asObj(convRes.json)?.result;
    const items = Array.isArray(rawResult) ? rawResult : (Array.isArray(convRes.json) ? convRes.json : []);
    if (items.length === 0) return { handled: false, status: 404, body: {} };
    return buildLocalConversationSnapshotResponse({ localId, cleanHub, matchedBinding, liveCursor, items });
  }

  public async fetchLocalSessionDetailFallback(
    runnerId: string,
    hubSessionId: string,
    signal?: AbortSignal,
  ): Promise<LocalDirectHttpResult> {
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const light = await this.fetchLocalSnapshotLight(true, undefined, signal);
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!light) return { handled: false, status: 503, body: {} };
    const rawBinding = light.sessions.find((s) => String(s.hub_session_id ?? '') === hubSessionId) ?? null;
    if (!rawBinding) return { handled: false, status: 404, body: {} };
    const localCatalog = matchesLocalRunnerIdentity(this.cachedLiveSnap?.snap, light)
      ? this.cachedLiveSnap!.snap
      : undefined;
    const pathToWsId = new Map([
      ...buildWorkspacePathToIdMap(localCatalog?.workspaceLabels),
      ...this.cachedPathToWsId,
    ]);
    const binding = normalizeLocalSessionBinding(rawBinding, light.hostGeneration, pathToWsId);
    if (this.receiptBuffer.hasPendingIndeterminate(light.runnerId, hubSessionId)) {
      const cursorGen = this.snapGeneration;
      const expectedClearEpoch = this.receiptBuffer.getClearEpoch();
      await reconcilePendingLocalReceipts({
        requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: this.receiptBuffer,
        port: light.port, runnerId: light.runnerId, hubSessionId, lightCursor: light.cursor,
        signal, expectedClearEpoch,
        onObservedCursor: (cursor) => this.noteLocalCursor(cursor, cursorGen, light),
      });
      if (signal?.aborted) return clientAbortedHttpResult(true);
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
