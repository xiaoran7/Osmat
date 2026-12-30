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
  unwrapDaemonResult,
} from './local-runner-merge.js';
import { normalizeModelsPayload } from './local-runner-models.js';
import {
  detectBindingHostGenerationMismatch,
  LOCAL_UNBOUND_RUNNER_ID,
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

export interface LocalRunnerSessionSnapshot extends LocalRunnerLightSnapshot {
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  codexTurnSteer?: boolean;
}

export type LocalRunnerWorkspaceMeta = Pick<LocalRunnerSessionSnapshot, 'workspaces' | 'workspaceLabels'> &
  Partial<Pick<LocalRunnerLiveSnapshot, 'availableAgents' | 'codexTurnSteer'>>;

export const ABORT_RACE_SIGNAL = Symbol('abort_race_signal');

export async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof ABORT_RACE_SIGNAL> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return ABORT_RACE_SIGNAL;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<typeof ABORT_RACE_SIGNAL>((resolve) => {
    onAbort = () => {
      void promise.catch(() => undefined);
      resolve(ABORT_RACE_SIGNAL);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  const res = await raceWithAbortSignal(promise, signal);
  return res === ABORT_RACE_SIGNAL ? null : res;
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

export function isCacheableLocalSessionSnapshot(snap: LocalRunnerSessionSnapshot | null | undefined): boolean {
  if (!snap) return false;
  if (detectBindingHostGenerationMismatch(snap.hostGeneration, snap.sessions)) return false;
  return true;
}

export function toLocalLightSnapshot(snap: LocalRunnerLightSnapshot): LocalRunnerLightSnapshot {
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

export function selectFreshCachedSessionSnapshot(
  cachedSession: CachedSnapshotEntry<LocalRunnerSessionSnapshot> | null,
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerSessionSnapshot | null {
  const session =
    cachedSession &&
    now - cachedSession.at < LOCAL_SNAPSHOT_TTL_MS &&
    isCacheableLocalSessionSnapshot(cachedSession.snap) &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedSession.snap, expectedIdentity))
      ? cachedSession
      : null;
  const live =
    cachedLive &&
    now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS &&
    isCacheableLocalSessionSnapshot(cachedLive.snap) &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity))
      ? cachedLive
      : null;
  if (session && (!live || session.at >= live.at)) return session.snap;
  if (live) {
    const s = live.snap;
    return {
      runnerId: s.runnerId,
      deviceName: s.deviceName,
      hostGeneration: s.hostGeneration,
      port: s.port,
      workspaces: s.workspaces,
      workspaceLabels: s.workspaceLabels,
      sessions: s.sessions,
      pendingApprovals: s.pendingApprovals,
      pendingQuestions: s.pendingQuestions,
      cursor: s.cursor,
      ...(typeof s.codexTurnSteer === 'boolean' ? { codexTurnSteer: s.codexTurnSteer } : {}),
    };
  }
  return null;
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

export function parseLocalSessionSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  statusResJson: unknown;
  snapResJson: unknown;
  defaultRunnerId?: string;
}): LocalRunnerSessionSnapshot | null {
  const { status, statusResJson, snapResJson, defaultRunnerId = LOCAL_UNBOUND_RUNNER_ID } = params;
  const payload = extractLocalSnapshotPayload(snapResJson);
  if (!payload) return null;
  const statusObj = unwrapDaemonResult(statusResJson) ?? {};
  const hostGeneration =
    typeof statusObj.host_generation === 'string' && statusObj.host_generation.trim()
      ? statusObj.host_generation.trim()
      : status.hostGeneration;
  const { workspaces, workspaceLabels } = localWorkspaces(statusObj.workspaces);
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    port: status.port,
    hostGeneration,
    workspaces,
    workspaceLabels,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
}

async function reconcileStatusSnapshotCore<T extends LocalRunnerLightSnapshot>(params: {
  initialStatus: VerifiedLocalRunnerStatus;
  parsed: T;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  refetch: (refreshed: VerifiedLocalRunnerStatus) => Promise<T | null>;
  filterOnPersistentMismatch: boolean;
  defaultRunnerId: string;
}): Promise<{ snapshot: T; stable: boolean }> {
  const { initialStatus, parsed, getVerifiedStatus, refetch, filterOnPersistentMismatch, defaultRunnerId } = params;
  const refreshed = await getVerifiedStatus();
  if (!refreshed) {
    return {
      snapshot: filterOnPersistentMismatch
        ? { ...parsed, sessions: filterBindingsMatchingHostGeneration(parsed.hostGeneration, parsed.sessions) }
        : parsed,
      stable: false,
    };
  }
  const initialRunnerId = initialStatus.deviceId?.trim() || defaultRunnerId;
  const refreshedRunnerId = refreshed.deviceId?.trim() || defaultRunnerId;
  const needsRetry =
    refreshed.port !== initialStatus.port ||
    refreshed.hostGeneration !== initialStatus.hostGeneration ||
    refreshedRunnerId !== initialRunnerId ||
    parsed.hostGeneration !== initialStatus.hostGeneration ||
    parsed.hostGeneration !== refreshed.hostGeneration ||
    detectBindingHostGenerationMismatch(refreshed.hostGeneration, parsed.sessions);
  if (!needsRetry) return { snapshot: parsed, stable: true };

  const retryParsed = await refetch(refreshed);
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
      stable: false,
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
    return { snapshot: { ...retryParsed, sessions }, stable: false };
  }
  return { snapshot: retryParsed, stable: true };
}

export async function loadLocalSessionSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  fetchSessionResponses: (port: number) => Promise<{
    statusRes: { ok: boolean; json: unknown | null };
    snapRes: { ok: boolean; json: unknown | null };
  }>;
  getVerifiedStatus: (force: boolean) => Promise<VerifiedLocalRunnerStatus | null>;
  onMismatchBeforeReconcile: () => { isCurrent: boolean; beforeInv: number; afterInv: number };
  defaultRunnerId?: string;
}): Promise<{ snapshot: LocalRunnerSessionSnapshot; allowCache: boolean; selfInv?: { beforeInv: number; afterInv: number } } | null> {
  const defaultRunnerId = params.defaultRunnerId ?? LOCAL_UNBOUND_RUNNER_ID;
  const { statusRes, snapRes } = await params.fetchSessionResponses(params.status.port);
  if (!snapRes.ok) return null;
  const parsed = parseLocalSessionSnapshot({
    status: params.status,
    statusResJson: statusRes.ok ? statusRes.json : null,
    snapResJson: snapRes.json,
    defaultRunnerId,
  });
  if (!parsed) return null;
  const drifted = parsed.hostGeneration !== params.status.hostGeneration;
  const mismatch = detectBindingHostGenerationMismatch(parsed.hostGeneration, parsed.sessions);
  if (!drifted && !mismatch) {
    return { snapshot: parsed, allowCache: isCacheableLocalSessionSnapshot(parsed) };
  }
  const { isCurrent, beforeInv, afterInv } = params.onMismatchBeforeReconcile();
  const { snapshot, stable } = await reconcileStatusSnapshotCore({
    initialStatus: params.status,
    parsed,
    getVerifiedStatus: () => params.getVerifiedStatus(!isCurrent),
    filterOnPersistentMismatch: true,
    defaultRunnerId,
    refetch: async (refreshed) => {
      const retry = await params.fetchSessionResponses(refreshed.port);
      if (!retry.snapRes.ok) return null;
      return parseLocalSessionSnapshot({
        status: refreshed,
        statusResJson: retry.statusRes.ok ? retry.statusRes.json : null,
        snapResJson: retry.snapRes.json,
        defaultRunnerId,
      });
    },
  });
  return {
    snapshot,
    allowCache: isCurrent && stable && isCacheableLocalSessionSnapshot(snapshot),
    selfInv: { beforeInv, afterInv },
  };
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
  const defaultRunnerId = params.defaultRunnerId ?? LOCAL_UNBOUND_RUNNER_ID;
  const { snapshot, stable } = await reconcileStatusSnapshotCore({
    initialStatus: params.initialStatus,
    parsed: params.parsed,
    getVerifiedStatus: params.getVerifiedStatus,
    filterOnPersistentMismatch: params.filterOnPersistentMismatch ?? true,
    defaultRunnerId,
    refetch: async (refreshed) => {
      const retry = await params.fetchCatalog(refreshed.port);
      if (!retry.snapRes.ok) return null;
      return parseLocalLiveSnapshot({
        status: refreshed,
        statusResJson: retry.statusRes.json,
        snapResJson: retry.snapRes.json,
        discoverResOk: retry.discoverRes.ok,
        discoverResJson: retry.discoverRes.json,
        modelsResJson: retry.modelsRes?.json,
        defaultRunnerId,
      });
    },
  });
  return {
    snapshot,
    allowLiveCache: stable && isCacheableLocalLiveSnapshot(snapshot),
    allowLightCache: stable,
  };
}

export {
  accountSwitchedEnrichmentResult,
  buildEnrichedRemoteSessionsResponse,
  buildEnrichedRunnerHelloResponse,
  buildLocalConversationSnapshotResponse,
  resolveConversationHintFromLight,
  resolveConversationHintFromLive,
  syncCachedCloudWorkspaceLabels,
  upsertLocalRunnerEntry,
} from './local-runner-enrichment.js';
