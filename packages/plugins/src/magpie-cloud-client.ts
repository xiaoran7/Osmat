/**
 * Osmat v2.4.8 — Isomorphic Cloud-Only Read-Only Magpie `:3425` Plugin Client (`magpie-cloud-client.ts`).
 * - Pure Fetch + URL + AbortSignal (zero Node/DOM dependencies; runs in Server, Web, and tests).
 * - Strictly targets Magpie Gateway `:3425` read/telemetry/MCP endpoints (ZERO `:3430` control mutations).
 * - Enforces HTTPS for public hosts (allows plain HTTP only for loopback/LAN/Tailnet; strict HTTPS with CF Access).
 * - Detects `403 gateway_key_held` and automatically degrades dashboard to `/v1/magpie/limit` + own requests.
 * Author: Tanner
 */
import type {
  MagpieAccountEntry,
  MagpieConcurrencyResponse,
  MagpieDashboardSnapshot,
  MagpieHelloPayload,
  MagpieKeyLimitResponse,
  MagpieMcpCallResult,
  MagpieMcpServerInfo,
  MagpieQuotaCardsResponse,
  MagpieSessionRouteResponse,
  MagpieStatuslinePayload,
  MagpieTraceEntry,
  MagpieTraceResponse,
  MagpieUsageLedgerPage,
  MagpieUsageSummaryResponse,
} from '@osmat/protocol';
import { classifyMagpieModel, type RawMagpieModel } from './magpie-plugin.js';
import {
  OSMAT_FRESH_SOCKET_SYMBOL,
  computeRetryDelayMs,
  delayWithAbort,
  describeFetchError,
  fetchWithIdempotentRetry,
  sanitizeUrlForError,
} from './http-resilience.js';
import {
  asNum,
  asObj,
  asOptNum,
  asStr,
  clampQueryLimit,
  extractMcpRpcError,
  nonEmptyStr,
  normalizeBucketList,
  normalizeQuotaCard,
  normalizeRequestRow,
  parseMcpRpcResponse,
  resolveUsageTotalTokens,
  summarizeUsageWindowFromSeries,
} from './magpie-cloud-normalizers.js';

export interface MagpieCloudClientOptions {
  baseUrl: string;
  apiKey?: string;
  cfClientId?: string;
  cfClientSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export class MagpieCloudError extends Error {
  public readonly status: number;
  public readonly errorCode: string;
  public readonly isHeldKey: boolean;
  public readonly causeCode?: string;

  constructor(status: number, errorCode: string, message: string, causeCode?: string) {
    super(message);
    this.name = 'MagpieCloudError';
    this.status = status;
    this.errorCode = errorCode;
    this.isHeldKey = status === 403 && errorCode === 'gateway_key_held';
    if (causeCode) this.causeCode = causeCode;
  }
}

function isLocalLanOrTailnetHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.ts.net') || h.endsWith('.local')) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  return false;
}

export function validateMagpieEndpoint(
  rawBaseUrl: string,
  hasCfAccessHeaders = false,
): { ok: true; normalizedBaseUrl: string; isHttps: boolean } | { ok: false; code: string; message: string } {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    return { ok: false, code: 'MAGPIE_NOT_CONFIGURED', message: 'Magpie Gateway URL is not configured.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'MAGPIE_INVALID_URL', message: 'Invalid Magpie Gateway URL.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'MAGPIE_INVALID_SCHEME', message: 'Only http:// and https:// URLs are allowed.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'MAGPIE_CREDENTIALS_IN_URL', message: 'Credentials must not be embedded in the URL.' };
  }
  if (parsed.port === '3430') {
    return {
      ok: false,
      code: 'MAGPIE_CONTROL_PORT_FORBIDDEN',
      message: 'Magpie control-plane port :3430 is strictly forbidden; connect only to the read-only/inference gateway (e.g. :3425).',
    };
  }
  const isHttps = parsed.protocol === 'https:';
  if (hasCfAccessHeaders && !isHttps) {
    return {
      ok: false,
      code: 'MAGPIE_CF_REQUIRES_HTTPS',
      message: 'Cloudflare Access Service Token headers require an https:// endpoint.',
    };
  }
  if (!isHttps && !isLocalLanOrTailnetHost(parsed.hostname)) {
    return {
      ok: false,
      code: 'MAGPIE_HTTPS_REQUIRED',
      message: 'Public Magpie endpoints must use https:// (plain http:// is restricted to loopback, LAN, or Tailnet).',
    };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  const normalizedBaseUrl = `${parsed.origin}${cleanPath}`;
  return { ok: true, normalizedBaseUrl, isHttps };
}

export class MagpieCloudClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly cfClientId: string;
  private readonly cfClientSecret: string;
  private readonly timeoutMs: number;
  private readonly hasExplicitTimeout: boolean;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MagpieCloudClientOptions) {
    const hasCf = Boolean(options.cfClientId?.trim() || options.cfClientSecret?.trim());
    const valid = validateMagpieEndpoint(options.baseUrl, hasCf);
    if (!valid.ok) {
      throw new MagpieCloudError(valid.code === 'MAGPIE_NOT_CONFIGURED' ? 503 : 400, valid.code, valid.message);
    }
    this.baseUrl = valid.normalizedBaseUrl;
    this.apiKey = (options.apiKey ?? '').trim();
    this.cfClientId = (options.cfClientId ?? '').trim();
    this.cfClientSecret = (options.cfClientSecret ?? '').trim();
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.hasExplicitTimeout = options.timeoutMs !== undefined;
    this.maxRetries = typeof options.maxRetries === 'number' && Number.isFinite(options.maxRetries) ? options.maxRetries : 1;
    this.retryBaseDelayMs = typeof options.retryBaseDelayMs === 'number' && Number.isFinite(options.retryBaseDelayMs) ? options.retryBaseDelayMs : 200;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'osmat-magpie-plugin/2.10.9',
      ...extra,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.cfClientId && this.cfClientSecret) {
      headers['CF-Access-Client-Id'] = this.cfClientId;
      headers['CF-Access-Client-Secret'] = this.cfClientSecret;
    }
    return headers;
  }

  private async requestRaw(
    method: 'GET' | 'POST',
    path: string,
    opts?: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      responseMode?: 'json' | 'text' | 'mcp';
    },
  ): Promise<{ status: number; contentType: string; text: string; json: unknown | null }> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const responseMode = opts?.responseMode ?? 'json';
    const headers = this.buildHeaders({
      ...(opts?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...opts?.headers,
    });
    const toUnreachable = (err: unknown): MagpieCloudError => {
      if (opts?.signal?.aborted) {
        return new MagpieCloudError(
          502,
          'MAGPIE_REQUEST_ABORTED',
          `Magpie Gateway request aborted (${sanitizeUrlForError(url)})`,
          'ABORT_ERR',
        );
      }
      const info = describeFetchError(err, timeoutMs);
      return new MagpieCloudError(
        502,
        'MAGPIE_GATEWAY_UNREACHABLE',
        `Magpie Gateway unreachable (${sanitizeUrlForError(url)}): ${info.detail}`,
        info.code,
      );
    };
    const isGet = method === 'GET';
    const maxBodyRetries = isGet ? Math.max(0, Math.min(3, Math.floor(this.maxRetries))) : 0;

    for (let bodyAttempt = 0; ; bodyAttempt += 1) {
      const reqInit: RequestInit & Record<symbol, unknown> = {
        method,
        headers,
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      };
      if (bodyAttempt > 0) reqInit[OSMAT_FRESH_SOCKET_SYMBOL] = true;
      let res: Response;
      try {
        res = await fetchWithIdempotentRetry({
          fetchImpl: this.fetchImpl,
          url,
          init: reqInit,
          timeoutMs,
          externalSignal: opts?.signal,
          maxRetries: bodyAttempt === 0 ? this.maxRetries : 0,
          retryBaseDelayMs: this.retryBaseDelayMs,
        });
      } catch (err) {
        throw toUnreachable(err);
      }
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => undefined);
        throw new MagpieCloudError(
          502,
          'MAGPIE_REDIRECT_BLOCKED',
          `Magpie Gateway returned redirect HTTP ${res.status}; auto-redirects are blocked for security.`,
        );
      }
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        const info = describeFetchError(err, timeoutMs);
        if (isGet && !opts?.signal?.aborted && info.retryable && bodyAttempt < maxBodyRetries && (!info.timedOut || bodyAttempt === 0)) {
          const waitMs = computeRetryDelayMs(bodyAttempt, this.retryBaseDelayMs);
          if (waitMs > 0) {
            try { await delayWithAbort(waitMs, opts?.signal); } catch (abortErr) { throw toUnreachable(abortErr); }
          }
          continue;
        }
        throw toUnreachable(err);
      }
      const trimmed = text.trim();
      let parsed: unknown | null = null;
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { parsed = JSON.parse(trimmed) as unknown; } catch { parsed = null; }
      }
      if (!res.ok) {
        const obj = asObj(parsed);
        const errObj = asObj(obj.error);
        const errCode = nonEmptyStr(errObj.code) || nonEmptyStr(obj.code) || nonEmptyStr(obj.error) || `HTTP_${res.status}`;
        const errMsg = nonEmptyStr(errObj.message) || nonEmptyStr(obj.message) || `Magpie Gateway returned HTTP ${res.status}`;
        throw new MagpieCloudError(res.status, errCode, errMsg);
      }
      const hasJsonObject = parsed !== null && typeof parsed === 'object';
      if (!hasJsonObject) {
        const isHtml = contentType.includes('html') || /^<(?:!doctype\s+html|html\b)/i.test(trimmed);
        const allowPlainText = responseMode === 'text' && contentType.startsWith('text/') && !isHtml && trimmed.length > 0;
        const allowMcpSse = responseMode === 'mcp' && contentType.includes('text/event-stream');
        if (!allowPlainText && !allowMcpSse) {
          throw new MagpieCloudError(
            502,
            'MAGPIE_INVALID_RESPONSE',
            `Magpie Gateway returned non-JSON response (${contentType || 'unknown content-type'}) for ${sanitizeUrlForError(url)}.`,
          );
        }
      }
      return { status: res.status, contentType, text, json: parsed };
    }
  }

  public async probeHello(signal?: AbortSignal): Promise<MagpieHelloPayload> {
    const res = await this.requestRaw('GET', '/api/hello', { timeoutMs: Math.min(this.timeoutMs, 6_000), signal });
    const o = asObj(res.json);
    return {
      ok: true,
      service: asStr(o.service ?? o.name, 'magpie'),
      version: asStr(o.version ?? o.app_version) || undefined,
      commit: asStr(o.commit ?? o.git_commit) || undefined,
      modelsCount: asOptNum(o.models_count ?? o.modelsCount),
      raw: o,
    };
  }

  public async listModels(opts?: { includeDrawers?: boolean; includePrices?: boolean; timeoutMs?: number; signal?: AbortSignal }) {
    const res = await this.requestRaw('GET', '/v1/models', {
      headers: {
        ...(opts?.includePrices !== false ? { 'X-Magpie-Prices': '1' } : {}),
        ...(opts?.includeDrawers !== false ? { 'X-Magpie-Drawers': '1' } : {}),
      },
      timeoutMs: opts?.timeoutMs ?? Math.min(this.timeoutMs, 8_000),
      signal: opts?.signal,
    });
    const o = asObj(res.json);
    const list = Array.isArray(o.data) ? (o.data as RawMagpieModel[]) : [];
    return list
      .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
      .map((raw) => classifyMagpieModel(raw));
  }

  public async getStatusline(signal?: AbortSignal): Promise<MagpieStatuslinePayload> {
    const res = await this.requestRaw('GET', '/v1/magpie/statusline?format=json', {
      timeoutMs: Math.min(this.timeoutMs, 6_000),
      signal,
      responseMode: 'text',
    });
    const o = asObj(res.json);
    const text = res.json !== null
      ? nonEmptyStr(o.text) || nonEmptyStr(o.line) || nonEmptyStr(o.summary)
      : res.text.trim();
    const compact = nonEmptyStr(o.compact) || nonEmptyStr(o.short) || text.slice(0, 64);
    return {
      ok: true,
      text,
      compact,
      activeRequests: asOptNum(o.active_requests ?? o.active),
      todayCostUsd: asOptNum(o.today_cost_usd ?? o.cost_today ?? o.cost),
      todayTokens: asOptNum(o.today_tokens ?? o.tokens_today ?? o.tokens),
      lowestQuotaPct: asOptNum(o.lowest_quota_pct ?? o.min_quota_pct ?? o.quota_pct),
      raw: o,
    };
  }

  public async getQuotaCards(signal?: AbortSignal): Promise<MagpieQuotaCardsResponse> {
    const res = await this.requestRaw('GET', '/v1/magpie/quotas/cards', { signal });
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(asObj(res.json).cards)
        ? (asObj(res.json).cards as unknown[])
        : Array.isArray(asObj(res.json).data)
          ? (asObj(res.json).data as unknown[])
          : [];
    return {
      ok: true,
      cards: rawList.map(normalizeQuotaCard),
      updatedAt: asStr(asObj(res.json).updated_at ?? asObj(res.json).updatedAt) || undefined,
      raw: res.json,
    };
  }

  public async refreshQuotas(): Promise<MagpieQuotaCardsResponse> {
    await this.requestRaw('POST', '/v1/magpie/quotas/refresh', { body: {} });
    return this.getQuotaCards();
  }

  public async getAccounts(signal?: AbortSignal): Promise<MagpieAccountEntry[]> {
    const res = await this.requestRaw('GET', '/v1/magpie/accounts', { signal });
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(asObj(res.json).accounts)
        ? (asObj(res.json).accounts as unknown[])
        : Array.isArray(asObj(res.json).data)
          ? (asObj(res.json).data as unknown[])
          : [];
    return rawList.map((item, idx) => {
      const o = asObj(item);
      return {
        id: asStr(o.id ?? o.name ?? o.account, `acc_${idx}`),
        provider: asStr(o.provider ?? o.kind ?? o.vendor, 'unknown'),
        label: asStr(o.label ?? o.name ?? o.email ?? o.id, `Account #${idx + 1}`),
        email: asStr(o.email) || undefined,
        status: asStr(o.status ?? (o.disabled ? 'disabled' : 'active'), 'active'),
        active: o.active !== false && !o.disabled,
        cooldownUntil: asStr(o.cooldown_until ?? o.cooldownUntil) || undefined,
        models: Array.isArray(o.models) ? o.models.map(String) : undefined,
        raw: o,
      };
    });
  }

  public async getUsage(window = '24h', signal?: AbortSignal): Promise<MagpieUsageSummaryResponse> {
    const qs = `?window=${encodeURIComponent(window)}`;
    const res = await this.requestRaw('GET', `/v1/magpie/usage${qs}`, { signal });
    const o = asObj(res.json);
    const windowed = summarizeUsageWindowFromSeries(o, window);
    if (windowed) {
      return {
        ok: true,
        window,
        ...windowed,
      };
    }
    const totals = asObj(o.totals ?? o.summary ?? o);
    const input = asNum(totals.input_tokens ?? totals.inputTokens ?? totals.input);
    const output = asNum(totals.output_tokens ?? totals.outputTokens ?? totals.output);
    const cacheRead = asNum(totals.cache_read_tokens ?? totals.cacheReadTokens ?? totals.cache_read);
    const cacheWrite = asNum(totals.cache_write_tokens ?? totals.cacheWriteTokens ?? totals.cache_write);
    return {
      ok: true,
      window,
      requests: asNum(totals.requests ?? totals.calls ?? totals.count),
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: resolveUsageTotalTokens(totals, input, output, cacheRead, cacheWrite),
      costUsd: asNum(totals.cost_usd ?? totals.costUsd ?? totals.cost),
      errors: asNum(totals.errors),
      byModel: normalizeBucketList(o.by_model ?? o.byModel ?? o.models).slice(0, 24),
      byProvider: normalizeBucketList(o.by_provider ?? o.byProvider ?? o.providers).slice(0, 24),
      byAccount: normalizeBucketList(o.by_account ?? o.byAccount ?? o.accounts).slice(0, 24),
    };
  }

  public async getUsageRequests(params?: { limit?: number; cursor?: string; model?: string; signal?: AbortSignal }): Promise<MagpieUsageLedgerPage> {
    const qs = new URLSearchParams();
    qs.set('limit', String(clampQueryLimit(params?.limit)));
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.model) qs.set('model', params.model);
    const res = await this.requestRaw('GET', `/v1/magpie/usage/requests?${qs.toString()}`, { signal: params?.signal });
    const o = asObj(res.json);
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(o.rows)
        ? o.rows
        : Array.isArray(o.requests)
          ? o.requests
          : Array.isArray(o.items)
            ? o.items
            : Array.isArray(o.data)
              ? o.data
              : [];
    return {
      ok: true,
      items: rawList.map(normalizeRequestRow),
      total: asOptNum(o.total),
      nextCursor: typeof o.next_cursor === 'string' ? o.next_cursor : typeof o.nextCursor === 'string' ? o.nextCursor : null,
    };
  }

  public async queryUsageRequests(body: Record<string, unknown>): Promise<MagpieUsageLedgerPage> {
    const res = await this.requestRaw('POST', '/v1/magpie/usage/requests', { body });
    const o = asObj(res.json);
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(o.rows)
        ? o.rows
        : Array.isArray(o.requests)
          ? o.requests
          : Array.isArray(o.items)
            ? o.items
            : Array.isArray(o.data)
              ? o.data
              : [];
    return {
      ok: true,
      items: rawList.map(normalizeRequestRow),
      total: asOptNum(o.total),
      nextCursor: typeof o.next_cursor === 'string' ? o.next_cursor : typeof o.nextCursor === 'string' ? o.nextCursor : null,
    };
  }

  public async getConcurrency(signal?: AbortSignal): Promise<MagpieConcurrencyResponse> {
    const res = await this.requestRaw('GET', '/v1/magpie/concurrency', { signal });
    const o = asObj(res.json);
    const activeItems = Array.isArray(o.active)
      ? (o.active as Array<Record<string, unknown>>)
      : Array.isArray(o.requests)
        ? (o.requests as Array<Record<string, unknown>>)
        : [];
    const activeCount = Array.isArray(o.active)
      ? o.active.length
      : asNum(o.active, typeof o.requests === 'number' ? o.requests : activeItems.length);
    return {
      ok: true,
      active: activeCount,
      waiting: asNum(o.waiting),
      requests: activeItems,
      keys: Array.isArray(o.keys) ? (o.keys as Array<Record<string, unknown>>) : [],
      tools: Array.isArray(o.tools) ? (o.tools as Array<Record<string, unknown>>) : [],
    };
  }

  public async getKeyLimit(signal?: AbortSignal): Promise<MagpieKeyLimitResponse> {
    const res = await this.requestRaw('GET', '/v1/magpie/limit', { signal });
    const o = asObj(res.json);
    return {
      ok: true,
      full: o.full !== false,
      held: Boolean(o.held),
      label: asStr(o.label ?? o.name) || undefined,
      rpmLimit: asOptNum(o.rpm_limit ?? o.rpm),
      tpmLimit: asOptNum(o.tpm_limit ?? o.tpm),
      dailyBudgetUsd: asOptNum(o.daily_budget_usd ?? o.daily_limit_usd),
      dailySpentUsd: asOptNum(o.daily_spent_usd ?? o.daily_used_usd),
      monthlyBudgetUsd: asOptNum(o.monthly_budget_usd ?? o.monthly_limit_usd),
      monthlySpentUsd: asOptNum(o.monthly_spent_usd ?? o.monthly_used_usd),
      allowedModels: Array.isArray(o.allowed_models) ? o.allowed_models.map(String) : undefined,
      raw: o,
    };
  }

  public async getSessionRoute(sessionId: string): Promise<MagpieSessionRouteResponse> {
    const res = await this.requestRaw('GET', `/v1/magpie/route?session=${encodeURIComponent(sessionId)}`, {
      timeoutMs: Math.min(this.timeoutMs, 4_000),
    });
    const o = asObj(res.json);
    return {
      ok: true,
      sessionId,
      provider: asStr(o.provider ?? o.resolved_provider) || undefined,
      account: asStr(o.account ?? o.account_label) || undefined,
      model: asStr(o.model ?? o.resolved_model) || undefined,
      endpoint: asStr(o.endpoint) || undefined,
      sticky: typeof o.sticky === 'boolean' ? o.sticky : undefined,
      pinned: typeof o.pinned === 'boolean' ? o.pinned : undefined,
      updatedAt: asStr(o.updated_at ?? o.updatedAt) || undefined,
      raw: o,
    };
  }

  public async getTrace(limit = 30, signal?: AbortSignal): Promise<MagpieTraceResponse> {
    const res = await this.requestRaw('GET', `/v1/magpie/trace?limit=${clampQueryLimit(limit)}`, { signal });
    const o = asObj(res.json);
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(o.entries)
        ? o.entries
        : Array.isArray(o.trace)
          ? o.trace
          : Array.isArray(o.data)
            ? o.data
            : [];
    const entries: MagpieTraceEntry[] = rawList.map((item, idx) => {
      const r = asObj(item);
      return {
        id: asStr(r.id ?? r.request_id, `tr_${idx}`),
        timestamp: asStr(r.timestamp ?? r.ts ?? r.time),
        method: asStr(r.method) || undefined,
        path: asStr(r.path ?? r.endpoint) || undefined,
        model: asStr(r.model) || undefined,
        provider: asStr(r.provider) || undefined,
        account: asStr(r.account) || undefined,
        status: asOptNum(r.status ?? r.status_code),
        latencyMs: asOptNum(r.latency_ms ?? r.duration_ms),
        ttftMs: asOptNum(r.ttft_ms),
        error: asStr(r.error) || undefined,
      };
    });
    return { ok: true, entries, raw: o };
  }

  public async listMcpServers(signal?: AbortSignal): Promise<MagpieMcpServerInfo[]> {
    const res = await this.requestRaw('GET', '/v1/magpie/mcp', { signal });
    const o = asObj(res.json);
    const rawList = Array.isArray(res.json)
      ? res.json
      : Array.isArray(o.servers)
        ? o.servers
        : Array.isArray(o.data)
          ? o.data
          : [];
    return rawList
      .map((item) => {
        if (typeof item === 'string') {
          return { name: item, endpoint: `/v1/magpie/mcp/${encodeURIComponent(item)}`, enabled: true };
        }
        const r = asObj(item);
        const name = asStr(r.name ?? r.id);
        if (!name) return null;
        return {
          name,
          endpoint: asStr(r.endpoint ?? r.path, `/v1/magpie/mcp/${encodeURIComponent(name)}`),
          description: asStr(r.description) || undefined,
          enabled: r.enabled !== false,
          toolsCount: asOptNum(r.tools_count ?? r.toolsCount),
        } as MagpieMcpServerInfo;
      })
      .filter((x): x is MagpieMcpServerInfo => x !== null);
  }

  public async listMcpTools(server: string): Promise<{
    ok: boolean;
    server: string;
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    error?: string;
  }> {
    const cleanServer = server.trim();
    if (!/^[a-z0-9_-]{1,48}$/i.test(cleanServer)) {
      return { ok: false, server: cleanServer, tools: [], error: 'Invalid MCP server name.' };
    }
    const payload = {
      jsonrpc: '2.0',
      id: `osmat_list_${Date.now().toString(36)}`,
      method: 'tools/list',
      params: {},
    };
    const res = await this.requestRaw('POST', `/v1/magpie/mcp/${encodeURIComponent(cleanServer)}`, {
      body: payload,
      headers: { Accept: 'application/json, text/event-stream' },
      timeoutMs: this.timeoutMs,
      responseMode: 'mcp',
    });
    const rpcObj = parseMcpRpcResponse(res, payload.id);
    if (!('result' in rpcObj) && !('error' in rpcObj)) {
      throw new MagpieCloudError(
        502,
        'MAGPIE_INVALID_RESPONSE',
        `Magpie MCP server "${cleanServer}" returned an invalid JSON-RPC envelope for tools/list.`,
      );
    }
    if (rpcObj.error !== undefined && rpcObj.error !== null) {
      return { ok: false, server: cleanServer, tools: [], error: extractMcpRpcError(rpcObj.error, 'MCP tools/list error') };
    }
    const resultObj = asObj(rpcObj.result);
    const rawTools = Array.isArray(resultObj.tools) ? resultObj.tools : [];
    const tools = rawTools
      .map((t) => {
        const o = asObj(t);
        const name = asStr(o.name);
        if (!name) return null;
        return {
          name,
          description: asStr(o.description) || undefined,
          inputSchema: o.inputSchema && typeof o.inputSchema === 'object' ? (o.inputSchema as Record<string, unknown>) : undefined,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    return { ok: true, server: cleanServer, tools };
  }

  public async callMcpTool(server: string, toolName: string, args: Record<string, unknown> = {}): Promise<MagpieMcpCallResult> {
    const cleanServer = server.trim();
    if (!/^[a-z0-9_-]{1,48}$/i.test(cleanServer)) {
      return { ok: false, server: cleanServer, tool: toolName, contentText: '', error: 'Invalid MCP server name.' };
    }
    const payload = {
      jsonrpc: '2.0',
      id: `osmat_${Date.now().toString(36)}`,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    };
    const res = await this.requestRaw('POST', `/v1/magpie/mcp/${encodeURIComponent(cleanServer)}`, {
      body: payload,
      headers: { Accept: 'application/json, text/event-stream' },
      timeoutMs: this.hasExplicitTimeout ? this.timeoutMs : Math.max(this.timeoutMs, 15_000),
      responseMode: 'mcp',
    });
    const rpcObj = parseMcpRpcResponse(res, payload.id);
    if (!('result' in rpcObj) && !('error' in rpcObj)) {
      throw new MagpieCloudError(
        502,
        'MAGPIE_INVALID_RESPONSE',
        `Magpie MCP server "${cleanServer}" returned an invalid JSON-RPC envelope for tools/call.`,
      );
    }
    if (rpcObj.error !== undefined && rpcObj.error !== null) {
      return { ok: false, server: cleanServer, tool: toolName, contentText: '', error: extractMcpRpcError(rpcObj.error, 'MCP error'), raw: rpcObj };
    }
    const resultObj = asObj(rpcObj.result);
    const contentArr = Array.isArray(resultObj.content) ? resultObj.content : [];
    const textParts = contentArr.map((c) => asStr(asObj(c).text)).filter(Boolean);
    const contentText = textParts.length > 0 ? textParts.join('\n') : JSON.stringify(rpcObj.result ?? res.json ?? res.text);
    if (resultObj.isError === true) {
      return {
        ok: false,
        server: cleanServer,
        tool: toolName,
        contentText,
        error: contentText || 'MCP tool returned isError=true',
        raw: rpcObj.result ?? rpcObj,
      };
    }
    return { ok: true, server: cleanServer, tool: toolName, contentText, raw: rpcObj.result ?? rpcObj };
  }

  /**
   * Aggregates read-only telemetry for the Osmat Magpie plugin drawer with automatic `gateway_key_held` downgrade.
   */
  public async fetchDashboardSnapshot(window = '24h', signal?: AbortSignal): Promise<MagpieDashboardSnapshot> {
    let heldKeyMode = false;
    const degradedEndpoints: string[] = [];
    let firstFailureMsg = '';

    const capture = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof MagpieCloudError && err.isHeldKey) heldKeyMode = true;
        if (!firstFailureMsg) {
          firstFailureMsg = err instanceof MagpieCloudError ? err.message : describeFetchError(err, this.timeoutMs).detail;
        }
        degradedEndpoints.push(name);
        return null;
      }
    };

    const [hello, limit, statusline, quotas, accounts, usage, recentPage, concurrency, traceRes, mcpServers] =
      await Promise.all([
        capture('hello', () => this.probeHello(signal)),
        capture('limit', () => this.getKeyLimit(signal)),
        capture('statusline', () => this.getStatusline(signal)),
        capture('quotas', () => this.getQuotaCards(signal)),
        capture('accounts', () => this.getAccounts(signal)),
        capture('usage', () => this.getUsage(window, signal)),
        capture('usage_requests', () => this.getUsageRequests({ limit: 25, signal })),
        capture('concurrency', () => this.getConcurrency(signal)),
        capture('trace', () => this.getTrace(25, signal)),
        capture('mcp', () => this.listMcpServers(signal)),
      ]);

    if (limit && (limit.held || limit.full === false)) {
      heldKeyMode = true;
    }

    const anyReachable = Boolean(
      hello || limit || statusline || quotas || accounts || usage || recentPage || concurrency || traceRes || mcpServers,
    );
    const recentItems = recentPage?.items ?? [];
    const slimQuotas = quotas
      ? {
          ok: quotas.ok,
          updatedAt: quotas.updatedAt,
          cards: quotas.cards.map(({ raw: _raw, ...card }) => card),
        }
      : null;
    const slimAccounts = (accounts ?? []).map(({ raw: _raw, ...acc }) => acc);
    const rawTraces = traceRes?.entries ?? [];
    const effectiveTraces: MagpieTraceEntry[] =
      rawTraces.length > 0
        ? rawTraces
        : recentItems.slice(0, 25).map((r) => ({
            id: r.id,
            timestamp: r.timestamp,
            model: r.model,
            provider: r.provider,
            account: r.account,
            status: r.status,
            latencyMs: r.latencyMs,
            ttftMs: r.ttftMs,
            error: r.error,
          }));
    return {
      ok: anyReachable,
      configured: true,
      enabled: true,
      probedAt: new Date().toISOString(),
      effectiveBaseUrl: this.baseUrl,
      heldKeyMode,
      degradedEndpoints,
      ...(!anyReachable
        ? { error: firstFailureMsg || 'Unable to reach Magpie Gateway endpoints.' }
        : {}),
      hello: hello ? { ok: hello.ok, service: hello.service, version: hello.version, commit: hello.commit, modelsCount: hello.modelsCount } : null,
      statusline: statusline
        ? {
            ok: statusline.ok,
            text: statusline.text,
            compact: statusline.compact,
            activeRequests: statusline.activeRequests,
            todayCostUsd: statusline.todayCostUsd,
            todayTokens: statusline.todayTokens,
            lowestQuotaPct: statusline.lowestQuotaPct,
            heldKey: heldKeyMode,
          }
        : null,
      limit: limit ? (({ raw: _raw, ...rest }) => rest)(limit) : null,
      quotas: slimQuotas,
      accounts: slimAccounts,
      usage,
      recentRequests: recentItems,
      concurrency,
      trace: effectiveTraces,
      mcpServers: mcpServers ?? [],
    };
  }
}
