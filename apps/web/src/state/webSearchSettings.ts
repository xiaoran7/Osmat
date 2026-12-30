/**
 * Osmat Frontend Web Search Settings Helpers (`webSearchSettings.ts`).
 * Pure normalization, storage sanitization, provider configuration status, and patch builders.
 * Author: Tanner
 */
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  clampWebSearchMaxResults,
  isWebSearchProviderId,
  type PublicWebSearchSettings,
  type WebSearchProviderId,
} from '@osmat/protocol';

export interface WebSearchSettingsPatch {
  defaultProvider?: WebSearchProviderId;
  searxngUrl?: string;
  braveApiKey?: string;
  tavilyApiKey?: string;
  clearBraveApiKey?: boolean;
  clearTavilyApiKey?: boolean;
  maxResults?: number;
}

export const DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS: PublicWebSearchSettings = {
  defaultProvider: DEFAULT_WEB_SEARCH_SETTINGS.defaultProvider,
  searxngUrl: '',
  braveApiKey: '',
  tavilyApiKey: '',
  hasBraveApiKey: false,
  braveApiKeyMasked: '',
  hasTavilyApiKey: false,
  tavilyApiKeyMasked: '',
  maxResults: DEFAULT_WEB_SEARCH_SETTINGS.maxResults,
};

export function normalizePublicWebSearchSettings(
  raw: unknown,
  fallback?: Partial<PublicWebSearchSettings> | null,
): PublicWebSearchSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const base = fallback ?? DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS;
  const defaultProvider = isWebSearchProviderId(src.defaultProvider)
    ? src.defaultProvider
    : isWebSearchProviderId(base.defaultProvider)
      ? base.defaultProvider
      : DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS.defaultProvider;
  const searxngUrl = typeof src.searxngUrl === 'string'
    ? src.searxngUrl.trim()
    : typeof base.searxngUrl === 'string'
      ? base.searxngUrl.trim()
      : '';
  const hasBraveApiKey = typeof src.hasBraveApiKey === 'boolean'
    ? src.hasBraveApiKey
    : Boolean(base.hasBraveApiKey);
  const braveApiKeyMasked = typeof src.braveApiKeyMasked === 'string'
    ? src.braveApiKeyMasked
    : (base.braveApiKeyMasked ?? '');
  const hasTavilyApiKey = typeof src.hasTavilyApiKey === 'boolean'
    ? src.hasTavilyApiKey
    : Boolean(base.hasTavilyApiKey);
  const tavilyApiKeyMasked = typeof src.tavilyApiKeyMasked === 'string'
    ? src.tavilyApiKeyMasked
    : (base.tavilyApiKeyMasked ?? '');
  const maxResults = src.maxResults !== undefined
    ? clampWebSearchMaxResults(src.maxResults, base.maxResults ?? DEFAULT_WEB_SEARCH_SETTINGS.maxResults)
    : clampWebSearchMaxResults(base.maxResults, DEFAULT_WEB_SEARCH_SETTINGS.maxResults);
  return {
    defaultProvider,
    searxngUrl,
    braveApiKey: '',
    tavilyApiKey: '',
    hasBraveApiKey,
    braveApiKeyMasked: hasBraveApiKey ? braveApiKeyMasked : '',
    hasTavilyApiKey,
    tavilyApiKeyMasked: hasTavilyApiKey ? tavilyApiKeyMasked : '',
    maxResults,
  };
}

export function sanitizeWebSearchForStorage(raw?: PublicWebSearchSettings | null): PublicWebSearchSettings {
  const normalized = normalizePublicWebSearchSettings(raw);
  return {
    ...normalized,
    braveApiKey: '',
    tavilyApiKey: '',
  };
}

export function buildWebSearchServerPayload(
  patch?: WebSearchSettingsPatch,
  topClearBrave?: boolean,
  topClearTavily?: boolean,
): Record<string, unknown> | undefined {
  if (!patch && !topClearBrave && !topClearTavily) return undefined;
  const out: Record<string, unknown> = {};
  if (patch?.defaultProvider) out.defaultProvider = patch.defaultProvider;
  if (typeof patch?.searxngUrl === 'string') out.searxngUrl = patch.searxngUrl.trim();
  if (patch?.maxResults !== undefined) out.maxResults = clampWebSearchMaxResults(patch.maxResults);
  const clearBrave = Boolean(topClearBrave || patch?.clearBraveApiKey);
  const clearTavily = Boolean(topClearTavily || patch?.clearTavilyApiKey);
  if (clearBrave) out.clearBraveApiKey = true;
  else if (typeof patch?.braveApiKey === 'string' && patch.braveApiKey.trim()) out.braveApiKey = patch.braveApiKey.trim();
  if (clearTavily) out.clearTavilyApiKey = true;
  else if (typeof patch?.tavilyApiKey === 'string' && patch.tavilyApiKey.trim()) out.tavilyApiKey = patch.tavilyApiKey.trim();
  return out;
}

export function isSelectedWebSearchProviderUnconfigured(ws?: PublicWebSearchSettings | null): boolean {
  const cfg = normalizePublicWebSearchSettings(ws);
  if (cfg.defaultProvider === 'searxng') return !cfg.searxngUrl.trim();
  if (cfg.defaultProvider === 'brave') return !cfg.hasBraveApiKey;
  if (cfg.defaultProvider === 'tavily') return !cfg.hasTavilyApiKey;
  return false;
}

export function formatWebSearchProviderLabel(provider: WebSearchProviderId, isEn: boolean): string {
  switch (provider) {
    case 'searxng': return 'SearXNG';
    case 'brave': return 'Brave Search';
    case 'tavily': return 'Tavily';
    case 'duckduckgo': return 'DuckDuckGo';
    default: return isEn ? 'Auto' : '自动';
  }
}
