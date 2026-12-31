/// <reference types="vite/client" />
/**
 * Osmat Cloud Platform Gateway Mode & Same-Origin Account/Device API Client (`platformGateway.ts`).
 * Active when built with `VITE_OSMAT_PLATFORM_MODE=gateway` (served behind `platform.example.com`).
 * Uses HttpOnly cookie session auth (`credentials: 'same-origin'`) directly against `:3101` Remote v3 Gateway.
 * Author: Tanner
 */
import { createContext, useContext } from 'react';

export type PlatformSubscriptionPlan = 'free' | 'pro' | 'team';
export type PlatformSubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'expired';
export type PlatformWorkspaceRole = 'owner' | 'admin' | 'member';

export interface PlatformWorkspaceSummary {
  workspace_owner_id: string;
  name: string;
  role: PlatformWorkspaceRole;
  current: boolean;
}

export interface PlatformAccountView {
  user: {
    user_id: string;
    email: string;
    display_name: string;
    status: 'active' | 'suspended' | 'deleted';
    oauth_provider?: string;
    email_verified_at?: string;
    avatar_data_url?: string;
    created_at: string;
  };
  subscription: {
    plan: PlatformSubscriptionPlan;
    status: PlatformSubscriptionStatus;
    current_period_end?: string;
  };
  entitlements: {
    max_devices: number;
    max_concurrent_tasks: number;
    history_days: number;
    remote_tasks: boolean;
    team_members: number;
  };
  workspaces?: PlatformWorkspaceSummary[];
  workspace?: PlatformWorkspaceSummary;
}

export interface PlatformWebSession {
  session_id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

export interface PlatformDeviceRecord {
  device_id: string;
  created_at: string;
  last_seen_at: string;
  online: boolean;
  revoked: boolean;
  display_name?: string;
  os?: string;
  runner_version?: string;
}

export type PlatformAuditScope = 'account' | 'workspace';

export interface PlatformAuditEvent {
  event_id: string;
  scope: PlatformAuditScope;
  actor_user_id?: string;
  workspace_owner_id?: string;
  action: string;
  target_type?: string;
  target_id?: string;
  metadata: Record<string, string | number | boolean>;
  created_at: string;
}

export interface PlatformAuditPage {
  scope: PlatformAuditScope;
  events: PlatformAuditEvent[];
  next_before?: string;
}

export class PlatformAccountError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`platform request failed: ${status} ${code}`);
    this.name = 'PlatformAccountError';
  }
}

export function isPermanentVerificationTokenError(error: unknown): boolean {
  return error instanceof PlatformAccountError
    && (error.status === 400 || error.status === 404 || error.status === 410);
}

export interface PlatformGatewayContextValue {
  enabled: boolean;
  account: PlatformAccountView | null;
  setAccount: (
    next: PlatformAccountView | null | ((prev: PlatformAccountView | null) => PlatformAccountView | null),
  ) => void;
  refreshAccount: () => Promise<PlatformAccountView | null>;
  signOut: () => Promise<void>;
  notifyAuthExpired: () => void;
}

export const PlatformGatewayContext = createContext<PlatformGatewayContextValue>({
  enabled: false,
  account: null,
  setAccount: () => {},
  refreshAccount: async () => null,
  signOut: async () => {},
  notifyAuthExpired: () => {},
});

export function usePlatformGateway(): PlatformGatewayContextValue {
  return useContext(PlatformGatewayContext);
}

export function isPlatformGatewayBuild(): boolean {
  return import.meta.env.VITE_OSMAT_PLATFORM_MODE === 'gateway';
}

export function shouldLoadRemoteWebFonts(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (!window.location?.protocol?.startsWith('http')) return false;
  if ((window as unknown as { OsmatAndroidBridge?: unknown }).OsmatAndroidBridge || window.__TAURI_INTERNALS__?.invoke) return false;
  if (isPlatformGatewayBuild()) {
    return import.meta.env.VITE_OSMAT_REMOTE_FONTS === 'true';
  }
  return true;
}

export function publicAssetUrl(relPath: string): string {
  const clean = relPath.replace(/^\.?\//, '');
  return isPlatformGatewayBuild() ? `/${clean}` : `./${clean}`;
}

export const PLATFORM_AUTH_EXPIRED_EVENT = 'osmat:platform-auth-expired';

export function dispatchPlatformAuthExpired(): void {
  if (typeof window === 'undefined' || !isPlatformGatewayBuild()) return;
  window.dispatchEvent(new CustomEvent(PLATFORM_AUTH_EXPIRED_EVENT));
}

const AUTH_TIMEOUT_MS = 12_000;

function createTimeoutError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

function createPlatformFetchSignal(
  callerSignal?: AbortSignal | null,
  timeoutMs = AUTH_TIMEOUT_MS,
): { signal?: AbortSignal; cleanup: () => void } {
  if (callerSignal?.aborted) {
    return { signal: callerSignal, cleanup: () => {} };
  }
  const hasTimeoutFn = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
  if (hasTimeoutFn) {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    if (!callerSignal) {
      return { signal: timeoutSig, cleanup: () => {} };
    }
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([callerSignal, timeoutSig]), cleanup: () => {} };
    }
    const ctrl = new AbortController();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      callerSignal.removeEventListener('abort', onCallerAbort);
      timeoutSig.removeEventListener('abort', onTimeoutAbort);
    };
    const onCallerAbort = () => {
      cleanup();
      ctrl.abort(callerSignal.reason);
    };
    const onTimeoutAbort = () => {
      cleanup();
      ctrl.abort(timeoutSig.reason ?? createTimeoutError());
    };
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    timeoutSig.addEventListener('abort', onTimeoutAbort, { once: true });
    return { signal: ctrl.signal, cleanup };
  }
  if (typeof AbortController === 'function') {
    const ctrl = new AbortController();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    };
    const onCallerAbort = () => {
      cleanup();
      ctrl.abort(callerSignal?.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      ctrl.abort(createTimeoutError());
    }, timeoutMs);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    return { signal: ctrl.signal, cleanup };
  }
  return { signal: callerSignal ?? undefined, cleanup: () => {} };
}

async function toError(res: Response, signal?: AbortSignal): Promise<PlatformAccountError> {
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    const code = typeof body.error === 'string' ? body.error : typeof body.code === 'string' ? body.code : `http_${res.status}`;
    return new PlatformAccountError(res.status, code);
  } catch (err) {
    if (signal?.aborted) {
      throw signal.reason ?? err;
    }
    return new PlatformAccountError(res.status, `http_${res.status}`);
  }
}

const AUTH_EXPIRED_SKIP_PATHS = new Set<string>([
  '/v1/auth/login',
  '/v1/auth/setup',
  '/v1/auth/status',
  '/v1/auth/me',
  '/v1/auth/logout',
  '/v1/auth/password-resets',
  '/v1/auth/password-resets/confirm',
  '/v1/auth/email-verifications/confirm',
]);

function normalizePlatformPath(url: string): string {
  const noQuery = url.split(/[?#]/, 1)[0] ?? url;
  if (noQuery.startsWith('/')) return noQuery;
  try {
    return new URL(url).pathname;
  } catch {
    return noQuery;
  }
}

async function withPlatformFetch<T>(
  url: string,
  init: RequestInit | undefined,
  consume: (res: Response, signal?: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const { signal, cleanup } = createPlatformFetchSignal(init?.signal);
  try {
    const res = await fetch(url, {
      ...init,
      credentials: init?.credentials ?? 'same-origin',
      cache: init?.cache ?? 'no-store',
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401 && !AUTH_EXPIRED_SKIP_PATHS.has(normalizePlatformPath(url))) {
      dispatchPlatformAuthExpired();
    }
    return await consume(res, signal);
  } finally {
    cleanup();
  }
}

export async function platformFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const { signal, cleanup } = createPlatformFetchSignal(init.signal);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      credentials: init.credentials ?? 'same-origin',
      cache: init.cache ?? 'no-store',
      ...(signal ? { signal } : {}),
    });
  } finally {
    cleanup();
  }
  if (res.status === 401 && !AUTH_EXPIRED_SKIP_PATHS.has(normalizePlatformPath(url))) {
    dispatchPlatformAuthExpired();
  }
  return res;
}

async function postJson<T>(url: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): Promise<T> {
  return withPlatformFetch(
    url,
    {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    },
    async (res, signal) => {
      if (!res.ok) throw await toError(res, signal);
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    },
  );
}

export function fetchPlatformAuthStatus(): Promise<{ needs_setup: boolean }> {
  return withPlatformFetch('/v1/auth/status', undefined, async (res, signal) => {
    if (!res.ok) throw await toError(res, signal);
    return (await res.json()) as { needs_setup: boolean };
  });
}

export function fetchPlatformAccount(): Promise<PlatformAccountView | null> {
  return withPlatformFetch('/v1/auth/me', undefined, (res, signal) => {
    if (res.status === 401) return null;
    if (!res.ok) {
      return toError(res, signal).then((err) => {
        throw err;
      });
    }
    return res.json() as Promise<PlatformAccountView>;
  });
}

export async function loginPlatformAccount(input: { email: string; password: string }): Promise<PlatformAccountView> {
  return postJson<PlatformAccountView>('/v1/auth/login', input);
}

export async function setupPlatformAdmin(input: {
  email: string;
  password: string;
  display_name?: string;
}): Promise<PlatformAccountView> {
  return postJson<PlatformAccountView>('/v1/auth/setup', input);
}

export async function logoutPlatformAccount(): Promise<void> {
  await withPlatformFetch('/v1/auth/logout', { method: 'POST' }, async (res, signal) => {
    if (!res.ok && res.status !== 401) throw await toError(res, signal);
  });
}

export async function requestPlatformPasswordReset(email: string): Promise<{ accepted: boolean }> {
  return postJson<{ accepted: boolean }>('/v1/auth/password-resets', { email });
}

export async function confirmPlatformPasswordReset(input: { token: string; password: string }): Promise<void> {
  await postJson<{ changed: boolean }>('/v1/auth/password-resets/confirm', input);
}

export async function changePlatformPassword(input: {
  current_password: string;
  new_password: string;
}): Promise<number> {
  const res = await postJson<{ changed: boolean; revoked: number }>('/v1/auth/password', input);
  return res.revoked;
}

export async function requestPlatformEmailVerification(): Promise<{ accepted: boolean; verified: boolean }> {
  return postJson<{ accepted: boolean; verified: boolean }>('/v1/auth/email-verifications', {});
}

export async function confirmPlatformEmailVerification(token: string): Promise<PlatformAccountView> {
  return postJson<PlatformAccountView>('/v1/auth/email-verifications/confirm', { token });
}

export async function updatePlatformAvatar(dataUrl: string | null): Promise<string | null> {
  const res = await postJson<{ avatar_data_url: string | null }>('/v1/auth/avatar', { data_url: dataUrl }, 'PATCH');
  return res.avatar_data_url;
}

export async function fetchPlatformWebSessions(signal?: AbortSignal): Promise<PlatformWebSession[]> {
  return withPlatformFetch('/v1/auth/sessions', signal ? { signal } : undefined, async (res, activeSignal) => {
    if (!res.ok) throw await toError(res, activeSignal);
    const body = (await res.json()) as { sessions: PlatformWebSession[] };
    return Array.isArray(body.sessions) ? body.sessions : [];
  });
}

export async function revokePlatformWebSession(sessionId: string): Promise<void> {
  await withPlatformFetch(`/v1/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }, async (res, signal) => {
    if (!res.ok) throw await toError(res, signal);
  });
}

export async function revokeOtherPlatformWebSessions(): Promise<number> {
  return withPlatformFetch('/v1/auth/sessions', { method: 'DELETE' }, async (res, signal) => {
    if (!res.ok) throw await toError(res, signal);
    const body = (await res.json()) as { revoked: number };
    return body.revoked;
  });
}

export async function switchPlatformWorkspace(workspaceOwnerId: string): Promise<PlatformWorkspaceSummary[]> {
  const res = await postJson<{ switched: boolean; workspaces: PlatformWorkspaceSummary[] }>('/v1/team/workspace', {
    workspace_owner_id: workspaceOwnerId,
  });
  return Array.isArray(res.workspaces) ? res.workspaces : [];
}

export async function fetchPlatformDevices(signal?: AbortSignal): Promise<PlatformDeviceRecord[]> {
  return withPlatformFetch('/v1/devices', signal ? { signal } : undefined, async (res, activeSignal) => {
    if (!res.ok) throw await toError(res, activeSignal);
    const body = (await res.json()) as { devices: PlatformDeviceRecord[] };
    return Array.isArray(body.devices) ? body.devices : [];
  });
}

export interface PlatformDeviceBinding {
  binding_code: string;
  expires_at: string;
  ttlMs: number | null;
}

interface RawPlatformDeviceBinding {
  binding_code: string;
  expires_at: string;
  expires_in_seconds?: unknown;
  ttl_seconds?: unknown;
}

function resolveBindingTtlMs(body: RawPlatformDeviceBinding, dateHeader: string | null): number | null {
  for (const seconds of [body.expires_in_seconds, body.ttl_seconds]) {
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
  }
  const expiresMs = Date.parse(body.expires_at);
  const serverNowMs = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  if (Number.isFinite(expiresMs) && Number.isFinite(serverNowMs)) {
    return Math.max(0, expiresMs - serverNowMs);
  }
  return null;
}

export async function createPlatformDeviceBinding(): Promise<PlatformDeviceBinding> {
  return withPlatformFetch(
    '/v1/device-bindings',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({}),
    },
    async (res, signal) => {
      if (!res.ok) throw await toError(res, signal);
      const body = (await res.json()) as RawPlatformDeviceBinding;
      return {
        binding_code: body.binding_code,
        expires_at: body.expires_at,
        ttlMs: resolveBindingTtlMs(body, res.headers.get('date')),
      };
    },
  );
}

export async function revokePlatformDevice(deviceId: string): Promise<void> {
  await withPlatformFetch(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }, async (res, signal) => {
    if (!res.ok) throw await toError(res, signal);
  });
}

export async function fetchPlatformAudit(
  scope: PlatformAuditScope,
  before?: string,
  signal?: AbortSignal,
): Promise<PlatformAuditPage> {
  const qs = new URLSearchParams({ scope, limit: '30' });
  if (before) qs.set('before', before);
  return withPlatformFetch(`/v1/audit?${qs.toString()}`, signal ? { signal } : undefined, async (res, activeSignal) => {
    if (!res.ok) throw await toError(res, activeSignal);
    return (await res.json()) as PlatformAuditPage;
  });
}

export function readUrlHashToken(): string {
  if (typeof window === 'undefined') return '';
  const rawHash = window.location.hash.replace(/^#/, '');
  const hashParams = new URLSearchParams(rawHash);
  const queryParams = new URLSearchParams(window.location.search);
  return (hashParams.get('token') ?? queryParams.get('token') ?? '').trim();
}

export function scrubUrlHashToken(): void {
  if (typeof window === 'undefined') return;
  const rawHash = window.location.hash.replace(/^#/, '');
  const queryParams = new URLSearchParams(window.location.search);
  if (!rawHash && !queryParams.has('token')) return;
  queryParams.delete('token');
  const cleanSearch = queryParams.toString();
  const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}`;
  try {
    window.history.replaceState(null, '', cleanUrl);
  } catch { /* ignore */ }
}

export function consumeUrlHashToken(): string {
  const token = readUrlHashToken();
  scrubUrlHashToken();
  return token;
}

export function platformAccountErrorMessage(error: unknown, isEn = false): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return isEn ? 'Connection timed out. Check your network and try again.' : '连接服务器超时，请检查网络后重试';
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return isEn ? 'Connection timed out. Check your network and try again.' : '连接服务器超时，请检查网络后重试';
  }
  if (!(error instanceof PlatformAccountError)) {
    return isEn ? 'Account service is temporarily unavailable.' : '账户服务暂时不可用，请稍后重试';
  }
  const zh: Record<string, string> = {
    admin_already_exists: '管理员账户已初始化，请直接登录',
    email_already_registered: '该邮箱已注册，请直接登录',
    invalid_credentials: '邮箱或密码不正确',
    invalid_email: '请输入有效的邮箱地址',
    invalid_password: '密码至少需要 10 个字符',
    invalid_current_password: '当前密码不正确',
    password_unchanged: '新密码不能与当前密码相同',
    invalid_password_reset: '重置链接无效或已过期',
    invalid_display_name: '显示名称需要 1 到 80 个字符',
    invalid_avatar: '头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片',
    avatar_too_large: '头像图片过大，请选择更小的图片',
    accounts_unavailable: '服务器尚未启用账户服务',
    email_delivery_unavailable: '服务器尚未配置邮件发送服务',
    email_delivery_failed: '邮件发送失败，请稍后重试',
    email_verification_rate_limited: '验证邮件刚刚发送，请稍后再试',
    invalid_email_verification: '验证链接无效或已过期',
    login_rate_limited: '尝试次数过多，请稍后再试',
    invalid_session_id: '登录会话标识无效',
    session_not_found: '登录会话不存在或已撤销',
    workspace_permission_denied: '当前工作区角色无权执行此操作',
    workspace_not_found: '目标工作区不存在',
    device_limit_reached: '已达到账户绑定设备数量上限',
    gateway_unreachable: '后端网关暂时不可达，请稍后重试',
  };
  const en: Record<string, string> = {
    admin_already_exists: 'Administrator account already exists. Please sign in.',
    email_already_registered: 'This email is already registered. Please sign in.',
    invalid_credentials: 'Incorrect email or password.',
    invalid_email: 'Enter a valid email address.',
    invalid_password: 'Password must be at least 10 characters.',
    invalid_current_password: 'Current password is incorrect.',
    password_unchanged: 'New password must differ from current password.',
    invalid_password_reset: 'Reset link is invalid or expired.',
    invalid_display_name: 'Display name must be 1 to 80 characters.',
    invalid_avatar: 'Unsupported image format. Choose PNG, JPEG, WebP, or GIF.',
    avatar_too_large: 'Avatar image is too large.',
    accounts_unavailable: 'Account service is not enabled on this server.',
    email_delivery_unavailable: 'Email delivery is not configured on this server.',
    email_delivery_failed: 'Failed to send email. Please try again later.',
    email_verification_rate_limited: 'Verification email was sent recently. Please wait.',
    invalid_email_verification: 'Verification link is invalid or expired.',
    login_rate_limited: 'Too many attempts. Please wait and try again.',
    invalid_session_id: 'Invalid login session ID.',
    session_not_found: 'Session not found or already revoked.',
    workspace_permission_denied: 'Your workspace role cannot perform this action.',
    workspace_not_found: 'Target workspace not found.',
    device_limit_reached: 'Device binding limit reached for this account.',
    gateway_unreachable: 'Gateway is temporarily unreachable. Please try again.',
  };
  return (isEn ? en[error.code] : zh[error.code]) ?? (isEn ? `Request failed (${error.code})` : `操作失败（${error.code}）`);
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateGatewayEmail(raw: string, isEn: boolean, forgot = false): string {
  const clean = raw.trim();
  if (!clean) {
    if (forgot) return isEn ? 'Enter your account email.' : '请输入账号邮箱';
    return isEn ? 'Enter your email address.' : '请输入邮箱地址';
  }
  if (!BASIC_EMAIL_RE.test(clean)) return isEn ? 'Enter a valid email address.' : '请输入有效的邮箱地址';
  return '';
}
