/**
 * Osmat Settings & Connectivity Network Actions (`productConfigActions.ts`).
 * - Live model probing against configured endpoint (never fabricates fake single-model fallbacks)
 * - Resilient AgentHub account login with clear offline / proxy diagnostics (never raw `Failed to fetch`)
 * - `.Osmat` standard local agent directory reveal action
 * Author: Tanner
 */
import { redactUrlSecretsInMessage } from '@osmat/plugins/http-resilience';
import { parseDiscoveredModelsPayload } from '@osmat/plugins/model-discovery-pipeline';
import { resolveModelListUrl } from '@osmat/plugins/wire-protocol-helpers';
import type {
  FcmPushSendResult,
  FcmPushStatusResponse,
  FcmRegisteredDeviceSummary,
  GatewayModelAdapter,
  LocalIntegrationConnectResult,
  LocalIntegrationId,
  LocalIntegrationsDiscoveryResult,
  ModelDescriptor,
} from '@osmat/protocol';
import { cleanBaseUrl } from './modelProviderProfiles';
import {
  fetchWithAndroidLoopbackAuth,
  getActiveConnectionInfo,
  resolveHubApiUrl,
  updateProductSettings,
} from './productApiClient';
import {
  buildDirectModelProbeHeaders,
  resolveAndroidMagpieProbeOptions,
  resolveClientProbeGatewayAdapter,
  shouldEnableClientMagpieProbe,
  type ClientProbeMagpieOptions,
} from './productModelProbe';
import { ensureDesktopLocalHub, isTauriDesktopHost } from '../utils/tauriHostBridge';

export function normalizeModelEndpointBase(rawUrl: string): string {
  return cleanBaseUrl(rawUrl)
    .replace(/\/+$/, '')
    .replace(/\/v1\/(?:models|chat\/completions|responses|messages)$/i, '/v1')
    .replace(/(?<!\/openai)\/v1$/i, '')
    .replace(/\/+$/, '');
}

export function isMaskedApiKeyPlaceholder(rawKey: string, savedMasked?: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) return false;
  if (savedMasked && trimmed === savedMasked.trim()) return true;
  return /^.{0,8}(?:\u2022{4,}|\*{4,}).{0,8}$/.test(trimmed);
}

export function createDeduplicatedToastPusher(
  getToasts: () => ReadonlyArray<{ id: string; message: string }>,
  dismissToast: ((id: string) => void) | undefined,
  pushToast: (message: string) => void,
  cooldownMs = 600,
): (rawMessage: string, now?: number) => boolean {
  let lastMessage = '';
  let lastAt = 0;
  return (rawMessage: string, now = Date.now()): boolean => {
    const msg = rawMessage.trim();
    if (!msg) return false;
    if (lastMessage === msg && now - lastAt < cooldownMs) return false;
    lastMessage = msg;
    lastAt = now;
    for (const existing of getToasts()) {
      if (existing.message === msg) dismissToast?.(existing.id);
    }
    pushToast(msg);
    return true;
  };
}

export function extractModelsFromProbePayload(
  payload: unknown,
  baseUrl?: string,
  options?: { enableMagpie?: boolean; magpieOrigin?: string | null; gatewayAdapter?: GatewayModelAdapter },
): ModelDescriptor[] {
  const gatewayAdapter =
    options?.gatewayAdapter ??
    resolveClientProbeGatewayAdapter({
      baseUrl,
      enableMagpie: options?.enableMagpie,
      magpieOrigin: options?.magpieOrigin,
    });
  return parseDiscoveredModelsPayload(payload, { baseUrl, gatewayAdapter });
}

function extractProbeErrorDetail(
  data: Record<string, unknown> | null,
  secretToRedact?: string,
): string {
  if (!data) return '';
  const nested = data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : null;
  let detail =
    (typeof data.message === 'string' && data.message.trim()) ||
    (typeof nested?.message === 'string' && nested.message.trim()) ||
    (typeof data.error === 'string' && data.error.trim()) ||
    '';
  detail = redactUrlSecretsInMessage(detail);
  if (secretToRedact && secretToRedact.length >= 6) {
    detail = detail.split(secretToRedact).join('***');
  }
  return detail.slice(0, 220);
}

async function fetchJsonWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 7_000) {
  const externalSignal = init.signal ?? undefined;
  const ctrl = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetchWithAndroidLoopbackAuth(url, { ...init, signal: ctrl.signal });
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    const rawText = await res.text();
    const trimmed = rawText.trim();
    const looksJson = ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');
    if (!looksJson) {
      return {
        ok: false,
        status: res.status,
        nonJson: true,
        rawJson: null as unknown,
        data: null as Record<string, unknown> | null,
      };
    }
    try {
      const parsed: unknown = trimmed ? JSON.parse(trimmed) : {};
      const dataObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
      return { ok: res.ok, status: res.status, nonJson: false, rawJson: parsed, data: dataObj };
    } catch {
      return {
        ok: false,
        status: res.status,
        nonJson: true,
        rawJson: null as unknown,
        data: null as Record<string, unknown> | null,
      };
    }
  } catch (err) {
    const aborted = Boolean(externalSignal?.aborted);
    const isTimeout = timedOut || (!aborted && err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    return {
      ok: false,
      status: 0,
      nonJson: false,
      aborted,
      timedOut: isTimeout,
      networkError: err instanceof Error ? err.message : String(err),
      rawJson: null as unknown,
      data: null as Record<string, unknown> | null,
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export function createModelProbeGuard() {
  let seq = 0;
  let controller: AbortController | null = null;
  return {
    start(): { seq: number; signal: AbortSignal } {
      seq += 1;
      controller?.abort();
      controller = new AbortController();
      return { seq, signal: controller.signal };
    },
    isCurrent(targetSeq: number, signal?: AbortSignal): boolean {
      return targetSeq === seq && !signal?.aborted;
    },
    finish(targetSeq: number): boolean {
      if (targetSeq !== seq) return false;
      controller = null;
      return true;
    },
    invalidate(): void {
      seq += 1;
      controller?.abort();
      controller = null;
    },
  };
}

export async function probeEndpointModels(params: {
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  savedMaskedKey?: string;
  profileId?: string;
  signal?: AbortSignal;
  includeMagpieHeaders?: boolean;
  magpieOrigin?: string | null;
}): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string; aborted?: boolean }> {
  const conn = getActiveConnectionInfo();
  const cleanBase = normalizeModelEndpointBase(params.baseUrl ?? '');
  const rawKey = (params.apiKey ?? '').trim();
  const cleanKey = params.clearApiKey || isMaskedApiKeyPlaceholder(rawKey, params.savedMaskedKey) ? '' : rawKey;

  if (conn.mode === 'server-hub' || conn.mode === 'android-standalone') {
    const res = await fetchJsonWithTimeout(
      resolveHubApiUrl('/v1/models/probe'),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: params.signal,
        body: JSON.stringify({
          ...(cleanBase ? { baseUrl: cleanBase } : {}),
          ...(cleanKey ? { apiKey: cleanKey } : {}),
          ...(params.clearApiKey ? { clearApiKey: true } : {}),
          ...(params.profileId?.trim() ? { profileId: params.profileId.trim() } : {}),
        }),
      },
      10_000,
    );
    if (res.aborted) return { ok: false, models: [], aborted: true };
    const payloadEndpoint =
      typeof res.data?.endpoint === 'string' && res.data.endpoint.trim()
        ? res.data.endpoint.trim()
        : '';
    const effectiveBase = cleanBase || payloadEndpoint || undefined;
    const androidMagpieOpts =
      conn.mode === 'android-standalone'
        ? resolveAndroidMagpieProbeOptions(effectiveBase, {
            enableMagpie: params.includeMagpieHeaders,
            magpieOrigin: params.magpieOrigin,
          })
        : undefined;
    const models = extractModelsFromProbePayload(res.data ?? res.rawJson, effectiveBase, androidMagpieOpts);
    if (res.ok && res.data?.ok !== false && models.length > 0) {
      return { ok: true, models };
    }
    const serverDetail = extractProbeErrorDetail(res.data, cleanKey);
    if (res.ok && res.data?.ok !== false && models.length === 0) {
      return { ok: false, models: [], error: serverDetail || '接口连接成功，但未返回可用的对话模型' };
    }
    if (serverDetail) {
      return { ok: false, models: [], error: serverDetail };
    }
    if (res.status === 0) {
      return {
        ok: false,
        models: [],
        error: res.timedOut
          ? '拉取模型列表超时，请检查网络连接或模型网关响应状态'
          : conn.mode === 'android-standalone'
            ? '无法连接手机本地代理服务，请重试'
            : '无法连接本机 Osmat 服务，请确认服务运行正常后重试',
      };
    }
    return {
      ok: false,
      models: [],
      error: `拉取模型列表失败 (HTTP ${res.status})`,
    };
  }

  if (!cleanBase) {
    return { ok: false, models: [], error: '请先填写模型接口地址' };
  }
  const directMagpieOpts: ClientProbeMagpieOptions = {
    baseUrl: cleanBase,
    enableMagpie: params.includeMagpieHeaders,
    magpieOrigin: params.magpieOrigin,
  };
  const headers = buildDirectModelProbeHeaders(
    cleanBase,
    cleanKey,
    shouldEnableClientMagpieProbe(directMagpieOpts),
  );
  const res = await fetchJsonWithTimeout(resolveModelListUrl(cleanBase), { headers, signal: params.signal }, 8_000);
  if (res.aborted) return { ok: false, models: [], aborted: true };
  if (res.ok) {
    const list = extractModelsFromProbePayload(res.rawJson ?? res.data, cleanBase, directMagpieOpts);
    return {
      ok: list.length > 0,
      models: list,
      ...(list.length === 0 ? { error: '接口连接成功，但未返回可用的对话模型' } : {}),
    };
  }
  if (res.status >= 400) {
    const detail = extractProbeErrorDetail(res.data, cleanKey);
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        models: [],
        error: `模型网关鉴权失败 (HTTP ${res.status})${detail ? `：${detail}` : ''}，请检查访问密钥 (API Key)`,
      };
    }
    if (res.status === 404) {
      return { ok: false, models: [], error: '模型列表接口不存在 (HTTP 404)，请检查模型接口地址' };
    }
    return {
      ok: false,
      models: [],
      error: `模型网关返回错误 (HTTP ${res.status})${detail ? `：${detail}` : ''}`,
    };
  }
  return {
    ok: false,
    models: [],
    error: res.timedOut
      ? '连接模型网关超时，请检查网络或代理设置'
      : '浏览器直连探测失败（可能受跨域限制或地址不可达）；连接本机服务后将由服务端代为拉取',
  };
}

export function formatAgentHubSignInMessage(runnerBinding: unknown, isEn: boolean): string {
  const rb =
    runnerBinding && typeof runnerBinding === 'object' && !Array.isArray(runnerBinding)
      ? (runnerBinding as Record<string, unknown>)
      : null;
  if (rb && rb.attempted === true && rb.bound === false) {
    const reason = typeof rb.reason === 'string' ? rb.reason.trim() : '';
    if (isEn) {
      return reason
        ? `Signed in to AgentHub Gateway, but local runner binding failed (${reason}). Use the rebind button in runner settings.`
        : 'Signed in to AgentHub Gateway, but local runner binding failed. Use the rebind button in runner settings.';
    }
    return reason
      ? `已登录 AgentHub 网关，但本机执行器绑定失败（${reason}），请在执行器设置页点击重新绑定`
      : '已登录 AgentHub 网关，但本机执行器绑定失败，请在执行器设置页点击重新绑定';
  }
  return isEn ? 'Signed in to AgentHub Gateway' : '已登录 AgentHub 网关';
}

export async function signInAgentHubGateway(params: {
  baseUrl: string;
  email: string;
  password: string;
  isEn?: boolean;
  onRefreshConnection?: () => Promise<unknown>;
}): Promise<{ ok: boolean; message: string }> {
  const { isEn = false } = params;
  const cleanUrl = params.baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:v1(?:\/auth\/login)?|v3\/remote)$/i, '');
  const cleanEmail = params.email.trim();
  if (!cleanUrl || !cleanEmail || !params.password) {
    return {
      ok: false,
      message: isEn ? 'Enter AgentHub URL, email, and password.' : '请填写 AgentHub 网关地址、邮箱与密码',
    };
  }

  // If currently offline in browser-local mode, wake local Tauri hub (if desktop) and probe once
  let desktopHubError = '';
  if (getActiveConnectionInfo().mode === 'browser-local') {
    if (isTauriDesktopHost()) {
      const hubStatus = await ensureDesktopLocalHub();
      if (hubStatus && (!hubStatus.ok || !hubStatus.healthy) && hubStatus.error) {
        desktopHubError = hubStatus.error;
      }
    }
    if (params.onRefreshConnection) {
      await params.onRefreshConnection();
    }
  }

  if (getActiveConnectionInfo().mode === 'browser-local') {
    // Fallback for CORS-enabled AgentHub endpoints or token-returning gateways when local hub is absent
    const directBase = cleanUrl.replace(/\/+$/, '').replace(/\/v1(?:\/auth\/login)?$/i, '');
    const directRes = await fetchJsonWithTimeout(
      `${directBase}/v1/auth/login`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password: params.password }),
      },
      10_000,
    );
    if (directRes.ok) {
      const directToken =
        typeof directRes.data?.token === 'string' && directRes.data.token.trim()
          ? directRes.data.token.trim()
          : typeof directRes.data?.accessToken === 'string' && directRes.data.accessToken.trim()
            ? directRes.data.accessToken.trim()
            : '';
      if (!directToken) {
        // Verify cross-origin cookie session is actually accepted before claiming sign-in succeeded
        const verifyRes = await fetchJsonWithTimeout(
          `${directBase}/v3/remote/sessions`,
          {
            method: 'GET',
            credentials: 'include',
            headers: { Accept: 'application/json' },
          },
          6_000,
        );
        if (!verifyRes.ok) {
          return {
            ok: false,
            message: isEn
              ? 'Remote gateway uses HttpOnly cookies that the browser cannot forward cross-origin. Start the local Osmat hub or connect with a Bearer Token.'
              : '远端网关使用 HttpOnly 会话 Cookie，浏览器无法跨域携带；请启动本机控制面或改用访问令牌连接',
          };
        }
      }
      await updateProductSettings({
        agentHubBaseUrl: directBase,
        ...(directToken ? { agentHubToken: directToken } : {}),
      });
      return {
        ok: true,
        message: isEn ? 'Signed in to AgentHub Gateway' : '已登录 AgentHub 网关',
      };
    }
    if (directRes.status >= 400 && directRes.status < 500) {
      const msg = String(directRes.data?.message ?? directRes.data?.error ?? '').trim();
      return {
        ok: false,
        message: msg || (isEn ? `Sign-in failed (HTTP ${directRes.status})` : `登录失败 (HTTP ${directRes.status})`),
      };
    }
    if (directRes.timedOut) {
      return {
        ok: false,
        message: isEn
          ? 'Sign-in request timed out. Check your network or AgentHub Gateway and try again.'
          : 'AgentHub 登录请求超时，请检查网络连接或网关状态后重试',
      };
    }
    return {
      ok: false,
      message: isEn
        ? desktopHubError
          ? `Local Osmat hub failed to start (${desktopHubError}). Retry local hub or connect via Bearer Token.`
          : 'Local Osmat hub is offline and direct browser sign-in was blocked by CORS. Start the local hub or use a Bearer Token.'
        : desktopHubError
          ? `本机控制面未能启动（${desktopHubError}），请重试连接本机服务或使用访问令牌`
          : '本机控制面未就绪且远端网关未开放跨域登录，请点击启动本机服务或使用访问令牌连接',
    };
  }

  const loginUrl = resolveHubApiUrl('/v1/agenthub/login');
  const res = await fetchJsonWithTimeout(
    loginUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: cleanUrl,
        email: cleanEmail,
        password: params.password,
      }),
    },
    15_000,
  );

  if (res.ok) {
    return {
      ok: true,
      message: formatAgentHubSignInMessage(res.data?.runnerBinding, isEn),
    };
  }

  if (res.status === 0) {
    if (res.timedOut) {
      return {
        ok: false,
        message: isEn
          ? 'Sign-in request timed out. Check your network or AgentHub Gateway and try again.'
          : 'AgentHub 登录请求超时，请检查网络连接或网关响应后重试',
      };
    }
    return {
      ok: false,
      message: isEn
        ? 'Could not reach the local Osmat login proxy. Verify the local service is running and try again.'
        : '无法连接本机 Osmat 登录代理，请确认本机控制面已启动后重试',
    };
  }

  if (res.nonJson) {
    return {
      ok: false,
      message: isEn
        ? `Unexpected response from local service (HTTP ${res.status}). Verify the Osmat hub backend is running.`
        : `本机服务返回了非预期响应（HTTP ${res.status}），请确认 Osmat 后端控制面正在运行`,
    };
  }

  const serverMsg = String(res.data?.message ?? res.data?.error ?? '').trim();
  return {
    ok: false,
    message: serverMsg || (isEn ? `Sign-in failed (HTTP ${res.status})` : `登录失败 (HTTP ${res.status})`),
  };
}

export async function openOsmatHomeFolder(): Promise<{ ok: boolean; rootDir?: string; error?: string }> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: '连接本机桌面服务后可直接打开本地 .Osmat 文件夹' };
  }
  const res = await fetchJsonWithTimeout(resolveHubApiUrl('/v1/osmat-home/open'), { method: 'POST' }, 3_500);
  if (res.ok) {
    return { ok: true, rootDir: typeof res.data?.rootDir === 'string' ? res.data.rootDir : undefined };
  }
  return { ok: false, error: String(res.data?.error ?? '打开本地 .Osmat 文件夹失败') };
}

export async function discoverLocalIntegrations(): Promise<LocalIntegrationsDiscoveryResult | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const res = await fetchJsonWithTimeout(resolveHubApiUrl('/v1/local-integrations/discover'), {}, 4_500);
  if (res.ok && res.data && Array.isArray(res.data.items)) {
    return res.data as unknown as LocalIntegrationsDiscoveryResult;
  }
  return null;
}

export async function connectLocalIntegration(params: {
  target: LocalIntegrationId;
  mode?: 'proxy' | 'import-provider';
  providerAppType?: string;
  providerId?: string;
  enableMagpiePlugin?: boolean;
}): Promise<LocalIntegrationConnectResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return {
      ok: false,
      target: params.target,
      error: 'LOCAL_HUB_OFFLINE',
      message: '请先连接本机 Osmat 服务后再接入本地网关',
    };
  }
  const res = await fetchJsonWithTimeout(
    resolveHubApiUrl('/v1/local-integrations/connect'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    10_000,
  );
  if (res.data && typeof res.data.ok === 'boolean') {
    return res.data as unknown as LocalIntegrationConnectResult;
  }
  return {
    ok: false,
    target: params.target,
    error: res.timedOut ? 'TIMEOUT' : `HTTP_${res.status}`,
    message: res.timedOut
      ? '接入本地网关超时，请稍后重试'
      : res.networkError || '接入本地网关失败，请确认本机服务运行正常',
  };
}

export interface AndroidFcmBridgeStatus {
  configured: boolean;
  available: boolean;
  hasToken: boolean;
  token: string;
  tokenPreview: string;
  deviceName: string;
  channelId: string;
  agentHubSyncEnabled?: boolean;
  appVersion?: string;
  updatedAt?: string;
}

export function readAndroidFcmBridgeStatus(): AndroidFcmBridgeStatus | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as {
    OsmatAndroidBridge?: { getFcmStatusJson?: () => string };
  }).OsmatAndroidBridge;
  if (!bridge?.getFcmStatusJson) return null;
  try {
    const raw = bridge.getFcmStatusJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidFcmBridgeStatus>;
    return {
      configured: Boolean(parsed.configured),
      available: Boolean(parsed.available),
      hasToken: Boolean(parsed.hasToken && parsed.token),
      token: typeof parsed.token === 'string' ? parsed.token : '',
      tokenPreview: typeof parsed.tokenPreview === 'string' ? parsed.tokenPreview : '',
      deviceName: typeof parsed.deviceName === 'string' && parsed.deviceName ? parsed.deviceName : 'Android',
      channelId: typeof parsed.channelId === 'string' ? parsed.channelId : 'osmat_alerts_v3',
      ...(typeof parsed.agentHubSyncEnabled === 'boolean' ? { agentHubSyncEnabled: parsed.agentHubSyncEnabled } : {}),
      ...(typeof parsed.appVersion === 'string' ? { appVersion: parsed.appVersion } : {}),
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function requestAndroidFcmTokenRefresh(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as {
    OsmatAndroidBridge?: { refreshFcmToken?: () => boolean };
  }).OsmatAndroidBridge;
  try {
    return Boolean(bridge?.refreshFcmToken?.());
  } catch {
    return false;
  }
}

export async function fetchFcmPushStatus(): Promise<FcmPushStatusResponse | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const res = await fetchJsonWithTimeout(resolveHubApiUrl('/v1/notifications/fcm/status'), {}, 4_500);
  if (res.ok && res.data && typeof res.data.configured === 'boolean') {
    return res.data as unknown as FcmPushStatusResponse;
  }
  return null;
}

export type FcmDeviceMutationEvent =
  | {
      kind: 'register';
      source: 'auto' | 'manual';
      hubOrigin: string;
      token: string;
      ok: boolean;
      device?: FcmRegisteredDeviceSummary;
      status?: FcmPushStatusResponse;
    }
  | {
      kind: 'remove';
      hubOrigin: string;
      deviceId: string;
      ok: boolean;
      status?: FcmPushStatusResponse;
    };

const fcmDeviceMutationListeners = new Set<(event: FcmDeviceMutationEvent) => void>();

export function subscribeFcmDeviceMutations(listener: (event: FcmDeviceMutationEvent) => void): () => void {
  fcmDeviceMutationListeners.add(listener);
  return () => {
    fcmDeviceMutationListeners.delete(listener);
  };
}

function emitFcmDeviceMutation(event: FcmDeviceMutationEvent): void {
  for (const listener of fcmDeviceMutationListeners) listener(event);
}

export async function registerFcmDeviceToken(
  params: {
    token: string;
    deviceName?: string;
    platform?: string;
    appVersion?: string;
  },
  options?: { source?: 'auto' | 'manual' },
): Promise<{ ok: boolean; device?: FcmRegisteredDeviceSummary; status?: FcmPushStatusResponse; message?: string }> {
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'server-hub') {
    return { ok: false, message: '请先连接 Osmat 控制面服务' };
  }
  const source = options?.source ?? 'manual';
  const res = await fetchJsonWithTimeout(
    resolveHubApiUrl('/v1/notifications/fcm/register'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    6_000,
  );
  if (res.ok && res.data) {
    const device = res.data.device as FcmRegisteredDeviceSummary | undefined;
    const status = res.data.status as FcmPushStatusResponse | undefined;
    emitFcmDeviceMutation({ kind: 'register', source, hubOrigin: conn.hubOrigin, token: params.token, ok: true, device, status });
    return { ok: true, device, status };
  }
  emitFcmDeviceMutation({ kind: 'register', source, hubOrigin: conn.hubOrigin, token: params.token, ok: false });
  return {
    ok: false,
    message: res.timedOut
      ? '注册设备推送令牌超时，请检查网络连接后重试'
      : String(res.data?.message ?? res.networkError ?? '注册设备推送令牌失败'),
  };
}

export async function removeFcmDeviceToken(deviceId: string): Promise<{ ok: boolean; status?: FcmPushStatusResponse }> {
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'server-hub') return { ok: false };
  const res = await fetchJsonWithTimeout(
    resolveHubApiUrl(`/v1/notifications/fcm/devices/${encodeURIComponent(deviceId)}`),
    { method: 'DELETE' },
    5_000,
  );
  const status = res.data?.status as FcmPushStatusResponse | undefined;
  if (res.ok) {
    emitFcmDeviceMutation({ kind: 'remove', hubOrigin: conn.hubOrigin, deviceId, ok: true, status });
  }
  return { ok: res.ok, status };
}

export async function sendFcmPushNotification(params: {
  title?: string;
  body?: string;
  type?: 'reply' | 'approval' | 'cancel_approval' | 'question' | 'cancel_question' | 'error' | 'test' | 'alert';
  sessionId?: string;
  runId?: string;
  turnId?: string;
  approvalId?: string;
  questionId?: string;
  deviceId?: string;
  test?: boolean;
  suppressWhenPcActive?: boolean;
}): Promise<FcmPushSendResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, sent: 0, failed: 0, pruned: 0, error: 'LOCAL_HUB_OFFLINE', message: '未连接到 Osmat 控制面服务' };
  }
  const path = params.test ? '/v1/notifications/fcm/test' : '/v1/notifications/fcm/send';
  const res = await fetchJsonWithTimeout(
    resolveHubApiUrl(path),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    10_000,
  );
  if (res.data && typeof res.data.ok === 'boolean') {
    return res.data as unknown as FcmPushSendResult;
  }
  return {
    ok: false,
    sent: 0,
    failed: 0,
    pruned: 0,
    error: res.timedOut ? 'TIMEOUT' : `HTTP_${res.status}`,
    message: res.timedOut
      ? 'Firebase 推送请求超时，请检查网络或代理状态后重试'
      : res.networkError || 'Firebase 推送请求失败',
  };
}
