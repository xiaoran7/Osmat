/**
 * Server-local Monotonic API Key Pool Runtime (`provider-key-pool-runtime.ts`).
 * Tracks per-(profileId, origin) round-robin cursors and per-key cooldown deadlines
 * using strictly monotonic server-local clocks (`performance.now()`).
 * Author: Tanner
 */
import { extractValidProfileOrigin, type WireApiKeyFailureInfo } from '@osmat/protocol';

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;
const DEFAULT_AUTH_OR_QUOTA_COOLDOWN_MS = 5 * 60_000;
const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 5 * 60_000;

interface ScopeRuntimeState {
  cursor: number;
  cooldownUntilByKey: Map<string, number>;
}

export interface ProviderKeyPoolRuntimeOptions {
  nowMs?: () => number;
  rateLimitCooldownMs?: number;
  authOrQuotaCooldownMs?: number;
}

export function buildKeyPoolScopeKey(profileId: string | undefined, endpointBase: string | undefined): string {
  const origin = extractValidProfileOrigin(endpointBase) || 'unknown-origin';
  const id = (profileId ?? '').trim() || 'default';
  return `${id}::${origin}`;
}

export class ProviderKeyPoolRuntime {
  private readonly nowMs: () => number;
  private readonly rateLimitCooldownMs: number;
  private readonly authOrQuotaCooldownMs: number;
  private readonly scopes = new Map<string, ScopeRuntimeState>();

  constructor(options: ProviderKeyPoolRuntimeOptions = {}) {
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.authOrQuotaCooldownMs = options.authOrQuotaCooldownMs ?? DEFAULT_AUTH_OR_QUOTA_COOLDOWN_MS;
  }

  private getOrCreateScope(scopeKey: string): ScopeRuntimeState {
    let scope = this.scopes.get(scopeKey);
    if (!scope) {
      scope = { cursor: 0, cooldownUntilByKey: new Map() };
      this.scopes.set(scopeKey, scope);
    }
    return scope;
  }

  /**
   * Returns an ordered candidate list for the next request:
   * - Advances round-robin cursor across healthy (non-cooling) enabled keys.
   * - Skips keys in active cooldown when at least one healthy key is available.
   * - Falls back to cooling keys ordered by earliest expiry only if every key is in cooldown.
   */
  selectCandidateKeys(scopeKey: string, enabledKeys: readonly string[]): string[] {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of enabledKeys) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
    }
    if (unique.length <= 1) return unique;

    const now = this.nowMs();
    const scope = this.getOrCreateScope(scopeKey);
    const healthy: string[] = [];
    const cooling: Array<{ key: string; until: number }> = [];

    for (const key of unique) {
      const until = scope.cooldownUntilByKey.get(key);
      if (until !== undefined && until > now) {
        cooling.push({ key, until });
      } else {
        if (until !== undefined) scope.cooldownUntilByKey.delete(key);
        healthy.push(key);
      }
    }

    if (healthy.length > 0) {
      const start = scope.cursor % healthy.length;
      scope.cursor = (scope.cursor + 1) % healthy.length;
      return [...healthy.slice(start), ...healthy.slice(0, start)];
    }

    cooling.sort((a, b) => a.until - b.until);
    return cooling.map((item) => item.key);
  }

  recordKeyFailure(scopeKey: string, apiKey: string, info: Pick<WireApiKeyFailureInfo, 'statusCode' | 'retryAfterMs' | 'quotaExhausted'>): void {
    const key = apiKey.trim();
    if (!key) return;
    if (info.statusCode !== 401 && info.statusCode !== 429) return;

    let durationMs: number;
    if (info.statusCode === 401 || info.quotaExhausted) {
      durationMs = this.authOrQuotaCooldownMs;
    } else if (typeof info.retryAfterMs === 'number' && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0) {
      durationMs = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(info.retryAfterMs)));
    } else {
      durationMs = this.rateLimitCooldownMs;
    }

    const scope = this.getOrCreateScope(scopeKey);
    scope.cooldownUntilByKey.set(key, this.nowMs() + durationMs);
  }

  isKeyCoolingDown(scopeKey: string, apiKey: string): boolean {
    const scope = this.scopes.get(scopeKey);
    if (!scope) return false;
    const until = scope.cooldownUntilByKey.get(apiKey.trim());
    if (until === undefined) return false;
    if (until <= this.nowMs()) {
      scope.cooldownUntilByKey.delete(apiKey.trim());
      return false;
    }
    return true;
  }

  clearScope(scopeKey: string): void {
    this.scopes.delete(scopeKey);
  }

  reset(): void {
    this.scopes.clear();
  }
}

export const defaultProviderKeyPoolRuntime = new ProviderKeyPoolRuntime();
