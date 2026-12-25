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

function computeWeightedBreakdownRate(
  rows: ReadonlyArray<RemoteUsageRankRow> | undefined,
): { cacheRead: number; prompt: number } | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  let totalRead = 0;
  let totalPrompt = 0;
  let hasClassified = false;
  let hasUsableRows = false;
  for (const row of rows) {
    const safeIn = asFiniteNonNegative(row.input);
    const safeRead = asFiniteNonNegative(row.cache_read);
    if (safeIn === null || safeRead === null) continue;
    const safeWrite = asFiniteNonNegative(row.cache_write) ?? 0;
    const mode = classifyInsightsCacheAccounting(row.id, row.name, row.agent);
    if (mode !== null) hasClassified = true;
    const effectiveMode: CacheAccountingMode = mode ?? 'exclusive';
    const prompt = computeRowPromptTokens(safeIn, safeRead, safeWrite, effectiveMode);
    if (prompt <= 0) continue;
    hasUsableRows = true;
    totalRead += safeRead;
    totalPrompt += prompt;
  }
  return hasClassified && hasUsableRows ? { cacheRead: totalRead, prompt: totalPrompt } : null;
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

  if (options?.digest?.by) {
    const byProv = computeWeightedBreakdownRate(options.digest.by.provider);
    if (byProv) return formatRatioPercent(byProv.cacheRead, byProv.prompt);
    const byMod = computeWeightedBreakdownRate(options.digest.by.model);
    if (byMod) return formatRatioPercent(byMod.cacheRead, byMod.prompt);
  }

  const mode: CacheAccountingMode =
    options?.cacheAccounting ??
    classifyInsightsCacheAccounting(options?.provider, options?.model) ??
    'exclusive';
  const prompt = computeRowPromptTokens(safeIn, safeRead, safeWrite, mode);
  return formatRatioPercent(safeRead, prompt);
}
