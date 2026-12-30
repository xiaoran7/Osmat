/**
 * Shared Model Provider Profile Constants, Origin Validation & Preset Inference (`model-provider-profile.ts`).
 * Zero-dependency pure helpers shared across `@osmat/server` and `@osmat/web` to keep
 * credential origin binding, preset inference, profile limits, and fallback naming in lockstep.
 * Author: Tanner
 */

export const MODEL_PROVIDER_PRESET_IDS = [
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'openrouter',
  'ollama',
  'lmstudio',
  'custom',
] as const;

export type ModelProviderPresetId = (typeof MODEL_PROVIDER_PRESET_IDS)[number];

const VALID_PRESET_IDS: ReadonlySet<string> = new Set(MODEL_PROVIDER_PRESET_IDS);

export function isModelProviderPresetId(value: unknown): value is ModelProviderPresetId {
  return typeof value === 'string' && VALID_PRESET_IDS.has(value);
}

export const MIGRATED_PROFILE_ID = 'profile_migrated_default';
export const MIGRATED_API_KEY_ID = 'key_migrated_default';
export const MAX_MODEL_PROFILES = 32;
export const MAX_PROVIDER_API_KEYS = 32;

export interface StoredProviderApiKeyEntry {
  id: string;
  label: string;
  key: string;
  enabled: boolean;
}

export interface PublicProviderApiKeyEntry {
  id: string;
  label: string;
  enabled: boolean;
  hasKey: boolean;
  apiKeyMasked: string;
}

export interface ProviderApiKeyEntryPatch {
  id: string;
  label?: string;
  key?: string;
  enabled?: boolean;
  clearKey?: boolean;
}

export const MODEL_PROVIDER_PRESET_LABELS: Readonly<
  Record<Exclude<ModelProviderPresetId, 'custom'>, string>
> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
};

/**
 * Extracts a normalized lowercase `http:` / `https:` origin for fail-closed credential binding.
 * Returns `''` when the input is empty, malformed, non-HTTP(S), or lacks a valid origin/hostname.
 */
export function extractValidProfileOrigin(rawUrl: string | undefined): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.replace(/[\r\n]+/g, '').trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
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

export function inferPresetIdFromBaseUrl(rawUrl: string): ModelProviderPresetId {
  const trimmed = rawUrl.trim().toLowerCase();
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
    // Fallback to custom for malformed or partial URLs
  }
  return 'custom';
}

export function defaultModelProviderProfileName(
  presetId: string,
  baseUrl: string,
  customFallback = 'Custom Provider',
): string {
  if (isModelProviderPresetId(presetId) && presetId !== 'custom') {
    return MODEL_PROVIDER_PRESET_LABELS[presetId];
  }
  const trimmedBase = baseUrl.trim();
  if (trimmedBase) {
    try {
      const parsed = new URL(/^https?:\/\//.test(trimmedBase) ? trimmedBase : `https://${trimmedBase}`);
      if (parsed.host) return parsed.host;
    } catch {
      // Ignore malformed URL
    }
  }
  return customFallback;
}
