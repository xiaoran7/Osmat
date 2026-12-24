/**
 * Pure Payload Normalizers for Magpie `:3425` Cloud Telemetry (`magpie-cloud-normalizers.ts`).
 * Isomorphic TypeScript ESM with zero Node/DOM dependencies.
 * Author: Tanner
 */
import type {
  MagpieQuotaCard,
  MagpieQuotaWindow,
  MagpieUsageBucket,
  MagpieUsageRequestRow,
} from '@osmat/protocol';

export function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function asNum(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function asOptNum(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

export function nonEmptyStr(v: unknown): string {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : '';
}

export function normalizeQuotaWindow(raw: unknown): MagpieQuotaWindow {
  const o = asObj(raw);
  const rawUsed = asOptNum(o.used);
  const amount = asOptNum(o.amount);
  const limit = asOptNum(o.limit ?? o.total);
  const display = asStr(o.display) || undefined;
  const resetsAt = nonEmptyStr(o.resets_at) || nonEmptyStr(o.resetsAt) || nonEmptyStr(o.reset_at) || undefined;
  const resetInSec = asOptNum(o.reset_in_sec ?? o.resetInSec ?? o.resetSecs);
  const explicitUsedPct = asOptNum(o.used_pct ?? o.usedPct ?? o.percent_used);
  const explicitRemPct = asOptNum(o.remaining_pct ?? o.remainingPct ?? o.percent_remaining);
  const ratioNumerator = amount ?? rawUsed;
  const usedPct =
    explicitUsedPct ??
    (ratioNumerator !== undefined && limit !== undefined && limit > 0
      ? Math.max(0, Math.min(100, (ratioNumerator / limit) * 100))
      : limit === undefined && amount === undefined && rawUsed !== undefined && rawUsed >= 0 && rawUsed <= 100
        ? rawUsed
        : undefined);
  const remainingPct = explicitRemPct ?? (usedPct !== undefined ? Math.max(0, Math.min(100, 100 - usedPct)) : undefined);
  return {
    label: nonEmptyStr(o.label) || nonEmptyStr(o.name) || nonEmptyStr(o.window) || undefined,
    usedPct,
    remainingPct,
    used: amount ?? rawUsed,
    amount,
    limit,
    display,
    unit: asStr(o.unit) || undefined,
    resetsAt,
    runsOutAt: asStr(o.runsOutAt ?? o.runs_out_at) || undefined,
    resetInSec,
    aside: o.aside === true ? true : undefined,
  };
}

export function normalizeQuotaCard(raw: unknown, idx: number): MagpieQuotaCard {
  const o = asObj(raw);
  const rawWins = Array.isArray(o.windows) ? o.windows : Array.isArray(o.bars) ? o.bars : [];
  const windows = rawWins.map(normalizeQuotaWindow);
  const primaryWin = windows.find((w) => !w.aside) ?? windows[0];
  const explicitCardUsedPct = asOptNum(o.used_pct ?? o.usedPct);
  const explicitCardRemPct = asOptNum(o.remaining_pct ?? o.remainingPct);
  const usedPct = explicitCardUsedPct ?? primaryWin?.usedPct;
  const remainingPct =
    explicitCardRemPct ??
    (explicitCardUsedPct !== undefined
      ? Math.max(0, Math.min(100, 100 - explicitCardUsedPct))
      : primaryWin?.remainingPct ??
        (usedPct !== undefined ? Math.max(0, Math.min(100, 100 - usedPct)) : undefined));
  const provider = nonEmptyStr(o.provider) || nonEmptyStr(o.kind) || nonEmptyStr(o.vendor) || 'unknown';
  const alias = nonEmptyStr(o.alias) || undefined;
  const account =
    nonEmptyStr(o.account) ||
    nonEmptyStr(o.email) ||
    nonEmptyStr(o.account_name) ||
    nonEmptyStr(o.user) ||
    undefined;
  const kind = nonEmptyStr(o.kind) || undefined;
  const balance = asStr(o.balance) || undefined;
  const error = asStr(o.error) || undefined;
  const notReadYet = Boolean(error && /not read yet/i.test(error));
  return {
    id:
      nonEmptyStr(o.id) ||
      nonEmptyStr(o.key) ||
      nonEmptyStr(o.account_id) ||
      `${provider}_${alias ?? account ?? idx}_${kind ?? 'card'}_${idx}`,
    provider,
    account,
    alias,
    label:
      nonEmptyStr(o.label) ||
      nonEmptyStr(o.title) ||
      nonEmptyStr(o.name) ||
      alias ||
      account ||
      provider ||
      `Quota #${idx + 1}`,
    plan: asStr(o.plan ?? o.tier) || undefined,
    kind,
    balance,
    from: asStr(o.from) || undefined,
    status: asStr(o.status ?? o.state) || undefined,
    usedPct,
    remainingPct,
    resetsAt: nonEmptyStr(o.resets_at) || nonEmptyStr(o.resetsAt) || primaryWin?.resetsAt,
    windows,
    stale: Boolean(o.stale),
    notReadYet: notReadYet || undefined,
    error,
    raw: o,
  };
}

export function resolveUsageTotalTokens(
  raw: Record<string, unknown>,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = 0,
): number {
  const explicit = asOptNum(raw.total_tokens ?? raw.totalTokens ?? raw.tokens);
  if (explicit !== undefined) return explicit;
  if (raw.separate_cache === true || raw.separateCache === true || cacheWrite > 0 || cacheRead > input) {
    return input + output + cacheRead + cacheWrite;
  }
  return input + output;
}

function normalizeBucketItem(key: string, val: unknown): MagpieUsageBucket {
  const o = asObj(val);
  const input = asNum(o.input_tokens ?? o.inputTokens ?? o.input);
  const output = asNum(o.output_tokens ?? o.outputTokens ?? o.output);
  const cacheRead = asNum(o.cache_read_tokens ?? o.cacheReadTokens ?? o.cache_read);
  const cacheWrite = asNum(o.cache_write_tokens ?? o.cacheWriteTokens ?? o.cache_write);
  return {
    key,
    label: asStr(o.label ?? o.name, key),
    requests: asNum(o.requests ?? o.calls ?? o.count),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    totalTokens: resolveUsageTotalTokens(o, input, output, cacheRead, cacheWrite),
    costUsd: asNum(o.cost_usd ?? o.costUsd ?? o.cost),
    errors: asOptNum(o.errors),
  };
}

export function normalizeBucketList(raw: unknown): MagpieUsageBucket[] {
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => {
      const o = asObj(item);
      return normalizeBucketItem(asStr(o.id ?? o.model ?? o.provider ?? o.account ?? o.key, `b_${idx}`), o);
    });
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([key, val]) => normalizeBucketItem(key, val));
  }
  return [];
}

export function parseMcpRpcResponse(
  res: { json: unknown | null; text: string },
  expectedId: string,
): Record<string, unknown> {
  if (res.json !== null) return asObj(res.json);
  if (!res.text.includes('data:')) return {};

  const candidates: Array<Record<string, unknown>> = [];
  const blocks = res.text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''));
    if (dataLines.length === 0) continue;
    try {
      const parsed = asObj(JSON.parse(dataLines.join('\n')));
      if (Object.keys(parsed).length > 0) candidates.push(parsed);
      continue;
    } catch {
      /* fall through to per-line parsing for compact no-blank-line SSE streams */
    }
    if (dataLines.length > 1) {
      for (const line of dataLines) {
        try {
          const parsed = asObj(JSON.parse(line.trim()));
          if (Object.keys(parsed).length > 0) candidates.push(parsed);
        } catch {
          /* ignore malformed SSE line */
        }
      }
    }
  }

  let matchedIdFrame: Record<string, unknown> | null = null;
  let idlessResultFrame: Record<string, unknown> | null = null;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const cand = candidates[i]!;
    const hasExplicitId = cand.id !== undefined && cand.id !== null;
    if (hasExplicitId && String(cand.id) !== expectedId) continue;
    const hasPayload = 'result' in cand || 'error' in cand;
    if (hasExplicitId && hasPayload) return cand;
    if (hasExplicitId && !matchedIdFrame) matchedIdFrame = cand;
    if (!hasExplicitId && hasPayload && !idlessResultFrame) idlessResultFrame = cand;
  }
  return matchedIdFrame ?? idlessResultFrame ?? {};
}

export function normalizeRequestRow(raw: unknown, idx: number): MagpieUsageRequestRow {
  const o = asObj(raw);
  const routeId = o.route_id !== undefined && o.route_id !== null ? String(o.route_id) : '';
  const modelLabel =
    nonEmptyStr(o.model_name) ||
    nonEmptyStr(o.model) ||
    nonEmptyStr(o.served) ||
    nonEmptyStr(o.req) ||
    nonEmptyStr(o.resolved_model) ||
    'unknown';
  const providerLabel = nonEmptyStr(o.providerName) || nonEmptyStr(o.provider) || nonEmptyStr(o.resolved_provider);
  const accountLabel =
    nonEmptyStr(o.account) ||
    nonEmptyStr(o.account_label) ||
    nonEmptyStr(o.agentName) ||
    nonEmptyStr(o.agent);
  return {
    id: asStr(o.id ?? o.request_id ?? o.req_id, routeId || `req_${idx}`),
    timestamp: asStr(o.timestamp ?? o.created_at ?? o.ts ?? o.time ?? o.t),
    model: modelLabel,
    provider: providerLabel || undefined,
    account: accountLabel || undefined,
    status: asOptNum(o.status ?? o.status_code),
    inputTokens: asNum(o.input_tokens ?? o.inputTokens ?? o.prompt_tokens ?? o.in),
    outputTokens: asNum(o.output_tokens ?? o.outputTokens ?? o.completion_tokens ?? o.out),
    cacheReadTokens: asOptNum(o.cache_read_tokens ?? o.cacheReadTokens ?? o.cache_read),
    costUsd: asOptNum(o.cost_usd ?? o.costUsd ?? o.cost),
    latencyMs: asOptNum(o.latency_ms ?? o.duration_ms ?? o.ms),
    ttftMs: asOptNum(o.ttft_ms ?? o.ttftMs),
    sessionId: asStr(o.session_id ?? o.session ?? o.native_session) || undefined,
    error: asStr(o.error) || undefined,
  };
}

export function clampQueryLimit(limit: unknown, fallback = 30, min = 1, max = 100): number {
  const safeFallback = Math.max(min, Math.min(max, Math.floor(fallback)));
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return safeFallback;
  return Math.max(min, Math.min(max, Math.floor(limit)));
}

export function extractMcpRpcError(rawError: unknown, fallback: string): string {
  if (typeof rawError === 'string') {
    return nonEmptyStr(rawError) || fallback;
  }
  const errObj = asObj(rawError);
  return nonEmptyStr(errObj.message) || nonEmptyStr(errObj.error) || fallback;
}

/**
 * Aggregates real per-window usage totals (`24h` | `7d` | `30d`) from Magpie's `series` array
 * when the upstream endpoint always returns a full 30-day series regardless of `?window=`.
 */
export function summarizeUsageWindowFromSeries(
  rawUsage: Record<string, unknown>,
  window: string,
): {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  errors: number;
  byModel: MagpieUsageBucket[];
  byProvider: MagpieUsageBucket[];
  byAccount: MagpieUsageBucket[];
} | null {
  const series = Array.isArray(rawUsage.series) ? rawUsage.series : null;
  if (!series || series.length === 0) return null;
  const win = window.trim().toLowerCase();
  if (win === '30d' || win === 'all') return null;

  const daysBack = win === '24h' || win === '1d' ? 1 : win === '7d' ? 7 : 0;
  if (daysBack === 0) return null;

  const cutoffMs = Date.now() - daysBack * 24 * 60 * 60 * 1000;
  // Series buckets are daily midnight timestamps in local timezone; include buckets whose end-of-day is >= cutoffMs
  let parseableCount = 0;
  const selected = series.filter((entry) => {
    const eo = asObj(entry);
    const ts = Date.parse(asStr(eo.time));
    if (!Number.isFinite(ts)) return false;
    parseableCount += 1;
    return ts + 24 * 60 * 60 * 1000 >= cutoffMs;
  });
  if (parseableCount === 0) return null;

  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let errors = 0;
  const modelMap = new Map<string, MagpieUsageBucket>();
  const providerMap = new Map<string, MagpieUsageBucket>();
  const accountMap = new Map<string, MagpieUsageBucket>();

  const accumulateBucket = (
    map: Map<string, MagpieUsageBucket>,
    key: string,
    rawVal: unknown,
  ) => {
    const bo = asObj(rawVal);
    const prev = map.get(key) ?? {
      key,
      label: asStr(bo.label ?? bo.name, key),
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    const input = asNum(bo.input_tokens ?? bo.inputTokens ?? bo.input);
    const output = asNum(bo.output_tokens ?? bo.outputTokens ?? bo.output);
    const cacheRead = asNum(bo.cache_read_tokens ?? bo.cacheReadTokens ?? bo.cache_read);
    const cacheWrite = asNum(bo.cache_write_tokens ?? bo.cacheWriteTokens ?? bo.cache_write);
    const bucketErrors = asOptNum(bo.errors);
    prev.requests += asNum(bo.calls ?? bo.requests ?? bo.count);
    prev.inputTokens += input;
    prev.outputTokens += output;
    prev.cacheReadTokens += cacheRead;
    prev.totalTokens += resolveUsageTotalTokens(bo, input, output, cacheRead, cacheWrite);
    prev.costUsd += asNum(bo.cost ?? bo.costUsd ?? bo.cost_usd);
    if (bucketErrors !== undefined) prev.errors = (prev.errors ?? 0) + bucketErrors;
    map.set(key, prev);
  };

  for (const item of selected) {
    const eo = asObj(item);
    const bInput = asNum(eo.input ?? eo.input_tokens ?? eo.inputTokens);
    const bOutput = asNum(eo.output ?? eo.output_tokens ?? eo.outputTokens);
    const bCacheRead = asNum(eo.cache_read ?? eo.cache_read_tokens ?? eo.cacheReadTokens);
    const bCacheWrite = asNum(eo.cache_write ?? eo.cache_write_tokens ?? eo.cacheWriteTokens);
    requests += asNum(eo.calls ?? eo.requests);
    inputTokens += bInput;
    outputTokens += bOutput;
    cacheReadTokens += bCacheRead;
    cacheWriteTokens += bCacheWrite;
    totalTokens += resolveUsageTotalTokens(eo, bInput, bOutput, bCacheRead, bCacheWrite);
    costUsd += asNum(eo.cost ?? eo.cost_usd);
    errors += asNum(eo.errors);
    const by = asObj(eo.by);
    const byMod = asObj(by.model);
    for (const [k, v] of Object.entries(byMod)) accumulateBucket(modelMap, k, v);
    const byProv = asObj(by.provider);
    for (const [k, v] of Object.entries(byProv)) accumulateBucket(providerMap, k, v);
    const byAcc = asObj(by.account);
    for (const [k, v] of Object.entries(byAcc)) accumulateBucket(accountMap, k, v);
  }

  return {
    requests,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    errors,
    byModel: Array.from(modelMap.values()).sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 20),
    byProvider: Array.from(providerMap.values()).sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 20),
    byAccount: Array.from(accountMap.values()).sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 20),
  };
}
