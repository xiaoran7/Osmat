/**
 * Frontend Model Provider Profiles Normalization, Migration & CRUD Helpers (`modelProviderProfiles.ts`).
 * Supports multiple named provider profiles, automatic migration of legacy single-endpoint settings,
 * and safe stripping of raw secrets before localStorage persistence.
 * Author: Tanner
 */
import {
  getModelProviderPreset,
  getPresetDisplayName,
  inferPresetIdFromBaseUrl,
  type ModelProviderPresetId,
} from '../constants/modelProviderPresets';

export interface ModelProviderProfile {
  id: string;
  name: string;
  presetId: ModelProviderPresetId;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  defaultModelId: string;
  updatedAt?: string;
}

export interface ModelProviderProfilePatch {
  id: string;
  name: string;
  presetId: ModelProviderPresetId;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  copyKeyFromProfileId?: string;
  defaultModelId: string;
}

export const MIGRATED_PROFILE_ID = 'profile_migrated_default';

export function maskLocalApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '\u2022\u2022\u2022\u2022';
  return `${trimmed.slice(0, 4)}\u2022\u2022\u2022\u2022${trimmed.slice(-4)}`;
}

function defaultNameForProfile(presetId: ModelProviderPresetId, baseUrl: string, isEn = true): string {
  if (presetId !== 'custom') {
    return getPresetDisplayName(getModelProviderPreset(presetId), isEn);
  }
  if (baseUrl.trim()) {
    try {
      const parsed = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`);
      if (parsed.host) return parsed.host;
    } catch {
      // Ignore invalid URL
    }
  }
  return isEn ? 'Custom Provider' : '自定义接口';
}

export function normalizeModelProviderProfiles(params: {
  rawProfiles: unknown;
  rawActiveId: unknown;
  savedProfiles?: unknown;
  savedActiveId?: unknown;
  fallback: {
    upstreamBaseUrl: string;
    upstreamApiKey: string;
    hasUpstreamApiKey: boolean;
    upstreamApiKeyMasked: string;
    defaultModelId: string;
  };
}): { modelProfiles: ModelProviderProfile[]; activeModelProfileId: string } {
  const sourceArr = Array.isArray(params.rawProfiles)
    ? params.rawProfiles
    : Array.isArray(params.savedProfiles)
      ? params.savedProfiles
      : [];

  const list: ModelProviderProfile[] = [];
  const seen = new Set<string>();
  for (const item of sourceArr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const baseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : '';
    const presetId = getModelProviderPreset(
      typeof rec.presetId === 'string' && rec.presetId.trim() ? rec.presetId : inferPresetIdFromBaseUrl(baseUrl),
    ).id;
    const name = (typeof rec.name === 'string' ? rec.name.trim() : '') || defaultNameForProfile(presetId, baseUrl);
    const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey : '';
    const hasApiKey =
      typeof rec.hasApiKey === 'boolean' ? rec.hasApiKey : apiKey.trim().length > 0;
    const apiKeyMasked =
      typeof rec.apiKeyMasked === 'string' && rec.apiKeyMasked
        ? rec.apiKeyMasked
        : apiKey.trim()
          ? maskLocalApiKey(apiKey)
          : '';
    const defaultModelId = typeof rec.defaultModelId === 'string' ? rec.defaultModelId.trim() : '';
    const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : undefined;
    list.push({
      id,
      name,
      presetId,
      baseUrl,
      apiKey,
      hasApiKey,
      apiKeyMasked,
      defaultModelId,
      ...(updatedAt ? { updatedAt } : {}),
    });
  }

  // Backward-compatible migration of legacy single-endpoint settings
  const hasFallbackConfig = Boolean(
    params.fallback.upstreamBaseUrl.trim() ||
    params.fallback.upstreamApiKey.trim() ||
    params.fallback.hasUpstreamApiKey ||
    params.fallback.defaultModelId.trim(),
  );
  if (list.length === 0 && hasFallbackConfig) {
    const presetId = inferPresetIdFromBaseUrl(params.fallback.upstreamBaseUrl);
    list.push({
      id: MIGRATED_PROFILE_ID,
      name: defaultNameForProfile(presetId, params.fallback.upstreamBaseUrl),
      presetId,
      baseUrl: params.fallback.upstreamBaseUrl.trim(),
      apiKey: params.fallback.upstreamApiKey,
      hasApiKey: params.fallback.hasUpstreamApiKey || params.fallback.upstreamApiKey.trim().length > 0,
      apiKeyMasked:
        params.fallback.upstreamApiKeyMasked ||
        (params.fallback.upstreamApiKey.trim() ? maskLocalApiKey(params.fallback.upstreamApiKey) : ''),
      defaultModelId: params.fallback.defaultModelId.trim(),
    });
  }

  const candidateActive =
    typeof params.rawActiveId === 'string' && params.rawActiveId.trim()
      ? params.rawActiveId.trim()
      : typeof params.savedActiveId === 'string' && params.savedActiveId.trim()
        ? params.savedActiveId.trim()
        : '';

  const activeModelProfileId =
    candidateActive && list.some((p) => p.id === candidateActive)
      ? candidateActive
      : (list[0]?.id ?? '');

  return { modelProfiles: list, activeModelProfileId };
}

export function sanitizeProfilesForStorage(
  profiles: ReadonlyArray<ModelProviderProfile> | undefined,
): ModelProviderProfile[] {
  if (!Array.isArray(profiles)) return [];
  return profiles.map((p) => ({
    ...p,
    apiKey: '',
  }));
}

export function makeUniqueProfileName(
  baseName: string,
  existing: ReadonlyArray<Pick<ModelProviderProfile, 'name'>>,
): string {
  const taken = new Set(existing.map((p) => p.name.trim().toLowerCase()));
  const cleanBase = baseName.trim() || 'Provider';
  if (!taken.has(cleanBase.toLowerCase())) return cleanBase;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${cleanBase} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${cleanBase} ${Date.now().toString(36).slice(-4)}`;
}

export function createProfileId(presetId: ModelProviderPresetId): string {
  const rand = Math.random().toString(36).slice(2, 7);
  return `prof_${presetId}_${Date.now().toString(36)}_${rand}`;
}

export function createProfileFromPreset(
  presetId: ModelProviderPresetId,
  existing: ReadonlyArray<ModelProviderProfile>,
  isEn: boolean,
): ModelProviderProfile {
  const preset = getModelProviderPreset(presetId);
  const name = makeUniqueProfileName(getPresetDisplayName(preset, isEn), existing);
  return {
    id: createProfileId(preset.id),
    name,
    presetId: preset.id,
    baseUrl: preset.defaultBaseUrl,
    apiKey: '',
    hasApiKey: false,
    apiKeyMasked: '',
    defaultModelId: '',
    updatedAt: new Date().toISOString(),
  };
}

export function duplicateModelProfile(
  profiles: ReadonlyArray<ModelProviderProfile>,
  sourceId: string,
  isEn: boolean,
): { profiles: ModelProviderProfile[]; duplicated: ModelProviderProfile | null } {
  const source = profiles.find((p) => p.id === sourceId);
  if (!source) return { profiles: [...profiles], duplicated: null };
  const suffix = isEn ? `${source.name} (Copy)` : `${source.name}（副本）`;
  const duplicated: ModelProviderProfile = {
    id: createProfileId(source.presetId),
    name: makeUniqueProfileName(suffix, profiles),
    presetId: source.presetId,
    baseUrl: source.baseUrl,
    apiKey: source.apiKey,
    hasApiKey: source.hasApiKey || Boolean(source.apiKey.trim()),
    apiKeyMasked: source.apiKey.trim()
      ? maskLocalApiKey(source.apiKey)
      : source.hasApiKey
        ? source.apiKeyMasked
        : '',
    defaultModelId: source.defaultModelId,
    updatedAt: new Date().toISOString(),
  };
  return { profiles: [...profiles, duplicated], duplicated };
}

export function removeModelProfile(
  profiles: ReadonlyArray<ModelProviderProfile>,
  activeId: string,
  targetId: string,
): { profiles: ModelProviderProfile[]; activeModelProfileId: string; activeProfile: ModelProviderProfile | null } {
  const next = profiles.filter((p) => p.id !== targetId);
  const nextActiveId =
    activeId === targetId
      ? (next[0]?.id ?? '')
      : next.some((p) => p.id === activeId)
        ? activeId
        : (next[0]?.id ?? '');
  const activeProfile = next.find((p) => p.id === nextActiveId) ?? null;
  return { profiles: next, activeModelProfileId: nextActiveId, activeProfile };
}

export function toProfilePatches(
  profiles: ReadonlyArray<ModelProviderProfile>,
  overrides?: Map<string, { apiKey?: string; clearApiKey?: boolean; copyKeyFromProfileId?: string }>,
): ModelProviderProfilePatch[] {
  return profiles.map((p) => {
    const ov = overrides?.get(p.id);
    return {
      id: p.id,
      name: p.name.trim(),
      presetId: p.presetId,
      baseUrl: p.baseUrl.trim(),
      defaultModelId: p.defaultModelId.trim(),
      ...(ov?.clearApiKey
        ? { clearApiKey: true }
        : ov?.apiKey
          ? { apiKey: ov.apiKey }
          : p.apiKey.trim()
            ? { apiKey: p.apiKey.trim() }
            : ov?.copyKeyFromProfileId?.trim()
              ? { copyKeyFromProfileId: ov.copyKeyFromProfileId.trim() }
              : {}),
    };
  });
}

export function mergeLocalProfilesPatch(
  existing: ReadonlyArray<ModelProviderProfile> | undefined,
  incoming: ReadonlyArray<ModelProviderProfilePatch> | undefined,
  requestedActiveId?: string,
): { modelProfiles: ModelProviderProfile[]; activeModelProfileId: string; activeProfile: ModelProviderProfile | null } {
  const prevList = Array.isArray(existing) ? existing : [];
  const prevById = new Map(prevList.map((p) => [p.id, p]));
  const merged: ModelProviderProfile[] = incoming
    ? incoming.map((item) => {
        const prev = prevById.get(item.id);
        const copySrc =
          !prev && typeof item.copyKeyFromProfileId === 'string' && item.copyKeyFromProfileId.trim()
            ? prevById.get(item.copyKeyFromProfileId.trim())
            : undefined;
        const clear = item.clearApiKey === true;
        const explicitKey = typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : '';
        const apiKey = clear ? '' : explicitKey || prev?.apiKey || copySrc?.apiKey || '';
        const hasApiKey = clear ? false : Boolean(apiKey || prev?.hasApiKey || copySrc?.hasApiKey);
        const apiKeyMasked = clear
          ? ''
          : apiKey
            ? maskLocalApiKey(apiKey)
            : (prev?.apiKeyMasked || copySrc?.apiKeyMasked || '');
        return {
          id: item.id,
          name: item.name.trim() || prev?.name || 'Provider',
          presetId: item.presetId,
          baseUrl: item.baseUrl.trim(),
          apiKey,
          hasApiKey,
          apiKeyMasked,
          defaultModelId: item.defaultModelId.trim(),
          updatedAt: new Date().toISOString(),
        };
      })
    : prevList.map((p) => ({ ...p }));
  const nextActiveId =
    requestedActiveId && merged.some((p) => p.id === requestedActiveId)
      ? requestedActiveId
      : (merged[0]?.id ?? '');
  return {
    modelProfiles: merged,
    activeModelProfileId: nextActiveId,
    activeProfile: merged.find((p) => p.id === nextActiveId) ?? null,
  };
}
