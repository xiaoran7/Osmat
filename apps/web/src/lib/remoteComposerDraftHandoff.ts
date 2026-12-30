import type { OptimisticRemoteAttachment } from '../state/agentHubFsm';
import type { QuotedSnippet } from '../types/product';
import { formatQuotedPrompt } from './composerSubmitPreflight';
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

const MAX_PENDING_RETRY_SCOPES = 24;
const MAX_PENDING_RETRIES_PER_SCOPE = 8;

export type RemoteDispatchOutcome =
  | boolean
  | 'failed_optimistic'
  | { status: 'failed_optimistic'; optimisticId?: string };

export function isFailedOptimisticOutcome(outcome: RemoteDispatchOutcome): boolean {
  return outcome === 'failed_optimistic'
    || (typeof outcome === 'object' && outcome !== null && outcome.status === 'failed_optimistic');
}

export function getFailedOptimisticId(outcome: RemoteDispatchOutcome): string | undefined {
  return typeof outcome === 'object' && outcome !== null && outcome.status === 'failed_optimistic'
    ? outcome.optimisticId
    : undefined;
}

export interface PendingRetryDraftSignature {
  attemptId?: string;
  submittedPrompt: string;
  rawDraft: string;
  quoteIds: readonly string[];
  attachmentKeys: readonly string[];
}

export interface RecordFailedRemoteSubmitOptions {
  attemptId?: string;
  attachments?: readonly OptimisticRemoteAttachment[];
}

export interface ClearPendingRemoteSubmitOptions {
  attemptId?: string;
  quoteIds?: readonly string[];
  attachments?: readonly OptimisticRemoteAttachment[];
}

export interface MatchRetryDraftClearOptions {
  attemptId?: string;
  submittedAttachments?: readonly OptimisticRemoteAttachment[];
  currentAttachments?: readonly OptimisticRemoteAttachment[];
}

export interface RetryDraftClearMatch {
  clearDraft: boolean;
  matchedRawDraft: string | null;
  quoteIdsToRemove: readonly string[];
}

const pendingRetryDraftsByScope = new Map<string, PendingRetryDraftSignature[]>();

const NO_RETRY_CLEAR: RetryDraftClearMatch = {
  clearDraft: false,
  matchedRawDraft: null,
  quoteIdsToRemove: [],
};

function attachmentSignature(file: OptimisticRemoteAttachment): string {
  return `${file.name}\0${file.media_type}\0${file.encoding}\0${file.data}`;
}

function toAttachmentKeys(attachments?: readonly OptimisticRemoteAttachment[]): string[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map(attachmentSignature).sort();
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, idx) => item === right[idx]);
}

function hasAllMultisetItems(required: readonly string[], available: readonly string[]): boolean {
  if (required.length === 0) return true;
  if (available.length < required.length) return false;
  const counts = new Map<string, number>();
  for (const item of available) counts.set(item, (counts.get(item) ?? 0) + 1);
  for (const item of required) {
    const count = counts.get(item) ?? 0;
    if (count <= 0) return false;
    counts.set(item, count - 1);
  }
  return true;
}

function areAttachmentsCompatible(
  requiredKeys: readonly string[],
  currentAttachments?: readonly OptimisticRemoteAttachment[],
): boolean {
  if (currentAttachments === undefined) return true;
  if (requiredKeys.length === 0) return currentAttachments.length === 0;
  return hasAllMultisetItems(requiredKeys, toAttachmentKeys(currentAttachments));
}

function removePendingAt(scopeKey: string, pending: readonly PendingRetryDraftSignature[], index: number): void {
  const remaining = pending.filter((_, i) => i !== index);
  if (remaining.length === 0) {
    pendingRetryDraftsByScope.delete(scopeKey);
  } else {
    pendingRetryDraftsByScope.set(scopeKey, remaining);
  }
}

function buildMatchFromCandidate(
  candidate: PendingRetryDraftSignature,
  currentDraft: string,
  currentQuotes: readonly QuotedSnippet[],
  currentAttachments?: readonly OptimisticRemoteAttachment[],
): RetryDraftClearMatch {
  const currentQuoteIds = new Set(currentQuotes.map((q) => q.id));
  const quoteIdsToRemove = candidate.quoteIds.filter((id) => currentQuoteIds.has(id));
  const quotesCompatible =
    candidate.quoteIds.length > 0
      ? candidate.quoteIds.every((id) => currentQuoteIds.has(id))
      : currentQuotes.length === 0;
  const attachmentsCompatible = areAttachmentsCompatible(candidate.attachmentKeys, currentAttachments);
  const draftMatches =
    Boolean(currentDraft.trim())
    && currentDraft.trim() === candidate.rawDraft.trim()
    && quotesCompatible
    && attachmentsCompatible;
  return {
    clearDraft: draftMatches,
    matchedRawDraft: draftMatches ? candidate.rawDraft : null,
    quoteIdsToRemove,
  };
}

export function recordFailedRemoteSubmitDraft(
  scopeKey: string,
  submittedPrompt: string,
  rawDraft: string,
  quotes: readonly QuotedSnippet[],
  options?: RecordFailedRemoteSubmitOptions,
): void {
  const normalizedPrompt = submittedPrompt.trim();
  if (!scopeKey || !normalizedPrompt) return;
  if (!pendingRetryDraftsByScope.has(scopeKey) && pendingRetryDraftsByScope.size >= MAX_PENDING_RETRY_SCOPES) {
    const oldestKey = pendingRetryDraftsByScope.keys().next().value;
    if (oldestKey !== undefined) pendingRetryDraftsByScope.delete(oldestKey);
  }
  const existing = pendingRetryDraftsByScope.get(scopeKey) ?? [];
  const attemptId = options?.attemptId?.trim() || undefined;
  const quoteIds = quotes.map((q) => q.id);
  const attachmentKeys = toAttachmentKeys(options?.attachments);
  const nextEntry: PendingRetryDraftSignature = {
    ...(attemptId ? { attemptId } : {}),
    submittedPrompt: normalizedPrompt,
    rawDraft,
    quoteIds,
    attachmentKeys,
  };
  const deduped = existing.filter((entry) => {
    if (attemptId) return entry.attemptId !== attemptId;
    if (entry.attemptId) return true;
    return !(
      entry.submittedPrompt === normalizedPrompt
      && entry.rawDraft.trim() === rawDraft.trim()
      && sameStringList(entry.quoteIds, quoteIds)
      && sameStringList(entry.attachmentKeys, attachmentKeys)
    );
  });
  deduped.push(nextEntry);
  if (deduped.length > MAX_PENDING_RETRIES_PER_SCOPE) {
    deduped.splice(0, deduped.length - MAX_PENDING_RETRIES_PER_SCOPE);
  }
  pendingRetryDraftsByScope.set(scopeKey, deduped);
}

export function rebindPendingRemoteSubmitDraft(fromAttemptId: string, toAttemptId: string): void {
  const fromId = fromAttemptId.trim();
  const toId = toAttemptId.trim();
  if (!fromId || !toId || fromId === toId) return;
  for (const [scopeKey, entries] of pendingRetryDraftsByScope.entries()) {
    let changed = false;
    const next = entries.map((entry) => {
      if (entry.attemptId !== fromId) return entry;
      changed = true;
      return { ...entry, attemptId: toId };
    });
    if (changed) pendingRetryDraftsByScope.set(scopeKey, next);
  }
}

export function clearPendingRemoteSubmitDraft(
  scopeKey: string,
  submittedPrompt: string,
  options?: ClearPendingRemoteSubmitOptions,
): void {
  const normalizedPrompt = submittedPrompt.trim();
  if (!scopeKey || (!normalizedPrompt && !options?.attemptId)) return;
  const existing = pendingRetryDraftsByScope.get(scopeKey);
  if (!existing) return;
  const targetAttemptId = options?.attemptId?.trim() || undefined;
  const targetQuoteIds = options?.quoteIds;
  const targetAttachmentKeys = options?.attachments !== undefined ? toAttachmentKeys(options.attachments) : undefined;
  const remaining = existing.filter((entry) => {
    if (targetAttemptId) return entry.attemptId !== targetAttemptId;
    if (entry.submittedPrompt !== normalizedPrompt) return true;
    if (targetQuoteIds !== undefined && !sameStringList(entry.quoteIds, targetQuoteIds)) return true;
    if (targetAttachmentKeys !== undefined && !sameStringList(entry.attachmentKeys, targetAttachmentKeys)) return true;
    return false;
  });
  if (remaining.length === 0) {
    pendingRetryDraftsByScope.delete(scopeKey);
  } else {
    pendingRetryDraftsByScope.set(scopeKey, remaining);
  }
}

export function matchRetryDraftClear(
  scopeKey: string,
  submittedText: string,
  currentDraft: string,
  currentQuotes: readonly QuotedSnippet[],
  options?: MatchRetryDraftClearOptions,
): RetryDraftClearMatch {
  const expected = submittedText.trim();
  if (!expected) return NO_RETRY_CLEAR;

  const attemptId = options?.attemptId?.trim() || undefined;
  const submittedAttachmentKeys =
    options?.submittedAttachments !== undefined ? toAttachmentKeys(options.submittedAttachments) : undefined;
  const pending = pendingRetryDraftsByScope.get(scopeKey);

  if (pending && pending.length > 0) {
    if (attemptId) {
      const exactIdx = pending.findIndex((entry) => entry.attemptId === attemptId);
      if (exactIdx >= 0) {
        const candidate = pending[exactIdx]!;
        removePendingAt(scopeKey, pending, exactIdx);
        return buildMatchFromCandidate(candidate, currentDraft, currentQuotes, options?.currentAttachments);
      }
      if (pending.some((entry) => entry.submittedPrompt === expected)) {
        return NO_RETRY_CLEAR;
      }
    } else {
      const promptMatches = pending
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ entry }) => entry.submittedPrompt === expected);
      if (promptMatches.length > 0) {
        const narrowed =
          submittedAttachmentKeys !== undefined
            ? promptMatches.filter(({ entry }) => sameStringList(entry.attachmentKeys, submittedAttachmentKeys))
            : promptMatches;
        if (narrowed.length !== 1) {
          return NO_RETRY_CLEAR;
        }
        const { entry, idx } = narrowed[0]!;
        removePendingAt(scopeKey, pending, idx);
        return buildMatchFromCandidate(entry, currentDraft, currentQuotes, options?.currentAttachments);
      }
    }
  }

  if (
    submittedAttachmentKeys !== undefined
    && !areAttachmentsCompatible(submittedAttachmentKeys, options?.currentAttachments)
  ) {
    return NO_RETRY_CLEAR;
  }

  if (currentDraft.trim() === expected && currentQuotes.length === 0) {
    return { clearDraft: true, matchedRawDraft: currentDraft, quoteIdsToRemove: [] };
  }

  if (currentQuotes.length > 0) {
    const formattedRaw = formatQuotedPrompt(currentDraft, currentQuotes).trim();
    const formattedTrimmed = formatQuotedPrompt(currentDraft.trim(), currentQuotes).trim();
    if (formattedRaw === expected || formattedTrimmed === expected) {
      return {
        clearDraft: Boolean(currentDraft.trim()),
        matchedRawDraft: currentDraft,
        quoteIdsToRemove: currentQuotes.map((q) => q.id),
      };
    }
  }

  return NO_RETRY_CLEAR;
}

function isSameAttachment(a: OptimisticRemoteAttachment, b: OptimisticRemoteAttachment): boolean {
  return a === b || (a.name === b.name && a.media_type === b.media_type && a.encoding === b.encoding && a.data === b.data);
}

export function removeMatchingAttachments(
  staged: OptimisticRemoteAttachment[],
  retried: readonly OptimisticRemoteAttachment[],
): OptimisticRemoteAttachment[] {
  const remaining = [...retried];
  const next = staged.filter((file) => {
    const idx = remaining.findIndex((target) => isSameAttachment(file, target));
    if (idx < 0) return true;
    remaining.splice(idx, 1);
    return false;
  });
  return next.length === staged.length ? staged : next;
}

registerPlatformTenantCacheResetHook(() => {
  pendingRetryDraftsByScope.clear();
});
