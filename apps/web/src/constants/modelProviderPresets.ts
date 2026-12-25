/**
 * Built-in Model Provider Preset Catalog (`modelProviderPresets.ts`).
 * Provides default base URLs, API key optionality, and localized hints for
 * common cloud and local OpenAI-compatible model providers.
 * Author: Tanner
 */

export type ModelProviderPresetId =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'deepseek'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'custom';

export interface ModelProviderPreset {
  id: ModelProviderPresetId;
  nameEn: string;
  nameZh: string;
  defaultBaseUrl: string;
  placeholderUrl: string;
  apiKeyOptional: boolean;
  hintEn: string;
  hintZh: string;
  vendorIconKey: string;
}

export const MODEL_PROVIDER_PRESETS: ReadonlyArray<ModelProviderPreset> = [
  {
    id: 'openai',
    nameEn: 'OpenAI',
    nameZh: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com',
    placeholderUrl: 'https://api.openai.com',
    apiKeyOptional: false,
    hintEn: 'Official OpenAI API (GPT / o-series). Requires an OpenAI API key.',
    hintZh: 'OpenAI 官方接口（GPT / o 系列），需要填写 API Key。',
    vendorIconKey: 'openai',
  },
  {
    id: 'anthropic',
    nameEn: 'Anthropic',
    nameZh: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    placeholderUrl: 'https://api.anthropic.com',
    apiKeyOptional: false,
    hintEn: 'Official Anthropic Claude API. Requires an Anthropic API key.',
    hintZh: 'Anthropic Claude 官方接口，需要填写 API Key。',
    vendorIconKey: 'anthropic',
  },
  {
    id: 'gemini',
    nameEn: 'Gemini',
    nameZh: 'Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyOptional: false,
    hintEn: 'Google Gemini OpenAI-compatible endpoint. Requires a Google AI Studio API key.',
    hintZh: 'Google Gemini OpenAI 兼容接口，需要填写 Google AI Studio API Key。',
    vendorIconKey: 'gemini',
  },
  {
    id: 'deepseek',
    nameEn: 'DeepSeek',
    nameZh: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com',
    placeholderUrl: 'https://api.deepseek.com',
    apiKeyOptional: false,
    hintEn: 'Official DeepSeek API (DeepSeek-V3 / R1). Requires a DeepSeek API key.',
    hintZh: 'DeepSeek 官方接口（DeepSeek-V3 / R1），需要填写 API Key。',
    vendorIconKey: 'deepseek',
  },
  {
    id: 'openrouter',
    nameEn: 'OpenRouter',
    nameZh: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    placeholderUrl: 'https://openrouter.ai/api/v1',
    apiKeyOptional: false,
    hintEn: 'Unified multi-provider gateway. Requires an OpenRouter API key.',
    hintZh: 'OpenRouter 多厂商聚合网关，需要填写 OpenRouter API Key。',
    vendorIconKey: 'openrouter',
  },
  {
    id: 'ollama',
    nameEn: 'Ollama',
    nameZh: 'Ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    placeholderUrl: 'http://127.0.0.1:11434',
    apiKeyOptional: true,
    hintEn: 'Local Ollama server on port 11434. API key is optional.',
    hintZh: '本地 Ollama 服务（默认端口 11434），API Key 可留空。',
    vendorIconKey: 'ollama',
  },
  {
    id: 'lmstudio',
    nameEn: 'LM Studio',
    nameZh: 'LM Studio',
    defaultBaseUrl: 'http://127.0.0.1:1234',
    placeholderUrl: 'http://127.0.0.1:1234',
    apiKeyOptional: true,
    hintEn: 'Local LM Studio OpenAI server on port 1234. API key is optional.',
    hintZh: '本地 LM Studio OpenAI 服务（默认端口 1234），API Key 可留空。',
    vendorIconKey: 'lmstudio',
  },
  {
    id: 'custom',
    nameEn: 'Custom',
    nameZh: '自定义兼容接口',
    defaultBaseUrl: '',
    placeholderUrl: 'https://your-gateway.example.com',
    apiKeyOptional: true,
    hintEn: 'Any OpenAI-compatible gateway, relay, or self-hosted endpoint.',
    hintZh: '任意 OpenAI 兼容网关、中转站或自建模型服务。',
    vendorIconKey: 'custom',
  },
];

const PRESET_MAP = new Map<ModelProviderPresetId, ModelProviderPreset>(
  MODEL_PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
);

const VALID_PRESET_IDS = new Set<string>(MODEL_PROVIDER_PRESETS.map((p) => p.id));

export function isModelProviderPresetId(value: unknown): value is ModelProviderPresetId {
  return typeof value === 'string' && VALID_PRESET_IDS.has(value);
}

export function getModelProviderPreset(id?: string): ModelProviderPreset {
  if (id && isModelProviderPresetId(id)) {
    return PRESET_MAP.get(id)!;
  }
  return PRESET_MAP.get('custom')!;
}

export function getPresetDisplayName(preset: ModelProviderPreset, isEn: boolean): string {
  return isEn ? preset.nameEn : preset.nameZh;
}

export function getPresetHint(preset: ModelProviderPreset, isEn: boolean): string {
  return isEn ? preset.hintEn : preset.hintZh;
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
