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
  buildWorkspacePathToIdMap,
  canonicalWorkspacePathKey,
  inferProviderFromBinding,
  isRemoteWorkspaceId,
  mergeDedupedRemoteSessions,
  mergeDiscoveryCandidates,
  mergeModelCatalogs,
  normalizeModelsPayload,
  normalizePathSlashes,
  resolvePreferredWorkspacePath,
  unwrapDaemonResult,
} from './local-runner-merge.js';
import type { ProductStore } from './product-store.js';

export { isRemoteWorkspaceId };

export const LOCAL_UNBOUND_RUNNER_ID = 'local-osmat-runner';

export interface LocalRunnerDirectOptions {
  runnerSidecar: AgentHubRunnerSidecarManager;
  productStore: ProductStore;
  fetchImpl?: typeof fetch;
}

export interface LocalDirectHttpResult {
  handled: boolean;
  status: number;
  body: Record<string, unknown>;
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

  constructor(options: LocalRunnerDirectOptions) {
    this.runnerSidecar = options.runnerSidecar;
    this.productStore = options.productStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private rememberCloudWorkspaceLabels(labels?: Record<string, string> | null): void {
    if (labels) {
      for (const [wsId, labelPath] of Object.entries(labels)) {
        if (!isRemoteWorkspaceId(wsId)) continue;
        const cleanId = wsId.trim();
        if (typeof labelPath === 'string') {
          const key = canonicalWorkspacePathKey(labelPath);
          if (key) this.cachedPathToWsId.set(key, cleanId);
        }
      }
    }
  }

  private async getVerifiedLocalRunnerStatus(): Promise<(DesktopRunnerStatus & { hostGeneration: string }) | null> {
    const status = await this.runnerSidecar.getStatus(false);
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
        ['control_status', 'browser', 'desktop_act', 'desktop_inspect'].includes(name)) : [],
    };
  }

  private async fetchCsrfToken(port: number, localWebToken: string | null, force = false): Promise<string | null> {
    if (!force && this.cachedCsrf && this.cachedCsrf.port === port && Date.now() - this.cachedCsrf.at < 30_000) {
      return this.cachedCsrf.token;
    }
    try {
      const headers: Record<string, string> = { Accept: 'text/html' };
      if (localWebToken) headers.Authorization = `Bearer ${localWebToken}`;
      const resp = await this.fetchImpl(`http://127.0.0.1:${port}/`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(2_500),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }
      const hdrToken = resp.headers.get('x-agenthub-csrf')?.trim();
      if (hdrToken && /^[a-fA-F0-9_-]{16,128}$/.test(hdrToken)) {
        this.cachedCsrf = { port, token: hdrToken, at: Date.now() };
        return hdrToken;
      }
      const html = await resp.text();
      let token = '';
      const layoutMatch = /<script[^>]*id=["']app-layout-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
      if (layoutMatch?.[1]) {
        try {
          const parsed = JSON.parse(layoutMatch[1]) as { csrfToken?: unknown };
          if (typeof parsed?.csrfToken === 'string' && parsed.csrfToken.trim()) {
            token = parsed.csrfToken.trim();
          }
        } catch {
          /* fall through to regex */
        }
      }
      if (!token) {
        const match =
          /["']?csrfToken["']?\s*[:=]\s*["']([^"']+)["']|name=["']csrf-token["']\s+content=["']([^"']+)["']/i.exec(html);
        token = (match?.[1] ?? match?.[2] ?? '').trim();
      }
      if (token) {
        this.cachedCsrf = { port, token, at: Date.now() };
        return token;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async requestLocalApi(
    port: number,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = 3_000,
  ): Promise<{ ok: boolean; status: number; json: unknown | null }> {
    const candidateTokens = this.runnerSidecar.getCandidateLocalWebTokens();
    const attempts = candidateTokens.length > 0 ? candidateTokens : [null];
    for (let i = 0; i < attempts.length; i += 1) {
      const tok = attempts[i] ?? null;
      const runAttempt = async (forceCsrf: boolean): Promise<Response | null> => {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (tok) headers.Authorization = `Bearer ${tok}`;
        if (method === 'POST') {
          headers['Content-Type'] = 'application/json';
          headers.Origin = `http://127.0.0.1:${port}`;
          const csrf = await this.fetchCsrfToken(port, tok, forceCsrf);
          if (csrf) headers['X-AgentHub-Csrf'] = csrf;
        }
        try {
          return await this.fetchImpl(`http://127.0.0.1:${port}${path}`, {
            method,
            headers,
            ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          return null;
        }
      };

      let resp = await runAttempt(false);
      if (resp && method === 'POST' && resp.status === 403) {
        await resp.body?.cancel().catch(() => undefined);
        resp = await runAttempt(true);
      }
      if (!resp) return { ok: false, status: 0, json: null };
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => undefined);
        return { ok: false, status: resp.status, json: null };
      }
      if ((resp.status === 401 || resp.status === 403) && i < attempts.length - 1) {
        await resp.body?.cancel().catch(() => undefined);
        continue;
      }
      const text = await resp.text().catch(() => '');
      let parsed: unknown = null;
      try {
        parsed = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        parsed = null;
      }
      return { ok: resp.ok, status: resp.status, json: parsed };
    }
    return { ok: false, status: 0, json: null };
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

  private async fetchLocalSnapshotLight(): Promise<LocalRunnerLightSnapshot | null> {
    const cached = this.getFreshCachedLight(Date.now());
    if (cached) return cached;
    if (this.inFlightLightSnap) return this.inFlightLightSnap;
    const gen = this.snapGeneration;
    const run = (async (): Promise<LocalRunnerLightSnapshot | null> => {
      const status = await this.getVerifiedLocalRunnerStatus();
      if (!status) return null;
      const snapRes = await this.requestLocalApi(status.port, 'GET', '/api/snapshot', undefined, 4_000);
      if (!snapRes.ok) return null;
      const snapObj = unwrapDaemonResult(snapRes.json) ?? {};
      const sessions = Array.isArray(snapObj.sessions)
        ? snapObj.sessions.map((s) => asObj(s)).filter((s): s is Record<string, unknown> => Boolean(s))
        : [];
      const snap: LocalRunnerLightSnapshot = {
        runnerId: status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID,
        deviceName: status.deviceName?.trim() || '本机 osmat-runner',
        hostGeneration: status.hostGeneration,
        port: status.port,
        sessions,
        pendingApprovals: Array.isArray(snapObj.pending_approvals) ? snapObj.pending_approvals : [],
        pendingQuestions: Array.isArray(snapObj.pending_questions) ? snapObj.pending_questions : [],
        cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
      };
      if (gen === this.snapGeneration) this.cachedLightSnap = { at: Date.now(), snap };
      return snap;
    })().finally(() => { if (this.inFlightLightSnap === run) this.inFlightLightSnap = null; });
    this.inFlightLightSnap = run;
    return run;
  }

  public async fetchLiveSnapshot(): Promise<LocalRunnerLiveSnapshot | null> {
    const now = Date.now();
    if (this.cachedLiveSnap && now - this.cachedLiveSnap.at < 2_000) {
      return this.cachedLiveSnap.snap;
    }
    if (this.inFlightLiveSnap) {
      return this.inFlightLiveSnap;
    }
    const gen = this.snapGeneration;
    const run = this.fetchLiveSnapshotUncached().then((snap) => {
      if (snap && gen === this.snapGeneration) this.cachedLiveSnap = { at: Date.now(), snap };
      return snap;
    }).finally(() => {
      if (this.inFlightLiveSnap === run) this.inFlightLiveSnap = null;
    });
    this.inFlightLiveSnap = run;
    return run;
  }

  private async fetchLiveSnapshotUncached(): Promise<LocalRunnerLiveSnapshot | null> {
    const status = await this.getVerifiedLocalRunnerStatus();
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
    const rawWorkspaces = Array.isArray(statusObj.workspaces)
      ? statusObj.workspaces.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : [];
    const workspaceLabels: Record<string, string> = {};
    for (const ws of rawWorkspaces) {
      workspaceLabels[ws] = normalizePathSlashes(ws);
    }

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
      workspaces: rawWorkspaces,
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
  ): Promise<LocalDirectHttpResult> {
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    if (runnerId.trim() !== localId) return { handled: false, status: 404, body: {} };

    const cmdPayload: Record<string, unknown> = { ...payload };
    if (typeof cmdPayload.host_generation !== 'string' || !cmdPayload.host_generation.trim()) {
      cmdPayload.host_generation = status.hostGeneration;
    }

    const res = await this.requestLocalApi(status.port, 'POST', '/api/execute', cmdPayload, 30_000);
    const envelope = asObj(res.json);
    if (envelope?.type === 'error') {
      const errObj = asObj(envelope.result);
      const code = typeof errObj?.code === 'string' ? errObj.code : 'local_runner_error';
      return {
        handled: true,
        status: code === 'stale_host_generation' ? 409 : 400,
        body: { ok: false, local_direct: true, error: code, message: code },
      };
    }
    const receipt = unwrapDaemonResult(res.json);
    if (!res.ok || !receipt || typeof receipt.status !== 'string') {
      if (res.status >= 400 && res.status < 500) {
        return { handled: true, status: res.status, body: { ok: false, local_direct: true, error: 'local_runner_rejected' } };
      }
      return {
        handled: true, status: 502,
        body: { ok: false, local_direct: true, error: 'command_outcome_unknown', message: '工作站回执未收到，正在核对会话' },
      };
    }
    if (receipt.status === 'accepted') {
      this.snapGeneration += 1;
      this.cachedLightSnap = null;
      this.cachedLiveSnap = null;
      return {
        handled: true,
        status: 200,
        body: {
          ok: true,
          local_direct: true,
          runner_id: localId,
          hub_session_id: typeof receipt.hub_session_id === 'string' ? receipt.hub_session_id : cmdPayload.hub_session_id,
          receipt,
        },
      };
    }
    const code = typeof receipt.code === 'string' ? receipt.code : 'command_rejected';
    return {
      handled: true,
      status: code === 'stale_host_generation' ? 409 : 400,
      body: {
        ok: false,
        local_direct: true,
        error: code,
        message: code,
        receipt,
      },
    };
  }

  public async enrichRemoteSessionsResponse(
    cloudStatus: number,
    cloudBody: Record<string, unknown>,
    localOnly: boolean | 'live' = false,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
    const baseRunners = cloudOk && Array.isArray(cloudBody.runners)
      ? (cloudBody.runners as Array<Record<string, unknown>>).map((r) => ({ ...r }))
      : [];
    // A takeover needs bindings, pending requests and discovery from the same uncached read.
    const fresh = localOnly === 'live' ? await this.fetchLiveSnapshotUncached() : undefined;
    if (fresh === null) return { status: cloudStatus, body: cloudBody };
    const live = fresh ?? await (localOnly || baseRunners.length ? this.fetchLocalSnapshotLight() : this.fetchLiveSnapshot());
    if (!live) return { status: cloudStatus, body: cloudBody };
    const catalog = fresh ?? this.cachedLiveSnap?.snap;
    const local = catalog?.runnerId === live.runnerId && catalog.hostGeneration === live.hostGeneration ? catalog : undefined;
    const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
      ? (cloudBody.sessions as Array<Record<string, unknown>>).map(session => ({
          ...session, gateway_history: session.runner_id === live.runnerId,
        }))
      : [];

    const existingRunnerIdx = baseRunners.findIndex((r) => String(r.runner_id ?? r.id ?? '') === live.runnerId);
    let pathToWsId: Map<string, string> = new Map(this.cachedPathToWsId);
    if (existingRunnerIdx >= 0) {
      const prev = baseRunners[existingRunnerIdx]!;
      const prevHello = asObj(prev.hello);
      const prevLabels = asObj(prevHello?.workspace_labels) as Record<string, string> | null;
      this.rememberCloudWorkspaceLabels(prevLabels);
      pathToWsId = new Map([...this.cachedPathToWsId, ...buildWorkspacePathToIdMap(prevLabels)]);
      baseRunners[existingRunnerIdx] = {
        ...prev,
        online: true,
        local_direct: true,
        host_generation: live.hostGeneration,
        device_name: prev.device_name ?? live.deviceName,
        ...(local ? { codex_turn_steer: local.codexTurnSteer } : {}),
        hello: {
          ...prevHello, host_generation: live.hostGeneration,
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
        remote_fs: true,
        connect_initial_prompt: true,
        universal_preview: true,
        codex_session_control: true,
        codex_turn_steer: local?.codexTurnSteer,
        session_release: true,
        attach_running: true,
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

    // Sidebar deduplication can hide a busy binding behind an idle preview of the same thread.
    const sessions = fresh
      ? fresh.sessions.map(binding => ({
          runner_id: fresh.runnerId, online: true, provider: inferProviderFromBinding(binding), binding,
        }))
      : mergeDedupedRemoteSessions(baseSessions, live.runnerId, live.hostGeneration, live.sessions, pathToWsId);

    const cloudCursor = cloudOk && typeof cloudBody.cursor === 'number' ? cloudBody.cursor : 0;
    return {
      status: 200,
      body: {
        ...(cloudOk ? cloudBody : {}),
        ok: true,
        local_direct: true,
        ...(cloudStatus >= 500 && cloudBody.error !== 'AGENTHUB_NOT_CONFIGURED' ? { gateway_unavailable: true } : {}),
        cursor: cloudCursor,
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
    const cloudWorkspaces = Array.isArray(cloudHello.workspaces)
      ? cloudHello.workspaces.filter((w): w is string => typeof w === 'string')
      : [];
    const mergedWorkspaces = cloudWorkspaces.length > 0 ? cloudWorkspaces : live.workspaces;
    const cloudLabels = asObj(cloudHello.workspace_labels) as Record<string, string> | null;
    const mergedLabels = cloudLabels && Object.keys(cloudLabels).length > 0 ? cloudLabels : live.workspaceLabels;
    this.rememberCloudWorkspaceLabels(cloudLabels);
    const pathToWsId = new Map([
      ...this.cachedPathToWsId,
      ...buildWorkspacePathToIdMap(cloudLabels, cloudCandidates),
    ]);
    const osmatCandidates = buildLiveOsmatCandidates(this.productStore);
    // An unavailable discovery is partial. Only an explicit candidates array can clear the sidebar.
    const mergedCandidates = live.candidates || Array.isArray(cloudDiscovery?.candidates)
      ? mergeDiscoveryCandidates(cloudCandidates, live.candidates ?? [], osmatCandidates, pathToWsId)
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
        remote_fs: true,
        connect_initial_prompt: true,
        universal_preview: true,
        codex_session_control: true,
        codex_turn_steer: live.codexTurnSteer,
        session_release: true,
        attach_running: true,
        hello: {
          ...cloudHello,
          host_generation: live.hostGeneration,
          device_name: typeof cloudHello.device_name === 'string' && cloudHello.device_name ? cloudHello.device_name : live.deviceName,
          workspaces: mergedWorkspaces,
          workspace_labels: mergedLabels,
          available_agents: availableAgents,
          ...(mergedModels ? { models: mergedModels } : {}),
          pending_approvals: live.pendingApprovals,
          pending_questions: live.pendingQuestions,
          discovery: {
            ...(cloudDiscovery ?? {}),
            candidates: mergedCandidates,
            has_more: live.discoveryPartial || cloudDiscovery?.has_more === true || cloudDiscovery?.truncated === true,
            codex_goal: live.codexGoal,
          },
        },
      },
    };
  }

  public async fetchLocalEventsFallback(
    runnerId: string,
    afterCursor: number,
    limit = 200,
    hubSessionId?: string,
  ): Promise<LocalDirectHttpResult> {
    if (!(await this.matchesLocalRunnerId(runnerId))) {
      return { handled: false, status: 404, body: {} };
    }
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    const res = await this.requestLocalApi(
      status.port,
      'GET',
      `/api/events?after=${Math.max(0, Math.trunc(afterCursor))}&limit=${Math.max(1, Math.min(500, limit))}`,
      undefined,
      3_000,
    );
    if (!res.ok || !res.json) return { handled: false, status: res.status || 502, body: {} };
    const unwrapped = unwrapDaemonResult(res.json);
    const rawEvents = Array.isArray(unwrapped?.events) ? unwrapped.events : [];
    const localId = status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID;
    const cleanHub = hubSessionId?.trim() || '';
    const mapped = rawEvents.flatMap((raw) => {
      const item = asObj(raw);
      const payload = asObj(item?.payload);
      const event = asObj(payload?.event);
      if (!item || typeof item.cursor !== 'number' || payload?.type !== 'event' || !event) return [];
      const hub = asObj(event.binding)?.hub_session_id || event.hub_session_id;
      if (cleanHub && hub !== cleanHub) return [];
      return [{ cursor: item.cursor, runner_id: localId, payload }];
    });
    const cursor = typeof unwrapped?.cursor === 'number' ? unwrapped.cursor : afterCursor;
    return {
      handled: true,
      status: 200,
      body: { ok: true, local_direct: true, events: mapped, cursor, server_cursor: cursor, has_more: false },
    };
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
    let provider = hintProvider?.trim() || '';
    let matchedBinding: Record<string, unknown> | null = null;
    let liveCursor = 1;

    const cachedSnap = this.getFreshCachedLight(Date.now());
    const light = cachedSnap ?? (fastPreviewOnly && provider && providerSessionId ? (this.inFlightLightSnap ? await this.inFlightLightSnap : null) : await this.fetchLocalSnapshotLight());
    if (light) {
      liveCursor = Math.max(1, light.cursor);
      matchedBinding = light.sessions.find((session) => session.hub_session_id === cleanHub) ?? null;
      if (matchedBinding) {
        if (typeof matchedBinding.provider_session_id === 'string') providerSessionId = matchedBinding.provider_session_id.trim();
        if (!provider) provider = inferProviderFromBinding(matchedBinding);
      }
    }
    if (!providerSessionId) {
      const live = await this.fetchLiveSnapshot();
      if (live) {
        liveCursor = Math.max(1, live.cursor);
        const cand = live.candidates?.find((candidate) => candidate.provider_session_id === cleanHub);
        if (cand) {
          providerSessionId = cleanHub;
          if (!provider && typeof cand.provider === 'string') provider = cand.provider.trim();
        }
      }
    }
    if (!providerSessionId) return { handled: false, status: 404, body: {} };
    const normalizedAgent = (provider || 'antigravity').trim().toLowerCase();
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

  public async fetchLocalSessionDetailFallback(runnerId: string, hubSessionId: string): Promise<LocalDirectHttpResult> {
    if (!(await this.matchesLocalRunnerId(runnerId))) return { handled: false, status: 404, body: {} };
    const light = await this.fetchLocalSnapshotLight();
    if (!light) return { handled: false, status: 503, body: {} };
    const binding = light.sessions.find((s) => String(s.hub_session_id ?? '') === hubSessionId) ?? null;
    if (!binding) return { handled: false, status: 404, body: {} };
    return {
      handled: true, status: 200,
      body: {
        ok: true, local_direct: true, runner_id: light.runnerId, hub_session_id: hubSessionId,
        provider: inferProviderFromBinding(binding), online: true, cursor: light.cursor, binding, commands: [],
      },
    };
  }

  public async authorizeWorkspaceDirect(runnerId: string, workspacePath: string): Promise<LocalDirectHttpResult> {
    const status = await this.getVerifiedLocalRunnerStatus();
    if (!status) return { handled: false, status: 503, body: {} };
    if (runnerId.trim() !== (status.deviceId?.trim() || LOCAL_UNBOUND_RUNNER_ID)) return { handled: false, status: 404, body: {} };
    const res = await this.requestLocalApi(status.port, 'POST', '/api/authorize-workspace', { workspace: workspacePath }, 10_000);
    const envelope = asObj(res.json);
    if (!res.ok || envelope?.type === 'error') {
      const code = typeof asObj(envelope?.result)?.code === 'string' ? String(asObj(envelope?.result)?.code) : 'authorize_workspace_failed';
      return { handled: true, status: res.status >= 400 && res.status < 500 ? res.status : 502, body: { ok: false, local_direct: true, error: code } };
    }
    this.snapGeneration += 1;
    this.cachedLiveSnap = null;
    const rawWs = unwrapDaemonResult(res.json);
    const authorized = typeof rawWs?.workspace === 'string' && rawWs.workspace.trim() ? rawWs.workspace.trim() : workspacePath;
    return { handled: true, status: 200, body: { ok: true, local_direct: true, workspace: authorized } };
  }
}
