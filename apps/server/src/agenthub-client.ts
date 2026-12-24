/**
 * Real AgentHub Remote v3 Gateway Client (`agenthub-client.ts`).
 * Directly integrates with an existing AgentHub Gateway (`@agent-pulse/api`, `xiaoran7/agenthub` v2.8.12+, MIT):
 * - Enforces HTTPS for public hosts (allows plain HTTP only on loopback / LAN / Tailnet)
 * - Supports `POST /v1/auth/login` (`__Host-agent_pulse_session` / `agent_pulse_session` cookie),
 *   Bearer token auth, and optional Cloudflare Access Service Token headers
 * - Resilient idempotent GET retries with fresh-socket fallback (`agent: false`) to recover from
 *   stale Cloudflare / Clash TUN keep-alive resets (`UND_ERR_SOCKET` / `ECONNRESET`) & transient 502/503/504/52x
 * - Supports `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` env tunneling, single-flight coalescing on burst
 *   `/sessions` & `/hello` reads, structured cause diagnostics, and `/v3/remote/stream` SSE proxying
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { computeRetryDelayMs, delayWithAbort, describeFetchError, RETRYABLE_TRANSIENT_HTTP_STATUSES } from '@osmat/plugins';
import { OSMAT_REUSED_SOCKET_ERROR_SYMBOL, requestViaFreshNodeHttp, resolveEnvProxyUrl } from './outbound-http.js';
import type { ProductStore } from './product-store.js';
import { computeAgentHubAuthFingerprint } from './product-store-helpers.js';
import { hasSameUrlOrigin } from './routes-v2.js';

export { resolveEnvProxyUrl as resolveAgentHubProxyUrl };

export interface AgentHubProxyResponse {
  ok: boolean;
  status: number;
  code?: string;
  body: Record<string, unknown>;
}

export interface GatewayFetchErrorInfo {
  code: string;
  detail: string;
  retryable: boolean;
  timedOut: boolean;
}

const NATIVE_GLOBAL_FETCH = globalThis.fetch;
const REQUEST_TIMEOUT_MS = 20_000;
const LARGE_PAYLOAD_TIMEOUT_MS = 30_000;
const SSE_CONNECT_TIMEOUT_MS = 25_000;
const DEFAULT_GET_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const RETRYABLE_GATEWAY_STATUSES = RETRYABLE_TRANSIENT_HTTP_STATUSES;
const TAILNET_CONNECT_MS = 2_000;
const TAILNET_RETRY_MS = 60_000;

interface UpstreamRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  forceFreshSocket?: boolean;
  isSse?: boolean;
}

function tailnetOrigin(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return null;
  const host = url.hostname;
  const tailnet = host.endsWith('.ts.net') || (host.startsWith('100.') && isPrivateOrLoopbackHost(host));
  return tailnet ? url.origin : null;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.ts.net')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

export function validateAgentHubBaseUrl(rawUrl: string): { ok: true; baseUrl: string; isHttps: boolean } | { ok: false; code: string; message: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: false, code: 'AGENTHUB_NOT_CONFIGURED', message: 'AgentHub Gateway URL is not configured. Set agentHubBaseUrl in Osmat settings.' };
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch {
    return { ok: false, code: 'AGENTHUB_INVALID_URL', message: `Invalid AgentHub Gateway URL: "${trimmed}".` };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'AGENTHUB_INVALID_SCHEME', message: 'AgentHub Gateway URL must use https:// or http://.' };
  }
  const isHttps = parsed.protocol === 'https:';
  if (!isHttps && !isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, code: 'AGENTHUB_INSECURE_TRANSPORT', message: 'Refusing to transmit AgentHub credentials over plain HTTP to a public host. Use HTTPS or a Tailnet/LAN/loopback address.' };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v3\/remote(?:\/.*)?$/i, '').replace(/\/v1(?:\/auth\/login)?$/i, '');
  return { ok: true, baseUrl: `${parsed.origin}${normalizedPath}`, isHttps };
}

export function normalizeRemoteV3Path(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\\') || rawPath.includes('\0') || rawPath.includes('//')) return null;
  const withLeadingSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (!withLeadingSlash.startsWith('/v3/remote/') || withLeadingSlash === '/v3/remote/') return null;
  const rawSegments = withLeadingSlash.split('/').slice(1);
  if (rawSegments.length < 3 || rawSegments[0] !== 'v3' || rawSegments[1] !== 'remote') return null;
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') return null;
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return null; }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  }
  return withLeadingSlash;
}

export function stripOsmatTokenFromSearch(rawSearch: string): string {
  if (!rawSearch || rawSearch === '?') return '';
  const raw = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  for (const key of [...params.keys()]) {
    if (key.toLowerCase() === 'osmat_token') params.delete(key);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function extractAgentHubSessionCookie(setCookieHeaders: string[], allowHostPrefix: boolean): string | null {
  for (const raw of setCookieHeaders) {
    const firstPart = raw.split(';', 1)[0]?.trim() ?? '';
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const val = firstPart.slice(eq + 1).trim();
    if (val && ((name === '__Host-agent_pulse_session' && allowHostPrefix) || name === 'agent_pulse_session')) {
      return `${name}=${val}`;
    }
  }
  return null;
}

export function describeGatewayFetchError(err: unknown, timeoutMs?: number): GatewayFetchErrorInfo {
  const info = describeFetchError(err, timeoutMs);
  return info.timedOut && info.code === 'FETCH_TIMEOUT' ? { ...info, code: 'AGENTHUB_TIMEOUT' } : info;
}

function parseJsonObject(rawText: string, fallbackSlice = 1024): Record<string, unknown> {
  if (!rawText.trim()) return {};
  try {
    const val = JSON.parse(rawText) as unknown;
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : { data: val };
  } catch {
    return { raw: rawText.slice(0, fallbackSlice) };
  }
}

function safeHostLabel(rawUrl: string): string {
  try { return new URL(rawUrl).host || rawUrl; } catch { return rawUrl; }
}

function writeSseJsonError(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.length) });
  res.end(buf);
}

export class AgentHubGatewayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly inFlightGets = new Map<string, Promise<AgentHubProxyResponse>>();
  private readonly retryAt = new Map<string, number>();
  private readonly probing = new Set<string>();

  constructor(
    private readonly productStore: ProductStore,
    fetchImpl?: typeof fetch,
    private readonly boundRoutes?: (baseUrl: string, authFingerprint?: string) => readonly string[],
  ) {
    this.hasCustomFetch = fetchImpl !== undefined;
    this.fetchImpl = fetchImpl ?? fetch;
  }

  private fail(status: number, code: string, message: string, extra?: Record<string, unknown>): AgentHubProxyResponse {
    return { ok: false, status, code, body: { ok: false, error: code, ...(extra ?? {}), message } };
  }

  private resolveValidatedConfig() {
    const s = this.productStore.getSettings();
    const check = validateAgentHubBaseUrl(s.agentHubBaseUrl);
    if (!check.ok) return check;
    return {
      ok: true as const,
      baseUrl: check.baseUrl,
      isHttps: check.isHttps,
      token: s.agentHubToken.replace(/[\r\n]+/g, '').trim(),
      cookie: s.agentHubCookie.replace(/[\r\n]+/g, '').trim(),
      cfClientId: s.agentHubCfClientId.replace(/[\r\n]+/g, '').trim(),
      cfClientSecret: s.agentHubCfClientSecret.replace(/[\r\n]+/g, '').trim(),
    };
  }

  private buildHeaders(
    cfg: { isHttps: boolean; token: string; cookie: string; cfClientId: string; cfClientSecret: string },
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json', ...extra };
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    else if (cfg.cookie && (!cfg.cookie.startsWith('__Host-') || cfg.isHttps)) headers.Cookie = cfg.cookie;
    if (cfg.isHttps && cfg.cfClientId && cfg.cfClientSecret) {
      headers['CF-Access-Client-Id'] = cfg.cfClientId;
      headers['CF-Access-Client-Secret'] = cfg.cfClientSecret;
    }
    return headers;
  }

  private async sendUpstream(params: UpstreamRequest & { url: string; direct?: boolean }): Promise<Response> {
    const { url, method, headers, body, signal, forceFreshSocket = false, isSse = false } = params;
    if (!this.hasCustomFetch && globalThis.fetch === NATIVE_GLOBAL_FETCH) {
      const parsed = new URL(url);
      const proxyUrl = params.direct ? null : resolveEnvProxyUrl(parsed);
      if (params.direct || proxyUrl || forceFreshSocket) {
        return requestViaFreshNodeHttp({
          url: parsed, method, headers, body, signal, proxyUrl, isSse,
          keepAlive: Boolean(params.direct && !forceFreshSocket && !isSse && (method === 'GET' || method === 'HEAD')),
        });
      }
    }
    return this.fetchImpl(url, {
      method,
      headers: forceFreshSocket ? { ...headers, Connection: 'close' } : headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal,
    });
  }

  private async sendRemote(base: string, path: string, request: UpstreamRequest): Promise<Response> {
    const authFingerprint = this.getStatusSummary().authFingerprint;
    const routes = new Set(this.boundRoutes?.(base, authFingerprint).map(tailnetOrigin));
    for (const route of routes) {
      if (!route || route === base) continue;
      const retryUntil = this.retryAt.get(route);
      if (retryUntil !== undefined) {
        if (retryUntil > Date.now()) continue;
        if (request.method !== 'GET' || this.probing.has(route)) continue;
        this.probing.add(route);
      }
      const headers = { ...request.headers };
      delete headers['CF-Access-Client-Id'];
      delete headers['CF-Access-Client-Secret'];
      // Only time out the handshake. The caller owns the body and the lifetime of an SSE stream.
      const connect = new AbortController();
      const timer = setTimeout(() => connect.abort(new DOMException('Gateway connect timeout', 'TimeoutError')), TAILNET_CONNECT_MS);
      timer.unref?.();
      try {
        const response = await this.sendUpstream({
          ...request, url: route + path, headers, direct: true,
          signal: AbortSignal.any([request.signal, connect.signal]),
        });
        if (request.method === 'GET' && RETRYABLE_GATEWAY_STATUSES.has(response.status)) {
          void response.body?.cancel().catch(() => undefined);
          this.retryAt.set(route, Date.now() + TAILNET_RETRY_MS);
          continue;
        }
        this.retryAt.delete(route);
        return response;
      } catch (err) {
        if (request.signal.aborted) throw err;
        const isStaleReused = Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[OSMAT_REUSED_SOCKET_ERROR_SYMBOL]);
        if (isStaleReused && !request.forceFreshSocket) {
          try {
            const retried = await this.sendUpstream({
              ...request, url: route + path, headers, direct: true, forceFreshSocket: true,
              signal: AbortSignal.any([request.signal, connect.signal]),
            });
            if (request.method === 'GET' && RETRYABLE_GATEWAY_STATUSES.has(retried.status)) {
              void retried.body?.cancel().catch(() => undefined);
              this.retryAt.set(route, Date.now() + TAILNET_RETRY_MS);
              continue;
            }
            this.retryAt.delete(route);
            return retried;
          } catch (retryErr) {
            if (request.signal.aborted || !describeGatewayFetchError(retryErr).retryable) throw retryErr;
            this.retryAt.set(route, Date.now() + TAILNET_RETRY_MS);
            if (request.method !== 'GET') throw retryErr;
            continue;
          }
        }
        if (!describeGatewayFetchError(err).retryable) throw err;
        this.retryAt.set(route, Date.now() + TAILNET_RETRY_MS);
        if (request.method !== 'GET') throw err;
      } finally {
        clearTimeout(timer);
        if (retryUntil !== undefined) this.probing.delete(route);
      }
    }
    return this.sendUpstream({ ...request, url: base + path });
  }

  public getStatusSummary(): { configured: boolean; baseUrl: string; hasAuth: boolean; authFingerprint: string } {
    const s = this.productStore.getSettings();
    const raw = s.agentHubBaseUrl.trim();
    const validated = raw ? validateAgentHubBaseUrl(raw) : null;
    const baseUrl = validated?.ok ? validated.baseUrl : raw;
    const token = s.agentHubToken.replace(/[\r\n]+/g, '').trim();
    const cookie = s.agentHubCookie.replace(/[\r\n]+/g, '').trim();
    return {
      configured: raw.length > 0,
      baseUrl,
      hasAuth: token.length > 0 || cookie.length > 0,
      authFingerprint: computeAgentHubAuthFingerprint(token, cookie),
    };
  }

  public async login(params: {
    baseUrl?: string;
    email: string;
    password: string;
    cfClientId?: string;
    cfClientSecret?: string;
  }): Promise<AgentHubProxyResponse> {
    const settings = this.productStore.getSettings();
    const requestedBaseUrl = params.baseUrl?.trim();
    const storedBaseUrl = settings.agentHubBaseUrl.trim();
    const validated = validateAgentHubBaseUrl(requestedBaseUrl || storedBaseUrl);
    if (!validated.ok) return this.fail(validated.code === 'AGENTHUB_NOT_CONFIGURED' ? 503 : 400, validated.code, validated.message);
    const cleanEmail = params.email.trim();
    if (!cleanEmail || !params.password) return this.fail(400, 'INVALID_CREDENTIALS', 'Email and password are required.');

    const allowStoredCfCreds = !requestedBaseUrl || hasSameUrlOrigin(validated.baseUrl, storedBaseUrl);
    const cfId = params.cfClientId?.trim() || (allowStoredCfCreds ? settings.agentHubCfClientId.trim() : '');
    const cfSecret = params.cfClientSecret?.trim() || (allowStoredCfCreds ? settings.agentHubCfClientSecret.trim() : '');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(validated.isHttps && cfId && cfSecret ? { 'CF-Access-Client-Id': cfId, 'CF-Access-Client-Secret': cfSecret } : {}),
    };

    try {
      const response = await this.sendUpstream({
        url: `${validated.baseUrl}/v1/auth/login`, method: 'POST', headers,
        body: JSON.stringify({ email: cleanEmail, password: params.password }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return this.fail(502, 'AGENTHUB_REDIRECT_BLOCKED', 'Refusing to follow HTTP redirect on AgentHub login.');
      }
      const parsed = parseJsonObject(await response.text(), 500);
      if (!response.ok) {
        const rawErr =
          (typeof parsed.message === 'string' && parsed.message.trim()) ||
          (typeof parsed.error === 'string' && parsed.error.trim()) ||
          (response.status === 401 ? '邮箱或密码不正确，请检查后重试。' : response.status === 400 ? '邮箱或密码格式无效，请检查后重试。' : `AgentHub 登录失败 (HTTP ${response.status})`);
        return { ok: false, status: response.status, code: typeof parsed.error === 'string' ? parsed.error : `HTTP_${response.status}`, body: { ok: false, ...parsed, message: rawErr } };
      }

      const rawSetCookies =
        typeof (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
          ? (response.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
          : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : []);
      const cookie = extractAgentHubSessionCookie(rawSetCookies, validated.isHttps);
      const bodyToken = (typeof parsed.token === 'string' && parsed.token.trim()) || (typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) || '';
      if (!cookie && !bodyToken) return this.fail(502, 'MISSING_SESSION_COOKIE', 'AgentHub login succeeded without a session cookie or token.');

      this.inFlightGets.clear();
      this.productStore.updateSettings({
        agentHubBaseUrl: validated.baseUrl,
        agentHubCookie: cookie ?? '',
        agentHubToken: cookie ? '' : bodyToken,
        ...(cfId ? { agentHubCfClientId: cfId } : {}),
        ...(cfSecret ? { agentHubCfClientSecret: cfSecret } : {}),
      });
      return { ok: true, status: 200, body: { ok: true, authenticated: true, baseUrl: validated.baseUrl, account: parsed.user ?? parsed.account ?? { email: cleanEmail } } };
    } catch (err) {
      const info = describeGatewayFetchError(err, REQUEST_TIMEOUT_MS);
      const host = safeHostLabel(validated.baseUrl);
      return this.fail(502, 'AGENTHUB_UNREACHABLE', `Failed to reach AgentHub login (${host}): ${info.detail}`, { causeCode: info.code, host });
    }
  }

  public logout(): void {
    this.inFlightGets.clear();
    this.productStore.updateSettings({ agentHubToken: '', agentHubCookie: '' });
  }

  /**
   * Issues a short-lived one-time device binding code via the already-authenticated
   * `AgentHub` session so local `osmat-runner` auto-binds without double login.
   */
  public async createDeviceBindingCode(ttlSeconds = 300): Promise<{
    ok: boolean; status: number; baseUrl?: string; bindingCode?: string; expiresAt?: string; code?: string; message?: string;
  }> {
    const cfg = this.resolveValidatedConfig();
    if (!cfg.ok) return { ok: false, status: cfg.code === 'AGENTHUB_NOT_CONFIGURED' ? 503 : 400, code: cfg.code, message: cfg.message };
    if (!cfg.token && !cfg.cookie) return { ok: false, status: 401, code: 'AGENTHUB_UNAUTHENTICATED', message: 'Sign in to platform account first.' };
    try {
      const response = await this.sendUpstream({
        url: `${cfg.baseUrl}/v1/device-bindings`, method: 'POST',
        headers: this.buildHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expires_in_seconds: Math.max(60, Math.min(900, Math.floor(ttlSeconds))) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, status: 502, code: 'AGENTHUB_REDIRECT_BLOCKED', message: 'Blocked redirect on device binding.' };
      }
      const parsed = parseJsonObject(await response.text(), 500);
      const bindingCode = typeof parsed.binding_code === 'string' ? parsed.binding_code.trim() : '';
      if (!response.ok || !bindingCode) {
        const errStatus = response.ok ? 502 : response.status;
        return {
          ok: false, status: errStatus,
          code: typeof parsed.error === 'string' ? parsed.error : response.ok ? 'MISSING_BINDING_CODE' : `HTTP_${response.status}`,
          message: typeof parsed.message === 'string' ? parsed.message : `Failed to create binding code (HTTP ${errStatus})`,
        };
      }
      return { ok: true, status: response.status, baseUrl: cfg.baseUrl, bindingCode, expiresAt: typeof parsed.expires_at === 'string' ? parsed.expires_at : undefined };
    } catch (err) {
      return { ok: false, status: 502, code: 'AGENTHUB_UNREACHABLE', message: describeGatewayFetchError(err, REQUEST_TIMEOUT_MS).detail };
    }
  }

  private async awaitSharedInFlightGet(
    sharedPromise: Promise<AgentHubProxyResponse>,
    host: string,
    safePath: string,
    options: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<AgentHubProxyResponse> {
    if (options.signal?.aborted) {
      return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected before upstream response.');
    }
    const boundedTimeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(1_000, Math.min(60_000, Math.round(options.timeoutMs)))
        : undefined;
    if (!options.signal && boundedTimeoutMs === undefined) {
      const shared = await sharedPromise;
      return { ...shared, body: { ...shared.body } };
    }
    return new Promise<AgentHubProxyResponse>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: AgentHubProxyResponse): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        finish(this.fail(499, 'CLIENT_ABORTED', 'Client disconnected.'));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (boundedTimeoutMs !== undefined) {
        timer = setTimeout(() => {
          finish(this.fail(
            502,
            'AGENTHUB_UNREACHABLE',
            `AgentHub Gateway unreachable (${host}${safePath}): request timed out after ${boundedTimeoutMs}ms`,
            { causeCode: 'AGENTHUB_TIMEOUT', host, path: safePath, attempts: 1 },
          ));
        }, boundedTimeoutMs);
        timer.unref?.();
      }
      void sharedPromise.then(
        (shared) => finish({ ...shared, body: { ...shared.body } }),
        (err) => {
          const info = describeGatewayFetchError(err, boundedTimeoutMs);
          finish(this.fail(502, 'AGENTHUB_UNREACHABLE', `AgentHub Gateway unreachable (${host}${safePath}): ${info.detail}`, {
            causeCode: info.code, host, path: safePath, attempts: 1,
          }));
        },
      );
    });
  }

  public async proxyJson(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    pathWithQuery: string,
    payload?: Record<string, unknown>,
    options: { timeoutMs?: number; maxRetries?: number; retryBaseDelayMs?: number; signal?: AbortSignal } = {},
  ): Promise<AgentHubProxyResponse> {
    const cfg = this.resolveValidatedConfig();
    if (!cfg.ok) return this.fail(cfg.code === 'AGENTHUB_NOT_CONFIGURED' ? 503 : 400, cfg.code, cfg.message);
    const qIdx = pathWithQuery.indexOf('?');
    const rawPathPart = qIdx >= 0 ? pathWithQuery.slice(0, qIdx) : pathWithQuery;
    const querySuffix = qIdx >= 0 ? stripOsmatTokenFromSearch(pathWithQuery.slice(qIdx)) : '';
    const safePath = normalizeRemoteV3Path(rawPathPart);
    if (!safePath) return this.fail(400, 'INVALID_REMOTE_PATH', 'Path traversal outside /v3/remote/ is forbidden.');

    const isCoalescablePath =
      method === 'GET' &&
      (safePath === '/v3/remote/sessions' || /^\/v3\/remote\/runners\/[^/]+\/hello$/i.test(safePath));
    const sharedKey = isCoalescablePath
      ? `${cfg.baseUrl}\0${cfg.token}\0${cfg.cookie}\0${cfg.cfClientId}\0${safePath}${querySuffix}`
      : '';
    const existing = sharedKey ? this.inFlightGets.get(sharedKey) : undefined;
    if (existing) {
      return this.awaitSharedInFlightGet(existing, safeHostLabel(cfg.baseUrl), safePath, options);
    }
    const canCoalesce =
      isCoalescablePath &&
      !options.signal &&
      options.timeoutMs === undefined && options.maxRetries === undefined && options.retryBaseDelayMs === undefined;
    const coalesceKey = canCoalesce ? sharedKey : '';

    const run = async (): Promise<AgentHubProxyResponse> => {
      const host = safeHostLabel(cfg.baseUrl);
      const headers = this.buildHeaders(cfg, payload !== undefined ? { 'Content-Type': 'application/json' } : {});
      const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
      const defaultTimeout = /\/(?:hello|events)$|\/usage\//i.test(safePath) ? LARGE_PAYLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const timeoutMs =
        typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
          ? Math.max(1_000, Math.min(60_000, Math.round(options.timeoutMs)))
          : defaultTimeout;
      const maxRetries = method === 'GET' ? Math.max(0, Math.min(3, Math.floor(options.maxRetries ?? DEFAULT_GET_MAX_RETRIES))) : 0;
      const baseDelayMs =
        typeof options.retryBaseDelayMs === 'number' && Number.isFinite(options.retryBaseDelayMs)
          ? Math.max(0, Math.min(5_000, Math.round(options.retryBaseDelayMs)))
          : DEFAULT_RETRY_BASE_DELAY_MS;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (options.signal?.aborted) return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected before upstream response.');
        try {
          const reqSignal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
          const response = await this.sendRemote(cfg.baseUrl, safePath + querySuffix, {
            method, headers, body: bodyStr,
            signal: reqSignal,
            forceFreshSocket: attempt > 0,
          });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => undefined);
            return this.fail(502, 'AGENTHUB_REDIRECT_BLOCKED', 'Refusing to follow HTTP redirect on AgentHub proxy request.');
          }
          if (method === 'GET' && RETRYABLE_GATEWAY_STATUSES.has(response.status) && attempt < maxRetries) {
            const retryAfter = response.headers.get('retry-after');
            await response.body?.cancel().catch(() => undefined);
            const waitMs = computeRetryDelayMs(attempt, baseDelayMs, retryAfter);
            if (waitMs > 0) await delayWithAbort(waitMs, options.signal);
            continue;
          }
          const parsed = parseJsonObject(await response.text(), 1024);
          return {
            ok: response.ok,
            status: response.status,
            code: response.ok ? undefined : (typeof parsed.error === 'string' ? parsed.error : `HTTP_${response.status}`),
            body: response.ok ? { ok: true, ...parsed } : { ok: false, ...parsed },
          };
        } catch (err) {
          if (options.signal?.aborted) return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected.');
          const info = describeGatewayFetchError(err, timeoutMs);
          if (method === 'GET' && info.retryable && attempt < maxRetries && (!info.timedOut || attempt === 0)) {
            const waitMs = computeRetryDelayMs(attempt, baseDelayMs);
            if (waitMs > 0) {
              try { await delayWithAbort(waitMs, options.signal); }
              catch { return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected.'); }
            }
            continue;
          }
          return this.fail(502, 'AGENTHUB_UNREACHABLE', `AgentHub Gateway unreachable (${host}${safePath}): ${info.detail}`, {
            causeCode: info.code, host, path: safePath, attempts: attempt + 1,
          });
        }
      }
      return this.fail(502, 'AGENTHUB_UNREACHABLE', `AgentHub Gateway unreachable (${host}${safePath})`, { host, path: safePath });
    };

    if (!coalesceKey) return run();
    const promise = run();
    this.inFlightGets.set(coalesceKey, promise);
    try {
      const result = await promise;
      return { ...result, body: { ...result.body } };
    } finally {
      if (this.inFlightGets.get(coalesceKey) === promise) this.inFlightGets.delete(coalesceKey);
    }
  }

  public async proxySseStream(req: IncomingMessage, res: ServerResponse, search: string): Promise<void> {
    const cfg = this.resolveValidatedConfig();
    if (!cfg.ok) {
      writeSseJsonError(res, cfg.code === 'AGENTHUB_NOT_CONFIGURED' ? 503 : 400, { ok: false, error: cfg.code, message: cfg.message });
      return;
    }

    const abort = new AbortController();
    const onDisconnect = (): void => { if (!res.writableEnded) abort.abort(); };
    const onReqClose = (): void => { if (req.destroyed && !req.complete && !res.writableEnded) abort.abort(); };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);
    req.on('close', onReqClose);

    const lastEventId = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '';
    const headers = this.buildHeaders(cfg, {
      Accept: 'text/event-stream', 'Cache-Control': 'no-cache',
      ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
    });
    const cleanSearch = stripOsmatTokenFromSearch(search);
    const connectTimer = setTimeout(() => {
      abort.abort(Object.assign(new Error('SSE upstream connect timed out'), { name: 'TimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' }));
    }, SSE_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    try {
      const upstream = await this.sendRemote(cfg.baseUrl, `/v3/remote/stream${cleanSearch}`, {
        method: 'GET',
        headers,
        signal: abort.signal,
        forceFreshSocket: true,
        isSse: true,
      });
      clearTimeout(connectTimer);
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => undefined);
        writeSseJsonError(res, 502, { ok: false, error: 'AGENTHUB_REDIRECT_BLOCKED', message: 'Refusing to follow HTTP redirect on AgentHub stream.' });
        return;
      }
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        writeSseJsonError(res, upstream.status || 502, { ok: false, error: `HTTP_${upstream.status}`, message: text.slice(0, 400) || `AgentHub stream returned HTTP ${upstream.status}` });
        return;
      }

      const replayEpoch = upstream.headers.get('x-agenthub-replay-epoch');
      res.socket?.setNoDelay(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        ...(replayEpoch ? { 'x-agenthub-replay-epoch': replayEpoch } : {}),
      });
      res.flushHeaders?.();

      const reader = upstream.body.getReader();
      try {
        while (!abort.signal.aborted && !res.writableEnded) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0 && !res.write(value) && !abort.signal.aborted && !res.writableEnded) {
            await new Promise<void>((resolveDrain) => {
              const onDone = (): void => { res.off('drain', onDone); res.off('close', onDone); resolveDrain(); };
              res.once('drain', onDone);
              res.once('close', onDone);
            });
          }
        }
      } finally {
        if (abort.signal.aborted || res.writableEnded) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        if (!res.writableEnded) res.end();
      }
    } catch (err) {
      clearTimeout(connectTimer);
      if (!res.headersSent) {
        const info = describeGatewayFetchError(err, SSE_CONNECT_TIMEOUT_MS);
        const host = safeHostLabel(cfg.baseUrl);
        writeSseJsonError(res, 502, { ok: false, error: 'AGENTHUB_STREAM_ERROR', causeCode: info.code, host, message: `AgentHub stream unreachable (${host}): ${info.detail}` });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      clearTimeout(connectTimer);
      res.off('close', onDisconnect);
      req.off('aborted', onDisconnect);
      req.off('close', onReqClose);
    }
  }
}
