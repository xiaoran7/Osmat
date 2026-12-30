import type {
  ModelDescriptor,
  ReasoningEffort,
  WireImageAttachment,
  WireProtocol,
  WireThinkingBlock,
  WireTurnResult,
} from '@osmat/protocol';
import { redactSecretsInErrorText } from './http-resilience.js';
import type { ProtocolParseOutcome } from './wire-sse-parsers.js';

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

export function guardUsageCount(
  next: unknown,
  prev: number,
  preservePositive: boolean,
  reported: boolean | undefined,
): number | undefined {
  if (typeof next !== 'number') return undefined;
  if (preservePositive && next <= 0 && (prev > 0 || Boolean(reported))) return undefined;
  return next;
}

export function createResponseTextCollector(emit: (text: string) => void) {
  const byId = new Map<string, string>();
  const byIndex = new Map<number, string>();
  let anonymous = '';
  const append = (id: unknown, index: unknown, text: string, final: boolean) => {
    const key = typeof id === 'string' && id ? id : undefined;
    const position = typeof index === 'number' ? index : undefined;
    if (!final && !key && position === undefined) {
      anonymous += text;
      if (text) emit(text);
      return;
    }
    const tracked = (key ? byId.get(key) : undefined) ?? (position !== undefined ? byIndex.get(position) : undefined);
    let previous = tracked ?? '';
    if (final && tracked === undefined && anonymous.length > 0 && text.startsWith(anonymous)) {
      previous = anonymous;
      if (key || position !== undefined) anonymous = '';
    }
    if (final && !text.startsWith(previous)) return;
    const delta = final ? text.slice(previous.length) : text;
    const next = final ? text : previous + delta;
    if (key) byId.set(key, next);
    if (position !== undefined) byIndex.set(position, next);
    if (final && !key && position === undefined) anonymous = next;
    if (delta) emit(delta);
  };
  return {
    delta(payload: Record<string, unknown>) {
      if (typeof payload.delta === 'string') append(payload.item_id, payload.output_index, payload.delta, false);
    },
    complete(item: Record<string, unknown>, index: unknown) {
      if (!Array.isArray(item.content)) return;
      const text = item.content.map(raw => {
        const part = asPlainObject(raw);
        if (part?.type === 'refusal' && typeof part.refusal === 'string') return part.refusal;
        return (part?.type === 'output_text' || part?.type === 'text' || part?.type === 'refusal') &&
          typeof part.text === 'string' ? part.text : '';
      }).join('');
      append(item.id, index, text, true);
    },
  };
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

const CREDENTIAL_HEADER_KEY_RE =
  /(?:authorization|api[-_]?key|token|secret|cookie|password|passwd|auth|credential)/i;

export function hasVersionedEndpointBase(endpointBase: string): boolean {
  return /[^/]\/v\d+$/i.test(endpointBase);
}

export function normalizeWireEndpointBase(endpointBase: string, fallback = ''): string {
  const normalized = endpointBase
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/v1beta\/models$/i, '/v1beta')
    .replace(/([^/]\/v\d+)\/(?:models|chat\/completions|responses|messages)$/i, '$1')
    .replace(/\/openai\/(?:models|chat\/completions)$/i, '/openai')
    .replace(/\/+$/, '');
  return normalized || fallback;
}

export function isGeminiEndpointBase(endpointBase: string): boolean {
  const clean = normalizeWireEndpointBase(endpointBase).toLowerCase();
  if (isOpenAiCompatEndpointBase(clean)) return false;
  return clean.includes('generativelanguage.googleapis.com') || clean.endsWith('/v1beta');
}

/** Takes the URL as configured: native Gemini uses `/v1beta/models`, bare `/openai` or `/v<N>` serves `/models`. */
export function resolveModelListUrl(endpointBase: string): string {
  const base = normalizeWireEndpointBase(endpointBase);
  if (isGeminiEndpointBase(base)) {
    return `${base.replace(/\/(?:v1beta|v1)$/i, '')}/v1beta/models`;
  }
  return /[^/]\/openai$/i.test(base) || hasVersionedEndpointBase(base)
    ? `${base}/models`
    : `${base}/v1/models`;
}

export function collectWireSecretsToRedact(
  apiKey?: string,
  extraHeaders?: Record<string, string>,
): string[] {
  const secrets: string[] = [];
  if (apiKey?.trim()) secrets.push(apiKey.trim());
  if (extraHeaders) {
    for (const [key, rawVal] of Object.entries(extraHeaders)) {
      if (!rawVal || !CREDENTIAL_HEADER_KEY_RE.test(key)) continue;
      const trimmed = rawVal.trim();
      if (!trimmed) continue;
      secrets.push(trimmed);
      const schemeMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
      if (schemeMatch?.[1]) secrets.push(schemeMatch[1].trim());
    }
  }
  return secrets;
}

export function extractHttpErrorDetail(
  rawText: string,
  statusText: string,
  secretsToRedact?: ReadonlyArray<string | null | undefined>,
): string {
  const trimmed = rawText.trim();
  if (!trimmed) return redactSecretsInErrorText(statusText || 'Upstream request failed', secretsToRedact);
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | string | undefined;
    if (typeof errObj === 'string' && errObj) return redactSecretsInErrorText(errObj, secretsToRedact);
    if (errObj && typeof errObj === 'object' && !Array.isArray(errObj)) {
      const formatted = formatStructuredWireError(errObj);
      if (formatted) return redactSecretsInErrorText(formatted, secretsToRedact);
    }
    if (typeof parsed.message === 'string' && parsed.message) {
      return redactSecretsInErrorText(formatStructuredWireError(parsed), secretsToRedact);
    }
  } catch {
    // Use plain text slice below
  }
  return redactSecretsInErrorText(trimmed, secretsToRedact).slice(0, 400);
}

export function buildWireErrorTurnResult(params: {
  protocol: WireProtocol;
  resolvedModel: string;
  resolvedProvider: string;
  errorMessage: string;
  ttftMs?: number;
  partialOutcome?: ProtocolParseOutcome;
  streamInterrupted?: boolean;
}): WireTurnResult {
  const partial = params.partialOutcome;
  return {
    ok: false,
    protocolUsed: params.protocol,
    stopReason: 'error',
    text: partial?.text ?? '',
    thinking: partial?.thinking ?? '',
    ...(partial?.thinkingSignature ? { thinkingSignature: partial.thinkingSignature } : {}),
    ...(partial?.redactedThinking ? { redactedThinking: partial.redactedThinking } : {}),
    ...(partial?.thinkingBlocks ? { thinkingBlocks: partial.thinkingBlocks } : {}),
    toolCalls: partial?.toolCalls ?? [],
    resolvedModel: params.resolvedModel,
    resolvedProvider: params.resolvedProvider,
    ttftMs: params.ttftMs ?? 0,
    usage: partial?.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: false,
    },
    errorMessage: params.errorMessage,
    ...(params.streamInterrupted ? { streamInterrupted: true } : {}),
  };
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
  return /^(o1|o3|o4|gpt-5|codex-mini)/i.test(bare.trim());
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

/**
 * Returns `true` only when the model explicitly declares native `pdf` input
 * support in `modalities.input` (conservative when `modalitiesUnknown` is true).
 */
export function modelSupportsPdfInput(
  model: Pick<ModelDescriptor, 'modalities' | 'modalitiesUnknown'>,
): boolean {
  if (model.modalitiesUnknown) return false;
  return model.modalities.input.includes('pdf');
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

function readWireErrorToken(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * Combines structured provider `error.code` or `error.type` with `error.message`
 * without duplicating codes already present in the message text.
 */
export function formatStructuredWireError(
  errorObj: Record<string, unknown> | undefined,
  fallbackMessage?: string,
): string {
  const rawMessage = typeof errorObj?.message === 'string' && errorObj.message.trim().length > 0
    ? errorObj.message.trim()
    : (fallbackMessage ?? '').trim();
  const tag = readWireErrorToken(errorObj?.code) || readWireErrorToken(errorObj?.type);
  if (!tag) return rawMessage;
  if (!rawMessage) return tag;
  if (rawMessage.toLowerCase().includes(tag.toLowerCase())) return rawMessage;
  return `${tag}: ${rawMessage}`;
}

function normalizeWireGatewayOrigin(
  endpointBase: string | undefined,
  defaultEndpointBase = '',
): string | undefined {
  const raw = (endpointBase ?? '').trim() || defaultEndpointBase.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.origin || parsed.origin === 'null') return undefined;
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function resolveSupportedReasoningDetailsOrigin(
  endpointBase: string,
  defaultEndpointBase: string,
): string | undefined {
  if (isOpenAiCompatEndpointBase(endpointBase) || isGeminiEndpointBase(endpointBase)) return undefined;
  const origin = normalizeWireGatewayOrigin(endpointBase, defaultEndpointBase);
  if (!origin) return undefined;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
      return origin;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function selectOpenAiReasoningDetailsForReplay(
  thinkingBlocks: readonly WireThinkingBlock[] | undefined,
  endpointBase: string,
  defaultEndpointBase: string,
): Array<Record<string, unknown>> | undefined {
  if (!thinkingBlocks || thinkingBlocks.length === 0) return undefined;
  const targetOrigin = resolveSupportedReasoningDetailsOrigin(endpointBase, defaultEndpointBase);
  if (!targetOrigin) return undefined;
  const details: Array<Record<string, unknown>> = [];
  for (const block of thinkingBlocks) {
    if (!block.reasoningDetail) continue;
    const sourceOrigin = normalizeWireGatewayOrigin(block.reasoningDetailOrigin);
    if (!sourceOrigin || sourceOrigin !== targetOrigin) continue;
    details.push({ ...block.reasoningDetail });
  }
  return details.length > 0 ? details : undefined;
}

/**
 * Selects native Anthropic `thinking` and `redacted_thinking` blocks eligible
 * for `/v1/messages` replay, excluding OpenRouter-originated blocks tagged with
 * `reasoningDetail` or `reasoningDetailOrigin`. When `thinkingBlocks` is
 * present and non-empty, never falls back to top-level `thinkingSignature` or
 * `redactedThinking` if all blocks are filtered out.
 */
export function selectAnthropicThinkingBlocksForReplay(msg: {
  thinking?: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  thinkingBlocks?: readonly WireThinkingBlock[];
}): Array<Record<string, unknown>> {
  const replayThinkingBlocks: Array<Record<string, unknown>> = [];
  if (Array.isArray(msg.thinkingBlocks) && msg.thinkingBlocks.length > 0) {
    for (const tb of msg.thinkingBlocks) {
      if (tb.reasoningDetail !== undefined || tb.reasoningDetailOrigin !== undefined) continue;
      if (tb.type === 'thinking' && typeof tb.thinking === 'string' && Boolean(tb.signature)) {
        replayThinkingBlocks.push({ type: 'thinking', thinking: tb.thinking, signature: tb.signature });
      } else if (tb.type === 'redacted_thinking' && tb.data) {
        replayThinkingBlocks.push({ type: 'redacted_thinking', data: tb.data });
      }
    }
    return replayThinkingBlocks;
  }
  if (typeof msg.thinking === 'string' && Boolean(msg.thinkingSignature)) {
    replayThinkingBlocks.push({ type: 'thinking', thinking: msg.thinking, signature: msg.thinkingSignature });
  }
  if (msg.redactedThinking) {
    replayThinkingBlocks.push({ type: 'redacted_thinking', data: msg.redactedThinking });
  }
  return replayThinkingBlocks;
}

export interface FinalizedOpenRouterReasoning {
  thinkingBlocks: WireThinkingBlock[];
  thinkingSignature?: string;
  redactedThinking?: string;
}

export interface OpenRouterReasoningDetailsAccumulator {
  push(items: readonly unknown[]): string;
  finalize(): FinalizedOpenRouterReasoning | undefined;
}

/**
 * Accumulates OpenRouter `delta.reasoning_details` (`reasoning.summary`,
 * `reasoning.text`, `reasoning.encrypted`) across SSE chunks into ordered
 * `WireThinkingBlock` entries while returning incremental visible thinking text.
 */
export function createOpenRouterReasoningDetailsAccumulator(
  sourceEndpointBase?: string,
): OpenRouterReasoningDetailsAccumulator {
  const sourceOrigin = normalizeWireGatewayOrigin(sourceEndpointBase);
  interface Slot {
    index: number;
    seq: number;
    type: string;
    id?: string;
    detail: Record<string, unknown>;
  }
  const slots = new Map<string, Slot>();
  let nextSeq = 0;

  return {
    push(items: readonly unknown[]): string {
      let deltaText = '';
      for (const rawItem of items) {
        const item = asPlainObject(rawItem);
        const type = typeof item?.type === 'string' ? item.type.trim() : '';
        if (!item || !type) continue;
        if (type !== 'reasoning.summary' && type !== 'reasoning.text' && type !== 'reasoning.encrypted') {
          continue;
        }
        const index = typeof item.index === 'number' && Number.isFinite(item.index) ? item.index : undefined;
        const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined;

        let slot: Slot | undefined;
        if (id) {
          slot = slots.get(`${type}:id:${id}`);
        }
        if (!slot && index !== undefined) {
          const byIdx = slots.get(`${type}:idx:${index}`);
          if (byIdx && (!id || !byIdx.id || byIdx.id === id)) slot = byIdx;
        }
        if (!slot && index === undefined && !id && type !== 'reasoning.encrypted') {
          slot = slots.get(`${type}:idx:0`);
        }

        if (!slot) {
          const seq = nextSeq++;
          const slotIndex = index ?? (type === 'reasoning.encrypted' ? seq : 0);
          const key = id
            ? `${type}:id:${id}`
            : index !== undefined || type !== 'reasoning.encrypted'
              ? `${type}:idx:${slotIndex}`
              : `${type}:seq:${seq}`;
          slot = { index: slotIndex, seq, type, id, detail: { type } };
          slots.set(key, slot);
          if (id && index !== undefined && !slots.has(`${type}:idx:${index}`)) {
            slots.set(`${type}:idx:${index}`, slot);
          }
        } else if (id && !slot.id) {
          slot.id = id;
          slots.set(`${type}:id:${id}`, slot);
        }

        for (const [k, v] of Object.entries(item)) {
          if (k === 'text' || k === 'summary' || k === 'data' || k === 'signature') continue;
          if (v !== undefined && v !== null) slot.detail[k] = v;
        }

        if (type === 'reasoning.text') {
          if (typeof item.text === 'string' && item.text.length > 0) {
            slot.detail.text = (typeof slot.detail.text === 'string' ? slot.detail.text : '') + item.text;
            deltaText += item.text;
          }
          if (typeof item.signature === 'string' && item.signature.length > 0) {
            const prev = typeof slot.detail.signature === 'string' ? slot.detail.signature : '';
            if (prev !== item.signature) slot.detail.signature = prev + item.signature;
          }
        } else if (type === 'reasoning.summary') {
          if (typeof item.summary === 'string' && item.summary.length > 0) {
            slot.detail.summary = (typeof slot.detail.summary === 'string' ? slot.detail.summary : '') + item.summary;
            deltaText += item.summary;
          }
        } else if (type === 'reasoning.encrypted') {
          if (typeof item.data === 'string' && item.data.length > 0) {
            const prev = typeof slot.detail.data === 'string' ? slot.detail.data : '';
            if (prev !== item.data) slot.detail.data = prev + item.data;
          }
        }
      }
      return deltaText;
    },

    finalize(): FinalizedOpenRouterReasoning | undefined {
      if (slots.size === 0) return undefined;
      const unique = Array.from(new Set(slots.values())).sort((a, b) => (a.index - b.index) || (a.seq - b.seq));
      const thinkingBlocks: WireThinkingBlock[] = [];
      let thinkingSignature: string | undefined;
      let redactedThinking: string | undefined;
      const originField = sourceOrigin ? { reasoningDetailOrigin: sourceOrigin } : {};

      for (const slot of unique) {
        const detail = { ...slot.detail };
        if (slot.type === 'reasoning.encrypted') {
          const data = typeof detail.data === 'string' ? detail.data : '';
          if (data) redactedThinking = data;
          thinkingBlocks.push({ type: 'redacted_thinking', data, reasoningDetail: detail, ...originField });
        } else if (slot.type === 'reasoning.text') {
          const thinking = typeof detail.text === 'string' ? detail.text : '';
          const signature = typeof detail.signature === 'string' && detail.signature.length > 0
            ? detail.signature
            : undefined;
          if (signature && !thinkingSignature) thinkingSignature = signature;
          thinkingBlocks.push({
            type: 'thinking',
            thinking,
            ...(signature ? { signature } : {}),
            reasoningDetail: detail,
            ...originField,
          });
        } else {
          const thinking = typeof detail.summary === 'string' ? detail.summary : '';
          thinkingBlocks.push({ type: 'thinking', thinking, reasoningDetail: detail, ...originField });
        }
      }

      return {
        thinkingBlocks,
        ...(thinkingSignature ? { thinkingSignature } : {}),
        ...(redactedThinking ? { redactedThinking } : {}),
      };
    },
  };
}

export type ThinkingBudgetProtocol = 'anthropic-messages' | 'gemini-generate-content';

/**
 * Maps `ReasoningEffort` monotonically to a thinking token budget for Anthropic
 * and Gemini wire requests, preserving tiers above `xhigh` (`16384`) at `32768`.
 */
export function resolveThinkingBudgetTokens(
  effort: ReasoningEffort | undefined,
  protocol: ThinkingBudgetProtocol,
): number {
  switch (effort) {
    case 'minimal':
      return protocol === 'gemini-generate-content' ? 512 : 1024;
    case 'low':
      return protocol === 'gemini-generate-content' ? 1024 : 2048;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    case 'xhigh':
      return 16384;
    case 'max':
    case 'ultra':
    case 'persistent':
      return 32768;
    case 'none':
    case undefined:
    default:
      return 0;
  }
}

/**
 * Returns `true` when the formatted Anthropic `messages` list ends with a `user`
 * message containing a `tool_result` block whose immediately preceding `assistant`
 * message does not start with a `thinking` or `redacted_thinking` block.
 * Fresh `user` turns without `tool_result` blocks return `false` so extended
 * thinking remains enabled after older unsigned turns.
 */
export function hasUnsignedAnthropicToolContinuation(
  messages: ReadonlyArray<Record<string, unknown>>,
): boolean {
  if (messages.length < 2) return false;
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return false;
  const hasToolResult = last.content.some((block) => asPlainObject(block)?.type === 'tool_result');
  if (!hasToolResult) return false;
  const prev = messages[messages.length - 2];
  if (!prev || prev.role !== 'assistant') return false;
  if (!Array.isArray(prev.content) || prev.content.length === 0) return true;
  const firstType = asPlainObject(prev.content[0])?.type;
  return firstType !== 'thinking' && firstType !== 'redacted_thinking';
}
