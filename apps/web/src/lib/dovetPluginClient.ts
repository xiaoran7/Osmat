/**
 * Osmat v2.5.2 — Web API Client for Built-in Dovet Relay v2 Plugin (`/v1/plugins/dovet/*`).
 * Routes all requests through Osmat's server proxy so relay auth codes never leave the backend.
 * Author: Tanner
 */
import type {
  DovetChannelRecord,
  DovetChannelUpsertInput,
  DovetDeliverResult,
  DovetLiveStreamEvent,
  DovetMessagesPage,
  DovetPluginConfigPatch,
  DovetProbeResult,
  DovetPullWorkspaceResult,
  DovetRoomSummary,
  PublicDovetPluginConfig,
} from '@osmat/protocol';
import {
  getAndroidLoopbackToken,
  getDesktopHubToken,
  isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl,
  isDesktopLocalHubRequestUrl,
  resolveHubApiUrl,
  withAndroidLoopbackAuth,
} from '../state/productApiClient';

function appendLocalHubTokenIfNeeded(url: string): string {
  let token = '';
  if (isAndroidLoopbackRequestUrl(url)) {
    token = getAndroidLoopbackToken();
  } else if (!isAndroidLoopbackHostRuntime() && isDesktopLocalHubRequestUrl(url)) {
    token = getDesktopHubToken();
  }
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}osmat_token=${encodeURIComponent(token)}`;
}

export const DEFAULT_DOVET_PUBLIC_CONFIG: PublicDovetPluginConfig = {
  enabled: false,
  serverUrl: '',
  effectiveServerUrl: '',
  hasAuthCode: false,
  authCodePreview: '',
  defaultRoom: 'osmat',
  senderId: 'osmat',
  senderName: 'Osma',
  autoDiscoverLocalConfig: true,
  enableAgentTools: true,
  configSource: 'default',
};

export interface DovetRequestOptions {
  signal?: AbortSignal;
}

export interface DovetApiOutcome<T> {
  ok: boolean;
  status: number;
  data: T | null;
  code?: string;
  message?: string;
}

async function fetchDovetJson<T>(path: string, init: RequestInit = {}): Promise<DovetApiOutcome<T>> {
  const url = resolveHubApiUrl(path);
  const timeoutMs = /\/(?:upload|deliver-workspace-file|pull-to-workspace)/.test(path) ? 180_000 : 20_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    const res = await fetch(url, withAndroidLoopbackAuth(url, { ...init, signal }));
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw) {
      return { ok: false, status: res.status, data: null, code: `HTTP_${res.status}`, message: `HTTP ${res.status}` };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: raw as unknown as T,
        code: String(raw.code ?? raw.error ?? `HTTP_${res.status}`),
        message: String(raw.message ?? raw.error ?? `HTTP ${res.status}`),
      };
    }
    return { ok: true, status: res.status, data: raw as unknown as T };
  } catch (err) {
    const aborted = Boolean(init.signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
    return {
      ok: false,
      status: 0,
      data: null,
      code: aborted ? 'ABORTED' : 'NETWORK_ERROR',
      message: aborted ? '请求已取消' : (err instanceof Error ? err.message : '网络请求失败'),
    };
  }
}

export async function fetchDovetPluginConfig(): Promise<PublicDovetPluginConfig | null> {
  const res = await fetchDovetJson<{ ok: boolean; config: PublicDovetPluginConfig }>('/v1/plugins/dovet/config');
  return res.ok && res.data?.config ? res.data.config : null;
}

export async function updateDovetPluginConfig(
  patch: DovetPluginConfigPatch,
): Promise<DovetApiOutcome<{ ok: boolean; config: PublicDovetPluginConfig }>> {
  return fetchDovetJson('/v1/plugins/dovet/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function probeDovetPlugin(
  draft?: {
    serverUrl?: string;
    authCode?: string;
    clearAuthCode?: boolean;
  },
  options?: DovetRequestOptions,
): Promise<DovetProbeResult> {
  const res = await fetchDovetJson<DovetProbeResult>('/v1/plugins/dovet/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft ?? {}),
    signal: options?.signal,
  });
  if (res.data) return res.data;
  return {
    ok: false,
    serverUrl: draft?.serverUrl || '',
    latencyMs: 0,
    error: res.code ?? 'PROBE_FAILED',
    message: res.message ?? '探测失败',
  };
}

export async function fetchDovetChannels(): Promise<DovetApiOutcome<{ ok: boolean; channels: DovetChannelRecord[] }>> {
  return fetchDovetJson('/v1/plugins/dovet/channels');
}

export async function fetchDovetRooms(): Promise<DovetApiOutcome<{ ok: boolean; rooms: DovetRoomSummary[] }>> {
  return fetchDovetJson('/v1/plugins/dovet/rooms');
}

export async function upsertDovetChannelRemote(
  room: string,
  input: DovetChannelUpsertInput,
): Promise<DovetApiOutcome<{ ok: boolean; channel: DovetChannelRecord }>> {
  const slug = room.trim() || '_default';
  return fetchDovetJson(`/v1/plugins/dovet/channels/${encodeURIComponent(slug)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function removeDovetChannelRemote(
  room: string,
): Promise<DovetApiOutcome<{ ok: boolean; room: string; existed: boolean }>> {
  return fetchDovetJson(`/v1/plugins/dovet/channels/${encodeURIComponent(room)}`, { method: 'DELETE' });
}

export async function fetchDovetMessages(params: {
  room: string;
  limit?: number;
  beforeId?: number;
  afterId?: number;
}): Promise<DovetApiOutcome<{ ok: boolean } & DovetMessagesPage>> {
  const qs = new URLSearchParams({
    room: params.room,
    limit: String(params.limit ?? 40),
  });
  if (params.beforeId !== undefined) qs.set('beforeId', String(params.beforeId));
  if (params.afterId !== undefined) qs.set('afterId', String(params.afterId));
  return fetchDovetJson(`/v1/plugins/dovet/messages?${qs.toString()}`);
}

export async function sendDovetTextRemote(params: {
  text: string;
  room: string;
  summary?: string;
  sessionId?: string;
  clientMessageId?: string;
}): Promise<DovetApiOutcome<DovetDeliverResult>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const cmid = params.clientMessageId?.trim();
  if (cmid) headers['X-Dovet-Idempotency-Key'] = cmid;
  return fetchDovetJson('/v1/plugins/dovet/text', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text: params.text,
      room: params.room,
      ...(params.summary ? { summary: params.summary } : {}),
      ...(params.sessionId ? { meta: { sessionId: params.sessionId } } : {}),
      ...(cmid ? { clientMessageId: cmid } : {}),
    }),
  });
}

export async function uploadDovetFileRemote(params: {
  file: File | Blob;
  fileName: string;
  room: string;
  summary?: string;
  allowSidecar?: boolean;
  clientMessageId?: string;
}): Promise<DovetApiOutcome<DovetDeliverResult>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-Dovet-Filename': encodeURIComponent(params.fileName),
    'X-Dovet-Room': encodeURIComponent(params.room),
  };
  if (params.summary?.trim()) headers['X-Dovet-Summary'] = encodeURIComponent(params.summary.trim().slice(0, 64));
  if (params.allowSidecar) headers['X-Dovet-Allow-Sidecar'] = 'true';
  if (params.clientMessageId?.trim()) headers['X-Dovet-Idempotency-Key'] = params.clientMessageId.trim();
  return fetchDovetJson('/v1/plugins/dovet/upload', {
    method: 'POST',
    headers,
    body: params.file,
  });
}

export async function deliverWorkspaceFileRemote(params: {
  path: string;
  room: string;
  workspacePath?: string;
  summary?: string;
  allowSidecar?: boolean;
  clientMessageId?: string;
}): Promise<DovetApiOutcome<DovetDeliverResult>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.clientMessageId?.trim()) headers['X-Dovet-Idempotency-Key'] = params.clientMessageId.trim();
  return fetchDovetJson('/v1/plugins/dovet/deliver-workspace-file', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
}

export async function pullDovetFileToWorkspaceRemote(params: {
  messageId: number;
  room: string;
  workspacePath?: string;
  targetPath?: string;
}): Promise<DovetApiOutcome<DovetPullWorkspaceResult>> {
  return fetchDovetJson('/v1/plugins/dovet/pull-to-workspace', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function revokeDovetMessageRemote(
  id: number,
  room: string,
): Promise<DovetApiOutcome<{ ok: boolean; revoked: boolean; id: number; room: string }>> {
  const qs = `?room=${encodeURIComponent(room)}`;
  return fetchDovetJson(`/v1/plugins/dovet/revoke/${Math.floor(id)}${qs}`, { method: 'DELETE' });
}

export function buildDovetFileProxyUrl(cache: string, fileName: string, download = false): string {
  const path = `/v1/plugins/dovet/file/${encodeURIComponent(cache)}/${encodeURIComponent(fileName)}${download ? '?download=1' : ''}`;
  return appendLocalHubTokenIfNeeded(resolveHubApiUrl(path));
}

export function subscribeDovetLiveStream(handlers: {
  onEvent: (ev: DovetLiveStreamEvent) => void;
  onError?: () => void;
}): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }
  const url = appendLocalHubTokenIfNeeded(resolveHubApiUrl('/v1/plugins/dovet/stream'));
  const es = new EventSource(url);
  const handleTyped = (evt: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(evt.data)) as DovetLiveStreamEvent;
      handlers.onEvent(parsed);
    } catch {
      /* ignore malformed SSE frame */
    }
  };
  const types = ['connected', 'receive', 'revoke', 'channelUpserted', 'channelRemoved', 'status'];
  for (const t of types) {
    es.addEventListener(t, handleTyped as EventListener);
  }
  es.onerror = () => {
    handlers.onError?.();
  };
  return () => {
    for (const t of types) {
      es.removeEventListener(t, handleTyped as EventListener);
    }
    es.close();
  };
}
