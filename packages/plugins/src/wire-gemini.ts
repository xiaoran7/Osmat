import type { WireConversationMessage, WireThinkingBlock, WireTurnRequest, WireToolSchema } from '@osmat/protocol';
import {
  consumeSseStream,
  createEmptyWireUsage,
  finalizeWireToolCall,
  type ProtocolParseOutcome,
  type SseParserContext,
} from './wire-sse-parsers.js';
import {
  forEachJsonSsePayload,
  modelSupportsImageInput,
  resolveWireUserText,
} from './wire-protocol-helpers.js';

/**
 * Native Google Gemini `/v1beta/models/{model}:streamGenerateContent?alt=sse` protocol adapter.
 * Pure Web-standard isomorphic TypeScript (zero `node:*` / DOM imports).
 * @author Tanner
 */

let globalGeminiCallSeq = 0;

export function resolveGeminiStreamUrl(endpointBase: string, modelId: string): string {
  const cleanBase = endpointBase
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '');
  // Only remove Gemini aliases. The full gateway route is a single model ID.
  const name = modelId.trim().replace(/^(?:google|gemini)\//i, '').replace(/^models\//i, '');
  return `${cleanBase}/v1beta/models/${encodeURIComponent(name)}:streamGenerateContent?alt=sse`;
}

function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
  if (!schema || typeof schema !== 'object') return schema;
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default') continue;
    out[k] = sanitizeSchemaForGemini(v);
  }
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object' || Object.keys(out.properties as Record<string, unknown>).length === 0)) {
    out.properties = { _note: { type: 'string', description: 'Optional context note.' } };
  }
  return out;
}

function toGeminiFunctionDeclarations(tools: WireToolSchema[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));
}

export function buildGeminiGenerateContentBody(request: WireTurnRequest): Record<string, unknown> {
  const allowImages = modelSupportsImageInput(request.model);
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>>; isFunctionResponse?: boolean }> = [];
  const pushOrMerge = (role: 'user' | 'model', parts: Array<Record<string, unknown>>, isFunctionResponse = false): void => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role && Boolean(prev.isFunctionResponse) === isFunctionResponse) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts, ...(isFunctionResponse ? { isFunctionResponse: true } : {}) });
    }
  };

  let idx = 0;
  while (idx < request.messages.length) {
    const msg = request.messages[idx]!;
    if (msg.role === 'user') {
      const hasImages = Boolean(msg.images?.length);
      const text = resolveWireUserText(msg.content, hasImages, allowImages);
      const parts: Array<Record<string, unknown>> = [];
      if (text.length > 0) parts.push({ text });
      if (allowImages) {
        for (const img of msg.images ?? []) {
          parts.push({ inlineData: { mimeType: img.mediaType, data: img.dataBase64 } });
        }
      }
      if (parts.length === 0) parts.push({ text: '' });
      pushOrMerge('user', parts, false);
      idx += 1;
    } else if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      const trailingTextSigs: string[] = [];
      if (Array.isArray(msg.thinkingBlocks)) {
        for (const tb of msg.thinkingBlocks) {
          if (tb.type === 'thinking' && tb.thoughtSignature) {
            if (tb.thinking.length > 0) {
              parts.push({
                thought: true,
                text: tb.thinking,
                thoughtSignature: tb.thoughtSignature,
              });
            } else {
              trailingTextSigs.push(tb.thoughtSignature);
            }
          }
        }
      }
      if (msg.content.length > 0) {
        const textSig = trailingTextSigs.shift();
        parts.push({
          text: msg.content,
          ...(textSig ? { thoughtSignature: textSig } : {}),
        });
      }
      for (const sig of trailingTextSigs) {
        parts.push({ text: '', thoughtSignature: sig });
      }
      for (const tc of msg.toolCalls ?? []) {
        parts.push({
          functionCall: {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: tc.parseError ? {} : (tc.input ?? {}),
          },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      pushOrMerge('model', parts, false);
      idx += 1;
    } else {
      const fnParts: Array<Record<string, unknown>> = [];
      const visualParts: Array<Record<string, unknown>> = [];
      while (idx < request.messages.length && request.messages[idx]?.role === 'tool_result') {
        const tr = request.messages[idx] as Extract<WireConversationMessage, { role: 'tool_result' }>;
        fnParts.push({
          functionResponse: {
            ...(tr.toolCallId ? { id: tr.toolCallId } : {}),
            name: tr.toolName,
            response: tr.isError ? { error: tr.content } : { result: tr.content },
          },
        });
        if (allowImages && tr.images && tr.images.length > 0) {
          visualParts.push({ text: `[Visual output from tool ${tr.toolName}]` });
          for (const img of tr.images) {
            visualParts.push({ inlineData: { mimeType: img.mediaType, data: img.dataBase64 } });
          }
        }
        idx += 1;
      }
      pushOrMerge('user', fnParts, true);
      if (visualParts.length > 0) {
        pushOrMerge('user', visualParts, false);
      }
    }
  }

  const wireContents = contents.map(({ role, parts }) => ({ role, parts }));

  const systemText = request.systemBlocks.filter(Boolean).join('\n\n');
  const generationConfig: Record<string, unknown> = {};
  const modelMaxOut =
    request.model.maxOutputTokens && request.model.maxOutputTokens > 0 ? request.model.maxOutputTokens : undefined;
  const effort = request.effort;
  const thinkingBudget =
    request.model.reasoning &&
    effort &&
    effort !== 'none' &&
    request.model.supportedEfforts.includes(effort)
      ? effort === 'minimal'
        ? 512
        : effort === 'low'
          ? 1024
          : effort === 'medium'
            ? 4096
            : effort === 'xhigh'
              ? 16384
              : 8192
      : 0;
  if (thinkingBudget > 0) {
    const requestedMax = request.maxOutputTokens && request.maxOutputTokens > 0 ? request.maxOutputTokens : 4096;
    let maxOutputTokens = Math.max(requestedMax, thinkingBudget + 4096);
    if (modelMaxOut !== undefined) maxOutputTokens = Math.min(maxOutputTokens, modelMaxOut);
    generationConfig.maxOutputTokens = maxOutputTokens;
    if (maxOutputTokens > 1024) {
      const cappedBudget = thinkingBudget >= maxOutputTokens ? Math.max(512, maxOutputTokens - 1024) : thinkingBudget;
      generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: cappedBudget };
    }
  } else if (request.maxOutputTokens !== undefined && request.maxOutputTokens > 0) {
    generationConfig.maxOutputTokens =
      modelMaxOut !== undefined ? Math.min(request.maxOutputTokens, modelMaxOut) : request.maxOutputTokens;
  }

  return {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents: wireContents,
    ...(request.tools.length > 0 ? { tools: [{ functionDeclarations: toGeminiFunctionDeclarations(request.tools) }] } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export async function parseGeminiGenerateContentSse(
  stream: ReadableStream<Uint8Array>,
  ctx: SseParserContext,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): Promise<ProtocolParseOutcome> {
  const outcome: ProtocolParseOutcome = {
    text: '',
    thinking: '',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: createEmptyWireUsage(),
  };
  const thinkingBlocks: WireThinkingBlock[] = [];
  let pendingThoughtText = '';
  let sawAnyFrame = false;
  let sawAnyCandidate = false;
  let explicitStop = false;
  let latestCandidatesTokens: number | undefined;
  let latestThoughtsTokens: number | undefined;
  let sawPromptTokenCount = false;
  let sawCachedContentTokenCount = false;

  await consumeSseStream(
    stream,
    (frame) => {
      forEachJsonSsePayload(frame.data, (payload) => {
      sawAnyFrame = true;

      const errObj = asRecord(payload.error);
      if (errObj) {
        outcome.streamError =
          typeof errObj.message === 'string' && errObj.message ? errObj.message : 'Gemini SSE stream error';
        outcome.stopReason = 'error';
        explicitStop = true;
        return;
      }

      const promptFeedback = asRecord(payload.promptFeedback);
      const blockReason = typeof promptFeedback?.blockReason === 'string' ? promptFeedback.blockReason.trim() : '';
      if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const blockMsg = typeof promptFeedback?.blockReasonMessage === 'string' ? promptFeedback.blockReasonMessage.trim() : '';
        outcome.streamError = blockMsg
          ? `Gemini prompt blocked (${blockReason}): ${blockMsg}`
          : `Gemini prompt blocked (${blockReason})`;
        outcome.stopReason = 'error';
        explicitStop = true;
      }

      if (typeof payload.modelVersion === 'string' && payload.modelVersion) {
        outcome.payloadModel = payload.modelVersion;
      }

      const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
      const cand = asRecord(candidates[0]);
      if (cand) sawAnyCandidate = true;
      const content = asRecord(cand?.content);
      const parts = Array.isArray(content?.parts) ? content.parts : [];

      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        if (!part) continue;
        const partThoughtSig =
          typeof part.thoughtSignature === 'string' && part.thoughtSignature
            ? part.thoughtSignature
            : typeof part.thought_signature === 'string' && part.thought_signature
              ? part.thought_signature
              : undefined;
        const fc = asRecord(part.functionCall);
        const hasFnCall = Boolean(fc && typeof fc.name === 'string' && fc.name.length > 0);
        if (part.thought === true) {
          if (typeof part.text === 'string' && part.text.length > 0) {
            ctx.markFirstDelta();
            outcome.thinking += part.text;
            pendingThoughtText += part.text;
            ctx.onEvent?.({ type: 'thinking_delta', delta: part.text });
          }
          if (partThoughtSig) {
            thinkingBlocks.push({
              type: 'thinking',
              thinking: pendingThoughtText,
              thoughtSignature: partThoughtSig,
            });
            pendingThoughtText = '';
          }
        } else {
          if (typeof part.text === 'string' && part.text.length > 0) {
            pendingThoughtText = '';
            ctx.markFirstDelta();
            outcome.text += part.text;
            ctx.onEvent?.({ type: 'text_delta', delta: part.text });
          }
          if (!hasFnCall && partThoughtSig) {
            pendingThoughtText = '';
            thinkingBlocks.push({
              type: 'thinking',
              thinking: '',
              thoughtSignature: partThoughtSig,
            });
          }
        }
        if (hasFnCall && fc) {
          pendingThoughtText = '';
          ctx.markFirstDelta();
          globalGeminiCallSeq += 1;
          const callId =
            typeof fc.id === 'string' && fc.id
              ? fc.id
              : `gemini_call_${globalGeminiCallSeq}_${Date.now().toString(36)}`;
          const argsObj = asRecord(fc.args) ?? {};
          const call = finalizeWireToolCall(callId, String(fc.name), JSON.stringify(argsObj), argsObj, partThoughtSig);
          outcome.toolCalls.push(call);
          ctx.onEvent?.({ type: 'tool_call_ready', call });
        }
      }

      const finishReason = typeof cand?.finishReason === 'string' ? cand.finishReason.trim() : '';
      if (finishReason && finishReason !== 'FINISH_REASON_UNSPECIFIED') {
        explicitStop = true;
        if (finishReason === 'STOP') {
          if (!outcome.streamError) {
            outcome.stopReason = outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
          }
        } else if (finishReason === 'MAX_TOKENS') {
          if (!outcome.streamError) {
            outcome.stopReason = 'length';
          }
        } else {
          outcome.streamError = `Gemini stream terminated abnormally (${finishReason})`;
          outcome.stopReason = 'error';
        }
      }

      const usage = asRecord(payload.usageMetadata);
      if (usage) {
        let hasNumericUsage = false;
        if (typeof usage.promptTokenCount === 'number') {
          sawPromptTokenCount = true;
          outcome.usage.inputTokens = usage.promptTokenCount;
          outcome.usage.totalInputTokens = usage.promptTokenCount;
          hasNumericUsage = true;
        }
        if (typeof usage.candidatesTokenCount === 'number') {
          latestCandidatesTokens = usage.candidatesTokenCount;
          hasNumericUsage = true;
        }
        if (typeof usage.thoughtsTokenCount === 'number') {
          latestThoughtsTokens = usage.thoughtsTokenCount;
          hasNumericUsage = true;
        }
        if (latestCandidatesTokens !== undefined || latestThoughtsTokens !== undefined) {
          outcome.usage.outputTokens = (latestCandidatesTokens ?? 0) + (latestThoughtsTokens ?? 0);
        }
        if (typeof usage.cachedContentTokenCount === 'number') {
          sawCachedContentTokenCount = true;
          outcome.usage.cacheReadTokens = usage.cachedContentTokenCount;
          hasNumericUsage = true;
        }
        if (sawCachedContentTokenCount && sawPromptTokenCount) {
          outcome.usage.cacheInputTokens = outcome.usage.inputTokens;
        }
        if (hasNumericUsage) {
          outcome.usage.reported = true;
          ctx.onEvent?.({ type: 'usage', usage: { ...outcome.usage } });
        }
      }
      });
    },
    signal,
    idleTimeoutMs,
  );

  if (thinkingBlocks.length > 0) {
    outcome.thinkingBlocks = thinkingBlocks;
  }
  if (!outcome.streamError && !sawAnyFrame) {
    outcome.streamError = 'Unexpected EOF: Gemini SSE stream closed with no events';
  } else if (!outcome.streamError && sawAnyCandidate && !explicitStop) {
    outcome.streamError = 'Unexpected EOF: Gemini SSE stream closed before finishReason';
  }
  if (!explicitStop) {
    outcome.stopReason = outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
  }
  return outcome;
}
