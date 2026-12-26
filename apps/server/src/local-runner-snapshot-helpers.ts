/**
 * Pure snapshot parsing, cache TTL selection & runner list upsert helpers for
 * `LocalOsmatRunnerDirectClient` (`local-runner-snapshot-helpers.ts`).
 * - Extracted from `local-runner-direct.ts` to keep every file strictly `<= 800` lines.
 * Author: Tanner
 */
import type { DesktopRunnerStatus } from './agenthub-runner-sidecar.js';
import {
  asObj,
  localWorkspaces,
  mergeLocalRunnerHelloCapabilities,
  mergeRunnerWorkspaces,
  normalizeModelsPayload,
  projectLocalRunnerCapabilities,
  unwrapDaemonResult,
} from './local-runner-merge.js';

export const LOCAL_SNAPSHOT_TTL_MS = 2_000;

export type VerifiedLocalRunnerStatus = DesktopRunnerStatus & { hostGeneration: string };

export interface CachedSnapshotEntry<T> {
  at: number;
  snap: T;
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

export function getFreshCachedLiveCatalog(
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  now = Date.now(),
): LocalRunnerLiveSnapshot | undefined {
  return cachedLive && now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS ? cachedLive.snap : undefined;
}

export function selectFreshCachedLightSnapshot(
  cachedLight: CachedSnapshotEntry<LocalRunnerLightSnapshot> | null,
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  now = Date.now(),
): LocalRunnerLightSnapshot | null {
  const light = cachedLight && now - cachedLight.at < LOCAL_SNAPSHOT_TTL_MS ? cachedLight : null;
  const live = cachedLive && now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS ? cachedLive : null;
  if (light && (!live || light.at >= live.at)) return light.snap;
  if (live) {
    const s = live.snap;
    return {
      runnerId: s.runnerId,
      deviceName: s.deviceName,
      hostGeneration: s.hostGeneration,
      port: s.port,
      sessions: s.sessions,
      pendingApprovals: s.pendingApprovals,
      pendingQuestions: s.pendingQuestions,
      cursor: s.cursor,
    };
  }
  return null;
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
  const snapObj = unwrapDaemonResult(snapResJson) ?? {};
  const discoverObj = unwrapDaemonResult(discoverResJson) ?? {};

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
    sessions: rawSessions,
    pendingApprovals,
    pendingQuestions,
    candidates,
    discoveryPartial: candidates === null || discoverObj.has_more === true || discoverObj.truncated === true,
    availableAgents,
    codexGoal: discoverResOk && typeof discoverObj.codex_goal === 'boolean' ? discoverObj.codex_goal : undefined,
    codexTurnSteer: discoverResOk && typeof discoverObj.codex_turn_steer === 'boolean' ? discoverObj.codex_turn_steer : undefined,
    models: normalizeModelsPayload(modelsResJson),
    cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
  };
}

export function upsertLocalRunnerEntry(params: {
  baseRunners: Array<Record<string, unknown>>;
  live: LocalRunnerLightSnapshot;
  local?: LocalRunnerLiveSnapshot;
  fresh?: LocalRunnerLiveSnapshot;
}): { prevCloudLabels: Record<string, string> | null } {
  const { baseRunners, live, local, fresh } = params;
  const existingRunnerIdx = baseRunners.findIndex((r) => String(r.runner_id ?? r.id ?? '') === live.runnerId);
  const localCaps = projectLocalRunnerCapabilities(local?.codexTurnSteer);
  if (existingRunnerIdx >= 0) {
    const prev = baseRunners[existingRunnerIdx]!;
    const prevHello = asObj(prev.hello);
    const prevLabels = asObj(prevHello?.workspace_labels) as Record<string, string> | null;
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
    return { prevCloudLabels: prevLabels };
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
  return { prevCloudLabels: null };
}
