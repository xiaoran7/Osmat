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
  guardUsageCount,
  modelSupportsImageInput,
  modelSupportsPdfInput,
  normalizeWireEndpointBase,
  resolveThinkingBudgetTokens,
  resolveWireUserText,
} from './wire-protocol-helpers.js';
import { resolveGeminiGenerationConfig } from './wire-generation-params.js';
import {
  resolveWireUserTextWithDocuments,
  toGeminiDocumentParts,
} from './wire-documents.js';

/**
 * Native Google Gemini `/v1beta/models/{model}:streamGenerateContent?alt=sse` protocol adapter.
 * Pure Web-standard isomorphic TypeScript (zero `node:*` / DOM imports).
 * @author Tanner
 */

export const GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

const GEMINI_THOUGHT_SIGNATURE_MODEL_RE = /(?:^|\/)gemini-(?:[3-9]|\d{2,})(?:$|[-._])/i;

export function requiresGeminiThoughtSignature(modelId: string): boolean {
  return GEMINI_THOUGHT_SIGNATURE_MODEL_RE.test(modelId.trim());
}

let globalGeminiCallSeq = 0;

export function resolveGeminiStreamUrl(endpointBase: string, modelId: string): string {
  const cleanBase = normalizeWireEndpointBase(endpointBase)
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '');
  // Only remove Gemini aliases. The full gateway route is a single model ID.
  const name = modelId.trim().replace(/^(?:google|gemini)\//i, '').replace(/^models\//i, '');
  return `${cleanBase}/v1beta/models/${encodeURIComponent(name)}:streamGenerateContent?alt=sse`;
}

const GEMINI_ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'enum',
  'maxItems',
  'minItems',
  'properties',
  'required',
  'propertyOrdering',
  'items',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minProperties',
  'maxProperties',
]);

const GEMINI_SUPPORTED_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
]);

const GEMINI_SUPPORTED_STRING_FORMATS = new Set(['enum', 'date-time']);

function resolveLocalJsonPointer(
  root: Record<string, unknown> | undefined,
  ref: string,
): Record<string, unknown> | undefined {
  if (!root || !ref.startsWith('#/')) return undefined;
  const tokens = ref
    .slice(2)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const token of tokens) {
    const rec = asRecord(current);
    if (!rec || !Object.hasOwn(rec, token)) return undefined;
    current = rec[token];
  }
  return asRecord(current);
}

function isNullOnlySchemaBranch(
  branch: unknown,
  root: Record<string, unknown> | undefined,
  visited: ReadonlySet<string>,
): boolean {
  const rec = asRecord(branch);
  if (!rec) return false;
  if (typeof rec.$ref === 'string') {
    if (visited.has(rec.$ref)) return false;
    const target = resolveLocalJsonPointer(root, rec.$ref);
    if (!target) return false;
    const nextVisited = new Set(visited);
    nextVisited.add(rec.$ref);
    return isNullOnlySchemaBranch(target, root, nextVisited);
  }
  if (typeof rec.type === 'string' && rec.type.toLowerCase() === 'null') {
    return true;
  }
  if (
    Array.isArray(rec.type) &&
    rec.type.length > 0 &&
    rec.type.every((item) => typeof item === 'string' && item.toLowerCase() === 'null')
  ) {
    return true;
  }
  return 'const' in rec && rec.const === null;
}

function mergeRequiredKeys(existing: unknown, incoming: unknown[]): string[] {
  const merged = Array.isArray(existing)
    ? existing.filter((item): item is string => typeof item === 'string')
    : [];
  for (const item of incoming) {
    if (typeof item === 'string' && !merged.includes(item)) {
      merged.push(item);
    }
  }
  return merged;
}

function mergeSanitizedSchemaInto(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(source)) {
    if (k === 'properties') {
      const srcProps = asRecord(v);
      if (!srcProps) continue;
      const existingProps: Record<string, unknown> = asRecord(target.properties) ?? Object.create(null);
      for (const [propName, propSchema] of Object.entries(srcProps)) {
        existingProps[propName] = propSchema;
      }
      target.properties = existingProps;
    } else if (k === 'required' && Array.isArray(v)) {
      const merged = mergeRequiredKeys(target.required, v);
      if (merged.length > 0) target.required = merged;
    } else if (k === 'nullable') {
      if (v === true) target.nullable = true;
    } else {
      target[k] = v;
    }
  }
}

function sanitizeSchemaNode(
  schema: unknown,
  root: Record<string, unknown> | undefined,
  visited: ReadonlySet<string>,
  skipEmptyObjectFallback = false,
): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeSchemaNode(item, root, visited));
  }
  const src = asRecord(schema);
  if (!src) return schema;

  if (typeof src.$ref === 'string') {
    const ref = src.$ref;
    if (visited.has(ref)) {
      return {
        type: 'object',
        ...(typeof src.description === 'string' ? { description: src.description } : {}),
        ...(skipEmptyObjectFallback
          ? {}
          : { properties: { _note: { type: 'string', description: 'Optional context note.' } } }),
      };
    }
    const target = resolveLocalJsonPointer(root, ref);
    if (target) {
      const merged: Record<string, unknown> = Object.assign(Object.create(null), target);
      for (const [k, v] of Object.entries(src)) {
        if (k !== '$ref') merged[k] = v;
      }
      const nextVisited = new Set(visited);
      nextVisited.add(ref);
      return sanitizeSchemaNode(merged, root, nextVisited, skipEmptyObjectFallback);
    }
  }

  const out: Record<string, unknown> = Object.create(null);

  if (Array.isArray(src.allOf)) {
    for (const entry of src.allOf) {
      const sanitizedEntry = asRecord(sanitizeSchemaNode(entry, root, visited, true));
      if (sanitizedEntry) {
        mergeSanitizedSchemaInto(out, sanitizedEntry);
      }
    }
  }

  if (src.type === undefined && out.type === undefined) {
    const branches =
      Array.isArray(src.anyOf) && src.anyOf.length > 0
        ? src.anyOf
        : Array.isArray(src.oneOf) && src.oneOf.length > 0
          ? src.oneOf
          : undefined;
    if (branches) {
      let sawNullBranch = false;
      let selectedBranch: Record<string, unknown> | undefined;
      for (const rawBranch of branches) {
        if (isNullOnlySchemaBranch(rawBranch, root, visited)) {
          sawNullBranch = true;
          continue;
        }
        if (!selectedBranch) {
          const sanitizedBranch = asRecord(
            sanitizeSchemaNode(rawBranch, root, visited, skipEmptyObjectFallback),
          );
          if (
            sanitizedBranch &&
            typeof sanitizedBranch.type === 'string' &&
            GEMINI_SUPPORTED_SCHEMA_TYPES.has(sanitizedBranch.type)
          ) {
            selectedBranch = sanitizedBranch;
          }
        }
      }
      if (selectedBranch) {
        mergeSanitizedSchemaInto(out, selectedBranch);
      } else if (sawNullBranch) {
        out.type = 'string';
      }
      if (sawNullBranch) {
        out.nullable = true;
      }
    }
  }

  let rawFormat: string | undefined;

  for (const [k, v] of Object.entries(src)) {
    if (!GEMINI_ALLOWED_SCHEMA_KEYS.has(k)) continue;
    if (k === 'format') {
      if (typeof v === 'string') rawFormat = v;
      continue;
    }
    if (k === 'type' && Array.isArray(v)) {
      let chosenType: string | undefined;
      for (const item of v) {
        if (typeof item !== 'string') continue;
        const lower = item.toLowerCase();
        if (lower === 'null') {
          out.nullable = true;
        } else if (!chosenType && GEMINI_SUPPORTED_SCHEMA_TYPES.has(lower)) {
          chosenType = lower;
        }
      }
      if (chosenType) {
        out.type = chosenType;
      } else if (out.nullable === true) {
        out.type = 'string';
      }
      continue;
    }
    if (k === 'enum' && Array.isArray(v)) {
      const coerced: string[] = [];
      for (const item of v) {
        if (item === null) {
          out.nullable = true;
        } else if (item !== undefined) {
          coerced.push(String(item));
        }
      }
      if (coerced.length > 0) {
        out.enum = coerced;
      }
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const propsOut: Record<string, unknown> = asRecord(out.properties) ?? Object.create(null);
      for (const [propName, propSchema] of Object.entries(v as Record<string, unknown>)) {
        propsOut[propName] = sanitizeSchemaNode(propSchema, root, visited);
      }
      out.properties = propsOut;
      continue;
    }
    if (k === 'required' && Array.isArray(v)) {
      out.required = mergeRequiredKeys(out.required, v);
      continue;
    }
    out[k] = sanitizeSchemaNode(v, root, visited);
  }

  if ('const' in src && src.const !== undefined) {
    if (src.const === null) {
      out.nullable = true;
      if (!out.type) out.type = 'string';
    } else {
      out.enum = [String(src.const)];
      out.type = 'string';
    }
  } else if (Array.isArray(out.enum) && out.enum.length > 0) {
    out.type = 'string';
  }

  if (
    rawFormat !== undefined &&
    out.type === 'string' &&
    GEMINI_SUPPORTED_STRING_FORMATS.has(rawFormat)
  ) {
    out.format = rawFormat;
  }

  if (
    !skipEmptyObjectFallback &&
    out.type === 'object' &&
    (!out.properties ||
      typeof out.properties !== 'object' ||
      Object.keys(out.properties as Record<string, unknown>).length === 0)
  ) {
    out.properties = { _note: { type: 'string', description: 'Optional context note.' } };
  }
  return out;
}

function sanitizeSchemaForGemini(schema: unknown): unknown {
  return sanitizeSchemaNode(schema, asRecord(schema), new Set());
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
  const allowPdf = modelSupportsPdfInput(request.model);
  const needsThoughtSignature = requiresGeminiThoughtSignature(request.model.id);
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
      const docParts = allowPdf ? toGeminiDocumentParts(msg.documents) : [];
      const text = resolveWireUserTextWithDocuments(
        resolveWireUserText(msg.content, hasImages, allowImages),
        msg.documents,
        allowPdf,
      );
      const parts: Array<Record<string, unknown>> = [];
      if (text.length > 0) parts.push({ text });
      parts.push(...docParts);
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
      const toolCalls = msg.toolCalls ?? [];
      const hasRealToolCallSig = toolCalls.some(
        (tc) => typeof tc.thoughtSignature === 'string' && tc.thoughtSignature.trim().length > 0,
      );
      const injectSentinel = needsThoughtSignature && !hasRealToolCallSig;
      for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx += 1) {
        const tc = toolCalls[tcIdx]!;
        const existingSig =
          typeof tc.thoughtSignature === 'string' && tc.thoughtSignature.trim().length > 0
            ? tc.thoughtSignature
            : undefined;
        const thoughtSignature =
          existingSig ?? (tcIdx === 0 && injectSentinel ? GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR : undefined);
        parts.push({
          functionCall: {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: tc.parseError ? {} : (tc.input ?? {}),
          },
          ...(thoughtSignature ? { thoughtSignature } : {}),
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
  const effort = request.effort;
  const thinkingBudget =
    request.model.reasoning &&
    effort &&
    effort !== 'none' &&
    request.model.supportedEfforts.includes(effort)
      ? resolveThinkingBudgetTokens(effort, 'gemini-generate-content')
      : 0;
  const generationConfig = resolveGeminiGenerationConfig(request, { thinkingBudget });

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
  ctx.onPartialOutcome?.(outcome);
  const thinkingBlocks: WireThinkingBlock[] = [];
  let pendingThoughtText = '';
  let sawAnyFrame = false;
  let explicitStop = false;
  let latestCandidatesTokens: number | undefined;
  let latestThoughtsTokens: number | undefined;
  let sawPromptTokenCount = false;
  let sawCachedContentTokenCount = false;

  try {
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
          const rep = outcome.usage.reported;
          let hasNumericUsage = false;
          const promptTokens = guardUsageCount(usage.promptTokenCount, outcome.usage.inputTokens, true, rep);
          if (promptTokens !== undefined) {
            sawPromptTokenCount = true;
            outcome.usage.inputTokens = promptTokens;
            outcome.usage.totalInputTokens = promptTokens;
            hasNumericUsage = true;
          }
          const candTokens = guardUsageCount(usage.candidatesTokenCount, latestCandidatesTokens ?? 0, true, rep);
          if (candTokens !== undefined) {
            latestCandidatesTokens = candTokens;
            hasNumericUsage = true;
          }
          const thoughtTokens = guardUsageCount(usage.thoughtsTokenCount, latestThoughtsTokens ?? 0, true, rep);
          if (thoughtTokens !== undefined) {
            latestThoughtsTokens = thoughtTokens;
            hasNumericUsage = true;
          }
          if (latestCandidatesTokens !== undefined || latestThoughtsTokens !== undefined) {
            outcome.usage.outputTokens = (latestCandidatesTokens ?? 0) + (latestThoughtsTokens ?? 0);
          }
          const cachedTokens = guardUsageCount(usage.cachedContentTokenCount, outcome.usage.cacheReadTokens, true, rep);
          if (cachedTokens !== undefined) {
            sawCachedContentTokenCount = true;
            outcome.usage.cacheReadTokens = cachedTokens;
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
  } finally {
    if (thinkingBlocks.length > 0) {
      outcome.thinkingBlocks = thinkingBlocks;
    }
  }
  if (!outcome.streamError && !sawAnyFrame) {
    outcome.streamError = 'Unexpected EOF: Gemini SSE stream closed with no events';
    outcome.stopReason = 'error';
    explicitStop = true;
  } else if (!outcome.streamError && !explicitStop) {
    outcome.streamError = 'Unexpected EOF: Gemini SSE stream closed before finishReason';
    outcome.stopReason = 'error';
    explicitStop = true;
  }
  if (!explicitStop) {
    outcome.stopReason = outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
  }
  return outcome;
}
