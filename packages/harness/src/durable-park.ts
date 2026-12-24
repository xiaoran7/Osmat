import type {
  ParkedRunTicket,
  SessionTreeEntry,
  TranscriptWindowItem,
  TranscriptWindowSlice
} from '@osmat/protocol';
import { estimateEntryTokens } from './pi-sovereign.js';

export interface ParkRunParams {
  runId: string;
  sessionId: string;
  reason: ParkedRunTicket['reason'];
  checkpointStep: number;
  replaySafety: 'safe' | 'unsafe';
}

/**
 * Suspends an active agent run onto a durable SQLite/WAL checkpoint ticket with zero
 * in-memory coroutine residency (`activeMemoryBytes: 0`), awaiting an external signal
 * such as StrongBox biometric confirmation, physical cashier handoff, or quiz check.
 */
export function parkRunOnSignal(params: ParkRunParams): ParkedRunTicket {
  const runId = params.runId.trim();
  const sessionId = params.sessionId.trim();
  if (!runId || !sessionId) {
    throw new Error('parkRunOnSignal requires non-empty runId and sessionId.');
  }

  const step = Math.max(0, Math.floor(params.checkpointStep));
  const parkId = `park-${runId}-s${step}`;
  const wakeSignalKey = `sig:${sessionId}:${runId}:${params.reason}:${step}`;

  return {
    parkId,
    runId,
    sessionId,
    wakeSignalKey,
    reason: params.reason,
    checkpointStep: step,
    replaySafety: params.replaySafety,
    activeMemoryBytes: 0,
    status: 'parked',
    parkedAt: new Date().toISOString()
  };
}

export type DurableParkErrorCode = 'park_expired' | 'already_resumed' | 'invalid_signal';

export class DurableParkError extends Error {
  readonly code: DurableParkErrorCode;

  constructor(code: DurableParkErrorCode, message: string) {
    super(message);
    this.name = 'DurableParkError';
    this.code = code;
  }
}

/**
 * Transitions a parked run ticket to `'resumed'` upon receiving a verified external signal,
 * keeping the ticket immutable and rejecting expired or empty signal payloads.
 */
export function resumeParkedRunWithSignal(
  ticket: ParkedRunTicket,
  signalPayload: string
): ParkedRunTicket {
  if (ticket.status === 'expired') {
    throw new DurableParkError('park_expired', `Cannot resume expired ParkedRunTicket (${ticket.parkId}).`);
  }
  if (ticket.status !== 'parked') {
    throw new DurableParkError('already_resumed', `ParkedRunTicket (${ticket.parkId}) has already been resumed.`);
  }
  if (signalPayload.trim().length === 0) {
    throw new DurableParkError('invalid_signal', `Signal payload required to resume ParkedRunTicket (${ticket.parkId}).`);
  }

  return {
    ...ticket,
    activeMemoryBytes: 0,
    status: 'resumed',
    resumedAt: new Date().toISOString(),
    signalPayload
  };
}

function estimateCoalescedDeltas(entry: SessionTreeEntry): number {
  const textChars =
    (entry.content?.length ?? 0) +
    (entry.thinking?.length ?? 0) +
    (entry.title?.length ?? 0);
  if (entry.kind === 'assistant' || entry.kind === 'tool_result' || entry.kind === 'compaction') {
    return Math.max(2, Math.ceil(textChars / 28));
  }
  return Math.max(1, Math.ceil(textChars / 64));
}

const UNICODE_WS_CHAR_RE = /\s/;

function isJsWhitespace(cc: number): boolean {
  if (cc <= 32) return cc === 32 || (cc >= 9 && cc <= 13);
  if (cc < 160) return false;
  return cc === 160 || cc === 0xfeff || cc === 0x2028 || cc === 0x2029 || UNICODE_WS_CHAR_RE.test(String.fromCharCode(cc));
}

function summarizeEntry(entry: SessionTreeEntry): string {
  const label = entry.title ?? entry.toolName ?? entry.kind;
  const raw = entry.content;
  if (!raw || raw.length === 0) return `[${entry.kind}] ${label}`;

  // O(1) bounded scan: stops after collecting 64 normalized chars + 1 extra non-whitespace char.
  const len = raw.length;
  let out = '';
  let started = false;
  let pendingSpace = false;
  let truncated = false;

  for (let i = 0; i < len; i += 1) {
    const cc = raw.charCodeAt(i);
    if (isJsWhitespace(cc)) {
      if (started) pendingSpace = true;
      continue;
    }
    started = true;
    if (pendingSpace) {
      if (out.length >= 64) {
        truncated = true;
        break;
      }
      out += ' ';
      pendingSpace = false;
    }
    if (out.length >= 64) {
      truncated = true;
      break;
    }
    out += raw[i]!;
  }

  if (out.length === 0) return `[${entry.kind}] ${label}`;
  let clipEnd = 61;
  if (truncated && clipEnd < out.length) {
    const hi = out.charCodeAt(clipEnd - 1);
    if (hi >= 0xd800 && hi <= 0xdbff) clipEnd -= 1;
  }
  const clipped = truncated ? `${out.slice(0, clipEnd)}...` : out;
  return `[${entry.kind}] ${label}: ${clipped}`;
}

/**
 * Builds a Pi Chord-style bounded reconnect window for mobile/SSE clients.
 * When unseen entries (`entries.length - fromSeq`) exceed `maxWindow` (default 5),
 * emits a typed `'gap'` marker covering skipped sequences followed by the newest
 * `maxWindow` entries with coalesced streaming delta counts.
 */
export function sliceTranscriptWithGap(
  entries: SessionTreeEntry[],
  sessionId: string,
  fromSeq: number,
  maxWindow = 5
): TranscriptWindowSlice {
  const totalEntries = entries.length;
  const effectiveMaxWindow = Math.max(1, Math.floor(maxWindow));
  const clampedFromSeq = Math.max(0, Math.min(totalEntries, Math.floor(fromSeq)));

  if (totalEntries === 0) {
    return {
      sessionId,
      totalEntries: 0,
      windowMin: 0,
      windowMax: 0,
      items: [],
      hasGap: false
    };
  }

  const unseenCount = totalEntries - clampedFromSeq;
  if (unseenCount === 0) {
    return {
      sessionId,
      totalEntries,
      windowMin: totalEntries,
      windowMax: totalEntries,
      items: [],
      hasGap: false
    };
  }

  const hasGap = unseenCount > effectiveMaxWindow;
  const windowStartIdx = hasGap ? totalEntries - effectiveMaxWindow : clampedFromSeq;
  const windowMin = windowStartIdx + 1;
  const windowMax = totalEntries;
  const items: TranscriptWindowItem[] = [];

  if (hasGap) {
    const gapAfterSeq = clampedFromSeq;
    const gapUpToSeq = windowStartIdx;
    const skippedCount = windowStartIdx - clampedFromSeq;
    let skippedTokens = 0;
    let skippedDeltas = 0;
    for (let idx = clampedFromSeq; idx < windowStartIdx; idx += 1) {
      const skipped = entries[idx]!;
      skippedTokens += estimateEntryTokens(skipped);
      skippedDeltas += estimateCoalescedDeltas(skipped);
    }

    items.push({
      seq: gapUpToSeq,
      kind: 'gap',
      gapAfterSeq,
      gapUpToSeq,
      coalescedDeltas: skippedDeltas,
      summary: `Omitted ${skippedCount} entries (seq ${gapAfterSeq + 1}..${gapUpToSeq}, ~${skippedTokens} tokens) on mobile reconnect.`
    });
  }

  for (let idx = windowStartIdx; idx < totalEntries; idx += 1) {
    const entry = entries[idx]!;
    items.push({
      seq: idx + 1,
      kind: 'entry',
      entryId: entry.id,
      summary: summarizeEntry(entry),
      coalescedDeltas: estimateCoalescedDeltas(entry)
    });
  }

  return {
    sessionId,
    totalEntries,
    windowMin,
    windowMax,
    items,
    hasGap
  };
}
