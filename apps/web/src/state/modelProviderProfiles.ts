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
const EMBEDDED_URL_CREDS_RE = /^([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/i;
const SCHEMELESS_USERINFO_RE = /^[^@\s/]+@/;

export function hasEmbeddedUrlCredentials(rawUrl: string | undefined): boolean {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.replace(/[\r\n]+/g, '').trim() : '';
  if (!trimmed) return false;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.username !== '' || parsed.password !== '') return true;
  } catch {
    // Fall through to regex check for malformed URLs
  }
  return EMBEDDED_URL_CREDS_RE.test(trimmed) || SCHEMELESS_USERINFO_RE.test(trimmed);
}

export function stripEmbeddedUrlCredentials(rawUrl: string | undefined): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.replace(/[\r\n]+/g, '').trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username === '' && parsed.password === '') return trimmed;
    parsed.username = '';
    parsed.password = '';
    const stripped = parsed.toString();
    return !trimmed.endsWith('/') && stripped.endsWith('/') ? stripped.slice(0, -1) : stripped;
  } catch {
    if (EMBEDDED_URL_CREDS_RE.test(trimmed)) return trimmed.replace(EMBEDDED_URL_CREDS_RE, '$1');
    if (SCHEMELESS_USERINFO_RE.test(trimmed)) return trimmed.replace(SCHEMELESS_USERINFO_RE, '');
    return trimmed;
  }
}

export function extractValidProfileOrigin(rawUrl: string | undefined): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.replace(/[\r\n]+/g, '').trim() : '';
  if (!trimmed || hasEmbeddedUrlCredentials(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') return '';
    const origin = parsed.origin.toLowerCase();
    return origin && origin !== 'null' ? origin : '';
  } catch {
    return '';
  }
}

export function hasSameProfileOrigin(urlA: string | undefined, urlB: string | undefined): boolean {
  const a = extractValidProfileOrigin(urlA);
  const b = extractValidProfileOrigin(urlB);
  return Boolean(a && b && a === b);
}

export type ProfileSaveOriginIssue =
  | 'embedded_url_credentials'
  | 'missing_origin_for_key'
  | 'origin_changed_key_not_reused'
  | null;

export function checkProfileSaveOriginBinding(params: {
  baseUrl: string;
  previousBaseUrl?: string;
  hasExplicitNewKey: boolean;
  hasStoredKey: boolean;
  clearStoredKey: boolean;
}): ProfileSaveOriginIssue {
  if (hasEmbeddedUrlCredentials(params.baseUrl)) {
    return 'embedded_url_credentials';
  }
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

export function buildDeleteProfileConfirmMessage(params: {
  profile: Pick<ModelProviderProfile, 'id' | 'name'>;
  isActive: boolean;
  nextActiveProfile: Pick<ModelProviderProfile, 'name'> | null;
  isEn: boolean;
}): string {
  const { profile, isActive, nextActiveProfile, isEn } = params;
  if (isEn) {
    const base = `Delete profile "${profile.name}"? Its saved API key will also be permanently deleted.`;
    if (!isActive) return base;
    if (nextActiveProfile) {
      return `${base} Active profile will switch to "${nextActiveProfile.name}".`;
    }
    return `${base} No active profile will remain until you configure a new endpoint.`;
  }
  const base = `删除配置"${profile.name}"？已存密钥将一并删除且无法恢复。`;
  if (!isActive) return base;
  if (nextActiveProfile) {
    return `${base}删除当前配置后将自动切换至"${nextActiveProfile.name}"。`;
  }
  return `${base}删除后将无可用配置，需重新填写模型接口。`;
}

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
    const rawBaseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : '';
    const baseUrl = stripEmbeddedUrlCredentials(rawBaseUrl);
    const hasValidOrigin = Boolean(extractValidProfileOrigin(rawBaseUrl));
    const presetId = getModelProviderPreset(
      typeof rec.presetId === 'string' && rec.presetId.trim() ? rec.presetId : inferPresetIdFromBaseUrl(baseUrl),
    ).id;
    const name = (typeof rec.name === 'string' ? rec.name.trim() : '') || defaultNameForProfile(presetId, baseUrl);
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
  const rawFallbackBaseUrl = params.fallback.upstreamBaseUrl.trim();
  const fallbackBaseUrl = stripEmbeddedUrlCredentials(rawFallbackBaseUrl);
  const fallbackHasValidOrigin = Boolean(extractValidProfileOrigin(rawFallbackBaseUrl));
  const fallbackApiKey = fallbackHasValidOrigin ? params.fallback.upstreamApiKey : '';
  const fallbackHasApiKey =
    fallbackHasValidOrigin && (params.fallback.hasUpstreamApiKey || fallbackApiKey.trim().length > 0);
  const fallbackDefaultModel = params.fallback.defaultModelId.trim();
  const hasFallbackConfig = Boolean(fallbackBaseUrl || fallbackHasApiKey || fallbackDefaultModel);
  if (list.length === 0 && hasFallbackConfig) {
    const presetId = inferPresetIdFromBaseUrl(fallbackBaseUrl);
    list.push({
      id: MIGRATED_PROFILE_ID,
      name: defaultNameForProfile(presetId, fallbackBaseUrl),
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
  return profiles.map((p) => ({
    ...p,
    baseUrl: stripEmbeddedUrlCredentials(p.baseUrl),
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
        const rawBaseUrl = item.baseUrl.trim();
        const baseUrl = stripEmbeddedUrlCredentials(rawBaseUrl);
        const hasValidTarget = Boolean(extractValidProfileOrigin(rawBaseUrl));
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
        return {
          id: item.id,
          name: item.name.trim() || prev?.name || 'Provider',
          presetId: item.presetId,
          baseUrl,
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
  const rawCleanBase = params.fallback.upstreamBaseUrl.trim();
  const cleanBase = stripEmbeddedUrlCredentials(rawCleanBase);
  const hasValidOrigin = Boolean(extractValidProfileOrigin(rawCleanBase));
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
  const rawNextBase = typeof patch.upstreamBaseUrl === 'string' ? patch.upstreamBaseUrl.trim() : current.upstreamBaseUrl;
  const nextBase = stripEmbeddedUrlCredentials(rawNextBase);
  const nextModel = typeof patch.defaultModelId === 'string' ? patch.defaultModelId.trim() : current.defaultModelId;
  const hasValidTarget = Boolean(extractValidProfileOrigin(rawNextBase));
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
