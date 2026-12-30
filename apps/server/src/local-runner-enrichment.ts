/**
 * Pure response-enrichment and conversation-hint helpers for `LocalOsmatRunnerDirectClient`
 * (`local-runner-enrichment.ts`).
 * Author: Tanner
 */
import {
  asObj,
  buildGatewayDegradationMeta,
  buildLocalDirectDiscovery,
  buildLocalSessionEnvelope,
  buildWorkspacePathToIdMap,
  inferProviderFromBinding,
  mergeDedupedRemoteSessions,
  mergeDiscoveryCandidates,
  mergeLocalRunnerHelloCapabilities,
  mergeRunnerWorkspaces,
  normalizeProviderHint,
  normalizeProviderSessionKey,
  projectLocalRunnerCapabilities,
  sanitizeCloudWorkspaceLabels,
} from './local-runner-merge.js';
import { mergeModelCatalogs, normalizeModelsPayload } from './local-runner-models.js';
import {
  isLocalBindingTurnActive,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import { buildRunnerHostGenerationMap } from './local-runner-session-dedup.js';
import type {
  LocalRunnerLightSnapshot,
  LocalRunnerLiveSnapshot,
  LocalRunnerWorkspaceMeta,
} from './local-runner-snapshot-helpers.js';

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
  local?: LocalRunnerWorkspaceMeta;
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
        ...(local?.availableAgents?.length ? { available_agents: local.availableAgents } : {}),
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

export function buildEnrichedRemoteSessionsResponse(params: {
  cloudStatus: number;
  cloudBody: Record<string, unknown>;
  mode: boolean | 'live' | 'catalog';
  cloudRetryAfterMs?: number;
  baseRunners: Array<Record<string, unknown>>;
  live: LocalRunnerLightSnapshot;
  local?: LocalRunnerWorkspaceMeta;
  fresh?: LocalRunnerLiveSnapshot;
  cachedPathToWsId: Map<string, string>;
}): { status: number; body: Record<string, unknown> } {
  const { cloudStatus, cloudBody, mode, cloudRetryAfterMs, baseRunners, live, local, fresh, cachedPathToWsId } = params;
  const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
  const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
    ? (cloudBody.sessions as Array<Record<string, unknown>>).map((session) => ({
        ...session,
        gateway_history: session.runner_id === live.runnerId,
      }))
    : [];
  const { prevCloudLabels, prevCloudWorkspaces } = upsertLocalRunnerEntry({ baseRunners, live, local, fresh });
  if (prevCloudWorkspaces !== null) {
    syncCachedCloudWorkspaceLabels(cachedPathToWsId, prevCloudWorkspaces, prevCloudLabels);
  }
  const pathToWsId = new Map([...buildWorkspacePathToIdMap(local?.workspaceLabels), ...cachedPathToWsId]);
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
  live: LocalRunnerLiveSnapshot;
  cachedPathToWsId: Map<string, string>;
  osmatCandidates: Array<Record<string, unknown>>;
  osmatModels: Array<Record<string, unknown>>;
  localOnly: boolean;
  cloudRetryAfterMs?: number;
}): { status: number; body: Record<string, unknown> } {
  const {
    cloudStatus, cloudBody, live, cachedPathToWsId, osmatCandidates, osmatModels, localOnly, cloudRetryAfterMs,
  } = params;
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
    ? syncCachedCloudWorkspaceLabels(cachedPathToWsId, cloudHello.workspaces, cloudLabels)
    : null;
  const pathToWsId = new Map([
    ...buildWorkspacePathToIdMap(live.workspaceLabels),
    ...cachedPathToWsId,
    ...buildWorkspacePathToIdMap(sanitizedCloudLabels, cloudCandidates),
  ]);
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
