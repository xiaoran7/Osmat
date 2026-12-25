/**
 * Server-side Model Provider Profiles Normalization, Migration & Masking (`model-provider-profiles.ts`).
 * Keeps per-provider credentials isolated on disk, masks keys in public responses,
 * and seamlessly migrates legacy single-endpoint settings into an initial active profile.
 * Author: Tanner
 */

export interface StoredModelProviderProfile {
  id: string;
  name: string;
  presetId: string;
  baseUrl: string;
  apiKey: string;
  defaultModelId: string;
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
  defaultModelId: string;
  updatedAt?: string;
}

export interface ModelProviderProfilePatch {
  id: string;
  name?: string;
  presetId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  copyKeyFromProfileId?: string;
  defaultModelId?: string;
  updatedAt?: string;
}

const VALID_PRESETS = new Set([
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'openrouter',
  'ollama',
  'lmstudio',
  'custom',
]);

const MIGRATED_PROFILE_ID = 'profile_migrated_default';
const MAX_PROFILES = 32;
const EMBEDDED_URL_CREDS_RE = /^([a-z][a-z0-9+.-]*:\/\/)[^@\s/?#]+@/i;
const SCHEMELESS_USERINFO_RE = /^[^@\s/?#]+@/;

function cleanLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, '').trim() : '';
}

export function hasEmbeddedUrlCredentials(rawUrl: string | undefined): boolean {
  const trimmed = cleanLine(rawUrl);
  if (!trimmed) return false;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    return parsed.username !== '' || parsed.password !== '';
  } catch {
    // Fall through to regex check for malformed URLs
  }
  return EMBEDDED_URL_CREDS_RE.test(trimmed) || SCHEMELESS_USERINFO_RE.test(trimmed);
}

export function stripEmbeddedUrlCredentials(rawUrl: string | undefined): string {
  const trimmed = cleanLine(rawUrl);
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
  const trimmed = cleanLine(rawUrl);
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
  if (VALID_PRESETS.has(raw)) return raw;
  return inferServerPresetId(baseUrl);
}

export function inferServerPresetId(baseUrl: string): string {
  const trimmed = baseUrl.trim().toLowerCase();
  if (!trimmed) return 'custom';
  try {
    const parsed = new URL(/^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port;
    if (host === 'api.openai.com' || host.endsWith('.openai.com')) return 'openai';
    if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
    if (host === 'generativelanguage.googleapis.com') return 'gemini';
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return 'openrouter';
    if (port === '11434' || host.includes('ollama')) return 'ollama';
    if (port === '1234' || host.includes('lmstudio')) return 'lmstudio';
  } catch {
    // Ignore malformed URLs
  }
  return 'custom';
}

function defaultProfileName(presetId: string, baseUrl: string): string {
  const labels: Record<string, string> = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    gemini: 'Gemini',
    deepseek: 'DeepSeek',
    openrouter: 'OpenRouter',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
  };
  if (labels[presetId]) return labels[presetId]!;
  if (baseUrl.trim()) {
    try {
      const parsed = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`);
      if (parsed.host) return parsed.host;
    } catch {
      // Ignore malformed URL
    }
  }
  return 'Custom Provider';
}

function isMaskedPlaceholder(rawKey: string, savedMasked?: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) return false;
  if (savedMasked && trimmed === savedMasked.trim()) return true;
  return /^.{0,8}(?:\u2022{4,}|\*{4,}).{0,8}$/.test(trimmed);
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
      const rawBaseUrl = cleanLine(rec.baseUrl);
      const displayBase = stripEmbeddedUrlCredentials(rawBaseUrl);
      const presetId = normalizePresetId(rec.presetId, displayBase);
      const name = cleanLine(rec.name) || defaultProfileName(presetId, displayBase);
      const apiKey = extractValidProfileOrigin(rawBaseUrl) ? cleanLine(rec.apiKey) : '';
      const defaultModelId = cleanLine(rec.defaultModelId);
      const updatedAt = cleanLine(rec.updatedAt) || undefined;
      list.push({
        id,
        name,
        presetId,
        baseUrl: rawBaseUrl,
        apiKey,
        defaultModelId,
        ...(updatedAt ? { updatedAt } : {}),
      });
      if (list.length >= MAX_PROFILES) break;
    }
  }

  // Backward-compatible migration: preserve existing single-endpoint config as initial active profile
  const rawFallbackBaseUrl = cleanLine(fallback.upstreamBaseUrl);
  const displayFallbackBase = stripEmbeddedUrlCredentials(rawFallbackBaseUrl);
  const fallbackApiKey = extractValidProfileOrigin(rawFallbackBaseUrl) ? cleanLine(fallback.upstreamApiKey) : '';
  const fallbackDefaultModel = cleanLine(fallback.defaultModelId);
  if (list.length === 0 && (rawFallbackBaseUrl || fallbackApiKey || fallbackDefaultModel)) {
    const presetId = inferServerPresetId(displayFallbackBase);
    list.push({
      id: MIGRATED_PROFILE_ID,
      name: defaultProfileName(presetId, displayFallbackBase),
      presetId,
      baseUrl: rawFallbackBaseUrl,
      apiKey: fallbackApiKey,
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
    const rawBaseUrl = typeof item.baseUrl === 'string' ? cleanLine(item.baseUrl) : (prev?.baseUrl ?? '');
    const baseUrl = stripEmbeddedUrlCredentials(rawBaseUrl);
    const presetId = normalizePresetId(item.presetId ?? prev?.presetId, baseUrl);
    const name = cleanLine(item.name) || prev?.name || defaultProfileName(presetId, baseUrl);
    const defaultModelId =
      typeof item.defaultModelId === 'string' ? cleanLine(item.defaultModelId) : (prev?.defaultModelId ?? '');

    const rawIncomingKey = typeof item.apiKey === 'string' ? cleanLine(item.apiKey) : '';
    const prevKey = prev?.apiKey ?? '';
    const hasExplicitNewKey =
      rawIncomingKey.length > 0 && !isMaskedPlaceholder(rawIncomingKey, params.maskSecret(prevKey));

    const hasValidTargetOrigin = Boolean(extractValidProfileOrigin(rawBaseUrl));
    let apiKey = '';
    if (item.clearApiKey === true || !hasValidTargetOrigin) {
      apiKey = '';
    } else if (hasExplicitNewKey) {
      apiKey = rawIncomingKey;
    } else if (prevKey) {
      // Fail-closed origin binding: keep saved key only when both previous and target origins are valid and identical
      const sameOrigin = Boolean(prev && hasValidSameProfileOrigin(prev.baseUrl, baseUrl, params.extractOrigin));
      apiKey = sameOrigin ? prevKey : '';
    } else if (typeof item.copyKeyFromProfileId === 'string' && cleanLine(item.copyKeyFromProfileId)) {
      const source = existingById.get(cleanLine(item.copyKeyFromProfileId));
      const sourceKey = source?.apiKey ?? '';
      if (sourceKey && source) {
        const sameOrigin = hasValidSameProfileOrigin(source.baseUrl, baseUrl, params.extractOrigin);
        apiKey = sameOrigin ? sourceKey : '';
      }
    }

    next.push({
      id,
      name,
      presetId,
      baseUrl,
      apiKey,
      defaultModelId,
      updatedAt: cleanLine(item.updatedAt) || prev?.updatedAt || nowIso,
    });
    if (next.length >= MAX_PROFILES) break;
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
  const rawCleanBase = cleanLine(fallback.upstreamBaseUrl);
  return {
    modelProfiles,
    activeModelProfileId,
    upstreamBaseUrl: rawCleanBase,
    upstreamApiKey: extractValidProfileOrigin(rawCleanBase) ? cleanLine(fallback.upstreamApiKey) : '',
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
  const rawCleanBase = cleanLine(nextEndpoint.upstreamBaseUrl);
  const cleanBase = rawCleanBase;
  const cleanKey = extractValidProfileOrigin(rawCleanBase) ? cleanLine(nextEndpoint.upstreamApiKey) : '';
  const cleanModel = cleanLine(nextEndpoint.defaultModelId);
  list[targetIdx] = {
    ...target,
    baseUrl: cleanBase,
    apiKey: cleanKey,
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
  return profiles.map((p) => ({
    id: p.id,
    name: p.name,
    presetId: p.presetId,
    baseUrl: stripEmbeddedUrlCredentials(p.baseUrl),
    apiKey: '',
    hasApiKey: p.apiKey.trim().length > 0,
    apiKeyMasked: maskSecret(p.apiKey),
    defaultModelId: p.defaultModelId,
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
  }));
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
      parsed.push({
        id,
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        ...(typeof rec.presetId === 'string' ? { presetId: rec.presetId } : {}),
        ...(typeof rec.baseUrl === 'string' ? { baseUrl: rec.baseUrl } : {}),
        ...(typeof rec.apiKey === 'string' ? { apiKey: rec.apiKey } : {}),
        ...(rec.clearApiKey === true ? { clearApiKey: true } : {}),
        ...(typeof rec.copyKeyFromProfileId === 'string' && cleanLine(rec.copyKeyFromProfileId)
          ? { copyKeyFromProfileId: cleanLine(rec.copyKeyFromProfileId) }
          : {}),
        ...(typeof rec.defaultModelId === 'string' ? { defaultModelId: rec.defaultModelId } : {}),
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
  if (!profile || !profile.apiKey.trim()) return '';
  if (!extractValidProfileOrigin(profile.baseUrl) || !extractValidProfileOrigin(params.effectiveBase)) {
    return '';
  }
  if (!params.hasSameOrigin(params.effectiveBase, profile.baseUrl)) {
    return '';
  }
  return profile.apiKey;
}
