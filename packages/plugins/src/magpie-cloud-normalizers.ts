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

export function firstOptNum(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asOptNum(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

export function firstNonEmptyStr(...values: unknown[]): string {
  for (const value of values) {
    const parsed = nonEmptyStr(value);
    if (parsed) return parsed;
  }
  return '';
}

export function normalizeQuotaWindow(raw: unknown): MagpieQuotaWindow {
  const o = asObj(raw);
  const rawUsed = asOptNum(o.used);
  const amount = asOptNum(o.amount);
  const limit = firstOptNum(o.limit, o.total);
  const display = asStr(o.display) || undefined;
  const resetsAt = firstNonEmptyStr(o.resets_at, o.resetsAt, o.reset_at) || undefined;
  const resetInSec = firstOptNum(o.reset_in_sec, o.resetInSec, o.resetSecs);
  const explicitUsedPct = firstOptNum(o.used_pct, o.usedPct, o.percent_used);
  const explicitRemPct = firstOptNum(o.remaining_pct, o.remainingPct, o.percent_remaining);
  const ratioNumerator = amount ?? rawUsed;
  const usedPct =
    explicitUsedPct ??
    (ratioNumerator !== undefined && limit !== undefined && limit > 0
      ? Math.max(0, Math.min(100, (ratioNumerator / limit) * 100))
      : explicitRemPct !== undefined
        ? Math.max(0, Math.min(100, 100 - explicitRemPct))
        : limit === undefined && amount === undefined && rawUsed !== undefined && rawUsed >= 0 && rawUsed <= 100
          ? rawUsed
          : undefined);
  const remainingPct = explicitRemPct ?? (usedPct !== undefined ? Math.max(0, Math.min(100, 100 - usedPct)) : undefined);
  return {
    label: firstNonEmptyStr(o.label, o.name, o.window) || undefined,
    usedPct,
    remainingPct,
    used: amount ?? rawUsed,
    amount,
    limit,
    display,
    unit: asStr(o.unit) || undefined,
    resetsAt,
    runsOutAt: firstNonEmptyStr(o.runsOutAt, o.runs_out_at) || undefined,
    resetInSec,
    aside: o.aside === true ? true : undefined,
  };
}

export function normalizeQuotaCard(raw: unknown, idx: number): MagpieQuotaCard {
  const o = asObj(raw);
  const rawWins = Array.isArray(o.windows) ? o.windows : Array.isArray(o.bars) ? o.bars : [];
  const windows = rawWins.map(normalizeQuotaWindow);
  const primaryWin = windows.find((w) => !w.aside) ?? windows[0];
  const explicitCardUsedPct = firstOptNum(o.used_pct, o.usedPct);
  const explicitCardRemPct = firstOptNum(o.remaining_pct, o.remainingPct);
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
  const provider = firstNonEmptyStr(o.provider, o.kind, o.vendor) || 'unknown';
  const alias = nonEmptyStr(o.alias) || undefined;
  const account = firstNonEmptyStr(o.account, o.email, o.account_name, o.user) || undefined;
  const kind = nonEmptyStr(o.kind) || undefined;
  const balance = asStr(o.balance) || undefined;
  const error = asStr(o.error) || undefined;
  const notReadYet = Boolean(error && /not read yet/i.test(error));
  return {
    id: firstNonEmptyStr(o.id, o.key, o.account_id) || `${provider}_${alias ?? account ?? idx}_${kind ?? 'card'}_${idx}`,
    provider,
    account,
    alias,
    label: firstNonEmptyStr(o.label, o.title, o.name, alias, account, provider) || `Quota #${idx + 1}`,
    plan: firstNonEmptyStr(o.plan, o.tier) || undefined,
    kind,
    balance,
    from: asStr(o.from) || undefined,
    status: firstNonEmptyStr(o.status, o.state) || undefined,
    usedPct,
    remainingPct,
    resetsAt: firstNonEmptyStr(o.resets_at, o.resetsAt) || primaryWin?.resetsAt,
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
  const explicitMode = firstNonEmptyStr(raw.cache_accounting, raw.cacheAccounting).toLowerCase();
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

type NestedCacheMode = 'exclusive' | 'inclusive' | 'mixed' | 'unknown';

function cacheModeToHint(mode: NestedCacheMode): string | undefined {
  return mode === 'exclusive' ? 'anthropic' : mode === 'inclusive' ? 'openai' : undefined;
}

function inferNestedCacheMode(...sources: unknown[]): NestedCacheMode {
  let seenExclusive = false;
  let seenInclusive = false;
  const inspect = (raw: unknown, keyHint?: string) => {
    const mode = resolveCacheAccountingMode(asObj(raw), keyHint);
    if (mode === 'exclusive') seenExclusive = true;
    else if (mode === 'inclusive') seenInclusive = true;
  };
  for (const src of sources) {
    if (Array.isArray(src)) {
      for (const item of src) inspect(item);
    } else if (src && typeof src === 'object') {
      for (const [k, v] of Object.entries(src as Record<string, unknown>)) inspect(v, k);
    }
  }
  if (seenExclusive && seenInclusive) return 'mixed';
  if (seenExclusive) return 'exclusive';
  if (seenInclusive) return 'inclusive';
  return 'unknown';
}

function sumBucketTotals(buckets: MagpieUsageBucket[]): number | null {
  let acc: number | null = null;
  for (const bucket of buckets) {
    acc = addOptionalMetric(acc, bucket.totalTokens);
  }
  return acc;
}

function resolveAggregatedTotalTokens(
  raw: Record<string, unknown>,
  input: number | null,
  output: number | null,
  cacheRead: number | null,
  cacheWrite: number | null,
  baseHint: string | undefined,
  nestedMode: NestedCacheMode,
  nestedTotal: number | null,
  requireTokenMetric = false,
): number | null {
  const explicit = firstOptNum(raw.total_tokens, raw.totalTokens, raw.tokens);
  if (explicit !== undefined) return explicit;
  const baseMode = resolveCacheAccountingMode(raw, baseHint);
  const hasTokenMetric = input !== null || output !== null || cacheRead !== null || cacheWrite !== null;
  if (baseMode === 'unknown' && nestedMode === 'mixed' && nestedTotal !== null && (!requireTokenMetric || hasTokenMetric)) {
    return nestedTotal;
  }
  const effectiveHint = baseMode === 'unknown' ? (cacheModeToHint(nestedMode) ?? baseHint) : baseHint;
  return resolveOptionalUsageTotalTokens(raw, input, output, cacheRead, cacheWrite, effectiveHint);
}

export function resolveUsageTotalTokens(
  raw: Record<string, unknown>,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = 0,
  contextHint?: string,
): number {
  const explicit = firstOptNum(raw.total_tokens, raw.totalTokens, raw.tokens);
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
  const explicit = firstOptNum(raw.total_tokens, raw.totalTokens, raw.tokens);
  if (explicit !== undefined) return explicit;
  if (input === null && output === null && cacheRead === null && cacheWrite === null) {
    return null;
  }
  return resolveUsageTotalTokens(raw, input ?? 0, output ?? 0, cacheRead ?? 0, cacheWrite ?? 0, contextHint);
}

function addOptionalMetric(acc: number | null, next: number | null): number | null {
  return next === null ? acc : (acc ?? 0) + next;
}

function normalizeBucketItem(key: string, val: unknown, fallbackHint?: string): MagpieUsageBucket {
  const o = asObj(val);
  const input = firstOptNum(o.input_tokens, o.inputTokens, o.input) ?? null;
  const output = firstOptNum(o.output_tokens, o.outputTokens, o.output) ?? null;
  const cacheRead = firstOptNum(o.cache_read_tokens, o.cacheReadTokens, o.cache_read) ?? null;
  const cacheWrite = firstOptNum(o.cache_write_tokens, o.cacheWriteTokens, o.cache_write) ?? null;
  const bucketHint = resolveCacheAccountingMode(o, key) === 'unknown' ? (fallbackHint ?? key) : key;
  return {
    key,
    label: firstNonEmptyStr(o.label, o.name) || key,
    requests: firstOptNum(o.requests, o.calls, o.count) ?? null,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    totalTokens: resolveOptionalUsageTotalTokens(o, input, output, cacheRead, cacheWrite, bucketHint),
    costUsd: firstOptNum(o.cost_usd, o.costUsd, o.cost) ?? null,
    errors: asOptNum(o.errors),
  };
}

export function normalizeBucketList(raw: unknown, fallbackHint?: string): MagpieUsageBucket[] {
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => {
      const o = asObj(item);
      return normalizeBucketItem(
        firstNonEmptyStr(o.id, o.model, o.provider, o.account, o.key) || `b_${idx}`,
        o,
        fallbackHint,
      );
    });
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([key, val]) =>
      normalizeBucketItem(key, val, fallbackHint),
    );
  }
  return [];
}

export function parseMcpRpcResponse(
  res: { json: unknown | null; text: string },
  expectedId: string,
): Record<string, unknown> {
  if (res.json !== null) {
    const frame = asObj(res.json);
    const id = typeof frame.id === 'number' ? String(frame.id) : frame.id;
    if (expectedId != null && id != null && id !== expectedId) return {};
    return frame;
  }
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
  const modelLabel = firstNonEmptyStr(o.model_name, o.model, o.served, o.req, o.resolved_model) || 'unknown';
  const providerLabel = firstNonEmptyStr(o.providerName, o.provider, o.resolved_provider);
  const accountLabel = firstNonEmptyStr(o.account, o.account_label, o.agentName, o.agent);
  const inputTokens = firstOptNum(o.input_tokens, o.inputTokens, o.prompt_tokens, o.in) ?? null;
  const outputTokens = firstOptNum(o.output_tokens, o.outputTokens, o.completion_tokens, o.out) ?? null;
  const cacheReadTokens = firstOptNum(o.cache_read_tokens, o.cacheReadTokens, o.cache_read);
  const cacheWriteTokens = firstOptNum(o.cache_write_tokens, o.cacheWriteTokens, o.cache_write);
  const totalTokens = resolveOptionalUsageTotalTokens(
    o,
    inputTokens,
    outputTokens,
    cacheReadTokens ?? null,
    cacheWriteTokens ?? null,
    providerLabel || modelLabel,
  );
  return {
    id: firstNonEmptyStr(o.id, o.request_id, o.req_id) || routeId || `req_${idx}`,
    timestamp: firstNonEmptyStr(o.timestamp, o.created_at, o.ts, o.time, o.t),
    model: modelLabel,
    provider: providerLabel || undefined,
    account: accountLabel || undefined,
    status: firstOptNum(o.status, o.status_code),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: firstOptNum(o.cost_usd, o.costUsd, o.cost),
    latencyMs: firstOptNum(o.latencyMs, o.latency_ms, o.duration_ms, o.ms),
    ttftMs: firstOptNum(o.ttft_ms, o.ttftMs),
    sessionId: firstNonEmptyStr(o.sessionId, o.session_id, o.session, o.native_session) || undefined,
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
const MAX_UTC_PLUS_OFFSET_MS = 14 * 60 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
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
    const isDateOnly = DATE_ONLY_RE.test(rawTime);
    const maxAllowedTs = nowMs + (isDateOnly ? MAX_UTC_PLUS_OFFSET_MS : CLOCK_SKEW_TOLERANCE_MS);
    if (ts > maxAllowedTs) return false;
    return isDateOnly ? ts + DAY_MS > cutoffMs : ts >= cutoffMs;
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
    fallbackHint?: string,
  ): number | null => {
    const bo = asObj(rawVal);
    const prev = map.get(key) ?? {
      key,
      label: firstNonEmptyStr(bo.label, bo.name) || key,
      requests: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      totalTokens: null,
      costUsd: null,
    };
    const input = firstOptNum(bo.input_tokens, bo.inputTokens, bo.input) ?? null;
    const output = firstOptNum(bo.output_tokens, bo.outputTokens, bo.output) ?? null;
    const cacheRead = firstOptNum(bo.cache_read_tokens, bo.cacheReadTokens, bo.cache_read) ?? null;
    const cacheWrite = firstOptNum(bo.cache_write_tokens, bo.cacheWriteTokens, bo.cache_write) ?? null;
    const bucketErrors = asOptNum(bo.errors);
    const bucketHint = resolveCacheAccountingMode(bo, key) === 'unknown' ? (fallbackHint ?? key) : key;
    const bucketTotal = resolveOptionalUsageTotalTokens(bo, input, output, cacheRead, cacheWrite, bucketHint);
    prev.requests = addOptionalMetric(prev.requests, firstOptNum(bo.calls, bo.requests, bo.count) ?? null);
    prev.inputTokens = addOptionalMetric(prev.inputTokens, input);
    prev.outputTokens = addOptionalMetric(prev.outputTokens, output);
    prev.cacheReadTokens = addOptionalMetric(prev.cacheReadTokens, cacheRead);
    prev.totalTokens = addOptionalMetric(prev.totalTokens, bucketTotal);
    prev.costUsd = addOptionalMetric(prev.costUsd, firstOptNum(bo.cost, bo.costUsd, bo.cost_usd) ?? null);
    if (bucketErrors !== undefined) prev.errors = (prev.errors ?? 0) + bucketErrors;
    map.set(key, prev);
    return bucketTotal;
  };

  for (const item of selected) {
    const eo = asObj(item);
    const bInput = firstOptNum(eo.input, eo.input_tokens, eo.inputTokens) ?? null;
    const bOutput = firstOptNum(eo.output, eo.output_tokens, eo.outputTokens) ?? null;
    const bCacheRead = firstOptNum(eo.cache_read, eo.cache_read_tokens, eo.cacheReadTokens) ?? null;
    const bCacheWrite = firstOptNum(eo.cache_write, eo.cache_write_tokens, eo.cacheWriteTokens) ?? null;
    requests = addOptionalMetric(requests, firstOptNum(eo.calls, eo.requests) ?? null);
    inputTokens = addOptionalMetric(inputTokens, bInput);
    outputTokens = addOptionalMetric(outputTokens, bOutput);
    cacheReadTokens = addOptionalMetric(cacheReadTokens, bCacheRead);
    cacheWriteTokens = addOptionalMetric(cacheWriteTokens, bCacheWrite);
    costUsd = addOptionalMetric(costUsd, firstOptNum(eo.cost, eo.cost_usd, eo.costUsd) ?? null);
    errors = addOptionalMetric(errors, asOptNum(eo.errors) ?? null);

    const by = asObj(eo.by);
    const byMod = asObj(by.model ?? eo.by_model ?? eo.byModel);
    const byProv = asObj(by.provider ?? eo.by_provider ?? eo.byProvider);
    const byAcc = asObj(by.account ?? eo.by_account ?? eo.byAccount);
    const nestedMode = inferNestedCacheMode(byProv, byMod);
    const nestedHint = cacheModeToHint(nestedMode);

    let modEntryTotal: number | null = null;
    for (const [k, v] of Object.entries(byMod)) {
      modEntryTotal = addOptionalMetric(modEntryTotal, accumulateBucket(modelMap, k, v));
    }
    let provEntryTotal: number | null = null;
    for (const [k, v] of Object.entries(byProv)) {
      provEntryTotal = addOptionalMetric(provEntryTotal, accumulateBucket(providerMap, k, v));
    }
    for (const [k, v] of Object.entries(byAcc)) accumulateBucket(accountMap, k, v, nestedHint);

    const baseEntryHint = firstNonEmptyStr(eo.provider, eo.providerName, eo.model, rawUsage.provider, rawUsage.model) || undefined;
    const entryTotal = resolveAggregatedTotalTokens(
      eo,
      bInput,
      bOutput,
      bCacheRead,
      bCacheWrite,
      baseEntryHint,
      nestedMode,
      provEntryTotal ?? modEntryTotal,
    );
    totalTokens = addOptionalMetric(totalTokens, entryTotal);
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
  const input = firstOptNum(totals.input_tokens, totals.inputTokens, totals.input) ?? null;
  const output = firstOptNum(totals.output_tokens, totals.outputTokens, totals.output) ?? null;
  const cacheRead = firstOptNum(totals.cache_read_tokens, totals.cacheReadTokens, totals.cache_read) ?? null;
  const cacheWrite = firstOptNum(totals.cache_write_tokens, totals.cacheWriteTokens, totals.cache_write) ?? null;
  const rawByModelSrc = o.by_model ?? o.byModel ?? o.models;
  const rawByProviderSrc = o.by_provider ?? o.byProvider ?? o.providers;
  const rawByAccountSrc = o.by_account ?? o.byAccount ?? o.accounts;
  const rawByModel = normalizeBucketList(rawByModelSrc);
  const rawByProvider = normalizeBucketList(rawByProviderSrc);
  const nestedMode = inferNestedCacheMode(rawByProviderSrc, rawByModelSrc);
  const nestedHint = cacheModeToHint(nestedMode);
  const baseSummaryHint = firstNonEmptyStr(totals.provider, totals.providerName, totals.model, o.provider, o.providerName, o.model) || undefined;
  const requests = firstOptNum(totals.requests, totals.calls, totals.count) ?? null;
  const totalTokens = resolveAggregatedTotalTokens(
    totals,
    input,
    output,
    cacheRead,
    cacheWrite,
    baseSummaryHint,
    nestedMode,
    sumBucketTotals(rawByProvider) ?? sumBucketTotals(rawByModel),
    true,
  );
  const costUsd = firstOptNum(totals.cost_usd, totals.costUsd, totals.cost) ?? null;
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
    byModel: rawByModel.slice(0, 24),
    byProvider: rawByProvider.slice(0, 24),
    byAccount: normalizeBucketList(rawByAccountSrc, nestedHint).slice(0, 24),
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
