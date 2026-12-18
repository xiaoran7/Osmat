import type { WireConversationMessage, WireThinkingBlock, WireTurnRequest, WireToolSchema } from '@osmat/protocol';
import {
  consumeSseStream,
  createEmptyWireUsage,
  finalizeWireToolCall,
  type ProtocolParseOutcome,
  type SseParserContext,
} from './wire-sse-parsers.js';

/**
 * Native Google Gemini `/v1beta/models/{model}:streamGenerateContent?alt=sse` protocol adapter.
 * Pure Web-standard isomorphic TypeScript (zero `node:*` / DOM imports).
 * @author Tanner
 */

let globalGeminiCallSeq = 0;

function stripProviderPrefix(modelId: string): string {
  let clean = modelId.trim().replace(/^models\//i, '');
  const idx = clean.indexOf('/');
  if (idx !== -1) {
    clean = clean.slice(idx + 1).trim();
  }
  return clean.replace(/^models\//i, '').trim();
}

export function resolveGeminiStreamUrl(endpointBase: string, modelId: string): string {
  const cleanBase = endpointBase
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '');
  const bareModel = encodeURIComponent(stripProviderPrefix(modelId) || modelId);
  return `${cleanBase}/v1beta/models/${bareModel}:streamGenerateContent?alt=sse`;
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
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content.length > 0) parts.push({ text: msg.content });
      for (const img of msg.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mediaType, data: img.dataBase64 } });
      }
      if (parts.length === 0) parts.push({ text: '' });
      pushOrMerge('user', parts, false);
      idx += 1;
    } else if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (Array.isArray(msg.thinkingBlocks)) {
        for (const tb of msg.thinkingBlocks) {
          if (tb.type === 'thinking' && tb.thoughtSignature) {
            parts.push({
              thought: true,
              text: tb.thinking,
              thoughtSignature: tb.thoughtSignature,
            });
          }
        }
      }
      if (msg.content.length > 0) parts.push({ text: msg.content });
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
        if (tr.images && tr.images.length > 0) {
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
  if (request.maxOutputTokens !== undefined && request.maxOutputTokens > 0) {
    generationConfig.maxOutputTokens = request.maxOutputTokens;
  }
  if (request.model.reasoning && request.effort && request.effort !== 'none') {
    const budget =
      request.effort === 'low' ? 1024 : request.effort === 'medium' ? 4096 : request.effort === 'xhigh' ? 16384 : 8192;
    generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: budget };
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
  let sawAnyCandidate = false;
  let explicitStop = false;

  await consumeSseStream(
    stream,
    (frame) => {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let payload: Record<string, unknown> | undefined;
      try {
        payload = asRecord(JSON.parse(trimmed));
      } catch {
        return;
      }
      if (!payload) return;

      const errObj = asRecord(payload.error);
      if (errObj) {
        outcome.streamError =
          typeof errObj.message === 'string' && errObj.message ? errObj.message : 'Gemini SSE stream error';
        return;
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
        } else if (typeof part.text === 'string' && part.text.length > 0) {
          ctx.markFirstDelta();
          outcome.text += part.text;
          ctx.onEvent?.({ type: 'text_delta', delta: part.text });
        }
        const fc = asRecord(part.functionCall);
        if (fc && typeof fc.name === 'string' && fc.name.length > 0) {
          ctx.markFirstDelta();
          globalGeminiCallSeq += 1;
          const callId =
            typeof fc.id === 'string' && fc.id
              ? fc.id
              : `gemini_call_${globalGeminiCallSeq}_${Date.now().toString(36)}`;
          const argsObj = asRecord(fc.args) ?? {};
          const call = finalizeWireToolCall(callId, fc.name, JSON.stringify(argsObj), argsObj, partThoughtSig);
          outcome.toolCalls.push(call);
          ctx.onEvent?.({ type: 'tool_call_ready', call });
        }
      }

      const finishReason = typeof cand?.finishReason === 'string' ? cand.finishReason : '';
      if (finishReason) {
        explicitStop = true;
        outcome.stopReason =
          finishReason === 'MAX_TOKENS'
            ? 'length'
            : outcome.toolCalls.length > 0
              ? 'tool_use'
              : 'end_turn';
      }

      const usage = asRecord(payload.usageMetadata);
      if (usage) {
        if (typeof usage.promptTokenCount === 'number') outcome.usage.inputTokens = usage.promptTokenCount;
        if (typeof usage.candidatesTokenCount === 'number') outcome.usage.outputTokens = usage.candidatesTokenCount;
        if (typeof usage.cachedContentTokenCount === 'number') {
          outcome.usage.cacheReadTokens = usage.cachedContentTokenCount;
          outcome.usage.cacheInputTokens = outcome.usage.inputTokens;
        }
        ctx.onEvent?.({ type: 'usage', usage: { ...outcome.usage } });
      }
    },
    signal,
    idleTimeoutMs,
  );

  if (thinkingBlocks.length > 0) {
    outcome.thinkingBlocks = thinkingBlocks;
  }
  if (!outcome.streamError && sawAnyCandidate && !explicitStop) {
    outcome.streamError = 'Unexpected EOF: Gemini SSE stream closed before finishReason';
  }
  if (!explicitStop) {
    outcome.stopReason = outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
  }
  return outcome;
}
