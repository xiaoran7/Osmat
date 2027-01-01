/**
 * Real AgentHub Remote v3 HTTP + SSE Client (`agenthubRemoteClient.ts`).
 * Delegates resilient SSE, `parseDirectSseBatch`, `fetchSessionEventsSince`, `extractReadyRunnerIds`,
 * `extractSnapshotBindingUpdates`, and transcript folding to `@xiaoran7/agenthub-remote-core`.
 * Works identically on Desktop Server and Android Loopback.
 * Author: Tanner
 */
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
export {
  formatCacheHitRate,
  formatCompactTokens,
  formatOutputSpeed,
  formatThroughputFloor,
  formatUsd,
} from '@xiaoran7/agenthub-remote-core/cache';
import {
  computeResumeStartCursor,
  extractReadyRunnerIds,
  extractSnapshotBindingUpdates,
  fetchSessionEventsSince,
  mergeMonotonicEvents,
  type DirectSseBatchResult,
  type RemoteEventsBatchResponse,
  type StreamChangeMeta,
  type StreamFrame,
} from '@xiaoran7/agenthub-remote-core/transport';
import { fetchRemoteJson, remoteRequestSignal } from './agenthubRemoteFetch';
import { fetchRemoteRunnerHelloWithParser } from './remoteReadGuard';
import {
  formatRemoteErrorCode,
  parseRunnerHelloData,
  type RemoteCapabilitiesResponse,
  type RemoteEvent,
  type RemoteEventEnvelope,
  type RemoteFsDirsResponse,
  type RemotePluginsResponse,
  type RemoteRunnerInfo,
  type RemoteRunnerUsageResponse,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
  type RemoteSessionsSnapshot,
  type RemoteUsageSummaryResponse,
  type UsagePeriod,
} from './agenthubRemoteFold';
import {
  extractCursorBindingUpdates,
  resetRemoteStreamAuthBlocks,
  resolvePositiveFrameCursor,
  reviveRemoteStreams,
  subscribeRemoteStream,
  type SnapshotBindingUpdate,
} from './agenthubRemoteStream';
import { sanitizeSessionTitle } from './agenthubSessionTree';
import { parseParentProviderSessionId } from './agenthubSubagentTree';
import { classifyRemoteCommandResult, isBrowserOffline } from './remoteCommandRetry';
import { parseDirectSseBatch } from './remoteStreamGuard';
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';
import {
  parseSnapshotGateway,
  retainMissingSessions,
  type GatewayState,
  type RemoteGatewayStatus,
} from '../state/agentHubGatewayFeedback';
import { isComposerPermission, type SharedComposer } from './composerPermissions';

export * from './agenthubRemoteFold';
export { fetchRemoteEvents, fetchRemoteEventsPage } from './agenthubRemoteEvents';

export {
  computeResumeStartCursor,
  extractCursorBindingUpdates,
  extractReadyRunnerIds,
  extractSnapshotBindingUpdates,
  fetchSessionEventsSince,
  parseDirectSseBatch,
  resetRemoteStreamAuthBlocks,
  resolvePositiveFrameCursor,
  retainMissingSessions,
  reviveRemoteStreams,
  subscribeRemoteStream,
  type DirectSseBatchResult,
  type GatewayState,
  type RemoteEventsBatchResponse,
  type RemoteGatewayStatus,
  type SnapshotBindingUpdate,
  type StreamChangeMeta,
  type StreamFrame,
};

export function mergeTranscriptEvents(history: RemoteEventEnvelope[], incoming: RemoteEventEnvelope[], after: number) {
  return mergeMonotonicEvents(history as RemoteEvent[], incoming as RemoteEvent[], after).nextEvents as RemoteEventEnvelope[];
}

export function makeClientCmdId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `osmat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function requestRemoteV3Json<T>(
  path: string,
  body?: unknown,
  timeoutMs?: number,
  _userId?: string,
  signal?: AbortSignal,
  keepalive?: boolean,
): Promise<T> {
  const fullPath = path.startsWith('/v3/remote') ? path : `/v3/remote${path.startsWith('/') ? path : `/${path}`}`;
  const reqSignal = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? remoteRequestSignal(signal, timeoutMs)
    : signal;
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload !== undefined && fullPath.endsWith('/queue') && exceedsUtf8Bytes(payload)) {
    throw Object.assign(new Error('payload_too_large'), { status: 413, code: 'payload_too_large' });
  }
  const init: RequestInit = payload !== undefined
    ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal: reqSignal,
        ...(keepalive && !exceedsUtf8Bytes(payload, 60 * 1024) ? { keepalive: true } : {}),
      }
    : { method: 'GET', signal: reqSignal };
  const res = await fetchRemoteJson<T>(fullPath, init);
  if (!res.ok || res.data === null) {
    const code = res.errorCode || `HTTP_${res.status}`;
    const meta = {
      status: res.status,
      code,
      payload: res.errorPayload,
      ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
    };
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error('authentication_required'), meta);
    }
    throw Object.assign(new Error(code), meta);
  }
  return res.data;
}

export function parseSharedComposer(value: unknown): SharedComposer | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) return;
  return {
    revision: raw.revision,
    ...(typeof raw.model === 'string' ? { model: raw.model, custom: raw.custom === true } : {}),
    ...(typeof raw.effort === 'string' ? { effort: raw.effort } : {}),
    ...(isComposerPermission(raw.permissionMode) ? { permissionMode: raw.permissionMode } : {}),
  };
}

function parseRemoteRunner(r: Record<string, unknown>, fallbackId = ''): RemoteRunnerInfo {
  const id = String(r.runner_id ?? r.id ?? fallbackId);
  const hello = r.hello && typeof r.hello === 'object' ? (r.hello as Record<string, unknown>) : null;
  const discovery = hello?.discovery as { codex_goal?: boolean; candidates?: unknown } | undefined;
  const parsedHello = parseRunnerHelloData(hello);
  return {
    id,
    online: r.online === undefined ? !!fallbackId : Boolean(r.online),
    ...(typeof r.control_connected === 'boolean'
      ? { controlConnected: r.control_connected }
      : typeof r.controlConnected === 'boolean'
        ? { controlConnected: r.controlConnected }
        : {}),
    ...(r.local_direct === true ? { localDirect: true } : {}),
    hostGeneration: parsedHello.hostGeneration || String(r.host_generation ?? r.hostGeneration ?? ''),
    deviceName:
      parsedHello.deviceName ??
      (typeof r.device_name === 'string' ? r.device_name : typeof r.label === 'string' ? r.label : undefined),
    workspaces: parsedHello.workspaces,
    workspaceLabels: parsedHello.workspaceLabels,
    remoteFsSupported: r.remote_fs !== false,
    codexTurnSteer: r.codex_turn_steer === true,
    ...(parsedHello.connectInitialPrompt !== undefined
      ? { connectInitialPrompt: parsedHello.connectInitialPrompt }
      : typeof r.connect_initial_prompt === 'boolean'
        ? { connectInitialPrompt: r.connect_initial_prompt }
        : {}),
    ...(typeof r.universal_preview === 'boolean'
      ? { universalPreview: r.universal_preview }
      : parsedHello.universalPreview !== undefined
        ? { universalPreview: parsedHello.universalPreview }
        : {}),
    ...(typeof r.codex_session_control === 'boolean'
      ? { codexSessionControl: r.codex_session_control }
      : parsedHello.codexSessionControl !== undefined
        ? { codexSessionControl: parsedHello.codexSessionControl }
        : {}),
    ...(typeof r.session_release === 'boolean'
      ? { sessionRelease: r.session_release }
      : parsedHello.sessionRelease !== undefined
        ? { sessionRelease: parsedHello.sessionRelease }
        : {}),
    ...(typeof r.attach_running === 'boolean'
      ? { attachRunning: r.attach_running }
      : parsedHello.attachRunning !== undefined
        ? { attachRunning: parsedHello.attachRunning }
        : {}),
    ...(parsedHello.availableAgents ? { availableAgents: parsedHello.availableAgents } : {}),
    ...(parsedHello.models ? { models: parsedHello.models } : {}),
    ...(discovery && typeof discovery.codex_goal === 'boolean' ? { codexGoal: discovery.codex_goal } : {}),
    candidates: parsedHello.candidates,
    pendingApprovals: parsedHello.pendingApprovals,
    pendingQuestions: parsedHello.pendingQuestions,
    hasFullDiscovery: parsedHello.hasFullDiscovery && r.gateway_pending !== true,
    discoveryPending: !fallbackId && r.local_direct === true && !Array.isArray(discovery?.candidates),
  };
}

type SessionList = Pick<RemoteSessionsSnapshot, 'cursor' | 'runners' | 'sessions'>;

type RemoteSessionsSnapshotResult = RemoteSessionsSnapshot & {
  gateway?: RemoteGatewayStatus;
  retainedSessionKeys?: ReadonlySet<string>;
  localDirectSessionKeys?: ReadonlySet<string>;
};

function shouldPreferRunner(candidate: RemoteRunnerInfo, current: RemoteRunnerInfo): boolean {
  if (candidate.online !== current.online) return candidate.online;
  const candCtrl = Boolean(candidate.controlConnected);
  const currCtrl = Boolean(current.controlConnected);
  if (candCtrl !== currCtrl) return candCtrl;
  const candFull = Boolean(candidate.hasFullDiscovery);
  const currFull = Boolean(current.hasFullDiscovery);
  if (candFull !== currFull) return candFull;
  return false;
}

function mergeDuplicateRunners(existing: RemoteRunnerInfo, incoming: RemoteRunnerInfo): RemoteRunnerInfo {
  const [primary, secondary] = shouldPreferRunner(incoming, existing) ? [incoming, existing] : [existing, incoming];
  const sameLiveGen =
    secondary.online === primary.online &&
    (!primary.hostGeneration || !secondary.hostGeneration || primary.hostGeneration === secondary.hostGeneration);
  const workspaces = [...primary.workspaces];
  const workspaceSet = new Set(workspaces);
  for (const ws of secondary.workspaces) {
    if (!workspaceSet.has(ws)) {
      workspaceSet.add(ws);
      workspaces.push(ws);
    }
  }
  const workspaceLabels: Record<string, string> = {};
  for (const [k, v] of Object.entries(secondary.workspaceLabels)) {
    if (v && v.trim()) workspaceLabels[k] = v;
  }
  for (const [k, v] of Object.entries(primary.workspaceLabels)) {
    if (v && v.trim()) workspaceLabels[k] = v;
  }
  const candidates = [...primary.candidates];
  if (!primary.hasFullDiscovery && (primary.online ? sameLiveGen : true) && secondary.candidates.length > 0) {
    const seenCandidates = new Set(
      candidates
        .map((c) => c.providerSessionId?.trim().toLowerCase())
        .filter((pid): pid is string => Boolean(pid)),
    );
    for (const cand of secondary.candidates) {
      const key = cand.providerSessionId?.trim().toLowerCase();
      if (key && seenCandidates.has(key)) continue;
      if (key) seenCandidates.add(key);
      candidates.push(
        primary.online ? cand : { ...cand, executionState: undefined, desktopActive: undefined },
      );
    }
  }
  const hasFullDiscovery = Boolean(primary.hasFullDiscovery || (secondary.hasFullDiscovery && sameLiveGen));
  const allowSecondaryInterventions = !primary.hasFullDiscovery && sameLiveGen;
  return {
    ...primary,
    ...(primary.localDirect || secondary.localDirect ? { localDirect: true } : {}),
    hostGeneration: primary.hostGeneration || secondary.hostGeneration,
    deviceName: primary.deviceName || secondary.deviceName,
    workspaces,
    workspaceLabels,
    candidates,
    ...(primary.availableAgents?.length
      ? { availableAgents: primary.availableAgents }
      : secondary.availableAgents?.length
        ? { availableAgents: secondary.availableAgents }
        : {}),
    ...(primary.models ? { models: primary.models } : secondary.models ? { models: secondary.models } : {}),
    ...(primary.pendingApprovals?.length
      ? { pendingApprovals: primary.pendingApprovals }
      : allowSecondaryInterventions && secondary.pendingApprovals?.length
        ? { pendingApprovals: secondary.pendingApprovals }
        : {}),
    ...(primary.pendingQuestions?.length
      ? { pendingQuestions: primary.pendingQuestions }
      : allowSecondaryInterventions && secondary.pendingQuestions?.length
        ? { pendingQuestions: secondary.pendingQuestions }
        : {}),
    hasFullDiscovery,
    discoveryPending: hasFullDiscovery ? false : primary.discoveryPending,
  };
}

function dedupeParsedRunners(parsed: RemoteRunnerInfo[]): RemoteRunnerInfo[] {
  const byId = new Map<string, RemoteRunnerInfo>();
  for (const runner of parsed) {
    const prev = byId.get(runner.id);
    byId.set(runner.id, prev ? mergeDuplicateRunners(prev, runner) : runner);
  }
  return [...byId.values()];
}

export async function fetchRemoteSessionsSnapshot(
  previous?: SessionList,
  localOnly: boolean | 'live' = false,
  signal?: AbortSignal,
  forceLocalRefresh = false,
): Promise<RemoteSessionsSnapshotResult> {
  const params = new URLSearchParams();
  if (localOnly) params.set('osmat_local', localOnly === 'live' ? 'live' : '1');
  if (forceLocalRefresh) params.set('osmat_refresh', '1');
  const query = params.toString();
  const path = `/v3/remote/sessions${query ? `?${query}` : ''}`;
  const res = await fetchRemoteJson<Record<string, unknown>>(path, { signal: remoteRequestSignal(signal, 22_000) });
  if (!res.ok || !res.data) {
    if (res.errorCode === 'AGENTHUB_NOT_CONFIGURED') {
      return { configured: false, cursor: 0, runners: [], sessions: [] };
    }
    return {
      configured: true, cursor: 0, runners: [], sessions: [],
      error: res.errorMessage ?? res.errorCode ?? '无法拉取远端会话',
      gateway: {
        state: 'unavailable', status: res.status, error: res.errorCode, message: res.errorMessage,
        authError: res.status === 401 || res.status === 403,
        ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
      },
    };
  }
  return parseRemoteSessionsSnapshotData(res.data, previous);
}

export function parseRemoteSessionsSnapshotData(
  raw: Record<string, unknown>,
  previous?: SessionList,
): RemoteSessionsSnapshotResult {
  const rawRunners = Array.isArray(raw.runners) ? (raw.runners as Array<Record<string, unknown>>) : [];
  const runners: RemoteRunnerInfo[] = dedupeParsedRunners(
    rawRunners
      .filter((r) => typeof r.runner_id === 'string' || typeof r.id === 'string')
      .map((r) => parseRemoteRunner(r)),
  );

  const runnerMap = new Map(runners.map((r) => [r.id, r]));
  const rawSessions = Array.isArray(raw.sessions) ? (raw.sessions as Array<Record<string, unknown>>) : [];
  const sessions: RemoteSessionInfo[] = [];
  for (const s of rawSessions) {
    const binding = s.binding && typeof s.binding === 'object' ? (s.binding as Record<string, unknown>) : null;
    const hubSessionId = String(binding?.hub_session_id ?? s.hub_session_id ?? s.hubSessionId ?? '');
    if (!hubSessionId) continue;
    const runnerId = String(s.runner_id ?? s.runnerId ?? '');
    const runner = runnerMap.get(runnerId);
    const workspacePath = String(binding?.workspace_path ?? s.workspace_path ?? '');
    const wsLabel = runner?.workspaceLabels[workspacePath] || workspacePath.split(/[/\\]/).filter(Boolean).pop() || '';
    const bindingTitle = typeof binding?.title === 'string' && binding.title.trim() ? binding.title.trim() : '';
    const rawTitle = typeof s.title === 'string' && s.title.trim() ? s.title.trim() : '';
    const explicitRaw = [bindingTitle, rawTitle].find(title => title && !title.startsWith('[附件')) || bindingTitle || rawTitle;
    const fallbackTitle = wsLabel ? `${wsLabel} · ${hubSessionId.slice(-6)}` : hubSessionId;
    const explicitTitle = sanitizeSessionTitle(explicitRaw, '');
    const rawExec = String(binding?.execution_state ?? s.execution_state ?? s.executionState ?? 'unknown');
    sessions.push({
      hubSessionId,
      gatewayHistory: s.gateway_history === true,
      composer: parseSharedComposer(s.composer),
      runnerId,
      title: explicitTitle || fallbackTitle,
      hasExplicitTitle: !!explicitTitle && !explicitRaw.startsWith('[附件'),
      agent: String(s.provider ?? s.agent ?? 'agent'),
      workspacePath,
      // Keep raw `unknown` until `enrichSessionsWithRunners` promotes live discovery candidate state
      executionState: rawExec || 'unknown',
      controlConnected: Boolean(binding?.control_connected ?? s.control_connected ?? s.controlConnected),
      hostGeneration: String(binding?.host_generation ?? s.host_generation ?? s.hostGeneration ?? runner?.hostGeneration ?? ''),
      online: s.online !== undefined ? Boolean(s.online) : Boolean(runner?.online),
      providerSessionId:
        typeof binding?.provider_session_id === 'string'
          ? binding.provider_session_id
          : typeof s.provider_session_id === 'string'
            ? s.provider_session_id
            : undefined,
      parentProviderSessionId: parseParentProviderSessionId(binding) ?? parseParentProviderSessionId(s),
      currentTurnId: typeof binding?.current_turn_id === 'string' ? binding.current_turn_id : null,
      model: typeof s.model === 'string' ? s.model : undefined,
      totalTokens: typeof s.total_tokens === 'number' ? s.total_tokens : undefined,
      lastActivityAtMs: typeof s.last_activity_at_ms === 'number' ? s.last_activity_at_ms : undefined,
      desktopActive: typeof s.desktop_active === 'boolean' ? s.desktop_active : undefined,
    });
  }

  const gateway = parseSnapshotGateway(raw);
  if (gateway?.state === 'unavailable' && gateway.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
  const cursor = gateway?.state === 'unavailable' ? 0 : typeof raw.cursor === 'number' ? raw.cursor : 0;
  if (gateway) {
    const list = { cursor, runners, sessions };
    return { configured: true, gateway, ...(previous ? retainMissingSessions(list, previous, gateway.state) : list) };
  }
  return {
    configured: true,
    cursor,
    archives: (raw.archives ?? null) as RemoteSessionsSnapshot['archives'],
    runners,
    sessions,
  };
}

export function fetchRemoteRunnerHello(runnerId: string, signal?: AbortSignal, localOnly = false) {
  return fetchRemoteRunnerHelloWithParser(runnerId, parseRemoteRunner, signal, localOnly);
}

export async function fetchRemoteSessionDetail(runnerId: string, hubSessionId: string, signal?: AbortSignal, gateway = false, lowPriority = false) {
  return fetchRemoteJson<RemoteSessionDetail & { local_direct?: boolean }>(
    `/v3/remote/sessions/${encodeURIComponent(runnerId)}/${encodeURIComponent(hubSessionId)}${gateway ? '?osmat_gateway=1' : ''}`,
    { signal: remoteRequestSignal(signal), ...(lowPriority ? { priority: 'low' } as RequestInit : {}) },
  );
}

export async function fetchRemoteUsageSummary(period: UsagePeriod, force = false, signal?: AbortSignal) {
  return fetchRemoteJson<RemoteUsageSummaryResponse>(
    `/v3/remote/usage/summary?period=${encodeURIComponent(period)}${force ? '&force=1' : ''}`,
    signal ? { signal } : undefined,
  );
}

export async function fetchRemoteRunnerUsage(runnerId: string, period: UsagePeriod, force = false, signal?: AbortSignal) {
  return fetchRemoteJson<RemoteRunnerUsageResponse>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/usage?period=${encodeURIComponent(period)}${force ? '&force=1' : ''}`,
    signal ? { signal } : undefined,
  );
}

export async function fetchRemoteRunnerCapabilities(runnerId: string, force = false, signal?: AbortSignal) {
  return fetchRemoteJson<RemoteCapabilitiesResponse>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/capabilities${force ? '?force=1' : ''}`,
    signal ? { signal } : undefined,
  );
}

export async function fetchRemotePlugins(runnerId?: string, force = false, signal?: AbortSignal) {
  const qs = [runnerId ? `runner=${encodeURIComponent(runnerId)}` : '', force ? 'force=1' : ''].filter(Boolean).join('&');
  return fetchRemoteJson<RemotePluginsResponse>(`/v3/remote/plugins${qs ? `?${qs}` : ''}`, signal ? { signal } : undefined);
}

export async function toggleRemotePlugin(pluginId: string, enabled: boolean) {
  return fetchRemoteJson<Record<string, unknown>>(`/v3/remote/plugins/${encodeURIComponent(pluginId)}/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
}

export async function runRemotePluginAction(runnerId: string, payload: Record<string, unknown>) {
  return fetchRemoteJson<Record<string, unknown>>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/plugins/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function exceedsUtf8Bytes(payload: string, maxBytes = MAX_REMOTE_COMMAND_BYTES) {
  return payload.length > maxBytes || (payload.length > maxBytes / 3 && new Blob([payload]).size > maxBytes);
}

export function deliveredQuestionId(status: unknown, result?: Record<string, unknown>): string | undefined {
  if (status === 'accepted' && result?.response_sent === true && typeof result.question_id === 'string') {
    return result.question_id;
  }
}

export async function dispatchRemoteCommand(
  runnerId: string,
  hubSessionId: string,
  hostGeneration: string | null,
  command: Record<string, unknown>,
  clientCmdId = makeClientCmdId(),
  signal?: AbortSignal,
) {
  const payload = JSON.stringify({
    client_cmd_id: clientCmdId,
    hub_session_id: hubSessionId,
    host_generation: hostGeneration,
    command,
  });
  if (exceedsUtf8Bytes(payload)) {
    return { ok: false, status: 413, data: null, errorCode: 'payload_too_large', errorMessage: '远端单条消息的附件总量过大，请移除部分附件后重试', outcome: 'not_delivered' as const, clientCmdId };
  }
  if (isBrowserOffline()) {
    return { ok: false, status: 0, data: null, errorCode: 'network_offline', errorMessage: formatRemoteErrorCode('network_offline'), outcome: 'not_delivered' as const, clientCmdId };
  }
  if (signal?.aborted) {
    return { ok: false, status: 0, data: null, errorCode: 'request_aborted', errorMessage: formatRemoteErrorCode('request_aborted'), outcome: 'not_delivered' as const, clientCmdId };
  }
  const result = await fetchRemoteJson<{
    receipt?: RemoteEvent['payload']['receipt'];
    hub_session_id?: string;
    status?: string;
    client_cmd_id?: string;
    indeterminate?: boolean;
    error?: string;
  }>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal,
    ...(!exceedsUtf8Bytes(payload, 60 * 1024) ? { keepalive: true } : {}),
  }).catch(() => null);
  return classifyRemoteCommandResult({
    result,
    command,
    hubSessionId,
    clientCmdId,
    deliveredQuestionId,
  });
}

export interface AgentHubFcmStatusResponse {
  enabled: boolean;
  registered_devices: number;
}

export async function fetchAgentHubFcmStatus() {
  return fetchRemoteJson<AgentHubFcmStatusResponse>('/v3/remote/push/fcm/status');
}

export async function registerAgentHubFcmToken(payload: {
  token: string;
  device_label?: string;
  platform?: string;
}) {
  return fetchRemoteJson<{ ok: boolean; enabled: boolean; registered_devices: number }>(
    '/v3/remote/push/fcm/register',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export async function unregisterAgentHubFcmToken(token: string) {
  return fetchRemoteJson<{ ok: boolean; removed: boolean; registered_devices: number }>(
    '/v3/remote/push/fcm/unregister',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    },
  );
}

export async function sendAgentHubFcmTestPush() {
  return fetchRemoteJson<{ ok: boolean; sent?: number; failed?: number; pruned?: number; registered_devices?: number }>(
    '/v3/remote/push/fcm/test',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
}

export async function browseRemoteFsDirs(runnerId: string, path?: string, signal?: AbortSignal) {
  const qs = path ? `?path=${encodeURIComponent(path)}` : '';
  return fetchRemoteJson<RemoteFsDirsResponse>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/dirs${qs}`, { signal: remoteRequestSignal(signal) });
}

const MISSING_ROUTE_404_CODE_RE = /^(?:HTTP_404|INVALID_JSON|not_found|route_not_found|unsupported_endpoint|not_implemented|unsupported|unknown_action|invalid_action)$/i;

export async function fetchSessionFiles(
  runnerId: string, hubSessionId: string, action: 'list' | 'read', path: string, signal?: AbortSignal,
) {
  const result = await fetchRemoteJson<{
    entries?: { name: string; path: string; isDir: boolean; sizeBytes: number }[];
    content?: string;
    truncated: boolean;
  }>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hub_session_id: hubSessionId, action, path }),
    signal: remoteRequestSignal(signal),
  });
  if (result.ok && result.data) return result.data;
  const errorCode = result.errorCode?.trim();
  if (
    result.status === 501 ||
    errorCode === 'unsupported_host_rpc_action' ||
    (result.status === 404 && (!errorCode || MISSING_ROUTE_404_CODE_RE.test(errorCode)))
  ) {
    throw new Error('当前网关或工作站不支持项目文件，请升级后重试');
  }
  switch (errorCode) {
    case 'session_not_bound': throw new Error('请先连接该远端会话，再查看项目文件');
    case 'binary_file': throw new Error('仅支持预览 UTF-8 文本文件');
    case 'workspace_path_forbidden':
    case 'workspace_permission_denied': throw new Error('无权访问该项目路径');
    case 'runner_offline': throw new Error('工作站已离线，重新连接后可查看项目文件');
    default: throw new Error(result.errorMessage || '无法读取工作站文件');
  }
}

export async function createRemoteFsDir(runnerId: string, parentPath: string, name: string, signal?: AbortSignal) {
  return fetchRemoteJson<{ ok: boolean; created_path?: string; error?: string }>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/mkdir`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: remoteRequestSignal(signal),
      body: JSON.stringify({ path: parentPath, name }),
    },
  );
}

export async function selectRemoteFsWorkspace(runnerId: string, path: string, signal?: AbortSignal) {
  return fetchRemoteJson<{ ok: boolean; workspace_id?: string; label?: string; display_path?: string; error?: string }>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/select`,
    {
      signal: remoteRequestSignal(signal),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    },
  );
}
