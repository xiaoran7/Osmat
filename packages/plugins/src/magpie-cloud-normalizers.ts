/**
 * Pure Payload Normalizers for Magpie `:3425` Cloud Telemetry (`magpie-cloud-normalizers.ts`).
 * Isomorphic TypeScript ESM with zero Node/DOM dependencies.
 * Author: Tanner
 */
import type {
  MagpieConcurrencyResponse,
  MagpieQuotaCard,
  MagpieQuotaWindow,
  MagpieUsageBucket,
  MagpieUsageRequestRow,
  MagpieUsageSummaryResponse,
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
        : explicitRemPct !== undefined
          ? Math.max(0, Math.min(100, 100 - explicitRemPct))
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
  const usedPct =
    explicitCardUsedPct ??
    (explicitCardRemPct !== undefined
      ? Math.max(0, Math.min(100, 100 - explicitCardRemPct))
      : primaryWin?.usedPct);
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

const EXCLUSIVE_CACHE_RE = /(?:^|[\s/_:.-])(?:anthropic|claude)(?:$|[\s/_:.-])|^claude-/i;
const INCLUSIVE_CACHE_RE =
  /(?:^|[\s/_:.-])(?:openai|gemini|google|codex|chatgpt|deepseek|qwen|mistral|xai|grok|groq|moonshot|kimi|glm|zhipu|minimax|doubao)(?:$|[\s/_:.-])|^(?:gpt-|o[134](?:-|$)|gemini-|codex)/i;

export function resolveCacheAccountingMode(
  raw: Record<string, unknown>,
  contextHint?: string,
): 'exclusive' | 'inclusive' | 'unknown' {
  if (raw.separate_cache === true || raw.separateCache === true) return 'exclusive';
  if (raw.separate_cache === false || raw.separateCache === false) return 'inclusive';
  const explicitMode = nonEmptyStr(raw.cache_accounting ?? raw.cacheAccounting).toLowerCase();
  if (explicitMode === 'exclusive' || explicitMode === 'separate') return 'exclusive';
  if (explicitMode === 'inclusive') return 'inclusive';

  const hints = [
    raw.provider,
    raw.providerName,
    raw.resolved_provider,
    raw.vendor,
    raw.model,
    raw.model_name,
    raw.served,
    raw.req,
    raw.resolved_model,
    contextHint,
    raw.id,
    raw.key,
  ];
  for (const h of hints) {
    const s = nonEmptyStr(h);
    if (!s) continue;
    if (EXCLUSIVE_CACHE_RE.test(s)) return 'exclusive';
    if (INCLUSIVE_CACHE_RE.test(s)) return 'inclusive';
  }
  return 'unknown';
}

export function resolveUsageTotalTokens(
  raw: Record<string, unknown>,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = 0,
  contextHint?: string,
): number {
  const explicit = asOptNum(raw.total_tokens) ?? asOptNum(raw.totalTokens) ?? asOptNum(raw.tokens);
  if (explicit !== undefined) return explicit;
  const mode = resolveCacheAccountingMode(raw, contextHint);
  if (mode === 'exclusive') {
    return input + output + cacheRead + cacheWrite;
  }
  if (mode === 'inclusive') {
    return Math.max(input, cacheRead, cacheWrite) + output;
  }
  if (cacheWrite > 0 || cacheRead > input) {
    return input + output + cacheRead + cacheWrite;
  }
  return input + output;
}

export function resolveOptionalUsageTotalTokens(
  raw: Record<string, unknown>,
  input: number | null,
  output: number | null,
  cacheRead: number | null,
  cacheWrite: number | null = null,
  contextHint?: string,
): number | null {
  const explicit = asOptNum(raw.total_tokens) ?? asOptNum(raw.totalTokens) ?? asOptNum(raw.tokens);
  if (explicit !== undefined) return explicit;
  if (input === null && output === null && cacheRead === null && cacheWrite === null) {
    return null;
  }
  return resolveUsageTotalTokens(raw, input ?? 0, output ?? 0, cacheRead ?? 0, cacheWrite ?? 0, contextHint);
}

function addOptionalMetric(acc: number | null, next: number | null): number | null {
  return next === null ? acc : (acc ?? 0) + next;
}

function normalizeBucketItem(key: string, val: unknown): MagpieUsageBucket {
  const o = asObj(val);
  const input = asOptNum(o.input_tokens ?? o.inputTokens ?? o.input) ?? null;
  const output = asOptNum(o.output_tokens ?? o.outputTokens ?? o.output) ?? null;
  const cacheRead = asOptNum(o.cache_read_tokens ?? o.cacheReadTokens ?? o.cache_read) ?? null;
  const cacheWrite = asOptNum(o.cache_write_tokens ?? o.cacheWriteTokens ?? o.cache_write) ?? null;
  return {
    key,
    label: asStr(o.label ?? o.name, key),
    requests: asOptNum(o.requests ?? o.calls ?? o.count) ?? null,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    totalTokens: resolveOptionalUsageTotalTokens(o, input, output, cacheRead, cacheWrite, key),
    costUsd: asOptNum(o.cost_usd ?? o.costUsd ?? o.cost) ?? null,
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
  const inputTokens = asOptNum(o.input_tokens ?? o.inputTokens ?? o.prompt_tokens ?? o.in) ?? null;
  const outputTokens = asOptNum(o.output_tokens ?? o.outputTokens ?? o.completion_tokens ?? o.out) ?? null;
  const cacheReadTokens = asOptNum(o.cache_read_tokens ?? o.cacheReadTokens ?? o.cache_read);
  const cacheWriteTokens = asOptNum(o.cache_write_tokens ?? o.cacheWriteTokens ?? o.cache_write);
  const totalTokens = resolveOptionalUsageTotalTokens(
    o,
    inputTokens,
    outputTokens,
    cacheReadTokens ?? null,
    cacheWriteTokens ?? null,
    providerLabel || modelLabel,
  );
  return {
    id: asStr(o.id ?? o.request_id ?? o.req_id, routeId || `req_${idx}`),
    timestamp: asStr(o.timestamp ?? o.created_at ?? o.ts ?? o.time ?? o.t),
    model: modelLabel,
    provider: providerLabel || undefined,
    account: accountLabel || undefined,
    status: asOptNum(o.status ?? o.status_code),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: asOptNum(o.cost_usd ?? o.costUsd ?? o.cost),
    latencyMs: asOptNum(o.latencyMs ?? o.latency_ms ?? o.duration_ms ?? o.ms),
    ttftMs: asOptNum(o.ttft_ms ?? o.ttftMs),
    sessionId: asStr(o.sessionId ?? o.session_id ?? o.session ?? o.native_session) || undefined,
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
 * Aggregates real per-window usage totals (`24h` | `7d` | `30d` | `all`) from Magpie's `series` array
 * when the upstream endpoint returns series buckets for usage telemetry.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function summarizeUsageWindowFromSeries(
  rawUsage: Record<string, unknown>,
  window: string,
  nowMs = Date.now(),
): {
  requests: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  errors: number | null;
  byModel: MagpieUsageBucket[];
  byProvider: MagpieUsageBucket[];
  byAccount: MagpieUsageBucket[];
} | null {
  const series = Array.isArray(rawUsage.series) ? rawUsage.series : null;
  if (!series || series.length === 0) return null;
  const win = window.trim().toLowerCase();
  const isAll = win === 'all';
  const daysBack = win === '24h' || win === '1d' ? 1 : win === '7d' ? 7 : win === '30d' ? 30 : 0;
  if (!isAll && daysBack === 0) return null;

  const cutoffMs = isAll ? Number.NEGATIVE_INFINITY : nowMs - daysBack * DAY_MS;
  let parseableCount = 0;
  const selected = series.filter((entry) => {
    const eo = asObj(entry);
    const rawTime = asStr(eo.time).trim();
    const ts = Date.parse(rawTime);
    if (!Number.isFinite(ts)) return false;
    parseableCount += 1;
    if (isAll) return true;
    if (ts > nowMs) return false;
    return DATE_ONLY_RE.test(rawTime) ? ts + DAY_MS > cutoffMs : ts >= cutoffMs;
  });
  if (parseableCount === 0) return null;
  if (selected.length === 0) {
    return {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      errors: 0,
      byModel: [],
      byProvider: [],
      byAccount: [],
    };
  }

  let requests: number | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  let totalTokens: number | null = null;
  let costUsd: number | null = null;
  let errors: number | null = null;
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
      requests: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      totalTokens: null,
      costUsd: null,
    };
    const input = asOptNum(bo.input_tokens ?? bo.inputTokens ?? bo.input) ?? null;
    const output = asOptNum(bo.output_tokens ?? bo.outputTokens ?? bo.output) ?? null;
    const cacheRead = asOptNum(bo.cache_read_tokens ?? bo.cacheReadTokens ?? bo.cache_read) ?? null;
    const cacheWrite = asOptNum(bo.cache_write_tokens ?? bo.cacheWriteTokens ?? bo.cache_write) ?? null;
    const bucketErrors = asOptNum(bo.errors);
    prev.requests = addOptionalMetric(prev.requests, asOptNum(bo.calls ?? bo.requests ?? bo.count) ?? null);
    prev.inputTokens = addOptionalMetric(prev.inputTokens, input);
    prev.outputTokens = addOptionalMetric(prev.outputTokens, output);
    prev.cacheReadTokens = addOptionalMetric(prev.cacheReadTokens, cacheRead);
    prev.totalTokens = addOptionalMetric(
      prev.totalTokens,
      resolveOptionalUsageTotalTokens(bo, input, output, cacheRead, cacheWrite, key),
    );
    prev.costUsd = addOptionalMetric(prev.costUsd, asOptNum(bo.cost ?? bo.costUsd ?? bo.cost_usd) ?? null);
    if (bucketErrors !== undefined) prev.errors = (prev.errors ?? 0) + bucketErrors;
    map.set(key, prev);
  };

  for (const item of selected) {
    const eo = asObj(item);
    const bInput = asOptNum(eo.input ?? eo.input_tokens ?? eo.inputTokens) ?? null;
    const bOutput = asOptNum(eo.output ?? eo.output_tokens ?? eo.outputTokens) ?? null;
    const bCacheRead = asOptNum(eo.cache_read ?? eo.cache_read_tokens ?? eo.cacheReadTokens) ?? null;
    const bCacheWrite = asOptNum(eo.cache_write ?? eo.cache_write_tokens ?? eo.cacheWriteTokens) ?? null;
    requests = addOptionalMetric(requests, asOptNum(eo.calls ?? eo.requests) ?? null);
    inputTokens = addOptionalMetric(inputTokens, bInput);
    outputTokens = addOptionalMetric(outputTokens, bOutput);
    cacheReadTokens = addOptionalMetric(cacheReadTokens, bCacheRead);
    cacheWriteTokens = addOptionalMetric(cacheWriteTokens, bCacheWrite);
    const entryHint = nonEmptyStr(eo.provider ?? eo.providerName ?? eo.model ?? rawUsage.provider ?? rawUsage.model) || undefined;
    totalTokens = addOptionalMetric(
      totalTokens,
      resolveOptionalUsageTotalTokens(eo, bInput, bOutput, bCacheRead, bCacheWrite, entryHint),
    );
    costUsd = addOptionalMetric(costUsd, asOptNum(eo.cost ?? eo.cost_usd ?? eo.costUsd) ?? null);
    errors = addOptionalMetric(errors, asOptNum(eo.errors) ?? null);
    const by = asObj(eo.by);
    const byMod = asObj(by.model);
    for (const [k, v] of Object.entries(byMod)) accumulateBucket(modelMap, k, v);
    const byProv = asObj(by.provider);
    for (const [k, v] of Object.entries(byProv)) accumulateBucket(providerMap, k, v);
    const byAcc = asObj(by.account);
    for (const [k, v] of Object.entries(byAcc)) accumulateBucket(accountMap, k, v);
  }

  const byTokensDesc = (a: MagpieUsageBucket, b: MagpieUsageBucket) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
  return {
    requests,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    errors,
    byModel: Array.from(modelMap.values()).sort(byTokensDesc).slice(0, 20),
    byProvider: Array.from(providerMap.values()).sort(byTokensDesc).slice(0, 20),
    byAccount: Array.from(accountMap.values()).sort(byTokensDesc).slice(0, 20),
  };
}

export function normalizeUsageSummary(
  raw: unknown,
  window: string,
  nowMs = Date.now(),
): MagpieUsageSummaryResponse {
  const o = asObj(raw);
  const win = window.trim().toLowerCase();
  const preferTopLevelTotals = win === '30d' || win === 'all';
  if (!preferTopLevelTotals) {
    const windowed = summarizeUsageWindowFromSeries(o, window, nowMs);
    if (windowed) {
      return {
        ok: true,
        window,
        ...windowed,
      };
    }
  }
  const totalsObject = asObj(o.totals);
  const summaryObject = asObj(o.summary);
  const totals = Object.keys(totalsObject).length ? totalsObject : Object.keys(summaryObject).length ? summaryObject : o;
  const input = asOptNum(totals.input_tokens) ?? asOptNum(totals.inputTokens) ?? asOptNum(totals.input) ?? null;
  const output = asOptNum(totals.output_tokens) ?? asOptNum(totals.outputTokens) ?? asOptNum(totals.output) ?? null;
  const cacheRead = asOptNum(totals.cache_read_tokens) ?? asOptNum(totals.cacheReadTokens) ?? asOptNum(totals.cache_read) ?? null;
  const cacheWrite = asOptNum(totals.cache_write_tokens) ?? asOptNum(totals.cacheWriteTokens) ?? asOptNum(totals.cache_write) ?? null;
  const summaryHint = nonEmptyStr(totals.provider ?? totals.providerName ?? totals.model ?? o.provider ?? o.providerName ?? o.model) || undefined;
  const requests = asOptNum(totals.requests) ?? asOptNum(totals.calls) ?? asOptNum(totals.count) ?? null;
  const totalTokens = resolveOptionalUsageTotalTokens(totals, input, output, cacheRead, cacheWrite, summaryHint);
  const costUsd = asOptNum(totals.cost_usd) ?? asOptNum(totals.costUsd) ?? asOptNum(totals.cost) ?? null;
  const errors = asOptNum(totals.errors) ?? null;
  const hasExplicitTotals =
    Object.keys(totalsObject).length > 0 ||
    Object.keys(summaryObject).length > 0 ||
    requests !== null ||
    input !== null ||
    output !== null ||
    cacheRead !== null ||
    cacheWrite !== null ||
    totalTokens !== null ||
    costUsd !== null ||
    errors !== null;
  if (preferTopLevelTotals && !hasExplicitTotals) {
    const windowed = summarizeUsageWindowFromSeries(o, window, nowMs);
    if (windowed) {
      return {
        ok: true,
        window,
        ...windowed,
      };
    }
  }
  return {
    ok: true,
    window,
    requests,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens,
    costUsd,
    errors,
    byModel: normalizeBucketList(o.by_model ?? o.byModel ?? o.models).slice(0, 24),
    byProvider: normalizeBucketList(o.by_provider ?? o.byProvider ?? o.providers).slice(0, 24),
    byAccount: normalizeBucketList(o.by_account ?? o.byAccount ?? o.accounts).slice(0, 24),
  };
}

export function normalizeConcurrencyPayload(raw: unknown): MagpieConcurrencyResponse {
  const o = asObj(raw);
  const activeItems = Array.isArray(o.active)
    ? (o.active as Array<Record<string, unknown>>)
    : Array.isArray(o.requests)
      ? (o.requests as Array<Record<string, unknown>>)
      : [];
  const activeCount = Array.isArray(o.active)
    ? o.active.length
    : (asOptNum(o.active) ?? asOptNum(o.requests) ?? (Array.isArray(o.requests) ? activeItems.length : null));
  return {
    ok: true,
    active: activeCount,
    waiting: asOptNum(o.waiting) ?? null,
    requests: activeItems,
    keys: Array.isArray(o.keys) ? (o.keys as Array<Record<string, unknown>>) : [],
    tools: Array.isArray(o.tools) ? (o.tools as Array<Record<string, unknown>>) : [],
  };
}
