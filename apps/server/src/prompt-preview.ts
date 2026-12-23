/**
 * Side-Effect-Free Prompt Preview Resolver (`prompt-preview.ts`).
 * - Keeps `/v1/prompt/compile` strictly read-only on the live `SessionPromptCache` so opening
 *   the preview sidebar or testing hypothetical model/mode overrides never pollutes live KV-Cache.
 * - Isolates cold preview-only session freezes in a separate per-store `SessionPromptCache`.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, PromptCachePort } from '@osmat/protocol';
import {
  SessionPromptCache,
  compileThreeTierSystemPrompt,
  computePromptConfigurationHash,
  peekSessionPromptCache,
  type CompileSystemPromptParams,
} from '@osmat/harness';

const isolatedPreviewCaches = new WeakMap<PromptCachePort, SessionPromptCache>();

function getIsolatedPreviewCache(liveCache: PromptCachePort): SessionPromptCache {
  let previewCache = isolatedPreviewCaches.get(liveCache);
  if (!previewCache) {
    previewCache = new SessionPromptCache();
    isolatedPreviewCaches.set(liveCache, previewCache);
  }
  return previewCache;
}

export function invalidatePreviewPromptCache(liveCache: PromptCachePort): void {
  isolatedPreviewCaches.get(liveCache)?.invalidateAll();
}

export function resolvePreviewPrompt(params: {
  liveCache: PromptCachePort;
  sessionId?: string;
  compileParams: CompileSystemPromptParams;
  invalidate?: boolean;
}): { prompt: CompiledSystemPrompt; fromCache: boolean } {
  const { liveCache, sessionId, compileParams, invalidate } = params;
  if (!sessionId) {
    const configurationHash = computePromptConfigurationHash(compileParams);
    const prompt = compileThreeTierSystemPrompt(compileParams);
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Active live session: strictly read-only on `liveCache` (never write or invalidate).
  if (liveCache.has(sessionId)) {
    let configurationHash: string;
    if (!invalidate) {
      const peeked = peekSessionPromptCache(liveCache, sessionId, compileParams);
      if (peeked.fromCache && peeked.prompt) return { prompt: peeked.prompt, fromCache: true };
      configurationHash = peeked.configurationHash;
    } else {
      configurationHash = computePromptConfigurationHash(compileParams);
    }
    const prompt = compileThreeTierSystemPrompt({
      ...compileParams,
      previousStablePrefixHash: compileParams.previousStablePrefixHash ?? liveCache.getLastPrefixHash?.(sessionId),
    });
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Cold preview-only session: preserve preview freeze/invalidation in an isolated cache without writing to `liveCache`.
  const previewCache = getIsolatedPreviewCache(liveCache);
  if (invalidate) previewCache.invalidate(sessionId);
  const lastLivePrefixHash = liveCache.getLastPrefixHash?.(sessionId);
  return previewCache.getOrCompile(
    sessionId,
    lastLivePrefixHash && !compileParams.previousStablePrefixHash
      ? { ...compileParams, previousStablePrefixHash: lastLivePrefixHash }
      : compileParams,
  );
}
