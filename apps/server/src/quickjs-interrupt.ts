/**
 * QuickJS interrupt classification, host-call cancellation, and telemetry helpers.
 * Author: Tanner
 */
import type { CodemodeExecutionResult } from '@osmat/protocol';

export async function waitForHost<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

export function describeInterruptError(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  detail: string,
): string {
  if (callerSignal?.aborted) {
    const reason: unknown = callerSignal.reason;
    if (reason instanceof Error) {
      return `${reason.name}: ${reason.message}`;
    }
    const text = reason === undefined || reason === null || reason === ''
      ? 'QuickJS execution aborted'
      : String(reason);
    return `AbortError: ${text}`;
  }
  return `TimeoutError: ${detail} (${timeoutMs}ms budget)`;
}

export function formatCaughtInterruptError(
  err: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): string {
  if (err instanceof Error && (err.message.startsWith('TimeoutError:') || err.message.startsWith('AbortError:'))) {
    return err.message;
  }
  return describeInterruptError(callerSignal, timeoutMs, 'QuickJS execution interrupted');
}

export function buildCodemodeTelemetry(
  code: string,
  finalOutput: string,
  journalCount: number,
  totalDurationMs: number,
): CodemodeExecutionResult['telemetry'] {
  const classicReactTurns = Math.max(2, journalCount * 2 + 1);
  const classicContextTokens = Math.max(2200, journalCount * 2800 + 2200);
  const classicEstimatedLatencyMs = Math.max(2800, journalCount * 1750 + 1800);
  const codemodeContextTokens = Math.max(24, Math.ceil((code.length + finalOutput.length) / 4));
  const contextSavedPct = Number(
    Math.max(0, Math.min(99.5, ((classicContextTokens - codemodeContextTokens) / classicContextTokens) * 100)).toFixed(1),
  );
  const latencySavedPct = Number(
    Math.max(0, Math.min(99.5, ((classicEstimatedLatencyMs - (950 + totalDurationMs)) / classicEstimatedLatencyMs) * 100)).toFixed(1),
  );
  return {
    classicReactTurns,
    classicContextTokens,
    classicEstimatedLatencyMs,
    codemodeTurns: 1,
    codemodeContextTokens,
    contextSavedPct,
    latencySavedPct,
  };
}
