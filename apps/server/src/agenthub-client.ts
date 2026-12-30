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
import { computeRetryDelayMs, delayWithAbort, RETRYABLE_TRANSIENT_HTTP_STATUSES } from '@osmat/plugins';
import {
  type AgentHubProxyResponse,
  type BufferedRemoteResponse,
  buildProxyJsonResponse,
  buildAgentHubHeaders,
  buildLoginErrorResponse,
  computeTailnetBudgetMs,
  computeTailnetPhaseTimeoutMs,
  describeGatewayFetchError,
  type ExpectedStreamMediaType,
  extractAgentHubSessionCookie,
  extractSetCookieHeaders,
  type GatewayFetchErrorInfo,
  isExpectedStreamContentType,
  isInvalidTailnetStreamResponse,
  isRetryableBodyError,
  isValidJsonProxyResponse,
  normalizeRemoteV3Path,
  parseJsonObject,
  readBoundedErrorBody,
  readBufferedResponseWithKeepStatus,
  readFirstStreamChunkWithSignal,
  readResponseTextWithSignal,
  resolveKeepStatusMeta,
  safeHostLabel,
  sanitizeRetryAfterHeader,
  stripOsmatTokenFromSearch,
  tailnetOrigin,
  validateAgentHubBaseUrl,
  readErrorCode,
  writeSseJsonError,
  writeStreamChunkWithBackpressure,
  failProxyResponse,
  type InFlightGetEntry,
  resolveProxyJsonPolicy,
  runWithInFlightGetCoalescing,
} from './agenthub-client-helpers.js';
import { OSMAT_REUSED_SOCKET_ERROR_SYMBOL, requestViaFreshNodeHttp, resolveEnvProxyUrl } from './outbound-http.js';
import { TailnetRouteTracker } from './agenthub-tailnet-router.js';
import type { ProductStore } from './product-store.js';
import { computeAgentHubAuthFingerprint } from './product-store-helpers.js';
import { hasSameUrlOrigin } from './routes-v2.js';

export {
  describeGatewayFetchError,
  extractAgentHubSessionCookie,
  normalizeRemoteV3Path,
  resolveEnvProxyUrl as resolveAgentHubProxyUrl,
  stripOsmatTokenFromSearch,
  validateAgentHubBaseUrl,
};
export type { AgentHubProxyResponse, GatewayFetchErrorInfo };

const NATIVE_GLOBAL_FETCH = globalThis.fetch;
const REQUEST_TIMEOUT_MS = 20_000;
const SYSTEM_TIMEOUT_MS = 10_000;
const LARGE_PAYLOAD_TIMEOUT_MS = 30_000;
const SSE_CONNECT_TIMEOUT_MS = 25_000;
const SSE_ERROR_BODY_TIMEOUT_MS = 2_000;
const DEFAULT_GET_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const RETRYABLE_GATEWAY_STATUSES = new Set(
  [...RETRYABLE_TRANSIENT_HTTP_STATUSES].filter((status) => status !== 429),
);
const TAILNET_CONNECT_MS = 2_000;
const TAILNET_SSE_FIRST_BYTE_MS = 2_000;
const TAILNET_BODY_TIMEOUT_MS = 5_000;

interface RemoteStreamResult {
  response: Response;
  tailnetRoute?: string;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  firstChunk?: Uint8Array;
}

interface UpstreamRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  forceFreshSocket?: boolean;
  isSse?: boolean;
  expectedMediaType?: ExpectedStreamMediaType;
  accountEpoch?: number;
}

export class AgentHubGatewayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly inFlightGets = new Map<string, InFlightGetEntry>();
  private accountEpoch = 0;
  private readonly tailnetRoutes = new TailnetRouteTracker(() => this.accountEpoch);
  private loginSequence = 0;
  public get loginGeneration(): number { return this.loginSequence; }
  private sessionAbort = new AbortController();

  constructor(
    private readonly productStore: ProductStore,
    fetchImpl?: typeof fetch,
    private readonly boundRoutes?: (baseUrl: string, authFingerprint?: string) => readonly string[],
  ) {
    this.hasCustomFetch = fetchImpl !== undefined;
    this.fetchImpl = fetchImpl ?? fetch;
  }

  public resetForAccountChange(): void {
    this.loginSequence += 1;
    this.resetSessionState();
  }

  private resetSessionState(): void {
    this.accountEpoch += 1;
    const prevAbort = this.sessionAbort;
    this.sessionAbort = new AbortController();
    prevAbort.abort(new DOMException('Account session changed', 'AbortError'));
    for (const entry of this.inFlightGets.values()) entry.controller.abort();
    this.inFlightGets.clear();
    this.tailnetRoutes.clear();
  }

  private hasActiveTailnetProbe(baseUrl: string): boolean {
    if (!this.boundRoutes) return false;
    return this.tailnetRoutes.hasActiveProbe(baseUrl, () =>
      this.boundRoutes?.(baseUrl, this.getStatusSummary().authFingerprint),
    );
  }

  private fail(status: number, code: string, message: string, extra?: Record<string, unknown>): AgentHubProxyResponse {
    return failProxyResponse(status, code, message, extra);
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
      headers: forceFreshSocket && !isSse ? { ...headers, Connection: 'close' } : headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal,
    });
  }

  private async sendRemote(base: string, path: string, request: UpstreamRequest): Promise<RemoteStreamResult> {
    const epoch = request.accountEpoch ?? this.accountEpoch;
    const authFingerprint = this.getStatusSummary().authFingerprint;
    const routes = new Set(this.boundRoutes?.(base, authFingerprint).map(tailnetOrigin));
    for (const route of routes) {
      if (!route || route === base) continue;
      const gate = this.tailnetRoutes.tryAcquire(route, request.method);
      if (!gate.allowed) continue;
      const headers = { ...request.headers };
      delete headers['CF-Access-Client-Id'];
      delete headers['CF-Access-Client-Secret'];
      const routeAbort = new AbortController();
      const routeSignal = AbortSignal.any([request.signal, routeAbort.signal]);
      let timer = setTimeout(() => routeAbort.abort(new DOMException('Gateway connect timeout', 'TimeoutError')), TAILNET_CONNECT_MS);
      timer.unref?.();
      let headersReceived = false;
      try {
        let response: Response;
        try {
          response = await this.sendUpstream({
            ...request, url: route + path, headers, direct: true, signal: routeSignal,
          });
        } catch (err) {
          if (request.signal.aborted) throw err;
          const isStaleReused = Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[OSMAT_REUSED_SOCKET_ERROR_SYMBOL]);
          if (!isStaleReused || request.forceFreshSocket) throw err;
          response = await this.sendUpstream({
            ...request, url: route + path, headers, direct: true, forceFreshSocket: true, signal: routeSignal,
          });
        }
        headersReceived = true;
        clearTimeout(timer);
        if (RETRYABLE_GATEWAY_STATUSES.has(response.status)) {
          this.tailnetRoutes.markCooldown(route, epoch);
          if (request.method === 'GET') {
            void response.body?.cancel().catch(() => undefined);
            continue;
          }
          return { response, tailnetRoute: route };
        }
        if (request.isSse && response.ok) {
          const contentType = response.headers.get('content-type');
          const expectedMedia = request.expectedMediaType ?? 'text/event-stream';
          if (!response.body || isInvalidTailnetStreamResponse(contentType, expectedMedia)) {
            void response.body?.cancel().catch(() => undefined);
            this.tailnetRoutes.markCooldown(route, epoch);
            continue;
          }
          if (expectedMedia === 'application/octet-stream' && !isExpectedStreamContentType(contentType, expectedMedia)) {
            this.tailnetRoutes.markHealthy(route, epoch, gate.releaseProbe);
            return { response, tailnetRoute: route };
          }
          timer = setTimeout(() => routeAbort.abort(new DOMException('Gateway SSE first-byte timeout', 'TimeoutError')), TAILNET_SSE_FIRST_BYTE_MS);
          timer.unref?.();
          const first = await readFirstStreamChunkWithSignal(response.body, routeSignal);
          if (!first) {
            this.tailnetRoutes.markCooldown(route, epoch);
            continue;
          }
          this.tailnetRoutes.markHealthy(route, epoch, gate.releaseProbe);
          return { response, tailnetRoute: route, reader: first.reader, firstChunk: first.firstChunk };
        }
        this.tailnetRoutes.markHealthy(route, epoch, gate.releaseProbe);
        return { response, tailnetRoute: route };
      } catch (err) {
        if (request.signal.aborted) throw err;
        const retryable = headersReceived
          ? isRetryableBodyError(err, routeAbort.signal.aborted)
          : (routeAbort.signal.aborted || describeGatewayFetchError(err).retryable);
        if (!retryable) throw err;
        this.tailnetRoutes.markCooldown(route, epoch);
        if (request.method !== 'GET') throw err;
      } finally {
        clearTimeout(timer);
        if (gate.releaseProbe) this.tailnetRoutes.releaseProbe(route, epoch);
      }
    }
    const response = await this.sendUpstream({ ...request, url: base + path });
    return { response };
  }

  private async sendRemoteText(
    base: string,
    path: string,
    request: Omit<UpstreamRequest, 'signal' | 'isSse'> & {
      signal?: AbortSignal;
      timeoutMs: number;
      skipRetryableBody?: boolean;
    },
  ): Promise<BufferedRemoteResponse> {
    const epoch = request.accountEpoch ?? this.accountEpoch;
    const isGet = request.method === 'GET';
    const callerSignal = request.signal;
    const overallTimeout = AbortSignal.timeout(request.timeoutMs);
    const reqSignal = callerSignal ? AbortSignal.any([callerSignal, overallTimeout]) : overallTimeout;
    const tailnetDeadlineMs = isGet ? Date.now() + computeTailnetBudgetMs(request.timeoutMs) : undefined;
    const authFingerprint = this.getStatusSummary().authFingerprint;
    const routes = new Set(this.boundRoutes?.(base, authFingerprint).map(tailnetOrigin));

    for (const route of routes) {
      if (!route || route === base) continue;
      const connectTimeoutMs = tailnetDeadlineMs !== undefined
        ? computeTailnetPhaseTimeoutMs(TAILNET_CONNECT_MS, tailnetDeadlineMs)
        : undefined;
      if (connectTimeoutMs !== undefined && connectTimeoutMs <= 0) break;
      const gate = this.tailnetRoutes.tryAcquire(route, request.method);
      if (!gate.allowed) continue;
      const headers = { ...request.headers };
      delete headers['CF-Access-Client-Id'];
      delete headers['CF-Access-Client-Secret'];
      const routeAbort = isGet ? new AbortController() : undefined;
      const routeSignal = routeAbort ? AbortSignal.any([reqSignal, routeAbort.signal]) : reqSignal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (routeAbort && connectTimeoutMs !== undefined) {
        timer = setTimeout(() => routeAbort.abort(new DOMException('Gateway connect timeout', 'TimeoutError')), connectTimeoutMs);
        timer.unref?.();
      }

      const consumeTailnetResponse = async (response: Response): Promise<BufferedRemoteResponse | null> => {
        if (timer) { clearTimeout(timer); timer = undefined; }
        const contentType = response.headers.get('content-type');
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => undefined);
          this.tailnetRoutes.markHealthy(route, epoch, gate.releaseProbe);
          return { ok: response.ok, status: response.status, contentType, retryAfter: null, text: '' };
        }
        const isRetryableGatewayStatus = RETRYABLE_GATEWAY_STATUSES.has(response.status);
        if (isRetryableGatewayStatus) {
          this.tailnetRoutes.markCooldown(route, epoch);
          if (isGet) {
            void response.body?.cancel().catch(() => undefined);
            return null;
          }
        }
        const { retryAfter, keepStatus } = resolveKeepStatusMeta(response);
        if (routeAbort && tailnetDeadlineMs !== undefined) {
          const bodyTimeoutMs = computeTailnetPhaseTimeoutMs(TAILNET_BODY_TIMEOUT_MS, tailnetDeadlineMs);
          if (bodyTimeoutMs <= 0) {
            void response.body?.cancel().catch(() => undefined);
            if (keepStatus) {
              if (callerSignal?.aborted) throw callerSignal.reason ?? new DOMException('Request aborted', 'AbortError');
              return { ok: false, status: response.status, contentType, retryAfter, text: '' };
            }
            routeAbort.abort(new DOMException('Gateway body timeout', 'TimeoutError'));
            throw routeAbort.signal.reason;
          }
          timer = setTimeout(() => routeAbort.abort(new DOMException('Gateway body timeout', 'TimeoutError')), bodyTimeoutMs);
          timer.unref?.();
        }
        try {
          const text = await readResponseTextWithSignal(response, routeSignal);
          if (response.ok && !isValidJsonProxyResponse(response.status, contentType, text)) {
            this.tailnetRoutes.markCooldown(route, epoch);
            if (isGet) return null;
            return { ok: response.ok, status: response.status, contentType, retryAfter, text };
          }
          if (!isRetryableGatewayStatus) {
            this.tailnetRoutes.markHealthy(route, epoch, gate.releaseProbe);
          }
          return { ok: response.ok, status: response.status, contentType, retryAfter, text };
        } catch (err) {
          void response.body?.cancel().catch(() => undefined);
          if (keepStatus && !callerSignal?.aborted) {
            return { ok: false, status: response.status, contentType, retryAfter, text: '' };
          }
          throw err;
        }
      };

      let headersReceived = false;
      try {
        let response: Response;
        try {
          response = await this.sendUpstream({
            method: request.method, headers, body: request.body,
            forceFreshSocket: request.forceFreshSocket, url: route + path, direct: true, signal: routeSignal,
          });
        } catch (err) {
          if (callerSignal?.aborted) throw err;
          const isStaleReused = Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[OSMAT_REUSED_SOCKET_ERROR_SYMBOL]);
          if (!isStaleReused || request.forceFreshSocket) throw err;
          response = await this.sendUpstream({
            method: request.method, headers, body: request.body,
            forceFreshSocket: true, url: route + path, direct: true, signal: routeSignal,
          });
        }
        headersReceived = true;
        const buffered = await consumeTailnetResponse(response);
        if (buffered) return buffered;
      } catch (err) {
        if (callerSignal?.aborted) throw err;
        const routeAborted = Boolean(routeAbort?.signal.aborted);
        const retryable = headersReceived
          ? isRetryableBodyError(err, routeAborted)
          : (routeAborted || describeGatewayFetchError(err).retryable);
        if (!retryable) throw err;
        this.tailnetRoutes.markCooldown(route, epoch);
        if (!isGet || (overallTimeout.aborted && !routeAborted)) throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (gate.releaseProbe) this.tailnetRoutes.releaseProbe(route, epoch);
      }
    }

    const fallback = await this.sendUpstream({
      method: request.method, headers: request.headers, body: request.body,
      forceFreshSocket: request.forceFreshSocket, url: base + path, signal: reqSignal,
    });
    const fallbackContentType = fallback.headers.get('content-type');
    if (fallback.status >= 300 && fallback.status < 400) {
      await fallback.body?.cancel().catch(() => undefined);
      return { ok: fallback.ok, status: fallback.status, contentType: fallbackContentType, retryAfter: null, text: '' };
    }
    if (request.skipRetryableBody && RETRYABLE_GATEWAY_STATUSES.has(fallback.status)) {
      const retryAfter = fallback.headers.get('retry-after');
      await fallback.body?.cancel().catch(() => undefined);
      return { ok: fallback.ok, status: fallback.status, contentType: fallbackContentType, retryAfter, text: '' };
    }
    return readBufferedResponseWithKeepStatus(fallback, reqSignal, callerSignal);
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
    const attempt = ++this.loginSequence;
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
      if (attempt !== this.loginSequence) return this.fail(409, 'LOGIN_SUPERSEDED', '登录已被后续操作取代。');
      if (!response.ok) {
        return buildLoginErrorResponse(response.status, response.headers.get('retry-after'), parsed);
      }

      const cookie = extractAgentHubSessionCookie(extractSetCookieHeaders(response.headers), validated.isHttps);
      const bodyToken = (typeof parsed.token === 'string' && parsed.token.trim()) || (typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) || '';
      if (!cookie && !bodyToken) return this.fail(502, 'MISSING_SESSION_COOKIE', 'AgentHub login succeeded without a session cookie or token.');

      this.resetSessionState();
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
    this.resetForAccountChange();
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
        headers: buildAgentHubHeaders(cfg, { 'Content-Type': 'application/json' }),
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

    const { timeoutMs, maxRetries, baseDelayMs, canCoalesce, sharedKey, fallbackReadKey } = resolveProxyJsonPolicy({
      method,
      safePath,
      querySuffix,
      cfg,
      options,
      hasActiveTailnetProbe: this.hasActiveTailnetProbe(cfg.baseUrl),
      defaults: {
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        systemTimeoutMs: SYSTEM_TIMEOUT_MS,
        largePayloadTimeoutMs: LARGE_PAYLOAD_TIMEOUT_MS,
        maxRetries: DEFAULT_GET_MAX_RETRIES,
        retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
      },
    });

    const sessionEpoch = this.accountEpoch;
    const sessionSignal = this.sessionAbort.signal;

    const run = async (upstreamSignal?: AbortSignal): Promise<AgentHubProxyResponse> => {
      const effectiveSignal = method === 'GET'
        ? (upstreamSignal ? AbortSignal.any([upstreamSignal, sessionSignal]) : sessionSignal)
        : upstreamSignal;
      const host = safeHostLabel(cfg.baseUrl);
      const headers = buildAgentHubHeaders(cfg, payload !== undefined ? { 'Content-Type': 'application/json' } : {});
      const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (effectiveSignal?.aborted || (method === 'GET' && sessionEpoch !== this.accountEpoch)) {
          return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected before upstream response.');
        }
        try {
          const response = await this.sendRemoteText(cfg.baseUrl, safePath + querySuffix, {
            method, headers, body: bodyStr,
            signal: effectiveSignal,
            timeoutMs,
            forceFreshSocket: attempt > 0,
            skipRetryableBody: method === 'GET' && attempt < maxRetries,
            accountEpoch: sessionEpoch,
          });
          if (method === 'GET' && sessionEpoch !== this.accountEpoch) {
            return this.fail(499, 'CLIENT_ABORTED', 'Account session changed before upstream response.');
          }
          if (response.status >= 300 && response.status < 400) {
            return this.fail(502, 'AGENTHUB_REDIRECT_BLOCKED', 'Refusing to follow HTTP redirect on AgentHub proxy request.');
          }
          if (method === 'GET' && RETRYABLE_GATEWAY_STATUSES.has(response.status) && attempt < maxRetries) {
            const waitMs = computeRetryDelayMs(attempt, baseDelayMs, response.retryAfter);
            if (waitMs > 0) await delayWithAbort(waitMs, effectiveSignal);
            continue;
          }
          return buildProxyJsonResponse(method, response);
        } catch (err) {
          if (effectiveSignal?.aborted || (method === 'GET' && sessionEpoch !== this.accountEpoch)) {
            return this.fail(499, 'CLIENT_ABORTED', 'Client disconnected.');
          }
          const info = describeGatewayFetchError(err, timeoutMs);
          if (
            method === 'GET' &&
            (info.retryable || isRetryableBodyError(err, false)) &&
            attempt < maxRetries &&
            (!info.timedOut || attempt === 0)
          ) {
            const waitMs = computeRetryDelayMs(attempt, baseDelayMs);
            if (waitMs > 0) {
              try { await delayWithAbort(waitMs, effectiveSignal); }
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

    return runWithInFlightGetCoalescing(
      this.inFlightGets,
      sharedKey,
      canCoalesce,
      safeHostLabel(cfg.baseUrl),
      safePath,
      options,
      run,
      fallbackReadKey,
    );
  }

  /** Relays one long response: session events, or desktop video when `desktopPath` is given. */
  public async proxySseStream(req: IncomingMessage, res: ServerResponse, search: string, desktopPath?: string): Promise<void> {
    const mediaType = desktopPath ? 'application/octet-stream' : 'text/event-stream';
    const cfg = this.resolveValidatedConfig();
    if (!cfg.ok) {
      writeSseJsonError(res, cfg.code === 'AGENTHUB_NOT_CONFIGURED' ? 503 : 400, { ok: false, error: cfg.code, message: cfg.message });
      return;
    }

    const sessionEpoch = this.accountEpoch;
    const sessionSignal = this.sessionAbort.signal;
    const abort = new AbortController();
    const onDisconnect = (): void => { if (!res.writableEnded) abort.abort(); };
    const onReqClose = (): void => { if (req.destroyed && !req.complete && !res.writableEnded) abort.abort(); };
    const onSessionAbort = (): void => { abort.abort(sessionSignal.reason); };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);
    req.on('close', onReqClose);
    if (sessionSignal.aborted) abort.abort(sessionSignal.reason);
    else sessionSignal.addEventListener('abort', onSessionAbort, { once: true });

    const lastEventId = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '';
    const headers = buildAgentHubHeaders(cfg, {
      Accept: mediaType, 'Cache-Control': 'no-cache',
      ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
    });
    const cleanSearch = stripOsmatTokenFromSearch(search);
    const connectTimer = setTimeout(() => {
      abort.abort(Object.assign(new Error('SSE upstream connect timed out'), { name: 'TimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' }));
    }, SSE_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    try {
      const { response: upstream, tailnetRoute, reader: initialReader, firstChunk } = await this.sendRemote(
        cfg.baseUrl,
        `${desktopPath ?? '/v3/remote/stream'}${cleanSearch}`,
        {
          method: 'GET',
          headers,
          signal: abort.signal,
          forceFreshSocket: true,
          isSse: true,
          expectedMediaType: mediaType,
          accountEpoch: sessionEpoch,
        },
      );
      clearTimeout(connectTimer);
      if (abort.signal.aborted || sessionEpoch !== this.accountEpoch || res.writableEnded) {
        await (initialReader ? initialReader.cancel() : upstream.body?.cancel())?.catch(() => undefined);
        initialReader?.releaseLock();
        if (!res.headersSent) writeSseJsonError(res, 499, { ok: false, error: 'CLIENT_ABORTED', message: 'Account session changed.' });
        else if (!res.writableEnded) res.end();
        return;
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => undefined);
        writeSseJsonError(res, 502, { ok: false, error: 'AGENTHUB_REDIRECT_BLOCKED', message: 'Refusing to follow HTTP redirect on AgentHub stream.' });
        return;
      }
      if (!upstream.ok || (!upstream.body && !initialReader)) {
        const text = await readBoundedErrorBody(upstream, abort.signal, SSE_ERROR_BODY_TIMEOUT_MS);
        if (res.writableEnded || res.headersSent) return;
        if (sessionEpoch !== this.accountEpoch) {
          writeSseJsonError(res, 499, { ok: false, error: 'CLIENT_ABORTED', message: 'Account session changed.' });
          return;
        }
        const retryAfter = sanitizeRetryAfterHeader(upstream.headers.get('retry-after'));
        writeSseJsonError(
          res,
          upstream.status || 502,
          { ok: false, error: (desktopPath && readErrorCode(text)) || `HTTP_${upstream.status}`, message: text.slice(0, 400) || `AgentHub stream returned HTTP ${upstream.status}` },
          retryAfter ? { 'Retry-After': retryAfter } : undefined,
        );
        return;
      }

      if (!isExpectedStreamContentType(upstream.headers.get('content-type'), mediaType)) {
        await (initialReader ? initialReader.cancel() : upstream.body?.cancel())?.catch(() => undefined);
        initialReader?.releaseLock();
        if (desktopPath) writeSseJsonError(res, 501, { ok: false, error: 'desktop_stream_unsupported' });
        else writeSseJsonError(res, 502, { ok: false, error: 'AGENTHUB_INVALID_RESPONSE', message: 'AgentHub stream returned an invalid content type.' });
        return;
      }

      const replayEpoch = upstream.headers.get('x-agenthub-replay-epoch');
      res.socket?.setNoDelay(true);
      res.writeHead(200, {
        'Content-Type': desktopPath ? mediaType : `${mediaType}; charset=utf-8`, 'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        ...(replayEpoch ? { 'x-agenthub-replay-epoch': replayEpoch } : {}),
      });
      res.flushHeaders?.();

      const reader = initialReader ?? upstream.body!.getReader();
      try {
        if (firstChunk && !abort.signal.aborted && !res.writableEnded) {
          await writeStreamChunkWithBackpressure(res, firstChunk, abort.signal);
        }
        while (!abort.signal.aborted && !res.writableEnded) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) await writeStreamChunkWithBackpressure(res, value, abort.signal);
        }
      } catch (streamErr) {
        if (tailnetRoute && !abort.signal.aborted && !res.writableEnded && isRetryableBodyError(streamErr, false)) {
          this.tailnetRoutes.markCooldown(tailnetRoute, sessionEpoch);
        }
        throw streamErr;
      } finally {
        if (abort.signal.aborted || res.writableEnded) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        if (!res.writableEnded) res.end();
      }
    } catch (err) {
      clearTimeout(connectTimer);
      if (!res.headersSent) {
        if (sessionSignal.aborted || sessionEpoch !== this.accountEpoch) {
          writeSseJsonError(res, 499, { ok: false, error: 'CLIENT_ABORTED', message: 'Account session changed.' });
        } else {
          const info = describeGatewayFetchError(err, SSE_CONNECT_TIMEOUT_MS);
          const host = safeHostLabel(cfg.baseUrl);
          writeSseJsonError(res, 502, { ok: false, error: 'AGENTHUB_STREAM_ERROR', causeCode: info.code, host, message: `AgentHub stream unreachable (${host}): ${info.detail}` });
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      clearTimeout(connectTimer);
      res.off('close', onDisconnect);
      req.off('aborted', onDisconnect);
      req.off('close', onReqClose);
      sessionSignal.removeEventListener('abort', onSessionAbort);
    }
  }
}
