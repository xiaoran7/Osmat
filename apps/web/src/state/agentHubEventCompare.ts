/**
 * Structural equality helpers for `stabilizeEvents` in `@osmat/web`.
 * Replaces synchronous `JSON.stringify` over full snapshots and event payloads
 * with tail-first, early-exit structural checks.
 * Author: Tanner
 */
import { sameTranscriptImages } from '../lib/remoteFollowUps';
import type { MessageImage, RemoteEventEnvelope } from '../lib/agenthubRemoteFold';

export function structuralEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) return false;
  if (aIsArray) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (!structuralEqual(arrA[i], arrB[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!Object.prototype.hasOwnProperty.call(recA, key)) continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    countA += 1;
    const valB = recB[key];
    if (valB === undefined || !structuralEqual(valA, valB)) return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) continue;
    if (recB[key] !== undefined) countB += 1;
  }
  return countA === countB;
}

const KNOWN_SNAPSHOT_FIELDS = new Set([
  'id',
  'role',
  'kind',
  'turn_id',
  'phase',
  'status',
  'text',
  'content',
  'output',
  'command',
  'diff',
  'duration_ms',
  'images',
]);

function sameSnapshotItemImages(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return sameTranscriptImages(a as MessageImage[], b as MessageImage[]);
  }
  return structuralEqual(a, b);
}

export function sameSnapshotItem(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) return structuralEqual(a, b);
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;

  if (
    recA.id !== recB.id ||
    recA.role !== recB.role ||
    recA.kind !== recB.kind ||
    recA.turn_id !== recB.turn_id ||
    recA.phase !== recB.phase ||
    recA.status !== recB.status ||
    recA.text !== recB.text ||
    recA.output !== recB.output ||
    recA.command !== recB.command ||
    recA.diff !== recB.diff ||
    recA.duration_ms !== recB.duration_ms
  ) {
    return false;
  }
  if (recA.content !== recB.content && !structuralEqual(recA.content, recB.content)) {
    return false;
  }
  if (recA.images !== recB.images && !sameSnapshotItemImages(recA.images, recB.images)) {
    return false;
  }

  let extraCountA = 0;
  for (const key in recA) {
    if (KNOWN_SNAPSHOT_FIELDS.has(key) || !Object.prototype.hasOwnProperty.call(recA, key)) continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    extraCountA += 1;
    const valB = recB[key];
    if (valB === undefined || !structuralEqual(valA, valB)) return false;
  }
  let extraCountB = 0;
  for (const key in recB) {
    if (KNOWN_SNAPSHOT_FIELDS.has(key) || !Object.prototype.hasOwnProperty.call(recB, key)) continue;
    if (recB[key] !== undefined) extraCountB += 1;
  }
  return extraCountA === extraCountB;
}

export function sameSnapshotItems(
  prevItems: readonly unknown[],
  nextItems: readonly unknown[],
): boolean {
  if (prevItems === nextItems) return true;
  const len = prevItems.length;
  if (len !== nextItems.length) return false;
  if (len === 0) return true;
  if (!sameSnapshotItem(prevItems[len - 1], nextItems[len - 1])) return false;
  for (let i = 0; i < len - 1; i += 1) {
    if (!sameSnapshotItem(prevItems[i], nextItems[i])) return false;
  }
  return true;
}

export function sameEventEnvelope(a: RemoteEventEnvelope, b: RemoteEventEnvelope): boolean {
  if (a === b) return true;
  if (a.cursor !== b.cursor || a.runner_id !== b.runner_id) return false;
  if (a.payload === b.payload) return true;
  const pA = a.payload as Record<string, unknown> | undefined;
  const pB = b.payload as Record<string, unknown> | undefined;
  if (!pA || !pB) return pA === pB;
  if (pA.type !== pB.type) return false;
  const evA = pA.event as { kind?: unknown; seq?: unknown } | undefined;
  const evB = pB.event as { kind?: unknown; seq?: unknown } | undefined;
  if (evA !== evB) {
    if (!evA || !evB) return false;
    if (evA.kind !== evB.kind || evA.seq !== evB.seq) return false;
  }
  return structuralEqual(pA, pB);
}
