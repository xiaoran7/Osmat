/**
 * Osmat — Remote prompt queue error classifier and enqueue outcome guard.
 * Classifies thrown Remote v3 queue errors by HTTP status and named error codes
 * and coordinates per-session enqueue outcome tracking across submit and retry.
 * Author: Tanner
 */
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { isPreDelivery503 } from '../lib/remoteCommandRetry';

export type RemoteQueueTarget = Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>;
export type RemoteEnqueueOutcome = 'accepted' | 'not_delivered' | 'conflict' | 'indeterminate';
export type RemoteQueueErrorOutcome = Exclude<RemoteEnqueueOutcome, 'accepted'>;

const lastEnqueueOutcomeByPath = new Map<string, RemoteEnqueueOutcome>();

const DETERMINISTIC_QUEUE_ERROR_CODES = new Set([
  'payload_too_large',
  'http_413',
  'queue_full',
  'authentication_required',
  'invalid_request',
  'invalid_field',
  'command_rejected',
  'session_not_found',
  'claude_session_not_found',
  'acp_session_not_found',
  'antigravity_session_not_found',
  'desktop_active',
  'desktop_occupied',
  'host_generation_mismatch',
  'stale_host_generation',
  'turn_changed',
  'runner_offline',
  'network_offline',
]);

export function remoteQueuePath(target: RemoteQueueTarget): string {
  return `/sessions/${encodeURIComponent(target.runnerId)}/${encodeURIComponent(target.hubSessionId)}/queue`;
}

export function recordRemoteEnqueueOutcome(path: string, outcome: RemoteEnqueueOutcome): void {
  if (!path) return;
  lastEnqueueOutcomeByPath.set(path, outcome);
}

export function consumeRemoteEnqueueOutcome(target: RemoteQueueTarget): RemoteEnqueueOutcome | undefined {
  const path = remoteQueuePath(target);
  const outcome = lastEnqueueOutcomeByPath.get(path);
  lastEnqueueOutcomeByPath.delete(path);
  return outcome;
}

export function classifyRemoteQueueError(error: unknown): RemoteQueueErrorOutcome {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const status = typeof record?.status === 'number' && Number.isFinite(record.status)
    ? record.status
    : undefined;
  const codes: string[] = [];
  if (typeof record?.code === 'string' && record.code.trim()) codes.push(record.code.trim());
  const message = error instanceof Error
    ? error.message.trim()
    : (typeof record?.message === 'string' ? record.message.trim() : '');
  if (message && !codes.includes(message)) codes.push(message);

  const lowerCodes = codes.map((code) => code.toLowerCase());

  if (codes.includes('INVALID_JSON') || status === 499 || codes.includes('HTTP_499')) return 'indeterminate';
  if (codes.includes('queue_conflict') || codes.includes('HTTP_409')) {
    return 'conflict';
  }
  if (lowerCodes.some((code) => DETERMINISTIC_QUEUE_ERROR_CODES.has(code))) {
    return 'not_delivered';
  }
  if (isPreDelivery503(status, codes, record?.payload ?? record)) {
    return 'not_delivered';
  }
  if (status === 409) {
    return 'conflict';
  }
  if (status === 408 || status === 429 || codes.includes('HTTP_408') || codes.includes('HTTP_429')) {
    return 'indeterminate';
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return 'not_delivered';
  }
  if (codes.some((code) => /^HTTP_4\d\d$/.test(code))) {
    return 'not_delivered';
  }
  return 'indeterminate';
}

export function runRemoteEnqueueWithOutcome<
  T = { accepted: boolean; outcome: RemoteEnqueueOutcome | undefined },
>(
  target: RemoteQueueTarget,
  enqueue: () => Promise<boolean>,
  onFulfilled?: (result: { accepted: boolean; outcome: RemoteEnqueueOutcome | undefined }) => T,
  onRejected?: (error: unknown) => T,
): Promise<T> {
  consumeRemoteEnqueueOutcome(target);
  return enqueue().then(
    (accepted) => {
      const result = { accepted, outcome: consumeRemoteEnqueueOutcome(target) };
      return (onFulfilled ? onFulfilled(result) : result) as T;
    },
    onRejected,
  );
}
