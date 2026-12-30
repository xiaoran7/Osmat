import { isQuotaExhausted, type WireApiKeyFailureInfo } from '@osmat/protocol';
import { parseRetryAfterMs } from './http-resilience.js';
import { collectWireSecretsToRedact } from './wire-protocol-helpers.js';

/**
 * Pure isomorphic API key-pool failover and secret-redaction helpers (`wire-key-pool.ts`).
 * Supports immediate HTTP 401 / 429 failover across candidate keys before first output delta,
 * Retry-After backoff when all keys are rate-limited, and redaction of every pooled secret.
 * Zero `node:*` or DOM imports.
 * Author: Tanner
 */

export function resolveWireApiKeyCandidates(
  apiKey: string,
  apiKeyPool?: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined): void => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(apiKeyPool)) {
    for (const key of apiKeyPool) push(key);
  }
  if (out.length === 0) push(apiKey);
  return out.length > 0 ? out : [apiKey.trim()];
}

export function collectWirePoolSecretsToRedact(
  apiKey: string,
  apiKeyPool?: readonly string[],
  headers?: Record<string, string>,
): string[] {
  const out = collectWireSecretsToRedact(apiKey, headers);
  const seen = new Set(out);
  if (Array.isArray(apiKeyPool)) {
    for (const raw of apiKeyPool) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function parseHeaderRetryAfterMs(headers: Headers, maxRetryAfterMs: number): number | undefined {
  const rawMs = headers.get('retry-after-ms')?.trim();
  if (rawMs) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) {
      return Math.min(maxRetryAfterMs, Math.max(100, Math.round(ms)));
    }
  }
  const parsed = parseRetryAfterMs(headers.get('retry-after'), maxRetryAfterMs);
  if (parsed === null) return undefined;
  return Math.min(maxRetryAfterMs, Math.max(100, parsed));
}

export type WirePoolFailureDecision =
  | { action: 'switch_key'; failureInfo?: WireApiKeyFailureInfo }
  | { action: 'wait_retry'; delayMs: number; failureInfo?: WireApiKeyFailureInfo }
  | { action: 'abort'; failureInfo?: WireApiKeyFailureInfo };

export interface WireKeyPoolController {
  readonly candidates: readonly string[];
  readonly maxDispatches: number;
  currentKey(): string;
  currentRetryRound(): number;
  onHttpFailure(params: {
    status: number;
    rawErr: string;
    headers: Headers;
    retryableStatuses: ReadonlySet<number>;
    retryDelaysMs: readonly number[];
    maxRetryAfterMs: number;
    firstDeltaMs: number | undefined;
  }): WirePoolFailureDecision;
  onTransientNetworkError(firstDeltaMs: number | undefined): { canRetry: boolean; retryIndex: number };
}

export function createWireKeyPoolController(
  apiKey: string,
  apiKeyPool: readonly string[] | undefined,
  maxRetries: number,
): WireKeyPoolController {
  const candidates = resolveWireApiKeyCandidates(apiKey, apiKeyPool);
  let activeRoundKeys = [...candidates];
  let keyIdx = 0;
  let retryRound = 0;
  let retryable429Keys: string[] = [];
  let roundRetryDelayMs = 0;

  return {
    candidates,
    maxDispatches: (candidates.length + 1) * (maxRetries + 2),
    currentKey: () => activeRoundKeys[keyIdx] ?? candidates[0] ?? '',
    currentRetryRound: () => retryRound,
    onHttpFailure(params): WirePoolFailureDecision {
      const { status, rawErr, headers, retryableStatuses, retryDelaysMs, maxRetryAfterMs, firstDeltaMs } = params;
      const activeKey = activeRoundKeys[keyIdx] ?? '';
      const isAuthOrRateLimit = status === 401 || status === 429;
      if (firstDeltaMs !== undefined) {
        return { action: 'abort' };
      }

      if (isAuthOrRateLimit) {
        const quotaExhausted = status === 429 && isQuotaExhausted(rawErr);
        const headerRetryAfterMs = status === 429 ? parseHeaderRetryAfterMs(headers, maxRetryAfterMs) : undefined;
        const failureInfo: WireApiKeyFailureInfo = {
          apiKey: activeKey,
          statusCode: status,
          ...(headerRetryAfterMs !== undefined ? { retryAfterMs: headerRetryAfterMs } : {}),
          ...(quotaExhausted ? { quotaExhausted: true } : {}),
        };
        if (status === 429 && !quotaExhausted) {
          retryable429Keys.push(activeKey);
          const delayMs = headerRetryAfterMs ?? retryDelaysMs[retryRound] ?? 1500;
          roundRetryDelayMs = Math.max(roundRetryDelayMs, delayMs);
        }
        if (keyIdx + 1 < activeRoundKeys.length) {
          keyIdx += 1;
          return { action: 'switch_key', failureInfo };
        }
        if (retryable429Keys.length > 0 && retryRound < maxRetries) {
          const delayMs = roundRetryDelayMs;
          activeRoundKeys = retryable429Keys;
          retryable429Keys = [];
          roundRetryDelayMs = 0;
          keyIdx = 0;
          retryRound += 1;
          return { action: 'wait_retry', delayMs, failureInfo };
        }
        return { action: 'abort', failureInfo };
      }

      if (retryableStatuses.has(status) && retryRound < maxRetries && !isQuotaExhausted(rawErr)) {
        const fallbackMs = retryDelaysMs[retryRound] ?? 1500;
        const delayMs = parseHeaderRetryAfterMs(headers, maxRetryAfterMs) ?? fallbackMs;
        retryRound += 1;
        return { action: 'wait_retry', delayMs };
      }
      return { action: 'abort' };
    },
    onTransientNetworkError(firstDeltaMs) {
      if (firstDeltaMs === undefined && retryRound < maxRetries) {
        const retryIndex = retryRound;
        retryRound += 1;
        return { canRetry: true, retryIndex };
      }
      return { canRetry: false, retryIndex: retryRound };
    },
  };
}
