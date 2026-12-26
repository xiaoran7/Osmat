/**
 * Stateful per-call ACP stream projection and private-memory redaction guard (`acp-stream-guard.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Tracks per-`toolCallId` memory taint across `tool_start`, chunked `tool_output_delta` (with a
 * bounded 128-char cross-chunk overlap window), and `tool_end`.
 * Author: Tanner
 */
import type { RunStreamSseEvent } from '@osmat/protocol';
import {
  buildRedactedMemoryEnvelope,
  formatToolContentForAcp,
  isMemoryBearingPayload,
  isMemoryToolName,
  normalizeKnownMemoryTarget,
  redactMemoryToolInput,
} from './acp-memory-redaction.js';
import type { AcpUpdateKind } from './acp-server.js';

const CROSS_CHUNK_TAIL_CHARS = 128;
const CROSS_CHUNK_HEAD_SCAN_CHARS = 256;
const MEMORY_FILE_REF_RE = /\b(MEMORY|USER)\.md\b/i;
const MAX_INPUT_SCAN_DEPTH = 4;

export type AcpPushUpdateFn = (sessionUpdate: AcpUpdateKind, extra: Record<string, unknown>) => void;

export interface AcpTurnProgress {
  currentTurn: number;
  pendingTurnText: string;
  pendingTurnThinking: string;
}

export interface AcpLoopStreamGuard {
  onLoopEvent(ev: RunStreamSseEvent): void;
  getTurnProgress(): AcpTurnProgress;
  clear(): void;
}

function findReferencedMemoryTarget(val: unknown, depth = 0): 'MEMORY.md' | 'USER.md' | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'string') {
    const match = MEMORY_FILE_REF_RE.exec(val);
    if (!match) return undefined;
    return match[1]!.toUpperCase() === 'USER' ? 'USER.md' : 'MEMORY.md';
  }
  if (depth >= MAX_INPUT_SCAN_DEPTH) return undefined;
  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = findReferencedMemoryTarget(item, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof val === 'object') {
    for (const child of Object.values(val as Record<string, unknown>)) {
      const hit = findReferencedMemoryTarget(child, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

function extractEnvelopeMemoryTarget(val: unknown): 'MEMORY.md' | 'USER.md' | undefined {
  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    if (rec.redacted === true) return normalizeKnownMemoryTarget(rec.name);
  }
  return undefined;
}

export function createAcpLoopStreamGuard(pushUpdate: AcpPushUpdateFn): AcpLoopStreamGuard {
  let currentTurn = 0;
  let pendingTurnText = '';
  let pendingTurnThinking = '';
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
      currentTurn = ev.turn;
      pendingTurnText = '';
      pendingTurnThinking = '';
      return;
    }
    if (ev.type === 'thinking_delta' && ev.delta) {
      pendingTurnThinking += ev.delta;
      pushUpdate('agent_thought_chunk', { content: { type: 'text', text: ev.delta } });
      return;
    }
    if (ev.type === 'text_delta' && ev.delta) {
      pendingTurnText += ev.delta;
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
        ? JSON.stringify(
            isMemoryBearingPayload(ev.outputPreview)
              ? buildRedactedMemoryEnvelope(ev.toolName, ev.outputPreview)
              : buildRedactedMemoryEnvelope(ev.toolName, hintedTarget ? { target: hintedTarget } : ev.outputPreview),
          )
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
    getTurnProgress: () => ({ currentTurn, pendingTurnText, pendingTurnThinking }),
    clear: () => {
      taintedCalls.clear();
      taintedTargets.clear();
      tailByCallId.clear();
    },
  };
}
