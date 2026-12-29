/**
 * Stateful per-call ACP stream projection and private-memory redaction guard (`acp-stream-guard.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Tracks per-`toolCallId` memory taint across `tool_start`, chunked `tool_output_delta` (with a
 * bounded 128-char cross-chunk overlap window), and `tool_end`.
 * Author: Tanner
 */
import type { ResolvedHarnessMode, RunStreamSseEvent, SessionTreeEntry } from '@osmat/protocol';
import {
  buildRedactedMemoryEnvelope,
  findReferencedMemoryTarget,
  formatTaintedToolContentForAcp,
  formatToolContentForAcp,
  isMemoryBearingPayload,
  isMemoryToolName,
  normalizeKnownMemoryTarget,
  redactMemoryToolInput,
} from './acp-memory-redaction.js';
import type { AcpHistoryItem, AcpUpdateKind } from './acp-server.js';
import { appendLoopEntriesToAcpHistory } from './acp-session-helpers.js';

const CROSS_CHUNK_TAIL_CHARS = 128;
const CROSS_CHUNK_HEAD_SCAN_CHARS = 256;

export type AcpPushUpdateFn = (sessionUpdate: AcpUpdateKind, extra: Record<string, unknown>) => void;

export interface AcpLoopStreamGuard {
  onLoopEvent(ev: RunStreamSseEvent): void;
  onEntry(entry: SessionTreeEntry): void;
  snapshot(): AcpHistoryItem[];
  entries: SessionTreeEntry[];
  partial(): SessionTreeEntry | undefined;
  clear(): void;
}

function extractEnvelopeMemoryTarget(val: unknown): 'MEMORY.md' | 'USER.md' | undefined {
  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    if (rec.redacted === true) return normalizeKnownMemoryTarget(rec.name);
  }
  return undefined;
}

export function createAcpLoopStreamGuard(
  pushUpdate: AcpPushUpdateFn, resolvedMode: ResolvedHarnessMode = 'pi-sovereign', fallbackModelId = '',
): AcpLoopStreamGuard {
  const entries: SessionTreeEntry[] = [];
  let pending: SessionTreeEntry | undefined;
  const partial = () => pending?.content || pending?.thinking ? pending : undefined;
  const taintedCalls = new Set<string>();
  const taintedTargets = new Map<string, 'MEMORY.md' | 'USER.md'>();
  const tailByCallId = new Map<string, string>();

  const markTainted = (callId: string, target?: 'MEMORY.md' | 'USER.md'): void => {
    taintedCalls.add(callId);
    tailByCallId.delete(callId);
    if (target && !taintedTargets.has(callId)) {
      taintedTargets.set(callId, target);
    }
  };

  const onLoopEvent = (ev: RunStreamSseEvent): void => {
    if (ev.type === 'turn_start') {
      pending = ev.assistantEntryId ? {
        id: ev.assistantEntryId, parentId: entries.at(-1)?.id ?? null, kind: 'assistant', content: '', harnessMode: resolvedMode,
        timestamp: new Date().toISOString(), modelId: fallbackModelId,
      } : undefined;
      return;
    }
    if (ev.type === 'thinking_delta' && ev.delta) {
      if (pending) pending.thinking = (pending.thinking ?? '') + ev.delta;
      pushUpdate('agent_thought_chunk', { content: { type: 'text', text: ev.delta } });
      return;
    }
    if (ev.type === 'text_delta' && ev.delta) {
      if (pending) pending.content += ev.delta;
      pushUpdate('agent_message_chunk', { content: { type: 'text', text: ev.delta } });
      return;
    }
    if (ev.type === 'tool_start') {
      const redactedInput = redactMemoryToolInput(ev.toolName, ev.input);
      const referencedTarget =
        findReferencedMemoryTarget(ev.input) ?? extractEnvelopeMemoryTarget(redactedInput);
      if (isMemoryToolName(ev.toolName) || referencedTarget !== undefined || redactedInput !== ev.input) {
        markTainted(ev.toolCallId, referencedTarget);
      }
      pushUpdate('tool_call', {
        toolCallId: ev.toolCallId,
        title: ev.toolName,
        toolName: ev.toolName,
        kind: 'execute',
        status: 'in_progress',
        rawInput: redactedInput,
      });
      return;
    }
    if (ev.type === 'tool_output_delta' && ev.delta) {
      const callId = ev.toolCallId;
      if (isMemoryToolName(ev.toolName) || taintedCalls.has(callId)) {
        markTainted(callId);
        return;
      }
      const prevTail = tailByCallId.get(callId) ?? '';
      const overlap = prevTail ? prevTail + ev.delta.slice(0, CROSS_CHUNK_HEAD_SCAN_CHARS) : '';
      const deltaHit = isMemoryBearingPayload(ev.delta);
      const overlapHit = !deltaHit && Boolean(overlap) && isMemoryBearingPayload(overlap);
      if (deltaHit || overlapHit) {
        const hitText = deltaHit ? ev.delta : overlap;
        const envelope = buildRedactedMemoryEnvelope(ev.toolName, hitText);
        markTainted(callId, findReferencedMemoryTarget(hitText) ?? normalizeKnownMemoryTarget(envelope.name));
        pushUpdate('tool_call_update', {
          toolCallId: callId,
          toolName: ev.toolName,
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(envelope) } }],
        });
        return;
      }
      const nextTail =
        ev.delta.length >= CROSS_CHUNK_TAIL_CHARS
          ? ev.delta.slice(-CROSS_CHUNK_TAIL_CHARS)
          : (prevTail + ev.delta).slice(-CROSS_CHUNK_TAIL_CHARS);
      tailByCallId.set(callId, nextTail);
      pushUpdate('tool_call_update', {
        toolCallId: callId,
        toolName: ev.toolName,
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: formatToolContentForAcp(ev.toolName, ev.delta) } }],
      });
      return;
    }
    if (ev.type === 'tool_end') {
      const callId = ev.toolCallId;
      const wasTainted = isMemoryToolName(ev.toolName) || taintedCalls.has(callId);
      const hintedTarget = taintedTargets.get(callId);
      taintedCalls.delete(callId);
      taintedTargets.delete(callId);
      tailByCallId.delete(callId);
      const rawOutput = wasTainted
        ? formatTaintedToolContentForAcp(ev.toolName, ev.outputPreview, hintedTarget)
        : formatToolContentForAcp(ev.toolName, ev.outputPreview);
      pushUpdate('tool_call_update', {
        toolCallId: callId,
        toolName: ev.toolName,
        status: ev.isError ? 'failed' : 'completed',
        rawOutput,
      });
    }
  };

  return {
    onLoopEvent,
    entries,
    partial,
    onEntry(entry) {
      if (entry.id === pending?.id) pending = undefined;
      entries.push(entry);
    },
    snapshot() {
      const history: AcpHistoryItem[] = [];
      appendLoopEntriesToAcpHistory({ history, entries, resolvedMode, fallbackModelId });
      const running = partial();
      if (running) {
        const start = history.length;
        appendLoopEntriesToAcpHistory({ history, entries: [running], resolvedMode, fallbackModelId });
        for (const item of history.slice(start)) item.status = 'running';
      }
      return history;
    },
    clear: () => {
      taintedCalls.clear();
      taintedTargets.clear();
      tailByCallId.clear();
    },
  };
}
