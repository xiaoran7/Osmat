/**
 * Pure snapshot parsing, cache TTL selection & runner list upsert helpers for
 * `LocalOsmatRunnerDirectClient` (`local-runner-snapshot-helpers.ts`).
 * - Extracted from `local-runner-direct.ts` to keep every file strictly `<= 800` lines.
 * Author: Tanner
 */
import type { DesktopRunnerStatus } from './agenthub-runner-sidecar.js';
import {
  asObj,
  buildGatewayDegradationMeta,
  buildLocalDirectDiscovery,
  buildWorkspacePathToIdMap,
  inferProviderFromBinding,
  localWorkspaces,
  mergeLocalRunnerHelloCapabilities,
  mergeRunnerWorkspaces,
  normalizeProviderHint,
  normalizeProviderSessionKey,
  projectLocalRunnerCapabilities,
  sanitizeCloudWorkspaceLabels,
  unwrapDaemonResult,
} from './local-runner-merge.js';
import { mergeModelCatalogs, normalizeModelsPayload } from './local-runner-models.js';
import {
  detectBindingHostGenerationMismatch,
  isLocalBindingTurnActive,
  LOCAL_UNBOUND_RUNNER_ID,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';

export const LOCAL_SNAPSHOT_TTL_MS = 2_000;

export type VerifiedLocalRunnerStatus = DesktopRunnerStatus & { hostGeneration: string };

export interface LocalRunnerIdentity {
  runnerId: string;
  hostGeneration: string;
  port: number;
}

export interface CachedSnapshotEntry<T> {
  at: number;
  snap: T;
}

export interface InFlightSnapshotEntry<T> {
  identity: LocalRunnerIdentity;
  promise: Promise<T | null>;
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
  codexGoal?: boolean;
  codexTurnSteer?: boolean;
  models: Record<string, unknown> | null;
  cursor: number;
}

export interface LocalRunnerLightSnapshot {
  runnerId: string;
  deviceName: string;
  hostGeneration: string;
  port: number;
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: unknown[];
  pendingQuestions: unknown[];
  cursor: number;
}

export function buildLocalRunnerIdentity(
  status: VerifiedLocalRunnerStatus,
  defaultRunnerId = LOCAL_UNBOUND_RUNNER_ID,
): LocalRunnerIdentity {
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    hostGeneration: status.hostGeneration,
    port: status.port,
  };
}

export function matchesLocalRunnerIdentity(
  candidate: LocalRunnerIdentity | null | undefined,
  expected: LocalRunnerIdentity | null | undefined,
): boolean {
  if (!candidate || !expected) return false;
  return (
    candidate.runnerId === expected.runnerId &&
    candidate.hostGeneration === expected.hostGeneration &&
    candidate.port === expected.port
  );
}

export function isCacheableLocalLiveSnapshot(snap: LocalRunnerLiveSnapshot | null | undefined): boolean {
  if (!snap) return false;
  if (snap.candidates === null) return false;
  if (detectBindingHostGenerationMismatch(snap.hostGeneration, snap.sessions)) return false;
  return true;
}

export function toLocalLightSnapshot(snap: LocalRunnerLiveSnapshot): LocalRunnerLightSnapshot {
  return {
    runnerId: snap.runnerId,
    deviceName: snap.deviceName,
    hostGeneration: snap.hostGeneration,
    port: snap.port,
    sessions: snap.sessions,
    pendingApprovals: snap.pendingApprovals,
    pendingQuestions: snap.pendingQuestions,
    cursor: snap.cursor,
  };
}

export function getFreshCachedLiveCatalog(
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerLiveSnapshot | undefined {
  if (!cachedLive || now - cachedLive.at >= LOCAL_SNAPSHOT_TTL_MS) return undefined;
  if (!isCacheableLocalLiveSnapshot(cachedLive.snap)) return undefined;
  if (expectedIdentity && !matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity)) return undefined;
  return cachedLive.snap;
}

export function selectFreshCachedLightSnapshot(
  cachedLight: CachedSnapshotEntry<LocalRunnerLightSnapshot> | null,
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerLightSnapshot | null {
  const light =
    cachedLight &&
    now - cachedLight.at < LOCAL_SNAPSHOT_TTL_MS &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLight.snap, expectedIdentity))
      ? cachedLight
      : null;
  const live =
    cachedLive &&
    now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity))
      ? cachedLive
      : null;
  if (light && (!live || light.at >= live.at)) return light.snap;
  if (live) return toLocalLightSnapshot(live.snap);
  return null;
}

export interface LocalSnapshotPayload {
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: Array<Record<string, unknown>>;
  pendingQuestions: Array<Record<string, unknown>>;
  cursor: number;
}

export function extractLocalSnapshotPayload(snapResJson: unknown): LocalSnapshotPayload | null {
  const snapObj = unwrapDaemonResult(snapResJson) ?? {};
  if (!Array.isArray(snapObj.sessions)) return null;
  const sessions = snapObj.sessions.map(asObj).filter((s): s is Record<string, unknown> => Boolean(s));
  const pendingApprovals = Array.isArray(snapObj.pending_approvals)
    ? snapObj.pending_approvals.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
    : [];
  const pendingQuestions = Array.isArray(snapObj.pending_questions)
    ? snapObj.pending_questions.map((q) => asObj(q)).filter((q): q is Record<string, unknown> => Boolean(q))
    : [];
  return {
    sessions,
    pendingApprovals,
    pendingQuestions,
    cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
  };
}

export function filterBindingsMatchingHostGeneration(
  hostGeneration: string,
  sessions: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const expected = hostGeneration.trim();
  return sessions.filter((session) => {
    const raw = session.host_generation;
    if (typeof raw !== 'string') return true;
    const gen = raw.trim();
    return !gen || gen === expected;
  });
}

export function buildLocalLightSnapshot(
  status: VerifiedLocalRunnerStatus,
  payload: LocalSnapshotPayload,
  defaultRunnerId: string,
): LocalRunnerLightSnapshot {
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    hostGeneration: status.hostGeneration,
    port: status.port,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
}

export async function reconcileLocalSnapshotGenerationMismatch(params: {
  currentStatus: VerifiedLocalRunnerStatus;
  payload: LocalSnapshotPayload;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  fetchSnapshot: (port: number) => Promise<{ ok: boolean; json: unknown | null }>;
  filterOnPersistentMismatch?: boolean;
}): Promise<{ status: VerifiedLocalRunnerStatus; payload: LocalSnapshotPayload; allowCache: boolean }> {
  const { currentStatus, payload, getVerifiedStatus, fetchSnapshot, filterOnPersistentMismatch = true } = params;
  let nextPayload: LocalSnapshotPayload = {
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
  const refreshed = await getVerifiedStatus();
  if (!refreshed) {
    return {
      status: currentStatus,
      payload: filterOnPersistentMismatch
        ? { ...nextPayload, sessions: filterBindingsMatchingHostGeneration(currentStatus.hostGeneration, nextPayload.sessions) }
        : nextPayload,
      allowCache: false,
    };
  }
  let allowCache = true;
  if (detectBindingHostGenerationMismatch(refreshed.hostGeneration, nextPayload.sessions)) {
    const retryRes = await fetchSnapshot(refreshed.port);
    const retryPayload = retryRes.ok ? extractLocalSnapshotPayload(retryRes.json) : null;
    if (retryPayload) nextPayload = retryPayload;
    if (!retryPayload || detectBindingHostGenerationMismatch(refreshed.hostGeneration, nextPayload.sessions)) {
      allowCache = false;
      if (filterOnPersistentMismatch) {
        nextPayload = {
          ...nextPayload,
          sessions: filterBindingsMatchingHostGeneration(refreshed.hostGeneration, nextPayload.sessions),
        };
      }
    }
  }
  return { status: refreshed, payload: nextPayload, allowCache };
}

export function parseLocalLiveSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  statusResJson: unknown;
  snapResJson: unknown;
  discoverResOk: boolean;
  discoverResJson: unknown;
  modelsResJson: unknown;
  defaultRunnerId: string;
}): LocalRunnerLiveSnapshot | null {
  const { status, statusResJson, snapResJson, discoverResOk, discoverResJson, modelsResJson, defaultRunnerId } = params;
  const statusObj = unwrapDaemonResult(statusResJson) ?? {};
  const discoverObj = unwrapDaemonResult(discoverResJson) ?? {};

  const hostGeneration =
    typeof statusObj.host_generation === 'string' && statusObj.host_generation.trim()
      ? statusObj.host_generation.trim()
      : status.hostGeneration;
  const { workspaces, workspaceLabels } = localWorkspaces(statusObj.workspaces);

  const payload = extractLocalSnapshotPayload(snapResJson);
  if (!payload) return null;
  const candidates = discoverResOk && Array.isArray(discoverObj.candidates)
    ? discoverObj.candidates.map(asObj).filter((c): c is Record<string, unknown> => Boolean(c))
    : null;
  const availableAgents = Array.isArray(discoverObj.available_agents)
    ? discoverObj.available_agents.map(asObj).filter((agent): agent is Record<string, unknown> => typeof agent?.id === 'string')
    : [];

  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    port: status.port,
    hostGeneration,
    remoteEnabled: statusObj.remote_enabled === true,
    remoteConnected: statusObj.remote_connected === true,
    workspaces,
    workspaceLabels,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    candidates,
    discoveryPartial: candidates === null || discoverObj.has_more === true || discoverObj.truncated === true,
    availableAgents,
    codexGoal: discoverResOk && typeof discoverObj.codex_goal === 'boolean' ? discoverObj.codex_goal : undefined,
    codexTurnSteer: discoverResOk && typeof discoverObj.codex_turn_steer === 'boolean' ? discoverObj.codex_turn_steer : undefined,
    models: normalizeModelsPayload(modelsResJson),
    cursor: payload.cursor,
  };
}

export interface LocalLiveCatalogFetchResult {
  statusRes: { ok: boolean; json: unknown | null };
  snapRes: { ok: boolean; json: unknown | null };
  discoverRes: { ok: boolean; json: unknown | null };
  modelsRes: { ok: boolean; json: unknown | null } | null;
}

export async function reconcileLocalLiveCatalogMismatch(params: {
  initialStatus: VerifiedLocalRunnerStatus;
  parsed: LocalRunnerLiveSnapshot;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  fetchCatalog: (port: number) => Promise<LocalLiveCatalogFetchResult>;
  filterOnPersistentMismatch?: boolean;
  defaultRunnerId?: string;
}): Promise<{
  snapshot: LocalRunnerLiveSnapshot;
  allowLiveCache: boolean;
  allowLightCache: boolean;
}> {
  const {
    initialStatus,
    parsed,
    getVerifiedStatus,
    fetchCatalog,
    filterOnPersistentMismatch = true,
    defaultRunnerId = LOCAL_UNBOUND_RUNNER_ID,
  } = params;
  const refreshed = await getVerifiedStatus();
  if (!refreshed) {
    return {
      snapshot: filterOnPersistentMismatch
        ? { ...parsed, sessions: filterBindingsMatchingHostGeneration(parsed.hostGeneration, parsed.sessions) }
        : parsed,
      allowLiveCache: false,
      allowLightCache: false,
    };
  }

  const initialRunnerId = initialStatus.deviceId?.trim() || defaultRunnerId;
  const refreshedRunnerId = refreshed.deviceId?.trim() || defaultRunnerId;
  const statusChanged =
    refreshed.port !== initialStatus.port ||
    refreshed.hostGeneration !== initialStatus.hostGeneration ||
    refreshedRunnerId !== initialRunnerId;
  const parsedDrifted =
    parsed.hostGeneration !== initialStatus.hostGeneration ||
    parsed.hostGeneration !== refreshed.hostGeneration;
  const needsRetry =
    statusChanged ||
    parsedDrifted ||
    detectBindingHostGenerationMismatch(refreshed.hostGeneration, parsed.sessions);

  if (!needsRetry) {
    return {
      snapshot: parsed,
      allowLiveCache: isCacheableLocalLiveSnapshot(parsed),
      allowLightCache: true,
    };
  }

  const retry = await fetchCatalog(refreshed.port);
  const retryParsed = retry.snapRes.ok
    ? parseLocalLiveSnapshot({
        status: refreshed,
        statusResJson: retry.statusRes.json,
        snapResJson: retry.snapRes.json,
        discoverResOk: retry.discoverRes.ok,
        discoverResJson: retry.discoverRes.json,
        modelsResJson: retry.modelsRes?.json,
        defaultRunnerId,
      })
    : null;
  if (!retryParsed) {
    const sessions = filterOnPersistentMismatch
      ? filterBindingsMatchingHostGeneration(refreshed.hostGeneration, parsed.sessions)
      : parsed.sessions;
    return {
      snapshot: {
        ...parsed,
        runnerId: refreshedRunnerId,
        deviceName: refreshed.deviceName?.trim() || '本机 osmat-runner',
        port: refreshed.port,
        hostGeneration: refreshed.hostGeneration,
        sessions,
      },
      allowLiveCache: false,
      allowLightCache: false,
    };
  }

  const retryDrifted = retryParsed.hostGeneration !== refreshed.hostGeneration;
  const retryMismatch =
    detectBindingHostGenerationMismatch(refreshed.hostGeneration, retryParsed.sessions) ||
    detectBindingHostGenerationMismatch(retryParsed.hostGeneration, retryParsed.sessions);
  if (retryDrifted || retryMismatch) {
    const sessions = filterOnPersistentMismatch
      ? filterBindingsMatchingHostGeneration(retryParsed.hostGeneration, retryParsed.sessions)
      : retryParsed.sessions;
    return {
      snapshot: { ...retryParsed, sessions },
      allowLiveCache: false,
      allowLightCache: false,
    };
  }

  return {
    snapshot: retryParsed,
    allowLiveCache: isCacheableLocalLiveSnapshot(retryParsed),
    allowLightCache: true,
  };
}

export function syncCachedCloudWorkspaceLabels(
  cache: Map<string, string>,
  cloudWorkspaces: unknown,
  cloudLabels?: Record<string, string> | null,
): Record<string, string> | null {
  if (Array.isArray(cloudWorkspaces)) {
    const activeIds = new Set<string>();
    for (const item of cloudWorkspaces) {
      if (typeof item !== 'string') continue;
      const ws = item.trim();
      if (ws) activeIds.add(ws);
    }
    for (const [pathKey, wsId] of cache.entries()) {
      if (!activeIds.has(wsId)) cache.delete(pathKey);
    }
  }
  const sanitized = sanitizeCloudWorkspaceLabels(cloudWorkspaces, cloudLabels);
  for (const [pathKey, wsId] of buildWorkspacePathToIdMap(sanitized)) {
    cache.set(pathKey, wsId);
  }
  return sanitized;
}

export function upsertLocalRunnerEntry(params: {
  baseRunners: Array<Record<string, unknown>>;
  live: LocalRunnerLightSnapshot;
  local?: LocalRunnerLiveSnapshot;
  fresh?: LocalRunnerLiveSnapshot;
}): { prevCloudLabels: Record<string, string> | null; prevCloudWorkspaces: string[] | null } {
  const { baseRunners, live, local, fresh } = params;
  const existingRunnerIdx = baseRunners.findIndex((r) => String(r.runner_id ?? r.id ?? '') === live.runnerId);
  const localCaps = projectLocalRunnerCapabilities(local?.codexTurnSteer);
  if (existingRunnerIdx >= 0) {
    const prev = baseRunners[existingRunnerIdx]!;
    const prevHello = asObj(prev.hello);
    const prevCloudWorkspaces = Array.isArray(prevHello?.workspaces)
      ? prevHello.workspaces.filter((w): w is string => typeof w === 'string')
      : null;
    const prevLabels = asObj(prevHello?.workspace_labels) as Record<string, string> | null;
    const prevCloudLabels = sanitizeCloudWorkspaceLabels(prevCloudWorkspaces, prevLabels);
    const mergedWs = local
      ? mergeRunnerWorkspaces(prevHello?.workspaces, prevCloudLabels, local.workspaces, local.workspaceLabels)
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
    return { prevCloudLabels, prevCloudWorkspaces };
  }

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
  return { prevCloudLabels: null, prevCloudWorkspaces: null };
}

export function buildLocalConversationSnapshotResponse(params: {
  localId: string;
  cleanHub: string;
  matchedBinding: Record<string, unknown> | null;
  liveCursor: number;
  items: unknown[];
}): LocalDirectHttpResult {
  const { localId, cleanHub, matchedBinding, liveCursor, items } = params;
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

export function buildEnrichedRunnerHelloResponse(params: {
  cloudStatus: number;
  cloudBody: Record<string, unknown>;
  cloudHello: Record<string, unknown>;
  cloudDiscovery: Record<string, unknown> | null;
  live: LocalRunnerLiveSnapshot;
  mergedWorkspaces: string[];
  mergedLabels: Record<string, string>;
  mergedCandidates: Array<Record<string, unknown>> | undefined;
  osmatModels: Array<Record<string, unknown>>;
  localOnly: boolean;
  cloudRetryAfterMs?: number;
}): { status: number; body: Record<string, unknown> } {
  const {
    cloudStatus, cloudBody, cloudHello, cloudDiscovery, live,
    mergedWorkspaces, mergedLabels, mergedCandidates, osmatModels, localOnly, cloudRetryAfterMs,
  } = params;
  const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
  const cloudAgents = Array.isArray(cloudHello.available_agents)
    ? cloudHello.available_agents.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
    : [];
  const availableAgents = live.availableAgents.length ? [...live.availableAgents] : cloudAgents;
  if (!availableAgents.some((a) => String(a.id ?? '').toLowerCase() === 'osmat')) {
    availableAgents.push({ id: 'osmat', label: 'Osmat', kind: 'plugin', available: true, launchable: true });
  }
  const mergedModels = mergeModelCatalogs(normalizeModelsPayload(cloudHello.models), live.models, osmatModels);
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

export function accountSwitchedEnrichmentResult(): { status: number; body: Record<string, unknown> } {
  return {
    status: 401,
    body: {
      ok: false,
      error: 'AGENTHUB_ACCOUNT_SWITCHED',
      message: 'Account session changed during local enrichment.',
    },
  };
}

export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => null);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function resolveConversationHintFromLight(params: {
  light: LocalRunnerLightSnapshot;
  cleanHub: string;
  fastPreviewOnly: boolean;
  provider: string;
  providerSessionId: string;
}): {
  activeConflict: boolean;
  matchedBinding: Record<string, unknown> | null;
  provider: string;
  providerSessionId: string;
  liveCursor: number;
} {
  let { provider, providerSessionId } = params;
  const matchedBinding = params.light.sessions.find((session) => session.hub_session_id === params.cleanHub) ?? null;
  if (matchedBinding) {
    if (!params.fastPreviewOnly && isLocalBindingTurnActive(matchedBinding)) {
      return { activeConflict: true, matchedBinding, provider, providerSessionId, liveCursor: params.light.cursor };
    }
    if (typeof matchedBinding.provider_session_id === 'string' && matchedBinding.provider_session_id.trim()) {
      providerSessionId = matchedBinding.provider_session_id.trim();
    }
    const bindingProvider = normalizeProviderHint(matchedBinding.provider) || normalizeProviderHint(matchedBinding.agent);
    if (bindingProvider) provider = bindingProvider;
    else if (!provider) provider = inferProviderFromBinding(matchedBinding);
  }
  return { activeConflict: false, matchedBinding, provider, providerSessionId, liveCursor: params.light.cursor };
}

export function resolveConversationHintFromLive(params: {
  live: LocalRunnerLiveSnapshot;
  cleanHub: string;
  provider: string;
  providerSessionId: string;
}): { provider: string; providerSessionId: string; liveCursor: number } {
  let { provider, providerSessionId } = params;
  const targetId = providerSessionId || params.cleanHub;
  const targetKey = normalizeProviderSessionKey(targetId);
  const cand = params.live.candidates?.find(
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
  return { provider, providerSessionId, liveCursor: params.live.cursor };
}
