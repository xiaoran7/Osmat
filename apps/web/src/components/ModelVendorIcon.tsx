/**
 * Real AI Model & Provider SVG Vendor Icons (`ModelVendorIcon.tsx`).
 * - Vendor SVG marks sourced from upstream Magpie (`yetone/magpie` / `@lobehub/icons`, MIT)
 *   bundled locally under `public/icons/models/*.svg` (zero external network fetches).
 * - Multi-color brand SVGs (`*-color.svg`) render via `<img>`; monochrome SVGs render via
 *   CSS `mask-image` tinted by `currentColor` so they adapt automatically across Light & Dark themes.
 * - Matches model family first (strip relay prefix like `openrouter/anthropic/claude-opus-4-6`),
 *   then full model ID / display name, then provider fallback.
 * Author: Tanner
 */
import type { CSSProperties } from 'react';
import { publicAssetUrl } from '../lib/platformGateway';
import { IconSpark } from './Icons';

export interface ResolvedModelIcon {
  icon: string;
  color: boolean;
}

interface IconRegexRule {
  pattern: RegExp;
  icon: string;
  color: boolean;
}

const MODEL_FAMILY_RULES: ReadonlyArray<IconRegexRule> = [
  // Anthropic / Claude
  { pattern: /(?:^|[\s/:_-])claude\b|^claude|anthropic/i, icon: 'claude-color', color: true },
  // OpenAI Codex (distinct badge) -> OpenAI GPT / o-series / ChatGPT
  { pattern: /(?:^|[\s/:_-])codex\b|\bcodex[-_]/i, icon: 'codex-color', color: true },
  { pattern: /(?:^|[\s/:_-])(gpt(?:\d|\b)|chatgpt|o[134](?:[-_.]|\b)|text-embedding|whisper|dall-e|sora)/i, icon: 'openai', color: false },
  // Google Gemini / Gemma / Antigravity
  { pattern: /antigravity/i, icon: 'antigravity-color', color: true },
  { pattern: /(?:^|[\s/:_-])gemma\b|^gemma/i, icon: 'gemma-color', color: true },
  { pattern: /(?:^|[\s/:_-])gemini\b|^gemini/i, icon: 'gemini-color', color: true },
  // DeepSeek
  { pattern: /deepseek/i, icon: 'deepseek-color', color: true },
  // Alibaba Qwen / QwQ / QVQ
  { pattern: /(?:^|[\s/:_-])(qwen|qwq|qvq|tongyi|wanx|wan\d)/i, icon: 'qwen-color', color: true },
  // Zhipu / GLM / ChatGLM / Z.ai
  { pattern: /(?:^|[\s/:_-])(chatglm|glm[-_.]?\d|glm\b|cogview|cogvideo|codegeex)/i, icon: 'zhipu-color', color: true },
  { pattern: /(?:^|[\s/:_-])z\.ai\b|\bzai\b/i, icon: 'zai', color: false },
  // Moonshot / Kimi
  { pattern: /(?:^|[\s/:_-])kimi\b|^kimi/i, icon: 'kimi', color: false },
  { pattern: /moonshot/i, icon: 'moonshot', color: false },
  // xAI / Grok
  { pattern: /(?:^|[\s/:_-])grok\b|^grok/i, icon: 'grok', color: false },
  { pattern: /(?:^|[\s/:_-])xai\b|^x-ai\b/i, icon: 'xai', color: false },
  // Mistral family
  { pattern: /(?:^|[\s/:_-])(mistral|mixtral|codestral|devstral|magistral|pixtral|ministral|mathstral)\b/i, icon: 'mistral-color', color: true },
  // MiniMax
  { pattern: /minimax|(?:^|[\s/:_-])abab\d/i, icon: 'minimax-color', color: true },
  // ByteDance / Doubao / Seed
  { pattern: /doubao|(?:^|[\s/:_-])seed[-_.]?(?:1|2|coder|thinking|oss)/i, icon: 'doubao-color', color: true },
  // StepFun
  { pattern: /stepfun|(?:^|[\s/:_-])step[-_.]?\d/i, icon: 'stepfun-color', color: true },
  // Meta / Llama
  { pattern: /(?:^|[\s/:_-])(llama|meta-llama|codellama)\b/i, icon: 'meta-color', color: true },
  // Tencent Hunyuan
  { pattern: /hunyuan/i, icon: 'hunyuan-color', color: true },
  // Xiaomi MiMo
  { pattern: /mimo|xiaomi/i, icon: 'xiaomimimo', color: false },
  // 01.AI / Yi
  { pattern: /(?:^|[\s/:_-])yi[-_.]?(?:\d|large|medium|vision|spark|lightning)/i, icon: 'yi', color: false },
  // Cohere / Command
  { pattern: /cohere|(?:^|[\s/:_-])command[-_.]?(?:r|a|light)/i, icon: 'cohere-color', color: true },
  // Perplexity / Sonar
  { pattern: /perplexity|(?:^|[\s/:_-])sonar\b/i, icon: 'perplexity-color', color: true },
  // NVIDIA / Nemotron
  { pattern: /nvidia|nemotron/i, icon: 'nvidia-color', color: true },
  // Amazon Nova
  { pattern: /(?:^|[\s/:_-])nova[-_.]?(?:pro|lite|micro|premier|sonic|canvas)/i, icon: 'nova-color', color: true },
  // Microsoft / Phi
  { pattern: /(?:^|[\s/:_-])phi[-_.]?[234]\b/i, icon: 'microsoft-color', color: true },
  // Baidu ERNIE / Wenxin
  { pattern: /ernie|wenxin/i, icon: 'wenxin-color', color: true },
  // iFlyTek Spark
  { pattern: /(?:^|[\s/:_-])spark[-_.]?(?:lite|pro|max|ultra|4)/i, icon: 'spark-color', color: true },
  // Baichuan
  { pattern: /baichuan/i, icon: 'baichuan-color', color: true },
  // InternLM
  { pattern: /internlm|internvl/i, icon: 'internlm-color', color: true },
  // Google PaLM / Imagen / Veo
  { pattern: /(?:^|[\s/:_-])(palm|imagen|veo|learnlm)\b/i, icon: 'google-color', color: true },
];

const PROVIDER_FALLBACK_RULES: ReadonlyArray<IconRegexRule> = [
  { pattern: /anthropic|claude/i, icon: 'claude-color', color: true },
  { pattern: /openai|chatgpt/i, icon: 'openai', color: false },
  { pattern: /google|gemini/i, icon: 'google-color', color: true },
  { pattern: /vertex/i, icon: 'vertexai-color', color: true },
  { pattern: /deepseek/i, icon: 'deepseek-color', color: true },
  { pattern: /alibaba|dashscope|bailian|qwen/i, icon: 'bailian-color', color: true },
  { pattern: /zhipu|bigmodel|\bglm\b/i, icon: 'zhipu-color', color: true },
  { pattern: /moonshot|\bkimi\b/i, icon: 'kimi', color: false },
  { pattern: /\bxai\b|x-ai|\bgrok\b/i, icon: 'xai', color: false },
  { pattern: /mistral/i, icon: 'mistral-color', color: true },
  { pattern: /minimax/i, icon: 'minimax-color', color: true },
  { pattern: /volcengine|volces|\bark\b|bytedance|doubao/i, icon: 'volcengine-color', color: true },
  { pattern: /stepfun/i, icon: 'stepfun-color', color: true },
  { pattern: /\bollama\b/i, icon: 'ollama', color: false },
  { pattern: /\bmeta\b|\bllama\b/i, icon: 'meta-color', color: true },
  { pattern: /tencent|hunyuan/i, icon: 'hunyuan-color', color: true },
  { pattern: /siliconflow|siliconcloud/i, icon: 'siliconcloud-color', color: true },
  { pattern: /copilot|github/i, icon: 'githubcopilot', color: false },
  { pattern: /bedrock|\baws\b|amazon/i, icon: 'bedrock-color', color: true },
  { pattern: /azure/i, icon: 'azureai-color', color: true },
  { pattern: /microsoft/i, icon: 'microsoft-color', color: true },
  { pattern: /openrouter/i, icon: 'openrouter', color: false },
  { pattern: /\bgroq\b/i, icon: 'groq', color: false },
  { pattern: /cloudflare|workersai/i, icon: 'cloudflare-color', color: true },
  { pattern: /huggingface|\bhf\b/i, icon: 'huggingface-color', color: true },
  { pattern: /nvidia/i, icon: 'nvidia-color', color: true },
  { pattern: /perplexity/i, icon: 'perplexity-color', color: true },
  { pattern: /cohere/i, icon: 'cohere-color', color: true },
];

function matchRules(input: string, rules: ReadonlyArray<IconRegexRule>): ResolvedModelIcon | null {
  const clean = input.trim();
  if (!clean) return null;
  for (const rule of rules) {
    if (rule.pattern.test(clean)) {
      return { icon: rule.icon, color: rule.color };
    }
  }
  return null;
}

/**
 * Resolves a bundled Magpie vendor SVG icon from model ID, display name, and provider.
 * Checks leaf model slug first so relay IDs (`openrouter/anthropic/claude-opus-4-6`) show
 * the actual model maker's icon instead of the relay gateway's icon.
 */
export function resolveModelVendorIcon(
  modelId?: string,
  provider?: string,
  displayName?: string,
): ResolvedModelIcon | null {
  const rawId = (modelId ?? '').trim();
  if (rawId) {
    const leaf = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
    const byLeaf = matchRules(leaf, MODEL_FAMILY_RULES);
    if (byLeaf) return byLeaf;
    const byFull = matchRules(rawId, MODEL_FAMILY_RULES);
    if (byFull) return byFull;
  }

  if (displayName) {
    const byDisplay = matchRules(displayName, MODEL_FAMILY_RULES);
    if (byDisplay) return byDisplay;
  }

  if (provider) {
    const byProvider = matchRules(provider, PROVIDER_FALLBACK_RULES);
    if (byProvider) return byProvider;
  }

  if (rawId) {
    const byIdProvider = matchRules(rawId, PROVIDER_FALLBACK_RULES);
    if (byIdProvider) return byIdProvider;
  }

  return null;
}

export function ModelVendorIcon({
  modelId,
  provider,
  displayName,
  size = 15,
  className,
}: {
  modelId?: string;
  provider?: string;
  displayName?: string;
  size?: number;
  className?: string;
}) {
  const resolved = resolveModelVendorIcon(modelId, provider, displayName);
  if (!resolved) {
    return <IconSpark size={Math.max(12, size - 1)} className={className ? `optical-icon ${className}` : 'optical-icon'} />;
  }

  const src = publicAssetUrl(`icons/models/${resolved.icon}.svg`);

  if (resolved.color) {
    return (
      <img
        src={src}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
        data-model-icon={resolved.icon}
        className={className ? `model-vendor-icon is-color ${className}` : 'model-vendor-icon is-color'}
        style={{ width: size, height: size }}
      />
    );
  }

  const maskStyle: CSSProperties = {
    width: size,
    height: size,
    WebkitMaskImage: `url("${src}")`,
    maskImage: `url("${src}")`,
  };

  return (
    <span
      aria-hidden="true"
      data-model-icon={resolved.icon}
      className={className ? `model-vendor-icon is-mono ${className}` : 'model-vendor-icon is-mono'}
      style={maskStyle}
    />
  );
}
