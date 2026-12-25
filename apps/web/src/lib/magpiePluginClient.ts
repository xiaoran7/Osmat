/**
 * Osmat v2.4.8 — Dual-Backend Magpie Cloud Plugin Client (`magpiePluginClient.ts`).
 * Calls `/v1/plugins/magpie/*` identically on Desktop Server (`apps/server`) and Android Loopback (`apps/android-edge`).
 * Normalizes both server-preformatted and raw Android pass-through JSON shapes cleanly.
 * Author: Tanner
 */
import type {
  MagpieAccountEntry,
  MagpieDashboardSnapshot,
  MagpieMcpCallResult,
  MagpieMcpServerInfo,
  MagpiePluginConfigPatch,
  MagpieQuotaCard,
  MagpieSessionRouteResponse,
  MagpieStatuslinePayload,
  MagpieTraceEntry,
  MagpieUsageRequestRow,
  PublicMagpiePluginConfig,
} from '@osmat/protocol';
import { normalizeQuotaWindow, resolveUsageTotalTokens } from '@osmat/plugins';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';

export interface MagpieRequestOptions {
  signal?: AbortSignal;
}

export interface MagpieDashboardRequestOptions extends MagpieRequestOptions {
  forceRefresh?: boolean;
}

export interface MagpieModelsResult {
  ok: boolean;
  models: Array<{ id: string; provider?: string }>;
  error?: string;
}

export interface MagpieProbeDraft {
  reusePrimaryEndpoint?: boolean;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  cfClientId?: string;
  cfClientSecret?: string;
}

export interface MagpieProbeOutcome {
  ok: boolean;
  baseUrl?: string;
  modelsCount?: number;
  heldKey?: boolean;
  hello?: { version?: string; service?: string } | null;
  statusline?: MagpieStatuslinePayload | null;
  error?: string;
  message?: string;
}

export const DEFAULT_MAGPIE_PUBLIC_CONFIG: PublicMagpiePluginConfig = {
  enabled: false,
  reusePrimaryEndpoint: true,
  baseUrl: '',
  effectiveBaseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  cfClientId: '',
  hasCfSecret: false,
  pinnedAccount: '',
  enabledMcpServers: [],
};

async function fetchMagpieJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: T | null; error?: string; message?: string }> {
  const url = resolveHubApiUrl(path);
  const deadline = AbortSignal.timeout(15_000);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    const res = await fetch(url, withAndroidLoopbackAuth(url, { ...init, signal }));
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw) return { ok: false, status: res.status, data: null, error: `HTTP_${res.status}`, message: `HTTP ${res.status}` };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: raw as unknown as T,
        error: String(raw.error ?? raw.code ?? `HTTP_${res.status}`),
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
      error: aborted ? 'ABORTED' : 'NETWORK_ERROR',
      message: aborted ? '请求已取消' : (err instanceof Error ? err.message : '网络请求失败'),
    };
  }
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asNum(v: unknown, fb = 0): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : fb;
}

function asOptNum(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function nonEmptyStr(v: unknown): string {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : '';
}

function normalizeQuotaCards(raw: unknown): MagpieQuotaCard[] {
  const obj = asObj(raw);
  const arr = Array.isArray(raw) ? raw : Array.isArray(obj.cards) ? obj.cards : Array.isArray(obj.data) ? obj.data : [];
  return arr.map((item, idx) => {
    const o = asObj(item);
    const rawCard = asObj(o.raw);
    const rawCardWins = Array.isArray(rawCard.windows) ? rawCard.windows : Array.isArray(rawCard.bars) ? rawCard.bars : [];
    const topWins = Array.isArray(o.windows) ? o.windows : Array.isArray(o.bars) ? o.bars : [];
    const mergedRawWins =
      rawCardWins.length > 0 && (topWins.length === 0 || topWins.every((w) => {
        const wo = asObj(w);
        return wo.remainingPct === undefined && wo.display === undefined && wo.aside === undefined;
      }))
        ? rawCardWins
        : topWins;
    const windows = mergedRawWins.map(normalizeQuotaWindow);
    const primaryWin = windows.find((w) => !w.aside) ?? windows[0];
    const explicitCardUsedPct = asOptNum(o.usedPct ?? o.used_pct);
    const explicitCardRemPct = asOptNum(o.remainingPct ?? o.remaining_pct);
    const usedPct = explicitCardUsedPct ?? primaryWin?.usedPct;
    const remainingPct =
      explicitCardRemPct ??
      (explicitCardUsedPct !== undefined
        ? Math.max(0, Math.min(100, 100 - explicitCardUsedPct))
        : primaryWin?.remainingPct ??
          (usedPct !== undefined ? Math.max(0, Math.min(100, 100 - usedPct)) : undefined));
    const provider =
      nonEmptyStr(o.provider) ||
      nonEmptyStr(rawCard.provider) ||
      nonEmptyStr(o.kind) ||
      nonEmptyStr(rawCard.kind) ||
      nonEmptyStr(o.vendor) ||
      nonEmptyStr(rawCard.vendor) ||
      'unknown';
    const alias = nonEmptyStr(o.alias) || nonEmptyStr(rawCard.alias) || undefined;
    const account =
      nonEmptyStr(o.account) ||
      nonEmptyStr(o.email) ||
      nonEmptyStr(o.account_name) ||
      nonEmptyStr(o.user) ||
      nonEmptyStr(rawCard.account) ||
      nonEmptyStr(rawCard.email) ||
      nonEmptyStr(rawCard.account_name) ||
      nonEmptyStr(rawCard.user) ||
      undefined;
    const kind = nonEmptyStr(o.kind) || nonEmptyStr(rawCard.kind) || undefined;
    const balance = nonEmptyStr(o.balance) || nonEmptyStr(rawCard.balance) || undefined;
    const error = nonEmptyStr(o.error) || nonEmptyStr(rawCard.error) || undefined;
    const notReadYet = o.notReadYet === true || Boolean(error && /not read yet/i.test(error));
    return {
      id:
        nonEmptyStr(o.id) ||
        nonEmptyStr(o.key) ||
        nonEmptyStr(o.account_id) ||
        nonEmptyStr(rawCard.id) ||
        nonEmptyStr(rawCard.key) ||
        `${provider}_${alias ?? account ?? idx}_${kind ?? 'card'}_${idx}`,
      provider,
      account,
      alias,
      label:
        nonEmptyStr(o.label) ||
        nonEmptyStr(o.title) ||
        nonEmptyStr(o.name) ||
        nonEmptyStr(rawCard.label) ||
        nonEmptyStr(rawCard.title) ||
        nonEmptyStr(rawCard.name) ||
        alias ||
        account ||
        provider ||
        `配额 #${idx + 1}`,
      plan: nonEmptyStr(o.plan) || nonEmptyStr(o.tier) || nonEmptyStr(rawCard.plan) || nonEmptyStr(rawCard.tier) || undefined,
      kind,
      balance,
      from: nonEmptyStr(o.from) || nonEmptyStr(rawCard.from) || undefined,
      status: nonEmptyStr(o.status) || nonEmptyStr(o.state) || undefined,
      usedPct,
      remainingPct,
      resetsAt: (nonEmptyStr(o.resetsAt) || nonEmptyStr(o.resets_at) || undefined) ?? primaryWin?.resetsAt,
      windows,
      stale: Boolean(o.stale),
      notReadYet: notReadYet || undefined,
      error,
    };
  });
}

function normalizeAccounts(raw: unknown): MagpieAccountEntry[] {
  const obj = asObj(raw);
  const arr = Array.isArray(raw) ? raw : Array.isArray(obj.accounts) ? obj.accounts : Array.isArray(obj.data) ? obj.data : [];
  return arr.map((item, idx) => {
    const o = asObj(item);
    return {
      id: String(o.id ?? o.name ?? `acc_${idx}`),
      provider: String(o.provider ?? o.kind ?? 'unknown'),
      label: String(o.label ?? o.name ?? o.email ?? o.id ?? `账号 #${idx + 1}`),
      email: typeof o.email === 'string' ? o.email : undefined,
      status: String(o.status ?? (o.disabled ? 'disabled' : 'active')),
      active: o.active !== false && !o.disabled,
      cooldownUntil: typeof o.cooldownUntil === 'string' ? o.cooldownUntil : typeof o.cooldown_until === 'string' ? o.cooldown_until : undefined,
    };
  });
}

function normalizeRequestRows(raw: unknown): MagpieUsageRequestRow[] {
  const obj = asObj(raw);
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.rows) ? obj.rows
    : Array.isArray(obj.items) ? obj.items
    : Array.isArray(obj.requests) ? obj.requests
    : Array.isArray(obj.data) ? obj.data : [];
  return arr.map((item, idx) => {
    const o = asObj(item);
    const routeId = o.route_id !== undefined && o.route_id !== null ? String(o.route_id) : '';
    return {
      id: String(o.id ?? o.request_id ?? (routeId || `req_${idx}`)),
      timestamp: String(o.timestamp ?? o.created_at ?? o.ts ?? o.t ?? ''),
      model: String(o.model_name ?? o.model ?? o.served ?? o.req ?? o.resolved_model ?? 'unknown'),
      provider: typeof o.providerName === 'string' ? o.providerName : typeof o.provider === 'string' ? o.provider : undefined,
      account: typeof o.account === 'string' ? o.account : typeof o.agentName === 'string' ? o.agentName : typeof o.agent === 'string' ? o.agent : undefined,
      status: typeof o.status === 'number' ? o.status : typeof o.status_code === 'number' ? o.status_code : undefined,
      inputTokens: asNum(o.inputTokens ?? o.input_tokens ?? o.prompt_tokens ?? o.in),
      outputTokens: asNum(o.outputTokens ?? o.output_tokens ?? o.completion_tokens ?? o.out),
      cacheReadTokens: asOptNum(o.cacheReadTokens ?? o.cache_read_tokens ?? o.cache_read),
      costUsd: asOptNum(o.costUsd ?? o.cost_usd ?? o.cost),
      latencyMs: asOptNum(o.latencyMs ?? o.latency_ms ?? o.ms),
      ttftMs: asOptNum(o.ttftMs ?? o.ttft_ms),
      error: typeof o.error === 'string' ? o.error : undefined,
    };
  });
}

function normalizeTrace(raw: unknown): MagpieTraceEntry[] {
  const obj = asObj(raw);
  const arr = Array.isArray(raw) ? raw : Array.isArray(obj.entries) ? obj.entries : Array.isArray(obj.trace) ? obj.trace : Array.isArray(obj.data) ? obj.data : [];
  return arr.map((item, idx) => {
    const o = asObj(item);
    return {
      id: String(o.id ?? o.request_id ?? `tr_${idx}`),
      timestamp: String(o.timestamp ?? o.ts ?? ''),
      method: typeof o.method === 'string' ? o.method : undefined,
      path: typeof o.path === 'string' ? o.path : typeof o.endpoint === 'string' ? o.endpoint : undefined,
      model: typeof o.model === 'string' ? o.model : undefined,
      provider: typeof o.provider === 'string' ? o.provider : undefined,
      account: typeof o.account === 'string' ? o.account : undefined,
      status: typeof o.status === 'number' ? o.status : typeof o.status_code === 'number' ? o.status_code : undefined,
      latencyMs: typeof o.latencyMs === 'number' ? o.latencyMs : typeof o.latency_ms === 'number' ? o.latency_ms : undefined,
      ttftMs: typeof o.ttftMs === 'number' ? o.ttftMs : typeof o.ttft_ms === 'number' ? o.ttft_ms : undefined,
      error: typeof o.error === 'string' ? o.error : undefined,
    };
  });
}

function normalizeMcpServers(raw: unknown): MagpieMcpServerInfo[] {
  const obj = asObj(raw);
  const arr = Array.isArray(raw) ? raw : Array.isArray(obj.servers) ? obj.servers : Array.isArray(obj.data) ? obj.data : [];
  return arr
    .map((item): MagpieMcpServerInfo | null => {
      if (typeof item === 'string') return { name: item, endpoint: `/v1/magpie/mcp/${encodeURIComponent(item)}`, enabled: true };
      const o = asObj(item);
      const name = String(o.name ?? o.id ?? '').trim();
      if (!name) return null;
      return {
        name,
        endpoint: String(o.endpoint ?? o.path ?? `/v1/magpie/mcp/${encodeURIComponent(name)}`),
        description: typeof o.description === 'string' ? o.description : undefined,
        enabled: o.enabled !== false,
        toolsCount: typeof o.toolsCount === 'number' ? o.toolsCount : typeof o.tools_count === 'number' ? o.tools_count : undefined,
      };
    })
    .filter((x): x is MagpieMcpServerInfo => x !== null);
}

export async function fetchMagpiePluginConfig(options?: MagpieRequestOptions): Promise<PublicMagpiePluginConfig | null> {
  const res = await fetchMagpieJson<{ ok: boolean; config?: PublicMagpiePluginConfig }>('/v1/plugins/magpie/config', {
    signal: options?.signal,
  });
  return res.ok && res.data?.config ? res.data.config : null;
}

export async function updateMagpiePluginConfig(patch: MagpiePluginConfigPatch): Promise<PublicMagpiePluginConfig | null> {
  const res = await fetchMagpieJson<{ ok: boolean; config?: PublicMagpiePluginConfig }>('/v1/plugins/magpie/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return res.ok && res.data?.config ? res.data.config : null;
}

export async function probeMagpiePlugin(
  draft?: MagpieProbeDraft,
  options?: MagpieRequestOptions,
): Promise<MagpieProbeOutcome> {
  const res = await fetchMagpieJson<MagpieProbeOutcome>('/v1/plugins/magpie/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft ?? {}),
    signal: options?.signal,
  });
  if (res.data) return { ...res.data, ok: res.ok && res.data.ok !== false };
  return { ok: false, error: res.error, message: res.message };
}

export async function fetchMagpieStatusline(options?: MagpieRequestOptions): Promise<MagpieStatuslinePayload | null> {
  const res = await fetchMagpieJson<Record<string, unknown>>('/v1/plugins/magpie/statusline', {
    signal: options?.signal,
  });
  if (!res.ok || !res.data) return null;
  const s = asObj(res.data.statusline ?? res.data);
  const text = String(s.text ?? s.line ?? s.summary ?? '').trim();
  const compact = String(s.compact ?? s.short ?? text.slice(0, 48)).trim();
  return {
    ok: res.data.ok !== false && s.ok !== false,
    text,
    compact: compact || 'Magpie',
    activeRequests: typeof s.activeRequests === 'number' ? s.activeRequests : typeof s.active_requests === 'number' ? s.active_requests : undefined,
    todayCostUsd: typeof s.todayCostUsd === 'number' ? s.todayCostUsd : typeof s.today_cost_usd === 'number' ? s.today_cost_usd : undefined,
    lowestQuotaPct: typeof s.lowestQuotaPct === 'number' ? s.lowestQuotaPct : typeof s.lowest_quota_pct === 'number' ? s.lowest_quota_pct : undefined,
    heldKey: Boolean(s.heldKey),
  };
}

function hasStructuredDashboardSnapshot(d: Record<string, unknown>): boolean {
  return (
    typeof d.configured === 'boolean' ||
    typeof d.enabled === 'boolean' ||
    typeof d.probedAt === 'string' ||
    Array.isArray(d.degradedEndpoints) ||
    (d.quotas !== undefined && d.quotas !== null) ||
    (d.usage !== undefined && d.usage !== null) ||
    (d.statusline !== undefined && d.statusline !== null) ||
    (d.concurrency !== undefined && d.concurrency !== null) ||
    Array.isArray(d.accounts) ||
    Array.isArray(d.recentRequests) ||
    Array.isArray(d.trace) ||
    Array.isArray(d.mcpServers)
  );
}

export async function fetchMagpieDashboard(
  window = '24h',
  options?: MagpieDashboardRequestOptions,
): Promise<MagpieDashboardSnapshot | null> {
  const refreshQuery = options?.forceRefresh === true ? '&refresh=1' : '';
  const res = await fetchMagpieJson<Record<string, unknown>>(
    `/v1/plugins/magpie/dashboard?window=${encodeURIComponent(window)}${refreshQuery}`,
    { signal: options?.signal },
  );
  if (!res.data) return null;
  const d = res.data;
  if (!res.ok && !hasStructuredDashboardSnapshot(d)) return null;
  const cards = normalizeQuotaCards(d.quotas);
  const quotasObj = d.quotas && typeof d.quotas === 'object' && !Array.isArray(d.quotas) ? asObj(d.quotas) : null;
  const statusObj = d.statusline ? asObj(d.statusline) : null;
  const usageObj = d.usage ? asObj(d.usage) : null;
  const totalsObj = usageObj ? asObj(usageObj.totals ?? usageObj.summary ?? usageObj) : null;

  return {
    ok: res.ok && Boolean(d.ok),
    configured: Boolean(d.configured),
    enabled: Boolean(d.enabled),
    probedAt: String(d.probedAt ?? new Date().toISOString()),
    effectiveBaseUrl: String(d.effectiveBaseUrl ?? ''),
    heldKeyMode: Boolean(d.heldKeyMode),
    degradedEndpoints: Array.isArray(d.degradedEndpoints) ? d.degradedEndpoints.map(String) : [],
    error: typeof d.error === 'string' ? d.error : (!res.ok ? (res.message ?? res.error) : undefined),
    hello: d.hello ? (d.hello as MagpieDashboardSnapshot['hello']) : null,
    statusline: statusObj
      ? {
          ok: statusObj.ok !== false,
          text: String(statusObj.text ?? statusObj.line ?? ''),
          compact: String(statusObj.compact ?? statusObj.text ?? 'Magpie').slice(0, 48),
          activeRequests: typeof statusObj.activeRequests === 'number' ? statusObj.activeRequests : typeof statusObj.active_requests === 'number' ? statusObj.active_requests : undefined,
          todayCostUsd: typeof statusObj.todayCostUsd === 'number' ? statusObj.todayCostUsd : typeof statusObj.today_cost_usd === 'number' ? statusObj.today_cost_usd : undefined,
          lowestQuotaPct: typeof statusObj.lowestQuotaPct === 'number' ? statusObj.lowestQuotaPct : typeof statusObj.lowest_quota_pct === 'number' ? statusObj.lowest_quota_pct : undefined,
          heldKey: Boolean(d.heldKeyMode || statusObj.heldKey),
        }
      : null,
    limit: d.limit ? (d.limit as MagpieDashboardSnapshot['limit']) : null,
    quotas: d.quotas !== null && d.quotas !== undefined
      ? {
          ok: quotasObj ? quotasObj.ok !== false : true,
          ...(typeof quotasObj?.updatedAt === 'string' ? { updatedAt: quotasObj.updatedAt } : {}),
          cards,
        }
      : null,
    accounts: normalizeAccounts(d.accounts),
    usage: totalsObj
      ? (() => {
          const ok = usageObj?.ok !== false && totalsObj.ok !== false;
          const rawInput = asOptNum(totalsObj.inputTokens ?? totalsObj.input_tokens ?? totalsObj.input);
          const rawOutput = asOptNum(totalsObj.outputTokens ?? totalsObj.output_tokens ?? totalsObj.output);
          const rawCacheRead = asOptNum(totalsObj.cacheReadTokens ?? totalsObj.cache_read_tokens ?? totalsObj.cache_read);
          const rawCacheWrite = asOptNum(totalsObj.cacheWriteTokens ?? totalsObj.cache_write_tokens ?? totalsObj.cache_write);
          const rawRequests = asOptNum(totalsObj.requests ?? totalsObj.calls);
          const rawCostUsd = asOptNum(totalsObj.costUsd ?? totalsObj.cost_usd ?? totalsObj.cost);
          const rawErrors = asOptNum(totalsObj.errors);
          const explicitTotal = asOptNum(totalsObj.total_tokens ?? totalsObj.totalTokens ?? totalsObj.tokens);
          const hasTokenData =
            explicitTotal !== undefined ||
            rawInput !== undefined ||
            rawOutput !== undefined ||
            rawCacheRead !== undefined ||
            rawCacheWrite !== undefined;
          const totalTokens = hasTokenData
            ? resolveUsageTotalTokens(totalsObj, rawInput ?? 0, rawOutput ?? 0, rawCacheRead ?? 0, rawCacheWrite ?? 0)
            : null;
          return {
            ok,
            window: String(usageObj?.window ?? window),
            requests: ok ? (rawRequests ?? null) : null,
            inputTokens: rawInput ?? null,
            outputTokens: rawOutput ?? null,
            cacheReadTokens: rawCacheRead ?? null,
            cacheWriteTokens: rawCacheWrite ?? null,
            totalTokens,
            costUsd: ok ? (rawCostUsd ?? null) : null,
            errors: ok ? (rawErrors ?? null) : null,
            byModel: Array.isArray(usageObj?.byModel) ? (usageObj.byModel as NonNullable<MagpieDashboardSnapshot['usage']>['byModel']) : [],
            byProvider: Array.isArray(usageObj?.byProvider) ? (usageObj.byProvider as NonNullable<MagpieDashboardSnapshot['usage']>['byProvider']) : [],
            byAccount: Array.isArray(usageObj?.byAccount) ? (usageObj.byAccount as NonNullable<MagpieDashboardSnapshot['usage']>['byAccount']) : [],
          };
        })()
      : null,
    recentRequests: normalizeRequestRows(d.recentRequests ?? d.recentRequestsRaw),
    concurrency: d.concurrency
      ? (() => {
          const c = asObj(d.concurrency);
          const ok = c.ok !== false;
          const reqArr = Array.isArray(c.requests)
            ? (c.requests as Array<Record<string, unknown>>)
            : Array.isArray(c.active)
              ? (c.active as Array<Record<string, unknown>>)
              : [];
          const activeNum = !ok
            ? null
            : Array.isArray(c.active)
              ? c.active.length
              : (asOptNum(c.active) ?? asOptNum(c.requests) ?? (Array.isArray(c.requests) ? reqArr.length : null));
          const waitingNum = !ok ? null : (asOptNum(c.waiting) ?? null);
          return {
            ok,
            active: activeNum,
            waiting: waitingNum,
            requests: reqArr,
            keys: Array.isArray(c.keys) ? (c.keys as Array<Record<string, unknown>>) : [],
            tools: Array.isArray(c.tools) ? (c.tools as Array<Record<string, unknown>>) : [],
          };
        })()
      : null,
    trace: (() => {
      const t = normalizeTrace(d.trace ?? d.traceRaw);
      if (t.length > 0) return t;
      return normalizeRequestRows(d.recentRequests ?? d.recentRequestsRaw).slice(0, 25).map((r) => ({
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
    })(),
    mcpServers: normalizeMcpServers(d.mcpServers ?? d.mcpRaw),
  };
}

export async function refreshMagpieQuotasRemote(options?: MagpieRequestOptions): Promise<MagpieQuotaCard[] | null> {
  const res = await fetchMagpieJson<unknown>('/v1/plugins/magpie/quotas/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: options?.signal,
  });
  return res.ok ? normalizeQuotaCards(res.data) : null;
}

export async function fetchMagpieSessionRouteRemote(
  sessionId: string,
  options?: MagpieRequestOptions,
): Promise<MagpieSessionRouteResponse | null> {
  if (!sessionId.trim()) return null;
  const res = await fetchMagpieJson<Record<string, unknown>>(
    `/v1/plugins/magpie/route?session=${encodeURIComponent(sessionId.trim())}`,
    { signal: options?.signal },
  );
  if (!res.ok || !res.data) return null;
  const o = res.data;
  return {
    ok: o.ok !== false,
    sessionId,
    provider: typeof o.provider === 'string' ? o.provider : typeof o.resolved_provider === 'string' ? o.resolved_provider : undefined,
    account: typeof o.account === 'string' ? o.account : typeof o.account_label === 'string' ? o.account_label : undefined,
    model: typeof o.model === 'string' ? o.model : typeof o.resolved_model === 'string' ? o.resolved_model : undefined,
    endpoint: typeof o.endpoint === 'string' ? o.endpoint : undefined,
    sticky: typeof o.sticky === 'boolean' ? o.sticky : undefined,
    pinned: typeof o.pinned === 'boolean' ? o.pinned : undefined,
  };
}

export async function listMagpieMcpToolsRemote(
  server: string,
  options?: MagpieRequestOptions,
): Promise<{
  ok: boolean;
  server: string;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
}> {
  const res = await fetchMagpieJson<Record<string, unknown>>('/v1/plugins/magpie/mcp/tools', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server }),
    signal: options?.signal,
  });
  const rawTools = Array.isArray(res.data?.tools) ? (res.data.tools as Array<Record<string, unknown>>) : [];
  const tools = rawTools
    .filter((t) => t && typeof t.name === 'string')
    .map((t) => ({ name: String(t.name), description: typeof t.description === 'string' ? t.description : undefined }));
  if (res.ok && res.data?.ok !== false) {
    return { ok: true, server, tools };
  }
  return { ok: false, server, tools: [], error: res.message ?? String(res.data?.error ?? 'MCP tools/list 失败') };
}

export async function fetchMagpieModelsResultRemote(
  options?: MagpieRequestOptions,
): Promise<MagpieModelsResult> {
  const res = await fetchMagpieJson<{
    ok?: boolean;
    models?: Array<{ id?: string; owned_by?: string; provider?: string }>;
    error?: string;
    message?: string;
  }>(
    '/v1/plugins/magpie/models',
    { signal: options?.signal },
  );
  if (!res.ok || res.data?.ok === false || !Array.isArray(res.data?.models)) {
    const rawMsg =
      res.message ??
      (typeof res.data?.message === 'string' && res.data.message.trim() ? res.data.message.trim() : undefined) ??
      (typeof res.data?.error === 'string' && res.data.error.trim() ? res.data.error.trim() : undefined) ??
      res.error;
    return {
      ok: false,
      models: [],
      error: rawMsg || '拉取网关模型目录失败',
    };
  }
  const models = res.data.models
    .filter((m) => typeof m?.id === 'string' && m.id.trim().length > 0)
    .map((m) => ({
      id: String(m.id),
      provider: typeof m.provider === 'string' ? m.provider : typeof m.owned_by === 'string' ? m.owned_by : undefined,
    }));
  return { ok: true, models };
}

export async function fetchMagpieModelsRemote(
  options?: MagpieRequestOptions,
): Promise<Array<{ id: string; provider?: string }>> {
  const res = await fetchMagpieModelsResultRemote(options);
  return res.ok ? res.models : [];
}

export async function callMagpieMcpRemote(
  server: string,
  tool: string,
  args: Record<string, unknown> = {},
  options?: MagpieRequestOptions,
): Promise<MagpieMcpCallResult> {
  const res = await fetchMagpieJson<Record<string, unknown>>('/v1/plugins/magpie/mcp/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server, tool, arguments: args }),
    signal: options?.signal,
  });
  if (res.data && typeof res.data.ok === 'boolean') {
    return res.data as unknown as MagpieMcpCallResult;
  }
  if (res.ok && res.data && 'result' in res.data) {
    const resultObj = asObj(res.data.result);
    const contentArr = Array.isArray(resultObj.content) ? resultObj.content : [];
    const text = contentArr.map((c) => String(asObj(c).text ?? '')).filter(Boolean).join('\n');
    return { ok: true, server, tool, contentText: text || JSON.stringify(res.data.result), raw: res.data.result };
  }
  return { ok: false, server, tool, contentText: '', error: res.message ?? 'MCP 调用失败' };
}
