/**
 * Osmat — Pure Local Session Token Cost Estimator (`usageCost.ts`).
 * Computes honest USD estimates from reported `WireTokenUsage` and `ModelPricePerMillion`.
 * Never fabricates `$0.00` when usage is unreported or model pricing is missing/invalid.
 * Author: Tanner
 */
import type { ModelDescriptor, ModelPricePerMillion, WireTokenUsage } from '@osmat/protocol';
import { formatUsd } from './agenthubRemoteClient';

type CatalogPriceEntry = Pick<ModelDescriptor, 'id' | 'price'>;

const MODEL_SNAPSHOT_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

function normalizeModelId(id: string): string {
  return id.trim().toLowerCase();
}

function stripProviderPrefix(normalizedId: string): string {
  const slashIdx = normalizedId.lastIndexOf('/');
  return slashIdx >= 0 ? normalizedId.slice(slashIdx + 1) : normalizedId;
}

function stripSnapshotSuffix(normalizedId: string): string {
  const stripped = normalizedId.replace(MODEL_SNAPSHOT_SUFFIX_RE, '');
  return stripped || normalizedId;
}

function matchUniqueCatalogEntry(
  models: readonly CatalogPriceEntry[],
  predicate: (normalizedId: string) => boolean,
): { found: boolean; price?: ModelPricePerMillion } {
  let matched: CatalogPriceEntry | undefined;
  let count = 0;
  for (const model of models) {
    const normalizedId = normalizeModelId(model.id);
    if (!normalizedId || !predicate(normalizedId)) continue;
    count += 1;
    if (count > 1) return { found: true, price: undefined };
    matched = model;
  }
  return count === 1 ? { found: true, price: matched?.price } : { found: false };
}

/**
 * Resolves a model's per-million USD rates from the discovered catalog.
 * Matches exact normalized ID first, then strips trailing dated snapshot suffixes
 * (`-YYYYMMDD` / `-YYYY-MM-DD`) and provider prefixes (`anthropic/`, `openai/`, `google/`, `models/`, etc.)
 * only when the normalized match is unambiguous.
 */
export function resolveModelPriceFromCatalog(
  models: readonly CatalogPriceEntry[],
  modelId: string | undefined,
): ModelPricePerMillion | undefined {
  const target = typeof modelId === 'string' ? normalizeModelId(modelId) : '';
  if (!target || models.length === 0) return undefined;

  const exact = models.find((m) => normalizeModelId(m.id) === target);
  if (exact) return exact.price;

  const targetNoDate = stripSnapshotSuffix(target);
  const bySnapshot = matchUniqueCatalogEntry(models, (id) => stripSnapshotSuffix(id) === targetNoDate);
  if (bySnapshot.found) return bySnapshot.price;

  const targetBare = stripProviderPrefix(target);
  if (!targetBare) return undefined;
  const byBare = matchUniqueCatalogEntry(models, (id) => {
    const bare = stripProviderPrefix(id);
    return bare !== '' && bare === targetBare;
  });
  if (byBare.found) return byBare.price;

  const targetBareNoDate = stripSnapshotSuffix(targetBare);
  const byBareNoDate = matchUniqueCatalogEntry(models, (id) => {
    const bare = stripProviderPrefix(id);
    return bare !== '' && stripSnapshotSuffix(bare) === targetBareNoDate;
  });
  return byBareNoDate.found ? byBareNoDate.price : undefined;
}

export function safeNonNegativeTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isValidRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function resolveTotalPromptTokens(usage: WireTokenUsage | undefined): number {
  if (!usage) return 0;
  const totalInput = safeNonNegativeTokenCount(usage.totalInputTokens);
  if (totalInput > 0) return totalInput;
  return Math.max(
    safeNonNegativeTokenCount(usage.inputTokens),
    safeNonNegativeTokenCount(usage.cacheInputTokens),
  );
}

/**
 * Estimates USD cost for a single reported `WireTokenUsage` snapshot using per-million rates.
 * Returns `null` when usage was not reported (`reported === false`) or `price` lacks finite
 * non-negative `input` and `output` rates.
 */
export function estimateTokenUsageUsd(
  usage: WireTokenUsage | undefined,
  price: ModelPricePerMillion | undefined,
): number | null {
  if (!usage || usage.reported === false) return null;
  if (!price || !isValidRate(price.input) || !isValidRate(price.output)) return null;

  const totalPrompt = resolveTotalPromptTokens(usage);
  const cacheRead = safeNonNegativeTokenCount(usage.cacheReadTokens);
  const cacheWrite = safeNonNegativeTokenCount(usage.cacheWriteTokens);
  const uncachedInput = Math.max(0, totalPrompt - cacheRead - cacheWrite);
  const output = safeNonNegativeTokenCount(usage.outputTokens);

  const cacheReadRate = isValidRate(price.cacheRead) ? price.cacheRead : price.input;
  const cacheWriteRate = isValidRate(price.cacheWrite) ? price.cacheWrite : price.input;

  const usd =
    (uncachedInput * price.input +
      cacheRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      output * price.output) /
    1_000_000;

  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

export function formatOptionalUsd(cost: number | null | undefined): string {
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? formatUsd(cost) : '--';
}
