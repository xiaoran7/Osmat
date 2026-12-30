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
  previewSessionPrompt,
  type CompileSystemPromptParams,
} from '@osmat/harness';

const isolatedPreviewCaches = new WeakMap<PromptCachePort, SessionPromptCache>();

function getIsolatedPreviewCache(liveCache: PromptCachePort): SessionPromptCache {
  let previewCache = isolatedPreviewCaches.get(liveCache);
  if (!previewCache) {
    previewCache = new SessionPromptCache();
    isolatedPreviewCaches.set(liveCache, previewCache);
    const originalInvalidate = liveCache.invalidate.bind(liveCache);
    liveCache.invalidate = (sessionId: string, branchKey?: string): boolean => {
      previewCache!.invalidate(sessionId, branchKey);
      return originalInvalidate(sessionId, branchKey);
    };
    if (typeof liveCache.invalidateAll === 'function') {
      const originalInvalidateAll = liveCache.invalidateAll.bind(liveCache);
      liveCache.invalidateAll = (): void => {
        previewCache!.invalidateAll();
        originalInvalidateAll();
      };
    }
  }
  return previewCache;
}

export function invalidatePreviewPromptCache(liveCache: PromptCachePort): void {
  isolatedPreviewCaches.get(liveCache)?.invalidateAll();
}

export function resolvePreviewPrompt(params: {
  liveCache: PromptCachePort;
  sessionId?: string;
  branchKey?: string;
  compileParams: CompileSystemPromptParams;
  invalidate?: boolean;
  unfreezeSnapshots?: boolean;
}): { prompt: CompiledSystemPrompt; fromCache: boolean } {
  const { liveCache, sessionId, branchKey, compileParams, invalidate, unfreezeSnapshots } = params;
  if (!sessionId) {
    const configurationHash = computePromptConfigurationHash(compileParams);
    const prompt = compileThreeTierSystemPrompt(compileParams);
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Active live session: strictly read-only on `liveCache` (never write or invalidate).
  if (liveCache.has(sessionId, branchKey)) {
    if (!unfreezeSnapshots) {
      return previewSessionPrompt(liveCache, sessionId, compileParams, branchKey, {
        forceRecompile: Boolean(invalidate),
      });
    }
    const configurationHash = computePromptConfigurationHash(compileParams);
    const prompt = compileThreeTierSystemPrompt({
      ...compileParams,
      previousStablePrefixHash: compileParams.previousStablePrefixHash ?? liveCache.getLastPrefixHash?.(sessionId, branchKey),
    });
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Cold preview-only session: preserve preview freeze/invalidation in an isolated cache without writing to `liveCache`.
  const previewCache = getIsolatedPreviewCache(liveCache);
  if (invalidate || unfreezeSnapshots) previewCache.invalidate(sessionId, branchKey);
  const lastLivePrefixHash = liveCache.getLastPrefixHash?.(sessionId, branchKey);
  return previewCache.getOrCompile(
    sessionId,
    lastLivePrefixHash && !compileParams.previousStablePrefixHash
      ? { ...compileParams, previousStablePrefixHash: lastLivePrefixHash }
      : compileParams,
    branchKey,
  );
}
