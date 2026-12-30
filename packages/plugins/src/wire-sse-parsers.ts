import type { WireStopReason, WireStreamEvent, WireThinkingBlock, WireTokenUsage, WireToolCall } from '@osmat/protocol';
import {
  createOpenRouterReasoningDetailsAccumulator,
  createResponseTextCollector,
  forEachJsonSsePayload,
  formatStructuredWireError,
  guardUsageCount,
} from './wire-protocol-helpers.js';

/**
 * Pure Web-standard (`ReadableStream` + `TextDecoder`) SSE frame reader and
 * multi-protocol stream parsers (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`).
 * Zero `node:*` runtime imports for identical phone-direct-api and cloud-hub execution.
 * @author Tanner
 */

export interface RawSseFrame { event?: string; data: string }
export interface SseParserContext {
  markFirstDelta: () => void;
  onEvent?: (event: WireStreamEvent) => void;
  tools?: readonly { name: string }[];
  onPartialOutcome?: (outcome: ProtocolParseOutcome) => void;
  endpointBase?: string;
}
export interface ProtocolParseOutcome {
  text: string;
  thinking: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  thinkingBlocks?: WireThinkingBlock[];
  toolCalls: WireToolCall[];
  stopReason: WireStopReason;
  usage: WireTokenUsage;
  payloadModel?: string;
  streamError?: string;
}

export function createEmptyWireUsage(): WireTokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nonEmptyStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

export function finalizeWireToolCall(
  id: string,
  name: string,
  rawJson: string,
  fallbackInput?: unknown,
  thoughtSignature?: string,
): WireToolCall {
  const sigField = thoughtSignature ? { thoughtSignature } : {};
  const trimmed = rawJson.trim();
  if (trimmed.length === 0) {
    const fallbackObj = asRecord(fallbackInput);
    return fallbackObj
      ? { id, name, inputJson: JSON.stringify(fallbackObj), input: fallbackObj, ...sigField }
      : { id, name, inputJson: '{}', input: {}, ...sigField };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const obj = asRecord(parsed);
    if (!obj) {
      return { id, name, inputJson: rawJson, input: {}, parseError: 'Tool input must be a JSON object', ...sigField };
    }
    return { id, name, inputJson: rawJson, input: obj, ...sigField };
  } catch (err) {
    return { id, name, inputJson: rawJson, input: {}, parseError: err instanceof Error ? err.message : String(err), ...sigField };
  }
}

export async function consumeSseStream(
  stream: ReadableStream<Uint8Array>,
  onFrame: (frame: RawSseFrame) => void,
  signal?: AbortSignal,
  idleTimeoutMs = 90_000,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  const pendingLineParts: string[] = [];
  let pendingCr = false;
  let currentEvent: string | undefined;
  const dataLines: string[] = [];

  const flushFrame = (): void => {
    const len = dataLines.length;
    if (len > 0) {
      const data = len === 1 ? dataLines[0]! : dataLines.join('\n');
      const event = currentEvent;
      currentEvent = undefined;
      dataLines.length = 0;
      onFrame({ event, data });
    } else {
      currentEvent = undefined;
    }
  };

  const processLine = (line: string): void => {
    if (line.length === 0) return flushFrame();
    if (line.charCodeAt(0) === 58) return; // ':' comment line
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const valStart = colonIdx === -1 ? line.length : (line.charCodeAt(colonIdx + 1) === 32 ? colonIdx + 2 : colonIdx + 1);
    const value = valStart >= line.length ? '' : line.slice(valStart);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') currentEvent = value.trim();
  };

  const emitLine = (segment: string): void => {
    if (pendingLineParts.length > 0) {
      if (segment.length > 0) pendingLineParts.push(segment);
      const fullLine = pendingLineParts.length === 1 ? pendingLineParts[0]! : pendingLineParts.join('');
      pendingLineParts.length = 0;
      processLine(fullLine);
    } else {
      processLine(segment);
    }
  };

  const feedChunk = (decoded: string): void => {
    if (decoded.length === 0) return;
    let start = 0;
    if (pendingCr) {
      pendingCr = false;
      if (decoded.charCodeAt(0) === 10) start = 1;
    }
    for (let i = start; i < decoded.length; i += 1) {
      const ch = decoded.charCodeAt(i);
      if (ch === 10) {
        emitLine(decoded.slice(start, i));
        start = i + 1;
      } else if (ch === 13) {
        emitLine(decoded.slice(start, i));
        if (i + 1 < decoded.length) {
          if (decoded.charCodeAt(i + 1) === 10) i += 1;
        } else {
          pendingCr = true;
        }
        start = i + 1;
      }
    }
    if (start < decoded.length) {
      pendingLineParts.push(decoded.slice(start));
    }
  };

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const readChunkWithWatchdog = async (): Promise<Awaited<ReturnType<typeof reader.read>>> => {
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      return reader.read();
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new DOMException(`SSE stream idle timeout after ${idleTimeoutMs}ms`, 'TimeoutError'));
            void reader.cancel().catch(() => undefined);
          }, idleTimeoutMs);
          if (timer && typeof timer === 'object' && 'unref' in timer) {
            (timer as { unref?: () => void }).unref?.();
          }
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new Error('SSE stream aborted by caller signal');
      }
      const { done, value } = await readChunkWithWatchdog();
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new Error('SSE stream aborted by caller signal');
      }
      if (done) break;
      feedChunk(decoder.decode(value, { stream: true }));
    }
    feedChunk(decoder.decode());
    if (pendingLineParts.length > 0) {
      const remainder = pendingLineParts.length === 1 ? pendingLineParts[0]! : pendingLineParts.join('');
      pendingLineParts.length = 0;
      processLine(remainder);
    }
    flushFrame();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

function createTurnCollector(ctx: SseParserContext) {
  const state: ProtocolParseOutcome = {
    text: '',
    thinking: '',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: createEmptyWireUsage(),
  };
  ctx.onPartialOutcome?.(state);
  let explicitStop = false;

  return {
    state,
    addText(delta: unknown): void {
      if (typeof delta === 'string' && delta.length > 0) {
        ctx.markFirstDelta();
        state.text += delta;
        ctx.onEvent?.({ type: 'text_delta', delta });
      }
    },
    addThinking(delta: unknown): void {
      if (typeof delta === 'string' && delta.length > 0) {
        ctx.markFirstDelta();
        state.thinking += delta;
        ctx.onEvent?.({ type: 'thinking_delta', delta });
      }
    },
    addToolCall(id: string, name: string, rawJson: string, fallbackInput?: unknown): void {
      const call = finalizeWireToolCall(id, name, rawJson, fallbackInput);
      state.toolCalls.push(call);
      ctx.onEvent?.({ type: 'tool_call_ready', call });
    },
    updateUsage(
      inp?: unknown,
      out?: unknown,
      read?: unknown,
      write?: unknown,
      separateCache = false,
      preservePositive = false,
    ): void {
      const rep = state.usage.reported;
      const gInp = guardUsageCount(inp, state.usage.inputTokens, preservePositive, rep);
      const gOut = guardUsageCount(out, state.usage.outputTokens, preservePositive, rep);
      const gRead = guardUsageCount(read, state.usage.cacheReadTokens, preservePositive, rep);
      const gWrite = guardUsageCount(write, state.usage.cacheWriteTokens, preservePositive, rep);
      let hasNumeric = false;
      if (gInp !== undefined) { state.usage.inputTokens = gInp; hasNumeric = true; }
      if (gOut !== undefined) { state.usage.outputTokens = gOut; hasNumeric = true; }
      if (gRead !== undefined) { state.usage.cacheReadTokens = gRead; hasNumeric = true; }
      if (gWrite !== undefined) { state.usage.cacheWriteTokens = gWrite; hasNumeric = true; }
      if (!hasNumeric) return;
      state.usage.reported = true;
      const { inputTokens, cacheReadTokens, cacheWriteTokens } = state.usage;
      const totalPrompt = inputTokens + (separateCache ? cacheReadTokens + cacheWriteTokens : 0);
      state.usage.totalInputTokens = totalPrompt;
      if (gRead !== undefined || gWrite !== undefined || state.usage.cacheInputTokens !== undefined) {
        state.usage.cacheInputTokens = totalPrompt;
      }
      ctx.onEvent?.({ type: 'usage', usage: { ...state.usage } });
    },
    setStop(reason: WireStopReason): void {
      explicitStop = true;
      state.stopReason = reason;
    },
    finish(): ProtocolParseOutcome {
      if (!explicitStop) state.stopReason = state.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
      return state;
    },
  };
}

export async function parseAnthropicMessagesSse(
  stream: ReadableStream<Uint8Array>,
  ctx: SseParserContext,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): Promise<ProtocolParseOutcome> {
  const col = createTurnCollector(ctx);
  const activeTools = new Map<number, { id: string; name: string; chunks: string[]; initialInput?: unknown }>();
  const activeThinking = new Map<number, { thinking: string; signature: string; seq: number }>();
  const orderedThinkingBlocks: Array<{ index: number; seq: number; block: WireThinkingBlock }> = [];
  let thinkingSeq = 0;

  const applyUsage = (rawUsage: unknown, preservePositive = false): void => {
    const u = asRecord(rawUsage);
    if (!u) return;
    col.updateUsage(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, true, preservePositive);
  };

  let sawAnyFrame = false;
  let sawTerminalStop = false;

  try {
    await consumeSseStream(stream, (frame) => {
      if (frame.event === 'ping') return;
      forEachJsonSsePayload(frame.data, (payload) => {
        const ev = nonEmptyStr(payload.type) || frame.event;
        if (ev === 'ping') return;
        sawAnyFrame = true;
        const idx = typeof payload.index === 'number' ? payload.index : 0;

        if (ev === 'message_start') {
          const msg = asRecord(payload.message);
          if (nonEmptyStr(msg?.model)) col.state.payloadModel = String(msg?.model);
          applyUsage(msg?.usage);
        } else if (ev === 'content_block_start') {
          const block = asRecord(payload.content_block);
          if (block?.type === 'text') col.addText(block.text);
          else if (block?.type === 'thinking') {
            const initThinking = typeof block.thinking === 'string' ? block.thinking : '';
            const initSig = typeof block.signature === 'string' ? block.signature : '';
            activeThinking.set(idx, { thinking: initThinking, signature: initSig, seq: thinkingSeq++ });
            col.addThinking(initThinking);
          } else if (block?.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
            col.state.redactedThinking = block.data;
            orderedThinkingBlocks.push({
              index: idx,
              seq: thinkingSeq++,
              block: { type: 'redacted_thinking', data: block.data },
            });
          } else if (block?.type === 'tool_use') {
            ctx.markFirstDelta();
            activeTools.set(idx, {
              id: nonEmptyStr(block.id, `toolu_${idx}`),
              name: nonEmptyStr(block.name, 'unknown'),
              chunks: [],
              initialInput: block.input,
            });
          }
        } else if (ev === 'content_block_delta') {
          const delta = asRecord(payload.delta);
          if (delta?.type === 'text_delta') col.addText(delta.text);
          else if (delta?.type === 'thinking_delta') {
            col.addThinking(delta.thinking);
            if (typeof delta.thinking === 'string') {
              const tb = activeThinking.get(idx);
              if (tb) tb.thinking += delta.thinking;
            }
          } else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
            const tb = activeThinking.get(idx);
            if (tb) {
              tb.signature += delta.signature;
            } else if (!col.state.thinkingSignature) {
              col.state.thinkingSignature = delta.signature;
            }
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            ctx.markFirstDelta();
            activeTools.get(idx)?.chunks.push(delta.partial_json);
          }
        } else if (ev === 'content_block_stop') {
          const pendingThinking = activeThinking.get(idx);
          if (pendingThinking) {
            activeThinking.delete(idx);
            orderedThinkingBlocks.push({
              index: idx,
              seq: pendingThinking.seq,
              block: {
                type: 'thinking',
                thinking: pendingThinking.thinking,
                ...(pendingThinking.signature ? { signature: pendingThinking.signature } : {}),
              },
            });
          }
          const pending = activeTools.get(idx);
          if (pending) {
            activeTools.delete(idx);
            col.addToolCall(pending.id, pending.name, pending.chunks.join(''), pending.initialInput);
          }
        } else if (ev === 'message_delta') {
          const sr = asRecord(payload.delta)?.stop_reason;
          if (typeof sr === 'string') {
            sawTerminalStop = true;
            if (sr === 'refusal') {
              if (!col.state.streamError) {
                col.state.streamError = 'Anthropic stream refused response (stop_reason: refusal)';
              }
              col.setStop('error');
            } else {
              col.setStop(
                sr === 'max_tokens' || sr === 'model_context_window_exceeded'
                  ? 'length'
                  : sr === 'tool_use'
                    ? 'tool_use'
                    : 'end_turn',
              );
            }
          }
          applyUsage(payload.usage, true);
        } else if (ev === 'message_stop') {
          sawTerminalStop = true;
        } else if (ev === 'error') {
          col.state.streamError =
            formatStructuredWireError(asRecord(payload.error), nonEmptyStr(payload.message)) ||
            'Anthropic SSE stream error';
        }
      });
    }, signal, idleTimeoutMs);
  } finally {
    for (const [idx, tb] of activeThinking) {
      orderedThinkingBlocks.push({
        index: idx,
        seq: tb.seq,
        block: {
          type: 'thinking',
          thinking: tb.thinking,
          ...(tb.signature ? { signature: tb.signature } : {}),
        },
      });
    }
    if (orderedThinkingBlocks.length > 0) {
      orderedThinkingBlocks.sort((a, b) => (a.index - b.index) || (a.seq - b.seq));
      col.state.thinkingBlocks = orderedThinkingBlocks.map((entry) => entry.block);
      if (!col.state.thinkingSignature) {
        for (const entry of orderedThinkingBlocks) {
          if (entry.block.type === 'thinking' && entry.block.signature) {
            col.state.thinkingSignature = entry.block.signature;
            break;
          }
        }
      }
    }
  }

  if (!col.state.streamError && !sawAnyFrame) {
    col.state.streamError = 'Unexpected EOF: Anthropic SSE stream closed with no events';
    col.setStop('error');
  } else if (!col.state.streamError && (activeTools.size > 0 || !sawTerminalStop)) {
    col.state.streamError = 'Unexpected EOF: Anthropic SSE stream closed before terminal event';
    col.setStop('error');
  }
  if (!col.state.streamError) {
    for (const [, p] of activeTools) col.addToolCall(p.id, p.name, p.chunks.join(''), p.initialInput);
  }
  return col.finish();
}

export async function parseOpenAiResponsesSse(
  stream: ReadableStream<Uint8Array>,
  ctx: SseParserContext,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): Promise<ProtocolParseOutcome> {
  const col = createTurnCollector(ctx);
  const emittedIds = new Set<string>();
  const callIdByItemId = new Map<string, string>();
  const fallbackCallIdByIdx = new Map<number, string>();
  interface PendingResponseToolItem {
    keys: string[];
    callId: string;
    name: string;
    initialArgs: string;
    doneArgs?: string;
    chunks: string[];
  }
  const pendingItems = new Map<string, PendingResponseToolItem>();
  const messages = createResponseTextCollector(col.addText);
  let sawAnyFrame = false;
  let sawResponseLifecycleStart = false;
  let sawResponseTerminal = false;

  const emitOnce = (callId: string, name: string, rawArgs: string): void => {
    if (emittedIds.has(callId)) return;
    emittedIds.add(callId);
    col.addToolCall(callId, name, rawArgs);
  };

  const resolveToolArgs = (itemArgsRaw: unknown, pending?: PendingResponseToolItem): string => {
    const itemArgs = nonEmptyStr(itemArgsRaw);
    const itemTrimmed = itemArgs.trim();
    const doneArgsRaw = pending?.doneArgs ?? '';
    const doneTrimmed = doneArgsRaw.trim();
    const streamedRaw = pending?.chunks.join('') ?? '';
    const streamedTrimmed = streamedRaw.trim();
    const initArgs = pending?.initialArgs ?? '';
    if (itemTrimmed && (itemTrimmed !== '{}' || (!doneTrimmed && !streamedTrimmed))) {
      return itemArgs;
    }
    if (doneTrimmed) return doneArgsRaw;
    if (streamedTrimmed) return streamedRaw;
    if (itemTrimmed) return itemArgs;
    if (initArgs.trim()) return initArgs;
    return '{}';
  };

  const resolvePendingItem = (
    itemIdRaw: unknown,
    outputIdxRaw: unknown,
    allowSingleFallback = true,
  ): PendingResponseToolItem | undefined => {
    const idKey = nonEmptyStr(itemIdRaw);
    if (idKey && pendingItems.has(idKey)) return pendingItems.get(idKey);
    if (typeof outputIdxRaw === 'number' && pendingItems.has(`idx_${outputIdxRaw}`)) {
      return pendingItems.get(`idx_${outputIdxRaw}`);
    }
    if (!allowSingleFallback || idKey || typeof outputIdxRaw === 'number') return undefined;
    const uniquePending = new Set(pendingItems.values());
    return uniquePending.size === 1 ? uniquePending.values().next().value : undefined;
  };

  await consumeSseStream(stream, (frame) => {
    forEachJsonSsePayload(frame.data, (payload) => {
      sawAnyFrame = true;
      const ev = nonEmptyStr(payload.type) || frame.event || '';

    if (ev === 'response.output_text.delta' || ev === 'response.refusal.delta') messages.delta(payload);
    else if (ev === 'response.reasoning_summary_text.delta' || ev === 'response.reasoning_text.delta') col.addThinking(payload.delta);
    else if (ev === 'response.output_item.added') {
      const item = asRecord(payload.item);
      if (item?.type === 'function_call') {
        ctx.markFirstDelta();
        const itemId = nonEmptyStr(item.id);
        const idxNum = typeof payload.output_index === 'number' ? payload.output_index : col.state.toolCalls.length + pendingItems.size;
        const keys = [itemId, `idx_${idxNum}`].filter(Boolean);
        const callId = nonEmptyStr(item.call_id) || itemId || `call_${idxNum}`;
        if (itemId) callIdByItemId.set(itemId, callId);
        const init = nonEmptyStr(item.arguments);
        const entry: PendingResponseToolItem = {
          keys,
          callId,
          name: nonEmptyStr(item.name, 'unknown'),
          initialArgs: init,
          chunks: [],
        };
        for (const k of keys) pendingItems.set(k, entry);
      }
    } else if (ev === 'response.function_call_arguments.delta' && typeof payload.delta === 'string') {
      ctx.markFirstDelta();
      resolvePendingItem(payload.item_id, payload.output_index)?.chunks.push(payload.delta);
    } else if (ev === 'response.function_call_arguments.done') {
      ctx.markFirstDelta();
      const pending = resolvePendingItem(payload.item_id, payload.output_index);
      const args = nonEmptyStr(payload.arguments);
      if (pending && args) pending.doneArgs = args;
    } else if (ev === 'response.output_item.done') {
      const item = asRecord(payload.item);
      if (item?.type === 'message') messages.complete(item, payload.output_index);
      else if (item?.type === 'function_call') {
        ctx.markFirstDelta();
        const itemId = nonEmptyStr(item.id);
        const pending = resolvePendingItem(item.id, payload.output_index);
        if (pending) {
          for (const k of pending.keys) pendingItems.delete(k);
        }
        const idxNum = typeof payload.output_index === 'number' ? payload.output_index : col.state.toolCalls.length;
        const callId =
          nonEmptyStr(item.call_id) ||
          pending?.callId ||
          (itemId ? callIdByItemId.get(itemId) : undefined) ||
          itemId ||
          fallbackCallIdByIdx.get(idxNum) ||
          `call_${idxNum}`;
        if (itemId) callIdByItemId.set(itemId, callId);
        fallbackCallIdByIdx.set(idxNum, callId);
        emitOnce(callId, nonEmptyStr(item.name) || pending?.name || 'unknown', resolveToolArgs(item.arguments, pending));
      }
    } else if (ev === 'response.completed' || ev === 'response.incomplete') {
      sawResponseTerminal = true;
      const resp = asRecord(payload.response) ?? payload;
      if (nonEmptyStr(resp.model)) col.state.payloadModel = String(resp.model);
      if (Array.isArray(resp.output)) {
        for (let outIdx = 0; outIdx < resp.output.length; outIdx += 1) {
          const item = asRecord(resp.output[outIdx]);
          if (item?.type === 'function_call') {
            const itemId = nonEmptyStr(item.id);
            const pending = resolvePendingItem(item.id, outIdx, false);
            const cid =
              nonEmptyStr(item.call_id) ||
              pending?.callId ||
              (itemId ? callIdByItemId.get(itemId) : undefined) ||
              itemId ||
              fallbackCallIdByIdx.get(outIdx) ||
              `call_${outIdx}`;
            if (emittedIds.has(cid)) continue;
            if (pending) {
              for (const k of pending.keys) pendingItems.delete(k);
            }
            if (itemId) callIdByItemId.set(itemId, cid);
            fallbackCallIdByIdx.set(outIdx, cid);
            emitOnce(cid, nonEmptyStr(item.name) || pending?.name || 'unknown', resolveToolArgs(item.arguments, pending));
          } else if (item?.type === 'message') {
            messages.complete(item, outIdx);
          }
        }
      }
      pendingItems.clear();
      const u = asRecord(resp.usage);
      if (u) {
        const details = asRecord(u.input_tokens_details);
        col.updateUsage(u.input_tokens, u.output_tokens, details?.cached_tokens, details?.cache_write_tokens);
      }
      const status = nonEmptyStr(resp.status, ev === 'response.incomplete' ? 'incomplete' : 'completed');
      const incompleteReason = nonEmptyStr(asRecord(resp.incomplete_details)?.reason);
      if (status === 'incomplete' && incompleteReason === 'content_filter') {
        if (!col.state.streamError) {
          col.state.streamError = 'OpenAI Responses stream blocked by content_filter';
        }
        col.setStop('error');
      } else {
        col.setStop(status === 'incomplete' ? 'length' : col.state.toolCalls.length > 0 ? 'tool_use' : 'end_turn');
      }
    } else if (ev === 'response.cancelled' || ev === 'response.failed' || ev === 'error') {
      sawResponseTerminal = true;
      pendingItems.clear();
      const resp = asRecord(payload.response) ?? payload;
      if (nonEmptyStr(resp.model)) col.state.payloadModel = String(resp.model);
      const u = asRecord(resp.usage);
      if (u) {
        const details = asRecord(u.input_tokens_details);
        col.updateUsage(u.input_tokens, u.output_tokens, details?.cached_tokens, details?.cache_write_tokens);
      }
      const errObj = asRecord(resp.error) ?? asRecord(payload.error);
      const fallback = ev === 'response.cancelled' ? 'OpenAI Responses stream cancelled' : 'OpenAI Responses SSE error';
      col.state.streamError = formatStructuredWireError(errObj, nonEmptyStr(payload.message)) || fallback;
      if (ev !== 'response.cancelled') col.setStop('error');
    } else if (ev === 'response.created' || ev === 'response.in_progress') {
      sawResponseLifecycleStart = true;
      const model = asRecord(payload.response)?.model;
      if (nonEmptyStr(model)) col.state.payloadModel = String(model);
    }
    }, () => { if (!sawResponseLifecycleStart) sawResponseTerminal = true; });
  }, signal, idleTimeoutMs);

  if (!col.state.streamError && !sawAnyFrame) {
    col.state.streamError = 'Unexpected EOF: OpenAI Responses SSE stream closed with no events';
    col.setStop('error');
  } else if (!col.state.streamError && (pendingItems.size > 0 || !sawResponseTerminal)) {
    col.state.streamError = 'Unexpected EOF: OpenAI Responses SSE stream closed before terminal event';
    col.setStop('error');
  }
  return col.finish();
}

export async function parseOpenAiCompletionsSse(
  stream: ReadableStream<Uint8Array>,
  ctx: SseParserContext,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): Promise<ProtocolParseOutcome> {
  const col = createTurnCollector(ctx);
  const reasoningDetails = createOpenRouterReasoningDetailsAccumulator(ctx.endpointBase);
  const accumulators = new Map<number, { id: string; name: string; argChunks: string[]; emitted: boolean }>();
  const byId = new Map<string, number>();
  const byIndex = new Map<number, number>();
  const positions: number[] = [];
  let activeSlot = 0;
  let nextSlot = 0;
  let unflushedCount = 0;
  let sawAnyFrame = false;
  let sawFinishOrDone = false;

  const flushTools = (): void => {
    if (unflushedCount === 0) return;
    const entries = accumulators.size === 1
      ? Array.from(accumulators.entries())
      : Array.from(accumulators.entries()).sort(([a], [b]) => a - b);
    for (const [idx, acc] of entries) {
      if (acc.emitted) continue;
      acc.emitted = true;
      unflushedCount -= 1;
      const args = acc.argChunks.length === 0 ? '' : acc.argChunks.length === 1 ? acc.argChunks[0]! : acc.argChunks.join('');
      col.addToolCall(acc.id || `call_${idx}`, acc.name || 'unknown', args);
    }
  };

  try {
    await consumeSseStream(stream, (frame) => {
      forEachJsonSsePayload(
        frame.data,
        (payload) => {
          sawAnyFrame = true;
    if (payload.error !== undefined && payload.error !== null) {
      const errObj = asRecord(payload.error);
      col.state.streamError =
        formatStructuredWireError(errObj, nonEmptyStr(payload.error)) || 'Chat completions stream error';
      return;
    }
    if (nonEmptyStr(payload.model)) col.state.payloadModel = String(payload.model);

    const choice = Array.isArray(payload.choices) ? asRecord(payload.choices[0]) : undefined;
    const delta = asRecord(choice?.delta);
    if (delta) {
      const plainThinking = nonEmptyStr(delta.reasoning_content) || nonEmptyStr(delta.reasoning);
      const detailThinking = Array.isArray(delta.reasoning_details)
        ? reasoningDetails.push(delta.reasoning_details)
        : '';
      col.addThinking(plainThinking || detailThinking);
      col.addText(delta.content);
      col.addText(delta.refusal);
      if (Array.isArray(delta.tool_calls)) {
        ctx.markFirstDelta();
        for (let arrPos = 0; arrPos < delta.tool_calls.length; arrPos += 1) {
          const tc = asRecord(delta.tool_calls[arrPos]);
          if (!tc) continue;
          const explicitIdx = typeof tc.index === 'number' ? tc.index : undefined;
          const incomingId = nonEmptyStr(tc.id);
          // A provider can add an explicit index after the first named delta.
          const position = positions[arrPos] ?? arrPos;
          let idx = byId.get(incomingId) ?? (explicitIdx !== undefined
            ? byIndex.get(explicitIdx) ?? explicitIdx
            : delta.tool_calls.length === 1 && !incomingId ? activeSlot : position);
          const occupied = accumulators.get(idx)?.id;
          if (incomingId && occupied && occupied !== incomingId) idx = nextSlot;
          nextSlot = Math.max(nextSlot, idx + 1);
          if (incomingId) byId.set(incomingId, idx);
          if (explicitIdx !== undefined) byIndex.set(explicitIdx, idx);
          positions[arrPos] = idx;
          activeSlot = idx;
          let acc = accumulators.get(idx);
          if (!acc) {
            acc = { id: '', name: '', argChunks: [], emitted: false };
            accumulators.set(idx, acc);
            unflushedCount += 1;
          }
          if (incomingId) acc.id = incomingId;
          const fn = asRecord(tc.function);
          if (typeof fn?.name === 'string' && fn.name.length > 0) {
            const combined = acc.name + fn.name;
            const cumulative = fn.name.startsWith(acc.name) &&
              !ctx.tools?.some(tool => tool.name === combined && tool.name !== fn.name);
            acc.name = cumulative ? fn.name : combined;
          }
          if (typeof fn?.arguments === 'string' && fn.arguments.length > 0) acc.argChunks.push(fn.arguments);
        }
      }
    }

    const fr = nonEmptyStr(choice?.finish_reason);
    if (fr) {
      sawFinishOrDone = true;
      if (fr === 'content_filter' || fr === 'error') {
        if (!col.state.streamError) {
          col.state.streamError = fr === 'content_filter'
            ? 'Chat Completions stream blocked by content_filter'
            : 'Chat Completions stream terminated with finish_reason "error"';
        }
        col.setStop('error');
      } else {
        if (!col.state.streamError) flushTools();
        col.setStop(
          fr === 'length'
            ? 'length'
            : fr === 'tool_calls' || fr === 'function_call' || col.state.toolCalls.length > 0
              ? 'tool_use'
              : 'end_turn',
        );
      }
    }

    const u = asRecord(payload.usage);
    if (u) {
      const promptDetails = asRecord(u.prompt_tokens_details);
      const hit = promptDetails?.cached_tokens ?? u.prompt_cache_hit_tokens;
      const write = promptDetails?.cache_write_tokens ?? u.cache_write_tokens ?? u.prompt_cache_write_tokens;
      const miss = typeof u.prompt_cache_miss_tokens === 'number' ? u.prompt_cache_miss_tokens : undefined;
      const total = u.prompt_tokens ?? (
        typeof hit === 'number' && miss !== undefined
          ? hit + miss
          : miss !== undefined
            ? miss
            : typeof hit === 'number'
              ? hit
              : undefined
      );
      col.updateUsage(total, u.completion_tokens, hit, write, false, true);
    }
      },
      () => {
        sawAnyFrame = true;
        sawFinishOrDone = true;
        if (!col.state.streamError) flushTools();
      },
    );
  }, signal, idleTimeoutMs);
  } finally {
    const finalizedReasoning = reasoningDetails.finalize();
    if (finalizedReasoning) {
      col.state.thinkingBlocks = finalizedReasoning.thinkingBlocks;
      if (finalizedReasoning.thinkingSignature) col.state.thinkingSignature = finalizedReasoning.thinkingSignature;
      if (finalizedReasoning.redactedThinking) col.state.redactedThinking = finalizedReasoning.redactedThinking;
    }
  }
  if (!col.state.streamError && !sawAnyFrame) {
    col.state.streamError = 'Unexpected EOF: Chat Completions SSE stream closed with no events';
    col.setStop('error');
  } else if (!col.state.streamError && !sawFinishOrDone) {
    col.state.streamError = 'Unexpected EOF: Chat Completions SSE stream closed before finish_reason or [DONE]';
    col.setStop('error');
  }
  if (!col.state.streamError) flushTools();
  return col.finish();
}
