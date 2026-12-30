/**
 * Frontend Model Provider Profiles Normalization, Migration & CRUD Helpers (`modelProviderProfiles.ts`).
 * Supports multiple named provider profiles, automatic migration of legacy single-endpoint settings,
 * and safe stripping of raw secrets before localStorage persistence.
 * Author: Tanner
 */
import { stripUrlCredentials } from '@osmat/plugins/http-resilience';
import {
  MAX_MODEL_PROFILES,
  MIGRATED_PROFILE_ID,
  defaultModelProviderProfileName,
  extractValidProfileOrigin,
  hasSameProfileOrigin,
  inferPresetIdFromBaseUrl,
  normalizeGenerationParams,
  type ModelGenerationParams,
  type ModelProviderPresetId,
  type ProviderApiKeyEntryPatch,
} from '@osmat/protocol';
import {
  getModelProviderPreset,
  getPresetDisplayName,
} from '../constants/modelProviderPresets';
import {
  normalizeWebApiKeyEntries,
  sanitizeApiKeyEntriesForStorage,
  type ModelProviderApiKeyEntry,
} from './modelProviderKeyPool';

export {
  MAX_MODEL_PROFILES,
  MIGRATED_PROFILE_ID,
  extractValidProfileOrigin,
  hasSameProfileOrigin,
};
export type { ModelProviderApiKeyEntry };

export interface ModelProviderProfile {
  id: string;
  name: string;
  presetId: ModelProviderPresetId;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeys?: ModelProviderApiKeyEntry[];
  defaultModelId: string;
  generationParams?: ModelGenerationParams;
  updatedAt?: string;
}

export interface ModelProviderProfilePatch {
  id: string;
  name: string;
  presetId: ModelProviderPresetId;
  baseUrl: string;
  apiKey?: string;
  apiKeys?: ProviderApiKeyEntryPatch[];
  clearApiKey?: boolean;
  copyKeyFromProfileId?: string;
  defaultModelId: string;
  generationParams?: ModelGenerationParams | null;
}

/** Drops `user:pass@` from an endpoint: profile URLs are returned and cached in clear text. */
export function cleanBaseUrl(value: string | undefined): string {
  return stripUrlCredentials(value ?? '');
}

export function normalizeProfileBaseUrl(rawUrl: string | undefined): string {
  const cleaned = cleanBaseUrl(rawUrl);
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    const origin = parsed.origin.toLowerCase();
    if (!origin || origin === 'null') return '';
    const pathname = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/v1\/(?:models|chat\/completions|responses|messages)$/i, '/v1')
      .replace(/(?<!\/openai)\/v1$/i, '')
      .replace(/\/+$/, '');
    return `${origin}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

export function hasSameProfileBaseUrl(urlA: string | undefined, urlB: string | undefined): boolean {
  const a = normalizeProfileBaseUrl(urlA);
  const b = normalizeProfileBaseUrl(urlB);
  return Boolean(a && b && a === b);
}

export function resolveDraftProfileModels<T>(params: {
  isNewDraft: boolean;
  editingProfileId: string;
  activeProfileId: string;
  editingProfileBaseUrl?: string;
  draftBaseUrl: string;
  probedModels: readonly T[] | null;
  storeModels: readonly T[];
}): readonly T[] {
  if (params.probedModels !== null) return params.probedModels;
  const isEditingActive = !params.isNewDraft && Boolean(params.editingProfileId) && params.editingProfileId === params.activeProfileId;
  if (!isEditingActive) return [];
  const savedRaw = (params.editingProfileBaseUrl ?? '').trim();
  const draftRaw = params.draftBaseUrl.trim();
  if (savedRaw || draftRaw) {
    if (!hasSameProfileBaseUrl(savedRaw, draftRaw)) return [];
  }
  return params.storeModels;
}

export type ProfileSaveOriginIssue = 'missing_origin_for_key' | 'origin_changed_key_not_reused' | null;

export function checkProfileSaveOriginBinding(params: {
  baseUrl: string;
  previousBaseUrl?: string;
  hasExplicitNewKey: boolean;
  hasStoredKey: boolean;
  clearStoredKey: boolean;
}): ProfileSaveOriginIssue {
  if (params.clearStoredKey) return null;
  const hasValidTarget = Boolean(extractValidProfileOrigin(params.baseUrl));
  if (!hasValidTarget && (params.hasExplicitNewKey || params.hasStoredKey)) {
    return 'missing_origin_for_key';
  }
  if (
    !params.hasExplicitNewKey &&
    params.hasStoredKey &&
    !hasSameProfileOrigin(params.previousBaseUrl, params.baseUrl)
  ) {
    return 'origin_changed_key_not_reused';
  }
  return null;
}

export function maskLocalApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '\u2022\u2022\u2022\u2022';
  return `${trimmed.slice(0, 4)}\u2022\u2022\u2022\u2022${trimmed.slice(-4)}`;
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
    const baseUrl = typeof rec.baseUrl === 'string' ? cleanBaseUrl(rec.baseUrl) : '';
    const hasValidOrigin = Boolean(extractValidProfileOrigin(baseUrl));
    const presetId = getModelProviderPreset(
      typeof rec.presetId === 'string' && rec.presetId.trim() ? rec.presetId : inferPresetIdFromBaseUrl(baseUrl),
    ).id;
    const name = (typeof rec.name === 'string' ? rec.name.trim() : '') || defaultModelProviderProfileName(presetId, baseUrl);
    const rawApiKey = typeof rec.apiKey === 'string' ? rec.apiKey : '';
    const apiKey = hasValidOrigin ? rawApiKey : '';
    const hasApiKey = hasValidOrigin
      ? (typeof rec.hasApiKey === 'boolean' ? rec.hasApiKey : apiKey.trim().length > 0)
      : false;
    const apiKeyMasked = hasValidOrigin
      ? (typeof rec.apiKeyMasked === 'string' && rec.apiKeyMasked
          ? rec.apiKeyMasked
          : apiKey.trim()
            ? maskLocalApiKey(apiKey)
            : '')
      : '';
    const apiKeys = normalizeWebApiKeyEntries(
      rec.apiKeys,
      { apiKey, hasApiKey, apiKeyMasked },
      hasValidOrigin,
      maskLocalApiKey,
    );
    const defaultModelId = typeof rec.defaultModelId === 'string' ? rec.defaultModelId.trim() : '';
    const generationParams = normalizeGenerationParams(rec.generationParams);
    const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : undefined;
    list.push({
      id,
      name,
      presetId,
      baseUrl,
      apiKey,
      hasApiKey,
      apiKeyMasked,
      ...(apiKeys.length > 0 ? { apiKeys } : {}),
      defaultModelId,
      ...(generationParams ? { generationParams } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }

  // Backward-compatible migration of legacy single-endpoint settings
  const fallbackBaseUrl = cleanBaseUrl(params.fallback.upstreamBaseUrl);
  const fallbackHasValidOrigin = Boolean(extractValidProfileOrigin(fallbackBaseUrl));
  const fallbackApiKey = fallbackHasValidOrigin ? params.fallback.upstreamApiKey : '';
  const fallbackHasApiKey =
    fallbackHasValidOrigin && (params.fallback.hasUpstreamApiKey || fallbackApiKey.trim().length > 0);
  const fallbackDefaultModel = params.fallback.defaultModelId.trim();
  const hasFallbackConfig = Boolean(fallbackBaseUrl || fallbackHasApiKey || fallbackDefaultModel);
  if (list.length === 0 && hasFallbackConfig) {
    const presetId = inferPresetIdFromBaseUrl(fallbackBaseUrl);
    list.push({
      id: MIGRATED_PROFILE_ID,
      name: defaultModelProviderProfileName(presetId, fallbackBaseUrl),
      presetId,
      baseUrl: fallbackBaseUrl,
      apiKey: fallbackApiKey,
      hasApiKey: fallbackHasApiKey,
      apiKeyMasked: fallbackHasApiKey
        ? (params.fallback.upstreamApiKeyMasked ||
            (fallbackApiKey.trim() ? maskLocalApiKey(fallbackApiKey) : ''))
        : '',
      defaultModelId: fallbackDefaultModel,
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
  return profiles.map((p) => {
    const cleanKeys = sanitizeApiKeyEntriesForStorage(p.apiKeys);
    return {
      ...p,
      baseUrl: cleanBaseUrl(p.baseUrl),
      apiKey: '',
      ...(cleanKeys.length > 0 ? { apiKeys: cleanKeys } : {}),
    };
  });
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
  if (profiles.length >= MAX_MODEL_PROFILES) {
    return { profiles: [...profiles], duplicated: null };
  }
  const source = profiles.find((p) => p.id === sourceId);
  if (!source) return { profiles: [...profiles], duplicated: null };
  const suffix = isEn ? `${source.name} (Copy)` : `${source.name}（副本）`;
  const canCopyKey = Boolean(extractValidProfileOrigin(source.baseUrl));
  const duplicated: ModelProviderProfile = {
    id: createProfileId(source.presetId),
    name: makeUniqueProfileName(suffix, profiles),
    presetId: source.presetId,
    baseUrl: source.baseUrl,
    apiKey: canCopyKey ? source.apiKey : '',
    hasApiKey: canCopyKey && (source.hasApiKey || Boolean(source.apiKey.trim())),
    apiKeyMasked: canCopyKey
      ? (source.apiKey.trim()
          ? maskLocalApiKey(source.apiKey)
          : source.hasApiKey
            ? source.apiKeyMasked
            : '')
      : '',
    ...(canCopyKey && Array.isArray(source.apiKeys) && source.apiKeys.length > 0
      ? { apiKeys: source.apiKeys.map((k) => ({ ...k })) }
      : {}),
    defaultModelId: source.defaultModelId,
    ...(source.generationParams ? { generationParams: { ...source.generationParams } } : {}),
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
  overrides?: Map<string, { apiKey?: string; apiKeys?: ProviderApiKeyEntryPatch[]; clearApiKey?: boolean; copyKeyFromProfileId?: string }>,
): ModelProviderProfilePatch[] {
  return profiles.map((p) => {
    const ov = overrides?.get(p.id);
    return {
      id: p.id,
      name: p.name.trim(),
      presetId: p.presetId,
      baseUrl: cleanBaseUrl(p.baseUrl),
      defaultModelId: p.defaultModelId.trim(),
      generationParams: normalizeGenerationParams(p.generationParams) ?? null,
      ...(ov?.apiKeys ? { apiKeys: ov.apiKeys } : {}),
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
        const baseUrl = cleanBaseUrl(item.baseUrl);
        const hasValidTarget = Boolean(extractValidProfileOrigin(baseUrl));
        const clear = item.clearApiKey === true || !hasValidTarget;
        const explicitKey = typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : '';
        const canReusePrev = Boolean(prev && hasSameProfileOrigin(prev.baseUrl, baseUrl));
        const canCopySrc = Boolean(copySrc && hasSameProfileOrigin(copySrc.baseUrl, baseUrl));
        const apiKey = clear
          ? ''
          : explicitKey || (canReusePrev ? prev?.apiKey ?? '' : '') || (canCopySrc ? copySrc?.apiKey ?? '' : '');
        const hasApiKey = clear
          ? false
          : Boolean(
              apiKey ||
                (canReusePrev && prev?.hasApiKey) ||
                (canCopySrc && copySrc?.hasApiKey),
            );
        const apiKeyMasked = clear
          ? ''
          : apiKey
            ? maskLocalApiKey(apiKey)
            : (canReusePrev ? prev?.apiKeyMasked ?? '' : '') || (canCopySrc ? copySrc?.apiKeyMasked ?? '' : '');
        const generationParams = Object.prototype.hasOwnProperty.call(item, 'generationParams')
          ? normalizeGenerationParams(item.generationParams)
          : normalizeGenerationParams(prev?.generationParams);
        const prevKeysById = new Map<string, ModelProviderApiKeyEntry>(
          (prev?.apiKeys ?? []).map((e: ModelProviderApiKeyEntry) => [e.id, e]),
        );
        const copyKeysById = new Map<string, ModelProviderApiKeyEntry>(
          (copySrc?.apiKeys ?? []).map((e: ModelProviderApiKeyEntry) => [e.id, e]),
        );
        let nextApiKeys: ModelProviderApiKeyEntry[] | undefined;
        if (clear) {
          nextApiKeys = [];
        } else if (Array.isArray(item.apiKeys)) {
          nextApiKeys = item.apiKeys.map((entry) => {
            const prevE = prevKeysById.get(entry.id);
            const copyE = !prevE ? copyKeysById.get(entry.id) : undefined;
            const rawKey = typeof entry.key === 'string' ? entry.key.trim() : '';
            const resolvedKey = entry.clearKey
              ? ''
              : rawKey || (canReusePrev ? (prevE?.key ?? '') : '') || (canCopySrc ? (copyE?.key ?? '') : '');
            const resolvedHasKey = entry.clearKey
              ? false
              : Boolean(resolvedKey || (canReusePrev && prevE?.hasKey) || (canCopySrc && copyE?.hasKey));
            const resolvedMasked = entry.clearKey
              ? ''
              : resolvedKey
                ? maskLocalApiKey(resolvedKey)
                : (canReusePrev ? (prevE?.apiKeyMasked ?? '') : '') || (canCopySrc ? (copyE?.apiKeyMasked ?? '') : '');
            return {
              id: entry.id,
              label: typeof entry.label === 'string' ? entry.label.trim() : (prevE?.label ?? copyE?.label ?? ''),
              enabled: typeof entry.enabled === 'boolean' ? entry.enabled : (prevE?.enabled ?? copyE?.enabled ?? true),
              hasKey: resolvedHasKey,
              apiKeyMasked: resolvedMasked,
              ...(resolvedKey ? { key: resolvedKey } : {}),
            };
          });
        } else if (canReusePrev && prev?.apiKeys?.length) {
          nextApiKeys = prev.apiKeys.map((e: ModelProviderApiKeyEntry) => ({ ...e }));
        } else if (canCopySrc && copySrc?.apiKeys?.length) {
          nextApiKeys = copySrc.apiKeys.map((e: ModelProviderApiKeyEntry) => ({ ...e }));
        }
        const firstEnabledEntry = nextApiKeys?.find((e) => e.enabled && (e.hasKey || e.key));
        const finalApiKey = firstEnabledEntry ? (firstEnabledEntry.key ?? '') : apiKey;
        const finalHasApiKey = firstEnabledEntry ? Boolean(firstEnabledEntry.hasKey || firstEnabledEntry.key) : (nextApiKeys ? false : hasApiKey);
        const finalApiKeyMasked = firstEnabledEntry ? firstEnabledEntry.apiKeyMasked : (nextApiKeys ? '' : apiKeyMasked);
        return {
          id: item.id,
          name: item.name.trim() || prev?.name || 'Provider',
          presetId: item.presetId,
          baseUrl,
          apiKey: finalApiKey,
          hasApiKey: finalHasApiKey,
          apiKeyMasked: finalApiKeyMasked,
          ...(nextApiKeys && nextApiKeys.length > 0 ? { apiKeys: nextApiKeys } : {}),
          defaultModelId: item.defaultModelId.trim(),
          ...(generationParams ? { generationParams } : {}),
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

export interface UnifiedWebEndpointProfiles {
  modelProfiles: ModelProviderProfile[];
  activeModelProfileId: string;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  hasUpstreamApiKey: boolean;
  upstreamApiKeyMasked: string;
  defaultModelId: string;
}

export function resolveUnifiedWebEndpointAndProfiles(params: {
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
}): UnifiedWebEndpointProfiles {
  const { modelProfiles, activeModelProfileId } = normalizeModelProviderProfiles(params);
  const active = modelProfiles.find((p) => p.id === activeModelProfileId) ?? null;
  if (active) {
    return {
      modelProfiles,
      activeModelProfileId,
      upstreamBaseUrl: active.baseUrl,
      upstreamApiKey: active.apiKey,
      hasUpstreamApiKey: active.hasApiKey,
      upstreamApiKeyMasked: active.apiKeyMasked,
      defaultModelId: active.defaultModelId,
    };
  }
  const cleanBase = cleanBaseUrl(params.fallback.upstreamBaseUrl);
  const hasValidOrigin = Boolean(extractValidProfileOrigin(cleanBase));
  const apiKey = hasValidOrigin ? params.fallback.upstreamApiKey : '';
  const hasApiKey = hasValidOrigin && (params.fallback.hasUpstreamApiKey || apiKey.trim().length > 0);
  const apiKeyMasked = hasApiKey
    ? (params.fallback.upstreamApiKeyMasked || (apiKey.trim() ? maskLocalApiKey(apiKey) : ''))
    : '';
  return {
    modelProfiles,
    activeModelProfileId,
    upstreamBaseUrl: cleanBase,
    upstreamApiKey: apiKey,
    hasUpstreamApiKey: hasApiKey,
    upstreamApiKeyMasked: apiKeyMasked,
    defaultModelId: params.fallback.defaultModelId.trim(),
  };
}

export function syncLegacySingleEndpointIntoLocalProfiles(
  base: {
    modelProfiles?: ReadonlyArray<ModelProviderProfile>;
    activeModelProfileId?: string;
    upstreamBaseUrl: string;
    upstreamApiKey: string;
    hasUpstreamApiKey?: boolean;
    upstreamApiKeyMasked?: string;
    defaultModelId: string;
  },
  patch: {
    upstreamBaseUrl?: string;
    upstreamApiKey?: string;
    clearUpstreamApiKey?: boolean;
    defaultModelId?: string;
  },
): UnifiedWebEndpointProfiles {
  const current = resolveUnifiedWebEndpointAndProfiles({
    rawProfiles: base.modelProfiles,
    rawActiveId: base.activeModelProfileId,
    fallback: {
      upstreamBaseUrl: base.upstreamBaseUrl,
      upstreamApiKey: base.upstreamApiKey,
      hasUpstreamApiKey: Boolean(base.hasUpstreamApiKey),
      upstreamApiKeyMasked: base.upstreamApiKeyMasked ?? '',
      defaultModelId: base.defaultModelId,
    },
  });
  const nextBase = typeof patch.upstreamBaseUrl === 'string' ? cleanBaseUrl(patch.upstreamBaseUrl) : current.upstreamBaseUrl;
  const nextModel = typeof patch.defaultModelId === 'string' ? patch.defaultModelId.trim() : current.defaultModelId;
  const hasValidTarget = Boolean(extractValidProfileOrigin(nextBase));
  const explicitKey = typeof patch.upstreamApiKey === 'string' ? patch.upstreamApiKey.trim() : '';
  const sameValidOrigin = hasSameProfileOrigin(current.upstreamBaseUrl, nextBase);
  const clear = patch.clearUpstreamApiKey === true || !hasValidTarget;
  const nextApiKey = clear ? '' : explicitKey || (sameValidOrigin ? current.upstreamApiKey : '');
  const nextHasApiKey = clear ? false : Boolean(nextApiKey || (sameValidOrigin && current.hasUpstreamApiKey));
  const nextApiKeyMasked = clear
    ? ''
    : nextApiKey
      ? maskLocalApiKey(nextApiKey)
      : (sameValidOrigin ? current.upstreamApiKeyMasked : '');

  if (current.modelProfiles.length === 0) {
    return resolveUnifiedWebEndpointAndProfiles({
      rawProfiles: [],
      rawActiveId: '',
      fallback: {
        upstreamBaseUrl: nextBase,
        upstreamApiKey: nextApiKey,
        hasUpstreamApiKey: nextHasApiKey,
        upstreamApiKeyMasked: nextApiKeyMasked,
        defaultModelId: nextModel,
      },
    });
  }
  const list = current.modelProfiles.map((p) => ({ ...p }));
  const idx = list.findIndex((p) => p.id === current.activeModelProfileId);
  const targetIdx = idx >= 0 ? idx : 0;
  const target = list[targetIdx]!;
  list[targetIdx] = {
    ...target,
    baseUrl: nextBase,
    apiKey: nextApiKey,
    hasApiKey: nextHasApiKey,
    apiKeyMasked: nextApiKeyMasked,
    defaultModelId: nextModel,
    updatedAt: new Date().toISOString(),
  };
  return {
    modelProfiles: list,
    activeModelProfileId: target.id,
    upstreamBaseUrl: nextBase,
    upstreamApiKey: nextApiKey,
    hasUpstreamApiKey: nextHasApiKey,
    upstreamApiKeyMasked: nextApiKeyMasked,
    defaultModelId: nextModel,
  };
}

export interface SelectModelProfileStore {
  settings?: {
    activeModelProfileId?: string;
    modelProfiles?: ReadonlyArray<ModelProviderProfile>;
  };
  updateSettings: (patch: { activeModelProfileId: string }) => Promise<boolean>;
  refreshBootstrap: () => Promise<{ ok: boolean; models: ReadonlyArray<{ id: string }> } | void>;
  setSelectedModelId: (modelId: string) => void;
}

export interface SelectModelProfileOptions {
  activeProfileId?: string;
  lock?: { current: boolean };
  onSwitchingChange?: (profileId: string | null) => void;
}

const inFlightProfileSwitches = new WeakSet<object>();

/**
 * Atomically switches the active provider profile, refreshes bootstrap models,
 * and reconciles `selectedModelId` when the target profile's default model exists.
 * Guards against active-profile no-ops and concurrent duplicate invocations while
 * preserving current state on failure.
 */
export async function selectModelProfile(
  store: SelectModelProfileStore,
  target: Pick<ModelProviderProfile, 'id' | 'defaultModelId'>,
  options?: SelectModelProfileOptions,
): Promise<boolean> {
  const savedProfiles = store.settings?.modelProfiles ?? [];
  const currentActiveId =
    options?.activeProfileId ?? (store.settings?.activeModelProfileId || savedProfiles[0]?.id || '');
  const lockKey = store.updateSettings;
  if (!target.id || target.id === currentActiveId) return false;
  if (options?.lock?.current || inFlightProfileSwitches.has(lockKey)) return false;

  if (options?.lock) options.lock.current = true;
  inFlightProfileSwitches.add(lockKey);
  options?.onSwitchingChange?.(target.id);
  try {
    const saved = await store.updateSettings({
      activeModelProfileId: target.id,
    });
    if (!saved) return false;
    const result = await store.refreshBootstrap();
    const nextModelId = (target.defaultModelId ?? '').trim();
    if (
      nextModelId
      && result?.ok === true
      && result.models.some((item) => item.id === nextModelId)
    ) {
      store.setSelectedModelId(nextModelId);
    }
    return true;
  } catch {
    // Preserve current state; store layer handles error surfacing.
    return false;
  } finally {
    inFlightProfileSwitches.delete(lockKey);
    if (options?.lock) options.lock.current = false;
    options?.onSwitchingChange?.(null);
  }
}
