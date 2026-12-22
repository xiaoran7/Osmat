/**
 * Real AgentHub Remote v3 HTTP + SSE Client (`agenthubRemoteClient.ts`).
 * Delegates resilient SSE, `parseDirectSseBatch`, `fetchSessionEventsSince`, `extractReadyRunnerIds`,
 * `extractSnapshotBindingUpdates`, and transcript folding to `@xiaoran7/agenthub-remote-core`.
 * Works identically on Desktop Server and Android Loopback.
 * Author: Tanner
 */
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import {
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
  followContentStream,
  mergeMonotonicEvents,
  parseDirectSseBatch,
  reviveContentStreams,
  type DirectSseBatchResult,
  type RemoteEventsBatchResponse,
  type SnapshotBindingUpdate,
  type StreamFrame,
} from '@xiaoran7/agenthub-remote-core/transport';
import {
  resolveHubApiUrl,
  resolveLoopbackStreamAuthHeaders,
  withAndroidLoopbackAuth,
} from '../state/productApiClient';
import {
  formatRemoteErrorCode,
  parseRunnerHelloData,
  toCoreRemoteEvent,
  trimSupersededEvents,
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
import { sanitizeSessionTitle } from './agenthubSessionTree';
import { createGuardedStreamFetch } from './remoteStreamGuard';
import { dispatchPlatformAuthExpired, isPlatformGatewayBuild } from './platformGateway';
import type { SharedComposer } from './composerPermissions';

export * from './agenthubRemoteFold';
export {
  computeResumeStartCursor,
  extractReadyRunnerIds,
  extractSnapshotBindingUpdates,
  fetchSessionEventsSince,
  formatCacheHitRate,
  formatCompactTokens,
  formatOutputSpeed,
  formatThroughputFloor,
  formatUsd,
  parseDirectSseBatch,
  type DirectSseBatchResult,
  type RemoteEventsBatchResponse,
  type SnapshotBindingUpdate,
  type StreamFrame,
};

export function reviveRemoteStreams(staleThresholdMs = 20_000): boolean {
  return reviveContentStreams({ staleThresholdMs });
}

export function mergeTranscriptEvents(history: RemoteEventEnvelope[], incoming: RemoteEventEnvelope[], after: number) {
  return mergeMonotonicEvents(history as RemoteEvent[], incoming as RemoteEvent[], after).nextEvents as RemoteEventEnvelope[];
}

export function makeClientCmdId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `osmat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchRemoteJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: T | null; errorCode?: string; errorMessage?: string }> {
  const url = resolveHubApiUrl(path);
  const reqInit: RequestInit = { credentials: init.credentials ?? 'same-origin', ...(init.signal ? init : { ...init, signal: AbortSignal.timeout(30_000) }) };
  const res = await fetch(url, withAndroidLoopbackAuth(url, reqInit));
  if (res.status === 401 && isPlatformGatewayBuild()) dispatchPlatformAuthExpired();
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    return { ok: false, status: res.status, data: null, errorCode: `HTTP_${res.status}`, errorMessage: `网关未返回 JSON 响应 (HTTP ${res.status})` };
  }
  const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!raw) return { ok: false, status: res.status, data: null, errorCode: 'INVALID_JSON', errorMessage: '解析网关响应失败' };
  if (!res.ok) {
    const code = String(raw.error ?? raw.code ?? `HTTP_${res.status}`);
    const fallback = typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim() : code;
    return { ok: false, status: res.status, data: null, errorCode: code, errorMessage: formatRemoteErrorCode(code, fallback) };
  }
  return { ok: true, status: res.status, data: raw as unknown as T };
}

export async function requestRemoteV3Json<T>(
  path: string,
  body?: unknown,
  timeoutMs?: number,
  _userId?: string,
  signal?: AbortSignal,
  options?: { keepalive?: boolean },
): Promise<T> {
  const fullPath = path.startsWith('/v3/remote') ? path : `/v3/remote${path.startsWith('/') ? path : `/${path}`}`;
  const reqSignal = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs))
    : signal;
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload !== undefined && fullPath.endsWith('/queue') && exceedsUtf8Bytes(payload)) {
    throw new Error('payload_too_large');
  }
  const useKeepalive = payload !== undefined
    && (options?.keepalive ?? (fullPath.endsWith('/queue') && (!body || typeof body !== 'object' || (body as { action?: unknown }).action !== 'list')))
    && shouldUseKeepalive(payload);
  const init: RequestInit = payload !== undefined
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal: reqSignal, ...(useKeepalive ? { keepalive: true } : {}) }
    : { method: 'GET', signal: reqSignal };
  const res = await fetchRemoteJson<T>(fullPath, init);
  if (!res.ok || res.data === null) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('authentication_required');
    }
    throw new Error(res.errorCode || `HTTP_${res.status}`);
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
    ...(raw.permissionMode === 'auto' || raw.permissionMode === 'bypassPermissions' ? { permissionMode: raw.permissionMode } : {}),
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
type GatewayState = 'pending' | 'unavailable' | 'partial';

// An incomplete list only describes the rows it contains. A local binding may also
// replace a gateway alias for the same native session.
export function retainMissingSessions(current: SessionList, previous: SessionList, state: GatewayState) {
  const offline = state === 'unavailable';
  const present = new Set(current.runners.map(runner => runner.id));
  const runners = [...current.runners];
  for (const runner of previous.runners) {
    if (!present.has(runner.id)) {
      runners.push(offline ? { ...runner, online: false, hasFullDiscovery: false } : runner);
    }
  }
  const hubKey = (item: RemoteSessionInfo) => `${item.runnerId}::${item.hubSessionId}`;
  const nativeKey = (item: RemoteSessionInfo) => `${item.runnerId}::${item.providerSessionId?.toLowerCase()}`;
  const sessions = current.sessions.map(item => ({ ...item }));
  const byHub = new Map(sessions.map(item => [hubKey(item), item]));
  const byNative = new Map(sessions.filter(item => item.providerSessionId).map(item => [nativeKey(item), item]));
  for (const old of previous.sessions) {
    const fresh = byHub.get(hubKey(old)) ?? (old.providerSessionId && byNative.get(nativeKey(old)));
    if (!fresh) {
      sessions.push(offline ? { ...old, online: false, controlConnected: false } : old);
      continue;
    }
    if (!fresh.hasExplicitTitle && old.hasExplicitTitle) {
      fresh.title = old.title;
      fresh.hasExplicitTitle = true;
    }
    fresh.lastActivityAtMs ??= old.lastActivityAtMs;
    if (fresh.hubSessionId === old.hubSessionId) {
      if (fresh.composer === undefined) fresh.composer = old.composer;
      if (state === 'pending') fresh.gatewayHistory ||= old.gatewayHistory;
    }
  }
  return { runners, sessions, cursor: previous.cursor };
}

export async function fetchRemoteSessionsSnapshot(
  previous?: SessionList,
  localOnly: boolean | 'live' = false,
  signal?: AbortSignal,
): Promise<RemoteSessionsSnapshot & { gateway?: GatewayState }> {
  const path = '/v3/remote/sessions' + (localOnly ? `?osmat_local=${localOnly === 'live' ? 'live' : '1'}` : '');
  const deadline = AbortSignal.timeout(22_000);
  const res = await fetchRemoteJson<Record<string, unknown>>(path, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if (!res.ok || !res.data) {
    if (res.errorCode === 'AGENTHUB_NOT_CONFIGURED') {
      return { configured: false, cursor: 0, runners: [], sessions: [] };
    }
    return {
      configured: true,
      cursor: 0,
      runners: [],
      sessions: [],
      error: res.errorMessage ?? res.errorCode ?? '无法拉取远端会话',
    };
  }
  const raw = res.data;
  const rawRunners = Array.isArray(raw.runners) ? (raw.runners as Array<Record<string, unknown>>) : [];
  const runners: RemoteRunnerInfo[] = rawRunners
    .filter((r) => typeof r.runner_id === 'string' || typeof r.id === 'string')
    .map(r => parseRemoteRunner(r));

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
      currentTurnId:
        typeof binding?.current_turn_id === 'string' || binding?.current_turn_id === null
          ? (binding.current_turn_id as string | null)
          : undefined,
      model: typeof s.model === 'string' ? s.model : undefined,
      totalTokens: typeof s.total_tokens === 'number' ? s.total_tokens : undefined,
      lastActivityAtMs: typeof s.last_activity_at_ms === 'number' ? s.last_activity_at_ms : undefined,
      desktopActive: typeof s.desktop_active === 'boolean' ? s.desktop_active : undefined,
    });
  }

  const gateway = raw.gateway_pending === true ? 'pending' : raw.gateway_unavailable === true ? 'unavailable'
    : raw.has_more === true || raw.truncated === true ? 'partial' : undefined;
  const cursor = typeof raw.cursor === 'number' ? raw.cursor : 0;
  if (gateway) {
    const list = { cursor, runners, sessions };
    return { configured: true, gateway, ...(previous ? retainMissingSessions(list, previous, gateway) : list) };
  }
  return {
    configured: true,
    cursor,
    archives: (raw.archives ?? null) as RemoteSessionsSnapshot['archives'],
    runners,
    sessions,
  };
}

export async function fetchRemoteRunnerHello(runnerId: string, signal?: AbortSignal, localOnly = false) {
  const res = await fetchRemoteJson<Record<string, unknown>>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/hello` + (localOnly ? '?osmat_local=1' : ''),
    { signal },
  );
  if (!res.ok || !res.data) {
    return { ok: false as const, status: res.status, runner: null, errorCode: res.errorCode, errorMessage: res.errorMessage };
  }
  const runner = parseRemoteRunner(res.data, runnerId);
  return { ok: true as const, status: res.status, runner };
}

function historySignal(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function fetchRemoteSessionDetail(runnerId: string, hubSessionId: string, signal?: AbortSignal, gateway = false, lowPriority = false) {
  return fetchRemoteJson<RemoteSessionDetail & { local_direct?: boolean }>(
    `/v3/remote/sessions/${encodeURIComponent(runnerId)}/${encodeURIComponent(hubSessionId)}${gateway ? '?osmat_gateway=1' : ''}`,
    { signal: historySignal(signal), ...(lowPriority ? { priority: 'low' } as RequestInit : {}) },
  );
}

export async function fetchRemoteUsageSummary(period: UsagePeriod, force = false) {
  return fetchRemoteJson<RemoteUsageSummaryResponse>(
    `/v3/remote/usage/summary?period=${encodeURIComponent(period)}${force ? '&force=1' : ''}`,
  );
}

export async function fetchRemoteRunnerUsage(runnerId: string, period: UsagePeriod, force = false) {
  return fetchRemoteJson<RemoteRunnerUsageResponse>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/usage?period=${encodeURIComponent(period)}${force ? '&force=1' : ''}`,
  );
}

export async function fetchRemoteRunnerCapabilities(runnerId: string, force = false) {
  return fetchRemoteJson<RemoteCapabilitiesResponse>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/capabilities${force ? '?force=1' : ''}`,
  );
}

export async function fetchRemotePlugins(runnerId?: string) {
  const qs = runnerId ? `?runner=${encodeURIComponent(runnerId)}` : '';
  return fetchRemoteJson<RemotePluginsResponse>(`/v3/remote/plugins${qs}`);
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

export const MAX_KEEPALIVE_BYTES = 60 * 1024;

function exceedsUtf8Bytes(payload: string, maxBytes = MAX_REMOTE_COMMAND_BYTES) {
  return payload.length > maxBytes || (payload.length > maxBytes / 3 && new Blob([payload]).size > maxBytes);
}

export function shouldUseKeepalive(payload: string): boolean {
  return !exceedsUtf8Bytes(payload, MAX_KEEPALIVE_BYTES);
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
    return { ok: false, status: 413, data: null, errorCode: 'payload_too_large', errorMessage: '远端单条消息的附件总量过大，请移除部分附件后重试' };
  }
  const result = await fetchRemoteJson<{
    receipt?: RemoteEvent['payload']['receipt'];
    hub_session_id?: string;
    status?: string;
    client_cmd_id?: string;
  }>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal,
    ...(shouldUseKeepalive(payload) ? { keepalive: true } : {}),
  }).catch(() => null);
  if (!result || (!result.ok && (result.status >= 500 || result.status === 408 || result.status < 400))) {
    return { ok: false, status: result?.status ?? 0, data: null, errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。' };
  }
  const receipt = result.data?.receipt;
  if (receipt?.status === 'indeterminate') {
    return { ...result, ok: false, errorCode: 'indeterminate', errorMessage: formatRemoteErrorCode('indeterminate') };
  }
  if (receipt?.status === 'rejected' || receipt?.status === 'failed' ||
      (command.action === 'resolve_approval' && receipt?.result?.response_sent === false)) {
    const errorCode = receipt.code || 'command_rejected';
    return { ...result, ok: false, errorCode, errorMessage: formatRemoteErrorCode(errorCode) };
  }
  return result;
}

export async function fetchRemoteEventsPage(
  runnerId: string,
  hubSessionId: string,
  after = 0,
  epoch?: string,
  signal?: AbortSignal,
  localHints?: { provider?: string; providerSessionId?: string; snapshotOnly?: boolean },
  gateway = false,
  lowPriority = false,
) {
  const qs = new URLSearchParams({ runner: runnerId, hub: hubSessionId, limit: '1000' });
  if (gateway) qs.set('osmat_gateway', '1');
  if (localHints?.snapshotOnly) qs.set('osmat_snapshot', '1');
  if (after > 0) qs.set('after', String(after));
  if (epoch) qs.set('epoch', epoch);
  if (after === 0 && localHints?.provider) qs.set('provider', localHints.provider);
  if (after === 0 && localHints?.providerSessionId) qs.set('native_id', localHints.providerSessionId);
  return fetchRemoteJson<RemoteEventsBatchResponse & { cursor?: number; local_direct?: boolean }>(
    `/v3/remote/events?${qs.toString()}`,
    { signal: historySignal(signal), ...(lowPriority ? { priority: 'low' } as RequestInit : {}) },
  );
}

/**
 * Paginates `/v3/remote/events` through `@xiaoran7/agenthub-remote-core/transport`
 * (`fetchSessionEventsSince`) so `has_more` pages, byte-budget snapshot collapses,
 * and `truncated` resets stay permanently aligned with AgentHub Gateway.
 */
export async function fetchRemoteEvents(
  runnerId: string,
  hubSessionId: string,
  after = 0,
  options?: {
    existingEvents?: ReadonlyArray<RemoteEventEnvelope>;
    gateway?: boolean;
    lowPriority?: boolean;
    epoch?: string;
    resume?: RemoteSessionDetail['resume'];
    signal?: AbortSignal;
    provider?: string;
    providerSessionId?: string;
    onPage?: (events: RemoteEventEnvelope[], cursor: number) => void;
  },
): Promise<{
  ok: boolean;
  status: number;
  data: { events: RemoteEventEnvelope[]; cursor: number; serverCursor: number; truncatedReset: boolean } | null;
  errorCode?: string;
  errorMessage?: string;
}> {
  let accumulated: RemoteEvent[] = (options?.existingEvents ?? []).map(toCoreRemoteEvent);
  let lastStatus = 200;
  let lastServerCursor = 0;
  const errState: {
    failedRes: { status: number; errorCode?: string; errorMessage?: string } | null;
  } = { failedRes: null };

  try {
    const result = await fetchSessionEventsSince({
      requestPage: async (pageAfter) => {
        if (pageAfter > after && !options?.signal?.aborted) {
          options?.onPage?.(accumulated as RemoteEventEnvelope[], pageAfter);
        }
        const res = await fetchRemoteEventsPage(
          runnerId,
          hubSessionId,
          pageAfter,
          options?.epoch,
          options?.signal,
          pageAfter === 0
            ? { provider: options?.provider, providerSessionId: options?.providerSessionId }
            : undefined,
          options?.gateway,
          options?.lowPriority,
        );
        lastStatus = res.status;
        if (!res.ok || !res.data) {
          errState.failedRes = { status: res.status, errorCode: res.errorCode, errorMessage: res.errorMessage };
          throw new Error(res.errorCode || `HTTP_${res.status}`);
        }
        if (!res.data.truncated && (res.data.has_more || res.data.events?.length >= 1000)
            && !res.data.events?.some(event => event.cursor > pageAfter)) {
          throw new Error('history_cursor_stalled');
        }
        if (typeof res.data.cursor === 'number' && res.data.cursor > lastServerCursor) {
          lastServerCursor = res.data.cursor;
        }
        return {
          events: Array.isArray(res.data.events)
            ? res.data.events.map((e) => toCoreRemoteEvent(e as unknown as RemoteEventEnvelope))
            : [],
          truncated: res.data.truncated,
          has_more: res.data.has_more,
        };
      },
      getAccumulated: () => accumulated,
      setAccumulated: (next) => {
        accumulated = next;
      },
      startCursor: after,
      pageLimit: 1000,
      resume: options?.resume,
      isStopped: () => Boolean(options?.signal?.aborted),
    });

    const trimmed = trimSupersededEvents(accumulated);
    // Keep session `cursor` strictly bound to HTTP-verified `nextHttpCursor` (never global `lastServerCursor`)
    // so an empty poll or out-of-order SSE frame can never skip an in-flight `history/snapshot`.
    const httpCursor = result.nextHttpCursor;
    const serverCursor = Math.max(httpCursor, lastServerCursor);
    return {
      ok: true,
      status: lastStatus,
      data: {
        events: trimmed as unknown as RemoteEventEnvelope[],
        cursor: httpCursor,
        serverCursor,
        truncatedReset: result.truncatedReset,
      },
    };
  } catch (err) {
    if (errState.failedRes) {
      return {
        ok: false,
        status: errState.failedRes.status,
        data: null,
        errorCode: errState.failedRes.errorCode,
        errorMessage: errState.failedRes.errorMessage,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 502,
      data: null,
      errorCode: 'REMOTE_EVENTS_FAILED',
      errorMessage: formatRemoteErrorCode(msg, msg),
    };
  }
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

export async function browseRemoteFsDirs(runnerId: string, path?: string) {
  const qs = path ? `?path=${encodeURIComponent(path)}` : '';
  return fetchRemoteJson<RemoteFsDirsResponse>(`/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/dirs${qs}`);
}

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
    signal,
  });
  if (result.ok && result.data) return result.data;
  if (result.status === 404 || result.status === 501 || result.errorCode === 'unsupported_host_rpc_action') {
    throw new Error('当前网关或工作站不支持项目文件，请升级后重试');
  }
  switch (result.errorCode) {
    case 'session_not_bound': throw new Error('请先连接该远端会话，再查看项目文件');
    case 'binary_file': throw new Error('仅支持预览 UTF-8 文本文件');
    case 'workspace_path_forbidden':
    case 'workspace_permission_denied': throw new Error('无权访问该项目路径');
    case 'runner_offline': throw new Error('工作站已离线，重新连接后可查看项目文件');
    default: throw new Error(result.errorMessage || '无法读取工作站文件');
  }
}

export async function createRemoteFsDir(runnerId: string, parentPath: string, name: string) {
  return fetchRemoteJson<{ ok: boolean; created_path?: string; error?: string }>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/mkdir`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: parentPath, name }),
    },
  );
}

export async function selectRemoteFsWorkspace(runnerId: string, path: string) {
  return fetchRemoteJson<{ ok: boolean; workspace_id?: string; label?: string; display_path?: string; error?: string }>(
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/fs/select`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    },
  );
}

function extractFrameCursorNum(frame: StreamFrame): number {
  if (frame.id) {
    const idNum = Number(frame.id);
    if (Number.isSafeInteger(idNum) && idNum > 0) return idNum;
  }
  if (!frame.data) return 0;
  try {
    const parsed = JSON.parse(frame.data) as { cursor?: unknown };
    if (typeof parsed.cursor === 'number' && Number.isSafeInteger(parsed.cursor) && parsed.cursor > 0) {
      return parsed.cursor;
    }
  } catch {
    // ignore non-JSON frame
  }
  return 0;
}

/**
 * Opens a resilient shared SSE stream via `@xiaoran7/agenthub-remote-core/transport` (`followContentStream`).
 */
export function subscribeRemoteStream(
  afterCursor: number,
  onEvent: (env: RemoteEventEnvelope) => void,
  onStatus?: (state: 'connected' | 'disconnected') => void,
  onResync?: () => void,
  onBindingUpdates?: (updates: SnapshotBindingUpdate[]) => void,
  onReadyRunners?: (runnerIds: string[]) => void,
  onFrames?: (frames: readonly StreamFrame[]) => void,
  getFloorCursor?: () => number,
): () => void {
  const fullStreamUrl = resolveHubApiUrl('/v3/remote/stream');
  const streamSuffix = '/v3/remote/stream';
  const gatewayBase = fullStreamUrl.endsWith(streamSuffix)
    ? fullStreamUrl.slice(0, -streamSuffix.length)
    : '';
  const unsub = followContentStream({
    gatewayBase,
    streamPath: streamSuffix,
    event: '*',
    initialAfter: afterCursor > 0 ? afterCursor : undefined,
    headers: (): Record<string, string> => resolveLoopbackStreamAuthHeaders(fullStreamUrl),
    fetchImpl: createGuardedStreamFetch(),
    onConnected(connected) {
      onStatus?.(connected ? 'connected' : 'disconnected');
    },
    onChange(frames) {
      if (!frames || frames.length === 0) {
        onResync?.();
        return;
      }
      onFrames?.(frames);
      if (onReadyRunners && frames.some(f => f.data && f.data.includes('"ready"'))) {
        const readyIds = extractReadyRunnerIds(frames);
        if (readyIds.length > 0) onReadyRunners(readyIds);
      }
      if (onBindingUpdates && frames.some(f => f.data && f.data.includes('"binding"'))) {
        const floorCursor = getFloorCursor?.() ?? 0;
        const freshFrames = floorCursor > 0 ? frames.filter(frame => {
          const cursor = extractFrameCursorNum(frame);
          return cursor === 0 || cursor > floorCursor;
        }) : frames;
        const updates = extractSnapshotBindingUpdates(freshFrames);
        if (updates.length > 0) onBindingUpdates(updates);
      }
      for (const frame of frames) {
        if (!frame.data) continue;
        try {
          const parsed = JSON.parse(frame.data) as Record<string, unknown>;
          const frameCursor = frame.id ? Number(frame.id) : NaN;
          const cursor =
            typeof parsed.cursor === 'number'
              ? parsed.cursor
              : Number.isSafeInteger(frameCursor) && frameCursor >= 0
                ? frameCursor
                : 0;
          if (cursor > 0 || (parsed.payload && typeof parsed.payload === 'object')) {
            onEvent({
              cursor,
              runner_id: String(parsed.runner_id ?? ''),
              payload: (
                parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : parsed
              ) as Record<string, unknown>,
            });
          }
        } catch {
          // Ignore heartbeat / non-JSON comment payloads
        }
      }
    },
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onTokenReady = () => {
      reviveRemoteStreams(0);
    };
    window.addEventListener('osmat:hub-token-ready', onTokenReady);
    return () => {
      window.removeEventListener('osmat:hub-token-ready', onTokenReady);
      unsub();
    };
  }
  return unsub;
}
