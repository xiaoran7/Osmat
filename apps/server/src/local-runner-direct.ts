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
  buildLiveOsmatCandidates,
  buildWorkspacePathToIdMap,
  inferFallbackConversationAgent,
  inferProviderFromBinding,
  isRemoteWorkspaceId,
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
  readSessionDirect as readLocalSessionDirect,
  requestLocalApiWithTokens,
  systemStatusDirect as readLocalSystemStatusDirect,
} from './local-runner-readback.js';
import {
  createLocalRunnerAccountEpoch,
  type LocalRunnerAccountEpoch,
} from './local-runner-account-epoch.js';
import { reconcilePendingLocalReceipts } from './local-runner-receipt-reconcile.js';
import type { ProductStore } from './product-store.js';
import {
  ABORT_RACE_SIGNAL,
  accountSwitchedEnrichmentResult,
  awaitWithAbort,
  buildEnrichedRemoteSessionsResponse,
  buildEnrichedRunnerHelloResponse,
  buildLocalConversationSnapshotResponse,
  buildLocalLightSnapshot,
  buildLocalRunnerIdentity,
  extractLocalSnapshotPayload,
  getFreshCachedLiveCatalog,
  isCacheableLocalLiveSnapshot,
  loadLocalSessionSnapshot,
  matchesLocalRunnerIdentity,
  parseLocalLiveSnapshot,
  raceWithAbortSignal,
  reconcileLocalLiveCatalogMismatch,
  reconcileLocalSnapshotGenerationMismatch,
  resolveConversationHintFromLight,
  resolveConversationHintFromLive,
  selectFreshCachedLightSnapshot,
  selectFreshCachedSessionSnapshot,
  toLocalLightSnapshot,
  type LocalRunnerLightSnapshot,
  type LocalRunnerLiveSnapshot,
  type LocalRunnerSessionSnapshot,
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
  private epoch: LocalRunnerAccountEpoch = createLocalRunnerAccountEpoch(0);
  private readonly accountAbort = new AbortScope();

  constructor(options: LocalRunnerDirectOptions) {
    this.runnerSidecar = options.runnerSidecar;
    this.productStore = options.productStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private invalidateSnapshotCaches(): void {
    this.epoch.invalidateSnapshots();
  }

  public invalidateAccountCaches(): void {
    this.epoch.invalidateSnapshots();
    this.epoch = createLocalRunnerAccountEpoch(this.epoch.generation + 1);
    this.accountAbort.abortAndReset();
  }

  public invalidateRunnerStatusCache(): void {
    (this.runnerSidecar as { invalidateStatusCache?: () => void }).invalidateStatusCache?.();
    this.epoch.invalidateRunnerStatus();
  }

  public async authorizeWorkspaceDirect(runnerId: string, workspace: string) {
    const epoch = this.epoch;
    const status = await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status || runnerId !== (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID)) {
      return { error: 'runner_offline' };
    }
    const reply = await this.requestLocalApi(status.port, 'POST', '/api/authorize-workspace', { workspace }, 10_000);
    const envelope = asObj(reply.json);
    if (!reply.ok || envelope?.type !== 'workspace' || typeof envelope.result !== 'string' || !envelope.result.trim()) {
      const code = asObj(envelope?.result)?.code;
      return { error: typeof code === 'string' ? code : 'authorize_workspace_failed' };
    }
    if (epoch === this.epoch) epoch.invalidateLiveSnapshot();
    return { workspace: envelope.result };
  }

  private async getVerifiedLocalRunnerStatus(
    forceOverride = false,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): Promise<VerifiedLocalRunnerStatus | null> {
    const force = forceOverride || epoch.runnerStatusCache.forceRefresh;
    epoch.runnerStatusCache.forceRefresh = false;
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
      fetchImpl: this.fetchImpl, candidateTokens: this.runnerSidecar.getCandidateLocalWebTokens(),
      fetchCsrf: this.fetchCsrfToken.bind(this), port, method, path, body, timeoutMs, signal,
    });
  }

  public prefetchLightSnapshot(): void {
    void this.fetchLocalSnapshotLight().catch(() => null);
  }

  private getFreshCachedLight(
    now: number,
    verifiedStatus?: VerifiedLocalRunnerStatus,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): LocalRunnerLightSnapshot | null {
    const expected = verifiedStatus ? buildLocalRunnerIdentity(verifiedStatus) : undefined;
    return selectFreshCachedLightSnapshot(epoch.cachedLightSnap, epoch.cachedLiveSnap, expected, now);
  }

  private async fetchLocalSnapshotLight(
    bypassCache = false,
    verifiedStatus?: VerifiedLocalRunnerStatus,
    signal?: AbortSignal,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): Promise<LocalRunnerLightSnapshot | null> {
    if (signal?.aborted) return null;
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status || signal?.aborted) return null;
    const identity = buildLocalRunnerIdentity(status);
    if (!bypassCache) {
      const cached = this.getFreshCachedLight(Date.now(), status, epoch);
      if (cached) return cached;
      if (epoch.inFlightLightSnap && matchesLocalRunnerIdentity(epoch.inFlightLightSnap.identity, identity)) {
        return epoch.inFlightLightSnap.promise;
      }
      if (epoch.inFlightLightSnap) epoch.snapGeneration += 1;
    }
    const requestSignal = bypassCache ? signal : undefined;
    let cacheGen = epoch.snapGeneration;
    const run = (async (): Promise<LocalRunnerLightSnapshot | null> => {
      const snapRes = await this.requestLocalApi(status.port, 'GET', '/api/snapshot', undefined, 4_000, requestSignal);
      if (!snapRes.ok) return null;
      let payload = extractLocalSnapshotPayload(snapRes.json);
      if (!payload) return null;
      let resolvedStatus = status;
      let allowCache = true;
      if (detectBindingHostGenerationMismatch(status.hostGeneration, payload.sessions)) {
        const isCurrent = epoch === this.epoch && cacheGen === epoch.snapGeneration;
        const beforeInv = epoch.snapGeneration;
        if (isCurrent) this.invalidateRunnerStatusCache();
        const afterInv = epoch.snapGeneration;
        const reconciled = await reconcileLocalSnapshotGenerationMismatch({
          currentStatus: status,
          payload,
          getVerifiedStatus: () => this.getVerifiedLocalRunnerStatus(!isCurrent, epoch),
          fetchSnapshot: (p) => this.requestLocalApi(p, 'GET', '/api/snapshot', undefined, 4_000, requestSignal),
        });
        resolvedStatus = reconciled.status;
        payload = reconciled.payload;
        allowCache = isCurrent && epoch === this.epoch && reconciled.allowCache;
        if (allowCache && cacheGen === beforeInv) cacheGen = afterInv;
      }
      const snap = buildLocalLightSnapshot(resolvedStatus, payload, LOCAL_UNBOUND_RUNNER_ID);
      if (allowCache && epoch === this.epoch && cacheGen === epoch.snapGeneration) {
        epoch.cacheLight(snap);
        epoch.noteLocalCursor(snap.cursor, cacheGen, snap);
      }
      return snap;
    })().finally(() => { if (epoch.inFlightLightSnap?.promise === run) epoch.inFlightLightSnap = null; });
    if (!bypassCache) epoch.inFlightLightSnap = { identity, promise: run };
    return run;
  }

  public async fetchLocalSessionSnapshot(
    verifiedStatus?: VerifiedLocalRunnerStatus,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): Promise<LocalRunnerSessionSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status) return null;
    const identity = buildLocalRunnerIdentity(status);
    const cached = selectFreshCachedSessionSnapshot(epoch.cachedSessionSnap, epoch.cachedLiveSnap, identity, Date.now());
    if (cached) return cached;
    if (epoch.inFlightSessionSnap && matchesLocalRunnerIdentity(epoch.inFlightSessionSnap.identity, identity)) {
      return epoch.inFlightSessionSnap.promise;
    }
    if (epoch.inFlightSessionSnap) epoch.snapGeneration += 1;
    let cacheGen = epoch.snapGeneration;
    const run = loadLocalSessionSnapshot({
      status,
      fetchSessionResponses: current => this.readSessionResponses(current, epoch),
      getVerifiedStatus: (force) => this.getVerifiedLocalRunnerStatus(force, epoch),
      onMismatchBeforeReconcile: () => {
        const isCurrent = epoch === this.epoch && cacheGen === epoch.snapGeneration;
        const beforeInv = epoch.snapGeneration;
        if (isCurrent) this.invalidateRunnerStatusCache();
        return { isCurrent, beforeInv, afterInv: epoch.snapGeneration };
      },
    }).then((loaded) => {
      if (!loaded) return null;
      if (loaded.allowCache && loaded.selfInv && cacheGen === loaded.selfInv.beforeInv) cacheGen = loaded.selfInv.afterInv;
      if (loaded.allowCache && epoch === this.epoch && cacheGen === epoch.snapGeneration) {
        epoch.cacheSession(loaded.snapshot);
        epoch.noteLocalCursor(loaded.snapshot.cursor, cacheGen, loaded.snapshot);
      }
      return loaded.snapshot;
    }).finally(() => { if (epoch.inFlightSessionSnap?.promise === run) epoch.inFlightSessionSnap = null; });
    epoch.inFlightSessionSnap = { identity, promise: run };
    return run;
  }

  private readSessionResponses(status: VerifiedLocalRunnerStatus, epoch?: LocalRunnerAccountEpoch) {
    const identity = buildLocalRunnerIdentity(status);
    const pending = epoch?.sessionRead;
    if (pending && pending.generation === epoch?.snapGeneration && matchesLocalRunnerIdentity(pending.identity, identity)) {
      return pending.promise;
    }
    const { port } = status;
    const promise = Promise.all([
      this.requestLocalApi(port, 'GET', '/api/status', undefined, 2_000),
      this.requestLocalApi(port, 'GET', '/api/snapshot', undefined, 2_500),
    ]).then(([statusRes, snapRes]) => ({ statusRes, snapRes })).finally(() => {
      if (epoch?.sessionRead?.promise === promise) epoch.sessionRead = null;
    });
    if (epoch) epoch.sessionRead = { identity, generation: epoch.snapGeneration, promise };
    return promise;
  }

  private async fetchLiveCatalogResponses(
    status: VerifiedLocalRunnerStatus,
    purpose: 'catalog' | 'takeover',
    epoch: LocalRunnerAccountEpoch,
  ) {
    const { port } = status;
    const [session, discoverRes, modelsRes] = await Promise.all([
      this.readSessionResponses(status, purpose === 'catalog' ? epoch : undefined),
      this.requestLocalApi(port, 'GET', '/api/discover', undefined, 8_000),
      purpose === 'catalog' ? this.requestLocalApi(port, 'GET', '/api/models', undefined, 2_500) : null,
    ]);
    return { ...session, discoverRes, modelsRes };
  }

  public async fetchLiveSnapshot(
    verifiedStatus?: VerifiedLocalRunnerStatus,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status) return null;
    const identity = buildLocalRunnerIdentity(status);
    const cached = getFreshCachedLiveCatalog(epoch.cachedLiveSnap, identity, Date.now());
    if (cached) return cached;
    if (epoch.inFlightLiveSnap && matchesLocalRunnerIdentity(epoch.inFlightLiveSnap.identity, identity)) {
      return epoch.inFlightLiveSnap.promise;
    }
    if (epoch.inFlightLiveSnap) epoch.snapGeneration += 1;
    let cacheGen = epoch.snapGeneration;
    let allowLiveCache = true;
    const run = this.fetchLiveSnapshotUncached('catalog', status, (beforeInv, afterInv, nextAllowLiveCache) => {
      if (cacheGen === beforeInv) cacheGen = afterInv;
      if (nextAllowLiveCache === false) allowLiveCache = false;
    }, cacheGen, epoch).then((snap) => {
      if (snap && allowLiveCache && epoch === this.epoch && cacheGen === epoch.snapGeneration && isCacheableLocalLiveSnapshot(snap)) {
        epoch.cacheLive(snap);
      }
      return snap;
    }).finally(() => {
      if (epoch.inFlightLiveSnap?.promise === run) epoch.inFlightLiveSnap = null;
    });
    epoch.inFlightLiveSnap = { identity, promise: run };
    return run;
  }

  private async fetchLiveSnapshotUncached(
    purpose: 'catalog' | 'takeover',
    verifiedStatus?: VerifiedLocalRunnerStatus,
    onSelfInvalidate?: (beforeInv: number, afterInv: number, allowLiveCache?: boolean) => void,
    expectedCacheGen?: number,
    epoch: LocalRunnerAccountEpoch = this.epoch,
  ): Promise<LocalRunnerLiveSnapshot | null> {
    const status = verifiedStatus ?? await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status) return null;
    let cursorGen = expectedCacheGen ?? epoch.snapGeneration;
    let allowLightCache = true;
    const { statusRes, snapRes, discoverRes, modelsRes } = await this.fetchLiveCatalogResponses(status, purpose, epoch);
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
      const isCurrent = epoch === this.epoch && (expectedCacheGen === undefined || expectedCacheGen === epoch.snapGeneration);
      const beforeInv = epoch.snapGeneration;
      if (isCurrent) this.invalidateRunnerStatusCache();
      const afterInv = epoch.snapGeneration;
      const reconciled = await reconcileLocalLiveCatalogMismatch({
        initialStatus: status,
        parsed: resolved,
        getVerifiedStatus: () => this.getVerifiedLocalRunnerStatus(!isCurrent, epoch),
        fetchCatalog: current => this.fetchLiveCatalogResponses(current, purpose, epoch),
        filterOnPersistentMismatch: purpose !== 'takeover',
        defaultRunnerId: LOCAL_UNBOUND_RUNNER_ID,
      });
      resolved = reconciled.snapshot;
      allowLightCache = isCurrent && epoch === this.epoch && reconciled.allowLightCache;
      const allowLiveCache = isCurrent && epoch === this.epoch && reconciled.allowLiveCache;
      if (allowLightCache && cursorGen === beforeInv) cursorGen = afterInv;
      onSelfInvalidate?.(beforeInv, afterInv, allowLiveCache);
    }
    if (allowLightCache && epoch === this.epoch && cursorGen === epoch.snapGeneration) {
      epoch.cacheLight(toLocalLightSnapshot(resolved));
      epoch.noteLocalCursor(resolved.cursor, cursorGen, resolved);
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
    const epoch = this.epoch;
    const expectedClearEpoch = epoch.receiptBuffer.getClearEpoch();
    const status = await this.getVerifiedLocalRunnerStatus(false, epoch);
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
      (epoch.lastKnownCursor && matchesLocalRunnerIdentity(epoch.lastKnownCursor.identity, identity)
        ? epoch.lastKnownCursor.cursor
        : undefined) ?? this.getFreshCachedLight(Date.now(), status, epoch)?.cursor;
    const res = await this.requestLocalApi(status.port, 'POST', '/api/execute', cmdPayload, 30_000, execSignal);
    const translated = finalizeLocalExecuteResult({
      res, localId, hubSessionId: cmdPayload.hub_session_id, clientCmdId: cmdPayload.client_cmd_id,
      hostGeneration: cmdPayload.host_generation, command: cmdPayload.command, anchorCursor,
      expectedClearEpoch, buffer: epoch.receiptBuffer,
      onInvalidateRunnerStatus: () => { if (epoch === this.epoch) this.invalidateRunnerStatusCache(); },
    });
    if (epoch === this.epoch && !translated.invalidateRunnerStatus && translated.invalidateSnapshots) {
      epoch.invalidateSnapshots();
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
    const epoch = this.epoch;
    const expectedClearEpoch = epoch.receiptBuffer.getClearEpoch();
    const status = await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };
    const cursorGen = epoch.snapGeneration;
    const result = await readLocalSessionDirect({
      requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: epoch.receiptBuffer,
      replyDeltaCache: epoch.replyDeltaCache, port: status.port, runnerId: localId,
      hubSessionId, after, commandId, signal, expectedClearEpoch,
    });
    if (result.status >= 200 && result.status < 300 && epoch === this.epoch) {
      epoch.noteLocalCursor(result.body.cursor, cursorGen, buildLocalRunnerIdentity(status));
      if (result.body.reset === true && cursorGen === epoch.snapGeneration) {
        epoch.invalidateSnapshots();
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
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (cloudStatus === 499) return { status: cloudStatus, body: cloudBody };
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const epoch = this.epoch;
    const isStale = (): boolean => epoch !== this.epoch || Boolean(isCurrent && !isCurrent());
    if (isStale()) return accountSwitchedEnrichmentResult();
    const awaitOrAbort = async <T>(p: Promise<T>): Promise<T> => {
      const res = await raceWithAbortSignal(p, signal);
      if (res === ABORT_RACE_SIGNAL || signal?.aborted) throw ABORT_RACE_SIGNAL;
      return res;
    };
    try {
      const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
      const baseRunners = cloudOk && Array.isArray(cloudBody.runners)
        ? (cloudBody.runners as Array<Record<string, unknown>>).map((r) => ({ ...r }))
        : [];
      // A takeover needs bindings, pending requests and discovery from the same uncached read.
      const fresh = mode === 'live'
        ? await awaitOrAbort(this.fetchLiveSnapshotUncached('takeover', undefined, undefined, undefined, epoch))
        : undefined;
      if (fresh === null) return { status: cloudStatus, body: cloudBody };
      let verifiedStatus: VerifiedLocalRunnerStatus | undefined;
      let hasLocalRunner = false;
      if (!mode && baseRunners.length > 0) {
        const status = await awaitOrAbort(this.getVerifiedLocalRunnerStatus(false, epoch));
        if (!status) return { status: cloudStatus, body: cloudBody };
        verifiedStatus = status;
        const localRunnerId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
        hasLocalRunner = baseRunners.some((r) => String(r.runner_id ?? r.id ?? '') === localRunnerId);
      }
      const richSnap = fresh ?? (
        mode === 'catalog'
          ? await awaitOrAbort(this.fetchLiveSnapshot(verifiedStatus, epoch))
          : (!mode && !hasLocalRunner ? await awaitOrAbort(this.fetchLocalSessionSnapshot(verifiedStatus, epoch)) : undefined)
      );
      if (richSnap === null && mode) return { status: cloudStatus, body: cloudBody };
      const live = richSnap ?? await awaitOrAbort(this.fetchLocalSnapshotLight(false, verifiedStatus, undefined, epoch));
      if (!live) return { status: cloudStatus, body: cloudBody };
      // A normal listing can use the lightweight snapshot even if the richer snapshot timed out.
      if (richSnap === null) {
        const generation = epoch.snapGeneration;
        const current = await awaitOrAbort(this.getVerifiedLocalRunnerStatus(false, epoch));
        if (epoch !== this.epoch || generation !== epoch.snapGeneration || !current || !matchesLocalRunnerIdentity(live, buildLocalRunnerIdentity(current)) ||
            detectBindingHostGenerationMismatch(live.hostGeneration, live.sessions)) {
          return { status: cloudStatus, body: cloudBody };
        }
      }
      const catalog = richSnap ?? getFreshCachedLiveCatalog(epoch.cachedLiveSnap, live);
      const local = matchesLocalRunnerIdentity(catalog, live) ? catalog : undefined;
      if (isStale()) return accountSwitchedEnrichmentResult();
      return buildEnrichedRemoteSessionsResponse({
        cloudStatus, cloudBody, mode, cloudRetryAfterMs,
        baseRunners, live, local, fresh, cachedPathToWsId: epoch.cachedPathToWsId,
      });
    } catch (err) {
      if (err === ABORT_RACE_SIGNAL) return clientAbortedHttpResult(false);
      throw err;
    }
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
    const epoch = this.epoch;
    const isStale = (): boolean => epoch !== this.epoch || Boolean(isCurrent && !isCurrent());
    if (isStale()) return accountSwitchedEnrichmentResult();
    const cleanRunnerId = runnerId.trim();
    const status = cleanRunnerId ? await this.getVerifiedLocalRunnerStatus(false, epoch) : null;
    if (isStale()) return accountSwitchedEnrichmentResult();
    if (!status || (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID) !== cleanRunnerId) {
      return { status: cloudStatus, body: cloudBody };
    }
    const live = await this.fetchLiveSnapshot(status, epoch);
    if (isStale()) return accountSwitchedEnrichmentResult();
    if (!live || live.runnerId.trim() !== cleanRunnerId) return { status: cloudStatus, body: cloudBody };

    return buildEnrichedRunnerHelloResponse({
      cloudStatus, cloudBody, live,
      cachedPathToWsId: epoch.cachedPathToWsId,
      osmatCandidates: buildLiveOsmatCandidates(this.productStore),
      osmatModels, localOnly, cloudRetryAfterMs,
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
    const epoch = this.epoch;
    const expectedClearEpoch = epoch.receiptBuffer.getClearEpoch();
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const status = await this.getVerifiedLocalRunnerStatus(false, epoch);
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const cursorGen = epoch.snapGeneration;
    const result = await fetchLocalEventsPaginated({
      requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: epoch.receiptBuffer,
      port: status.port, localId, afterCursor, limit, hubSessionId, signal, expectedClearEpoch,
      onSnapshotRequired: () => { if (epoch === this.epoch) epoch.invalidateSnapshots(); },
    });
    if (result.handled && epoch === this.epoch) {
      epoch.noteLocalCursor(result.body.cursor, cursorGen, buildLocalRunnerIdentity(status));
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
    const epoch = this.epoch;
    const cleanRunnerId = runnerId.trim();
    const status = cleanRunnerId ? await this.getVerifiedLocalRunnerStatus(false, epoch) : null;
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

    const cachedSnap = this.getFreshCachedLight(Date.now(), status, epoch);
    const canParallelFastPreview = !cachedSnap && fastPreviewOnly && Boolean(provider && providerSessionId);
    let convRes: { ok: boolean; status: number; json: unknown } | null = null;
    let fetchedAgent = '';
    let fetchedSessionId = '';
    let light: LocalRunnerLightSnapshot | null = cachedSnap;
    if (canParallelFastPreview) {
      fetchedAgent = inferFallbackConversationAgent(provider, providerSessionId);
      fetchedSessionId = providerSessionId;
      const [fetchedLight, fetchedConv] = await Promise.all([
        awaitWithAbort(this.fetchLocalSnapshotLight(false, status, undefined, epoch), signal),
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
      light = await awaitWithAbort(this.fetchLocalSnapshotLight(false, status, undefined, epoch), signal);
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
      const live = await awaitWithAbort(this.fetchLiveSnapshot(status, epoch), signal);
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
    const epoch = this.epoch;
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    if (signal?.aborted) return clientAbortedHttpResult(true);
    const light = await this.fetchLocalSnapshotLight(true, undefined, signal, epoch);
    if (signal?.aborted) return clientAbortedHttpResult(true);
    if (!light) return { handled: false, status: 503, body: {} };
    const rawBinding = light.sessions.find((s) => String(s.hub_session_id ?? '') === hubSessionId) ?? null;
    if (!rawBinding) return { handled: false, status: 404, body: {} };
    const localCatalog = matchesLocalRunnerIdentity(epoch.catalogLabels, light) ? epoch.catalogLabels : null;
    const pathToWsId = new Map([
      ...buildWorkspacePathToIdMap(localCatalog?.workspaceLabels),
      ...epoch.cachedPathToWsId,
    ]);
    const binding = normalizeLocalSessionBinding(rawBinding, light.hostGeneration, pathToWsId);
    if (epoch.receiptBuffer.hasPendingIndeterminate(light.runnerId, hubSessionId)) {
      const cursorGen = epoch.snapGeneration;
      const expectedClearEpoch = epoch.receiptBuffer.getClearEpoch();
      await reconcilePendingLocalReceipts({
        requestLocalApi: this.requestLocalApi.bind(this), receiptBuffer: epoch.receiptBuffer,
        port: light.port, runnerId: light.runnerId, hubSessionId, lightCursor: light.cursor,
        signal, expectedClearEpoch,
        onObservedCursor: (cursor) => { if (epoch === this.epoch) epoch.noteLocalCursor(cursor, cursorGen, light); },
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
        commands: epoch.receiptBuffer.listForSession(light.runnerId, hubSessionId),
      },
    };
  }
}
