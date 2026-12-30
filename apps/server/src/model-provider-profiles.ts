/**
 * Server-side Model Provider Profiles Normalization, Migration & Masking (`model-provider-profiles.ts`).
 * Keeps per-provider credentials isolated on disk, masks keys in public responses,
 * and seamlessly migrates legacy single-endpoint settings into an initial active profile.
 * Author: Tanner
 */
import { stripUrlCredentials } from '@osmat/plugins';
import {
  MAX_MODEL_PROFILES,
  MAX_PROVIDER_API_KEYS,
  MIGRATED_API_KEY_ID,
  MIGRATED_PROFILE_ID,
  defaultModelProviderProfileName,
  extractValidProfileOrigin,
  inferPresetIdFromBaseUrl,
  isModelProviderPresetId,
  normalizeGenerationParams,
  type ModelGenerationParams,
  type ProviderApiKeyEntryPatch,
  type PublicProviderApiKeyEntry,
  type StoredProviderApiKeyEntry,
} from '@osmat/protocol';

export { extractValidProfileOrigin, MAX_PROVIDER_API_KEYS, MIGRATED_API_KEY_ID };
export type { ProviderApiKeyEntryPatch, PublicProviderApiKeyEntry, StoredProviderApiKeyEntry };
export const MAX_PROFILES = MAX_MODEL_PROFILES;

export interface StoredModelProviderProfile {
  id: string;
  name: string;
  presetId: string;
  baseUrl: string;
  apiKey: string;
  apiKeys?: StoredProviderApiKeyEntry[];
  defaultModelId: string;
  generationParams?: ModelGenerationParams;
  updatedAt?: string;
}

export interface PublicModelProviderProfile {
  id: string;
  name: string;
  presetId: string;
  baseUrl: string;
  apiKey: '';
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeys: PublicProviderApiKeyEntry[];
  defaultModelId: string;
  generationParams?: ModelGenerationParams;
  updatedAt?: string;
}

export interface ModelProviderProfilePatch {
  id: string;
  name?: string;
  presetId?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeys?: ProviderApiKeyEntryPatch[];
  clearApiKey?: boolean;
  copyKeyFromProfileId?: string;
  defaultModelId?: string;
  generationParams?: ModelGenerationParams | null;
  updatedAt?: string;
}

function cleanLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, '').trim() : '';
}

/** Drops `user:pass@` from an endpoint: profile URLs are returned and cached in clear text. */
export function cleanBaseUrl(value: unknown): string {
  return stripUrlCredentials(typeof value === 'string' ? value : '');
}

function hasValidSameProfileOrigin(
  urlA: string | undefined,
  urlB: string | undefined,
  extractOrigin?: (url: string) => string,
): boolean {
  const validA = extractValidProfileOrigin(urlA);
  const validB = extractValidProfileOrigin(urlB);
  if (!validA || !validB) return false;
  if (extractOrigin) {
    const a = cleanLine(extractOrigin(urlA ?? '')).toLowerCase();
    const b = cleanLine(extractOrigin(urlB ?? '')).toLowerCase();
    return Boolean(a && b && a !== 'null' && b !== 'null' && a === b);
  }
  return validA === validB;
}

function normalizePresetId(value: unknown, baseUrl: string): string {
  const raw = cleanLine(value).toLowerCase();
  if (isModelProviderPresetId(raw)) return raw;
  return inferPresetIdFromBaseUrl(baseUrl);
}

function isMaskedPlaceholder(rawKey: string, savedMasked?: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) return false;
  if (savedMasked && trimmed === savedMasked.trim()) return true;
  return /^.{0,8}(?:\u2022{4,}|\*{4,}).{0,8}$/.test(trimmed);
}

export function getFirstEnabledApiKey(apiKeys?: ReadonlyArray<StoredProviderApiKeyEntry>): string {
  if (!Array.isArray(apiKeys)) return '';
  for (const entry of apiKeys) {
    if (entry.enabled && entry.key.trim()) return entry.key.trim();
  }
  return '';
}

export function getEnabledProfileApiKeys(
  profile?: Pick<StoredModelProviderProfile, 'apiKey' | 'apiKeys'> | null,
): string[] {
  if (!profile) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(profile.apiKeys) && profile.apiKeys.length > 0) {
    for (const entry of profile.apiKeys) {
      const k = entry.key.trim();
      if (entry.enabled && k && !seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
    return out;
  }
  const legacy = profile.apiKey.trim();
  return legacy ? [legacy] : [];
}

function normalizeStoredApiKeys(
  rawApiKeys: unknown,
  legacyApiKey: string,
  hasValidOrigin: boolean,
): StoredProviderApiKeyEntry[] {
  if (Array.isArray(rawApiKeys)) {
    const out: StoredProviderApiKeyEntry[] = [];
    const seen = new Set<string>();
    for (const item of rawApiKeys) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = cleanLine(rec.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        label: cleanLine(rec.label),
        key: hasValidOrigin ? cleanLine(rec.key) : '',
        enabled: rec.enabled !== false,
      });
      if (out.length >= MAX_PROVIDER_API_KEYS) break;
    }
    return out;
  }
  const cleanLegacy = hasValidOrigin ? cleanLine(legacyApiKey) : '';
  return cleanLegacy
    ? [{ id: MIGRATED_API_KEY_ID, label: '', key: cleanLegacy, enabled: true }]
    : [];
}

function getEffectiveStoredPool(
  profile: StoredModelProviderProfile | undefined,
): StoredProviderApiKeyEntry[] {
  if (!profile) return [];
  if (Array.isArray(profile.apiKeys) && profile.apiKeys.length > 0) {
    return profile.apiKeys.map((e) => ({ ...e }));
  }
  const legacy = cleanLine(profile.apiKey);
  return legacy ? [{ id: MIGRATED_API_KEY_ID, label: '', key: legacy, enabled: true }] : [];
}

export function normalizeStoredProfiles(
  rawProfiles: unknown,
  activeId: unknown,
  fallback: { upstreamBaseUrl: string; upstreamApiKey: string; defaultModelId: string },
): { modelProfiles: StoredModelProviderProfile[]; activeModelProfileId: string } {
  const list: StoredModelProviderProfile[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawProfiles)) {
    for (const item of rawProfiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = cleanLine(rec.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const baseUrl = cleanBaseUrl(rec.baseUrl);
      const hasValidOrigin = Boolean(extractValidProfileOrigin(baseUrl));
      const presetId = normalizePresetId(rec.presetId, baseUrl);
      const name = cleanLine(rec.name) || defaultModelProviderProfileName(presetId, baseUrl);
      const legacyKey = hasValidOrigin ? cleanLine(rec.apiKey) : '';
      const apiKeys = normalizeStoredApiKeys(rec.apiKeys, legacyKey, hasValidOrigin);
      const apiKey = getFirstEnabledApiKey(apiKeys);
      const defaultModelId = cleanLine(rec.defaultModelId);
      const generationParams = normalizeGenerationParams(rec.generationParams);
      const updatedAt = cleanLine(rec.updatedAt) || undefined;
      list.push({
        id,
        name,
        presetId,
        baseUrl,
        apiKey,
        ...(apiKeys.length > 0 ? { apiKeys } : {}),
        defaultModelId,
        ...(generationParams ? { generationParams } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
      if (list.length >= MAX_PROFILES) break;
    }
  }

  // Backward-compatible migration: preserve existing single-endpoint config as initial active profile
  const fallbackBaseUrl = cleanBaseUrl(fallback.upstreamBaseUrl);
  const fallbackApiKey = extractValidProfileOrigin(fallbackBaseUrl) ? cleanLine(fallback.upstreamApiKey) : '';
  const fallbackDefaultModel = cleanLine(fallback.defaultModelId);
  if (list.length === 0 && (fallbackBaseUrl || fallbackApiKey || fallbackDefaultModel)) {
    const presetId = inferPresetIdFromBaseUrl(fallbackBaseUrl);
    const migratedKeys = fallbackApiKey
      ? [{ id: MIGRATED_API_KEY_ID, label: '', key: fallbackApiKey, enabled: true }]
      : [];
    list.push({
      id: MIGRATED_PROFILE_ID,
      name: defaultModelProviderProfileName(presetId, fallbackBaseUrl),
      presetId,
      baseUrl: fallbackBaseUrl,
      apiKey: fallbackApiKey,
      ...(migratedKeys.length > 0 ? { apiKeys: migratedKeys } : {}),
      defaultModelId: fallbackDefaultModel,
    });
  }

  const requestedActive = cleanLine(activeId);
  const resolvedActive =
    requestedActive && list.some((p) => p.id === requestedActive)
      ? requestedActive
      : (list[0]?.id ?? '');

  return { modelProfiles: list, activeModelProfileId: resolvedActive };
}

export function mergeModelProfilesPatch(params: {
  existingProfiles: ReadonlyArray<StoredModelProviderProfile>;
  incomingProfiles: ReadonlyArray<ModelProviderProfilePatch>;
  maskSecret: (secret: string) => string;
  extractOrigin: (url: string) => string;
}): StoredModelProviderProfile[] {
  const existingById = new Map(params.existingProfiles.map((p) => [p.id, p]));
  const next: StoredModelProviderProfile[] = [];
  const seen = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const item of params.incomingProfiles) {
    const id = cleanLine(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const prev = existingById.get(id);
    const baseUrl = typeof item.baseUrl === 'string' ? cleanBaseUrl(item.baseUrl) : (prev?.baseUrl ?? '');
    const presetId = normalizePresetId(item.presetId ?? prev?.presetId, baseUrl);
    const name = cleanLine(item.name) || prev?.name || defaultModelProviderProfileName(presetId, baseUrl);
    const defaultModelId =
      typeof item.defaultModelId === 'string' ? cleanLine(item.defaultModelId) : (prev?.defaultModelId ?? '');

    const rawIncomingKey = typeof item.apiKey === 'string' ? cleanLine(item.apiKey) : '';
    const prevKey = prev?.apiKey ?? '';
    const hasExplicitNewKey =
      rawIncomingKey.length > 0 && !isMaskedPlaceholder(rawIncomingKey, params.maskSecret(prevKey));

    const hasValidTargetOrigin = Boolean(extractValidProfileOrigin(baseUrl));
    const samePrevOrigin = Boolean(prev && hasValidSameProfileOrigin(prev.baseUrl, baseUrl, params.extractOrigin));
    const copySource =
      typeof item.copyKeyFromProfileId === 'string' && cleanLine(item.copyKeyFromProfileId)
        ? existingById.get(cleanLine(item.copyKeyFromProfileId))
        : undefined;
    const sameCopyOrigin = Boolean(
      copySource && hasValidSameProfileOrigin(copySource.baseUrl, baseUrl, params.extractOrigin),
    );
    const prevPool = getEffectiveStoredPool(prev);
    const prevPoolById = new Map(prevPool.map((e) => [e.id, e]));
    const copyPool = sameCopyOrigin ? getEffectiveStoredPool(copySource) : [];
    const copyPoolById = new Map(copyPool.map((e) => [e.id, e]));

    let apiKeys: StoredProviderApiKeyEntry[] = [];
    if (item.clearApiKey === true || !hasValidTargetOrigin) {
      apiKeys = [];
    } else if (Array.isArray(item.apiKeys)) {
      const seenKeyIds = new Set<string>();
      for (const entryPatch of item.apiKeys) {
        const entryId = cleanLine(entryPatch.id);
        if (!entryId || seenKeyIds.has(entryId)) continue;
        seenKeyIds.add(entryId);
        const prevEntry = prevPoolById.get(entryId);
        const copyEntry = !prevEntry ? copyPoolById.get(entryId) : undefined;
        const savedEntryKey = prevEntry?.key ?? copyEntry?.key ?? '';
        const rawEntryKey = typeof entryPatch.key === 'string' ? cleanLine(entryPatch.key) : '';
        const hasExplicitEntryKey =
          rawEntryKey.length > 0 && !isMaskedPlaceholder(rawEntryKey, params.maskSecret(savedEntryKey));
        let resolvedKey = '';
        if (entryPatch.clearKey === true) {
          resolvedKey = '';
        } else if (hasExplicitEntryKey) {
          resolvedKey = rawEntryKey;
        } else if (prevEntry?.key) {
          resolvedKey = samePrevOrigin ? prevEntry.key : '';
        } else if (copyEntry?.key) {
          resolvedKey = sameCopyOrigin ? copyEntry.key : '';
        }
        apiKeys.push({
          id: entryId,
          label: typeof entryPatch.label === 'string' ? cleanLine(entryPatch.label) : (prevEntry?.label ?? copyEntry?.label ?? ''),
          key: resolvedKey,
          enabled: typeof entryPatch.enabled === 'boolean' ? entryPatch.enabled : (prevEntry?.enabled ?? copyEntry?.enabled ?? true),
        });
        if (apiKeys.length >= MAX_PROVIDER_API_KEYS) break;
      }
    } else if (hasExplicitNewKey) {
      if (samePrevOrigin && prevPool.length > 0) {
        apiKeys = prevPool.map((e) => ({ ...e }));
        const firstEnabledIdx = apiKeys.findIndex((e) => e.enabled);
        if (firstEnabledIdx >= 0) {
          apiKeys[firstEnabledIdx] = { ...apiKeys[firstEnabledIdx]!, key: rawIncomingKey };
        } else {
          apiKeys.unshift({ id: MIGRATED_API_KEY_ID, label: '', key: rawIncomingKey, enabled: true });
        }
      } else {
        apiKeys = [{ id: MIGRATED_API_KEY_ID, label: '', key: rawIncomingKey, enabled: true }];
      }
    } else if (prevPool.length > 0) {
      apiKeys = samePrevOrigin ? prevPool : [];
    } else if (copyPool.length > 0) {
      apiKeys = sameCopyOrigin ? copyPool : [];
    }
    const apiKey = getFirstEnabledApiKey(apiKeys);

    const hasGenerationParamsPatch = Object.prototype.hasOwnProperty.call(item, 'generationParams');
    const generationParams = hasGenerationParamsPatch
      ? normalizeGenerationParams(item.generationParams)
      : normalizeGenerationParams(prev?.generationParams);

    next.push({
      id,
      name,
      presetId,
      baseUrl,
      apiKey,
      ...(apiKeys.length > 0 ? { apiKeys } : {}),
      defaultModelId,
      ...(generationParams ? { generationParams } : {}),
      updatedAt: cleanLine(item.updatedAt) || prev?.updatedAt || nowIso,
    });
  }

  return next;
}

export interface UnifiedEndpointProfiles {
  modelProfiles: StoredModelProviderProfile[];
  activeModelProfileId: string;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  defaultModelId: string;
}

export function resolveUnifiedEndpointAndProfiles(
  rawProfiles: unknown,
  activeId: unknown,
  fallback: { upstreamBaseUrl: string; upstreamApiKey: string; defaultModelId: string },
): UnifiedEndpointProfiles {
  const { modelProfiles, activeModelProfileId } = normalizeStoredProfiles(rawProfiles, activeId, fallback);
  const active = modelProfiles.find((p) => p.id === activeModelProfileId) ?? null;
  if (active) {
    return {
      modelProfiles,
      activeModelProfileId,
      upstreamBaseUrl: active.baseUrl,
      upstreamApiKey: active.apiKey,
      defaultModelId: active.defaultModelId,
    };
  }
  const cleanBase = cleanBaseUrl(fallback.upstreamBaseUrl);
  return {
    modelProfiles,
    activeModelProfileId,
    upstreamBaseUrl: cleanBase,
    upstreamApiKey: extractValidProfileOrigin(cleanBase) ? cleanLine(fallback.upstreamApiKey) : '',
    defaultModelId: cleanLine(fallback.defaultModelId),
  };
}

export function syncLegacySingleEndpointIntoProfiles(
  profiles: ReadonlyArray<StoredModelProviderProfile>,
  activeProfileId: string,
  nextEndpoint: { upstreamBaseUrl: string; upstreamApiKey: string; defaultModelId: string },
): UnifiedEndpointProfiles {
  const list = profiles.map((p) => ({ ...p }));
  if (list.length === 0) {
    return resolveUnifiedEndpointAndProfiles([], '', nextEndpoint);
  }
  const idx = list.findIndex((p) => p.id === activeProfileId);
  const targetIdx = idx >= 0 ? idx : 0;
  const target = list[targetIdx]!;
  const cleanBase = cleanBaseUrl(nextEndpoint.upstreamBaseUrl);
  const cleanKey = extractValidProfileOrigin(cleanBase) ? cleanLine(nextEndpoint.upstreamApiKey) : '';
  const cleanModel = cleanLine(nextEndpoint.defaultModelId);
  const sameOrigin = hasValidSameProfileOrigin(target.baseUrl, cleanBase);
  const existingPool = getEffectiveStoredPool(target);
  let nextApiKeys: StoredProviderApiKeyEntry[] = [];
  if (cleanKey) {
    if (sameOrigin && existingPool.length > 0 && cleanKey === target.apiKey) {
      nextApiKeys = existingPool;
    } else if (sameOrigin && existingPool.length > 0) {
      nextApiKeys = existingPool.map((e) => ({ ...e }));
      const firstEnabledIdx = nextApiKeys.findIndex((e) => e.enabled);
      if (firstEnabledIdx >= 0) {
        nextApiKeys[firstEnabledIdx] = { ...nextApiKeys[firstEnabledIdx]!, key: cleanKey };
      } else {
        nextApiKeys.unshift({ id: MIGRATED_API_KEY_ID, label: '', key: cleanKey, enabled: true });
      }
    } else {
      nextApiKeys = [{ id: MIGRATED_API_KEY_ID, label: '', key: cleanKey, enabled: true }];
    }
  }
  const { apiKeys: _prevKeys, ...targetRest } = target;
  list[targetIdx] = {
    ...targetRest,
    baseUrl: cleanBase,
    apiKey: getFirstEnabledApiKey(nextApiKeys),
    ...(nextApiKeys.length > 0 ? { apiKeys: nextApiKeys } : {}),
    defaultModelId: cleanModel,
    updatedAt: new Date().toISOString(),
  };
  return {
    modelProfiles: list,
    activeModelProfileId: target.id,
    upstreamBaseUrl: cleanBase,
    upstreamApiKey: cleanKey,
    defaultModelId: cleanModel,
  };
}

export function toPublicModelProfiles(
  profiles: ReadonlyArray<StoredModelProviderProfile>,
  maskSecret: (secret: string) => string,
): PublicModelProviderProfile[] {
  return profiles.map((p) => {
    const pool = getEffectiveStoredPool(p);
    const activeKey = getFirstEnabledApiKey(pool) || p.apiKey;
    return {
      id: p.id,
      name: p.name,
      presetId: p.presetId,
      baseUrl: cleanBaseUrl(p.baseUrl),
      apiKey: '',
      hasApiKey: activeKey.trim().length > 0,
      apiKeyMasked: maskSecret(activeKey),
      apiKeys: pool.map((entry) => ({
        id: entry.id,
        label: entry.label,
        enabled: entry.enabled,
        hasKey: entry.key.trim().length > 0,
        apiKeyMasked: maskSecret(entry.key),
      })),
      defaultModelId: p.defaultModelId,
      ...(p.generationParams ? { generationParams: p.generationParams } : {}),
      ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    };
  });
}

export function parseModelProfilesPatchFromBody(body: Record<string, unknown>): {
  modelProfiles?: ModelProviderProfilePatch[];
  activeModelProfileId?: string;
} {
  const out: { modelProfiles?: ModelProviderProfilePatch[]; activeModelProfileId?: string } = {};
  if (Array.isArray(body.modelProfiles)) {
    const parsed: ModelProviderProfilePatch[] = [];
    for (const item of body.modelProfiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = cleanLine(rec.id);
      if (!id) continue;
      const parsedApiKeys = Array.isArray(rec.apiKeys)
        ? (rec.apiKeys as unknown[])
            .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)))
            .map((entry): ProviderApiKeyEntryPatch | null => {
              const entryId = cleanLine(entry.id);
              if (!entryId) return null;
              return {
                id: entryId,
                ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
                ...(typeof entry.key === 'string' ? { key: entry.key } : {}),
                ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
                ...(entry.clearKey === true ? { clearKey: true } : {}),
              };
            })
            .filter((entry): entry is ProviderApiKeyEntryPatch => entry !== null)
        : undefined;
      parsed.push({
        id,
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        ...(typeof rec.presetId === 'string' ? { presetId: rec.presetId } : {}),
        ...(typeof rec.baseUrl === 'string' ? { baseUrl: rec.baseUrl } : {}),
        ...(typeof rec.apiKey === 'string' ? { apiKey: rec.apiKey } : {}),
        ...(parsedApiKeys !== undefined ? { apiKeys: parsedApiKeys } : {}),
        ...(rec.clearApiKey === true ? { clearApiKey: true } : {}),
        ...(typeof rec.copyKeyFromProfileId === 'string' && cleanLine(rec.copyKeyFromProfileId)
          ? { copyKeyFromProfileId: cleanLine(rec.copyKeyFromProfileId) }
          : {}),
        ...(typeof rec.defaultModelId === 'string' ? { defaultModelId: rec.defaultModelId } : {}),
        ...(Object.prototype.hasOwnProperty.call(rec, 'generationParams')
          ? { generationParams: normalizeGenerationParams(rec.generationParams) ?? null }
          : {}),
      });
    }
    out.modelProfiles = parsed;
  }
  if (typeof body.activeModelProfileId === 'string') {
    out.activeModelProfileId = cleanLine(body.activeModelProfileId);
  }
  return out;
}

export function resolveProfileApiKeyForProbe(params: {
  profiles: ReadonlyArray<StoredModelProviderProfile>;
  profileId?: string;
  effectiveBase: string;
  hasSameOrigin: (a: string, b: string) => boolean;
}): string | undefined {
  const id = cleanLine(params.profileId);
  if (!id) return undefined;
  const profile = params.profiles.find((p) => p.id === id);
  const firstKey = getEnabledProfileApiKeys(profile)[0] ?? '';
  if (!profile || !firstKey) return '';
  if (!extractValidProfileOrigin(profile.baseUrl) || !extractValidProfileOrigin(params.effectiveBase)) {
    return '';
  }
  if (!params.hasSameOrigin(params.effectiveBase, profile.baseUrl)) {
    return '';
  }
  return firstKey;
}
