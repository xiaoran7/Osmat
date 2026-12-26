import type { ModelDescriptor, WireImageAttachment } from '@osmat/protocol';

/**
 * Isomorphic SSE frame payload recovery and Anthropic tool ID normalization helpers.
 * Zero `node:*` or DOM imports for identical phone-direct-api and cloud-hub execution.
 * @author Tanner
 */

const ANTHROPIC_TOOL_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const ANTHROPIC_TOOL_ID_BASE_MAX_LEN = 48;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isSseDoneSentinel(data: string): boolean {
  return data.length <= 16 && (data === '[DONE]' || data.trim() === '[DONE]');
}

/**
 * Parses an SSE frame's `data` payload as a JSON object, preserving valid
 * multi-line pretty-printed JSON. When joined parsing fails and `data`
 * contains `\n`, recovers coalesced per-line JSON objects and `[DONE]`
 * sentinels emitted by proxies that omit blank-line frame separators.
 */
export function forEachJsonSsePayload(
  data: string,
  onPayload: (payload: Record<string, unknown>) => void,
  onDone?: () => void,
): void {
  if (isSseDoneSentinel(data)) {
    onDone?.();
    return;
  }
  try {
    const parsed = asPlainObject(JSON.parse(data));
    if (parsed) onPayload(parsed);
    return;
  } catch {
    if (data.indexOf('\n') === -1) return;
  }
  for (const rawLine of data.split('\n')) {
    const item = rawLine.trim();
    if (!item) continue;
    if (isSseDoneSentinel(item)) {
      onDone?.();
      continue;
    }
    try {
      const parsed = asPlainObject(JSON.parse(item));
      if (parsed) onPayload(parsed);
    } catch {
      // Ignore malformed non-JSON fragments in coalesced frames.
    }
  }
}

/**
 * Builds a per-request deterministic Anthropic tool ID normalizer.
 * Valid `^[a-zA-Z0-9_-]+$` IDs are preserved verbatim; invalid cross-provider
 * IDs (e.g. `functions.read_file:0`) are mapped consistently across `tool_use`
 * and `tool_result` without colliding with each other or existing valid IDs.
 */
export function createAnthropicToolIdNormalizer(
  existingIds: Iterable<string>,
): (rawId: string) => string {
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  for (const raw of existingIds) {
    if (ANTHROPIC_TOOL_ID_REGEX.test(raw)) {
      mapped.set(raw, raw);
      used.add(raw);
    }
  }
  return (rawId: string): string => {
    const existing = mapped.get(rawId);
    if (existing !== undefined) return existing;
    if (ANTHROPIC_TOOL_ID_REGEX.test(rawId)) {
      mapped.set(rawId, rawId);
      used.add(rawId);
      return rawId;
    }
    const cleaned = rawId
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, ANTHROPIC_TOOL_ID_BASE_MAX_LEN);
    const base = cleaned.length > 0 ? cleaned : 'tool';
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    mapped.set(rawId, candidate);
    used.add(candidate);
    return candidate;
  };
}

export function isOpenAiCompatEndpointBase(endpointBase: string): boolean {
  return /\/openai(?:\/|$)/i.test(endpointBase.trim());
}

export function isAnthropicEndpointBase(endpointBase: string): boolean {
  const clean = endpointBase.trim().toLowerCase().replace(/\/+$/, '');
  if (!clean || isOpenAiCompatEndpointBase(clean)) return false;
  try {
    return new URL(clean).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return clean.includes('api.anthropic.com');
  }
}

export function isGeminiEndpointBase(endpointBase: string): boolean {
  const clean = endpointBase.trim().toLowerCase().replace(/\/+$/, '');
  if (isOpenAiCompatEndpointBase(clean)) return false;
  return clean.includes('generativelanguage.googleapis.com') || clean.endsWith('/v1beta');
}

/** Takes the URL as configured: native Gemini uses `/v1beta/models`, bare `/openai` serves `/models`, `/openai/v1` keeps its version. */
export function resolveModelListUrl(endpointBase: string): string {
  const base = endpointBase
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/v1beta\/models$/i, '/v1beta')
    .replace(/\/v1\/(?:models|chat\/completions|responses|messages)$/i, '/v1');
  if (isGeminiEndpointBase(base)) {
    return `${base.replace(/\/(?:v1beta|v1)$/i, '')}/v1beta/models`;
  }
  return /[^/]\/openai$/i.test(base) ? `${base}/models` : `${base.replace(/\/v1$/i, '')}/v1/models`;
}

export function supportsOpenAiReasoningContentField(
  modelId: string,
  endpointBase: string,
  defaultEndpointBase: string,
): boolean {
  if (isOpenAiCompatEndpointBase(endpointBase)) return false;
  if (/(?:^|\/)gemini-/i.test(modelId)) return false;
  try {
    const host = new URL(endpointBase.trim() || defaultEndpointBase).hostname.toLowerCase();
    if (
      host === 'api.openai.com' ||
      host === 'generativelanguage.googleapis.com' ||
      host.endsWith('.openai.azure.com')
    ) {
      return false;
    }
  } catch {
    // Non-URL base string: fall through to allow Magpie / OpenAI-compatible gateways.
  }
  return true;
}

export function requiresOpenAiReasoningContentOnToolTurn(
  modelId: string,
  endpointBase: string,
  defaultEndpointBase: string,
): boolean {
  if (/(?:^|\/)deepseek-(?:reasoner|r1)(?:$|[-._])/i.test(modelId.trim())) return true;
  try {
    const host = new URL(endpointBase.trim() || defaultEndpointBase).hostname.toLowerCase();
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  } catch {
    return false;
  }
}

export function isOpenAiReasoningModel(modelId: string): boolean {
  const slash = modelId.lastIndexOf('/');
  const bare = slash >= 0 ? modelId.slice(slash + 1) : modelId;
  return /^(o1|o3|o4|gpt-5)/i.test(bare.trim());
}

export function supportsAnthropicExtendedThinking(modelId: string): boolean {
  return /claude-(?:3[.-]7|[45]|opus-[45]|sonnet-[45]|haiku-[45])/i.test(modelId);
}

export const WIRE_IMAGE_OMITTED_PLACEHOLDER = '[Image omitted: model does not support image input]';

/**
 * Returns `false` only when the model explicitly declares text-only input modalities
 * (`!modalitiesUnknown && !modalities.input.includes('image')`).
 */
export function modelSupportsImageInput(
  model: Pick<ModelDescriptor, 'modalities' | 'modalitiesUnknown'>,
): boolean {
  if (model.modalitiesUnknown) return true;
  return model.modalities.input.includes('image');
}

export function resolveWireUserText(
  content: string,
  hasImages: boolean,
  allowImages: boolean,
): string {
  return !allowImages && hasImages && content.trim().length === 0
    ? WIRE_IMAGE_OMITTED_PLACEHOLDER
    : content;
}

export function toAnthropicImageBlocks(images?: WireImageAttachment[]): Array<Record<string, unknown>> {
  if (!images || images.length === 0) return [];
  return images.map((img) => ({
    type: 'image',
    source: { type: 'base64', media_type: img.mediaType, data: img.dataBase64 },
  }));
}

export function isWhitespaceOnlyAnthropicTextBlock(block: Record<string, unknown>): boolean {
  return block.type === 'text' && (typeof block.text !== 'string' || block.text.trim().length === 0);
}

/**
 * Merges consecutive Anthropic assistant blocks, hoisting `thinking` and
 * `redacted_thinking` blocks ahead of `text` / `tool_use` blocks while
 * preserving relative order inside each group.
 */
export function mergeAnthropicAssistantBlocks(
  existing: ReadonlyArray<Record<string, unknown>>,
  incoming: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const thinking: Array<Record<string, unknown>> = [];
  const rest: Array<Record<string, unknown>> = [];
  for (const block of existing) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking.push(block);
    else rest.push(block);
  }
  for (const block of incoming) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking.push(block);
    else rest.push(block);
  }
  return [...thinking, ...rest];
}

/**
 * Walks backward over Anthropic user content blocks, skipping whitespace-only
 * `text` blocks, and attaches `cache_control: { type: 'ephemeral' }` to the
 * last eligible block only. Returns `true` when a breakpoint was attached.
 */
export function attachAnthropicUserCacheBreakpoint(blocks: Array<Record<string, unknown>>): boolean {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (isWhitespaceOnlyAnthropicTextBlock(block)) continue;
    block.cache_control = { type: 'ephemeral' };
    return true;
  }
  return false;
}
