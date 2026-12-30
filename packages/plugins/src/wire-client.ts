import { isQuotaExhausted } from '@osmat/protocol';
import type {
  WireConversationMessage,
  WireProtocol,
  WireTurnRequest,
  WireTurnResult,
} from '@osmat/protocol';
import {
  parseAnthropicMessagesSse,
  parseOpenAiCompletionsSse,
  parseOpenAiResponsesSse,
  type ProtocolParseOutcome,
} from './wire-sse-parsers.js';
import {
  buildGeminiGenerateContentBody,
  parseGeminiGenerateContentSse,
  resolveGeminiStreamUrl,
} from './wire-gemini.js';
import {
  resolveAnthropicGenerationFields,
  resolveOpenAiCompletionsGenerationFields,
  resolveOpenAiResponsesGenerationFields,
} from './wire-generation-params.js';
import {
  attachAnthropicUserCacheBreakpoint,
  buildWireErrorTurnResult,
  collectWireSecretsToRedact,
  createAnthropicToolIdNormalizer,
  extractHttpErrorDetail,
  hasUnsignedAnthropicToolContinuation,
  hasVersionedEndpointBase,
  isAnthropicEndpointBase,
  isGeminiEndpointBase,
  isOpenAiCompatEndpointBase,
  isOpenAiReasoningModel,
  isWhitespaceOnlyAnthropicTextBlock,
  mergeAnthropicAssistantBlocks,
  modelSupportsImageInput,
  modelSupportsPdfInput,
  normalizeWireEndpointBase,
  requiresOpenAiReasoningContentOnToolTurn,
  resolveModelListUrl,
  resolveThinkingBudgetTokens,
  resolveWireUserText,
  selectAnthropicThinkingBlocksForReplay,
  selectOpenAiReasoningDetailsForReplay,
  supportsAnthropicExtendedThinking,
  supportsOpenAiReasoningContentField,
  toAnthropicImageBlocks,
} from './wire-protocol-helpers.js';
import {
  resolveWireUserTextWithDocuments,
  toAnthropicDocumentBlocks,
  toOpenAiResponsesDocumentBlocks,
} from './wire-documents.js';
import {
  buildWireRequestHeaders as buildWireHeadersBase,
  resolveWireResponseRoute,
} from './wire-headers.js';
import {
  describeFetchError,
  type FetchErrorInfo,
  OSMAT_FRESH_SOCKET_SYMBOL,
  parseRetryAfterMs,
  redactSecretsInErrorText,
  RETRYABLE_TRANSIENT_HTTP_STATUSES,
  sanitizeUrlForError,
} from './http-resilience.js';

/**
 * Multi-Protocol SSE Wire Client (`v2.11.7`):
 * Supports Anthropic `/v1/messages`, OpenAI `/v1/responses` (Codex / GPT-5+),
 * OpenAI `/v1/chat/completions`, and native Google Gemini `/v1beta/...:streamGenerateContent`
 * using pure Web-standard `fetch`, `ReadableStream`, and `TextDecoder` (zero `node:*` runtime imports).
 *
 * @author Tanner
 */

const DEFAULT_ENDPOINT_BASE = 'http://127.0.0.1:3425';
const OSMAT_WIRE_USER_AGENT = 'osmat/2.11.7';
const WIRE_MAX_RETRIES = 2;
const WIRE_RETRY_DELAYS_MS = [600, 1500];
const WIRE_MAX_RETRY_AFTER_MS = 60_000;
const WIRE_SSE_IDLE_TIMEOUT_MS = 90_000;
const WIRE_HEADER_TIMEOUT_MS = 90_000;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function resolveWireEndpointUrl(endpointBase: string, protocol: WireProtocol, modelId = ''): string {
  const trimmed = normalizeWireEndpointBase(endpointBase, DEFAULT_ENDPOINT_BASE);
  if (protocol === 'gemini-generate-content') {
    return resolveGeminiStreamUrl(trimmed, modelId);
  }
  if (protocol === 'openai-completions' && /[^/]\/openai$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`;
  }
  const versionedBase = hasVersionedEndpointBase(trimmed)
    ? trimmed
    : `${trimmed.replace(/\/v1beta$/i, '').replace(/\/+$/, '') || DEFAULT_ENDPOINT_BASE}/v1`;
  switch (protocol) {
    case 'anthropic-messages':
      return `${versionedBase}/messages`;
    case 'openai-responses':
      return `${versionedBase}/responses`;
    case 'openai-completions':
      return `${versionedBase}/chat/completions`;
  }
}

export { resolveModelListUrl };

export function buildWireRequestHeaders(
  params: Omit<Parameters<typeof buildWireHeadersBase>[0], 'userAgent'>,
): Record<string, string> {
  return buildWireHeadersBase({ ...params, userAgent: OSMAT_WIRE_USER_AGENT });
}

function toAnthropicBlocks(content: string | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (Array.isArray(content)) return content;
  return content.length > 0 ? [{ type: 'text', text: content }] : [];
}

function formatAnthropicMessages(
  messages: WireConversationMessage[],
  allowImages = true,
  allowPdf = false,
): Array<Record<string, unknown>> {
  const rawToolIds: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'tool_result') rawToolIds.push(msg.toolCallId);
    else if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) rawToolIds.push(tc.id);
    }
  }
  const normalizeToolId = createAnthropicToolIdNormalizer(rawToolIds);
  const out: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = [];

  const pushOrMerge = (role: 'user' | 'assistant', content: string | Array<Record<string, unknown>>): void => {
    if (Array.isArray(content) && content.length === 0) return;
    if (role === 'assistant' && typeof content === 'string' && content.length === 0) return;

    const prev = out[out.length - 1];
    if (!prev || prev.role !== role) {
      out.push({ role, content });
      return;
    }
    const mergedBlocks =
      role === 'assistant'
        ? mergeAnthropicAssistantBlocks(toAnthropicBlocks(prev.content), toAnthropicBlocks(content))
        : [...toAnthropicBlocks(prev.content), ...toAnthropicBlocks(content)].filter(
            (block) => !isWhitespaceOnlyAnthropicTextBlock(block),
          );
    if (mergedBlocks.length > 0) {
      prev.content = mergedBlocks;
    }
  };

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === 'tool_result') {
      const blocks: Array<Record<string, unknown>> = [];
      while (i < messages.length && messages[i]?.role === 'tool_result') {
        const tr = messages[i] as Extract<WireConversationMessage, { role: 'tool_result' }>;
        const imgBlocks = allowImages ? toAnthropicImageBlocks(tr.images) : [];
        blocks.push({
          type: 'tool_result',
          tool_use_id: normalizeToolId(tr.toolCallId),
          content:
            imgBlocks.length > 0
              ? [...(tr.content.trim().length > 0 ? [{ type: 'text', text: tr.content }] : []), ...imgBlocks]
              : tr.content,
          is_error: Boolean(tr.isError),
        });
        i += 1;
      }
      pushOrMerge('user', blocks);
    } else if (msg.role === 'user') {
      const hasImages = Boolean(msg.images?.length);
      const imgBlocks = allowImages ? toAnthropicImageBlocks(msg.images) : [];
      const docBlocks = allowPdf ? toAnthropicDocumentBlocks(msg.documents) : [];
      const text = resolveWireUserTextWithDocuments(
        resolveWireUserText(msg.content, hasImages, allowImages),
        msg.documents,
        allowPdf,
      );
      if (imgBlocks.length > 0 || docBlocks.length > 0) {
        const userBlocks: Array<Record<string, unknown>> = [];
        if (text.trim().length > 0) userBlocks.push({ type: 'text', text });
        userBlocks.push(...docBlocks, ...imgBlocks);
        pushOrMerge('user', userBlocks);
      } else if (text.trim().length > 0 || out.length === 0) {
        pushOrMerge('user', text);
      }
      i += 1;
    } else {
      const replayThinkingBlocks = selectAnthropicThinkingBlocksForReplay(msg);
      if ((msg.toolCalls && msg.toolCalls.length > 0) || replayThinkingBlocks.length > 0) {
        const blocks: Array<Record<string, unknown>> = [...replayThinkingBlocks];
        if (msg.content.length > 0) blocks.push({ type: 'text', text: msg.content });
        for (const tc of msg.toolCalls ?? []) {
          blocks.push({
            type: 'tool_use',
            id: normalizeToolId(tc.id),
            name: tc.name,
            input: tc.parseError ? {} : (tc.input ?? {}),
          });
        }
        pushOrMerge('assistant', blocks);
      } else if (msg.content.length > 0) {
        pushOrMerge('assistant', msg.content);
      }
      i += 1;
    }
  }
  // Reserve the fourth breakpoint for the complete user turn, after all sibling tool results.
  const last = out.at(-1);
  if (last?.role === 'user') {
    const blocks = toAnthropicBlocks(last.content);
    if (attachAnthropicUserCacheBreakpoint(blocks)) {
      last.content = blocks;
    }
  }
  return out;
}

interface CachedWireToolsEntry {
  len: number;
  sig: string;
  wire: Array<Record<string, unknown>>;
}

function getOrBuildCachedWireTools(
  cache: WeakMap<WireTurnRequest['tools'], CachedWireToolsEntry>,
  tools: WireTurnRequest['tools'],
  builder: (items: WireTurnRequest['tools']) => Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const sig = tools.map((t) => t.name).join(',');
  const cached = cache.get(tools);
  if (cached && cached.len === tools.length && cached.sig === sig) {
    return cached.wire;
  }
  const wire = builder(tools);
  cache.set(tools, { len: tools.length, sig, wire });
  return wire;
}

const ANTHROPIC_TOOLS_CACHE = new WeakMap<WireTurnRequest['tools'], CachedWireToolsEntry>();
const OPENAI_RESPONSES_TOOLS_CACHE = new WeakMap<WireTurnRequest['tools'], CachedWireToolsEntry>();
const OPENAI_COMPLETIONS_TOOLS_CACHE = new WeakMap<WireTurnRequest['tools'], CachedWireToolsEntry>();

export function buildAnthropicMessagesBody(request: WireTurnRequest): Record<string, unknown> {
  const nonEmptySystem = request.systemBlocks.filter((s) => s.trim().length > 0);
  const systemBlocks = nonEmptySystem.map((text, index) =>
    index === 0 || (index === 1 && nonEmptySystem.length >= 3)
      ? { type: 'text', text, cache_control: { type: 'ephemeral' } }
      : { type: 'text', text },
  );
  const tools = getOrBuildCachedWireTools(ANTHROPIC_TOOLS_CACHE, request.tools, (items) =>
    items.map((t, index) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(index === items.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    })),
  );
  const messages = formatAnthropicMessages(
    request.messages,
    modelSupportsImageInput(request.model),
    modelSupportsPdfInput(request.model),
  );
  const rawBudget = resolveThinkingBudgetTokens(request.effort, 'anthropic-messages');
  const rawThinking = Boolean(
    request.model.reasoning &&
      request.effort &&
      request.effort !== 'none' &&
      rawBudget > 0 &&
      request.model.supportedEfforts.includes(request.effort) &&
      supportsAnthropicExtendedThinking(request.model.id) &&
      !hasUnsignedAnthropicToolContinuation(messages),
  );
  const gen = resolveAnthropicGenerationFields(request, { enableThinking: rawThinking, budgetTokens: rawBudget });
  return {
    model: request.model.id,
    max_tokens: gen.max_tokens,
    stream: true,
    ...(gen.temperature !== undefined ? { temperature: gen.temperature } : {}),
    ...(gen.top_p !== undefined ? { top_p: gen.top_p } : {}),
    ...(gen.enableThinking ? { thinking: { type: 'enabled', budget_tokens: gen.budgetTokens } } : {}),
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  };
}

export function buildOpenAiResponsesBody(request: WireTurnRequest): Record<string, unknown> {
  const allowImages = modelSupportsImageInput(request.model);
  const allowPdf = modelSupportsPdfInput(request.model);
  const input: Array<Record<string, unknown>> = [];
  let idx = 0;
  while (idx < request.messages.length) {
    const msg = request.messages[idx]!;
    if (msg.role === 'user') {
      const hasImages = Boolean(msg.images?.length);
      const docBlocks = allowPdf ? toOpenAiResponsesDocumentBlocks(msg.documents) : [];
      const text = resolveWireUserTextWithDocuments(
        resolveWireUserText(msg.content, hasImages, allowImages),
        msg.documents,
        allowPdf,
      );
      if ((allowImages && hasImages) || docBlocks.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (text.length > 0) parts.push({ type: 'input_text', text });
        parts.push(...docBlocks);
        if (allowImages) {
          for (const img of msg.images ?? []) {
            parts.push({ type: 'input_image', image_url: `data:${img.mediaType};base64,${img.dataBase64}` });
          }
        }
        input.push({ role: 'user', content: parts });
      } else {
        input.push({ role: 'user', content: text });
      }
      idx += 1;
    } else if (msg.role === 'assistant') {
      if (msg.content.length > 0) input.push({ role: 'assistant', content: msg.content });
      for (const tc of msg.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: !tc.parseError && tc.inputJson ? tc.inputJson : JSON.stringify(tc.input ?? {}),
        });
      }
      idx += 1;
    } else {
      const deferredVisualParts: Array<Record<string, unknown>> = [];
      while (idx < request.messages.length && request.messages[idx]?.role === 'tool_result') {
        const tr = request.messages[idx] as Extract<WireConversationMessage, { role: 'tool_result' }>;
        input.push({ type: 'function_call_output', call_id: tr.toolCallId, output: tr.content });
        if (allowImages && tr.images && tr.images.length > 0) {
          deferredVisualParts.push({ type: 'input_text', text: `[Visual output from tool ${tr.toolName}]` });
          for (const img of tr.images) {
            deferredVisualParts.push({
              type: 'input_image',
              image_url: `data:${img.mediaType};base64,${img.dataBase64}`,
            });
          }
        }
        idx += 1;
      }
      if (deferredVisualParts.length > 0) {
        input.push({ role: 'user', content: deferredVisualParts });
      }
    }
  }

  const effort = request.effort;
  const useReasoning = request.model.reasoning && effort && request.model.supportedEfforts.includes(effort);
  const tools = getOrBuildCachedWireTools(OPENAI_RESPONSES_TOOLS_CACHE, request.tools, (items) =>
    items.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    })),
  );

  return {
    model: request.model.id,
    stream: true,
    ...(/(?:^|\/)(?:gpt-|codex|o[134](?:-|$))/i.test(request.model.id) && request.sessionId
      ? { prompt_cache_key: request.sessionId } : {}),
    instructions: request.systemBlocks.filter(Boolean).join('\n\n'),
    input,
    ...(useReasoning ? { reasoning: effort === 'none' ? { effort } : { effort, summary: 'auto' } } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...resolveOpenAiResponsesGenerationFields(request),
  };
}

export function buildOpenAiCompletionsBody(request: WireTurnRequest): Record<string, unknown> {
  const allowImages = modelSupportsImageInput(request.model);
  const messages: Array<Record<string, unknown>> = [];
  const systemContent = request.systemBlocks.filter(Boolean).join('\n\n');
  if (systemContent.length > 0) messages.push({ role: 'system', content: systemContent });

  let idx = 0;
  while (idx < request.messages.length) {
    const msg = request.messages[idx]!;
    if (msg.role === 'user') {
      const hasImages = Boolean(msg.images?.length);
      const text = resolveWireUserTextWithDocuments(
        resolveWireUserText(msg.content, hasImages, allowImages),
        msg.documents,
        false,
      );
      if (allowImages && hasImages) {
        const parts: Array<Record<string, unknown>> = [];
        if (text.length > 0) parts.push({ type: 'text', text });
        for (const img of msg.images!) {
          parts.push({ type: 'image_url', image_url: { url: `data:${img.mediaType};base64,${img.dataBase64}` } });
        }
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({ role: 'user', content: text });
      }
      idx += 1;
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const emitReasoningContent = supportsOpenAiReasoningContentField(
          request.model.id,
          request.endpointBase,
          DEFAULT_ENDPOINT_BASE,
        );
        const requireReasoningContent =
          emitReasoningContent &&
          requiresOpenAiReasoningContentOnToolTurn(request.model.id, request.endpointBase, DEFAULT_ENDPOINT_BASE);
        const reasoningContent =
          msg.thinking ||
          (msg.thinkingBlocks
            ?.map((tb) => (tb.type === 'thinking' ? tb.thinking : ''))
            .filter(Boolean)
            .join('') ?? '');
        const reasoningDetails = selectOpenAiReasoningDetailsForReplay(
          msg.thinkingBlocks,
          request.endpointBase,
          DEFAULT_ENDPOINT_BASE,
        );
        messages.push({
          role: 'assistant',
          content: msg.content || null,
          ...(emitReasoningContent && (reasoningContent || requireReasoningContent) ? { reasoning_content: reasoningContent } : {}),
          ...(reasoningDetails ? { reasoning_details: reasoningDetails } : {}),
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: !tc.parseError && tc.inputJson ? tc.inputJson : JSON.stringify(tc.input ?? {}),
            },
          })),
        });
      } else {
        messages.push({ role: 'assistant', content: msg.content });
      }
      idx += 1;
    } else {
      const deferredVisualParts: Array<Record<string, unknown>> = [];
      while (idx < request.messages.length && request.messages[idx]?.role === 'tool_result') {
        const tr = request.messages[idx] as Extract<WireConversationMessage, { role: 'tool_result' }>;
        messages.push({ role: 'tool', tool_call_id: tr.toolCallId, content: tr.content });
        if (allowImages && tr.images && tr.images.length > 0) {
          deferredVisualParts.push({ type: 'text', text: `[Visual output from tool ${tr.toolName}]` });
          for (const img of tr.images) {
            deferredVisualParts.push({
              type: 'image_url',
              image_url: { url: `data:${img.mediaType};base64,${img.dataBase64}` },
            });
          }
        }
        idx += 1;
      }
      if (deferredVisualParts.length > 0) {
        messages.push({ role: 'user', content: deferredVisualParts });
      }
    }
  }

  const tools = getOrBuildCachedWireTools(OPENAI_COMPLETIONS_TOOLS_CACHE, request.tools, (items) =>
    items.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    })),
  );

  const supportsReasoningEffort = request.model.reasoning || isOpenAiReasoningModel(request.model.id);
  const effort = request.effort;

  return {
    model: request.model.id,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(supportsReasoningEffort && effort && request.model.supportedEfforts.includes(effort) ? { reasoning_effort: effort } : {}),
    ...resolveOpenAiCompletionsGenerationFields(request),
  };
}

export function buildWireRequestBody(
  request: WireTurnRequest,
  protocol: WireProtocol,
): Record<string, unknown> {
  if (protocol === 'anthropic-messages') return buildAnthropicMessagesBody(request);
  if (protocol === 'openai-responses') return buildOpenAiResponsesBody(request);
  if (protocol === 'gemini-generate-content') return buildGeminiGenerateContentBody(request);
  return buildOpenAiCompletionsBody(request);
}

function resolveWireRetryDelayMs(headers: Headers, fallbackMs: number): number {
  const rawMs = headers.get('retry-after-ms')?.trim();
  if (rawMs) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) {
      return Math.min(WIRE_MAX_RETRY_AFTER_MS, Math.max(100, Math.round(ms)));
    }
  }
  const parsedMs = parseRetryAfterMs(headers.get('retry-after'), WIRE_MAX_RETRY_AFTER_MS);
  if (parsedMs === null) return fallbackMs;
  return Math.min(WIRE_MAX_RETRY_AFTER_MS, Math.max(100, parsedMs));
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const TRANSIENT_WIRE_NET_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ERR_STREAM_PREMATURE_CLOSE',
  'Z_BUF_ERROR', 'FETCH_TIMEOUT',
]);

function isTransientWireNetworkError(info: FetchErrorInfo): boolean {
  if (!info.retryable && !info.timedOut) return false;
  if (info.timedOut) return true;
  return TRANSIENT_WIRE_NET_CODES.has((info.code || '').toUpperCase()) ||
    /socket|econnreset|etimedout|other side closed|premature close/i.test(info.detail);
}

export async function streamWireModelTurn(request: WireTurnRequest): Promise<WireTurnResult> {
  const protocol: WireProtocol =
    request.protocolOverride ??
    (isOpenAiCompatEndpointBase(request.endpointBase)
      ? 'openai-completions'
      : isAnthropicEndpointBase(request.endpointBase)
        ? 'anthropic-messages'
        : isGeminiEndpointBase(request.endpointBase)
          ? 'gemini-generate-content'
          : request.model.preferredWireApi);
  const url = resolveWireEndpointUrl(request.endpointBase, protocol, request.model.id);
  const body = buildWireRequestBody(request, protocol);
  const bodyJson = JSON.stringify(body);
  const fetchFn = request.fetchImpl ?? fetch;
  let secretsToRedact = collectWireSecretsToRedact(request.apiKey, request.extraHeaders);

  const startedAt = nowMs();
  let firstDeltaMs: number | undefined;
  const markFirstDelta = (): void => {
    if (firstDeltaMs === undefined) firstDeltaMs = Math.max(1, Math.round(nowMs() - startedAt));
  };

  for (let attempt = 0; attempt <= WIRE_MAX_RETRIES; attempt += 1) {
    let headerModel: string | null = null;
    let resolvedProvider = request.model.provider;
    let partialOutcome: ProtocolParseOutcome | undefined;
    try {
      if (request.signal?.aborted) {
        const msg = 'Wire request aborted before dispatch';
        request.onEvent?.({ type: 'error', message: msg });
        return buildWireErrorTurnResult({
          protocol,
          resolvedModel: request.model.id,
          resolvedProvider,
          errorMessage: msg,
        });
      }

      const headers = buildWireRequestHeaders({
        apiKey: request.apiKey,
        sessionId: request.sessionId,
        protocol,
        endpointBase: request.endpointBase,
        extraHeaders: request.extraHeaders,
        gatewayAdapter: request.gatewayAdapter,
      });
      secretsToRedact = collectWireSecretsToRedact(request.apiKey, headers);

      const headerCtrl = new AbortController();
      const headerTimer = setTimeout(() => {
        headerCtrl.abort(new DOMException('Wire request header timed out', 'TimeoutError'));
      }, WIRE_HEADER_TIMEOUT_MS);
      (headerTimer as { unref?: () => void }).unref?.();
      const fetchSig = request.signal ? AbortSignal.any([request.signal, headerCtrl.signal]) : headerCtrl.signal;
      const attemptInit: RequestInit & Record<symbol, unknown> = {
        method: 'POST',
        headers,
        body: bodyJson,
        redirect: 'manual',
        signal: fetchSig,
      };
      if (attempt > 0) {
        attemptInit[OSMAT_FRESH_SOCKET_SYMBOL] = true;
      }
      let res: Response;
      try {
        res = await fetchFn(url, attemptInit);
      } finally {
        clearTimeout(headerTimer);
      }

      const route = resolveWireResponseRoute(
        res.headers,
        request.model.provider,
        request.gatewayAdapter,
      );
      headerModel = route.headerModel;
      resolvedProvider = route.resolvedProvider;

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const errorMessage = `HTTP ${res.status} (${protocol}): Redirect blocked for security; configure the final API endpoint directly.`;
        request.onEvent?.({ type: 'error', message: errorMessage, statusCode: res.status });
        return buildWireErrorTurnResult({
          protocol,
          resolvedModel: headerModel || request.model.id,
          resolvedProvider,
          errorMessage,
        });
      }

      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        if (RETRYABLE_TRANSIENT_HTTP_STATUSES.has(res.status) && !isQuotaExhausted(rawErr) &&
            attempt < WIRE_MAX_RETRIES && firstDeltaMs === undefined) {
          const delayMs = resolveWireRetryDelayMs(res.headers, WIRE_RETRY_DELAYS_MS[attempt] ?? 1500);
          const waited = await waitAbortable(delayMs, request.signal);
          if (waited) continue;
          if (request.signal?.aborted) {
            const msg = 'Wire request aborted during retry backoff';
            request.onEvent?.({ type: 'error', message: msg });
            return buildWireErrorTurnResult({
              protocol,
              resolvedModel: headerModel || request.model.id,
              resolvedProvider,
              errorMessage: msg,
              ttftMs: firstDeltaMs ?? 0,
            });
          }
        }
        const errorMessage = `HTTP ${res.status} (${protocol}): ${extractHttpErrorDetail(rawErr, res.statusText, secretsToRedact)}`;
        request.onEvent?.({ type: 'error', message: errorMessage, statusCode: res.status });
        return buildWireErrorTurnResult({
          protocol,
          resolvedModel: headerModel || request.model.id,
          resolvedProvider,
          errorMessage,
        });
      }

      const rawContentType = res.headers.get('content-type');
      if (rawContentType) {
        const mediaType = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
        if (mediaType && mediaType !== 'text/event-stream') {
          const rawBody = await res.text().catch(() => '');
          const detail = extractHttpErrorDetail(rawBody, `Expected text/event-stream, received ${mediaType}`, secretsToRedact);
          const errorMessage = `Unexpected HTTP 200 Content-Type (${mediaType}) for ${protocol}: ${detail}`;
          request.onEvent?.({ type: 'error', message: errorMessage });
          return buildWireErrorTurnResult({
            protocol,
            resolvedModel: headerModel || request.model.id,
            resolvedProvider,
            errorMessage,
          });
        }
      }

      if (!res.body) {
        const errorMessage = `Empty response stream from ${sanitizeUrlForError(url)}`;
        request.onEvent?.({ type: 'error', message: errorMessage });
        return buildWireErrorTurnResult({
          protocol,
          resolvedModel: headerModel || request.model.id,
          resolvedProvider,
          errorMessage,
        });
      }

      const streamBody = res.body as ReadableStream<Uint8Array>;
      const ctx = {
        markFirstDelta,
        onEvent: request.onEvent,
        tools: request.tools,
        onPartialOutcome: (live: ProtocolParseOutcome) => { partialOutcome = live; },
        endpointBase: request.endpointBase,
      };
      const outcome =
        protocol === 'anthropic-messages'
          ? await parseAnthropicMessagesSse(streamBody, ctx, request.signal, WIRE_SSE_IDLE_TIMEOUT_MS)
          : protocol === 'openai-responses'
            ? await parseOpenAiResponsesSse(streamBody, ctx, request.signal, WIRE_SSE_IDLE_TIMEOUT_MS)
            : protocol === 'gemini-generate-content'
              ? await parseGeminiGenerateContentSse(streamBody, ctx, request.signal, WIRE_SSE_IDLE_TIMEOUT_MS)
              : await parseOpenAiCompletionsSse(streamBody, ctx, request.signal, WIRE_SSE_IDLE_TIMEOUT_MS);

      const resolvedModel = headerModel || outcome.payloadModel || request.model.id;
      const ttftMs = firstDeltaMs ?? Math.max(0, Math.round(nowMs() - startedAt));

      if (outcome.streamError) {
        const isUnexpectedEof = outcome.streamError.startsWith('Unexpected EOF:');
        if (isUnexpectedEof && firstDeltaMs === undefined && attempt < WIRE_MAX_RETRIES && !request.signal?.aborted) {
          const base = WIRE_RETRY_DELAYS_MS[attempt] ?? 1500;
          const jittered = Math.round(base * (0.5 + Math.random() * 0.5));
          const waited = await waitAbortable(jittered, request.signal);
          if (waited) continue;
        }
        const safeStreamError = request.signal?.aborted
          ? 'Wire request aborted during retry backoff'
          : redactSecretsInErrorText(outcome.streamError, secretsToRedact);
        request.onEvent?.({ type: 'error', message: safeStreamError });
        return buildWireErrorTurnResult({
          protocol,
          resolvedModel,
          resolvedProvider,
          errorMessage: safeStreamError,
          ttftMs,
          partialOutcome: outcome,
          streamInterrupted: firstDeltaMs !== undefined && isUnexpectedEof,
        });
      }

      request.onEvent?.({
        type: 'done',
        stopReason: outcome.stopReason,
        resolvedModel,
        resolvedProvider,
        ttftMs,
        usage: outcome.usage,
      });

      return {
        ok: true,
        protocolUsed: protocol,
        stopReason: outcome.stopReason,
        text: outcome.text,
        thinking: outcome.thinking,
        ...(outcome.thinkingSignature ? { thinkingSignature: outcome.thinkingSignature } : {}),
        ...(outcome.redactedThinking ? { redactedThinking: outcome.redactedThinking } : {}),
        ...(outcome.thinkingBlocks ? { thinkingBlocks: outcome.thinkingBlocks } : {}),
        toolCalls: outcome.toolCalls,
        resolvedModel,
        resolvedProvider,
        ttftMs,
        usage: outcome.usage,
      };
    } catch (err) {
      const info = describeFetchError(err, WIRE_HEADER_TIMEOUT_MS, secretsToRedact);
      const transient = isTransientWireNetworkError(info);
      if (!request.signal?.aborted && attempt < WIRE_MAX_RETRIES && firstDeltaMs === undefined && transient) {
        const base = WIRE_RETRY_DELAYS_MS[attempt] ?? 1500;
        const jittered = Math.round(base * (0.5 + Math.random() * 0.5));
        const waited = await waitAbortable(jittered, request.signal);
        if (waited) continue;
      }
      const safeDetail = redactSecretsInErrorText(info.detail, secretsToRedact);
      const errorMessage = request.signal?.aborted
        ? `Wire request aborted: ${safeDetail}`
        : `Wire network error (${protocol}): ${safeDetail}`;
      request.onEvent?.({ type: 'error', message: errorMessage });
      const interrupted = !request.signal?.aborted && firstDeltaMs !== undefined &&
        (transient || /idle timeout|terminated/i.test(info.detail));
      return buildWireErrorTurnResult({
        protocol,
        resolvedModel: headerModel || partialOutcome?.payloadModel || request.model.id,
        resolvedProvider,
        errorMessage,
        ttftMs: firstDeltaMs ?? 0,
        partialOutcome,
        streamInterrupted: interrupted,
      });
    }
  }
  return buildWireErrorTurnResult({
    protocol,
    resolvedModel: request.model.id,
    resolvedProvider: request.model.provider,
    errorMessage: 'Wire request failed after retries.',
  });
}
