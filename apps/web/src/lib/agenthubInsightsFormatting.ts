/**
 * Pure formatting and provider-aware cache hit rate helpers for AgentHub Insights
 * (`agenthubInsightsFormatting.ts`). Keeps `AgentHubInsightsPanel.tsx` concise and
 * renders omitted metrics honestly as unknown (`--`) without mutating `vendor/agenthub`.
 * Author: Tanner
 */
import { getMessages, type OsmatLocale } from '../i18n/messages';
import {
  formatCompactTokens,
  formatUsd,
  type RemotePluginItem,
  type RemotePluginsResponse,
  type RemoteUsageDigest,
  type RemoteUsageRankRow,
} from './agenthubRemoteClient';

export type CacheAccountingMode = 'exclusive' | 'inclusive';

export interface InsightsCacheHitRateOptions {
  provider?: string | null;
  model?: string | null;
  cacheAccounting?: CacheAccountingMode;
  digest?: Pick<RemoteUsageDigest, 'by' | 'input' | 'cache_read' | 'cache_write'> | null;
}

const EXCLUSIVE_PROVIDER_RE = /(?:^|[\s/_:.-])(?:anthropic|claude)(?:$|[\s/_:.-])|^claude-/i;
const INCLUSIVE_PROVIDER_RE =
  /(?:^|[\s/_:.-])(?:openai|gemini|google|codex|chatgpt|deepseek|qwen|mistral|xai|grok|groq|moonshot|kimi|glm|zhipu|minimax|doubao)(?:$|[\s/_:.-])|^(?:gpt-|o[134](?:-|$)|gemini-|codex)/i;

export function asFiniteNonNegative(value: number | undefined | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function formatOptionalCompactTokens(value: number | undefined | null): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : formatCompactTokens(n);
}

export function formatOptionalTokensWithUnit(value: number | undefined | null): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : `${formatCompactTokens(n)} tok`;
}

export function formatOptionalUsd(value: number | undefined | null): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : formatUsd(n);
}

export function formatOptionalCount(value: number | undefined | null): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : String(Math.round(n));
}

export function formatOptionalCallsUnit(
  value: number | undefined | null,
  locale: OsmatLocale = 'zh',
): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : getMessages(locale).ahInsightsChartCallsUnit(n);
}

export function formatOptionalCallsShort(
  value: number | undefined | null,
  locale: OsmatLocale = 'zh',
): string {
  const n = asFiniteNonNegative(value);
  return n === null ? '--' : getMessages(locale).ahInsightsCallsCount(n);
}

export function formatOptionalErrors(
  value: number | undefined | null,
  locale: OsmatLocale = 'zh',
): string {
  const n = asFiniteNonNegative(value);
  if (n !== null) return getMessages(locale).ahInsightsKpiErrors(n);
  return locale === 'en' ? 'Errors --' : '错误 --';
}

export function classifyInsightsCacheAccounting(
  ...hints: Array<string | undefined | null>
): CacheAccountingMode | null {
  for (const raw of hints) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (!s) continue;
    if (EXCLUSIVE_PROVIDER_RE.test(s)) return 'exclusive';
    if (INCLUSIVE_PROVIDER_RE.test(s)) return 'inclusive';
  }
  return null;
}

function formatRatioPercent(cacheRead: number, prompt: number): string {
  if (prompt <= 0) return '--';
  if (cacheRead <= 0) return '0%';
  if (cacheRead >= prompt) return '100%';
  const pct = (cacheRead / prompt) * 100;
  if (pct >= 99.95) return '99.9%';
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

function computeRowPromptTokens(
  input: number,
  cacheRead: number,
  cacheWrite: number,
  mode: CacheAccountingMode,
): number {
  if (mode === 'inclusive') {
    return Math.max(input, cacheRead);
  }
  return input + cacheRead + cacheWrite;
}

type BreakdownRateResult =
  | { kind: 'empty' }
  | { kind: 'incomplete' }
  | { kind: 'unclassified' }
  | { kind: 'complete'; cacheRead: number; prompt: number };

const TOTAL_MATCH_EPSILON = 1e-6;

function totalsMatch(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= TOTAL_MATCH_EPSILON;
}

function computeWeightedBreakdownRate(
  rows: ReadonlyArray<RemoteUsageRankRow> | undefined,
  expectedInput: number,
  expectedCacheRead: number,
  expectedCacheWrite: number,
): BreakdownRateResult {
  if (!Array.isArray(rows) || rows.length === 0) return { kind: 'empty' };
  let sumInput = 0;
  let sumRead = 0;
  let sumWrite = 0;
  let totalPrompt = 0;
  let hasAmbiguousRow = false;
  for (const row of rows) {
    const safeIn = asFiniteNonNegative(row.input);
    const safeRead = asFiniteNonNegative(row.cache_read);
    if (safeIn === null || safeRead === null) return { kind: 'incomplete' };
    const rawWrite = row.cache_write;
    const safeWrite = rawWrite === undefined || rawWrite === null ? 0 : asFiniteNonNegative(rawWrite);
    if (safeWrite === null) return { kind: 'incomplete' };
    sumInput += safeIn;
    sumRead += safeRead;
    sumWrite += safeWrite;
    const mode = classifyInsightsCacheAccounting(row.id, row.name, row.agent);
    if (mode !== null) {
      totalPrompt += computeRowPromptTokens(safeIn, safeRead, safeWrite, mode);
      continue;
    }
    const incPrompt = computeRowPromptTokens(safeIn, safeRead, safeWrite, 'inclusive');
    const excPrompt = computeRowPromptTokens(safeIn, safeRead, safeWrite, 'exclusive');
    if (incPrompt === excPrompt) {
      totalPrompt += incPrompt;
    } else {
      hasAmbiguousRow = true;
    }
  }
  if (
    !totalsMatch(sumInput, expectedInput) ||
    !totalsMatch(sumRead, expectedCacheRead) ||
    !totalsMatch(sumWrite, expectedCacheWrite)
  ) {
    return { kind: 'incomplete' };
  }
  if (hasAmbiguousRow) return { kind: 'unclassified' };
  return { kind: 'complete', cacheRead: sumRead, prompt: totalPrompt };
}

export function formatInsightsCacheHitRate(
  input?: number | null,
  cacheRead?: number | null,
  cacheWrite?: number | null,
  options?: InsightsCacheHitRateOptions,
): string {
  const safeIn = asFiniteNonNegative(input);
  const safeRead = asFiniteNonNegative(cacheRead);
  if (safeIn === null || safeRead === null) return '--';
  const safeWrite = asFiniteNonNegative(cacheWrite) ?? 0;

  let hasUnresolvedBreakdown = false;
  if (options?.digest?.by) {
    const byProv = computeWeightedBreakdownRate(options.digest.by.provider, safeIn, safeRead, safeWrite);
    if (byProv.kind === 'complete') return formatRatioPercent(byProv.cacheRead, byProv.prompt);
    if (byProv.kind === 'incomplete' || byProv.kind === 'unclassified') hasUnresolvedBreakdown = true;

    const byMod = computeWeightedBreakdownRate(options.digest.by.model, safeIn, safeRead, safeWrite);
    if (byMod.kind === 'complete') return formatRatioPercent(byMod.cacheRead, byMod.prompt);
    if (byMod.kind === 'incomplete' || byMod.kind === 'unclassified') hasUnresolvedBreakdown = true;
  }

  const explicitMode =
    options?.cacheAccounting ??
    classifyInsightsCacheAccounting(options?.provider, options?.model);
  if (explicitMode) {
    return formatRatioPercent(safeRead, computeRowPromptTokens(safeIn, safeRead, safeWrite, explicitMode));
  }
  if (hasUnresolvedBreakdown) {
    return safeRead === 0 && safeIn > 0 ? '0%' : '--';
  }
  return formatRatioPercent(safeRead, computeRowPromptTokens(safeIn, safeRead, safeWrite, 'exclusive'));
}

export function pluginBusyKey(plugin: Pick<RemotePluginItem, 'id' | 'runner_id'>): string {
  return JSON.stringify([plugin.runner_id ?? null, plugin.id]);
}

export function flattenRemotePlugins(payload: RemotePluginsResponse | null | undefined): RemotePluginItem[] {
  if (!payload) return [];
  const flat: RemotePluginItem[] = Array.isArray(payload.plugins) ? [...payload.plugins] : [];
  if (flat.length === 0 && Array.isArray(payload.runners)) {
    for (const r of payload.runners) {
      for (const p of r.plugins ?? []) {
        flat.push({ ...p, runner_id: p.runner_id ?? r.runner_id ?? r.id });
      }
    }
  }
  return flat;
}
